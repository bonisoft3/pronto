import assert from "node:assert/strict";
import { cue, emitFiles } from "./effects-fixtures.ts";
import { generateTypeSQL } from "./type-sql.ts";
import { driveProgram, wholeEntities } from "./drive-access-fixture.ts";

const POSTGRES = "postgres:18-trixie@sha256:073e7c8b84e2197f94c8083634640ab37105effe1bc853ca4d5fbece3219b0e8";
const text = new TextDecoder();

async function docker(args: string[], sql?: string) {
  const child = new Deno.Command("docker", {
    args, stdin: sql === undefined ? "null" : "piped", stdout: "piped", stderr: "piped",
  }).spawn();
  if (sql !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(sql));
    await writer.close();
  }
  const result = await child.output();
  return { ok: result.success, out: text.decode(result.stdout).trim(), err: text.decode(result.stderr) };
}

const ADMIN = "00000000-0000-0000-0000-00000000000a";
const COLLABORATOR = "00000000-0000-0000-0000-00000000000b";
const OWNER = "00000000-0000-0000-0000-00000000000c";
const FINANCE = "00000000-0000-0000-0000-00000000000d";
const MULTI_GROUP = "00000000-0000-0000-0000-00000000000e";
const OUTSIDER = "00000000-0000-0000-0000-00000000000f";
const COMPANY = "00000000-0000-0000-0000-000000000001";
const OTHER = "00000000-0000-0000-0000-000000000002";

// Regression: onfly's company administrator read 68k expenses through the
// reach, whose ~68k ids each query gathered before its LIMIT (home p95 4 s);
// under 799_read_reach.sql (correlated EXISTS + child parent-key index), whole-key
// admission still short-circuits before the reach, every subject sees identical
// rows across IN and EXISTS, child reads by parent probe the index without a
// hashed subplan, and large top-level pages keep the hashed subplan.
Deno.test("correlated EXISTS preserves whole-key bypass, row equivalence, child index probes, and large top-level plans", async () => {
  const program = driveProgram(wholeEntities);
  const files = await emitFiles(program);
  const sql = (name: string) => files[`.pronto/database/migrations/${name}.sql`].text;
  const reconciled = await cue(["export", "-", "-e", "_cluster.state.reconcile.read_reach", "--out", "text"], program);
  assert(reconciled.success, reconciled.stderr);
  assert.equal(reconciled.stdout.trimEnd(), sql("799_read_reach").trimEnd());

  const floor = await Deno.readTextFile(new URL("../../libraries/mecha/services/database/rls/rls.sql", import.meta.url));
  const name = `wholes-${crypto.randomUUID().slice(0, 8)}`;
  const started = await docker(["run", "--rm", "-d", "--name", name, "-e", "POSTGRES_PASSWORD=test", POSTGRES]);
  assert(started.ok, started.err);
  const execute = (source: string) => docker(["exec", "-i", name, "psql", "-h", "127.0.0.1", "-U", "postgres", "-XqtA", "-v", "ON_ERROR_STOP=1"], source);
  const must = async (source: string) => {
    const result = await execute(source);
    assert(result.ok, result.err);
    return result.out;
  };
  const as = (sub: string, query: string) =>
    must(`BEGIN; SET LOCAL ROLE app_user; SELECT set_config('request.jwt.claims', '{"sub":"${sub}"}', true);\n${query}\nCOMMIT;`)
      .then((out) => out.split("\n").slice(1).join("\n"));
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      if ((await docker(["exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "postgres"])).ok) { ready = true; break; }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert(ready, "PostgreSQL did not become ready");
    // Install the database at 006_policies (IN predicate) first to mirror an installed volume.
    await must(sql("001_roles") + sql("002_grants") + floor + generateTypeSQL(files[".pronto/database/migrations/004_types.sql"].data) +
      sql("005_create_tables") + sql("006_policies"));
    await must(`
      INSERT INTO company (id, owner_id, name) VALUES ('${COMPANY}', '${OWNER}', 'onfly'), ('${OTHER}', '${OWNER}', 'other');
      INSERT INTO company_admin (id, company_id, user_id) VALUES (gen_random_uuid(), '${COMPANY}', '${ADMIN}');
      INSERT INTO group_member (id, group_id, user_id) VALUES
        (gen_random_uuid(), '${COMPANY}:finance', '${FINANCE}'),
        (gen_random_uuid(), '${COMPANY}:everyone', '${FINANCE}'),
        (gen_random_uuid(), '${COMPANY}:finance', '${MULTI_GROUP}'),
        (gen_random_uuid(), '${OTHER}:finance', '${MULTI_GROUP}'),
        (gen_random_uuid(), '${OTHER}:admins', '${MULTI_GROUP}');
      INSERT INTO expense_type (id, company_id, label) VALUES
        ('10000000-0000-0000-0000-000000000001', '${COMPANY}', 'flight'),
        ('10000000-0000-0000-0000-000000000002', '${OTHER}', 'hotel');
      INSERT INTO advance (id, owner_id, company_id, amount)
        SELECT gen_random_uuid(), '${OWNER}', '${COMPANY}', n FROM generate_series(1, 68000) n;
      INSERT INTO advance (id, owner_id, company_id, amount)
        SELECT gen_random_uuid(), '${COLLABORATOR}', '${COMPANY}', n FROM generate_series(1, 1800) n;
      INSERT INTO advance (id, owner_id, company_id, amount)
        SELECT ('ffffffff-ffff-4fff-bfff-' || lpad(n::text, 12, '0'))::uuid, '${OWNER}', '${OTHER}', n FROM generate_series(1, 500) n;
      INSERT INTO advance_grant (id, advance_id, user_id, role)
        SELECT gen_random_uuid(), a.id, '${COLLABORATOR}', 'reader'
        FROM advance a WHERE a.owner_id = '${OWNER}' AND a.company_id = '${COMPANY}' ORDER BY a.id LIMIT 50;
      ANALYZE;`);

    const subjects = [OWNER, ADMIN, COLLABORATOR, FINANCE, MULTI_GROUP, OUTSIDER];
    const snapshot = async () => {
      const result: Record<string, string> = {};
      for (const sub of subjects) {
        result[sub] = await as(sub, `
          SELECT 'company=' || count(*) || ':' || coalesce(string_agg(id::text, ',' ORDER BY id), '') FROM company;
          SELECT 'expense_type=' || count(*) || ':' || coalesce(string_agg(id::text, ',' ORDER BY id), '') FROM expense_type;
          SELECT 'advance=' || count(*) || ':' || md5(coalesce(string_agg(id::text, ',' ORDER BY id), '')) FROM advance;
          SELECT 'advance_grant=' || count(*) || ':' || md5(coalesce(string_agg(id::text, ',' ORDER BY id), '')) FROM advance_grant;
        `);
      }
      return result;
    };

    const before = await snapshot();
    assert.match(before[OWNER], /advance=68500:/);
    assert.match(before[ADMIN], /advance=69800:/);
    assert.match(before[COLLABORATOR], /advance=1850:/);
    assert.match(before[FINANCE], /advance=69800:/);
    assert.match(before[MULTI_GROUP], /advance=70300:/);
    assert.match(before[OUTSIDER], /advance=0:/);
    assert.match(before[COLLABORATOR], /advance_grant=50:/);
    assert.match(before[FINANCE], /expense_type=1:10000000-0000-0000-0000-000000000001/);
    assert.match(before[MULTI_GROUP], /expense_type=1:10000000-0000-0000-0000-000000000002/);
    assert.match(before[OUTSIDER], /expense_type=0:/);

    // Apply 799_read_reach.sql and then native migrate's reconciled read_reach.sql in a bounded transaction.
    await must("BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '60s';\n" + sql("799_read_reach") + "\nCOMMIT;");
    await must("BEGIN; SET LOCAL lock_timeout = '5s'; SET LOCAL statement_timeout = '60s';\n" + reconciled.stdout + "\nCOMMIT;");
    await must("ANALYZE;");

    const policies = await must("SELECT tablename || ':' || qual FROM pg_policies WHERE schemaname = 'public' AND cmd = 'SELECT' AND policyname LIKE '%_app_user_select' ORDER BY tablename;");
    for (const table of ["advance", "advance_grant", "company", "company_grant", "expense_type"]) {
      const line = policies.split("\n").find((l) => l.startsWith(`${table}:`)) ?? "";
      assert(line.includes("EXISTS"), `${table}: expected EXISTS policy, got ${line}`);
      assert(!line.includes("ANY ("), `${table}: unexpected IN/ANY sublink in ${line}`);
    }
    assert.equal(await must("SELECT to_regclass('public.advance_grant_advance_id') IS NOT NULL;"), "t");

    // Exact row equivalence across all tables and subjects.
    const after = await snapshot();
    assert.deepEqual(after, before);
    assert.equal(await as(ADMIN, `SELECT count(*) FROM advance WHERE company_id = '${OTHER}';`), "0");

    // A page of the company: the reach's subplan is never run for its
    // administrator. The other company's ids sort last, so no row of the page
    // falls through to the reach (random ids put one there in ~13% of runs).
    const page = `SET LOCAL jit = off;\nEXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) SELECT id FROM advance ORDER BY id LIMIT 20;`;
    const plan = await as(ADMIN, page);
    assert.match(plan, /advance_reach[\s\S]*never executed|never executed[\s\S]*advance_reach/, plan);

    // Child read by parent: probes advance_grant_advance_id and advance_reach_pkey
    // without gathering the subject's reach into a hashed SubPlan.
    const parent = await must(`SELECT advance_id FROM advance_grant ORDER BY advance_id LIMIT 1;`);
    for (const sub of [OWNER, COLLABORATOR, FINANCE, MULTI_GROUP]) {
      const childPlan = await as(sub, `SET LOCAL jit = off;\nEXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) SELECT id FROM advance_grant WHERE advance_id = '${parent}';`);
      assert.match(childPlan, /advance_grant_advance_id/, childPlan);
      assert.match(childPlan, /advance_reach_pkey/, childPlan);
      assert.doesNotMatch(childPlan, /hashed SubPlan/, childPlan);
    }

    // Large top-level page and count for a group member still choose a hashed SubPlan over advance_reach itself
    // (not just the whole-key branch).
    const assertHashedSubplanOn = (explain: string, table: string) => {
      const hashed = [...explain.matchAll(/hashed SubPlan (\d+)/g)].map((m) => m[1]);
      assert(hashed.length > 0, `expected hashed SubPlan in:\n${explain}`);
      const lines = explain.split("\n");
      const matched = hashed.some((id) => {
        const start = lines.findIndex((line) => new RegExp(`^\\s*SubPlan ${id}\\s*$`).test(line));
        if (start < 0) return false;
        const indent = lines[start].search(/\S/);
        const body: string[] = [];
        for (let i = start + 1; i < lines.length; i++) {
          if (lines[i].trim() !== "" && lines[i].search(/\S/) <= indent) break;
          body.push(lines[i]);
        }
        return body.join("\n").includes(table);
      });
      assert(matched, `expected one of hashed SubPlan [${hashed.join(", ")}] to scan ${table}:\n${explain}`);
    };

    const topPagePlan = await as(FINANCE, `SET LOCAL jit = off;\nEXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) SELECT id FROM advance ORDER BY amount DESC LIMIT 20;`);
    assertHashedSubplanOn(topPagePlan, "advance_reach");

    const topCountPlan = await as(MULTI_GROUP, `SET LOCAL jit = off;\nEXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) SELECT count(*) FROM advance;`);
    assertHashedSubplanOn(topCountPlan, "advance_reach");
  } finally {
    const removed = await docker(["rm", "-f", name]);
    assert(removed.ok, removed.err);
  }
});
