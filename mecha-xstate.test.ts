import assert from "node:assert/strict";
import { getQuickJS } from "npm:@tootallnate/quickjs-emscripten@0.23.0";
import { bundleMechaXState } from "./mecha-xstate-bundle.ts";
import { compileMechaReducer, type MechaReducerMachine } from "./mecha-reducer.ts";
import { executeMecha } from "../omnishell/test/mecha-local.ts";
import { run, terminal } from "./mecha-fixtures.ts";

const row = { type: "object" as const, fields: { phase: { type: "string" as const, maxLength: 12, values: ["idle", "choose", "done"] }, count: { type: "integer" as const, min: 0, max: 1000 } } };
const spec: MechaReducerMachine = {
  name: "xstate_probe", version: 1, fuel: 10000, initial: "idle", state: row, view: row,
  events: { GO: { tier: "omnishell", payload: { type: "object", fields: {} } } },
  contracts: { admit: { reads: [], reason: "not_ready" }, increment: { reads: [], writes: ["count"] }, zero: { reads: [] }, one: { reads: [] } },
  states: {
    idle: { final: false, on: { GO: { target: "choose", guard: ["admit"], reduce: "increment" } } },
    choose: { final: false, on: {}, always: [{ target: "idle", guard: ["zero"] }, { target: "done", guard: ["one"], reduce: "increment" }] },
    done: { final: true, on: {} },
  },
};
const rules = `return {invariant: () => true, project: state => state, admit: () => true,
  increment: ({context: state}) => ({...state, count: state.count + 1}), zero: ({context: state}) => state.count === 0, one: ({context: state}) => state.count === 1};`;
const input = () => ({ state: { phase: "idle", count: 0 }, event: { kind: "GO", payload: {} }, context: { tier: "omnishell", actor: "a", now: 0 }, viewers: ["a"] });

Deno.test("the mecha XState expression reproduces the pinned bundle", async () => {
  assert.equal(await bundleMechaXState(), await Deno.readTextFile(new URL("mecha-xstate.js", import.meta.url)));
});

Deno.test("mecha control flow leaves relational actions and requirements with the SQL host", async () => {
  const expanded = structuredClone(spec);
  Object.assign(expanded.states.idle.on.GO, {
    requires: [{sql: "host_admission()", reason: "unavailable"}],
    actions: [{spawn: {machine: "child", id: "host-key", input: {}}}],
  });
  const compiled = await compileMechaReducer(expanded, rules, terminal);
  const answer = await executeMecha(compiled.source, expanded.fuel, input()) as {state: unknown};
  assert.deepEqual(answer.state, {phase: "done", count: 2});
});

Deno.test("mecha XState assigns before automatic guards in SES and QuickJS without host scheduling", async () => {
  const compiled = await compileMechaReducer(spec, rules, terminal);
  const expected = await executeMecha(compiled.source, spec.fuel, input()) as { state: unknown };
  assert.deepEqual(expected.state, { phase: "done", count: 2 });
  const vm = (await getQuickJS()).newContext();
  const evaluate = (source: string) => {
    const result = vm.evalCode(source);
    if (result.error) {
      const message = JSON.stringify(vm.dump(result.error));
      result.error.dispose();
      throw Error(message);
    }
    const value = vm.dump(result.value);
    result.value.dispose();
    return value;
  };
  try {
    evaluate(`globalThis.harden = (value, seen = new Set()) => {
      if (value === null || !['object','function'].includes(typeof value) || seen.has(value)) return value;
      seen.add(value); Object.freeze(value);
      for (const d of Object.values(Object.getOwnPropertyDescriptors(value))) for (const v of [d.value,d.get,d.set]) harden(v,seen);
      return value;
    };
    let spent = 0;
    globalThis.__fuel = () => { if (++spent > ${spec.fuel}) throw Error('fuel exhausted'); };
    const execute = (${compiled.source})();`);
    assert.deepEqual(JSON.parse(evaluate(`execute(${JSON.stringify(JSON.stringify(input()))})`)), expected);
  } finally { vm.dispose(); }
  // A guard is XState's boolean: false refuses with the reason its contract
  // states, and a string, which XState would read as true, is a program error.
  const refused = await compileMechaReducer(spec, rules.replace("admit: () => true", "admit: () => false"), terminal);
  assert.deepEqual(await executeMecha(refused.source, spec.fuel, input()), { kind: "rejected", reason: "not_ready" });
  const worded = await compileMechaReducer(spec, rules.replace("admit: () => true", "admit: () => 'not_ready'"), terminal);
  await assert.rejects(() => executeMecha(worded.source, spec.fuel, input()), /guard admit must return a boolean/);
  const broken = await compileMechaReducer(spec, rules.replace("one: ({context: state}) => state.count === 1", "one: () => 'not_ready'"), terminal);
  await assert.rejects(() => executeMecha(broken.source, spec.fuel, input()), /guard one must return a boolean/);
});

Deno.test({ name: "the generated mecha XState engine executes in native PLV8 and rolls back failures", ignore: !Deno.env.get("CORTEX_NATIVE_PG_CONTAINER"), fn: async () => {
  const container = Deno.env.get("CORTEX_NATIVE_PG_CONTAINER")!;
  const database = `hybrid_xstate_${crypto.randomUUID().replaceAll("-", "")}`;
  const sql = (db: string, source: string) => run("docker", ["exec", "-i", container, "psql", "-XqtA", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", db], source);
  const must = async (db: string, source: string) => {
    const result = await sql(db, source);
    if (!result.ok) throw Error(result.err);
    return result.out;
  };
  const literal = (value: unknown) => `'${JSON.stringify(value).replaceAll("'", "''")}'::jsonb`;
  await must("postgres", `CREATE DATABASE ${database}`);
  try {
    const compiled = await compileMechaReducer(spec, rules, terminal);
    await must(database, `CREATE EXTENSION plv8; CREATE SCHEMA hybrid_xstate_probe; CREATE TABLE changes(n integer); INSERT INTO changes VALUES(0); ${compiled.engine}`);
    const expected = await executeMecha(compiled.source, spec.fuel, input());
    assert.deepEqual(JSON.parse(await must(database, `SELECT hybrid_xstate_probe.engine(${literal(input())});`)), expected);
    const bounds = structuredClone(row);
    bounds.fields.count.min = Number.MIN_SAFE_INTEGER;
    bounds.fields.count.max = Number.MAX_SAFE_INTEGER;
    const wide = { ...spec, state: bounds, view: bounds };
    const exact = await compileMechaReducer(wide, rules, terminal);
    await must(database, exact.engine);
    const project = (count: unknown) => ({ ...input(), event: null, state: { phase: "idle", count } });
    for (const count of [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER - 1]) {
      const result = await must(database, `SELECT hybrid_xstate_probe.engine(${literal(project(count))});`);
      assert.deepEqual(JSON.parse(result), await executeMecha(exact.source, wide.fuel, project(count)));
    }
    for (const count of [0.5, Number.MAX_SAFE_INTEGER + 1, "42", null]) {
      const invalid = await sql(database, `SELECT hybrid_xstate_probe.engine(${literal(project(count))});`);
      assert.equal(invalid.ok, false);
      assert.match(invalid.err, /state.count: invalid integer/);
    }
    const broken = await compileMechaReducer(spec, rules.replace("one: ({context: state}) => state.count === 1", "one: () => 'invalid'"), terminal);
    await must(database, broken.engine);
    const refused = await sql(database, `BEGIN; UPDATE changes SET n=1; SELECT hybrid_xstate_probe.engine(${literal(input())}); COMMIT;`);
    assert.equal(refused.ok, false);
    assert.match(refused.err, /guard one must return a boolean/);
    assert.equal(await must(database, "SELECT n FROM changes"), "0");
  } finally { await must("postgres", `DROP DATABASE ${database} WITH (FORCE)`); }
}});
