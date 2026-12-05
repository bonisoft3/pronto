// The k8s and gcp initdb Jobs, as each release renders them, run against a
// database built before the program's first signal. Regression rationale: the
// already-built branch re-ran neither the signals step nor the row machines,
// so signal_in never existed there (PGRST202 forever), and re-running the
// signals alone leaves a guard that refuses the anonymous move into a read's
// state. A step the program holds as applied bytes stays history: its forward
// migrations carry it on, and its old bytes must never run over them. It
// needs Docker.
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { cue, emitFiles, readProgram, signalledReadProgram } from "./effects-fixtures.ts";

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
  k8sschema "bonisoft.org/plugins/pronto/k8s/schema"
  "bonisoft.org/plugins/pronto/k8s/envs"
  gcpschema "bonisoft.org/plugins/pronto/gcp/schema"
)
out: k8s: [for o in (k8sschema.#BuildManifests & {release: {name: "rerun", database: applied: ${a}}, env: envs.Kind}).objects if o.kind == "Job" if o.metadata.name == "rerun-initdb" {o.spec.template.spec.containers[0].command}][0]
out: gcp: (gcpschema.#Build & {release: {name: "rerun", project: "rerun-test", database: {tokenRoles: ["anon", "app_user", "service"], applied: ${a}}}}).job.spec.template.spec.template.spec.containers[0].command
`);
  if (!res.success) throw new Error(res.stderr);
  return JSON.parse(res.stdout);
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
        ${before["services/database/migrations/010_machines.sql"].text}
        INSERT INTO payment (id, status, total, failure) VALUES ('${one}', 'pending', 1, 'USD');
        COMMENT ON DATABASE postgres IS 'pronto initdb';`);
      await must(run("docker", ["exec", db, "mkdir", "-p", "/docker-entrypoint-initdb.d"]));
      for (const name of ["010_machines.sql", "802_signals.sql"]) await copy(name, after[`services/database/migrations/${name}`].text);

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
  const helper = await cue(["export", "-", "-e", "out"], 'package probe\nimport "bonisoft.org/plugins/pronto/initdb"\nout: initdb.#Functions');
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
      await psql("CREATE ROLE anon; CREATE ROLE app_user; CREATE ROLE service; CREATE TABLE item(id int); CREATE TABLE executions(version int); CREATE TABLE policy_executions(version int); ALTER DEFAULT PRIVILEGES GRANT ALL ON TABLES TO app_user;");
      await must(run("docker", ["exec", db, "mkdir", "-p", "/docker-entrypoint-initdb.d"]));
      const floor = await Deno.readTextFile(new URL("../../libraries/mecha/services/database/rls/rls.sql", import.meta.url));
      await copy(floor, "003_rls.sql");
      await copy("BEGIN; INSERT INTO policy_executions VALUES (1); COMMIT;", "006_policies.sql");
      await copy(step(1));
      await must(job());
      assertEquals(await psql("SELECT count(*) FROM mecha.rls_unprotected WHERE table_name = '_pronto_initdb.bundle'"), "0", platform);
      await psql("CREATE TABLE _pronto_initdb.unreviewed (id int)");
      assertEquals(await psql("SELECT count(*) FROM mecha.rls_unprotected WHERE table_name = '_pronto_initdb.unreviewed'"), "1", platform);
      await psql("DROP TABLE _pronto_initdb.unreviewed");
      for (const role of ["anon", "app_user", "service"]) {
        for (const sql of ["SELECT * FROM _pronto_initdb.bundle", "UPDATE _pronto_initdb.bundle SET sha256='forged'", "DELETE FROM _pronto_initdb.bundle", "INSERT INTO _pronto_initdb.bundle VALUES (true, 'forged')"]) {
          const denied = await run("docker", ["exec", "-i", db, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], `SET ROLE ${role}; ${sql}`);
          assertEquals(denied.ok, false, `${platform}: ${role}: ${sql}`);
          assertStringIncludes(denied.err, "permission denied");
        }
        assertEquals(await psql(`SELECT has_table_privilege('${role}', '_pronto_initdb.bundle', 'SELECT,INSERT,UPDATE,DELETE')`), "f", platform);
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
