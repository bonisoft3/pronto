import { createEmptyActor, createMachine } from "npm:xstate@5.32.6";

type SqlTransition = { event: string; key?: string; index?: number; when?: string; unchanged?: string; target?: string; guard?: string; actions: string[] };
export type CortexSqlRecipe = {
  state: string;
  field: string;
  mode: "dispatch" | "direct";
  states: Record<string, { type?: "final"; entry: string[]; exit: string[] }>;
  transitions: SqlTransition[];
};
export type CortexInputDefinition = { key: string; value: unknown };
export type CortexCompileOptions = {
  trace?: boolean;
  traceKey?: string;
  inputs?: { namespace: string; cells: CortexInputDefinition[] };
};
type Trace = { kind: "action"; sql: string } | { kind: "guard"; sql: string; value: boolean };
const literal = (value: string) => `'${value.replaceAll("'", "''")}'`;
const identifier = (value: string) => `"${value.replaceAll('"', '""')}"`;
export const cortexStateKeys = (states: Record<string, unknown>): Map<string, string> =>
  new Map(Object.keys(states).map((name, index) => [name, `cortex_state_${index}`]));

// SQL stays inside the row trigger. XState compiles its finite control flow;
// each guard is evaluated where it occurs, after any preceding SQL effects.
export function compileCortexRecipe(recipe: CortexSqlRecipe, options: CortexCompileOptions = {}): string {
  if (!Object.hasOwn(recipe.states, recipe.state) || !["dispatch", "direct"].includes(recipe.mode)) throw Error("invalid Cortex SQL recipe");
  const guards: Record<string, () => boolean> = {};
  const actionSql: Record<string, string> = {};
  const accepted: Record<string, () => void> = {};
  let trace: Trace[] = [];
  let answers: boolean[] = [];
  let cursor = 0;
  let unresolved: string | undefined;
  let taken = false;
  let unchanged = "false";
  const action = (sql: string) => {
    const name = `action_${Object.keys(actionSql).length}`;
    actionSql[name] = sql;
    return name;
  };
  const keys = cortexStateKeys(recipe.states);
  const states: Record<string, any> = Object.create(null);
  for (const [name, state] of Object.entries(recipe.states)) {
    const key = keys.get(name)!;
    states[key] = { id: key, type: state.type, entry: state.entry.map(action), exit: state.exit.map(action) };
  }
  const events = new Map<string, { when: string; branches: any[] }>();
  for (const t of recipe.transitions) {
    if (t.target !== undefined && !keys.has(t.target)) throw Error(`Cortex SQL target does not exist: ${t.target}`);
    const when = recipe.mode === "dispatch" ? `cortex_event = ${literal(t.event)}` : t.when;
    if (!when) throw Error(`Cortex SQL transition has no delivery condition: ${t.event}`);
    let group = events.get(t.event);
    if (group && group.when !== when) throw Error(`Cortex SQL event has inconsistent delivery conditions: ${t.event}`);
    if (!group) events.set(t.event, group = { when, branches: [] });
    const branch = group.branches.length;
    const acceptance = `accepted_${Object.keys(accepted).length}`;
    accepted[acceptance] = () => {
      taken = true;
      unchanged = t.unchanged ?? "false";
      if (options.trace) trace.push({ kind: "action", sql: cortexTraceInsertSql(recipe, t, branch, t.target ?? recipe.state, options.traceKey ?? "id") });
    };
    const transition: any = { actions: [acceptance, action(`NEW.${identifier(recipe.field)} := ${literal(t.target ?? recipe.state)};`), ...t.actions.map(action)] };
    if (t.target !== undefined) transition.target = `#${keys.get(t.target)}`;
    if (t.guard !== undefined) {
      const name = `guard_${Object.keys(guards).length}`;
      guards[name] = () => {
        if (cursor === answers.length) {
          unresolved = t.guard;
          throw Error("unresolved SQL guard");
        }
        const value = answers[cursor++];
        trace.push({ kind: "guard", sql: t.guard!, value });
        return value;
      };
      transition.guard = name;
    }
    group.branches.push(transition);
  }
  states[keys.get(recipe.state)!].on = Object.fromEntries([...events].map(([event, group]) => [event, group.branches]));
  const machine = createMachine({ id: "cortex_sql", initial: keys.get(recipe.state)!, states }, {
    guards,
    actions: { ...accepted, ...Object.fromEntries(Object.entries(actionSql).map(([name, sql]) => [name, () => { trace.push({ kind: "action", sql }); }])) },
  });
  const self = createEmptyActor();
  const unsupported = () => { throw Error("Cortex SQL compiler cannot schedule or invoke actors"); };
  const scope: any = {
    self, system: self.system, id: "cortex_sql", sessionId: "cortex_sql", logger: unsupported,
    defer: unsupported, stopChild: unsupported, emit: unsupported,
    actionExecutor: (descriptor: any) => {
      if (!descriptor.exec) throw Error(`Cortex SQL compiler cannot execute ${descriptor.type}`);
      descriptor.exec(descriptor.info, descriptor.params);
    },
  };
  let nodes = 0;
  const compile = (event: string, decisions: boolean[], prefix: number): string => {
    if (++nodes > 4096 || decisions.length > 128) throw Error("Cortex SQL decision graph exceeds its finite compilation bound");
    answers = decisions;
    cursor = 0;
    trace = [];
    taken = false;
    unresolved = undefined;
    try {
      machine.transition(machine.resolveState({ value: keys.get(recipe.state)! }), { type: event }, scope);
    } catch (error) {
      if (unresolved === undefined) throw error;
    }
    const emitted = trace.slice(prefix).filter((item) => item.kind === "action").map((item) => item.sql).join("\n");
    if (unresolved !== undefined) {
      const guard = unresolved;
      const next = trace.length + 1;
      return `${emitted}\nIF (${guard}) IS TRUE THEN\n${compile(event, [...decisions, true], next)}\nELSE\n${compile(event, [...decisions, false], next)}\nEND IF;`;
    }
    if (!taken) return `${emitted}\n${recipe.mode === "dispatch" ? "RETURN NULL;" : "RAISE EXCEPTION 'guard failed on Cortex transition' USING ERRCODE = 'check_violation';"}`;
    return `${emitted}\n${recipe.mode === "dispatch" ? `IF ${unchanged} AND cortex_changed = 0 THEN RETURN NULL; END IF;\n` : ""}RETURN NEW;`;
  };
  const inputs = options.inputs;
  const key = (kind: string, event?: string) => JSON.stringify([
    inputs!.namespace, recipe.field, recipe.mode, recipe.state, kind,
    ...(event === undefined ? [] : [event]),
  ]);
  const read = (expression: string) => `PERFORM machine_test.cortex_read(${expression});`;
  const blocks = [...events].map(([event, group]) => {
    const body = compile(event, [], 0);
    if (inputs) inputs.cells.push({ key: key("event", event), value: { sql: body } });
    const receipt = inputs && recipe.mode === "direct" ? `${read(literal(key("event", event)))}\n` : "";
    return `IF ${group.when} THEN\n${receipt}${body}\nEND IF;`;
  });
  if (inputs) {
    if (recipe.mode === "dispatch") {
      const prefix = key("event").slice(0, -1) + ",";
      blocks.unshift(read(`${literal(prefix)} || COALESCE(to_json(cortex_event)::text, 'null') || ']'`));
    } else {
      inputs.cells.push({ key: key("delivery"), value: [...events].map(([event, group]) => ({ event, when: group.when })) });
      blocks.unshift(read(literal(key("delivery"))));
    }
  }
  if (recipe.mode === "dispatch") blocks.push("RETURN NULL;");
  return blocks.join("\n");
}

export function compileCortexSql(sql: string, options: CortexCompileOptions = {}): string {
  // Airlock's upgrade nests the trigger inside EXECUTE and DO string literals.
  // The quote sentinel carries that escaping depth through CUE's SQL wrappers.
  const result = sql.replace(/^[\t ]*@PRONTO_XSTATE('+)([A-Za-z0-9+/=]+)\1$/gm, (_, quotes: string, payload: string) => {
    const depth = Math.log2(quotes.length);
    if (!Number.isInteger(depth)) throw Error("invalid Cortex SQL literal depth");
    let compiled = compileCortexRecipe(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), (c) => c.charCodeAt(0)))), options);
    for (let n = 0; n < depth; n++) compiled = compiled.replaceAll("\\", "\\\\").replaceAll("'", "''");
    return compiled;
  });
  if (result.includes("@PRONTO_XSTATE")) throw Error("malformed Cortex SQL compiler input");
  return result;
}

export function compileCortexInputSql(source: string, options: { namespace: string; trace?: boolean }): {
  sql: string;
  cells: CortexInputDefinition[];
  compatibility: string;
} {
  const cells: CortexInputDefinition[] = [];
  const sql = compileCortexSql(source, { trace: options.trace, inputs: { namespace: options.namespace, cells } });
  const unique = new Map<string, CortexInputDefinition>();
  for (const cell of cells) {
    const prior = unique.get(cell.key);
    if (prior && JSON.stringify(prior.value) !== JSON.stringify(cell.value)) throw Error(`conflicting Cortex input definition: ${cell.key}`);
    unique.set(cell.key, cell);
  }
  const compatibility = source.replace(/^[\t ]*@PRONTO_XSTATE('+)([A-Za-z0-9+/=]+)\1$/gm, (_, quotes: string, payload: string) => {
    const recipe: CortexSqlRecipe = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), (c) => c.charCodeAt(0))));
    return JSON.stringify(["cortex-input-v1", quotes.length, options.namespace, recipe.field, recipe.mode, recipe.state]);
  });
  return { sql, cells: [...unique.values()], compatibility };
}

export function installCortexInputSql(cells: CortexInputDefinition[], options: { resetReads?: boolean } = {}): string {
  return `CREATE SCHEMA IF NOT EXISTS machine_test;
CREATE TABLE IF NOT EXISTS machine_test.cortex_definitions (key text PRIMARY KEY, value jsonb NOT NULL);
CREATE TABLE IF NOT EXISTS machine_test.cortex_reads (key text PRIMARY KEY, present boolean NOT NULL, value jsonb);
CREATE OR REPLACE FUNCTION machine_test.cortex_read(input_key text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  input_present boolean;
  input_value jsonb;
  receipt jsonb;
BEGIN
  SELECT EXISTS (SELECT FROM machine_test.cortex_definitions WHERE key = input_key),
    (SELECT value FROM machine_test.cortex_definitions WHERE key = input_key)
  INTO input_present, input_value;
  receipt := jsonb_build_object('key', input_key, 'present', input_present, 'value', input_value);
  INSERT INTO machine_test.cortex_reads(key, present, value)
  VALUES (input_key, input_present, input_value)
  ON CONFLICT (key) DO UPDATE SET present = EXCLUDED.present, value = EXCLUDED.value;
  IF current_setting('machine_test.notice_reads', true) = 'on' THEN
    RAISE NOTICE 'machine_test.cortex_read' USING DETAIL = receipt::text;
  END IF;
END;
$$;
${options.resetReads === false ? "" : "DELETE FROM machine_test.cortex_reads;"}
DELETE FROM machine_test.cortex_definitions;
${cells.length ? `INSERT INTO machine_test.cortex_definitions(key, value) VALUES\n${cells.map((cell) => `(${literal(cell.key)}, ${literal(JSON.stringify(cell.value))}::jsonb)`).join(",\n")};` : ""}`;
}

function cortexTraceInsertSql(recipe: CortexSqlRecipe, transition: SqlTransition, branch: number, target: string, key: string): string {
  return `INSERT INTO machine_test.cortex_trace(state, field, event, branch, key, index, target, relation, row_key, payload)
VALUES (${literal(recipe.state)}, ${literal(recipe.field)}, ${literal(transition.event)}, ${branch}, ${literal(transition.key ?? transition.event)}, ${transition.index ?? branch}, ${literal(target)}, TG_RELID::regclass::text, to_jsonb(NEW)->${literal(key)}, cortex_payload);`;
}

export function installCortexTraceSql(): string {
  return `CREATE SCHEMA IF NOT EXISTS machine_test;
CREATE TABLE IF NOT EXISTS machine_test.cortex_trace (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  state text NOT NULL,
  field text NOT NULL,
  event text NOT NULL,
  branch integer NOT NULL,
  key text NOT NULL,
  index integer NOT NULL,
  target text NOT NULL,
  relation text NOT NULL,
  row_key jsonb,
  payload jsonb
);`;
}
