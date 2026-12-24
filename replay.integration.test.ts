import { assertEquals, assertRejects } from "jsr:@std/assert@1.0.11";
import { replayDatabase, type UpgradeFixture } from "./check-replay.ts";

const DATABASE = "bonitao/mecha-database:0.78.0@sha256:1decf240bd1b85eedda05e075d4bb98a31f9d92aed5c771be92527eebcfc4108";

async function docker(args: string[]) {
  const result = await new Deno.Command("docker", { args, stdout: "piped", stderr: "piped" }).output();
  if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
}

Deno.test("replay follows the runtime ledger and protects retained data", async (t) => {
  const context = await Deno.realPath(await Deno.makeTempDir({ prefix: "pronto-replay-integration-" }));
  const container = `pronto-replay-test-${crypto.randomUUID().slice(0, 12)}`;
  const priorPath = Deno.env.get("PATH") ?? "";
  const priorHome = Deno.env.get("HOME");
  const realDocker = new TextDecoder().decode(new Deno.Command("sh", { args: ["-c", "command -v docker"], stdout: "piped" }).outputSync().stdout).trim() || "docker";
  const shQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
  const projection = `DO $$ BEGIN
    IF (SELECT relkind FROM pg_class WHERE oid='read_cache'::regclass) = 'r' THEN
      DROP TABLE read_cache CASCADE;
    END IF;
  END $$;
  CREATE OR REPLACE VIEW read_cache WITH (security_invoker=true) AS SELECT id, value FROM account;`;
  try {
    const initdb = `${context}/initdb`;
    const pgroll = `${context}/pgroll`;
    const bin = `${context}/bin`;
    const home = `${context}/home`;
    await Deno.mkdir(initdb);
    await Deno.mkdir(pgroll);
    await Deno.mkdir(bin);
    await Deno.mkdir(home);
    await Deno.writeTextFile(`${initdb}/010_account.sql`, `
      CREATE TABLE account (id integer PRIMARY KEY, value text NOT NULL);
      INSERT INTO account VALUES (1, 'bootstrap');
      CREATE TABLE read_cache (id integer PRIMARY KEY, value text NOT NULL);`);
    await Deno.writeTextFile(`${initdb}/020_projection.sql`, projection);
    for (const [name, sql] of Object.entries({
      "010_previous": "ALTER TABLE account ADD COLUMN IF NOT EXISTS visits integer NOT NULL DEFAULT 0",
      "020_projection": projection,
    })) {
      await Deno.writeTextFile(`${pgroll}/${name}.json`, JSON.stringify({ operations: [{ sql: { up: sql, onComplete: true } }] }));
    }
    await Deno.writeTextFile(
      `${bin}/docker`,
      `#!/bin/sh\nexec env ${priorHome !== undefined ? `HOME=${shQuote(priorHome)} ` : ""}PATH=${shQuote(priorPath)} ${shQuote(realDocker)} "$@"\n`,
      { mode: 0o755 },
    );
    for (const tool of ["pg_isready", "pg_dump", "pg_config"]) {
      await Deno.writeTextFile(`${bin}/${tool}`, `#!/bin/sh\nexec docker exec -i -e PGPASSWORD="\${PGPASSWORD:-}" ${container} ${tool} "$@"\n`, { mode: 0o755 });
    }
    await Deno.writeTextFile(`${bin}/psql`, `#!/bin/sh
set -eu
n=$#
i=0
file=""
while [ "$i" -lt "$n" ]; do
  a=$1
  shift
  case "$a" in
    --file=*) file=\${a#--file=} ;;
    *) set -- "$@" "$a" ;;
  esac
  i=$((i + 1))
done
if [ -n "$file" ]; then
  exec docker exec -i -e PGPASSWORD="\${PGPASSWORD:-}" ${container} sh -ec '
    f=$(mktemp)
    trap "rm -f \\"$f\\"" EXIT
    cat > "$f"
    psql "$@" "--file=$f"
  ' sh "$@" < "$file"
fi
exec docker exec -i -e PGPASSWORD="\${PGPASSWORD:-}" ${container} psql "$@"
`, { mode: 0o755 });
    await Deno.writeTextFile(`${bin}/pgroll`, `#!/bin/sh
set -eu
case "\${1:-}" in
  status|init)
    exec docker exec -i -e PGROLL_PG_URL="$PGROLL_PG_URL" ${container} pgroll "$@"
    ;;
  baseline)
    baseline=$2
    exec docker exec -i -e PGROLL_PG_URL="$PGROLL_PG_URL" ${container} sh -ec '
      d=$(mktemp -d)
      trap "rm -rf \\"$d\\"" EXIT
      pgroll baseline "$1" "$d" --yes
    ' sh "$baseline"
    ;;
  start)
    if [ -n "\${PRONTO_TEST_TRACE_DIR:-}" ]; then
      mkdir -p "$PRONTO_TEST_TRACE_DIR/active"
      token="$PRONTO_TEST_TRACE_DIR/active/$$"
      touch "$token"
      trap 'rm -f "$token"' EXIT
      count=$(ls -1 "$PRONTO_TEST_TRACE_DIR/active" | wc -l | tr -d ' ')
      echo "$count" >> "$PRONTO_TEST_TRACE_DIR/concurrency.log"
      sleep 0.4
    fi
    file=$2
    base=$(basename "$file")
    shift 2
    docker exec -i -e PGROLL_PG_URL="$PGROLL_PG_URL" ${container} sh -ec '
      base=$1
      shift
      d=$(mktemp -d)
      trap "rm -rf \\"$d\\"" EXIT
      cat > "$d/$base"
      pgroll start "$d/$base" "$@"
    ' sh "$base" "$@" < "$file"
    ;;
  *)
    exec docker exec -i -e PGROLL_PG_URL="$PGROLL_PG_URL" ${container} pgroll "$@"
    ;;
esac
`, { mode: 0o755 });
    await Deno.writeTextFile(`${bin}/migrate.sh`, `#!/bin/sh
set -eu
dir=$1
shift
tar -C "$dir" -cf - . | docker exec -i -e DATABASE_URL="$DATABASE_URL" ${container} sh -ec '
  d=$(mktemp -d)
  trap "rm -rf \\"$d\\"" EXIT
  tar -C "$d" -xf -
  /migrate.sh "$d" "$@"
' sh "$@"
`, { mode: 0o755 });
    // The broken runner changes data without changing the catalog or ledger.
    await Deno.writeTextFile(`${bin}/broken.sh`, `#!/bin/sh
set -eu
"${bin}/migrate.sh" "$@"
"${bin}/psql" "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -c 'UPDATE account SET visits=visits+1'
`, { mode: 0o755 });
    await docker([
      "run", "-d", "--name", container,
      "-e", "POSTGRES_USER=postgres",
      "-e", "POSTGRES_PASSWORD=replay",
      "-e", "POSTGRES_DB=fixture",
      "-e", "POSTGRES_INITDB_ARGS=--encoding=UTF8",
      DATABASE,
      "postgres",
      "-c",
      "wal_level=logical",
    ]);
    await docker(["exec", container, "mkdir", "-p", initdb]);
    await docker(["cp", `${initdb}/.`, `${container}:${initdb}`]);
    Deno.env.set("PATH", `${bin}:${priorPath}`);
    const options = {
      appDir: Deno.cwd(),
      published: { target: "database", initdb, pgroll: { target: "migrate", dir: pgroll, baseline: "00_initdb" } },
      env: {
        POSTGRES_USER: "postgres", POSTGRES_PASSWORD: "replay", POSTGRES_DB: "fixture", POSTGRES_INITDB_ARGS: "--encoding=UTF8",
        HOME: home, PSQLRC: `${home}/.psqlrc`, APPDATA: home,
      },
      migrator: { entrypoint: [`${bin}/migrate.sh`], command: [pgroll, "00_initdb"] },
    };
    const fixture: UpgradeFixture = {
      name: "read-cache", omitInitdb: ["020_projection.sql"], through: "010_previous",
      seed: "INSERT INTO account VALUES (2, 'retained', 0); INSERT INTO read_cache SELECT id, value FROM account;",
      verify: "SELECT array_agg(value ORDER BY id) = ARRAY['bootstrap','retained'] FROM read_cache;",
      replacements: { read_cache: { kind: "view", note: "Computed from retained account rows." } },
    };
    if (!await t.step("non-repeatable initdb and a declared table-to-view upgrade pass", async () => {
      assertEquals(await replayDatabase({ ...options, fixtures: [fixture] }), []);
    })) return;
    await t.step("a projection declaration cannot hide failed data verification", async () => {
      const findings = await replayDatabase({ ...options, fixtures: [{ ...fixture, verify: "SELECT false;" }] });
      assertEquals(findings.map(f => f.message), ["retained-data verification must return one true boolean"]);
    });
    await t.step("an undeclared retained table replacement fails", async () => {
      const findings = await replayDatabase({ ...options, fixtures: [{ ...fixture, replacements: {} }] });
      assertEquals(findings.length, 1);
      assertEquals(findings[0].message.includes("read_cache was dropped and recreated"), true);
    });
    await t.step("a runtime entrypoint that rewrites rows on restart fails", async () => {
      const findings = await replayDatabase({ ...options, migrator: { ...options.migrator, entrypoint: [`${bin}/broken.sh`] } });
      assertEquals(findings.filter(f => f.severity === "error").map(f => f.message), ["migration runner changed the schema, stored rows or ledger on restart"]);
    });
    await t.step("a machine's SQL reading the clock outside its clock() is a finding on its migration", async () => {
      const actors = "030_mecha_actors.sql";
      await Deno.mkdir(`${context}/.pronto/database/migrations`, { recursive: true });
      await Deno.writeTextFile(`${context}/.pronto/database/migrations/${actors}`, `CREATE SCHEMA hybrid_turn;
        CREATE FUNCTION hybrid_turn.clock() RETURNS bigint LANGUAGE sql AS $$ SELECT (extract(epoch FROM now()) * 1000)::bigint $$;
        CREATE FUNCTION hybrid_turn.step() RETURNS bigint LANGUAGE sql AS $$ SELECT (extract(epoch FROM now()) * 1000)::bigint $$;`);
      const findings = await replayDatabase({ ...options, appDir: context, actors });
      assertEquals(findings.filter(f => f.severity === "error").map(f => [f.severity, f.path, f.message]), [["error", `.pronto/database/migrations/${actors}`,
        "hybrid_turn.step: calls now(), the transaction's clock: a machine reads time and randomness only through its clock and draw"]]);
    });
    await t.step("a row machine's guard or expression reading the clock is a finding; machine_clock() and an id's draw are not", async () => {
      const rowMachines = { ApprovalMachine: { states: {
        pending: { on: { approve: { target: "approved", guard: "NEW.total > 0 AND now() > NEW.created_at",
          actions: { assign: { approved_at: { raw: "machine_clock()" }, ticket: { raw: "gen_random_uuid()" } } } } } },
        approved: { entry: { assign: { stamped: { raw: "CURRENT_TIMESTAMP" } } },
          after: { "60000": { target: "pending", guard: "NEW.created_at > machine_clock() - interval '2 hours'" } } },
        expired: { entry: { assign: { stamped: { raw: "'now'::timestamptz" } } } },
        lapsed: { on: { renew: { target: "pending", guard: "NEW.expires_at < 'now'" } } },
      } } };
      const findings = await replayDatabase({ ...options, appDir: context, rowMachines });
      assertEquals(findings.filter(f => f.severity === "error").map(f => [f.path, f.message]), [
        ["program.cue", "machine ApprovalMachine.states.pending.on.approve.guard calls now(), the transaction's clock: a row machine reads time only through machine_clock()"],
        ["program.cue", "machine ApprovalMachine.states.approved.entry.assign.stamped.raw reads CURRENT_TIMESTAMP, the transaction's clock: a row machine reads time only through machine_clock()"],
        ["program.cue", "machine ApprovalMachine.states.expired.entry.assign.stamped.raw casts to timestamptz, whose input reads the session: a row machine reads time only through machine_clock()"],
        ["program.cue", "machine ApprovalMachine.states.lapsed.on.renew.guard compares with 'now', which a date or time reads as the transaction's clock: a row machine reads time only through machine_clock()"],
      ]);
    });
    await t.step("batched bootstrap isolates session state between steps and names the exact failing step", async () => {
      const isolatedInitdb = `${context}/initdb-isolated`;
      await Deno.mkdir(isolatedInitdb);
      await Deno.writeTextFile(
        `${isolatedInitdb}/010_state.sql`,
        "CREATE SCHEMA alt; SET search_path TO alt; CREATE TEMP TABLE leaked (id int);\n\\echo -n progress\n",
      );
      await Deno.writeTextFile(`${isolatedInitdb}/020_check.sql`, "\\echo __PRONTO_REPLAY_STEP__0\nSELECT * FROM leaked;");
      await docker(["exec", container, "mkdir", "-p", isolatedInitdb]);
      await docker(["cp", `${isolatedInitdb}/.`, `${container}:${isolatedInitdb}`]);
      const findings = await replayDatabase({ ...options, published: { ...options.published, initdb: isolatedInitdb } });
      assertEquals(findings.length, 1);
      assertEquals(findings[0].severity, "error");
      assertEquals(findings[0].path, "the database image's 020_check.sql");
      assertEquals(findings[0].message.includes("leaked"), true);
    });
    await t.step("batched bootstrap preserves local psql variables while isolating them and result variables between steps, including \\gset", async () => {
      const varsInitdb = `${context}/initdb-vars`;
      await Deno.mkdir(varsInitdb);
      await Deno.writeTextFile(
        `${varsInitdb}/010_vars.sql`,
        "\\set ON_ERROR_STOP on\n\\set USER overridden_user\n\\set feature enabled\n\\getenv myuser POSTGRES_USER\n\\c postgres\nCREATE TABLE seed_tmp (id int);\nINSERT INTO seed_tmp VALUES (1);\n",
      );
      await Deno.writeTextFile(
        `${varsInitdb}/012_row_count.sql`,
        "\\set previous :ROW_COUNT\n\\if :{?ROW_COUNT}\nSELECT 1 / 0;\n\\endif\n\\if :{?SQLSTATE}\nSELECT 1 / 0;\n\\endif\nSELECT :'previous' = ':ROW_COUNT' AS unset_in_sql \\gset\n\\if :unset_in_sql\nCREATE TABLE row_count_ok (id integer PRIMARY KEY);\n\\else\nSELECT 1 / 0;\n\\endif\n",
      );
      await Deno.writeTextFile(
        `${varsInitdb}/015_gset.sql`,
        "SELECT true AS gset_enabled \\gset\n\\if :gset_enabled\nCREATE TABLE gset_ok (id integer PRIMARY KEY);\n\\endif\n",
      );
      await Deno.writeTextFile(
        `${varsInitdb}/017_set_rollback.sql`,
        "\\set ON_ERROR_ROLLBACK on\n",
      );
      await Deno.writeTextFile(
        `${varsInitdb}/018_check_rollback.sql`,
        "SELECT :{?ON_ERROR_ROLLBACK} AND :'ON_ERROR_ROLLBACK' = 'off' AS rb_ok \\gset\n\\if :rb_ok\n\\else\nSELECT 1 / 0;\n\\endif\n",
      );
      await Deno.writeTextFile(
        `${varsInitdb}/020_check.sql`,
        "\\if :{?feature}\nSELECT 1 / 0;\n\\endif\n\\if :{?myuser}\nSELECT 1 / 0;\n\\endif\n\\if :{?gset_enabled}\nSELECT 1 / 0;\n\\endif\nSELECT :'USER' = 'postgres' AS user_restored \\gset\n\\if :user_restored\nCREATE TABLE account (id integer PRIMARY KEY, value text NOT NULL);\nCREATE TABLE read_cache (id integer PRIMARY KEY, value text NOT NULL);\n\\else\nSELECT 1 / 0;\n\\endif\n",
      );
      await docker(["exec", container, "mkdir", "-p", varsInitdb]);
      await docker(["cp", `${varsInitdb}/.`, `${container}:${varsInitdb}`]);
      const findings = await replayDatabase({ ...options, published: { ...options.published, initdb: varsInitdb } });
      assertEquals(findings.filter((f) => f.severity === "error"), []);
    });
    await t.step("concurrent retained fixtures overlap independent migrations while serializing shared role setup", async () => {
      const roleInitdb = `${context}/initdb-roles`;
      const mechaMigDir = `${context}/mecha/services/migrate`;
      const traceDir = `${context}/trace`;
      const realMigrateSh = new URL("../../libraries/mecha/services/migrate/migrate.sh", import.meta.url).pathname;
      await Deno.mkdir(roleInitdb);
      await Deno.mkdir(mechaMigDir, { recursive: true });
      await Deno.mkdir(traceDir);
      await Deno.copyFile(new URL("../../libraries/mecha/services/database/migrations/001_roles.sql", import.meta.url), `${roleInitdb}/001_roles.sql`);
      await Deno.copyFile(new URL("../../libraries/mecha/services/database/rls/rls.sql", import.meta.url), `${roleInitdb}/003_rls.sql`);
      await Deno.copyFile(`${initdb}/010_account.sql`, `${roleInitdb}/010_account.sql`);
      await Deno.copyFile(`${initdb}/020_projection.sql`, `${roleInitdb}/020_projection.sql`);
      await Deno.writeTextFile(`${mechaMigDir}/migrate.sh`, `#!/bin/sh
set -eu
mkdir -p "${traceDir}/active"
token="${traceDir}/active/$$"
touch "$token"
trap 'rm -f "$token"' EXIT
count=$(ls -1 "${traceDir}/active" | wc -l | tr -d ' ')
echo "$count" >> "${traceDir}/concurrency.log"
sleep 0.4
"${bin}/migrate.sh" "$@"
`, { mode: 0o755 });
      const tracedEnv = { ...options.env, PRONTO_MIGRATE_SH: realMigrateSh, PRONTO_TEST_TRACE_DIR: traceDir };
      await docker(["exec", container, "mkdir", "-p", roleInitdb]);
      await docker(["cp", `${roleInitdb}/.`, `${container}:${roleInitdb}`]);
      const findings = await replayDatabase({
        ...options,
        published: { ...options.published, initdb: roleInitdb },
        env: tracedEnv,
        migrator: { command: [pgroll, "00_initdb"] },
        fixtures: [fixture, { ...fixture, name: "read-cache-two" }, { ...fixture, name: "read-cache-three" }],
      });
      assertEquals(findings, []);
      const maxConcurrent = Math.max(...(await Deno.readTextFile(`${traceDir}/concurrency.log`)).trim().split("\n").map(Number));
      assertEquals(maxConcurrent >= 2, true);
      await Deno.writeTextFile(`${traceDir}/concurrency.log`, "");
      const spoofedFindings = await replayDatabase({
        ...options,
        published: { ...options.published, initdb: roleInitdb },
        env: { ...options.env, PRONTO_MIGRATE_SH: `${mechaMigDir}/migrate.sh` },
        migrator: { command: [pgroll, "00_initdb"] },
        fixtures: [fixture, { ...fixture, name: "spoof-two" }],
      });
      assertEquals(spoofedFindings, []);
      assertEquals(Math.max(...(await Deno.readTextFile(`${traceDir}/concurrency.log`)).trim().split("\n").map(Number)), 1);
      await Deno.writeTextFile(`${traceDir}/concurrency.log`, "");
      const slotFixture: UpgradeFixture = {
        ...fixture,
        name: "slot-one",
        seed: `${fixture.seed} SELECT pg_create_logical_replication_slot('fixture_slot', 'pgoutput');`,
        verify: "SELECT pg_drop_replication_slot('fixture_slot') IS NOT NULL AND (SELECT array_agg(value ORDER BY id) = ARRAY['bootstrap','retained'] FROM read_cache);",
      };
      const slotFindings = await replayDatabase({
        ...options,
        published: { ...options.published, initdb: roleInitdb },
        env: tracedEnv,
        migrator: { command: [pgroll, "00_initdb"] },
        fixtures: [slotFixture, { ...slotFixture, name: "slot-two" }],
      });
      assertEquals(slotFindings, []);
      const maxSlotConcurrent = Math.max(...(await Deno.readTextFile(`${traceDir}/concurrency.log`)).trim().split("\n").map(Number));
      assertEquals(maxSlotConcurrent, 1);
      await Deno.writeTextFile(`${traceDir}/concurrency.log`, "");
      const backendFixture: UpgradeFixture = {
        ...fixture,
        name: "backend-one",
        seed: `${fixture.seed} SELECT coalesce(bool_and(pg_terminate_backend(pid)), true) FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND datname LIKE 'pronto_replay%';`,
      };
      const backendFindings = await replayDatabase({
        ...options,
        published: { ...options.published, initdb: roleInitdb },
        env: tracedEnv,
        migrator: { command: [pgroll, "00_initdb"] },
        fixtures: [backendFixture, { ...backendFixture, name: "backend-two" }],
      });
      assertEquals(backendFindings, []);
      assertEquals(Math.max(...(await Deno.readTextFile(`${traceDir}/concurrency.log`)).trim().split("\n").map(Number)), 1);
      await Deno.writeTextFile(`${traceDir}/concurrency.log`, "");
      const privFixture: UpgradeFixture = {
        ...fixture,
        name: "priv-one",
        verify: "SELECT has_database_privilege('pronto_replay', 'CONNECT') AND (SELECT array_agg(value ORDER BY id) = ARRAY['bootstrap','retained'] FROM read_cache);",
      };
      const privFindings = await replayDatabase({
        ...options,
        published: { ...options.published, initdb: roleInitdb },
        env: tracedEnv,
        migrator: { command: [pgroll, "00_initdb"] },
        fixtures: [privFixture, { ...privFixture, name: "priv-two" }],
      });
      assertEquals(privFindings, []);
      assertEquals(Math.max(...(await Deno.readTextFile(`${traceDir}/concurrency.log`)).trim().split("\n").map(Number)), 1);
      await Deno.writeTextFile(`${traceDir}/concurrency.log`, "");
      const sslFixture: UpgradeFixture = {
        ...fixture,
        name: "ssl-one",
        verify: "SELECT count(*) >= 1 FROM pg_stat_ssl WHERE pid = pg_backend_pid();",
      };
      const sslFindings = await replayDatabase({
        ...options,
        published: { ...options.published, initdb: roleInitdb },
        env: tracedEnv,
        migrator: { command: [pgroll, "00_initdb"] },
        fixtures: [sslFixture, { ...sslFixture, name: "ssl-two" }],
      });
      assertEquals(sslFindings, []);
      assertEquals(Math.max(...(await Deno.readTextFile(`${traceDir}/concurrency.log`)).trim().split("\n").map(Number)), 1);
      await Deno.writeTextFile(`${traceDir}/concurrency.log`, "");
      const walFixture: UpgradeFixture = {
        ...fixture,
        name: "wal-one",
        verify: "SELECT pg_current_wal_insert_lsn() IS NOT NULL AND (SELECT array_agg(value ORDER BY id) = ARRAY['bootstrap','retained'] FROM read_cache);",
      };
      const walFindings = await replayDatabase({
        ...options,
        published: { ...options.published, initdb: roleInitdb },
        env: tracedEnv,
        migrator: { command: [pgroll, "00_initdb"] },
        fixtures: [walFixture, { ...walFixture, name: "wal-two" }],
      });
      assertEquals(walFindings, []);
      assertEquals(Math.max(...(await Deno.readTextFile(`${traceDir}/concurrency.log`)).trim().split("\n").map(Number)), 1);
      await Deno.writeTextFile(`${traceDir}/concurrency.log`, "");
      const snapFixture: UpgradeFixture = {
        ...fixture,
        name: "snap-one",
        verify: "SELECT pg_current_snapshot() IS NOT NULL AND (SELECT array_agg(value ORDER BY id) = ARRAY['bootstrap','retained'] FROM read_cache);",
      };
      const snapFindings = await replayDatabase({
        ...options,
        published: { ...options.published, initdb: roleInitdb },
        env: tracedEnv,
        migrator: { command: [pgroll, "00_initdb"] },
        fixtures: [snapFixture, { ...snapFixture, name: "snap-two" }],
      });
      assertEquals(snapFindings, []);
      assertEquals(Math.max(...(await Deno.readTextFile(`${traceDir}/concurrency.log`)).trim().split("\n").map(Number)), 1);
      await Deno.writeTextFile(`${traceDir}/concurrency.log`, "");
      const xidFixture: UpgradeFixture = {
        ...fixture,
        name: "xid-one",
        verify: "SELECT pg_current_xact_id() IS NOT NULL AND (SELECT array_agg(value ORDER BY id) = ARRAY['bootstrap','retained'] FROM read_cache);",
      };
      const xidFindings = await replayDatabase({
        ...options,
        published: { ...options.published, initdb: roleInitdb },
        env: tracedEnv,
        migrator: { command: [pgroll, "00_initdb"] },
        fixtures: [xidFixture, { ...xidFixture, name: "xid-two" }],
      });
      assertEquals(xidFindings, []);
      assertEquals(Math.max(...(await Deno.readTextFile(`${traceDir}/concurrency.log`)).trim().split("\n").map(Number)), 1);
      await Deno.writeTextFile(`${traceDir}/concurrency.log`, "");
      const xmlFixture: UpgradeFixture = {
        ...fixture,
        name: "xml-one",
        verify: "SELECT query_to_xml('SELECT datname FROM pg_' || 'database', true, false, '') IS NOT NULL AND (SELECT array_agg(value ORDER BY id) = ARRAY['bootstrap','retained'] FROM read_cache);",
      };
      const xmlFindings = await replayDatabase({
        ...options,
        published: { ...options.published, initdb: roleInitdb },
        env: tracedEnv,
        migrator: { command: [pgroll, "00_initdb"] },
        fixtures: [xmlFixture, { ...xmlFixture, name: "xml-two" }],
      });
      assertEquals(xmlFindings, []);
      assertEquals(Math.max(...(await Deno.readTextFile(`${traceDir}/concurrency.log`)).trim().split("\n").map(Number)), 1);
      await Deno.writeTextFile(`${traceDir}/concurrency.log`, "");
      const symlinkPgroll = `${context}/pgroll-symlink`;
      const symlinkTarget = `${context}/shared-roles.sql`;
      await Deno.mkdir(symlinkPgroll);
      await Deno.copyFile(`${pgroll}/010_previous.json`, `${symlinkPgroll}/010_previous.json`);
      await Deno.copyFile(`${pgroll}/020_projection.json`, `${symlinkPgroll}/020_projection.json`);
      await Deno.writeTextFile(
        symlinkTarget,
        "DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'symlink_test_role') THEN CREATE ROLE symlink_test_role; END IF; END $$;",
      );
      await docker(["exec", container, "mkdir", "-p", context]);
      await docker(["cp", symlinkTarget, `${container}:${symlinkTarget}`]);
      await Deno.symlink(symlinkTarget, `${symlinkPgroll}/roles.sql`);
      const symlinkFixture: UpgradeFixture = {
        ...fixture,
        verify: "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'symlink_test_role') AND (SELECT array_agg(value ORDER BY id) = ARRAY['bootstrap','retained'] FROM read_cache);",
      };
      const symlinkFindings = await replayDatabase({
        ...options,
        published: { ...options.published, initdb: roleInitdb, pgroll: { target: "migrate", dir: symlinkPgroll, baseline: "00_initdb" } },
        env: tracedEnv,
        migrator: { command: [symlinkPgroll, "00_initdb"] },
        fixtures: [symlinkFixture, { ...symlinkFixture, name: "symlink-two" }],
      });
      assertEquals(symlinkFindings, []);
      assertEquals(Math.max(...(await Deno.readTextFile(`${traceDir}/concurrency.log`)).trim().split("\n").map(Number)), 1);
      await Deno.writeTextFile(`${traceDir}/concurrency.log`, "");
      const viewInitdb = `${context}/initdb-dbs-view`;
      await Deno.mkdir(viewInitdb);
      await Deno.writeTextFile(`${viewInitdb}/005_dbs_view.sql`, "CREATE VIEW dbs AS TABLE pg_database;");
      await Deno.writeTextFile(`${viewInitdb}/010_account.sql`, await Deno.readTextFile(`${initdb}/010_account.sql`));
      await Deno.writeTextFile(`${viewInitdb}/020_projection.sql`, projection);
      await docker(["exec", container, "mkdir", "-p", viewInitdb]);
      await docker(["cp", `${viewInitdb}/.`, `${container}:${viewInitdb}`]);
      const viewFindings = await replayDatabase({
        ...options,
        published: { ...options.published, initdb: viewInitdb },
        env: tracedEnv,
        migrator: { command: [pgroll, "00_initdb"] },
        fixtures: [
          {
            ...fixture,
            name: "view-one",
            verify: "SELECT NOT EXISTS (SELECT FROM dbs WHERE datname = 'pronto_replay_1') AND (SELECT array_agg(value ORDER BY id) = ARRAY['bootstrap','retained'] FROM read_cache);",
          },
          { ...fixture, name: "view-two" },
        ],
      });
      assertEquals(viewFindings, []);
      assertEquals(Math.max(...(await Deno.readTextFile(`${traceDir}/concurrency.log`)).trim().split("\n").map(Number)), 1);
      await Deno.writeTextFile(`${traceDir}/fail-fresh.sh`, `#!/bin/sh
echo "$DATABASE_URL" >> "${traceDir}/fail-calls.log"
exit 1
`, { mode: 0o755 });
      const failedFresh = await replayDatabase({
        ...options,
        migrator: { entrypoint: [`${traceDir}/fail-fresh.sh`], command: [pgroll, "00_initdb"] },
        fixtures: [fixture],
      });
      assertEquals(failedFresh.some((f) => f.path === "code.state.migrations"), true);
      assertEquals((await Deno.readTextFile(`${traceDir}/fail-calls.log`)).trim().split("\n").length, 1);
      await Deno.writeTextFile(`${bin}/pg_config`, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      await assertRejects(() => replayDatabase(options), Error, "pg_config --sysconfdir");
    });
  } finally {
    Deno.env.set("PATH", priorPath);
    await docker(["rm", "-f", "-v", container]);
    await Deno.remove(context, { recursive: true });
  }
});
