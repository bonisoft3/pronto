import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { cue, emitFiles, paymentProgram, readProgram } from "./effects-fixtures.ts";
import { driveEntities, driveProgram } from "./drive-access-fixture.ts";

// A live database refuses a baseline script whose bytes changed since it ran
// it, and declaring an entity rewrote every one of them: Snapcards' print
// orders could not reach production without resetting it.
const receipt = `
      Receipt: {
        table: "receipt"
        durability: "server"
        fields: [
          {name: "id", type: "uuid", pk: true},
          {name: "payment_id", type: "uuid"},
          {name: "note", type: "string"},
        ]
        indexes: [{on: "payment_id"}]
      }`;
const baseline = [
  "005_create_tables.sql",
  "006_policies.sql",
  "007_txid.sql",
  "008_publication.sql",
  "010_machines.sql",
].map((name) => `.pronto/database/migrations/${name}`);

Deno.test("an entity outside the baseline leaves the baseline's bytes alone and arrives in its own migration", async () => {
  const before = await emitFiles(paymentProgram());
  const program = paymentProgram({ entity: receipt }) + `\napp: state: baseline: {entities: ["Payment", "AppUser"], after: "20261106"}\n`;
  const after = await emitFiles(program);
  for (const file of baseline) assertEquals(after[file]?.text, before[file]?.text, file);
  // Compose's migrate image copies each pgroll migration from its own file.
  assert(".pronto/database/pgroll/20261106_receipt.json" in after);

  const up = await cue(["export", "-", "-e", `_cluster.state.pgroll["20261106_receipt"].operations[0].sql.up`, "--out", "text"], program);
  assert(up.success, up.stderr);
  for (const part of [
    "CREATE TABLE IF NOT EXISTS receipt (",
    "idx_receipt_payment_id",
    "CREATE TRIGGER restamp_txid BEFORE UPDATE ON receipt",
    "CREATE PUBLICATION electric_publication_default FOR TABLE receipt;",
    "ALTER TABLE receipt REPLICA IDENTITY FULL;",
    "GRANT SELECT ON receipt TO anon;",
  ]) assertStringIncludes(up.stdout, part);
  // The publications need a WAL reader, which the edge has not.
  assert(up.stdout.indexOf("-- tier: container") < up.stdout.indexOf("CREATE PUBLICATION"));
});

Deno.test("without a baseline every entity is in the baseline scripts and none gets a migration", async () => {
  const program = paymentProgram({ entity: receipt });
  const files = await emitFiles(program);
  assertStringIncludes(files[".pronto/database/migrations/005_create_tables.sql"].text, "CREATE TABLE IF NOT EXISTS receipt (");
  const pgroll = await cue(["export", "-", "-e", `_cluster.state.pgroll`, "--out", "json"], program);
  assert(pgroll.success, pgroll.stderr);
  assertEquals(JSON.parse(pgroll.stdout), {});
});

Deno.test("a baseline names only server entities the program declares", async () => {
  const unknown = await cue(["export", "-", "-e", "out", "--out", "json"], paymentProgram() + `\napp: state: baseline: {entities: ["Payment", "Ledger"], after: "20261106"}\n`);
  assertEquals(unknown.success, false);
});

// Production ran Snapcards' print_order migration, so the order's next fields
// rewrote it under the same name and every later release was refused; and a
// kept copy that the entity silently moved past would leave every database
// without the change.
Deno.test("a released later entity keeps its applied migration, and moves on only by a later one the app acknowledges", async () => {
  const program = (fields = "", extra = "") =>
    paymentProgram({ entity: receipt.replace(`{name: "note", type: "string"},`, `{name: "note", type: "string"},${fields}`) }) +
    `\napp: state: baseline: {entities: ["Payment", "AppUser"], after: "20261106"}\n${extra}`;
  const generated = async (code: string) => {
    const up = await cue(["export", "-", "-e", `_cluster.state.pgroll["20261106_receipt"].operations[0].sql.up`, "--out", "json"], code);
    assert(up.success, up.stderr);
    return JSON.parse(up.stdout) as string;
  };
  const applied = await generated(program());
  const kept = `app: state: migrations: "20261106_receipt": operations: [{sql: {onComplete: true, up: ${JSON.stringify(applied)}}}]\n`;
  // Kept and unchanged: the app's bytes are the emitter's.
  assertEquals(await generated(program("", kept)), applied);

  const marked = await generated(program("", 'app: state: drains: receipts: {on: ["receipt"], call: "refresh_receipts"}'));
  assertStringIncludes(marked, "CREATE OR REPLACE TRIGGER mark_txn");
  const retired = kept.replace(JSON.stringify(applied), () => JSON.stringify(marked));
  assertEquals(await generated(program("", retired)), marked, "retiring capture preserves the released migration");

  const moved = `\n          {name: "paid", type: "bool", required: false},`;
  const refused = await cue(["export", "-", "-e", "_cluster.state.pgroll", "--out", "json"], program(moved, kept));
  assertEquals(refused.success, false, "a kept migration the entity moved past");
  assertStringIncludes(refused.stderr, "later entity Receipt changed since its released migration 20261106_receipt");
  const digest = /carried\[\\?"20261106_receipt\\?"\] to \\?"([0-9a-f]{64})/.exec(refused.stderr)?.[1];
  assert(digest, refused.stderr);

  const carrying = `app: state: migrations: "20261107_receipt_paid": operations: [{sql: {up: "ALTER TABLE receipt ADD COLUMN paid boolean;"}}]\n`;
  const unacknowledged = await cue(["export", "-", "-e", "_cluster.state.pgroll", "--out", "json"], program(moved, kept + carrying));
  assertEquals(unacknowledged.success, false, "a carrying migration the app has not acknowledged");
  const acknowledged = `app: state: baseline: carried: "20261106_receipt": "${digest}"\n`;
  assertEquals(await generated(program(moved, kept + carrying + acknowledged)), applied, "the applied bytes stay");

  // A further change refuses again, until a migration carries it too.
  const again = await cue(["export", "-", "-e", "_cluster.state.pgroll", "--out", "json"],
    program(moved + `\n          {name: "memo", type: "string", required: false},`, kept + carrying + acknowledged));
  assertEquals(again.success, false, "a change past the acknowledged one");
});

Deno.test("rawMigrations can override 006_policies.sql and 008_publication.sql for retained baselines", async () => {
  const program = paymentProgram({
    entity: `Catalog: {table: "catalog", durability: "server", access: {scope: "public"}, fields: [{name: "id", type: "uuid", pk: true}]}`,
  }) + `\napp: state: rawMigrations: [{name: "006_policies.sql", src: "pinned/006_policies.sql"}, {name: "008_publication.sql", src: "pinned/008_publication.sql"}]\n`;
  const files = await emitFiles(program) as Record<string, unknown>;
  assertEquals(files[".pronto/database/migrations/006_policies.sql"], undefined);
  assertEquals(files[".pronto/database/migrations/008_publication.sql"], undefined);
  const listed = await cue(["export", "-", "-e", "_cluster.state.migrations", "--out", "json"], program);
  assert(listed.success, listed.stderr);
  const names = JSON.parse(listed.stdout) as string[];
  assert(names.includes("pinned/006_policies.sql"), listed.stdout);
  assert(names.includes("pinned/008_publication.sql"), listed.stdout);
});

Deno.test("rawMigrations can override 803_blob_claims.sql for retained baselines", async () => {
  const program = paymentProgram({ vendored: "" }).replace("capabilities: {hatches: {},", "capabilities: {blobs: true, hatches: {},") +
    `\napp: state: rawMigrations: [{name: "803_blob_claims.sql", src: "pinned/803_blob_claims.sql"}]\n`;
  const files = await emitFiles(program) as Record<string, unknown>;
  assertEquals(files[".pronto/database/migrations/803_blob_claims.sql"], undefined);
  const listed = await cue(["export", "-", "-e", "_cluster.state.migrations", "--out", "json"], program);
  assert(listed.success, listed.stderr);
  const names = JSON.parse(listed.stdout) as string[];
  assert(names.includes("pinned/803_blob_claims.sql"), listed.stdout);
  assertEquals(names.includes(".pronto/database/migrations/803_blob_claims.sql"), false, listed.stdout);
});

// A live database that ran migrations past `after` refuses a later entity named
// under it, as sorting before them (pglite-workerd's OutOfOrderScript, mecha's
// migrate step): Snapcards' Conversion arrived when production had run
// 20261125_*, and 20261106_conversion could never be applied there.
Deno.test("a later entity added after later migrations arrives under its own date", async () => {
  const program = paymentProgram({ entity: receipt }) + `\napp: state: baseline: {entities: ["Payment", "AppUser"], after: "20261106", arrived: Receipt: "20261127"}\n`;
  const pgroll = await cue(["export", "-", "-e", `[for n, _ in _cluster.state.pgroll {n}]`, "--out", "json"], program);
  assert(pgroll.success, pgroll.stderr);
  assertEquals(JSON.parse(pgroll.stdout), ["20261127_receipt"]);
  assert(".pronto/database/pgroll/20261127_receipt.json" in await emitFiles(program));
  const notLater = await cue(["export", "-", "-e", "_cluster.state.pgroll", "--out", "json"],
    paymentProgram({ entity: receipt }) + `\napp: state: baseline: {entities: ["Payment", "AppUser"], after: "20261106", arrived: Payment: "20261127"}\n`);
  assertEquals(notLater.success, false, "an arrival for an entity the baseline holds");
});

// A held baseline emits no machines step, so a later entity whose default
// mints a machine id would name a function nothing had defined.
Deno.test("a later entity whose default reads the machine defines and grants it before its table", async () => {
  const minted = receipt.replace('{name: "id", type: "uuid", pk: true}', '{name: "id", type: "uuid", pk: true, default: "machine_uuid()"}');
  const program = paymentProgram({ entity: minted }) + `\napp: state: baseline: {entities: ["Payment", "AppUser"], after: "20261106"}\n`;
  const up = await cue(["export", "-", "-e", `_cluster.state.pgroll["20261106_receipt"].operations[0].sql.up`, "--out", "text"], program);
  assert(up.success, up.stderr);
  const grant = up.stdout.indexOf("GRANT EXECUTE ON FUNCTION machine_clock(), machine_uuid() TO anon, app_user, service;");
  assert(up.stdout.indexOf("CREATE OR REPLACE FUNCTION machine_uuid()") >= 0 && grant >= 0);
  assert(grant < up.stdout.indexOf("CREATE TABLE IF NOT EXISTS receipt ("));
});

// Regression: the machines step granted the helpers when any server entity's
// default read them, so declaring a later entity with one rewrote the applied
// 010_machines.sql, which the later entity's own migration already grants.
Deno.test("a later entity whose default reads the machine leaves the baseline's bytes alone", async () => {
  const before = await emitFiles(paymentProgram() + `\napp: state: baseline: {entities: ["Payment", "AppUser"], after: "20261106"}\n`);
  const minted = receipt.replace('{name: "id", type: "uuid", pk: true}', '{name: "id", type: "uuid", pk: true, default: "machine_uuid()"}');
  const after = await emitFiles(paymentProgram({ entity: minted }) + `\napp: state: baseline: {entities: ["Payment", "AppUser"], after: "20261106"}\n`);
  assert(before[".pronto/database/migrations/010_machines.sql"] !== undefined);
  for (const file of baseline) assertEquals(after[file]?.text, before[file]?.text, file);
});

// Regression: a later entity's migration defined the helpers only for a field
// default, so one whose read invocation mints its incarnation by machine_uuid()
// failed its first insertion when the held baseline predated the helper.
Deno.test("a later entity whose machine mints an id defines the helper before its table", async () => {
  const program = readProgram() + `\napp: state: baseline: {entities: ["AppUser"], after: "20261106"}\n`;
  const up = await cue(["export", "-", "-e", `_cluster.state.pgroll["20261106_payment"].operations[0].sql.up`, "--out", "text"], program);
  assert(up.success, up.stderr);
  const defined = up.stdout.indexOf("CREATE OR REPLACE FUNCTION machine_uuid()");
  assert(defined >= 0 && defined < up.stdout.indexOf("CREATE TABLE IF NOT EXISTS payment ("));
  assert(defined < up.stdout.indexOf(':= machine_uuid();'));
  assertEquals(up.stdout.includes("GRANT EXECUTE ON FUNCTION machine_clock(), machine_uuid()"), false);
});

// Regression: the detector matched only the lowercase spelling with nothing
// between the parentheses, so a default PostgreSQL reads as the same call
// created its table before anything defined the function.
Deno.test("a default naming a helper in any case or spacing defines it before the table", async () => {
  const minted = receipt.replace('{name: "id", type: "uuid", pk: true}', '{name: "id", type: "uuid", pk: true, default: "MACHINE_UUID( )"}');
  const files = await emitFiles(paymentProgram({ entity: minted }));
  const tables = files[".pronto/database/migrations/005_create_tables.sql"].text;
  const defined = tables.indexOf("CREATE OR REPLACE FUNCTION machine_uuid()");
  assert(defined >= 0 && defined < tables.indexOf("CREATE TABLE IF NOT EXISTS receipt ("));
  const later = await cue(["export", "-", "-e", `_cluster.state.pgroll["20261106_receipt"].operations[0].sql.up`, "--out", "text"],
    paymentProgram({ entity: minted }) + `\napp: state: baseline: {entities: ["Payment", "AppUser"], after: "20261106"}\n`);
  assert(later.success, later.stderr);
  assertStringIncludes(later.stdout, "GRANT EXECUTE ON FUNCTION machine_clock(), machine_uuid() TO anon, app_user, service;");
});

Deno.test("806_read_reach.sql keeps baseline policies unchanged, and later shared/folder entities use EXISTS from the start", async () => {
  const baseEntities = ["Payment", "AppUser", "GroupMember", "Company", "CompanyGrant", "ExpenseType", "Advance", "AdvanceGrant"];
  const heldOnly = driveProgram() + `\napp: state: baseline: {entities: ${JSON.stringify(baseEntities)}, after: "20261106"}\n`;
  const noBaseline = await emitFiles(driveProgram());
  const withBaseline = await emitFiles(heldOnly);
  assertEquals(withBaseline[".pronto/database/migrations/006_policies.sql"]?.text, noBaseline[".pronto/database/migrations/006_policies.sql"]?.text);
  assertEquals(withBaseline[".pronto/database/migrations/806_read_reach.sql"]?.text, noBaseline[".pronto/database/migrations/806_read_reach.sql"]?.text);

  const laterSharedAndChild = driveEntities + `
      Project: {
        table: "project"
        durability: "server"
        access: {scope: "private", owner: "owner_id", shared: {via: "project_grant", on: "project_id", user: "user_id", role: "role"}}
        fields: [{name: "id", type: "uuid", pk: true}, {name: "owner_id", type: "uuid"}, {name: "title", type: "string"}]
      }
      ProjectGrant: {
        table: "project_grant"
        durability: "server"
        access: {scope: "folder", parent: "Project", on: "project_id"}
        fields: [{name: "id", type: "uuid", pk: true}, {name: "project_id", type: "uuid", ref: "project"}, {name: "user_id", type: "uuid"}, {name: "role", type: "string"}]
      }
      AdvanceNote: {
        table: "advance_note"
        durability: "server"
        access: {scope: "folder", parent: "Advance", on: "advance_id"}
        fields: [{name: "id", type: "uuid", pk: true}, {name: "advance_id", type: "uuid", ref: "advance"}, {name: "body", type: "string"}]
      }`;
  const extended = driveProgram(laterSharedAndChild) + `\napp: state: baseline: {entities: ${JSON.stringify(baseEntities)}, after: "20261106"}\n`;
  const after = await emitFiles(extended);
  for (const file of [".pronto/database/migrations/006_policies.sql", ".pronto/database/migrations/806_read_reach.sql"]) {
    assertEquals(after[file]?.text, withBaseline[file]?.text, file);
  }

  const exportedUp: Record<string, string> = {};
  for (const [mig, expected] of [
    ["20261106_project", "EXISTS (SELECT 1 FROM project_reach pronto_reach WHERE pronto_reach.row_id = project.id)"],
    ["20261106_project_grant", "CREATE INDEX IF NOT EXISTS project_grant_project_id ON project_grant (project_id);"],
    ["20261106_project_grant", "EXISTS (SELECT 1 FROM project_reach pronto_reach WHERE pronto_reach.row_id = project_grant.project_id)"],
    ["20261106_advance_note", "CREATE INDEX IF NOT EXISTS advance_note_advance_id ON advance_note (advance_id);"],
    ["20261106_advance_note", "EXISTS (SELECT 1 FROM advance_reach pronto_reach WHERE pronto_reach.row_id = advance_note.advance_id)"],
  ]) {
    const up = await cue(["export", "-", "-e", `_cluster.state.pgroll["${mig}"].operations[0].sql.up`, "--out", "json"], extended);
    assert(up.success, up.stderr);
    const sql = JSON.parse(up.stdout) as string;
    exportedUp[mig] = sql;
    assertStringIncludes(sql, expected);
    assertEquals(/IN \(SELECT x\.row_id FROM (?:project|advance)_reach\b/.test(sql), false);
  }

  // Regression: released post-baseline migrations generated with IN keep zero
  // drift, and newly declared EXISTS migrations also round-trip cleanly.
  const prePrProject = exportedUp["20261106_project"].replace(
    "EXISTS (SELECT 1 FROM project_reach pronto_reach WHERE pronto_reach.row_id = project.id)",
    "project.id IN (SELECT x.row_id FROM project_reach x)",
  );
  const prePrNote = exportedUp["20261106_advance_note"]
    .replace("CREATE INDEX IF NOT EXISTS advance_note_advance_id ON advance_note (advance_id);\n", "")
    .replace(
      "EXISTS (SELECT 1 FROM advance_reach pronto_reach WHERE pronto_reach.row_id = advance_note.advance_id)",
      "advance_note.advance_id IN (SELECT x.row_id FROM advance_reach x)",
    );
  for (const declaredMigs of [
    `app: state: migrations: {"20261106_project": operations: [{sql: {onComplete: true, up: ${JSON.stringify(prePrProject)}}}], "20261106_advance_note": operations: [{sql: {onComplete: true, up: ${JSON.stringify(prePrNote)}}}]}`,
    `app: state: migrations: {"20261106_project": operations: [{sql: {onComplete: true, up: ${JSON.stringify(exportedUp["20261106_project"])}}}], "20261106_advance_note": operations: [{sql: {onComplete: true, up: ${JSON.stringify(exportedUp["20261106_advance_note"])}}}]}`,
  ]) {
    const kept = await cue(["export", "-", "-e", `{pgroll: _cluster.state.pgroll, read_reach: _cluster.state.reconcile.read_reach}`, "--out", "json"], extended + `\n${declaredMigs}\n`);
    assert(kept.success, kept.stderr);
    const parsedKept = JSON.parse(kept.stdout);
    assertStringIncludes(parsedKept.read_reach, "DROP POLICY IF EXISTS project_app_user_select ON project;");
    assertStringIncludes(parsedKept.read_reach, "DROP POLICY IF EXISTS advance_note_app_user_select ON advance_note;");
  }

  const reconcile = await cue(["export", "-", "-e", `_cluster.state.reconcile.read_reach`, "--out", "text"], extended);
  assert(reconcile.success, reconcile.stderr);
  for (const table of ["company", "advance", "advance_grant", "project", "project_grant", "advance_note"]) {
    assertStringIncludes(reconcile.stdout, `DROP POLICY IF EXISTS ${table}_app_user_select ON ${table};`);
  }
});
