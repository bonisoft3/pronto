// Field behaviour (#Field.outputOnly, #Field.immutable), in Google AIP-203's
// words: what the schema refuses, and what a program stating it emits.
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { cue, emitFiles, paymentProgram, readProgram, signalledReadProgram } from "./effects-fixtures.ts";

const FAILURE = `{name: "failure", type: "string"},`;
const behaved = (failure: string, extra = "") => paymentProgram().replace(FAILURE, `${failure}${extra}`);

async function refusal(code: string): Promise<string> {
  const res = await cue(["vet", "-c", "-"], code);
  assertEquals(res.success, false);
  return res.stderr;
}

Deno.test("a field behaviour is no key's, generated field's, retired field's or row machine's state field's, and outputOnly may combine with immutable", async () => {
  const cases: [string, string][] = [
    [paymentProgram().replace(`{name: "id", type: "uuid", pk: true},`, `{name: "id", type: "uuid", pk: true, immutable: true},`), "entity Payment field id is immutable, and is a primary key"],
    [paymentProgram().replace(`{name: "id", type: "uuid", pk: true},`, `{name: "id", type: "uuid", pk: true, outputOnly: true},`), "entity Payment field id is outputOnly, and is a primary key"],
    [behaved(`{name: "failure", type: "string", retired: true, outputOnly: true},`), "entity Payment field failure is outputOnly, and is retired"],
    [behaved(FAILURE, `\n          {name: "twice", type: "decimal", precision: 12, scale: 2, generated: "total * 2", immutable: true},`), "entity Payment field twice is immutable, and is generated"],
    // A client moves a row machine by writing its state field; immutable forbids all roles from changing it.
    [paymentProgram().replace(`{name: "status", type: "string"},`, `{name: "status", type: "string", outputOnly: true},`), "machine PaymentMachine field Payment.status is outputOnly and cannot hold transitions: a client moves the machine by writing it"],
    [paymentProgram().replace(`{name: "status", type: "string"},`, `{name: "status", type: "string", immutable: true},`), "machine PaymentMachine field Payment.status is immutable and cannot hold transitions"],
    // A Cortex machine's events arrive as command rows, and move it all the same.
    [
      paymentProgram()
        .replace(`{name: "status", type: "string"},`, `{name: "status", type: "string", immutable: true},`)
        .replace(`name: "PaymentMachine"`, `name: "PaymentMachine"\n      cortex: {id: "pay", sourceEvents: ["pay"]}`),
      "machine PaymentMachine moves Payment.status, which is immutable",
    ],
  ];
  for (const [program, why] of cases) assertStringIncludes(await refusal(program), why);
  for (const extra of [
    `{name: "code", type: "string", required: false, outputOnly: true},`,
    `{name: "code", type: "string", required: false, immutable: true},`,
    `{name: "code", type: "string", required: false, outputOnly: true, immutable: true},`,
    `{name: "code", type: "string", required: false, outputOnly: false, immutable: false},`,
  ]) {
    const res = await cue(["vet", "-c", "-"], behaved(FAILURE, `\n          ${extra}`));
    assertEquals(res.success, true, `${extra}\n${res.stderr}`);
  }
});

Deno.test("a form names no output-only field, and an update form no immutable one", async () => {
  const form = (action: string, field: string) => `forms: [{id: "f", entity: "Payment", action: "${action}", fields: [{name: "${field}", control: "text"}]}]`;
  const program = (action: string, field: string) => behaved(`{name: "failure", type: "string", outputOnly: true},`, `\n          {name: "code", type: "string", immutable: true},`)
    .replace("forms: []", form(action, field));
  assertStringIncludes(await refusal(program("create", "failure")), "screen board form f writes Payment.failure, which is outputOnly");
  assertStringIncludes(await refusal(program("update", "code")), "screen board form f updates Payment.code, which is immutable");
  for (const action of ["create", "upsert"]) {
    const res = await cue(["vet", "-c", "-"], program(action, "code"));
    assertEquals(res.success, true, `${action}\n${res.stderr}`);
  }
});

Deno.test("a server entity's field behaviour is a trigger of its own step, first of the table's, reapplied at every release", async () => {
  const program = behaved(`{name: "failure", type: "string", required: false, outputOnly: true, default: "'none'"},`, `\n          {name: "code", type: "json", immutable: true},`)
    .replace(`{name: "total", type: "decimal", precision: 12, scale: 2},`, `{name: "total", type: "decimal", precision: 12, scale: 2, outputOnly: true},`);
  const files = await emitFiles(program);
  const step = files[".pronto/database/migrations/799_field_behavior.sql"].text;
  // A client is any role a token names, which authenticator may switch to,
  // but the service; the role the statement runs as says which one wrote, so
  // a SECURITY DEFINER machine's write is its owner's.
  assertStringIncludes(step, `LANGUAGE plpgsql SET search_path = public, pg_catalog AS $$`);
  assertEquals(step.includes("SECURITY DEFINER"), false);
  assertStringIncludes(step, `IF current_user = 'service' OR to_regrole('authenticator') IS NULL THEN\n    RETURN NEW;\n  END IF;\n  IF NOT pg_has_role('authenticator', current_user, 'SET') THEN\n    RETURN NEW;`);
  // An insert takes the default, NULL where the field states none.
  assertStringIncludes(step, `IF TG_OP = 'INSERT' THEN\n    NEW."total" := NULL;\n    NEW."failure" := 'none';\n    RETURN NEW;`);
  assertStringIncludes(step, `  NEW."total" := OLD."total";\n  NEW."failure" := OLD."failure";\n`);
  // A json value has no equality operator, and is compared as the value it states.
  assertStringIncludes(step, `IF NEW."code"::jsonb IS DISTINCT FROM OLD."code"::jsonb THEN
    RAISE EXCEPTION 'payment.code is immutable: it is set when the row is created and never changed' USING ERRCODE = 'invalid_parameter_value';`);
  assertStringIncludes(step, `CREATE TRIGGER "0_payment_field_behavior"\n  BEFORE INSERT OR UPDATE ON "payment"`);
  // The page learns it, for the store and the markup check.
  const fields = files[".pronto/shell/schema/payment.json"].data.fields as { name: string; outputOnly?: true; immutable?: true }[];
  assertEquals(fields.filter((f) => f.outputOnly).map((f) => f.name), ["total", "failure"]);
  assertEquals(fields.filter((f) => f.immutable).map((f) => f.name), ["code"]);

  const cluster = await cue(["export", "-", "-e", "{migrations: _cluster.state.migrations, reconcile: _cluster.state.reconcile}", "--out", "json"], program);
  assertEquals(cluster.success, true, cluster.stderr);
  const { migrations, reconcile } = JSON.parse(cluster.stdout);
  assertEquals(migrations.includes(".pronto/database/migrations/799_field_behavior.sql"), true);
  // The release reapplies the step, then takes it off app_user, which states none.
  assertEquals(reconcile.field_behavior.startsWith(step.trimEnd()), true);
  assertStringIncludes(reconcile.field_behavior, `FOREACH t IN ARRAY ARRAY['app_user']::text[] LOOP`);

  // A program stating none emits no step and reconciles nothing for it.
  const plain = await cue(["export", "-", "-e", "{migrations: _cluster.state.migrations, reconcile: _cluster.state.reconcile}", "--out", "json"], paymentProgram());
  assertEquals(plain.success, true, plain.stderr);
  const unchanged = JSON.parse(plain.stdout);
  assertEquals(unchanged.migrations.some((m: string) => m.includes("field_behavior")), false);
  assertEquals("field_behavior" in unchanged.reconcile, false);
});

Deno.test("machines cannot assign on update paths or emit update/upsert/accumulate effects on immutable fields", async () => {
  const withCode = behaved(FAILURE, `\n          {name: "code", type: "string", required: false, immutable: true},`);
  const withLifecycle = (op: "insert" | "update") =>
    withCode.replace(
      "    mecha: rows: PaymentMachine: {",
      `    mecha: rows: PaymentLifecycle: {\n      name: "PaymentLifecycle"\n      entity: "Payment"\n      level: "replicated"\n      on: ${op}: {actions: [{assign: {code: "X"}}]}\n    }\n    mecha: rows: PaymentMachine: {`,
    );
  assertStringIncludes(
    await refusal(withCode.replace(`pending: on: pay: "charging"`, `pending: on: pay: {target: "charging", actions: [{assign: {code: "X"}}]}`)),
    "machine PaymentMachine assigns Payment.code, which is immutable",
  );
  assertStringIncludes(
    await refusal(withLifecycle("update")),
    "machine PaymentLifecycle assigns Payment.code, which is immutable",
  );
  // Lifecycle on.insert sets the row at creation and is admitted.
  const insertAssign = await cue(["vet", "-c", "-"], withLifecycle("insert"));
  assertEquals(insertAssign.success, true, insertAssign.stderr);

  // Relational effects must match #mechaEffectSql's actual SET clauses.
  const effectCases: [string, string][] = [
    [`{op: "update", table: "payment", values: {code: "X"}, where: {id: "1"}}`, "machine PaymentMachine effect update updates Payment.code, which is immutable"],
    [`{op: "update", table: "payment", values: {id: "1", code: "X"}}`, "machine PaymentMachine effect update updates Payment.code, which is immutable"],
    [`{op: "upsert", table: "payment", key: ["id"], values: {id: "1", code: "X"}, updateValues: {code: "Y"}}`, "machine PaymentMachine effect upsert updates Payment.code, which is immutable"],
    [`{op: "upsert", table: "payment", key: ["id"], values: {id: "1", code: "X"}}`, "machine PaymentMachine effect upsert updates Payment.code, which is immutable"],
    [`{op: "accumulate", table: "payment", key: ["id"], values: {id: "1", code: "X"}, accumulate: ["code"]}`, "machine PaymentMachine effect accumulate updates Payment.code, which is immutable"],
    [`{op: "accumulate", table: "payment", key: ["id"], values: {id: "1", code: "X", total: 1}, accumulate: ["total"]}`, "machine PaymentMachine effect accumulate updates Payment.code, which is immutable"],
    [`{op: "accumulate", table: "payment", key: ["id"], values: {id: "1", code: "X"}, updateValues: {code: "Y"}}`, "machine PaymentMachine effect accumulate updates Payment.code, which is immutable"],
  ];
  for (const [effect, why] of effectCases) {
    assertStringIncludes(
      await refusal(withCode.replace(`pending: on: pay: "charging"`, `pending: on: pay: {target: "charging", actions: [{effect: ${effect}}]}`)),
      why,
      effect,
    );
  }
  const admittedEffects = [
    `{op: "update", table: "payment", key: ["code"], values: {code: "X", total: 1}}`,
    `{op: "upsert", table: "payment", key: ["id"], values: {id: "1", code: "X", total: 1}, updateValues: {total: 2}}`,
    `{op: "upsert", table: "payment", key: ["code"], values: {code: "X", total: 1}}`,
    `{op: "accumulate", table: "payment", key: ["id"], values: {id: "1", code: "X", total: 1}, updateValues: {total: 2}}`,
    `{op: "create", table: "payment", values: {id: "1", code: "X"}}`,
    `{op: "update", schema: "private", table: "payment", values: {code: "X"}, where: {id: "1"}}`,
  ];
  for (const effect of admittedEffects) {
    const res = await cue(["vet", "-c", "-"], withCode.replace(
      `pending: on: pay: "charging"`,
      `pending: on: pay: {target: "charging", actions: [{effect: ${effect}}]}`,
    ));
    assertEquals(res.success, true, `${effect}\n${res.stderr}`);
  }
  // A mecha.#Machine's effects land on the app's tables as a row machine's do.
  assertStringIncludes(
    await refusal(withCode + `
app: state: mecha: reducers: bounded: {rules: "bounded.js", machine: {
  config: {id: "bounded", initial: "ready", states: ready: on: run: {actions: "stamp"}}
  setup: {
    version: 1
    types: {
      context: {type: "object", fields: {}}
      view: {type: "object", fields: {}}
      events: run: {tier: "mecha", payload: {type: "object", fields: {}}}
    }
    actions: stamp: [{effect: {op: "update", table: "payment", values: {code: "X"}, where: {id: "1"}}}]
  }
}}
`),
    "machine bounded effect update updates Payment.code, which is immutable",
  );
  // External read and signal count fields are incremented on UPDATE by the interpreter.
  assertStringIncludes(
    await refusal(readProgram({ count: `{name: "pricings", type: "int32", immutable: true},\n          {name: "lineage", type: "uuid"},` })),
    "effect rate counts its entries in Payment.pricings, which is immutable",
  );
  assertStringIncludes(
    await refusal(signalledReadProgram().replace(`{name: "nudges", type: "int32"},`, `{name: "nudges", type: "int32", immutable: true},`)),
    "signal vendor counts its moves in Payment.nudges, which is immutable",
  );
});

// A table that states no behaviour has its trigger taken off a database that
// held one, on the reconcile a release runs anyway; with none to ride, none is
// started for it.
Deno.test("a release drops the field behaviour of a table that states none", async () => {
  const audit = `Audit: {table: "audit", durability: "server", fields: [{name: "id", type: "uuid", pk: true}]}`;
  const reconcileOf = async (program: string) => {
    const res = await cue(["export", "-", "-e", "_cluster.state.reconcile", "--out", "json"], program);
    assertEquals(res.success, true, res.stderr);
    return JSON.parse(res.stdout);
  };
  const behavedAudit = await reconcileOf(paymentProgram({ entity: audit }).replace(FAILURE, `{name: "failure", type: "string", outputOnly: true},`));
  assertStringIncludes(behavedAudit.field_behavior, `CREATE TRIGGER "0_payment_field_behavior"`);
  assertStringIncludes(behavedAudit.field_behavior, `FOREACH t IN ARRAY ARRAY['app_user', 'audit']::text[] LOOP`);
  assertEquals(behavedAudit.field_behavior.includes("ARRAY['payment'"), false);
  // Nothing behaved, but a token role makes the release reconcile anyway.
  const riding = await reconcileOf(paymentProgram({ entity: audit }).replace("    effects: charge:", `    tokenRoles: {}\n    effects: charge:`));
  assertStringIncludes(riding.field_behavior, `FOREACH t IN ARRAY ARRAY['payment', 'app_user', 'audit']::text[] LOOP`);
  assertEquals("field_behavior" in await reconcileOf(paymentProgram({ entity: audit })), false);
});

// Regression: rewriting the applied 799_field_behavior.sql had an edge database
// refuse the release (pglite-workerd's ChangedScript), so the trigger every
// role is held by arrives as a step no database has applied.
Deno.test("immutable is held for every role by a step of its own, which a release restates or drops", async () => {
  const emitted = async (program: string) => {
    const res = await cue(["export", "-", "-e", `{migrations: _cluster.state.migrations, reconcile: _cluster.state.reconcile, step: *out[".pronto/database/migrations/808_immutable.sql"].text | ""}`, "--out", "json"], program);
    assertEquals(res.success, true, res.stderr);
    return JSON.parse(res.stdout);
  };
  const path = ".pronto/database/migrations/808_immutable.sql";
  const both = await emitted(behaved(`{name: "failure", type: "string", required: false, outputOnly: true},`, `\n          {name: "code", type: "json", immutable: true},`));
  assertEquals(both.migrations.includes(path), true);
  assertStringIncludes(both.step, `IF NEW."code"::jsonb IS DISTINCT FROM OLD."code"::jsonb THEN`);
  assertStringIncludes(both.step, `CREATE OR REPLACE TRIGGER "0_immutable_payment"\n      AFTER UPDATE ON "payment"`);
  assertStringIncludes(both.step, `ALTER TABLE "payment" ENABLE ALWAYS TRIGGER "0_immutable_payment";`);
  assertEquals(both.step.includes("current_user"), false);
  assertEquals(both.reconcile.immutable.startsWith(both.step.trimEnd()), true);
  assertStringIncludes(both.reconcile.immutable, `ARRAY['app_user']::text[] LOOP`);
  assertStringIncludes(both.reconcile.immutable, `DROP FUNCTION IF EXISTS public.%I()', 'trg_' || 'immutable_' || t`);

  const outputOnly = await emitted(behaved(`{name: "failure", type: "string", outputOnly: true},`));
  assertEquals(outputOnly.migrations.includes(path), false);
  assertEquals(outputOnly.step, "");
  assertStringIncludes(outputOnly.reconcile.immutable, `ARRAY['payment', 'app_user']::text[] LOOP`);
});

Deno.test("a later entity's migration carries its field behaviour", async () => {
  const program = behaved(`{name: "failure", type: "string", outputOnly: true},`, `\n          {name: "code", type: "string", immutable: true},`)
    .replace("    entities: {", `    baseline: {entities: [], after: "100"}\n    entities: {`);
  const res = await cue(["export", "-", "-e", "_cluster.state.pgroll", "--out", "json"], program);
  assertEquals(res.success, true, res.stderr);
  const up = JSON.parse(res.stdout)["100_payment"].operations[0].sql.up as string;
  assertStringIncludes(up, `CREATE TRIGGER "0_payment_field_behavior"`);
  assertStringIncludes(up, `CREATE OR REPLACE TRIGGER "0_immutable_payment"`);
  assertEquals(up.indexOf(`CREATE TABLE`) < up.indexOf(`"0_payment_field_behavior"`), true);
});

// Regression: a released later entity's migration gained the trigger, so an
// unchanged program was refused as drifted. A native release reconciles the
// trigger in; an edge one has no reconcile, so there the refusal stands and
// names the migration to write.
Deno.test("a released later entity keeps its migration, and an edge app is told to carry the trigger", async () => {
  const later = behaved(FAILURE, `\n          {name: "code", type: "string", immutable: true},`)
    .replace("    entities: {", `    baseline: {entities: [], after: "100"}\n    entities: {`);
  const pgroll = async (program: string) => await cue(["export", "-", "-e", "{pgroll: _cluster.state.pgroll, reconcile: _cluster.state.reconcile}", "--out", "json"], program);
  const today = await pgroll(later);
  assertEquals(today.success, true, today.stderr);
  const up = JSON.parse(today.stdout).pgroll["100_payment"].operations[0].sql.up as string;
  const at = up.indexOf(`CREATE OR REPLACE FUNCTION "trg_immutable_payment"`);
  const end = `ENABLE ALWAYS TRIGGER "0_immutable_payment";\n  END IF;\nEND $$;\n\n`;
  const released = up.slice(0, at) + up.slice(up.indexOf(end) + end.length);
  assertEquals(released.includes("0_immutable_payment"), false);
  const declared = `${later}\napp: state: migrations: "100_payment": operations: [{sql: {onComplete: true, up: ${JSON.stringify(released)}}}]\n`;
  const kept = await pgroll(declared);
  assertEquals(kept.success, true, kept.stderr);
  assertEquals(JSON.parse(kept.stdout).pgroll["100_payment"].operations[0].sql.up, released);
  assertStringIncludes(JSON.parse(kept.stdout).reconcile.immutable, `CREATE OR REPLACE TRIGGER "0_immutable_payment"`);
  const edge = await pgroll(declared.replace("targets: []", `targets: ["cloudflare"]`));
  assertEquals(edge.success, false);
  assertStringIncludes(edge.stderr, "later entity Payment changed since its released migration 100_payment");
});

// Regression: both functions of a table named past 57 characters truncated to
// one name, so the AFTER trigger's, which returns NULL, replaced the BEFORE
// trigger's and every write of the table was silently skipped.
Deno.test("a long table's two behaviour functions stay apart once PostgreSQL truncates their names", async () => {
  const table = `payment_${"x".repeat(52)}`;
  const files = await emitFiles(behaved(FAILURE, `\n          {name: "code", type: "string", immutable: true},`).replaceAll(`"payment"`, `"${table}"`));
  const names = ["799_field_behavior", "808_immutable"].map((step) =>
    /CREATE OR REPLACE FUNCTION "([^"]+)"/.exec(files[`.pronto/database/migrations/${step}.sql`].text)![1].slice(0, 63));
  assertEquals(new Set(names).size, 2, names.join());
});

// Regression: a type="number" control with the browser's default step of 1
// refused the 1.5 a decimal column's CEL admitted, and the rule's own message
// never showed.
Deno.test("a control is never stricter than the field it submits", async () => {
  const controls = (rows: string) => paymentProgram()
    .replace('table: "payment"', 'table: "payment"\n        cel: bounds: {failure: {sizeMin: 2, sizeMax: 8}}')
    .replace("forms: []", `forms: []\n      controls: [${rows}]`);
  const total = (step: string) => controls(`{table: "payment", name: "total", type: "number", required: true${step}}`);
  assertStringIncludes(await refusal(total("")), "screen board control Payment.total steps by 1, a grid the decimal it submits is not on");
  assertStringIncludes(await refusal(total(", step: 0.1")), "screen board control Payment.total steps by 0.1, a grid the decimal");
  // 0.003 is finer than 0.01 and still refuses it: the browser admits min + n*step alone.
  assertStringIncludes(await refusal(total(", step: 0.003")), "screen board control Payment.total steps by 0.003, a grid the decimal");
  assertStringIncludes(await refusal(total(", step: 0.01, min: 0.005")), "steps by 0.01 from min=0.005, a grid the decimal");
  assertStringIncludes(await refusal(controls(`{table: "payment", name: "failure", type: "text", required: false, maxlength: 7}`)), "control Payment.failure states maxlength=7, under the 8 its cel admits");
  assertStringIncludes(await refusal(controls(`{table: "payment", name: "failure", type: "text", required: false, minlength: 3}`)), "control Payment.failure states minlength=3, above the 2 its cel admits");
  for (const admitted of [
    total(', step: "any"'),
    total(", step: 0.01"),
    total(", step: 0.005, min: 0.5"),
    // A regex narrows what size() admits, so its bounds are not held against the control.
    paymentProgram()
      .replace('table: "payment"', 'table: "payment"\n        cel: bounds: {failure: {sizeMax: 8, regex: "^[0-9]{5}$"}}')
      .replace("forms: []", 'forms: []\n      controls: [{table: "payment", name: "failure", type: "text", required: false, maxlength: 5}]'),
    controls(`{table: "payment", name: "failure", type: "text", required: true, minlength: 2, maxlength: 8}`),
    // A control over a column no cel bounds, and one the entity does not declare, state nothing to compare.
    controls(`{table: "payment", name: "status", type: "text", required: false, maxlength: 3}, {table: "payment", name: "elsewhere", type: "number", required: false, max: 1}`),
  ]) {
    const res = await cue(["vet", "-c", "-"], admitted);
    assertEquals(res.success, true, `${admitted.slice(-200)}\n${res.stderr}`);
  }
});

const entry = `Entry: {table: "entry", durability: "server", appendOnly: true, fields: [
  {name: "id", type: "uuid", pk: true},
  {name: "created_at", type: "timestamp", default: "now()"},
]}`;

Deno.test("append-only guards reconcile last, including tables introduced by pgroll", async () => {
  const release = async (program: string) => {
    const r = await cue(["export", "-", "-e", "{migrations: _cluster.state.migrations, reconcile: _cluster.state.reconcile}", "--out", "json"], program);
    assertEquals(r.success, true, r.stderr);
    return JSON.parse(r.stdout);
  };
  const program = paymentProgram({ entity: entry });
  const step = ".pronto/database/migrations/898_append_only.sql";
  const fresh = await release(program);
  assertEquals(fresh.migrations.includes(step), true);
  const sql = fresh.reconcile.zz_append_only;
  assertEquals((await emitFiles(program))[step].text.trim(), sql.trim());
  assertStringIncludes(sql, "('public.entry'::regclass, true)");
  const later = await release(program + '\napp: state: baseline: {entities: ["Payment", "AppUser"], after: "100"}');
  assertEquals(later.migrations.includes(step), false);
  assertEquals(later.reconcile.zz_append_only, sql);
  const plain = await release(program.replace("appendOnly: true", "appendOnly: false"));
  assertEquals(plain.migrations.includes(step), false);
  assertEquals("zz_append_only" in plain.reconcile, false);
});

Deno.test("append-only storage leaves event time and explicitly indexed timestamps alone", async () => {
  for (const entity of [
    entry.replace("created_at", "occurred_at"),
    entry.replace(', default: "now()"', ""),
    entry.replace("fields:", 'indexes: [{on: "created_at"}], fields:'),
    entry.replace('default: "now()"', 'default: "now()", unique: true'),
  ]) {
    const sql = (await emitFiles(paymentProgram({ entity })))[".pronto/database/migrations/898_append_only.sql"].text;
    assertStringIncludes(sql, "('public.entry'::regclass, false)");
  }
});

Deno.test("append-only rows cannot host state transitions or mutation forms", async () => {
  const machine = paymentProgram().replace('table: "payment"', 'table: "payment", appendOnly: true');
  assertStringIncludes(await refusal(machine), "cannot transition append-only entity Payment");
  for (const action of ["update", "delete", "upsert"]) {
    const p = paymentProgram({ entity: entry }).replace("forms: []", `forms: [{id: "edit", entity: "Entry", action: "${action}", fields: []}]`);
    assertStringIncludes(await refusal(p), `cannot ${action} append-only entity Entry`);
  }
});

Deno.test("append-only rejects update grants and machine writes from another entity", async () => {
  const restricted = entry.replace("fields:", 'access: {scope: "public", write: "update"}, fields:');
  assertStringIncludes(await refusal(paymentProgram({ entity: restricted })), "cannot grant update-only access");
  const writer = paymentProgram({ entity: entry }).replace('pending: on: pay: "charging"',
    'pending: on: pay: {target: "charging", actions: [{effect: {op: "delete", table: "entry", where: {id: "x"}}}]}');
  assertStringIncludes(await refusal(writer), "machine PaymentMachine cannot delete append-only entity Entry");
});

Deno.test("pgroll backfills update even an append-only table, a constant default needs no backfill", async () => {
  const add = paymentProgram({ entity: entry }) + `
app: state: migrations: "101_code": operations: [{add_column: {
  table: "entry", column: {name: "code", type: "text", default: "'unknown'"}
}}]`;
  const safe = await cue(["vet", "-c", "-"], add);
  assertEquals(safe.success, true, safe.stderr);
  const backfill = add.replace(`default: "'unknown'"`, "nullable: false").replace('column: {name: "code"', `up: "'unknown'", column: {name: "code"`);
  assertStringIncludes(await refusal(backfill), "migration 101_code add_column cannot backfill append-only entity Entry");
});

Deno.test("append-only folder child is refused under a mutable private parent unless owner and group source fields are immutable", async () => {
  const child = (parent: string, fk: string) => `Entry: {table: "entry", durability: "server", appendOnly: true,
    access: {scope: "folder", parent: "${parent}", on: "${fk}"},
    fields: [
      {name: "id", type: "uuid", pk: true},
      {name: "${fk}", type: "uuid", ref: "${parent === "AppUser" ? "app_user" : "folder"}"},
      {name: "created_at", type: "timestamp", default: "now()"},
    ]}`;
  const folder = (access: string, extra = "", ownerAttrs = "", extraFields = "") => `Folder: {table: "folder", durability: "server", ${extra}
    access: ${access},
    fields: [
      {name: "id", type: "uuid", pk: true},
      {name: "owner_id", type: "uuid", ref: "app_user"${ownerAttrs}},${extraFields}
    ]}`;
  const membership = `Membership: {table: "membership", durability: "server",
    access: {scope: "group", group: "group_id", user: "user_id"},
    fields: [
      {name: "id", type: "uuid", pk: true},
      {name: "group_id", type: "string"},
      {name: "user_id", type: "uuid", ref: "app_user"},
    ]}`;

  const company = `Company: {table: "company", durability: "server",
    access: {scope: "public"},
    fields: [{name: "id", type: "uuid", pk: true}]}`;
  const mutablePrivate = paymentProgram({ entity: `${folder(`{scope: "private", owner: "owner_id"}`)}\n${child("Folder", "folder_id")}` });
  assertStringIncludes(await refusal(mutablePrivate), "append-only entity Entry cannot use folder access under mutable private parent Folder");

  const mutableGrouped = paymentProgram({ entity: `${membership}\n${folder(`{scope: "private", owner: "owner_id", groups: [{group: "editors", role: "writer"}]}`)}\n${child("Folder", "folder_id")}` });
  assertStringIncludes(await refusal(mutableGrouped), "append-only entity Entry cannot use folder access under mutable private parent Folder");

  const immutableOwnerMutableGroupOf = paymentProgram({
    entity: `${membership}\n${company}\n${folder(
      `{scope: "private", owner: "owner_id", groups: [{group: "finance", of: "company_id", role: "reader"}]}`,
      "",
      ", immutable: true",
      `\n      {name: "company_id", type: "uuid", ref: "company"},`,
    )}\n${child("Folder", "folder_id")}`,
  });
  assertStringIncludes(await refusal(immutableOwnerMutableGroupOf), "append-only entity Entry cannot use folder access under mutable private parent Folder");

  // Regression: an append-only child was emitted without the triggers that
  // carry its parent's owner and groups to it. 006_policies.sql is never
  // reapplied, so a later release taking appendOnly and immutable off left the
  // retained child readable by the parent's previous owner.
  const immutableOwnerAndGroup = paymentProgram({
    entity: `${membership}\n${company}\n${folder(
      `{scope: "private", owner: "owner_id", groups: [{group: "finance", of: "company_id", role: "reader"}]}`,
      "",
      ", immutable: true",
      `\n      {name: "company_id", type: "uuid", ref: "company", immutable: true},`,
    )}\n${child("Folder", "folder_id")}`,
  });
  const policies = (await emitFiles(immutableOwnerAndGroup))[".pronto/database/migrations/006_policies.sql"].text;
  assertStringIncludes(policies, "CREATE TRIGGER entry_rescope");
  assertStringIncludes(policies, "CREATE TRIGGER entry_regroup");

  // Immutable owner + group omitting of (over PK id): admitted.
  const immutableOwnerPkGroup = paymentProgram({
    entity: `${membership}\n${folder(`{scope: "private", owner: "owner_id", groups: [{group: "editors", role: "writer"}]}`, "", ", immutable: true")}\n${child("Folder", "folder_id")}`,
  });
  // Immutable + outputOnly owner: admitted.
  const outputOnlyImmutableOwner = paymentProgram({
    entity: `${folder(`{scope: "private", owner: "owner_id"}`, "", ", outputOnly: true, immutable: true")}\n${child("Folder", "folder_id")}`,
  });

  for (const ok of [
    paymentProgram({ entity: `${folder(`{scope: "private", owner: "owner_id"}`, "", ", immutable: true")}\n${child("Folder", "folder_id")}` }),
    immutableOwnerPkGroup,
    outputOnlyImmutableOwner,
    paymentProgram({ entity: `${folder(`{scope: "private", owner: "owner_id"}`, "appendOnly: true,")}\n${child("Folder", "folder_id")}` }),
    paymentProgram({ entity: `${folder(`{scope: "public"}`)}\n${child("Folder", "folder_id")}` }),
    paymentProgram({ entity: child("AppUser", "user_id") }),
  ]) {
    const res = await cue(["vet", "-c", "-"], ok);
    assertEquals(res.success, true, res.stderr);
  }
});
