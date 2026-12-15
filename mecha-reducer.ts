import { createHash } from "node:crypto";
import { MECHA_NAME } from "./mecha-spec.ts";
import type { MechaPorts, MechaPortSql } from "./mecha-ports.ts";
import { jessieFacts } from "./jessie.ts";
import { partsOf } from "./mecha-surface.ts";
import { carries, contracted } from "./mecha-contracts.ts";
// Read as text, so it loads wherever this module does (an app's tests take it
// by URL); deno.lock records the module import of the same file, not the text.
import "./mecha-runtime.js";
import runtime from "./mecha-runtime.js" with { type: "text" };
import { mechaXStateSource } from "./mecha-xstate.ts";

export function sesLockdownGuard(ses: string): string {
  const tag = createHash("sha256").update(ses).digest("hex").slice(0, 16);
  return [
    `if (!globalThis.__prontoHybridSES) {`,
    `  ${ses}`,
    `  lockdown({errorTaming: 'unsafe'});`,
    `  Object.defineProperty(globalThis, '__prontoHybridSES', {value: ${JSON.stringify(tag)}});`,
    `} else if (globalThis.__prontoHybridSES !== ${JSON.stringify(tag)}) {`,
    `  throw new Error('stale PLV8 SES runtime; reconnect');`,
    `}`,
  ].join("\n");
}

/** Emits the plv8 statements that bind `binding` to a fresh `make()` of `script`, which must evaluate
 * to a factory. Reused per connection: the compartment, the parsed script and whatever the factory
 * closes over outside itself (platform code and data). Never reused: what `make()` builds, so an app
 * module's top-level state is fresh, and charged to fuel, on every call. The cache is on plv8's
 * per-connection `globalThis`, one entry per `identity`, replaced when its digest (the script, the
 * fuel and this wrapper's own text) changes, so a redefined function never runs stale rules. The
 * compartment's global is hardened. An entry is not re-entrant: its fuel is one counter, which is
 * safe while the compartment has no endowment that can call back into SQL. */
export function cachedCompartment(o: {identity: string; script: string; fuel: number; message: string; binding: string}): string {
  const emit = (digest: string) => [
    `if (!Object.prototype.hasOwnProperty.call(globalThis, '__prontoCompartments')) {`,
    `  Object.defineProperty(globalThis, '__prontoCompartments', {value: new Map()});`,
    `}`,
    `let entry = globalThis.__prontoCompartments.get(${JSON.stringify(o.identity)});`,
    `if (entry === undefined || entry.digest !== ${JSON.stringify(digest)}) {`,
    `  entry = (() => {`,
    `    let spent = 0;`,
    `    const meter = harden(() => { if (++spent > ${o.fuel}) throw new RangeError(${JSON.stringify(o.message)}); });`,
    `    const reset = harden(() => { spent = 0; });`,
    `    const cage = new Compartment();`,
    `    Object.defineProperty(cage.globalThis, '__fuel', {value: meter, writable: false, configurable: false});`,
    `    const make = cage.evaluate(${JSON.stringify(o.script)});`,
    `    harden(cage.globalThis);`,
    `    return harden({digest: ${JSON.stringify(digest)}, make, reset});`,
    `  })();`,
    `  globalThis.__prontoCompartments.set(${JSON.stringify(o.identity)}, entry);`,
    `}`,
    `entry.reset();`,
    `const ${o.binding} = entry.make();`,
  ].join("\n");
  return emit(createHash("sha256").update(emit("")).digest("hex").slice(0, 32));
}

export type Shape =
  | { type: "string"; maxLength: number; values?: string[] }
  | { type: "integer"; min: number; max: number }
  | { type: "boolean" }
  | { type: "array"; maxItems: number; items: Shape }
  | { type: "object"; fields: Record<string, Shape> };
export type MechaReducerMachine = {
  name: string;
  version: number;
  fuel: number;
  entropy?: number;
  initial: string;
  initialize?: {reduce: string; input: Shape};
  ports?: MechaPorts;
  state: Shape;
  view: Shape;
  public?: Shape;
  contracts?: Record<string, { reads: string[]; writes?: string[]; reason?: string }>;
  events: Record<string, { tier: "omnishell" | "mecha"; payload: Shape }>;
  mecha?: {ports?: MechaPortSql; locks: string; transitions: {phase: string; event: string; requires?: {sql: string; reason: string}[]; sql: string}[]};
  /** XState's `delays`: milliseconds, or the context field holding them. */
  delays?: Record<string, number | string>;
  /** A state named `a.b` is the child `b` of the compound state `a`, whose
   * `initial` names the child (`a.b`) its entry lands in. */
  states: Record<string, {
    final: boolean;
    initial?: string;
    always?: { target: string; guard?: string[]; reduce?: string }[];
    after?: Record<string, { target?: string; guard?: string[]; reduce?: string; reenter?: boolean; requires?: unknown; actions?: unknown }[]>;
    on: Record<string, { target?: string; reenter?: boolean; guard?: string[]; reduce?: string; requires?: { sql: string; reason: string }[] }>;
  }>;
};

/** Whether a machine starts timers: some state declares XState's `after`. */
export const timed = (m: MechaReducerMachine) => Object.values(m.states).some(state => Object.keys(state.after ?? {}).length > 0);

const literal = (s: string) => `'${s.replaceAll("'", "''")}'`;

/** The columns a machine's surface entities declare past the protocol's own,
 * each filled from the projection's field of the same name. */
export type Surface = { seat: string[]; public?: string[] };

/** The terminal's fuel instrumentation (omnishell's instrument.ts) and the
 * SES the rules are hardened under (omnishell's vendored ses.umd.min.js),
 * passed in because an installed pronto has no sibling tree to read them
 * from: the caller reads them where mise puts the interpreter. */
export interface Terminal {
  instrument: (source: string) => string;
  ses: string;
}

/** What a machine's schema is commented with when its migration builds it,
 * and what every tier's engine install is held to before it replaces the
 * machine's code: a changed protocol is a migration's to carry. */
export function mechaProtocol(spec: { name: string; version: number }): string {
  return `Hybrid ${spec.name} protocol ${spec.version}; no public canonical-state access`;
}

export async function compileMechaReducer(
  spec: MechaReducerMachine,
  source: string,
  terminal: Terminal,
  surface: Surface = { seat: [], public: [] },
  options: { serverOnly?: boolean; beforeTransitionSql?: string; afterTransitionSql?: string } = {},
): Promise<{ source: string; sql: string; engine: string; upgrade: string }> {
  if (!MECHA_NAME.test(spec.name)) throw new Error("invalid mecha name");
  if (!Number.isSafeInteger(spec.version) || spec.version < 1) throw new Error("invalid mecha version");
  if (!Number.isSafeInteger(spec.fuel) || spec.fuel < 1 || spec.fuel > 1000000) throw new Error("invalid mecha fuel");
  const entropy = spec.entropy ?? 0;
  if (!Number.isInteger(entropy) || entropy < 0 || entropy > 1024) throw new Error("invalid mecha entropy");
  if (spec.state.type !== "object" || spec.state.fields.phase?.type !== "string") throw new Error("mecha state requires a phase string");
  if (spec.view.type !== "object") throw new Error("mecha view requires an object");
  if (!Object.hasOwn(spec.states, spec.initial) || spec.states[spec.initial].initial !== undefined) throw new Error("mecha initial state is missing");
  for (const [name, state] of Object.entries(spec.states)) {
    const parent = name.includes(".") ? name.slice(0, name.lastIndexOf(".")) : undefined;
    if (parent !== undefined && !Object.hasOwn(spec.states, parent)) throw new Error(`mecha state ${name} has no parent ${parent}`);
    if (state.initial !== undefined && (!Object.hasOwn(spec.states, state.initial) || !state.initial.startsWith(`${name}.`) || state.initial.slice(name.length + 1).includes("."))) throw new Error(`mecha state ${name} enters no child ${state.initial}`);
    if (state.final && (Object.keys(state.on).length || state.always?.length)) throw new Error(`mecha final state ${name} has transitions`);
    for (const arrow of state.always ?? []) {
      if (!Object.hasOwn(spec.states, arrow.target)) throw new Error(`mecha missing target ${arrow.target}`);
    }
    for (const [event, arrow] of Object.entries(state.on)) {
      if (!Object.hasOwn(spec.events, event)) throw new Error(`mecha undeclared event ${event}`);
      if (arrow.target !== undefined && !Object.hasOwn(spec.states, arrow.target)) throw new Error(`mecha missing target ${arrow.target}`);
    }
    for (const [delay, arrows] of Object.entries(state.after ?? {})) {
      if (state.final) throw new Error(`mecha final state ${name} starts a timer`);
      if (!/^(0|[1-9][0-9]{0,11})$/.test(delay)) {
        const value = spec.delays?.[delay];
        if (value === undefined) throw new Error(`mecha ${name} waits on delay ${delay}, which delays does not declare`);
        if (typeof value === "string" && (spec.state.type !== "object" || spec.state.fields[value]?.type !== "integer")) throw new Error(`mecha delay ${delay} names ${value}, which is no integer the context holds`);
        if (typeof value === "number" && (!Number.isSafeInteger(value) || value < 0)) throw new Error(`mecha delay ${delay} is not a duration`);
      }
      for (const arrow of arrows) {
        if (arrow.target !== undefined && !Object.hasOwn(spec.states, arrow.target)) throw new Error(`mecha missing target ${arrow.target}`);
        if (arrow.requires !== undefined || arrow.actions !== undefined) throw new Error(`mecha ${name}.after.${delay}: a timer's transition runs the rules' guards and actions, not the database's`);
      }
    }
  }
  for (const event of Object.values(spec.events)) {
    if (!["omnishell", "mecha"].includes(event.tier) || event.payload.type !== "object") throw new Error("invalid mecha event declaration");
  }
  contracted(spec);
  const unread = carries(spec);
  if (unread.length) throw new Error(`mecha contracts: ${unread[0]}`);
  const facts = jessieFacts(source, "handler");
  if (facts.references.length) throw new Error(`mecha rules reach ${facts.references.join(", ")}`);
  const script = `(() => {
    const spec = harden(${JSON.stringify(spec, (_key, value) => value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value)});
    const Statechart = harden((${mechaXStateSource}).Statechart);
    const runtime = harden(${runtime.trim()});
    return () => {
      const rules = harden(${terminal.instrument(`(() => { ${source}\n })()`)});
      for (const name of ['project', 'invariant', ...(spec.public ? ['publish'] : []), ...(spec.initialize ? [spec.initialize.reduce] : []), ...Object.values(spec.states).flatMap(s => [...Object.values(s.on), ...(s.always ?? [])].flatMap(t => [...(t.reduce ? [t.reduce] : []), ...(t.guard ?? [])]))]) {
        if (!Object.prototype.hasOwnProperty.call(rules, name) || typeof rules[name] !== 'function') throw new Error('mecha missing function ' + name);
      }
      const execute = runtime(spec, rules, Statechart);
      return json => {
        const answer = execute(JSON.parse(json));
        __fuel();
        return JSON.stringify(answer);
      };
    };
  })()`;
  // Schema, protocol marker and SES guard survive function replacement in live databases;
  // digest-pinning __prontoHybridSES prevents a pooled PLV8 session locked down under an
  // older SES bundle from silently skipping lockdown and evaluating on stale intrinsics.
  const schema = `hybrid_${spec.name}`;
  const body = `
"use strict";
${sesLockdownGuard(terminal.ses)}
${cachedCompartment({identity: schema, script, fuel: spec.fuel, message: 'mecha fuel exhausted', binding: 'run'})}
return run(input);
`;
  // An app's strings must never terminate either SQL function body.
  let tag = "$mecha$";
  while (body.includes(tag)) tag = tag.slice(0, -1) + "_$";
  const mecha = spec.mecha ?? {locks: "", transitions: []};
  const branches = mecha.transitions.map(t => {
    if (!spec.states[t.phase]?.on[t.event]) throw new Error("Mecha effect names an undeclared transition");
    // A compound state's transition is taken from any of its children that
    // does not take the event itself.
    if (Object.entries(spec.states).some(([name, state]) => name.startsWith(`${t.phase}.`) && state.on[t.event])) throw new Error(`mecha ${t.phase}.${t.event}: a child takes the event too, so its database guard or action cannot tell which ran`);
    const phase = spec.states[t.phase].initial === undefined ? `game.state->>'phase' = ${literal(t.phase)}` : `starts_with(game.state->>'phase', ${literal(`${t.phase}.`)})`;
    return `IF ${phase} AND request->'event'->>'kind' = ${literal(t.event)} THEN
      ${t.requires?.length ? `${t.requires.map((r, i) => `${i ? "ELSIF" : "IF"} (${r.sql}) IS NOT TRUE THEN
        reduced := jsonb_build_object('kind', 'rejected', 'reason', ${literal(r.reason)});
      `).join("")}ELSE
        ${t.sql}
      END IF;` : t.sql}
    END IF;`;
  }).join("\n");
  const seatColumns = ["id", "instance_id", "actor", "seat", "revision", "phase", "view", ...surface.seat];
  const publicColumns = ["id", ...(surface.public ?? [])];
  const upsert = (columns: string[]) => columns.filter(c => c !== "id").map(c => `"${c}" = EXCLUDED."${c}"`).join(", ");
  // The surface's parts, as the surface check reads them: a trigger on a
  // table the machine has no part in would fail the migration.
  const parts = options.serverOnly ? [] : partsOf(spec);
  const protocol = literal(mechaProtocol(spec));
  const isolation = options.serverOnly ? "serializable" : "read committed";
  // pljs rounds JSONB numbers through float8_numeric. Only the compartment
  // parses and serializes the typed reducer values. Digest both functions.
  const engine = `CREATE OR REPLACE FUNCTION ${schema}.engine_text(input text) RETURNS text LANGUAGE plv8 AS ${tag}${body}${tag};
REVOKE ALL ON FUNCTION ${schema}.engine_text(text) FROM PUBLIC;
CREATE OR REPLACE FUNCTION ${schema}.engine(input jsonb) RETURNS jsonb LANGUAGE sql AS $wrapper$
SELECT ${schema}.engine_text(input::text)::jsonb
$wrapper$;`;
  // A new protocol is a migration's to carry instances forward, refused here
  // rather than half applied.
  const guard = `DO $protocol$ BEGIN
  IF to_regnamespace(${literal(schema)}) IS NOT NULL AND obj_description(to_regnamespace(${literal(schema)}), 'pg_namespace') IS DISTINCT FROM ${protocol} THEN
    RAISE EXCEPTION '${schema} holds instances of another protocol than ${spec.version}' USING ERRCODE = '55000';
  END IF;
END $protocol$;`;
  // The engine over a database the step built: what every migrate installs
  // after the migrations, so the engine a database runs is the one the
  // program compiles to now (write.ts's engines.sql). A machine whose schema
  // no migration built has nothing to install over.
  const upgrade = `DO $schema$ BEGIN
  IF to_regnamespace(${literal(schema)}) IS NULL THEN
    RAISE EXCEPTION '${schema} does not exist: a migration creates a machine''s schema before its engine installs' USING ERRCODE = '55000';
  END IF;
END $schema$;
${guard}
${engine}
REVOKE ALL ON FUNCTION ${schema}.engine(jsonb) FROM PUBLIC;`;
  const sql = `
-- tier: container
CREATE EXTENSION IF NOT EXISTS plv8;
-- tier: any
-- Run again on a database it built, as each release runs it, this replaces the
-- machine's code and keeps its instances: its tables keep the shape they were
-- made with, and each instance the protocol it was made under.
${guard}
CREATE SCHEMA IF NOT EXISTS ${schema};
REVOKE ALL ON SCHEMA ${schema} FROM PUBLIC;
${options.serverOnly ? `-- Durable publication and its receipt share the caller's serializable transaction.` : `-- A machine's steps run read committed, ordered by locks rather than by a
-- snapshot: a step holds each player of its instance (hold) before it locks
-- any row, so two steps sharing a player run one after the other, and a check
-- reading that player's other instances (seated elsewhere, unavailable) reads
-- them settled. Steps sharing no player share no lock and never abort each
-- other. Under serializable they did: PostgreSQL locks a serializable read by
-- index page, so two players writing their own rows of one small table read
-- each other's page, one was aborted for a conflict no data caused, and the
-- writer took the abort as final. The roles that drive a step, app_user through
-- the gateway and service for the ticker, keep the database's default, which a
-- database built when they were serializable gets back here.
DO $isolation$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_user') THEN ALTER ROLE app_user RESET default_transaction_isolation; ALTER ROLE app_user RESET enable_seqscan; END IF;
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'service') THEN ALTER ROLE service RESET default_transaction_isolation; ALTER ROLE service RESET enable_seqscan; END IF;
END $isolation$;
-- A step that waited for a player must read what that player's last step
-- left, which a snapshot taken before the wait would not show.`}
CREATE OR REPLACE FUNCTION ${schema}.serial() RETURNS void LANGUAGE plpgsql AS $serial$
BEGIN
  IF current_setting('transaction_isolation') <> '${isolation}' THEN
    RAISE EXCEPTION 'a ${spec.name} step runs ${isolation}, not %', current_setting('transaction_isolation') USING ERRCODE = '25000';
  END IF;
END;
$serial$;
-- A player's lock, the same in every machine's schema: an advisory lock held
-- to the end of the transaction, keyed by the player and taken in key order,
-- so two steps holding several never wait on each other's. One call takes a
-- step's whole set: a second would take its keys out of order.
CREATE OR REPLACE FUNCTION ${schema}.hold(actors uuid[]) RETURNS void LANGUAGE plpgsql AS $hold$
DECLARE k integer;
BEGIN
  FOR k IN SELECT DISTINCT hashtext(a::text) FROM unnest(actors) a WHERE a IS NOT NULL ORDER BY 1 LOOP
    PERFORM pg_advisory_xact_lock(hashtext('mecha player'), k);
  END LOOP;
END;
$hold$;
REVOKE ALL ON FUNCTION ${schema}.hold(uuid[]) FROM PUBLIC;
-- An instance's players, and one about to join it.
CREATE OR REPLACE FUNCTION ${schema}.hold_instance(room uuid, joining uuid DEFAULT NULL) RETURNS void LANGUAGE plpgsql AS $hold_instance$
BEGIN
  PERFORM ${schema}.hold(ARRAY(SELECT m.actor FROM ${schema}.member m WHERE m.instance_id = room) || joining);
END;
$hold_instance$;
REVOKE ALL ON FUNCTION ${schema}.hold_instance(uuid, uuid) FROM PUBLIC;
-- A step's time: the transaction's, the same on every read in it, so every
-- check in one step agrees on it, and no session can set it. A step a timer
-- delivers is given the tick's time instead (dispatch's at), so a deadline
-- is decided on the ticker's clock alone.
CREATE OR REPLACE FUNCTION ${schema}.clock() RETURNS bigint LANGUAGE sql STABLE AS $clock$
SELECT floor(extract(epoch FROM transaction_timestamp()) * 1000)::bigint;
$clock$;
REVOKE ALL ON FUNCTION ${schema}.clock() FROM PUBLIC;
${entropy ? `CREATE OR REPLACE FUNCTION ${schema}.draw() RETURNS text LANGUAGE sql AS $draw$
SELECT left(string_agg(substr(hex, 1, 12) || substr(hex, 14, 3) || substr(hex, 18), ''), ${entropy * 2})
FROM (SELECT replace(gen_random_uuid()::text, '-', '') AS hex FROM generate_series(1, ${Math.ceil(entropy * 2 / 30)})) random;
$draw$;
REVOKE ALL ON FUNCTION ${schema}.draw() FROM PUBLIC;
` : ""}CREATE TABLE IF NOT EXISTS ${schema}.instance (
  id uuid PRIMARY KEY,
  version integer NOT NULL CHECK (version = ${spec.version}),
  revision bigint NOT NULL DEFAULT 0 CHECK (revision >= 0),
  state jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS ${schema}.member (
  instance_id uuid NOT NULL REFERENCES ${schema}.instance,
  actor uuid NOT NULL,
  seat text NOT NULL,
  PRIMARY KEY(instance_id, actor), UNIQUE(instance_id, seat)
);
-- An actor's seats across instances (an admission asks whether one sits elsewhere),
-- read by index so a step locks that actor's rows and no one else's.
CREATE INDEX IF NOT EXISTS member_actor ON ${schema}.member (actor);
CREATE TABLE IF NOT EXISTS ${schema}.receipt (
  instance_id uuid NOT NULL REFERENCES ${schema}.instance,
  actor uuid NOT NULL,
  command_id text NOT NULL,
  request jsonb NOT NULL,
  result jsonb NOT NULL,
  -- What the step was given beside its request, so it replays.
  now bigint NOT NULL,
  entropy text,
  PRIMARY KEY(instance_id, actor, command_id)
);
-- The step's engine is the tier's. PostgreSQL runs the rules in plv8, inside
-- the fence; the edge object creates ${schema}.engine over its host import
-- when it boots (mecha-edge's machines.ts); the browser tier has no engine and
-- steps nothing. plpgsql resolves the engine when a step runs, so the step is
-- declared once, on every tier, before any engine exists.
-- tier: container
${engine}
REVOKE ALL ON FUNCTION ${schema}.engine(jsonb) FROM PUBLIC;
-- tier: any
CREATE OR REPLACE FUNCTION ${schema}.step(input jsonb) RETURNS jsonb LANGUAGE plpgsql AS $step$
BEGIN RETURN ${schema}.engine(input); END;
$step$;
REVOKE ALL ON FUNCTION ${schema}.step(jsonb) FROM PUBLIC;

${options.serverOnly ? "" : `-- What every member and, where declared, everyone reads of the instance: its
-- seats' rows, each column of the surface filled from the view's field of
-- the same name.
CREATE OR REPLACE FUNCTION ${schema}.settle(game ${schema}.instance, projected jsonb) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ${schema} AS $settle$
BEGIN
  INSERT INTO public.${spec.name}_seat AS v (${seatColumns.map(c => `"${c}"`).join(", ")})
    SELECT ${seatColumns.map(c => `r."${c}"`).join(", ")} FROM jsonb_array_elements(projected->'views') p
    JOIN ${schema}.member m ON m.instance_id = game.id AND m.seat = p->>'viewer'
    CROSS JOIN LATERAL jsonb_populate_record(NULL::public.${spec.name}_seat, (p->'value') || jsonb_build_object(
      'id', game.id::text || '/' || m.seat, 'instance_id', game.id, 'actor', m.actor, 'seat', m.seat,
      'revision', game.revision::text, 'phase', game.state->>'phase', 'view', p->'value')) r
    ON CONFLICT (id) DO UPDATE SET ${upsert(seatColumns)};
${spec.public ? `  IF projected->'public' = 'null'::jsonb THEN
    DELETE FROM public.${spec.name}_public WHERE id = game.id::text;
  ELSE
    INSERT INTO public.${spec.name}_public AS v (${publicColumns.map(c => `"${c}"`).join(", ")})
      SELECT ${publicColumns.map(c => `r."${c}"`).join(", ")}
      FROM jsonb_populate_record(NULL::public.${spec.name}_public, (projected->'public') || jsonb_build_object('id', game.id::text)) r
      ON CONFLICT (id) DO UPDATE SET ${upsert(publicColumns) || `"id" = EXCLUDED."id"`};
  END IF;
` : ""}END;
$settle$;
REVOKE ALL ON FUNCTION ${schema}.settle(${schema}.instance, jsonb) FROM PUBLIC;
`}

CREATE OR REPLACE FUNCTION ${schema}.dispatch(instance_id uuid, actor uuid, command_id text, request jsonb, tier text, at bigint DEFAULT NULL)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, ${schema}
SET statement_timeout = '5s'
SET lock_timeout = '2s'
AS $dispatch$
DECLARE
  game ${schema}.instance;
  prior ${schema}.receipt;
  seat text;
  answer jsonb;
  reduced jsonb;
  recipients jsonb;
  now_ms bigint;
  drawn text;
  prepared_revision bigint;
BEGIN
  PERFORM ${schema}.serial();
  PERFORM ${schema}.hold_instance(instance_id);
  ${mecha.locks ? `SELECT * INTO STRICT game FROM ${schema}.instance i WHERE i.id = instance_id;
  IF tier = 'omnishell' AND NOT EXISTS (SELECT FROM ${schema}.member m WHERE m.instance_id = game.id AND m.actor = dispatch.actor) THEN
    RAISE EXCEPTION 'not a member' USING ERRCODE = '42501';
  END IF;
  prepared_revision := game.revision;
  ${mecha.locks}` : ""}
  SELECT * INTO STRICT game FROM ${schema}.instance i WHERE i.id = instance_id FOR UPDATE;
  IF tier = 'omnishell' THEN
    SELECT m.seat INTO seat FROM ${schema}.member m WHERE m.instance_id = game.id AND m.actor = dispatch.actor;
    IF seat IS NULL THEN RAISE EXCEPTION 'not a member' USING ERRCODE = '42501'; END IF;
  ELSIF tier <> 'mecha' THEN
    RAISE EXCEPTION 'invalid tier';
  END IF;
  now_ms := coalesce(at, ${schema}.clock());
  SELECT * INTO prior FROM ${schema}.receipt r WHERE r.instance_id = game.id AND r.actor = dispatch.actor AND r.command_id = dispatch.command_id;
  IF FOUND THEN
    IF prior.request <> request THEN RAISE EXCEPTION 'command id reused with different input' USING ERRCODE = '22023'; END IF;
    RETURN prior.result;
  END IF;
  IF request->>'version' IS DISTINCT FROM game.version::text THEN
    answer := jsonb_build_object('kind', 'rejected', 'reason', 'protocol_version');
  ELSIF request->>'expected_revision' IS DISTINCT FROM game.revision::text THEN
    answer := jsonb_build_object('kind', 'rejected', 'reason', 'stale_revision');
  ELSE
    ${mecha.locks ? `IF prepared_revision <> game.revision THEN
      RAISE EXCEPTION 'Mecha lock inputs changed; retry the command' USING ERRCODE = '40001';
    END IF;` : ""}
    ${entropy ? `drawn := ${schema}.draw();
    ` : ""}SELECT coalesce(jsonb_agg(m.seat ORDER BY m.seat), '[]'::jsonb) INTO recipients FROM ${schema}.member m WHERE m.instance_id = game.id;
    reduced := ${schema}.step(jsonb_build_object(
      'state', game.state,
      'event', request->'event',
      'context', jsonb_build_object('actor', seat, 'tier', tier, 'now', now_ms${entropy ? `, 'entropy', drawn` : ""}),
      'viewers', recipients
    ));
    IF reduced->>'kind' = 'accepted' THEN
      ${options.beforeTransitionSql ?? ""}
      ${branches}
    END IF;
    IF reduced->>'kind' = 'accepted' THEN
      UPDATE ${schema}.instance i SET state = reduced->'state', revision = i.revision + 1 WHERE i.id = game.id
        ${options.afterTransitionSql ? `RETURNING i.revision INTO STRICT game.revision;
      ${options.afterTransitionSql}
      game.state := reduced->'state';` : `RETURNING i.* INTO STRICT game;`}
${options.serverOnly ? "" : `      PERFORM ${schema}.settle(game, reduced);`}
${timed(spec) ? `      -- The timers the step's entries started and its exits cancelled, each
      -- measured from the step's time.
      PERFORM ${schema}.arm(game.id, game.revision, reduced->'actions', now_ms);
` : ""}      answer := jsonb_build_object('kind', 'accepted');
    ELSIF reduced->>'kind' = 'rejected' THEN
      answer := reduced;
    ELSE
      RAISE EXCEPTION 'invalid mecha result';
    END IF;
  END IF;
  answer := answer || jsonb_build_object('command_id', command_id, 'revision', game.revision::text);
  INSERT INTO ${schema}.receipt (instance_id, actor, command_id, request, result, now, entropy)
    VALUES (game.id, actor, command_id, request, answer, now_ms, drawn);
  RETURN answer;
END;
$dispatch$;
REVOKE ALL ON FUNCTION ${schema}.dispatch(uuid, uuid, text, jsonb, text, bigint) FROM PUBLIC;

CREATE OR REPLACE FUNCTION ${schema}.deliver(instance_id uuid, event jsonb, at bigint DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ${schema} AS $deliver$
DECLARE revision bigint; answer jsonb;
BEGIN
  -- Locked as dispatch will lock it, so the revision read is the one it checks.
  PERFORM ${schema}.hold_instance(instance_id);
  SELECT i.revision INTO STRICT revision FROM ${schema}.instance i WHERE i.id = instance_id FOR UPDATE;
  -- One delivery is accepted per revision, so the revision names it.
  answer := ${schema}.dispatch(instance_id, '00000000-0000-0000-0000-000000000000', 'mecha/' || revision::text,
    jsonb_build_object('version', ${spec.version}, 'expected_revision', revision::text, 'event', event), 'mecha', at);
  IF answer->>'kind' IS DISTINCT FROM 'accepted' THEN
    RAISE EXCEPTION 'Mecha delivery refused: %', answer USING ERRCODE = 'check_violation';
  END IF;
END;
$deliver$;
REVOKE ALL ON FUNCTION ${schema}.deliver(uuid, jsonb, bigint) FROM PUBLIC;

${parts.includes("command") ? `-- A command row is the browser's whole request: inserting it dispatches it,
-- and the receipt is stamped on the row in the same transaction.
CREATE OR REPLACE FUNCTION ${schema}.command() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, ${schema} AS $command$
DECLARE answer jsonb;
BEGIN
  answer := ${schema}.dispatch(NEW.instance_id, NEW.actor, NEW.id, NEW.request::jsonb, 'omnishell');
  UPDATE public.${spec.name}_command c SET outcome = answer->>'kind', reason = coalesce(answer->>'reason', ''),
    revision = (answer->>'revision')::bigint WHERE c.id = NEW.id;
  RETURN NULL;
END;
$command$;
REVOKE ALL ON FUNCTION ${schema}.command() FROM PUBLIC;
CREATE OR REPLACE TRIGGER ${spec.name}_command_dispatch AFTER INSERT ON public.${spec.name}_command
  FOR EACH ROW EXECUTE FUNCTION ${schema}.command();` : ""}
${options.serverOnly ? "" : `-- Readers write only commands; everything else on the surface is the
-- machine's, written from inside its SECURITY DEFINER functions.
CREATE OR REPLACE FUNCTION ${schema}.sealed() RETURNS trigger LANGUAGE plpgsql AS $sealed$
BEGIN
  IF current_user::text IN ('app_user', 'anon') THEN RAISE EXCEPTION '% rows are the machine''s', TG_TABLE_NAME USING ERRCODE = '42501'; END IF;
  RETURN CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
END;
$sealed$;
${parts.includes("command") ? `CREATE OR REPLACE TRIGGER ${spec.name}_command_sealed BEFORE UPDATE OR DELETE ON public.${spec.name}_command
  FOR EACH ROW EXECUTE FUNCTION ${schema}.sealed();` : ""}
${parts.includes("seat") ? `CREATE OR REPLACE TRIGGER ${spec.name}_seat_sealed BEFORE INSERT OR UPDATE OR DELETE ON public.${spec.name}_seat
  FOR EACH ROW EXECUTE FUNCTION ${schema}.sealed();` : ""}
${spec.public ? `CREATE OR REPLACE TRIGGER ${spec.name}_public_sealed BEFORE INSERT OR UPDATE OR DELETE ON public.${spec.name}_public
  FOR EACH ROW EXECUTE FUNCTION ${schema}.sealed();` : ""}
`}
${options.serverOnly ? `DO $private$
DECLARE relation record; grant_ record;
BEGIN
  FOR relation IN
    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${literal(schema)} AND c.relkind IN ('r', 'p')
  LOOP
    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', ${literal(schema)}, relation.relname);
  END LOOP;
  FOR grant_ IN
    SELECT DISTINCT 'SCHEMA' AS kind, quote_ident(n.nspname) AS name, a.grantee
      FROM pg_namespace n, aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
      WHERE n.nspname = ${literal(schema)} AND a.grantee <> n.nspowner
    UNION
    SELECT DISTINCT 'TABLE', format('%I.%I', n.nspname, c.relname), a.grantee
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace,
        aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
      WHERE n.nspname = ${literal(schema)} AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.grantee <> c.relowner
    UNION
    SELECT DISTINCT 'FUNCTION', p.oid::regprocedure::text, a.grantee
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace,
        aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      WHERE n.nspname = ${literal(schema)} AND a.grantee <> p.proowner
  LOOP
    EXECUTE format('REVOKE ALL ON %s %s FROM %s', grant_.kind, grant_.name,
      CASE WHEN grant_.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(grant_.grantee)) END);
  END LOOP;
END;
$private$;
` : ""}
COMMENT ON SCHEMA ${schema} IS ${protocol};
`;
  return { source: script, sql, engine, upgrade };
}
