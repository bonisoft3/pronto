// What the replay concludes from a pair of catalog states, and where it sends
// the reader. The query is the thing under test: every case here is one a
// migration can produce and a text pass cannot see.

import { assertEquals, assertThrows } from "jsr:@std/assert@1";
import { fileURLToPath } from "node:url";
import { retainedUpgrades, bootstrapScript, failedBootstrapStep, initdbTouchesShared, locate, pgrollMigrations, plain, fixtureDefinitions, replacementFindings, compareCatalogs, isDynamicClusterInitdb, isMechaMigrator, jsonHasClusterDdl, scanBootstrapPsql, sqlHasClusterDdl, stripPgEnv, touchesShared, type Column } from "./check-replay.ts";

type Row = { step: number; mig: string; rel: number; tbl: string; col: string; typ: string; ordinal: number };
type Finding = { severity: string; path: string | null; message: string };

const here = (rel: string) => fileURLToPath(new URL(rel, import.meta.url));

/** The query, over states a test supplies rather than a database. */
async function replay(rows: Row[], steps: { step: number; mig: string }[]): Promise<Finding[]> {
  const dir = await Deno.makeTempDir({ prefix: "replay-test-" });
  try {
    await Deno.writeTextFile(`${dir}/states.json`, JSON.stringify(rows));
    await Deno.writeTextFile(`${dir}/steps.json`, JSON.stringify(steps));
    const query = `CREATE TABLE snapshot AS SELECT * FROM read_json_auto('${dir}/states.json');\n` +
      `CREATE TABLE step AS SELECT * FROM read_json_auto('${dir}/steps.json');\n` +
      await Deno.readTextFile(here("./replay.sql"));
    const out = await new Deno.Command("mise", {
      args: ["x", "--", "duckdb", "-json", "-c", query],
      stdout: "piped",
      stderr: "piped",
    }).output();
    const stdout = new TextDecoder().decode(out.stdout).trim();
    if (!out.success) throw new Error(new TextDecoder().decode(out.stderr));
    return stdout === "" ? [] : JSON.parse(stdout);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

/** A column of `article`. `rel` defaults to one relation living across steps. */
const col = (step: number, mig: string, col: string, ordinal: number, typ = "text", rel = 100): Row => ({
  step,
  mig,
  rel,
  tbl: "article",
  col,
  typ,
  ordinal,
});

Deno.test("a name that moved under a living ordinal is a rename", async () => {
  const found = await replay(
    [col(1, "a.sql", "image_url", 5), col(2, "b.sql", "avatar_url", 5)],
    [{ step: 1, mig: "a.sql" }, { step: 2, mig: "b.sql" }],
  );
  assertEquals(found.length, 1);
  assertEquals(found[0].path, "b.sql");
  assertEquals(found[0].message.includes("was renamed to avatar_url"), true);
});

Deno.test("a name that left with its ordinal is a loss", async () => {
  const found = await replay(
    [col(1, "a.sql", "bio", 3), col(2, "b.sql", "id", 1)],
    [{ step: 1, mig: "a.sql" }, { step: 2, mig: "b.sql" }],
  );
  assertEquals(found.length, 1);
  assertEquals(found[0].message.includes("bio (column 3) is gone"), true);
});

Deno.test("a column whose type changed under the same ordinal is a retype", async () => {
  const found = await replay(
    [col(1, "a.sql", "subtitle", 4, "text"), col(2, "b.sql", "subtitle", 4, "integer")],
    [{ step: 1, mig: "a.sql" }, { step: 2, mig: "b.sql" }],
  );
  assertEquals(found.length, 1);
  assertEquals(found[0].message.includes("was text and is integer"), true);
});

Deno.test("an added column is not a finding: it costs no holder anything", async () => {
  const found = await replay(
    [col(1, "a.sql", "id", 1), col(2, "b.sql", "id", 1), col(2, "b.sql", "subtitle", 2)],
    [{ step: 1, mig: "a.sql" }, { step: 2, mig: "b.sql" }],
  );
  assertEquals(found, []);
});

Deno.test("a table dropped and recreated with the same shape is still a loss", async () => {
  // Matched on name and column number alone this reads as no change at all:
  // attnum restarts at 1 in the new relation, so every column pairs with the
  // dead table's and nothing differs — while every row is gone. The relation's
  // identity is the only thing that separates the two states.
  const found = await replay(
    [
      col(1, "a.sql", "id", 1, "integer", 100),
      col(1, "a.sql", "body", 2, "text", 100),
      col(2, "b.sql", "id", 1, "integer", 200),
      col(2, "b.sql", "body", 2, "text", 200),
    ],
    [{ step: 1, mig: "a.sql" }, { step: 2, mig: "b.sql" }],
  );
  assertEquals(found.length, 1);
  assertEquals(found[0].path, "b.sql");
  assertEquals(found[0].message.includes("was dropped and recreated"), true);
});

Deno.test("a recreated table is not reported as having renamed a column", async () => {
  // The worse half of the same defect: pairing across relations turns total
  // data loss into a note about JSON keys, which reads like a much smaller
  // event than the one that happened.
  const found = await replay(
    [
      col(1, "a.sql", "body", 2, "text", 100),
      col(2, "b.sql", "name", 2, "text", 200),
    ],
    [{ step: 1, mig: "a.sql" }, { step: 2, mig: "b.sql" }],
  );
  assertEquals(found.length, 1);
  assertEquals(found[0].message.includes("renamed"), false);
  assertEquals(found[0].message.includes("was dropped and recreated"), true);
});

Deno.test("the migration that drops the last table is still named", async () => {
  // It appears in neither the state before it nor the state after, so a step
  // list derived from the snapshot would leave the most destructive migration
  // there is as the only one a finding could not attribute.
  const found = await replay(
    [col(1, "a.sql", "id", 1), col(3, "c.sql", "id", 1)],
    [{ step: 1, mig: "a.sql" }, { step: 2, mig: "b_drops_everything.sql" }, { step: 3, mig: "c.sql" }],
  );
  assertEquals(found.length, 1);
  assertEquals(found[0].path, "b_drops_everything.sql");
});

Deno.test("a spinner's escape codes do not reach a finding", () => {
  assertEquals(plain("\u001b[96m▀ \u001b[0m working (0s)\r   \r\u001b[91mFailed: no such table\u001b[0m"), "Failed: no such table");
});

Deno.test("the diagnosis survives the frames pgroll draws after it", () => {
  // The whole stderr, as pgroll actually emits it: the sentence is in the
  // middle, the word is "failed" and not "error", and the run ends on an erase
  // frame. Taking the last frame, or grepping for "error", yields "" — and the
  // finding then names a failure it does not describe.
  const stderr = "\u001b[96m| \u001b[0m starting (0s)\r" +
    "\u001b[91mfailed: column \"body\" does not exist\u001b[0m\n" +
    " cleaning up (0s)\r   \r";
  assertEquals(plain(stderr), 'failed: column "body" does not exist');
  // Under migrate.nu, Nushell appends its own external_command wrapper after
  // pgroll's stderr; the finding still reports pgroll's diagnosis rather than
  // Nushell's generic "x External command failed".
  const wrapped = stderr + "\nError: nu::shell::external_command\n\n  x External command failed\n    ,-[migrate.nu:49:4]\n 49 | ^pgroll start $file --complete\n    : `-- External command had a non-zero exit code\n    `----\n";
  assertEquals(plain(wrapped), 'failed: column "body" does not exist');
});

Deno.test("declared migrations are named without their extension, in applied order", () => {
  assertEquals(pgrollMigrations("03_c.json\n01_a.json\n02_b.json\nnotes.txt\n"), ["01_a", "02_b", "03_c"]);
});

Deno.test("applied order is byte order, as the migrate target applies them", () => {
  // localeCompare puts "1_z" before "10_a"; the runner globs and compares
  // under LC_ALL=C, where "_" sorts after every digit.
  assertEquals(pgrollMigrations("10_a.json\n1_z.json\n0_b.json\n"), ["0_b", "10_a", "1_z"]);
});

Deno.test({ name: "a dangling link is the app's file, not the image's", ignore: Deno.build.os === "windows" }, async () => {
  // stat follows the link and reports its missing target as absence, which
  // sent a reader to mecha's copy when the fault was the app's own link; the
  // link is what lstat sees.
  const dir = await Deno.makeTempDir({ prefix: "replay-locate-link-" });
  try {
    await Deno.mkdir(`${dir}/.pronto/database/migrations`, { recursive: true });
    await Deno.symlink(`${dir}/nowhere.sql`, `${dir}/.pronto/database/migrations/005_create_tables.sql`);
    assertEquals(
      await locate(dir, "/docker-entrypoint-initdb.d/005_create_tables.sql"),
      ".pronto/database/migrations/005_create_tables.sql",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a finding lands on the app's own file when it has one", async () => {
  // And on the image's otherwise: a step the cluster contributed is not the
  // app's to fix, and sending a reader to a path they cannot open is worse
  // than naming the image.
  const dir = await Deno.makeTempDir({ prefix: "replay-locate-" });
  try {
    await Deno.mkdir(`${dir}/.pronto/database/migrations`, { recursive: true });
    await Deno.writeTextFile(`${dir}/.pronto/database/migrations/005_create_tables.sql`, "");
    assertEquals(
      await locate(dir, "/docker-entrypoint-initdb.d/005_create_tables.sql"),
      ".pronto/database/migrations/005_create_tables.sql",
    );
    assertEquals(
      await locate(dir, "/docker-entrypoint-initdb.d/003_rls.sql"),
      "the database image's 003_rls.sql",
    );
    await Deno.mkdir(`${dir}/services/database/sql`, { recursive: true });
    await Deno.writeTextFile(`${dir}/services/database/sql/003_rls.sql`, "");
    assertEquals(
      await locate(dir, "/docker-entrypoint-initdb.d/003_rls.sql", ["services/database/sql/003_rls.sql"]),
      "services/database/sql/003_rls.sql",
    );
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

const column = (table: string, rel = 1, kind = "r", col = "id", typ = "integer"): Column => ({ tbl: table, rel, kind, col, typ, ordinal: 1 });

Deno.test("retained projections are explicit and retain their reader columns", () => {
  const before = [column("feed")];
  const declaration = { feed: { kind: "view" as const, note: "computed from retained source rows" } };
  assertEquals(replacementFindings(before, [column("feed", 2, "v")], declaration, "fixture"), []);
  assertEquals(replacementFindings(before, [], declaration, "fixture").length > 0, true);
  assertEquals(replacementFindings(before, [column("feed", 2, "r")], declaration, "fixture").length > 0, true);
  assertEquals(replacementFindings(before, [column("feed", 2, "v", "id", "text")], declaration, "fixture").length > 0, true);
  assertEquals(replacementFindings([], [column("feed", 2, "v")], declaration, "fixture").length > 0, true);
});

Deno.test("a retained view disappearing is a reader loss; unrelated table replacement still fails", async () => {
  const before = [column("feed", 1, "v"), column("account", 2)];
  const missingView = await compareCatalogs(before, [column("account", 2)], "upgrade");
  assertEquals(missingView.length, 1);
  assertEquals(missingView[0].message.includes("feed"), true);
  const recreated = await compareCatalogs(before, [column("feed", 1, "v"), column("account", 3)], "upgrade");
  assertEquals(recreated.length, 1);
  assertEquals(recreated[0].message.includes("dropped and recreated"), true);
  assertEquals(await compareCatalogs([], [], "empty"), []);
});

Deno.test("retained fixture typos cannot silently remove upgrade coverage", () => {
  const fixture = { name: "feed", omitInitdb: ["020_view.sql"], through: "010_previous", seed: "tests/replay/seed.sql", verify: "tests/replay/verify.sql", replacements: {} };
  assertEquals(fixtureDefinitions([fixture]), [fixture]);
  assertThrows(() => fixtureDefinitions([{ ...fixture, verification: "ignored.sql" }]));
  assertThrows(() => fixtureDefinitions([fixture, fixture]));
  assertThrows(() => fixtureDefinitions([{ ...fixture, seed: "tests/../../seed.sql" }]));
  assertThrows(() => fixtureDefinitions([{ ...fixture, replacements: { feed: { kind: "view", note: "" } } }]));
});

Deno.test("bootstrapScript emits step markers in order, omits matching basenames, resets sessions, and escapes paths", () => {
  const scripts = ["/initdb/010_a.sql", "/initdb/020_skip.sql", "/initdb/dir with 'quote'/030_c.sql"];
  assertEquals(
    bootstrapScript(scripts, ["020_skip.sql"]),
    [
      "\\echo __PRONTO_REPLAY_STEP__0",
      "\\i '/initdb/010_a.sql'",
      "\\set QUIET 1",
      "\\c -",
      "\\set ON_ERROR_STOP 1",
      "\\set AUTOCOMMIT on",
      "\\set ON_ERROR_ROLLBACK off",
      "\\echo",
      "\\echo __PRONTO_REPLAY_STEP__2",
      "\\i '/initdb/dir with ''quote''/030_c.sql'",
      "",
    ].join("\n"),
  );
  assertEquals(
    bootstrapScript(scripts, ["020_skip.sql"], { db: "pronto_replay", user: "postgres", host: "127.0.0.1", port: "5432", unsets: ["feature"] }),
    [
      "\\echo __PRONTO_REPLAY_STEP__0",
      "\\i '/initdb/010_a.sql'",
      "\\set QUIET 1",
      "\\unset feature",
      "\\c 'pronto_replay' 'postgres' '127.0.0.1' '5432'",
      "\\set ON_ERROR_STOP 1",
      "\\set AUTOCOMMIT on",
      "\\set ON_ERROR_ROLLBACK off",
      "\\echo",
      "\\echo __PRONTO_REPLAY_STEP__2",
      "\\i '/initdb/dir with ''quote''/030_c.sql'",
      "",
    ].join("\n"),
  );
  assertEquals(
    bootstrapScript(["/initdb/010_a.sql"], []),
    "\\echo __PRONTO_REPLAY_STEP__0\n\\i '/initdb/010_a.sql'\n",
  );
  assertThrows(() => bootstrapScript(scripts, ["999_missing.sql"]), Error, "unknown initdb step 999_missing.sql");
});

Deno.test("failedBootstrapStep resolves the first, middle, last, or missing marker", () => {
  const scripts = ["/initdb/010_a.sql", "/initdb/020_b.sql", "/initdb/030_c.sql"];
  assertEquals(failedBootstrapStep("__PRONTO_REPLAY_STEP__0", scripts), "/initdb/010_a.sql");
  assertEquals(
    failedBootstrapStep("__PRONTO_REPLAY_STEP__0\nCREATE TABLE\n__PRONTO_REPLAY_STEP__1\n", scripts),
    "/initdb/020_b.sql",
  );
  assertEquals(
    failedBootstrapStep("__PRONTO_REPLAY_STEP__0\n__PRONTO_REPLAY_STEP__1\n__PRONTO_REPLAY_STEP__2", scripts),
    "/initdb/030_c.sql",
  );
  assertEquals(failedBootstrapStep("CREATE TABLE\n", scripts), undefined);
  assertEquals(failedBootstrapStep("", scripts), undefined);
  assertEquals(
    failedBootstrapStep("__PRONTO_REPLAY_STEP__nonce_1\n__PRONTO_REPLAY_STEP__0\n", scripts, "__PRONTO_REPLAY_STEP__nonce_"),
    "/initdb/020_b.sql",
  );
  assertEquals(failedBootstrapStep("__PRONTO_REPLAY_STEP__nonce_99\n", scripts, "__PRONTO_REPLAY_STEP__nonce_"), undefined);
});

Deno.test("scanBootstrapPsql collects local variables for unset and flags unisolated commands", () => {
  assertEquals(scanBootstrapPsql("CREATE TABLE t (body text);\n-- \\i /x\nSELECT '\\gset';\nSELECT $$\\cd /tmp$$;\nSELECT 1::int;\n"), { vars: [], hasVar: false, isolated: false, switchesDb: false });
  assertEquals(scanBootstrapPsql("\\set ON_ERROR_STOP on\n\\set feature enabled\n\\getenv myuser POSTGRES_USER\n"), { vars: ["feature", "myuser"], hasVar: false, isolated: true, switchesDb: false });
  assertEquals(scanBootstrapPsql("\\c postgres\n"), { vars: [], hasVar: false, isolated: true, switchesDb: true });
  assertEquals(scanBootstrapPsql("SELECT 'ALTER ROLE x' \\gexec\n"), { vars: [], hasVar: false, isolated: true, switchesDb: true });
  assertEquals(scanBootstrapPsql("\\i /tmp/other.sql\n"), { vars: [], hasVar: false, isolated: true, switchesDb: true });
  assertEquals(scanBootstrapPsql("ALTER ROLE postgres SET application_name TO :'DBNAME';\n"), { vars: [], hasVar: true, isolated: false, switchesDb: false });
  assertEquals(scanBootstrapPsql("SELECT 1 \\gset\n").isolated, true);
  assertEquals(scanBootstrapPsql("\\pset null '(null)'\n").isolated, true);
  assertEquals(scanBootstrapPsql("\\x on\n").isolated, true);
  assertEquals(scanBootstrapPsql("\\set 'feature' enabled\n").isolated, true);
  assertEquals(scanBootstrapPsql("\\unset VERSION\n").isolated, true);
  assertEquals(scanBootstrapPsql("\\set ECHO all\n").isolated, true);
  assertEquals(scanBootstrapPsql("SELECT :ROW_COUNT;\n").isolated, true);
  assertEquals(scanBootstrapPsql("SELECT :'SQLSTATE';\n").isolated, true);
  assertEquals(scanBootstrapPsql("\\if :{?LAST_ERROR_MESSAGE}\n").isolated, true);
  assertEquals(scanBootstrapPsql("\\if :{?ON_ERROR_ROLLBACK}\n").isolated, true);
  assertEquals(scanBootstrapPsql("\\echo $$\n\\set leaked yes\n"), { vars: ["leaked"], hasVar: false, isolated: true, switchesDb: false });
  assertEquals(scanBootstrapPsql("\\echo ready \\set leaked yes\n").isolated, true);
  assertEquals(scanBootstrapPsql("\\echo ready \\connect postgres\n").switchesDb, true);
  assertEquals(touchesShared("\\echo ready \\connect postgres\n"), true);
  assertEquals(touchesShared("\\echo `touch /tmp/shared`\n"), true);
  assertEquals(touchesShared("\\qecho `touch /tmp/shared`\n"), true);
  assertEquals(touchesShared("\\copy items TO '/tmp/shared.csv'\n"), true);
  assertEquals(touchesShared("\\copy items FROM '/tmp/shared.csv'\n"), true);
  assertEquals(scanBootstrapPsql("COPY x FROM STDIN;\nO'Brien\n\\.\n\\set leaked 1\n").isolated, true);
  assertEquals(touchesShared("COPY x FROM STDIN;\nO'Brien\n\\.\nALTER ROLE anon;\n"), true);
  assertEquals(scanBootstrapPsql("\\echo ok \\\\ \\set leaked yes\n").isolated, true);
  assertEquals(scanBootstrapPsql("\\set previous :ROW_COUNT\n").isolated, true);
});

Deno.test("jsonHasClusterDdl and sqlHasClusterDdl detect shared-catalog mutations with comments", async () => {
  assertEquals(jsonHasClusterDdl(JSON.stringify({ operations: [{ sql: { up: "ALTER\nROLE anon SET statement_timeout = '5s'" } }] })), true);
  assertEquals(sqlHasClusterDdl("ALTER /* migration */ ROLE anon SET lock_timeout = '2s';"), true);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN ALTER /* migration */ ROLE anon SET lock_timeout = '2s'; END $$;"), true);
  assertEquals(sqlHasClusterDdl("DO 'BEGIN ALTER /* migration */ ROLE anon SET lock_timeout = ''2s''; END';"), true);
  assertEquals(sqlHasClusterDdl("DO 'BEGIN ALTER '\n'ROLE anon SET lock_timeout = 1000; END';"), true);
  assertEquals(sqlHasClusterDdl("DO E'BEGIN ALTER /* migration */ ROLE anon SET lock_timeout = ''2s''; END';"), true);
  assertEquals(sqlHasClusterDdl("DO 'BEGIN /* ALTER ROLE anon */ INSERT INTO t VALUES (1); END';"), false);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE 'ALTER ' || 'ROLE anon SET statement_timeout = 5000'; END $$;"), true);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE ('ALTER ' || 'ROLE anon SET statement_timeout = 5000'); END $$;"), true);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE('ALTER ' || 'ROLE anon SET lock_timeout = 5000'); END $$;"), true);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE'ALTER ' || 'ROLE anon SET lock_timeout = 5000'; END $$;"), true);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE 'ALTER '\n'ROLE anon SET statement_timeout = 5000'; END $$;"), true);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE format('ALTER '\n'ROLE anon SET lock_timeout = %L', '2s'); END $$;"), true);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE format('ALTER RO%s anon SET statement_timeout = %L', 'LE', '5s'); END $$;"), true);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE format('GRANT CREATE ON %s %I TO anon', 'DATABASE', 'postgres'); END $$;"), true);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE format('GRANT CREATE ON %s %I TO anon', v_kind, 'postgres'); END $$;"), true);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE format('SELECT %s(%L)', fn, slot); END $$;"), true);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE format('SELECT %I(%L,%L)','pg_create_logical_' || 'replication_slot','fixture_slot','pgoutput'); END $$;"), true);
  assertEquals(sqlHasClusterDdl("SELECT pg_database_size('pronto_replay_1');"), true);
  assertEquals(sqlHasClusterDdl("GRANT \"on\" TO app_user;"), true);
  assertEquals(sqlHasClusterDdl("REVOKE \"on\" FROM app_user;"), true);
  assertEquals(sqlHasClusterDdl("GRANT SELECT ON public.\"on\" TO anon;"), false);
  assertEquals(sqlHasClusterDdl("SELECT * FROM \"pg_authid\";"), true);
  assertEquals(sqlHasClusterDdl("COPY items TO '/tmp/shared.csv';"), true);
  assertEquals(sqlHasClusterDdl("COPY items TO E'/tmp/shared.csv';"), true);
  assertEquals(sqlHasClusterDdl("COPY (SELECT concat_ws(';', a, b) FROM items) TO '/tmp/replay.csv';"), true);
  assertEquals(sqlHasClusterDdl("COPY items FROM STDIN;"), false);
  assertEquals(sqlHasClusterDdl("COPY items TO STDOUT;"), false);
  assertEquals(sqlHasClusterDdl("SELECT has_database_privilege('pronto_replay_0', 'CONNECT');"), true);
  assertEquals(sqlHasClusterDdl("DO $$ DECLARE r RECORD; BEGIN FOR r IN SELECT 'TABLE' AS kind LOOP r.kind := 'DATABASE'; EXECUTE format('GRANT CREATE ON %s %I TO %I', r.kind, 'postgres', 'anon'); END LOOP; END $$;"), true);
  assertEquals(sqlHasClusterDdl("SELECT * FROM pg_stat_database;"), true);
  assertEquals(sqlHasClusterDdl("SELECT pg_catalog.pg_replication_origin_oid('x');"), true);
  assertEquals(sqlHasClusterDdl("SELECT dblink_exec('dbname=postgres', 'INSERT INTO shared VALUES (1)');"), true);
  assertEquals(sqlHasClusterDdl("SELECT \"dblink_exec\"($$dbname=postgres$$, $$INSERT INTO log VALUES (1)$$);"), true);
  assertEquals(sqlHasClusterDdl("SELECT public.\"dblink_exec\"($$dbname=postgres$$, $$INSERT INTO log VALUES (1)$$);"), true);
  assertEquals(touchesShared("SELECT dblink_exec('dbname=postgres', 'INSERT INTO shared VALUES (1)');"), true);
  assertEquals(sqlHasClusterDdl("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE pid <> pg_backend_pid();"), true);
  assertEquals(sqlHasClusterDdl("SELECT pg_cancel_backend(12345);"), true);
  assertEquals(touchesShared("SELECT 1 FROM pg_stat_activity;"), true);
  assertEquals(stripPgEnv({ PGRST_JWT_SECRET: "secret", PGOPTIONS: "-c x=1", PGDATABASE: "prod", DATABASE_URL: "postgres://x" }), { PGRST_JWT_SECRET: "secret" });
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE format('SELECT 1; ALTER ROLE anon SET lock_timeout = %L', '1s'); END $$;"), true);
  assertEquals(sqlHasClusterDdl("SELECT pg_create_logical_replication_slot('fixture_slot', 'pgoutput');"), true);
  assertEquals(sqlHasClusterDdl("SELECT pg_drop_replication_slot('fixture_slot');"), true);
  assertEquals(touchesShared("SELECT pg_replication_slot_advance('fixture_slot', '0/1');"), true);
  assertEquals(touchesShared("SELECT pg_sync_replication_slots();"), true);
  assertEquals(touchesShared("SELECT * FROM pg_logical_slot_get_changes('fixture_slot', NULL, NULL);"), true);
  assertEquals(touchesShared("SELECT pg_backup_start('fixture');"), true);
  assertEquals(touchesShared("SELECT * FROM pg_get_wal_records_info('0/1', '0/2');"), true);
  assertEquals(touchesShared("SELECT pg_notification_queue_usage();"), true);
  assertEquals(touchesShared("SELECT pg_current_xact_id(), txid_current();"), true);
  assertEquals(touchesShared("SELECT age(xmin), mxid_age('1'::xid) FROM account;"), true);
  assertEquals(touchesShared('SELECT "age"(xmin) FROM account;'), true);
  assertEquals(touchesShared("CREATE TABLE items (age int);"), false);
  assertEquals(touchesShared("SELECT * FROM pg_catalog.pg_get_lock_status();"), true);
  assertEquals(touchesShared("SELECT * FROM pg_catalog.pg_get_shmem_allocations();"), true);
  assertEquals(touchesShared("SELECT * FROM mecha.txn_trace;"), true);
  assertEquals(sqlHasClusterDdl('SELECT * FROM U&"pg\\005fdatabase";'), true);
  assertEquals(sqlHasClusterDdl('SELECT * FROM U&"pg!005fdatabase" UESCAPE \'!\';'), true);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE U&'SELECT * FROM pg\\005fdatabase'; END $$;"), true);
  assertEquals(sqlHasClusterDdl('SELECT * FROM U&"pg\\ZZZZ";'), true);
  assertEquals(sqlHasClusterDdl('SELECT U&"normal\\005fcol" FROM items;'), false);
  assertEquals(sqlHasClusterDdl('ALTER ROLE"anon" SET statement_timeout = \'5s\';'), true);
  assertEquals(sqlHasClusterDdl('SELECT * FROM mecha."txn_trace";'), true);
  assertEquals(sqlHasClusterDdl("SELECT $$it's$$; SELECT count(*) FROM pg_database; SELECT $$it's$$;"), true);
  assertEquals(sqlHasClusterDdl("DO $outer$ BEGIN SELECT $$it's$$; PERFORM count(*) FROM pg_database; SELECT $$it's$$; END $outer$;"), true);
  assertEquals(touchesShared("DO $$ BEGIN EXECUTE format('SELECT count(*) FROM ONLY %I', 'pg_' || 'database'); END $$;"), true);
  assertEquals(touchesShared("DO $$ DECLARE n int; BEGIN EXECUTE format('SELECT count(*) FROM ONLY (%I)', 'pg_' || 'database') INTO n; END $$;"), true);
  assertEquals(touchesShared("DO $$ DECLARE n int; BEGIN EXECUTE format('SELECT count(*) FROM ONLY (%s)', 'pg_' || 'database') INTO n; END $$;"), true);
  assertEquals(touchesShared("DO $$ DECLARE n int; BEGIN EXECUTE format('SELECT count(*) FROM (TABLE %I) t', 'pg_' || 'database') INTO n; END $$;"), true);
  assertEquals(touchesShared("DO $$ DECLARE n int; BEGIN EXECUTE format('SELECT count(*) FROM account, %I WHERE datname = %L', 'pg_' || 'database', 'pronto_replay_1') INTO n; END $$;"), true);
  assertEquals(touchesShared("DO $$ DECLARE n int; BEGIN EXECUTE format('SELECT count(*) FROM account, %s WHERE datname = %L', 'pg_' || 'database', 'pronto_replay_1') INTO n; END $$;"), true);
  assertEquals(touchesShared("DO $$ DECLARE n int; BEGIN EXECUTE format('SELECT count(*) FROM (%I AS d CROSS JOIN (VALUES (1)) AS x(n))', 'pg_' || 'database') INTO n; END $$;"), true);
  assertEquals(touchesShared("DO $$ DECLARE n int; BEGIN EXECUTE format('SELECT count(*) FROM account CROSS JOIN (%I AS d)', 'pg_' || 'database') INTO n; END $$;"), true);
  assertEquals(touchesShared("DO $$ DECLARE n int; BEGIN EXECUTE format('SELECT count(*) FROM (SELECT * FROM (%I) s) q', 'pg_' || 'database') INTO n; END $$;"), true);
  assertEquals(touchesShared("DO $$ DECLARE n int; BEGIN EXECUTE format('SELECT count(*) FROM account JOIN items ON account.id = items.id, (%I AS d)', 'pg_' || 'database') INTO n; END $$;"), true);
  assertEquals(touchesShared("DO $$ DECLARE n int; BEGIN EXECUTE format('SELECT EXISTS (SELECT 1 FROM shape_gone g JOIN shape_rows n ON n.%1$I = g.%1$I WHERE n.%2$I IS DISTINCT FROM g.%2$I)', TG_ARGV[1], TG_ARGV[2]) INTO kept; END $$;"), false);
  assertEquals(touchesShared("DO $$ DECLARE n int; BEGIN EXECUTE format('SELECT 1 FROM account a JOIN items b ON coalesce(a.%I, b.%I) IS NOT NULL ORDER BY a.%I, b.%I', 'id', 'id', 'id', 'id') INTO n; END $$;"), false);
  assertEquals(touchesShared("DO $$ BEGIN EXECUTE format('SELECT %1$L::%s', format_type(23, NULL), 'text FROM pg_' || 'database'); END $$;"), true);
  assertEquals(touchesShared("DO $$ BEGIN EXECUTE format('SELECT count(*) FROM /* catalog */ %I', 'pg_' || 'database'); END $$;"), true);
  assertEquals(touchesShared("DO $$ BEGIN EXECUTE format('SELECT %I /* call */ (%L, %L)', 'pg_create_logical_' || 'replication_slot', 'fixture_slot', 'pgoutput'); END $$;"), true);
  assertEquals(touchesShared("DO $$ BEGIN EXECUTE format('SELECT 1 FROM \"pg_catalog\".%I', 'pg_' || 'database'); END $$;"), true);
  assertEquals(touchesShared("DO $$ BEGIN EXECUTE format('SELECT 1 FROM \"pg_catalog\".%s', 'pg_' || 'database'); END $$;"), true);
  assertEquals(touchesShared("SELECT pg_stat_get_numbackends(1);"), true);
  assertEquals(touchesShared("SELECT query_to_xml('SELECT datname FROM pg_' || 'database', true, false, '');"), true);
  assertEquals(touchesShared("SELECT database_to_xml(true, false, '');"), true);
  assertEquals(touchesShared('SELECT "query_to_xml"(\'SELECT datname FROM pg_\' || \'database\', true, false, \'\');'), true);
  assertEquals(touchesShared("SELECT table_to_xml(('pg_' || 'database')::regclass, true, false, '');"), true);
  assertEquals(touchesShared("SELECT schema_to_xml('pg_catalog', true, false, '');"), true);
  assertEquals(touchesShared("SELECT NOT EXISTS (SELECT FROM ts_stat('SELECT to_tsvector(datname::text) FROM pg_' || 'database'));"), true);
  assertEquals(touchesShared('SELECT "ts_stat"(\'SELECT to_tsvector(datname::text) FROM pg_\' || \'database\');'), true);
  assertEquals(touchesShared("SELECT * FROM pg_get_replication_slots(), pg_get_replication_origin_status();"), true);
  assertEquals(touchesShared("\\l pronto_replay_1\nSELECT true;\n"), true);
  assertEquals(touchesShared("\\list+\nSELECT true;\n"), true);
  assertEquals(touchesShared("\\du\n"), true);
  assertEquals(touchesShared("SELECT * FROM pg_replication_origin;"), true);
  assertEquals(touchesShared("\\echo /*\nALTER ROLE anon SET statement_timeout = '1s';\n"), true);
  assertEquals(touchesShared("\\echo $$\nALTER ROLE anon;\n"), true);
  assertEquals(touchesShared("\\echo '\nSELECT * FROM pg_database;\n"), true);
  assertEquals(touchesShared("CREATE TABLE audit$old$ (id int); ALTER ROLE anon SET statement_timeout = '1s';"), true);
  assertEquals(touchesShared("SELECT $é$--$é$; CREATE ROLE replay_worker;"), true);
  assertEquals(touchesShared("SELECT * FROM pg_roles;"), true);
  assertEquals(touchesShared("SELECT * FROM pg_user;"), true);
  assertEquals(touchesShared("SELECT * FROM pg_group;"), true);
  assertEquals(touchesShared("SELECT * FROM pg_shadow;"), true);
  assertEquals(touchesShared("DO $$ plv8.execute('ALTER ' + 'ROLE service NOLOGIN'); $$ LANGUAGE plv8;"), true);
  assertEquals(touchesShared("DO LANGUAGE pljs $$ const exec = plv8.execute; exec('ALTER ' + 'ROLE service'); $$;"), true);
  assertEquals(touchesShared("CREATE FUNCTION f(language text) RETURNS void LANGUAGE 'plv8' AS $$ plv8['exec'+'ute'](''); $$;"), true);
  assertEquals(touchesShared("CREATE FUNCTION f(language text) RETURNS TABLE(language text) LANGUAGE sql AS $$ SELECT language $$;"), false);
  assertEquals(touchesShared("CREATE TABLE items (language text);"), false);
  assertEquals(touchesShared("CREATE FUNCTION f() RETURNS text AS 'LANGUAGE java' LANGUAGE sql;"), false);
  let nestedSql = "SELECT 1";
  for (let i = 0; i < 30; i++) {
    nestedSql = `DO $l${i}$ BEGIN PERFORM 1; ${nestedSql}; END $l${i}$;`;
  }
  let nestedQuotes = "SELECT 1";
  for (let i = 0; i < 15; i++) {
    nestedQuotes = `DO $q${i}$ BEGIN EXECUTE '${nestedQuotes.replaceAll("'", "''")}'; END $q${i}$;`;
  }
  const t0 = performance.now();
  assertEquals(sqlHasClusterDdl(nestedSql), false);
  assertEquals(sqlHasClusterDdl(nestedQuotes), false);
  assertEquals(performance.now() - t0 < 1000, true);
  assertEquals(touchesShared("SELECT pg_get_object_address('database', ARRAY['pronto_replay_1'], ARRAY[]::text[]);"), true);
  assertEquals(touchesShared("SELECT pg_describe_object(1262, 1, 0);"), true);
  assertEquals(sqlHasClusterDdl("REASSIGN OWNED BY old_role TO new_role;"), true);
  assertEquals(sqlHasClusterDdl("DROP OWNED BY old_role CASCADE;"), true);
  assertEquals(touchesShared("SELECT pg_create_logical_replication_slot('fixture_slot', 'pgoutput');"), true);
  assertEquals(touchesShared("\\set kind ROLE\nALTER :kind anon SET statement_timeout = 5000;\n"), true);
  const rlsSql = await Deno.readTextFile(new URL("../../libraries/mecha/services/database/rls/rls.sql", import.meta.url));
  assertEquals(initdbTouchesShared("003_rls.sql", rlsSql), false);
  assertEquals(initdbTouchesShared("003_rls.sql", `${rlsSql}\nCREATE VIEW dbs AS TABLE pg_database;`), true);
  assertEquals(sqlHasClusterDdl("DO 'BEGIN EXECUTE ''ALTER '' || ''ROLE anon''; END';"), true);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE format('%s ROLE anon', 'ALTER'); END $$;"), true);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE format('ALTER %s anon', 'ROLE'); END $$;"), true);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE 'CREATE FUNCTION mecha.noop() RETURNS void LANGUAGE sql AS $b$ SELECT 1 $b$'; END $$;"), false);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl); END $$;"), true);
  assertEquals(sqlHasClusterDdl("CREATE PROCEDURE p(tbl regclass) LANGUAGE plpgsql AS $$ BEGIN EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl); END $$;"), false);
  assertEquals(sqlHasClusterDdl("DO $$ BEGIN EXECUTE format('SELECT * FROM %s', 'pg_create_logical_' || 'replication_slot(''fixture_slot'', ''pgoutput'')'); END $$;"), true);
  assertEquals(sqlHasClusterDdl("DO $$ DECLARE t regclass := ('pg_' || 'database')::regclass; n int; BEGIN EXECUTE format('SELECT count(*) FROM %s', t) INTO n; END $$;"), true);
  assertEquals(sqlHasClusterDdl("SELECT pg_stat_get_backend_idset(), pg_stat_get_backend_dbid(1);"), true);
  assertEquals(sqlHasClusterDdl("DO $$ DECLARE n int; BEGIN EXECUTE format('SELECT count(*) FROM pg_catalog.%I', 'pg_' || 'database') INTO n; END $$;"), true);
  assertEquals(sqlHasClusterDdl("SELECT * FROM pg_stat_progress_create_index;"), true);
  assertEquals(sqlHasClusterDdl("SELECT * FROM pg_stat_progress_copy;"), true);
  assertEquals(touchesShared("SELECT NOT EXISTS (SELECT FROM pg_stat_get_progress_info('CREATE INDEX'));"), true);
  assertEquals(sqlHasClusterDdl("SELECT count(*) FROM pg_stat_ssl;"), true);
  assertEquals(sqlHasClusterDdl("SELECT count(*) FROM pg_stat_gssapi;"), true);
  assertEquals(sqlHasClusterDdl("SELECT pg_catalog.pg_current_wal_insert_lsn();"), true);
  assertEquals(sqlHasClusterDdl("SELECT pg_catalog.pg_stat_reset_shared('wal');"), true);
  assertEquals(sqlHasClusterDdl("SELECT * FROM pg_ls_waldir();"), true);
  assertEquals(sqlHasClusterDdl("SELECT pg_current_snapshot(), txid_current_snapshot();"), true);
  assertEquals(sqlHasClusterDdl("SELECT NOT EXISTS (SELECT FROM pg_snapshot_xip(pg_current_snapshot()));"), true);
  assertEquals(stripPgEnv({ PGRST_JWT_SECRET: "secret", PgHostAddr: "10.0.0.1", database_url: "postgres://x" }, true), { PGRST_JWT_SECRET: "secret" });
  assertEquals(sqlHasClusterDdl("BEGIN; PREPARE TRANSACTION 'one';"), true);
  assertEquals(sqlHasClusterDdl("COMMIT PREPARED 'one';"), true);
  assertEquals(sqlHasClusterDdl("ROLLBACK PREPARED 'one';"), true);
  assertEquals(sqlHasClusterDdl("COMMENT /* note */ ON ROLE anon IS 'public';"), true);
  assertEquals(sqlHasClusterDdl("SECURITY LABEL ON ROLE anon IS NULL;"), true);
  assertEquals(jsonHasClusterDdl(JSON.stringify({ operations: [{ sql: { up: "GRANT reader TO authenticator;" } }] })), true);
  assertEquals(jsonHasClusterDdl(JSON.stringify({ operations: [{ sql: { up: "REVOKE reader FROM authenticator;" } }] })), true);
  assertEquals(jsonHasClusterDdl(JSON.stringify({ operations: [{ sql: { up: "GRANT CONNECT ON DATABASE postgres TO reader;" } }] })), true);
  assertEquals(jsonHasClusterDdl(JSON.stringify({ operations: [{ sql: { up: "REVOKE CREATE ON TABLESPACE pg_default FROM reader;" } }] })), true);
  assertEquals(jsonHasClusterDdl(JSON.stringify({ operations: [{ sql: { up: "GRANT SELECT ON public.items TO anon;" } }] })), false);
  assertEquals(sqlHasClusterDdl("GRANT EXECUTE ON FUNCTION public.sync_tags() TO service;"), false);
  assertEquals(sqlHasClusterDdl("CREATE TRIGGER article_tags AFTER INSERT ON article FOR EACH ROW EXECUTE FUNCTION sync_tags();"), false);
  assertEquals(jsonHasClusterDdl(JSON.stringify({ operations: [{ sql: { up: "CREATE TABLE items (id int)" } }] })), false);
  assertThrows(() => jsonHasClusterDdl("{invalid json"));
});

Deno.test("isDynamicClusterInitdb distinguishes static role checks from database-dependent role DDL", async () => {
  assertEquals(isDynamicClusterInitdb("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF; END $$;"), false);
  assertEquals(isDynamicClusterInitdb("DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon NOINHERIT; END IF; END $$;"), false);
  assertEquals(isDynamicClusterInitdb(await Deno.readTextFile(new URL("../../libraries/mecha/services/database/migrations/001_roles.sql", import.meta.url))), false);
  const rlsSql = await Deno.readTextFile(new URL("../../libraries/mecha/services/database/rls/rls.sql", import.meta.url));
  assertEquals(initdbTouchesShared("003_rls.sql", rlsSql), false);
  assertEquals(sqlHasClusterDdl(rlsSql), true);
  assertEquals(initdbTouchesShared("800_schedule.sql", await Deno.readTextFile(new URL("../../libraries/mecha/services/ticker/schedule.sql", import.meta.url))), false);
  assertEquals(initdbTouchesShared("802_signals.sql", await Deno.readTextFile(new URL("../../libraries/mecha/services/airlock/airlock.sql", import.meta.url))), false);
  assertEquals(initdbTouchesShared("800_schedule.sql", "SELECT * FROM pg_roles;"), true);
  assertEquals(isDynamicClusterInitdb("DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN ALTER ROLE anon SET lock_timeout = '1s'; END IF; END $$;"), true);
  assertEquals(isDynamicClusterInitdb("DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'reader' OR current_catalog <> 'pronto_replay_1') THEN CREATE ROLE reader; END IF; END $$;"), true);
  assertEquals(isDynamicClusterInitdb("DO $$ BEGIN IF current_database() = 'pronto_replay_0' THEN ALTER ROLE anon SET lock_timeout = '1s'; END IF; END $$;"), true);
  assertEquals(isDynamicClusterInitdb("ALTER ROLE postgres SET application_name TO :'DBNAME';"), true);
  assertEquals(isDynamicClusterInitdb("ALTER ROLE postgres SET application_name TO current_catalog;"), true);
  assertEquals(isDynamicClusterInitdb("DO $$ BEGIN IF to_regclass('public.items') IS NOT NULL THEN ALTER ROLE anon SET lock_timeout = '1s'; END IF; END $$;"), true);
  assertEquals(isDynamicClusterInitdb("DO $$ BEGIN CREATE ROLE reader; EXCEPTION WHEN duplicate_object THEN ALTER ROLE reader LOGIN; END $$;"), true);
  assertEquals(isDynamicClusterInitdb("DO 'BEGIN CREATE ROLE reader; EXCEPTION WHEN duplicate_object THEN ALTER ROLE reader LOGIN; END';"), true);
  assertEquals(isDynamicClusterInitdb("CREATE VIEW dbs AS TABLE pg_database;"), true);
});

Deno.test("isMechaMigrator verifies real mecha scripts and rejects spoofed or custom paths", async () => {
  const realNu = new URL("../../libraries/mecha/services/migrate/migrate.nu", import.meta.url).pathname;
  const realSh = new URL("../../libraries/mecha/services/migrate/migrate.sh", import.meta.url).pathname;
  assertEquals(isMechaMigrator(undefined, undefined), true);
  assertEquals(isMechaMigrator(undefined, realNu), true);
  assertEquals(isMechaMigrator(undefined, realSh), true);
  assertEquals(isMechaMigrator(undefined, "/repo/libraries/mecha/services/migrate/migrate.nu"), false);
  assertEquals(isMechaMigrator(undefined, "/Users/x/.local/share/mise/installs/github-bonisoft3-mecha/0.74.0/services/migrate/migrate.nu"), false);
  assertEquals(isMechaMigrator(undefined, "services/migrate/migrate.nu"), false);
  assertEquals(isMechaMigrator({ entrypoint: ["/custom/migrate.sh"] }, undefined), false);
  assertEquals(isMechaMigrator({ command: ["/pgroll", "00_initdb"] }, undefined, "/pgroll"), true);
  assertEquals(isMechaMigrator({ command: ["/other-dir", "00_initdb"] }, undefined, "/pgroll"), false);
  const tmp = await Deno.makeTempDir({ prefix: "pronto-migrator-test-" });
  try {
    const spoofDir = `${tmp}/mecha/services/migrate`;
    await Deno.mkdir(spoofDir, { recursive: true });
    await Deno.writeTextFile(`${spoofDir}/migrate.sh`, await Deno.readTextFile(realSh));
    await Deno.symlink(realNu, `${spoofDir}/migrate.nu`);
    assertEquals(isMechaMigrator(undefined, `${spoofDir}/migrate.sh`), false);
    assertEquals(isMechaMigrator(undefined, `${spoofDir}/migrate.nu`), false);
    assertEquals(isMechaMigrator(undefined, `${spoofDir}/migrate.sh`, undefined, [`${spoofDir}/migrate.sh`]), true);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
});

Deno.test("replay fuel selects a repeatable nested set in declaration order", () => {
  const rows = ["a", "b", "c", "d", "e"].map(name => ({ name }));
  const pick = (fuel: string | undefined, seed = "a") => retainedUpgrades(rows, fuel, seed);
  assertEquals(pick(undefined), rows);
  assertEquals(pick("max"), rows);
  assertEquals(pick("0"), []);
  for (let n = 1; n <= rows.length; n++) {
    const selected = pick(String(n));
    assertEquals(selected.length, n);
    assertEquals(rows.filter(row => selected.includes(row)), selected);
    assertEquals(selected.filter(row => pick(String(n - 1)).includes(row)), pick(String(n - 1)));
  }
  assertEquals(pick("2").some(row => !pick("2", "b").includes(row)), true);
  assertThrows(() => pick("-1"), Error, "REPLAY_FUEL");
});
