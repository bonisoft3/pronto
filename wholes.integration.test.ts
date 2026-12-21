import assert from "node:assert/strict";
import { emitFiles } from "./effects-fixtures.ts";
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
const COMPANY = "00000000-0000-0000-0000-000000000001";
const OTHER = "00000000-0000-0000-0000-000000000002";

// Regression: onfly's company administrator read 68k expenses through the
// reach, whose ~68k ids each query gathered before its LIMIT (home p95 4 s).
// A key the administrator is admitted to reads first, so the reach is never
// gathered for them, and a collaborator still reads by their reach alone.
Deno.test("an admitted key reads a company whole without gathering the reach", async () => {
  const files = await emitFiles(driveProgram(wholeEntities));
  const sql = (name: string) => files[`.pronto/database/migrations/${name}.sql`].text;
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
    await must(sql("001_roles") + sql("002_grants") + floor + generateTypeSQL(files[".pronto/database/migrations/004_types.sql"].data) +
      sql("005_create_tables") + sql("006_policies"));
    await must(`
      INSERT INTO company (id, owner_id, name) VALUES ('${COMPANY}', '${OWNER}', 'onfly'), ('${OTHER}', '${OWNER}', 'other');
      INSERT INTO company_admin (id, company_id, user_id) VALUES (gen_random_uuid(), '${COMPANY}', '${ADMIN}');
      INSERT INTO advance (id, owner_id, company_id, amount)
        SELECT gen_random_uuid(), '${OWNER}', '${COMPANY}', n FROM generate_series(1, 68000) n;
      INSERT INTO advance (id, owner_id, company_id, amount)
        SELECT gen_random_uuid(), '${COLLABORATOR}', '${COMPANY}', n FROM generate_series(1, 1800) n;
      INSERT INTO advance (id, owner_id, company_id, amount)
        SELECT ('ffffffff-ffff-4fff-bfff-' || lpad(n::text, 12, '0'))::uuid, '${OWNER}', '${OTHER}', n FROM generate_series(1, 500) n;
      ANALYZE;`);

    assert.equal(await as(ADMIN, "SELECT count(*) FROM advance;"), "69800");
    assert.equal(await as(ADMIN, `SELECT count(*) FROM advance WHERE company_id = '${OTHER}';`), "0");
    assert.equal(await as(COLLABORATOR, "SELECT count(*) FROM advance;"), "1800");
    assert.equal(await as(OWNER, "SELECT count(*) FROM advance;"), "68500");

    // A page of the company: the reach's subplan is never run for its
    // administrator. The other company's ids sort last, so no row of the page
    // falls through to the reach (random ids put one there in ~13% of runs).
    const page = `EXPLAIN (ANALYZE, COSTS OFF, TIMING OFF, SUMMARY OFF) SELECT id FROM advance ORDER BY id LIMIT 20;`;
    const plan = await as(ADMIN, page);
    assert.match(plan, /advance_reach[\s\S]*never executed|never executed[\s\S]*advance_reach/, plan);
  } finally {
    const removed = await docker(["rm", "-f", name]);
    assert(removed.ok, removed.err);
  }
});
