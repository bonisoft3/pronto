import assert from "node:assert/strict";
import { PGlite } from "npm:@electric-sql/pglite@0.5.17";
import { compileCortexInputSql, compileCortexRecipe, compileCortexSql, installCortexInputSql, installCortexTraceSql, type CortexSqlRecipe } from "./cortex-machine.ts";

const recipe = (): CortexSqlRecipe => ({
  state: "idle", field: "status", mode: "dispatch",
  states: {
    idle: { entry: [], exit: ["INSERT INTO trace VALUES ('exit');"] },
    active: { entry: ["INSERT INTO trace VALUES ('entry');"], exit: [] },
  },
  transitions: [
    { event: "go", target: "active", guard: "(cortex_payload->>'accept')::boolean", actions: ["INSERT INTO trace VALUES ('transition');"] },
    { event: "go", actions: ["INSERT INTO trace VALUES ('targetless');"] },
  ],
});

const recipeSource = (value: CortexSqlRecipe) =>
  `@PRONTO_XSTATE'${btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))}'`;

Deno.test("Cortex input receipts observe rejected guards and missing dispatch handlers without depending on other events", async () => {
  const db = new PGlite();
  const definition = recipe();
  definition.transitions = [definition.transitions[0], { event: "other", actions: [] }];
  const compile = () => compileCortexInputSql(recipeSource(definition), { namespace: "job" });
  const install = async () => {
    const compiled = compile();
    await db.exec(`${installCortexInputSql(compiled.cells)}
      CREATE OR REPLACE FUNCTION machine() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE cortex_event text := NEW.event; cortex_payload jsonb := jsonb_build_object('accept', NEW.accept); cortex_changed integer := 1;
      BEGIN ${compiled.sql} END $$;`);
    return compiled;
  };
  const reads = async () => (await db.query("SELECT key,present,value FROM machine_test.cortex_reads ORDER BY key")).rows;
  try {
    await db.exec("CREATE TABLE job(id text PRIMARY KEY,status text NOT NULL,event text,accept boolean); CREATE TABLE trace(message text);");
    const before = await install();
    await db.exec(`CREATE TRIGGER machine BEFORE UPDATE ON job FOR EACH ROW EXECUTE FUNCTION machine();
      INSERT INTO job VALUES ('a','idle','go',false);
      UPDATE job SET status=status;`);
    const rejected = await reads();
    assert.deepEqual(rejected, [{ key: before.cells[0].key, present: true, value: before.cells[0].value }]);
    assert.deepEqual((await db.query("SELECT * FROM trace")).rows, []);
    definition.transitions[1].actions = ["INSERT INTO trace VALUES ('unobserved');"];
    const changed = await install();
    assert.equal(changed.compatibility, before.compatibility);
    await db.exec("UPDATE job SET status=status;");
    assert.deepEqual(await reads(), rejected);
    assert.notDeepEqual(changed.cells[1].value, before.cells[1].value);

    await db.exec("DELETE FROM machine_test.cortex_reads; UPDATE job SET event='missing';");
    const absent = await reads();
    const absentKey = JSON.stringify(["job", "status", "dispatch", "idle", "event", "missing"]);
    assert.deepEqual(absent, [{ key: absentKey, present: false, value: null }]);
    definition.transitions.push({ event: "missing", actions: [] });
    const added = await install();
    assert.equal(added.compatibility, before.compatibility);
    assert.ok(added.cells.some((cell) => cell.key === absentKey));
    await db.exec("UPDATE job SET event='missing';");
    assert.deepEqual(await reads(), [{ key: absentKey, present: true, value: added.cells.find((cell) => cell.key === absentKey)!.value }]);
    await db.exec(`${installCortexInputSql([{ key: "nullable", value: null }])} SELECT machine_test.cortex_read('nullable');`);
    assert.deepEqual(await reads(), [{ key: "nullable", present: true, value: null }]);
  } finally { await db.close(); }
});

Deno.test("Cortex definition cells contain compiled target entry and source exit behavior", () => {
  const definition = recipe();
  const compile = () => compileCortexInputSql(recipeSource(definition), { namespace: "job" });
  const original = compile();
  definition.states.active.entry.push("INSERT INTO trace VALUES ('new entry');");
  const entry = compile();
  assert.notDeepEqual(entry.cells[0].value, original.cells[0].value);
  assert.equal(entry.compatibility, original.compatibility);
  definition.states.idle.exit.push("INSERT INTO trace VALUES ('new exit');");
  assert.notDeepEqual(compile().cells[0].value, entry.cells[0].value);
  assert.equal(compileCortexSql(recipeSource(definition)), compileCortexRecipe(definition));
  assert.equal(compileCortexSql(recipeSource(definition)).includes("machine_test"), false);
  assert.notEqual(compileCortexInputSql(`PERFORM 1;\n${recipeSource(definition)}`, { namespace: "job" }).compatibility, compile().compatibility);
});

Deno.test("direct Cortex delivery receipts observe false conditions and ordered membership before matching guards", async () => {
  const db = new PGlite();
  const definition: CortexSqlRecipe = {
    state: "idle", field: "status", mode: "direct", states: { idle: { entry: [], exit: [] } },
    transitions: [{ event: "go", when: "NEW.accept", guard: "true", actions: [] }],
  };
  const compile = () => compileCortexInputSql(recipeSource(definition), { namespace: "job" });
  try {
    const compiled = compile();
    await db.exec(`${installCortexInputSql(compiled.cells)}
      CREATE TABLE job(id text PRIMARY KEY,status text NOT NULL,accept boolean);
      CREATE FUNCTION machine() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN ${compiled.sql} RETURN NEW; END $$;
      CREATE TRIGGER machine BEFORE UPDATE ON job FOR EACH ROW EXECUTE FUNCTION machine();
      INSERT INTO job VALUES ('a','idle',false); UPDATE job SET status=status;`);
    const delivery = compiled.cells.find((cell) => JSON.parse(cell.key).at(-1) === "delivery")!;
    assert.deepEqual((await db.query("SELECT key,present,value FROM machine_test.cortex_reads")).rows, [{ ...delivery, present: true }]);
    definition.transitions[0].actions.push("PERFORM 1;");
    assert.deepEqual(compile().cells.find((cell) => cell.key === delivery.key), delivery);
    definition.transitions[0].when = "NOT NEW.accept";
    assert.notDeepEqual(compile().cells.find((cell) => cell.key === delivery.key), delivery);
    definition.transitions.push({ event: "another", when: "true", actions: [] });
    assert.notDeepEqual(compile().cells.find((cell) => cell.key === delivery.key), delivery);
    await db.exec("DELETE FROM machine_test.cortex_reads; UPDATE job SET accept=true;");
    assert.equal((await db.query("SELECT key FROM machine_test.cortex_reads")).rows.length, 2);
  } finally { await db.close(); }
});

Deno.test("compiled XState plans keep branch refusal, targetless lifetime and exit/action/entry SQL order", async () => {
  const db = new PGlite();
  try {
    const trigger = compileCortexRecipe(recipe());
    await db.exec(`CREATE TABLE job(id text PRIMARY KEY, status text NOT NULL, accept boolean);
      CREATE TABLE trace(message text);
      CREATE FUNCTION machine() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE cortex_event text := 'go'; cortex_payload jsonb := jsonb_build_object('accept', NEW.accept); cortex_changed integer := 1;
      BEGIN ${trigger} END $$;
      CREATE TRIGGER machine BEFORE UPDATE ON job FOR EACH ROW EXECUTE FUNCTION machine();
      INSERT INTO job VALUES ('a', 'idle', true), ('b', 'idle', false), ('c', 'idle', NULL);
      UPDATE job SET status=status WHERE id='a';`);
    assert.deepEqual((await db.query("SELECT message FROM trace")).rows.map((r: any) => r.message), ["exit", "transition", "entry"]);
    await db.exec("DELETE FROM trace; UPDATE job SET status=status WHERE id IN ('b','c');");
    assert.deepEqual((await db.query("SELECT message FROM trace")).rows.map((r: any) => r.message), ["targetless", "targetless"]);
    assert.deepEqual((await db.query("SELECT status FROM job ORDER BY id")).rows.map((r: any) => r.status), ["active", "idle", "idle"]);
  } finally { await db.close(); }
});

Deno.test("the Cortex SQL compiler fails closed on invalid recipes and excessive guard graphs", () => {
  assert.throws(() => compileCortexSql("@PRONTO_XSTATE broken"));
  assert.throws(() => compileCortexSql(" @PRONTO_XSTATE\n"), /malformed/);
  const missing = recipe();
  missing.transitions[0].target = "missing";
  assert.throws(() => compileCortexRecipe(missing), /does not exist/);
  const large = recipe();
  large.transitions = Array.from({ length: 130 }, (_, n) => ({ event: "go", target: "active", guard: `g${n}`, actions: [] }));
  assert.throws(() => compileCortexRecipe(large), /finite compilation bound/);
});

Deno.test("compiled SQL survives Airlock's nested PostgreSQL literals", async () => {
  const db = new PGlite();
  const quoted = (sql: string) => `E'${sql.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
  const value = recipe();
  value.transitions[0].actions.push("INSERT INTO trace VALUES ('café O''Reilly \\ quoted');");
  const payload = btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))));
  const source = `CREATE FUNCTION machine() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cortex_event text := 'go'; cortex_payload jsonb := '{"accept":true}'; cortex_changed integer := 1;
BEGIN
IF NEW.id='a' THEN
@PRONTO_XSTATE'${payload}'
END IF;
@PRONTO_XSTATE'${payload}'
END $$;`;
  try {
    await db.exec(`CREATE TABLE job(id text PRIMARY KEY, status text NOT NULL); CREATE TABLE trace(message text);
      ${compileCortexSql(`DO ${quoted(`BEGIN EXECUTE ${quoted(source)}; END`)};`)}
      CREATE TRIGGER machine BEFORE UPDATE ON job FOR EACH ROW EXECUTE FUNCTION machine();
      INSERT INTO job VALUES ('a','idle'),('b','idle'); UPDATE job SET status=status;`);
    const expected = ["exit", "transition", "café O'Reilly \\ quoted", "entry"];
    assert.deepEqual((await db.query("SELECT message FROM trace")).rows.map((r: any) => r.message), [...expected, ...expected]);
  } finally { await db.close(); }
});

Deno.test("optional Cortex tracing records its selected self branch and rolls back with the command", async () => {
  const db = new PGlite();
  const traced: CortexSqlRecipe = {
    state: "idle", field: "status", mode: "dispatch",
    states: { idle: { entry: [], exit: [] }, active: { entry: [], exit: [] } },
    transitions: [
      { event: "go", target: "idle", guard: "(cortex_payload->>'accept')::boolean", actions: [] },
      { event: "go", target: "active", actions: [] },
    ],
  };
  try {
    const plain = compileCortexRecipe(traced);
    assert.equal(compileCortexRecipe(traced, { trace: false }), plain);
    const trigger = compileCortexRecipe(traced, { trace: true });
    await db.exec(`${installCortexTraceSql()}
      CREATE TABLE job(id text PRIMARY KEY, status text NOT NULL, accept boolean);
      CREATE FUNCTION machine() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE cortex_event text := 'go'; cortex_payload jsonb := jsonb_build_object('accept', NEW.accept); cortex_changed integer := 1;
      BEGIN ${trigger} END $$;
      CREATE TRIGGER machine BEFORE UPDATE ON job FOR EACH ROW EXECUTE FUNCTION machine();
      INSERT INTO job VALUES ('self', 'idle', true), ('fallback', 'idle', false), ('rollback', 'idle', true);
      UPDATE job SET status=status WHERE id IN ('self', 'fallback');`);
    const rows = await db.query<{ state: string; event: string; branch: number; key: string; index: number; target: string; row_key: string; payload: { accept: boolean } }>("SELECT state,event,branch,key,index,target,row_key,payload FROM machine_test.cortex_trace ORDER BY id");
    assert.deepEqual(rows.rows.map((row) => [row.state, row.event, row.branch, row.key, row.index, row.target, row.row_key, row.payload]), [
      ["idle", "go", 0, "go", 0, "idle", "self", { accept: true }],
      ["idle", "go", 1, "go", 1, "active", "fallback", { accept: false }],
    ]);
    await db.exec("BEGIN; UPDATE job SET status=status WHERE id='rollback'; ROLLBACK;");
    assert.equal((await db.query("SELECT id FROM machine_test.cortex_trace")).rows.length, 2);
  } finally { await db.close(); }
});

Deno.test("optional Cortex tracing keeps normalized identity for invoked outcomes", async () => {
  const db = new PGlite();
  const outcome: CortexSqlRecipe = {
    state: "waiting", field: "status", mode: "direct",
    states: { waiting: { entry: [], exit: [] }, idle: { entry: [], exit: [] } },
    transitions: [{ event: "outcome:failed:waiting", key: "invoke:error", index: 1, when: "NEW.\"status\" = 'waiting' AND (outcome->>'kind') <> 'done'", target: "idle", actions: [] }],
  };
  try {
    await db.exec(`${installCortexTraceSql()}
      CREATE TABLE job(slug text PRIMARY KEY, status text NOT NULL);
      CREATE FUNCTION machine() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE cortex_event text; cortex_payload jsonb; cortex_changed integer := 0; outcome jsonb := '{"kind":"failed"}';
      BEGIN ${compileCortexRecipe(outcome, { trace: true, traceKey: "slug" })} END $$;
      CREATE TRIGGER machine BEFORE UPDATE ON job FOR EACH ROW EXECUTE FUNCTION machine();
      INSERT INTO job VALUES ('outcome', 'waiting'); UPDATE job SET status=status WHERE slug='outcome';`);
    assert.deepEqual((await db.query("SELECT state,event,branch,key,index,target,payload,row_key FROM machine_test.cortex_trace")).rows, [
      { state: "waiting", event: "outcome:failed:waiting", branch: 0, key: "invoke:error", index: 1, target: "idle", payload: null, row_key: "outcome" },
    ]);
  } finally { await db.close(); }
});
