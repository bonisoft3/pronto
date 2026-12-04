import { assert, assertEquals } from "jsr:@std/assert@1.0.11";
import { createCollection } from "npm:@tanstack/db@1.0.0-rc.1.4";
import { electricCollectionOptions } from "npm:@tanstack/electric-db-collection@1.0.0-rc.1.4";
import { emitFiles } from "./effects-fixtures.ts";
import { driveProgram } from "./drive-access-fixture.ts";

// What a subject's terminal holds of Drive's tables is what the policies show
// them, as grants, groups and owners change under shapes that stay open: one
// shape per table, its predicate mecha.reach_where's, synced by the Electric
// mecha pins through the collection its client ships.
const DATABASE = "bonitao/mecha-database:0.44.0@sha256:7c92f9ae1fbf77fd540c7dfe440e65f23e91df8be49db7fe8006f02dd765b9c6";
const ELECTRIC = "docker.io/electricsql/electric:1.8.1@sha256:efb6fa43859d67cb8c73439e0c8bc0f7a3daa467500fb06f2a924bcb2070c139";
const TABLES = ["company", "expense_type", "company_grant", "advance", "advance_grant"];

async function docker(args: string[], input?: string) {
  const child = new Deno.Command("docker", { args, stdin: input === undefined ? "null" : "piped", stdout: "piped", stderr: "piped" }).spawn();
  if (input !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(input));
    await writer.close();
  }
  const result = await child.output();
  return { ok: result.success, out: new TextDecoder().decode(result.stdout).trim(), err: new TextDecoder().decode(result.stderr) };
}

const uuid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
const [owner, requester, approver, finance, employee, admin, outsider] = [1, 2, 3, 4, 5, 6, 7].map(uuid);
const [acme, other] = [11, 12].map(uuid);
const [taxi, hotel] = [21, 22].map(uuid);
const [first, second] = [31, 32].map(uuid);
const SUBJECTS = { requester, approver, finance, employee, admin, outsider };

Deno.test({ name: "one shape per table holds what the policies show, as reach changes under it", sanitizeOps: false, sanitizeResources: false, fn: async () => {
  const files = await emitFiles(driveProgram());
  const migrations = Object.entries(files).filter(([name]) => name.startsWith("services/database/migrations/")).sort(([a], [b]) => a < b ? -1 : 1);
  const id = crypto.randomUUID().slice(0, 8);
  const [net, db, electric] = [`pronto-sync-${id}`, `pronto-sync-db-${id}`, `pronto-sync-electric-${id}`];
  const must = async (args: string[], input?: string) => {
    const result = await docker(args, input);
    if (!result.ok) throw new Error(result.err);
    return result.out;
  };
  const psql = (sql: string) => docker(["exec", "-i", db, "psql", "-h", "127.0.0.1", "-qtAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], sql);
  const service = async (sql: string) => {
    const result = await psql(sql);
    if (!result.ok) throw new Error(result.err);
    return result.out;
  };
  // What a subject reads through PostgREST: claims and role set, then the pre-request hook.
  const reads = async (uid: string, table: string) => {
    const result = await psql(`BEGIN;
      SELECT set_config('request.jwt.claims', '{"sub":"${uid}","role":"app_user"}', true) \\gset a_
      SELECT set_config('request.method', 'GET', true) \\gset b_
      SELECT set_config('request.headers', '{}', true) \\gset c_
      SET LOCAL ROLE app_user;
      SELECT app_pre_request() \\gset d_
      SELECT coalesce(string_agg(id::text, ',' ORDER BY id), '') FROM ${table};
      COMMIT;`);
    assert(result.ok, result.err);
    return result.out;
  };
  const stops: (() => Promise<unknown>)[] = [];
  let failure: unknown;
  try {
    await must(["network", "create", net]);
    await must(["run", "-d", "--rm", "--name", db, "--network", net, "-e", "POSTGRES_PASSWORD=pw", DATABASE, "-c", "wal_level=logical", "-c", "listen_addresses=*"]);
    for (let i = 0; !(await docker(["exec", db, "pg_isready", "-h", "127.0.0.1", "-qU", "postgres"])).ok; i++) {
      if (i > 120) throw new Error("postgres did not start");
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    for (const [, file] of migrations) await service(file.text);
    const member = (group: string, user: string) => `(gen_random_uuid(), '${group}', '${user}')`;
    await service(`
      INSERT INTO group_member (id, group_id, user_id) VALUES ${[
        ...[owner, requester, approver, finance, employee].map((u) => member(`${acme}:everyone`, u)),
        member(`${acme}:admins`, admin), member(`${acme}:finance`, finance), member(`${other}:everyone`, outsider), member(`${other}:finance`, outsider),
      ].join(", ")};
      INSERT INTO company (id, owner_id, name) VALUES ('${acme}', '${owner}', 'Acme'), ('${other}', '${outsider}', 'Other');
      INSERT INTO expense_type (id, company_id, label) VALUES ('${taxi}', '${acme}', 'Taxi'), ('${hotel}', '${other}', 'Hotel');
      INSERT INTO advance (id, owner_id, company_id, amount) VALUES ('${first}', '${requester}', '${acme}', 10), ('${second}', '${employee}', '${acme}', 20);`);

    const port = await must(["run", "-d", "--rm", "--name", electric, "--network", net, "-p", "127.0.0.1::3000",
      "-e", `DATABASE_URL=postgresql://postgres:pw@${db}:5432/postgres?sslmode=disable`, "-e", "ELECTRIC_INSECURE=true",
      "-e", "ELECTRIC_MANUAL_TABLE_PUBLISHING=true", ELECTRIC]).then(() => must(["port", electric, "3000/tcp"])).then((at) => at.split(":").pop()!);
    const url = `http://127.0.0.1:${port}/v1/shape`;
    for (let i = 0; ; i++) {
      const health = await fetch(`http://127.0.0.1:${port}/v1/health`).then((r) => r.json(), () => null);
      if (health?.status === "active") break;
      if (i > 120) throw new Error(`electric did not start: ${(await docker(["logs", "--tail", "20", electric])).err}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    // Each subject's terminal: one collection per table, open throughout.
    const held: Record<string, Record<string, { toArray: { id: string }[] }>> = {};
    for (const [name, uid] of Object.entries(SUBJECTS)) {
      held[name] = {};
      for (const table of TABLES) {
        const where = await service(`SELECT mecha.reach_where('public.${table}', '${uid}')`);
        // deno-lint-ignore no-explicit-any
        const c = createCollection(electricCollectionOptions({ id: `${name}-${table}`, getKey: (r: any) => r.id, shapeOptions: { url, params: { table, where } } }) as any) as any;
        const sub = c.subscribeChanges(() => {});
        stops.push(async () => { sub.unsubscribe(); await c.cleanup(); });
        await c.preload();
        held[name][table] = c;
      }
    }
    const agrees = async (when: string) => {
      for (const [name, uid] of Object.entries(SUBJECTS)) {
        for (const table of TABLES) {
          const holds = () => held[name][table].toArray.map((r) => r.id).sort().join(",");
          let want = await reads(uid, table);
          for (let i = 0; i < 40 && holds() !== want; i++) {
            await new Promise((resolve) => setTimeout(resolve, 250));
            want = await reads(uid, table);
          }
          assertEquals(holds(), want, `${when}: ${table} as ${name}`);
        }
      }
    };

    await agrees("the snapshot");
    await service(`INSERT INTO company_grant (id, company_id, user_id, role) VALUES (gen_random_uuid(), '${other}', '${approver}', 'reader');`);
    await agrees("a company granted to a user");
    await service(`INSERT INTO advance_grant (id, advance_id, user_id, role) VALUES (gen_random_uuid(), '${second}', '${approver}', 'reader');
      INSERT INTO advance_grant (id, advance_id, group_id, role) VALUES (gen_random_uuid(), '${first}', '${other}:everyone', 'reader');`);
    await agrees("an advance granted to a user and another to a group");
    await service(`DELETE FROM group_member WHERE group_id = '${acme}:finance' AND user_id = '${finance}';`);
    await agrees("a member leaves a group a column names");
    await service(`INSERT INTO group_member (id, group_id, user_id) VALUES (gen_random_uuid(), '${acme}:finance', '${finance}');`);
    await agrees("and rejoins");
    await service(`UPDATE advance SET company_id = '${other}' WHERE id = '${first}';`);
    await agrees("an advance filed under another company");
    await service(`UPDATE company SET owner_id = '${admin}' WHERE id = '${acme}';`);
    await agrees("a company handed over");
    await service(`DELETE FROM company_grant WHERE company_id = '${other}'; DELETE FROM advance_grant WHERE user_id = '${approver}';`);
    await agrees("grants withdrawn");
    await service(`DELETE FROM group_member WHERE group_id = '${acme}:everyone' AND user_id = '${employee}';`);
    await agrees("a member leaves the group a company's key names");
    await service(`INSERT INTO expense_type (id, company_id, label) VALUES (gen_random_uuid(), '${acme}', 'Train'); UPDATE expense_type SET label = 'Cab' WHERE id = '${taxi}';`);
    await agrees("rows written under a shared company");
  } catch (error) {
    failure = error;
  } finally {
    // Everything is taken down, and what would not come down is said beside
    // what the test itself found.
    const left: unknown[] = [];
    for (const stop of stops) await stop().catch((error) => left.push(error));
    for (const args of [["rm", "-f", electric], ["rm", "-f", db], ["network", "rm", net]]) {
      const result = await docker(args);
      if (!result.ok && !/No such|not found/i.test(result.err)) left.push(new Error(`docker ${args.join(" ")}: ${result.err}`));
    }
    if (failure !== undefined || left.length > 0) throw new AggregateError([...(failure === undefined ? [] : [failure]), ...left], failure instanceof Error ? failure.message : "the sync test left something standing");
  }
} });
