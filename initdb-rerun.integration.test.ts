// The k8s and gcp initdb Jobs, as each release renders them, run against a
// database built before the program's first signal. Regression rationale: the
// already-built branch re-ran neither the signals step nor the row machines,
// so signal_in never existed there (PGRST202 forever), and re-running the
// signals alone leaves a guard that refuses the anonymous move into a read's
// state. A step the program holds as applied bytes stays history: its forward
// migrations carry it on, and its old bytes must never run over them. It
// needs Docker.
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { compileFunction } from "./database-functions.ts";
import { cue, emitFiles, expandK8sCommand, paymentProgram, readProgram, signalledReadProgram } from "./effects-fixtures.ts";
import { DATABASE, terminal } from "./mecha-fixtures.ts";

const POSTGRES = "postgres:18-trixie@sha256:073e7c8b84e2197f94c8083634640ab37105effe1bc853ca4d5fbece3219b0e8";
const AIRLOCK = new URL("../../libraries/mecha/services/airlock/", import.meta.url);

async function run(cmd: string, args: string[], stdin?: string) {
  const child = new Deno.Command(cmd, { args, stdin: stdin === undefined ? "null" : "piped", stdout: "piped", stderr: "piped" }).spawn();
  if (stdin !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(stdin));
    await writer.close();
  }
  const res = await child.output();
  return { ok: res.success, out: new TextDecoder().decode(res.stdout).trim(), err: new TextDecoder().decode(res.stderr) };
}

async function must(r: Promise<{ ok: boolean; out: string; err: string }>) {
  const done = await r;
  if (!done.ok) throw new Error(done.err);
  return done.out;
}

async function initdbCommands(applied: string[]): Promise<Record<"k8s" | "gcp", string[]>> {
  const a = JSON.stringify(applied);
  const res = await cue(["export", "-", "-e", "out", "--out", "json"], `package probe
import (
  k8sschema "github.com/bonisoft3/pronto/k8s/schema"
  "github.com/bonisoft3/pronto/k8s/envs"
  gcpschema "github.com/bonisoft3/pronto/gcp/schema"
)
out: k8s: [for o in (k8sschema.#BuildManifests & {release: {name: "rerun", database: applied: ${a}}, env: envs.Kind}).objects if o.kind == "Job" if o.metadata.name == "rerun-initdb" {o.spec.template.spec.containers[0].command}][0]
out: gcp: (gcpschema.#Build & {release: {name: "rerun", project: "rerun-test", database: {tokenRoles: ["anon", "app_user", "service"], applied: ${a}}}}).job.spec.template.spec.template.spec.containers[0].command
`);
  if (!res.success) throw new Error(res.stderr);
  const commands = JSON.parse(res.stdout) as Record<"k8s" | "gcp", string[]>;
  return { k8s: expandK8sCommand(commands.k8s), gcp: commands.gcp };
}

const one = "00000000-0000-0000-0000-000000000001";

for (const platform of ["k8s", "gcp"] as const) {
  Deno.test({ name: `${platform}: a database built before its first signal takes it at the next release, unless the program holds the step as applied`, sanitizeOps: false, sanitizeResources: false, fn: async () => {
    const before = await emitFiles(readProgram({ count: `{name: "pricings", type: "int32"},\n          {name: "lineage", type: "uuid"},\n          {name: "nudges", type: "int32"},` }));
    const after = await emitFiles(signalledReadProgram());
    const db = `initdb-rerun-${platform}-${crypto.randomUUID().slice(0, 8)}`;
    const psql = (sql: string) => must(run("docker", ["exec", "-i", db, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], sql));
    const job = async (applied: string[]) => {
      const command = (await initdbCommands(applied))[platform];
      return run("docker", ["exec", "-e", "PGUSER=postgres", "-e", "POSTGRES_USER=postgres", "-e", "POSTGRES_DB=postgres", db, ...command]);
    };
    const initdb = (applied: string[]) => must(job(applied));
    const copy = async (name: string, text: string) => {
      await Deno.writeTextFile(`${dir}/${name}`, text);
      await must(run("docker", ["cp", `${dir}/${name}`, `${db}:/docker-entrypoint-initdb.d/${name}`]));
    };
    const signal = () => psql(`
      BEGIN;
      SET LOCAL ROLE anon;
      SELECT set_config('request.headers', '{"x-signal-path": "/signal/vendor/${one}"}', true);
      SELECT public.signal_in('{}');
      COMMIT;`);
    const dir = await Deno.makeTempDir();
    try {
      await must(run("docker", ["run", "-d", "--rm", "--name", db, "-e", "POSTGRES_PASSWORD=pw", POSTGRES]));
      for (let i = 0; !(await run("docker", ["exec", db, "pg_isready", "-qh", "127.0.0.1", "-U", "postgres"])).ok; i++) {
        if (i > 60) throw new Error("postgres did not start");
        await new Promise((r) => setTimeout(r, 500));
      }
      await psql(`
        CREATE ROLE anon NOLOGIN; CREATE ROLE app_user; CREATE ROLE service; CREATE ROLE electric;
        CREATE SCHEMA graphile_worker;
        CREATE TABLE graphile_worker.added (identifier text, payload json, job_key text, max_attempts int);
        CREATE FUNCTION graphile_worker.add_job(identifier text, payload json DEFAULT NULL, queue_name text DEFAULT NULL,
          run_at timestamptz DEFAULT NULL, max_attempts int DEFAULT NULL, job_key text DEFAULT NULL, priority int DEFAULT NULL,
          flags text[] DEFAULT NULL, job_key_mode text DEFAULT 'replace') RETURNS void LANGUAGE sql AS
          $$ INSERT INTO graphile_worker.added VALUES (identifier, payload, job_key, max_attempts) $$;
        CREATE TABLE payment (id uuid PRIMARY KEY, status text NOT NULL, total numeric(12,2) NOT NULL, failure text, pricings int, lineage uuid, nudges int NOT NULL DEFAULT 0);
        GRANT ALL ON payment TO anon, app_user;
        ${await Deno.readTextFile(new URL("../../libraries/mecha/services/ticker/schedule.sql", import.meta.url))}
        ${await Deno.readTextFile(new URL("airlock.sql", AIRLOCK))}
        ${await Deno.readTextFile(new URL("job_key.sql", AIRLOCK))}
        ${before[".pronto/database/migrations/010_machines.sql"].text}
        INSERT INTO payment (id, status, total, failure) VALUES ('${one}', 'pending', 1, 'USD');
        COMMENT ON DATABASE postgres IS 'pronto initdb';`);
      await must(run("docker", ["exec", db, "mkdir", "-p", "/docker-entrypoint-initdb.d"]));
      for (const name of ["010_machines.sql", "802_signals.sql"]) await copy(name, after[`.pronto/database/migrations/${name}`].text);

      // Pinning both keeps the old guard, so the next run must replace it.
      assertStringIncludes(await initdb(["010_machines.sql", "802_signals.sql"]), "initdb: already built");
      assertEquals(await psql("SELECT to_regprocedure('public.signal_in(json)') IS NULL"), "t");

      assertStringIncludes(await initdb([]), "initdb: already built");
      assertEquals((await signal()).split("\n").at(-1), `{"signal" : "moved"}`);
      assertEquals(await psql(`SELECT status || ' ' || nudges FROM payment WHERE id = '${one}'`), "pricing 1");
      assertEquals(await psql("SELECT string_agg(identifier, ',') FROM graphile_worker.added"), "external_read");

      // A new timer interpreter is refused before any step runs: restamping
      // it would pass the timer check over deadlines it misreads.
      await psql(`CREATE FUNCTION trg_payment_status_timer_arm() RETURNS void LANGUAGE sql AS ''; COMMENT ON FUNCTION trg_payment_status_timer_arm() IS 'old';`);
      await copy("011_machines.sql", `CREATE OR REPLACE FUNCTION "trg_payment_status_timer_arm"() RETURNS void LANGUAGE sql AS '';\nCOMMENT ON FUNCTION "trg_payment_status_timer_arm"() IS 'new';\n`);
      const refused = await job([]);
      assertEquals(refused.ok, false);
      assertStringIncludes(refused.err, "011_machines.sql changes trg_payment_status_timer_arm");
      assertStringIncludes(await initdb(["011_machines.sql"]), "initdb: already built");
      assertEquals(await psql("SELECT obj_description('trg_payment_status_timer_arm()'::regprocedure, 'pg_proc')"), "old");
    } finally {
      await run("docker", ["rm", "-f", db]);
      await Deno.remove(dir, { recursive: true });
    }
  } });
}

// A no-change release must avoid application-table locks without skipping dependent
// generated steps when any initialization input changes. The ledger is owner-only.
Deno.test({ name: "unchanged generated initdb steps do not lock a live table", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  const commands: Record<string, string[]> = await initdbCommands([]);
  const rendered = await cue(["export", "-", "-e", '_build.project.targets["release-docker"].dockerfile.epilogue', "--out", "json"], readProgram().replace("targets: []", 'targets: ["docker"]'));
  if (!rendered.success) throw new Error(rendered.stderr);
  const external = (JSON.parse(rendered.stdout) as string[]).find(s => s.startsWith("COPY <<'EXTERNAL_INITDB'"))!;
  commands.docker = ["sh", "-c", external.split("\n").slice(1, -1).join("\n")];
  const helper = await cue(["export", "-", "-e", "out"], 'package probe\nimport "github.com/bonisoft3/pronto/initdb"\nout: initdb.#Functions');
  if (!helper.success) throw new Error(helper.stderr);
  const concurrent = 'pronto_initdb_psql() { psql -U postgres "$@"; }\n' + JSON.parse(helper.stdout) + '\npronto_generated_set apply /docker-entrypoint-initdb.d/005_create_tables.sql /docker-entrypoint-initdb.d/006_policies.sql';
  for (const [platform, command] of Object.entries(commands)) {
    const db = `live-initdb-${platform}-${crypto.randomUUID().slice(0, 8)}`;
    const dir = await Deno.makeTempDir();
    const psql = (sql: string) => must(run("docker", ["exec", "-i", db, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], sql));
    const job = () => run("docker", ["exec", "-e", "PGHOST=127.0.0.1", "-e", "PGPORT=5432", "-e", "PGDATABASE=postgres", "-e", "PGUSER=postgres", "-e", "PGPASSWORD=pw", "-e", "POSTGRES_USER=postgres", "-e", "POSTGRES_DB=postgres", "-e", "PRONTO_ADMIN_DB_URL=postgres://postgres:pw@127.0.0.1/postgres", db, ...command]);
    const copy = async (sql: string, name = "005_create_tables.sql") => {
      await Deno.writeTextFile(`${dir}/${name}`, sql);
      await must(run("docker", ["cp", `${dir}/${name}`, `${db}:/docker-entrypoint-initdb.d/${name}`]));
    };
    const step = (version: number) => `BEGIN; SET LOCAL lock_timeout='250ms'; ALTER TABLE item ENABLE ROW LEVEL SECURITY; INSERT INTO executions VALUES (${version}); COMMIT;`;
    try {
      await must(run("docker", ["run", "-d", "--rm", "--name", db, "-e", "POSTGRES_PASSWORD=pw", POSTGRES]));
      for (let i = 0; !(await run("docker", ["exec", db, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "postgres"])).ok; i++) {
        if (i > 60) throw new Error("postgres did not start");
        await new Promise(r => setTimeout(r, 500));
      }
      await psql("CREATE ROLE anon; CREATE ROLE app_user; CREATE ROLE service; CREATE TABLE item(id int); CREATE TABLE executions(version int); CREATE TABLE policy_executions(version int); ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO app_user, PUBLIC;");
      await must(run("docker", ["exec", db, "mkdir", "-p", "/docker-entrypoint-initdb.d"]));
      const floor = await Deno.readTextFile(new URL("../../libraries/mecha/services/database/rls/rls.sql", import.meta.url));
      await copy(floor, "003_rls.sql");
      await copy("BEGIN; INSERT INTO policy_executions VALUES (1); COMMIT;", "006_policies.sql");
      await copy(step(1));
      await must(job());
      assertEquals(await psql("SELECT count(*) FROM mecha.rls_unprotected WHERE table_name LIKE '\\_pronto\\_initdb.%'"), "0", platform);
      await psql("CREATE TABLE _pronto_initdb.unreviewed (id int)");
      assertEquals(await psql("SELECT count(*) FROM mecha.rls_unprotected WHERE table_name = '_pronto_initdb.unreviewed'"), "1", platform);
      await psql("DROP TABLE _pronto_initdb.unreviewed");
      for (const role of ["anon", "app_user", "service"]) {
        for (const sql of ["SELECT * FROM _pronto_initdb.bundle", "UPDATE _pronto_initdb.bundle SET sha256='forged'", "DELETE FROM _pronto_initdb.bundle", "INSERT INTO _pronto_initdb.bundle VALUES (true, 'forged')",
          "SELECT * FROM _pronto_initdb.input", "UPDATE _pronto_initdb.input SET sha256='forged'", "DELETE FROM _pronto_initdb.input", "INSERT INTO _pronto_initdb.input VALUES ('forged', 'forged', 'forged')"]) {
          const denied = await run("docker", ["exec", "-i", db, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], `SET ROLE ${role}; ${sql}`);
          assertEquals(denied.ok, false, `${platform}: ${role}: ${sql}`);
          assertStringIncludes(denied.err, "permission denied");
        }
        for (const table of ["bundle", "input"]) assertEquals(await psql(`SELECT has_table_privilege('${role}', '_pronto_initdb.${table}', 'SELECT,INSERT,UPDATE,DELETE')`), "f", `${platform}: ${role}: ${table}`);
      }
      const blocker = run("docker", ["exec", db, "psql", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-c", "SET application_name='initdb-lock-test'; BEGIN; LOCK TABLE item IN ROW EXCLUSIVE MODE; SELECT pg_sleep(60); COMMIT;"]);
      try {
        for (let i = 0; ; i++) {
          if (await psql("SELECT count(*) FROM pg_stat_activity WHERE application_name='initdb-lock-test' AND wait_event='PgSleep'") === "1") break;
          if (i > 60) throw new Error("writer did not acquire the lock");
          await new Promise(r => setTimeout(r, 100));
        }
        await must(job());
        assertEquals(await psql("SELECT count(*) FROM executions"), "1", platform);
        await copy(step(2));
        const changed = await job();
        assertEquals(changed.ok, false, platform);
        assertStringIncludes(changed.err, "lock timeout");
      } finally {
        await psql("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='initdb-lock-test'");
        await blocker;
      }
      await must(job());
      await must(job());
      assertEquals(await psql("SELECT string_agg(version::text, ',' ORDER BY version) FROM executions"), "1,2", platform);
      const beforeFailure = await psql("SELECT sha256 FROM _pronto_initdb.bundle");
      await copy(step(3).replace("COMMIT;", "SELECT 1/0; COMMIT;"));
      assertEquals((await job()).ok, false, platform);
      assertEquals(await psql("SELECT sha256 FROM _pronto_initdb.bundle"), beforeFailure, platform);
      await copy(step(3));
      await must(job());
      assertEquals(await psql("SELECT string_agg(version::text, ',' ORDER BY version) FROM executions"), "1,2,3", platform);
      assertEquals(await psql("SELECT count(*) FROM policy_executions"), "3", platform);
      await copy(step(4).replace("INSERT INTO", "SELECT pg_sleep(6) WHERE NOT EXISTS (SELECT 1 FROM executions WHERE version=4); INSERT INTO"));
      for (const result of await Promise.all([run("docker", ["exec", db, "sh", "-c", concurrent]), run("docker", ["exec", db, "sh", "-c", concurrent])])) await must(Promise.resolve(result));
      assertEquals(await psql("SELECT count(*) FROM executions WHERE version=4"), "1", platform);
      await copy(floor + "\n-- updated initialization input\n", "003_rls.sql");
      await must(job());
      assertEquals(await psql("SELECT count(*) FROM executions WHERE version=4"), "2", platform);
      assertEquals(await psql("SELECT count(*) FROM policy_executions"), "5", platform);
      await psql("DROP SCHEMA _pronto_initdb CASCADE");
      await must(job());
      await must(job());
      assertEquals(await psql("SELECT count(*) FROM executions WHERE version=4"), "3", platform);
      // Raw replay steps previously had separate sessions; their role and search
      // path must not redirect the next step or prevent recording the bundle.
      await copy(step(5) + " SET statement_timeout='7s'; SET lock_timeout='3s'; SET search_path = pg_catalog; SET ROLE anon;");
      await copy("DO $$ BEGIN IF current_setting('statement_timeout') <> '0' OR current_setting('lock_timeout') <> '0' THEN RAISE EXCEPTION 'replay step inherited SQL timeouts'; END IF; END $$; BEGIN; INSERT INTO policy_executions VALUES (1); COMMIT;", "006_policies.sql");
      await must(job());
      assertEquals(await psql("SELECT count(*) FROM executions WHERE version=5"), "1", platform);
      assertEquals(await psql("SELECT count(*) FROM policy_executions"), "7", platform);
      // psql exits successfully at EOF even when it rolls back an open
      // transaction. A raw final step must not turn that into a successful job.
      const beforeUncommitted = await psql("SELECT sha256 FROM _pronto_initdb.bundle");
      await copy("BEGIN; INSERT INTO policy_executions VALUES (99);", "006_policies.sql");
      const uncommitted = await run("docker", ["exec", db, "sh", "-c", concurrent]);
      assertEquals(uncommitted.ok, false, platform);
      assertStringIncludes(uncommitted.err, "initdb: initialization digest was not committed");
      assertEquals(await psql("SELECT sha256 FROM _pronto_initdb.bundle"), beforeUncommitted, platform);
      assertEquals(await psql("SELECT count(*) FROM policy_executions WHERE version=99"), "0", platform);
      await copy("BEGIN; INSERT INTO policy_executions VALUES (99); COMMIT;", "006_policies.sql");
      await must(job());
      assertEquals(await psql("SELECT count(*) FROM policy_executions WHERE version=99"), "1", platform);
      if (platform === "k8s") {
        const owner = run("docker", ["exec", db, "psql", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-c", "SET application_name='initdb-owner-test'; SELECT pg_advisory_lock(hashtextextended('pronto:initdb:generated', 0)); SELECT pg_sleep(90);"]);
        try {
          for (let i = 0; ; i++) {
            if (await psql("SELECT count(*) FROM pg_stat_activity WHERE application_name='initdb-owner-test' AND wait_event='PgSleep'") === "1") break;
            if (i > 60) throw new Error("initializer did not acquire the lock");
            await new Promise(r => setTimeout(r, 100));
          }
          const beforeWait = await psql("SELECT sha256 FROM _pronto_initdb.bundle");
          const waiting = await run("docker", ["exec", db, "sh", "-c", concurrent]);
          assertEquals(waiting.ok, false);
          assertStringIncludes(waiting.err, "initdb: another initializer is running (waited 60 seconds)");
          assertEquals(await psql("SELECT sha256 FROM _pronto_initdb.bundle"), beforeWait);
        } finally {
          await psql("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name='initdb-owner-test'");
          await owner;
        }
      }
    } finally {
      await run("docker", ["rm", "-f", db]);
      await Deno.remove(dir, { recursive: true });
    }
  }
} });

// One changed input used to replay every generated step, so almost every release
// took the policies' table locks. Skipping only the unchanged ones is not enough:
// 008 grants what a later step takes back, so the steps past a change run too.
Deno.test({ name: "a changed initdb input replays the generated steps from the first it reaches", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  const helper = await cue(["export", "-", "-e", "out"], 'package probe\nimport "github.com/bonisoft3/pronto/initdb"\nout: initdb.#Functions');
  if (!helper.success) throw new Error(helper.stderr);
  const db = `initdb-from-${crypto.randomUUID().slice(0, 8)}`;
  const psql = (sql: string) => must(run("docker", ["exec", "-i", db, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], sql));
  const dir = "/docker-entrypoint-initdb.d";
  const write = (name: string, sql: string) => must(run("docker", ["exec", "-i", db, "sh", "-c", `cat > ${dir}/${name}`], sql));
  const remove = (name: string) => must(run("docker", ["exec", db, "rm", `${dir}/${name}`]));
  const step = (name: string, bytes: string) => write(name, `INSERT INTO ran (step) VALUES ('${name.slice(0, 3)}${bytes}');\n`);
  const call = (mode: string, steps: string[]) => run("docker", ["exec", db, "sh", "-c",
    `pronto_initdb_psql() { psql -U postgres "$@"; }\n${JSON.parse(helper.stdout)}\npronto_generated_set ${mode} ${steps.map((s) => `${dir}/${s}`).join(" ")}`]);
  const ran = async () => (await psql("WITH gone AS (DELETE FROM ran RETURNING *) SELECT coalesce(string_agg(step, ' ' ORDER BY at), '') FROM gone"));
  const all = ["005_create_tables.sql", "006_policies.sql", "008_publication.sql", "016_mecha_actors.sql"];
  const release = async (steps = all) => (await must(call("apply", steps)), await ran());
  try {
    await must(run("docker", ["run", "-d", "--rm", "--name", db, "-e", "POSTGRES_PASSWORD=pw", POSTGRES]));
    for (let i = 0; !(await run("docker", ["exec", db, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "postgres"])).ok; i++) {
      if (i > 60) throw new Error("postgres did not start");
      await new Promise((r) => setTimeout(r, 500));
    }
    await psql("CREATE TABLE ran (at int GENERATED ALWAYS AS IDENTITY, step text)");
    for (const name of all) await step(name, "a");
    for (const name of ["003_rls.sql", "007_app.sql", "717_app.sql"]) await step(name, "a");
    assertEquals(await release(), "005a 006a 008a 016a", "a database with no record");
    assertEquals(await release(), "", "the same set");

    await step("008_publication.sql", "b");
    assertEquals(await release(), "008b 016a", "a changed step, and those past it");
    await step("007_app.sql", "b");
    assertEquals(await release(), "008b 016a", "a changed input outside the list: the steps sorting past it");
    await step("717_app.sql", "b");
    assertEquals(await release(), "", "a changed input past every step");
    await step("003_rls.sql", "b");
    assertEquals(await release(), "005a 006a 008b 016a", "a changed input before every step");
    await remove("007_app.sql");
    assertEquals(await release(), "008b 016a", "a removed input");
    assertEquals(await release([all[1], all[0], all[2], all[3]]), "006a 005a 008b 016a", "the same inputs in another order");
    assertEquals(await release(), "005a 006a 008b 016a");

    // the list reordered and a file changed in one release: 006 now runs past 008, whose bytes did not change
    await step("016_mecha_actors.sql", "x");
    const reordered = [all[0], all[2], all[1], all[3]];
    assertEquals(await release(reordered), "008b 006a 016x", "from the first step that moved, not the one that changed");
    // a step held as applied moves those after it
    assertEquals(await release([all[0], all[1], all[3]]), "006a 016x", "008 held, 006 back before it");
    assertEquals(await release(reordered), "008b 006a 016x", "008 no longer held");
    await step("016_mecha_actors.sql", "a");
    assertEquals(await release(), "006a 008b 016a");

    // held as applied, then not: its bytes never ran here
    await step("016_mecha_actors.sql", "b");
    assertEquals(await release(all.slice(0, 3)), "", "a held step's change");
    assertEquals(await release(), "016b", "the step no longer held, its bytes unchanged");

    // a release that stops halfway, then the one before it again
    await step("006_policies.sql", "c");
    await write("008_publication.sql", "INSERT INTO ran (step) VALUES ('008c');\nSELECT 1/0;\n");
    assertEquals((await call("apply", all)).ok, false);
    assertEquals(await ran(), "006c 008c");
    await step("006_policies.sql", "a");
    await step("008_publication.sql", "b");
    assertEquals(await release(), "006a 008b 016b", "every step the failed run may have reached, back to the earlier bytes");
    assertEquals(await release(), "");

    // The appliance replays the steps below a pending migration, then the rest, then records the whole set.
    await step("005_create_tables.sql", "d");
    await step("016_mecha_actors.sql", "d");
    assertEquals(await release(all.slice(0, 2)), "005d 006a", "the steps of the first call alone");
    assertEquals(await release(), "008b 016d", "stopped after the first call: the steps left to the second still run, 008 with its bytes unchanged");
    await step("005_create_tables.sql", "e");
    assertEquals(await release(all.slice(0, 2)), "005e 006a");
    assertEquals(await release(all.slice(2)), "008b 016d", "the second call, past what the first changed");
    await must(call("record", all));
    assertEquals(await release(), "", "the whole set recorded");

    // an earlier framework version records the set and not its inputs
    await step("016_mecha_actors.sql", "f");
    await psql("UPDATE _pronto_initdb.bundle SET sha256 = 'an earlier version ran another set'");
    assertEquals(await release(), "005e 006a 008b 016f", "digests kept beside another set do not count");
    await psql("DROP TABLE _pronto_initdb.input");
    assertEquals(await release(), "", "the set matches: its inputs are recorded and nothing runs");
    await step("016_mecha_actors.sql", "g");
    assertEquals(await release(), "016g");
  } finally {
    await run("docker", ["rm", "-f", db]);
  }
} });

// Regression: an already-built database without plv8 that gains database
// functions and validations must install plv8 during replay even when
// 000_extensions.sql is held as applied, replace the machine guard before
// dropping a legacy validation trigger, and run on k8s, gcp and docker.
Deno.test({ name: "retained-database replay upgrades a database without plv8 across k8s, gcp and docker", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  const validated = paymentProgram()
    .replace("targets: []", 'targets: ["docker"]')
    .replace("    effects: charge: {", `    functions: double: {rules: "rules/double.js", fuel: 1000, note: "double an integer"}\n    effects: charge: {`) + `
app: state: rawMigrations: [{name: "000_extensions.sql", src: "baseline/000_extensions.sql"}]
app: state: steps: {validations: "020", note: "no payment row is written below 020"}
app: state: mecha: rows: PaymentRules: {
  entity: "Payment"
  guards: positive: {
    src: "shell/validations/positive.js"
    note: "payments have positive totals"
    edges: []
    module: {statements: "", completion: "({ event }) => event.row.total > 0"}
  }
  on: {
    insert: guard: "positive"
    update: guard: ["positive"]
  }
}
`;
  const before = await emitFiles(paymentProgram());
  const after = await emitFiles(validated);
  const fnSql = compileFunction({ name: "double", fuel: 1000 }, "(n) => n * 2\n", terminal);
  const commands: Record<string, string[]> = await initdbCommands(["000_extensions.sql"]);
  const rendered = await cue(["export", "-", "-e", '_build.project.targets["release-docker"].dockerfile.epilogue', "--out", "json"], validated);
  if (!rendered.success) throw new Error(rendered.stderr);
  const external = (JSON.parse(rendered.stdout) as string[]).find((s) => s.startsWith("COPY <<'EXTERNAL_INITDB'"))!;
  commands.docker = ["sh", "-c", external.split("\n").slice(1, -1).join("\n")];

  const container = `initdb-plv8-${crypto.randomUUID().slice(0, 8)}`;
  const dir = await Deno.makeTempDir();
  const psql = (database: string, sql: string) => run("docker", ["exec", "-i", container, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", database], sql);
  try {
    await must(run("docker", ["run", "-d", "--rm", "--name", container, "-e", "POSTGRES_PASSWORD=pw", DATABASE]));
    for (let i = 0; !(await run("docker", ["exec", container, "pg_isready", "-q", "-h", "127.0.0.1", "-U", "postgres"])).ok; i++) {
      if (i > 60) throw new Error("mecha PostgreSQL did not start");
      await new Promise((r) => setTimeout(r, 250));
    }
    await must(psql("postgres", "CREATE ROLE anon NOLOGIN; CREATE ROLE app_user; CREATE ROLE service; CREATE ROLE authenticator LOGIN PASSWORD 'authpw'; CREATE ROLE electric LOGIN REPLICATION PASSWORD 'elecpw'; GRANT anon, app_user, service TO authenticator;"));
    const scheduleSql = await Deno.readTextFile(new URL("../../libraries/mecha/services/ticker/schedule.sql", import.meta.url));
    const airlockSql = await Deno.readTextFile(new URL("airlock.sql", AIRLOCK));
    const jobKeySql = await Deno.readTextFile(new URL("job_key.sql", AIRLOCK));
    for (const [platform, command] of Object.entries(commands)) {
      const database = `upgrade_${platform}`;
      await must(psql("postgres", `CREATE DATABASE ${database};`));
      await must(psql(database, `
        DROP EXTENSION IF EXISTS plv8 CASCADE;
        CREATE SCHEMA graphile_worker;
        CREATE FUNCTION graphile_worker.add_job(identifier text, payload json DEFAULT NULL, queue_name text DEFAULT NULL,
          run_at timestamptz DEFAULT NULL, max_attempts int DEFAULT NULL, job_key text DEFAULT NULL, priority int DEFAULT NULL,
          flags text[] DEFAULT NULL, job_key_mode text DEFAULT 'replace') RETURNS void LANGUAGE sql AS $$ SELECT; $$;
        CREATE TABLE payment (id uuid PRIMARY KEY, status text NOT NULL, total numeric(12,2) NOT NULL, failure text);
        GRANT ALL ON payment TO anon, app_user;
        CREATE FUNCTION payment_validate() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'legacy trigger survived'; END $$;
        CREATE TRIGGER payment_validate AFTER INSERT ON payment FOR EACH ROW EXECUTE FUNCTION payment_validate();
        ${scheduleSql}
        ${airlockSql}
        ${jobKeySql}
        ${before[".pronto/database/migrations/010_machines.sql"].text}
        COMMENT ON DATABASE ${database} IS 'pronto initdb';`));
      assertEquals(await must(psql(database, "SELECT count(*) FROM pg_extension WHERE extname = 'plv8'")), "0", platform);
      await must(run("docker", ["exec", container, "sh", "-c", "rm -rf /docker-entrypoint-initdb.d && mkdir -p /docker-entrypoint-initdb.d"]));
      for (const [name, text] of Object.entries({
        "000_extensions.sql": "SELECT 1/0;\n",
        "009_functions.sql": fnSql,
        "010_machines.sql": after[".pronto/database/migrations/010_machines.sql"].text,
        "020_validations.sql": after[".pronto/database/migrations/020_validations.sql"].text,
      })) {
        await Deno.writeTextFile(`${dir}/${name}`, text);
        await must(run("docker", ["cp", `${dir}/${name}`, `${container}:/docker-entrypoint-initdb.d/${name}`]));
      }
      await must(run("docker", [
        "exec",
        "-e", "PGHOST=127.0.0.1",
        "-e", "PGPORT=5432",
        "-e", `PGDATABASE=${database}`,
        "-e", "PGUSER=postgres",
        "-e", "PGPASSWORD=pw",
        "-e", "POSTGRES_USER=postgres",
        "-e", `POSTGRES_DB=${database}`,
        "-e", `PRONTO_ADMIN_DB_URL=postgres://postgres:pw@127.0.0.1/${database}`,
        container,
        ...command,
      ]));
      assertEquals(await must(psql(database, "SELECT count(*) FROM pg_extension WHERE extname = 'plv8'")), "1", platform);
      assertEquals(await must(psql(database, "SELECT public.fn_double('21'::jsonb)::text")), "42", platform);
      const negative = await psql(database, `INSERT INTO payment VALUES ('${one}', 'pending', -5.00, NULL);`);
      assertEquals(negative.ok, false, platform);
      assertStringIncludes(negative.err, "validation payment.positive", platform);
      await must(psql(database, `INSERT INTO payment VALUES ('${one}', 'pending', 12.50, NULL);`));
      assertEquals(await must(psql(database, "SELECT count(*) FROM payment")), "1", platform);
    }

    // Regression: on a retained external appliance database with _pronto_migrations,
    // pending migrations below placed triggers run before those triggers (matching
    // fresh initdb order), and after the replayed steps below them: a pending
    // backfill writing a column the program added since the database was built
    // failed, since every pending migration ran before the tables replayed,
    // and the replayed CREATE TABLE IF NOT EXISTS never added it.
    // Pending Airlock prerequisites apply before 802_signals.sql,
    // replayed steps enter _pronto_migrations so pinning one later does not
    // re-execute it, and timer signature checks run under the replay lock.
    const signalled = await emitFiles(signalledReadProgram());
    const placedAfterBackfill = validated.replace('validations: "020"', 'machines: "020", validations: "021"');
    const placedEmitted = await emitFiles(placedAfterBackfill);
    const placedDocker = await cue(["export", "-", "-e", '_build.project.targets["release-docker"].dockerfile.epilogue', "--out", "json"], placedAfterBackfill);
    if (!placedDocker.success) throw new Error(placedDocker.stderr);
    const placedExternal = (JSON.parse(placedDocker.stdout) as string[]).find((s) => s.startsWith("COPY <<'EXTERNAL_INITDB'"))!;
    const placedCommand = ["sh", "-c", placedExternal.split("\n").slice(1, -1).join("\n")];
    const pinnedDocker = await cue(
      ["export", "-", "-e", '_build.project.targets["release-docker"].dockerfile.epilogue', "--out", "json"],
      placedAfterBackfill.replace(
        'rawMigrations: [{name: "000_extensions.sql", src: "baseline/000_extensions.sql"}]',
        'rawMigrations: [{name: "000_extensions.sql", src: "baseline/000_extensions.sql"}, {name: "019_backfill.sql", src: "sql/019_backfill.sql"}, {name: "021_validations.sql", src: "baseline/021_validations.sql"}]',
      ),
    );
    if (!pinnedDocker.success) throw new Error(pinnedDocker.stderr);
    const pinnedExternal = (JSON.parse(pinnedDocker.stdout) as string[]).find((s) => s.startsWith("COPY <<'EXTERNAL_INITDB'"))!;
    const pinnedCommand = ["sh", "-c", pinnedExternal.split("\n").slice(1, -1).join("\n")];
    const ledgerDb = "upgrade_appliance_ledger";
    const runDocker = (cmd: string[]) => run("docker", [
      "exec",
      "-e", "PGHOST=127.0.0.1",
      "-e", "PGPORT=5432",
      "-e", `PGDATABASE=${ledgerDb}`,
      "-e", "PGUSER=postgres",
      "-e", "PGPASSWORD=pw",
      "-e", "POSTGRES_USER=postgres",
      "-e", `POSTGRES_DB=${ledgerDb}`,
      "-e", `PRONTO_ADMIN_DB_URL=postgres://postgres:pw@127.0.0.1/${ledgerDb}`,
      container,
      ...cmd,
    ]);
    await must(psql("postgres", `CREATE DATABASE ${ledgerDb};`));
    await must(psql(ledgerDb, `
      CREATE TABLE _pronto_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now());
      INSERT INTO _pronto_migrations (name) VALUES ('000_extensions.sql');
      CREATE TABLE payment (id uuid PRIMARY KEY, status text NOT NULL, total numeric(12,2) NOT NULL, pricings int, lineage uuid, nudges int NOT NULL DEFAULT 0);
      GRANT ALL ON payment TO anon, app_user;
      COMMENT ON DATABASE ${ledgerDb} IS 'pronto initdb';`));
    await must(run("docker", ["exec", container, "sh", "-c", "rm -rf /docker-entrypoint-initdb.d && mkdir -p /docker-entrypoint-initdb.d"]));
    for (const [name, text] of Object.entries({
      "000_extensions.sql": "SELECT 1/0;\n",
      "005_create_tables.sql": placedEmitted[".pronto/database/migrations/005_create_tables.sql"].text,
      "009_functions.sql": fnSql,
      "011_graphile_worker.sql": `CREATE SCHEMA graphile_worker;
        CREATE FUNCTION graphile_worker.add_job(identifier text, payload json DEFAULT NULL, queue_name text DEFAULT NULL,
          run_at timestamptz DEFAULT NULL, max_attempts int DEFAULT NULL, job_key text DEFAULT NULL, priority int DEFAULT NULL,
          flags text[] DEFAULT NULL, job_key_mode text DEFAULT 'replace') RETURNS void LANGUAGE sql AS $$ SELECT; $$;\n`,
      "012_airlock.sql": `${scheduleSql}\n${airlockSql}\n`,
      "013_airlock_job_key.sql": jobKeySql,
      "019_backfill.sql": `INSERT INTO payment (id, status, total, failure) VALUES ('${one}', 'pending', -99, 'none'); UPDATE payment SET total = 7 WHERE id = '${one}';\n`,
      "020_machines.sql": placedEmitted[".pronto/database/migrations/020_machines.sql"].text,
      "021_validations.sql": placedEmitted[".pronto/database/migrations/021_validations.sql"].text,
      "802_signals.sql": signalled[".pronto/database/migrations/802_signals.sql"].text,
    })) {
      await Deno.writeTextFile(`${dir}/${name}`, text);
      await must(run("docker", ["cp", `${dir}/${name}`, `${container}:/docker-entrypoint-initdb.d/${name}`]));
    }
    await must(runDocker(placedCommand));
    assertEquals(await must(psql(ledgerDb, `SELECT total::text || ' ' || failure FROM payment WHERE id = '${one}'`)), "7.00 none");
    const badAfterBackfill = await psql(ledgerDb, `UPDATE payment SET total = -1 WHERE id = '${one}';`);
    assertEquals(badAfterBackfill.ok, false);
    assertStringIncludes(badAfterBackfill.err, "validation payment.positive");
    assertEquals(
      await must(psql(ledgerDb, "SELECT string_agg(name, ',' ORDER BY name) FROM _pronto_migrations")),
      "000_extensions.sql,005_create_tables.sql,009_functions.sql,011_graphile_worker.sql,012_airlock.sql,013_airlock_job_key.sql,019_backfill.sql,020_machines.sql,021_validations.sql,802_signals.sql",
    );
    assertEquals(await must(psql(ledgerDb, "SELECT to_regprocedure('public.signal_in(json)') IS NOT NULL")), "t");
    // Regression: a replay split around pending migrations recorded only its
    // last part's digest, so the next, unchanged start replayed every step.
    const interleaved = await must(psql(ledgerDb, "SELECT sha256 FROM _pronto_initdb.bundle"));
    await must(runDocker(placedCommand));
    assertEquals(await must(psql(ledgerDb, "SELECT sha256 FROM _pronto_initdb.bundle")), interleaved);

    await Deno.writeTextFile(`${dir}/021_validations.sql`, "SELECT 1/0;\n");
    await must(run("docker", ["cp", `${dir}/021_validations.sql`, `${container}:/docker-entrypoint-initdb.d/021_validations.sql`]));
    await must(runDocker(pinnedCommand));

    await must(psql(ledgerDb, "CREATE FUNCTION trg_payment_status_timer_arm() RETURNS void LANGUAGE sql AS ''; COMMENT ON FUNCTION trg_payment_status_timer_arm() IS 'old';"));
    await Deno.writeTextFile(`${dir}/020_machines.sql`, `CREATE OR REPLACE FUNCTION "trg_payment_status_timer_arm"() RETURNS void LANGUAGE sql AS '';\nCOMMENT ON FUNCTION "trg_payment_status_timer_arm"() IS 'new';\n`);
    await must(run("docker", ["cp", `${dir}/020_machines.sql`, `${container}:/docker-entrypoint-initdb.d/020_machines.sql`]));
    const refusedTimer = await runDocker(pinnedCommand);
    assertEquals(refusedTimer.ok, false);
    assertStringIncludes(refusedTimer.err, "020_machines.sql changes trg_payment_status_timer_arm");
    assertEquals(await must(psql(ledgerDb, "SELECT obj_description('trg_payment_status_timer_arm()'::regprocedure, 'pg_proc')")), "old");
  } finally {
    await run("docker", ["rm", "-f", container]);
    await Deno.remove(dir, { recursive: true });
  }
} });
