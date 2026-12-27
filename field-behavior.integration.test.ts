// Field behaviour (#Field.outputOnly, #Field.immutable): outputOnly is held
// for clients alone (roles authenticator may switch to except service), while
// immutable refuses UPDATE from every role — clients, service, SECURITY
// DEFINER machines, table owner, and replication mode via ENABLE ALWAYS.
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { cue, emitFiles, paymentProgram } from "./effects-fixtures.ts";
import { generateTypeSQL } from "./type-sql.ts";

const DATABASE = "bonitao/mecha-database:0.29.0@sha256:615ce52fe0bd24c051b83c24bf5cb954d394065c2e146e35e47a5da70b51155f";
async function run(args: string[], input?: string) {
  const child = new Deno.Command("docker", { args, stdin: input === undefined ? "null" : "piped", stdout: "piped", stderr: "piped" }).spawn();
  if (input !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(input));
    await writer.close();
  }
  const result = await child.output();
  return { ok: result.success, out: new TextDecoder().decode(result.stdout).trim(), err: new TextDecoder().decode(result.stderr) };
}

const id = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;

// Payment's `failure` is outputOnly, `code` and `terms` are immutable, and
// `stamp` is both outputOnly and immutable; paying assigns `failure` on the
// row and updates `failure` on ${id(9)} from inside the machine's trigger.
const program = paymentProgram({ machine: `
        pending: on: pay: {target: "paid", actions: [{assign: {failure: "approved"}}]}
        paid: entry: [{effect: {table: "payment", op: "update", values: {failure: "by the machine"}, where: {id: "${id(9)}"}}}]` })
  .replace(/\n    effects: charge: \{[\s\S]*?\n    }\n/, "\n")
  .replace(`{name: "failure", type: "string"},`, `{name: "failure", type: "string", required: false, outputOnly: true},\n          {name: "code", type: "string", required: false, immutable: true},\n          {name: "terms", type: "json", required: false, immutable: true},\n          {name: "stamp", type: "string", required: false, outputOnly: true, immutable: true, default: "'init'"},`);

Deno.test({ name: "outputOnly stays client-only while immutable refuses every role", sanitizeOps: false, sanitizeResources: false, fn: async (t) => {
  const emitted = await cue(["export", "-", "-e", '{behavior: out[".pronto/database/migrations/799_field_behavior.sql"].text + out[".pronto/database/migrations/808_immutable.sql"].text, machines: out[".pronto/database/migrations/010_machines.sql"].text}', "--out", "json"], program);
  if (!emitted.success) throw new Error(emitted.stderr);
  const { behavior, machines } = JSON.parse(emitted.stdout);
  // The same program keeping only outputOnly (immutable removed), and with no
  // field behaving at all, reconciling for a token role over an uncreated audit table.
  const outputOnly = paymentProgram({ entity: `Audit: {table: "audit", durability: "server", fields: [{name: "id", type: "uuid", pk: true}]}` })
    .replace("    effects: charge:", "    tokenRoles: {}\n    effects: charge:")
    .replace(`{name: "failure", type: "string"},`, `{name: "failure", type: "string", required: false, outputOnly: true},`);
  const partialReconciled = await cue(["export", "-", "-e", "_cluster.state.reconcile.field_behavior + _cluster.state.reconcile.immutable", "--out", "json"], outputOnly);
  if (!partialReconciled.success) throw new Error(partialReconciled.stderr);
  const droppedImmutable: string = JSON.parse(partialReconciled.stdout);
  const ordinary = paymentProgram({ entity: `Audit: {table: "audit", durability: "server", fields: [{name: "id", type: "uuid", pk: true}]}` })
    .replace("    effects: charge:", "    tokenRoles: {}\n    effects: charge:");
  const reconciled = await cue(["export", "-", "-e", "_cluster.state.reconcile.field_behavior + _cluster.state.reconcile.immutable", "--out", "json"], ordinary);
  if (!reconciled.success) throw new Error(reconciled.stderr);
  const dropped: string = JSON.parse(reconciled.stdout);
  const container = `pronto-behavior-${crypto.randomUUID().slice(0, 8)}`;
  const started = await run(["run", "-d", "--rm", "--name", container, "-e", "POSTGRES_PASSWORD=pw", DATABASE]);
  if (!started.ok) throw new Error(started.err);
  const psql = (sql: string) => run(["exec", "-i", container, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-U", "postgres"], sql);
  const sql = async (query: string) => {
    const result = await psql(query);
    if (!result.ok) throw new Error(result.err);
    return result.out;
  };
  const row = (n: number) => sql(`SELECT concat_ws(',', status, total, coalesce(failure, '-'), coalesce(code, '-')) FROM payment WHERE id = '${id(n)}'`);
  try {
    for (let i = 0; !(await run(["exec", container, "pg_isready", "-h", "127.0.0.1", "-qU", "postgres"])).ok; i++) {
      if (i > 60) throw new Error("postgres did not start");
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    // As 001_roles.sql grants them: authenticator switches into every role a
    // token names, a declared token role (partner) among them.
    await sql(`CREATE ROLE anon NOLOGIN; CREATE ROLE app_user NOLOGIN; CREATE ROLE service NOLOGIN; CREATE ROLE partner NOLOGIN;
      CREATE ROLE authenticator LOGIN NOINHERIT; GRANT anon, app_user, service, partner TO authenticator;
      CREATE ROLE reporting NOLOGIN;
      CREATE TABLE payment (id uuid PRIMARY KEY, status text NOT NULL DEFAULT 'pending', total numeric NOT NULL DEFAULT 0, failure text, code text, terms json, stamp text NOT NULL DEFAULT 'init');
      GRANT SELECT, INSERT, UPDATE ON payment TO anon, app_user, service, partner, reporting;
      INSERT INTO payment (id, code) VALUES ('${id(9)}', 'Y');
      ${behavior}
      ${machines}`);

    await t.step("the field's trigger fires before the machine's", async () => {
      const before = await sql("SELECT string_agg(tgname, ',' ORDER BY tgname) FROM pg_trigger WHERE tgrelid = 'payment'::regclass AND NOT tgisinternal AND (tgtype & 2) = 2");
      assertEquals(before.split(",")[0], "0_payment_field_behavior");
      assertEquals(before.split(",").length > 1, true);
      const imm = await sql("SELECT tgname || '|' || (tgtype & 2) || '|' || tgenabled::text FROM pg_trigger WHERE tgrelid = 'payment'::regclass AND tgname = '0_immutable_payment'");
      assertEquals(imm, "0_immutable_payment|0|A");
    });

    await t.step("a client's insert takes the output-only default and sets the immutable value", async () => {
      await sql(`SET ROLE app_user; INSERT INTO payment (id, total, failure, code, stamp) VALUES ('${id(1)}', 1, 'by the client', 'A', 'client');`);
      await sql(`SET ROLE anon; INSERT INTO payment (id, total, failure, code) VALUES ('${id(2)}', 2, 'by the client', 'B');`);
      assertEquals(await row(1), "pending,1,-,A");
      assertEquals(await sql(`SELECT stamp FROM payment WHERE id = '${id(1)}'`), "init");
      assertEquals(await row(2), "pending,2,-,B");
    });

    await t.step("a client's update keeps output-only values (even combined with immutable) without raising", async () => {
      await sql(`SET ROLE app_user; UPDATE payment SET total = 5, failure = 'by the client', stamp = 'ignored' WHERE id = '${id(1)}';`);
      assertEquals(await row(1), "pending,5,-,A");
      assertEquals(await sql(`SELECT stamp FROM payment WHERE id = '${id(1)}'`), "init");
    });

    await t.step("a client's update stating the immutable value passes, and one changing it is an invalid argument", async () => {
      await sql(`SET ROLE app_user; UPDATE payment SET code = 'A', total = 6 WHERE id = '${id(1)}';`);
      assertEquals(await row(1), "pending,6,-,A");
      const refused = await psql(`SET ROLE app_user; UPDATE payment SET code = 'C' WHERE id = '${id(1)}';`);
      assertEquals(refused.ok, false);
      assertStringIncludes(refused.err, "22023");
      assertStringIncludes(refused.err, "payment.code is immutable: it is set when the row is created and never changed");
      const anon = await psql(`SET ROLE anon; UPDATE payment SET code = 'C' WHERE id = '${id(2)}';`);
      assertEquals(anon.ok, false);
      assertEquals(await row(1), "pending,6,-,A");
    });

    await t.step("the machine a client moves updates outputOnly on its row and on another", async () => {
      await sql(`SET ROLE app_user; UPDATE payment SET status = 'paid', failure = 'by the client' WHERE id = '${id(1)}';`);
      assertEquals(await row(1), "paid,6,approved,A");
      assertEquals(await row(9), "pending,0,by the machine,Y");
    });

    await t.step("a declared token role is a client, which a role added after the trigger is held as too", async () => {
      await sql(`SET ROLE partner; INSERT INTO payment (id, failure, code) VALUES ('${id(3)}', 'by the partner', 'P');`);
      assertEquals(await row(3), "pending,0,-,P");
      await sql(`SET ROLE partner; UPDATE payment SET failure = 'by the partner' WHERE id = '${id(3)}';`);
      assertEquals(await row(3), "pending,0,-,P");
      const refused = await psql(`SET ROLE partner; UPDATE payment SET code = 'Q' WHERE id = '${id(3)}';`);
      assertEquals(refused.ok, false);
      assertStringIncludes(refused.err, "22023");
      await sql(`CREATE ROLE later NOLOGIN; GRANT later TO authenticator; GRANT SELECT, UPDATE ON payment TO later;`);
      await sql(`SET ROLE later; UPDATE payment SET failure = 'by a later role' WHERE id = '${id(3)}';`);
      assertEquals(await row(3), "pending,0,-,P");
    });

    await t.step("outputOnly allows non-client roles, while immutable refuses reporting, service, owner, SECURITY DEFINER, and replica mode", async () => {
      await sql(`SET ROLE reporting; UPDATE payment SET failure = 'by reporting' WHERE id = '${id(3)}';`);
      assertEquals(await row(3), "pending,0,by reporting,P");
      await sql(`SET ROLE service; UPDATE payment SET failure = 'by the service' WHERE id = '${id(2)}';`);
      assertEquals(await row(2), "pending,2,by the service,B");
      await sql(`UPDATE payment SET failure = 'by the owner' WHERE id = '${id(2)}';`);
      assertEquals(await row(2), "pending,2,by the owner,B");

      await sql(`CREATE FUNCTION try_mutate_code() RETURNS void LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN UPDATE payment SET code = 'D' WHERE id = '${id(2)}'; END $$;`);
      for (const stmt of [
        `SET ROLE reporting; UPDATE payment SET code = 'R' WHERE id = '${id(3)}';`,
        `SET ROLE service; UPDATE payment SET code = 'S' WHERE id = '${id(2)}';`,
        `SET ROLE service; UPDATE payment SET stamp = 'S' WHERE id = '${id(2)}';`,
        `UPDATE payment SET code = 'O' WHERE id = '${id(2)}';`,
        `SELECT try_mutate_code();`,
        `SET session_replication_role = replica; UPDATE payment SET code = 'M' WHERE id = '${id(2)}';`,
      ]) {
        const res = await psql(stmt);
        assertEquals(res.ok, false, stmt);
        assertStringIncludes(res.err, "22023", stmt);
        assertStringIncludes(res.err, "is immutable", stmt);
      }
      assertEquals(await row(2), "pending,2,by the owner,B");
      assertEquals(await row(3), "pending,0,by reporting,P");
    });

    await t.step("an immutable json value restated with its keys in another order is the same value", async () => {
      await sql(`SET ROLE app_user; INSERT INTO payment (id, terms) VALUES ('${id(4)}', '{"a": 1, "b": [1, 2]}');`);
      await sql(`SET ROLE app_user; UPDATE payment SET terms = '{"b":[1,2],"a":1}' WHERE id = '${id(4)}';`);
      const changed = await psql(`SET ROLE app_user; UPDATE payment SET terms = '{"a": 1, "b": [2, 1]}' WHERE id = '${id(4)}';`);
      assertEquals(changed.ok, false);
      assertStringIncludes(changed.err, "payment.terms is immutable");
    });

    await t.step("immutable AFTER UPDATE catches mutations made by a later BEFORE UPDATE trigger", async () => {
      await sql(`
        CREATE FUNCTION z_late_mutator() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          NEW.code := 'LATE';
          NEW.stamp := 'LATE';
          RETURN NEW;
        END $$;
        CREATE TRIGGER z_late_mutator BEFORE UPDATE ON payment FOR EACH ROW EXECUTE FUNCTION z_late_mutator();`);
      try {
        const res = await psql(`SET ROLE app_user; UPDATE payment SET total = 7 WHERE id = '${id(1)}';`);
        assertEquals(res.ok, false);
        assertStringIncludes(res.err, "22023");
        assertStringIncludes(res.err, "payment.code is immutable");
        assertEquals(await row(1), "paid,6,approved,A");
        assertEquals(await sql(`SELECT stamp FROM payment WHERE id = '${id(1)}'`), "init");
      } finally {
        await sql(`DROP TRIGGER IF EXISTS z_late_mutator ON payment; DROP FUNCTION IF EXISTS z_late_mutator();`);
      }
    });

    await t.step("a release restores a missing or disabled immutable trigger, and leaves a healthy one alone", async () => {
      const oid = () => sql("SELECT oid || '|' || xmin || '|' || tgenabled::text FROM pg_trigger WHERE tgrelid = 'payment'::regclass AND tgname = '0_immutable_payment'");
      const healthy = await oid();
      // Regression: replacing the trigger locked writers out on every release.
      await sql(behavior);
      assertEquals(await oid(), healthy);
      for (const lapse of [
        `ALTER TABLE payment DISABLE TRIGGER "0_immutable_payment"`,
        `ALTER TABLE payment ENABLE TRIGGER "0_immutable_payment"`,
        `DROP TRIGGER "0_immutable_payment" ON payment`,
      ]) {
        await sql(`${lapse}; ${behavior}`);
        assertEquals((await oid()).split("|")[2], "A", lapse);
        assertStringIncludes((await psql(`UPDATE payment SET code = 'L' WHERE id = '${id(2)}'`)).err, "payment.code is immutable", lapse);
      }
    });

    await t.step("a release dropping immutable keeps outputOnly, and dropping both removes all triggers and functions", async () => {
      await sql(droppedImmutable);
      assertEquals(await sql("SELECT count(*) FROM pg_trigger WHERE tgname = '0_immutable_payment'"), "0");
      assertEquals(await sql("SELECT count(*) FROM pg_proc WHERE proname = 'trg_immutable_payment'"), "0");
      assertEquals(await sql("SELECT count(*) FROM pg_trigger WHERE tgname = '0_payment_field_behavior'"), "1");
      await sql(`SET ROLE app_user; UPDATE payment SET failure = 'ignored', code = 'M' WHERE id = '${id(4)}';`);
      assertEquals(await row(4), "pending,0,-,M");

      await sql(dropped);
      await sql(dropped);
      assertEquals(await sql("SELECT count(*) FROM pg_trigger WHERE tgname IN ('0_payment_field_behavior', '0_immutable_payment')"), "0");
      assertEquals(await sql("SELECT count(*) FROM pg_proc WHERE proname IN ('trg_payment_field_behavior', 'trg_immutable_payment')"), "0");
      await sql(`SET ROLE app_user; UPDATE payment SET failure = 'by the client', code = 'N' WHERE id = '${id(4)}';`);
      assertEquals(await row(4), "pending,0,by the client,N");
    });

    await t.step("append-only grants and guards survive a release, a cascade and a later grant", async () => {
      const entry = `Entry: {table: "entry", durability: "server", appendOnly: true, fields: [
        {name: "id", type: "uuid", pk: true}, {name: "created_at", type: "timestamp", default: "now()"},
      ]}`;
      const other = entry.replace("Entry:", "History:").replace('"entry"', '"history"');
      const r = await cue(["export", "-", "-e", "_cluster.state.reconcile.zz_append_only", "--out", "text"],
        paymentProgram({ entity: entry + "\n" + other }));
      if (!r.success) throw new Error(r.stderr);
      await sql(`
        CREATE SCHEMA IF NOT EXISTS mecha;
        CREATE TABLE parent(id uuid PRIMARY KEY);
        CREATE DOMAIN ledger_time AS timestamptz;
        CREATE TABLE entry(id uuid PRIMARY KEY REFERENCES parent ON DELETE CASCADE, created_at ledger_time NOT NULL DEFAULT now());
        CREATE TABLE history(LIKE entry INCLUDING DEFAULTS) WITH (autovacuum_freeze_min_age=1234);
        INSERT INTO history(id) VALUES ('${id(2)}');
        INSERT INTO parent VALUES ('${id(1)}');
        GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON entry TO app_user, service;
        GRANT UPDATE(created_at) ON entry TO partner;
        GRANT UPDATE(id) ON entry TO PUBLIC;
        ${r.stdout}
        BEGIN;
        ${r.stdout}
        DO $$ BEGIN
          IF EXISTS (SELECT FROM pg_locks WHERE pid = pg_backend_pid() AND relation = 'entry'::regclass
                     AND mode IN ('ShareLock', 'ShareRowExclusiveLock', 'ExclusiveLock', 'AccessExclusiveLock')) THEN
            RAISE EXCEPTION 'unchanged guards blocked inserts';
          END IF;
        END $$;
        COMMIT;
        SET ROLE app_user;
        INSERT INTO entry(id) VALUES ('${id(1)}') ON CONFLICT DO NOTHING;`);
      assertEquals(await sql("SELECT count(*) FROM pg_indexes WHERE tablename IN ('entry','history') AND indexdef LIKE '% USING brin %'"), "1");
      assertEquals(await sql("SELECT reloptions FROM pg_class WHERE oid='entry'::regclass"), "{autovacuum_freeze_min_age=0}");
      assertEquals(await sql("SELECT reloptions FROM pg_class WHERE oid='history'::regclass"), "{autovacuum_freeze_min_age=1234}");
      assertEquals(await sql("SELECT has_any_column_privilege('partner','entry','UPDATE'), has_any_column_privilege('anon','entry','UPDATE')"), "f|f");
      const mutations = ["UPDATE entry SET created_at=now()", "DELETE FROM entry", "TRUNCATE entry"];
      for (const op of mutations) {
        assertStringIncludes((await psql(`SET ROLE service; ${op}`)).err, "permission denied");
        assertStringIncludes((await psql(op)).err, "entry is append-only");
      }
      assertStringIncludes((await psql(`INSERT INTO entry(id) VALUES ('${id(3)}') ON CONFLICT (id) DO UPDATE SET created_at=now()`)).err, "entry is append-only");
      await sql("GRANT UPDATE, DELETE, TRUNCATE ON entry TO app_user");
      for (const op of mutations) assertStringIncludes((await psql(`SET ROLE app_user; ${op}`)).err, "entry is append-only");
      assertStringIncludes((await psql("DELETE FROM parent")).err, "entry is append-only");
      await sql(`ALTER TABLE entry DISABLE TRIGGER USER; ${r.stdout}`);
      assertStringIncludes((await psql("SET ROLE app_user; DELETE FROM entry")).err, "permission denied");
      assertStringIncludes((await psql("TRUNCATE entry")).err, "entry is append-only");
      assertEquals(await sql("SET ROLE app_user; SELECT count(*) FROM entry"), "1");
    });

    await t.step("append-only folder child works under mutable private parent with immutable owner and group source", async () => {
      const folderProgram = paymentProgram({
        entity: `Membership: {table: "membership", durability: "server",
          access: {scope: "group", group: "group_id", user: "user_id"},
          fields: [
            {name: "id", type: "uuid", pk: true},
            {name: "group_id", type: "string"},
            {name: "user_id", type: "uuid", ref: "app_user"},
          ]}
        Company: {table: "company", durability: "server",
          access: {scope: "public"},
          fields: [{name: "id", type: "uuid", pk: true}]}
        PaymentRequest: {table: "payment_request", durability: "server",
          access: {scope: "private", owner: "requester_id", groups: [{group: "finance", of: "company_id", role: "reader"}]},
          fields: [
            {name: "id", type: "uuid", pk: true},
            {name: "requester_id", type: "uuid", ref: "app_user", immutable: true},
            {name: "company_id", type: "uuid", ref: "company", immutable: true},
            {name: "status", type: "string"},
          ]}
        RequestAction: {table: "request_action", durability: "server", appendOnly: true,
          access: {scope: "folder", parent: "PaymentRequest", on: "request_id"},
          fields: [
            {name: "id", type: "uuid", pk: true},
            {name: "request_id", type: "uuid", ref: "payment_request"},
            {name: "note", type: "string"},
            {name: "created_at", type: "timestamp", default: "now()"},
          ]}`,
      });
      const files = await emitFiles(folderProgram);
      const types = generateTypeSQL(files[".pronto/database/migrations/004_types.sql"].data);
      const tables = files[".pronto/database/migrations/005_create_tables.sql"].text;
      const policies = files[".pronto/database/migrations/006_policies.sql"].text;
      const behavior = files[".pronto/database/migrations/799_field_behavior.sql"].text + files[".pronto/database/migrations/808_immutable.sql"].text;
      const append = files[".pronto/database/migrations/898_append_only.sql"].text;
      const rlsSql = await Deno.readTextFile(new URL("../../libraries/mecha/services/database/rls/rls.sql", import.meta.url));
      await sql(`
        DROP TABLE IF EXISTS payment CASCADE;
        ${rlsSql}
        ${types}
        ${tables}
        ${policies}
        ${behavior}
        ${append}
        ALTER ROLE service BYPASSRLS;
        GRANT SELECT, UPDATE ON payment_request TO service;
        INSERT INTO app_user (id, handle) VALUES ('${id(10)}', 'alice'), ('${id(11)}', 'bob');
        INSERT INTO company (id) VALUES ('${id(30)}'), ('${id(31)}');
        INSERT INTO payment_request (id, requester_id, company_id, status) VALUES ('${id(20)}', '${id(10)}', '${id(30)}', 'draft');
        INSERT INTO request_action (id, request_id, note) VALUES ('${id(40)}', '${id(20)}', 'submitted');`);
      assertEquals(
        await sql(`SELECT scope_id || '|' || group_finance FROM request_action WHERE id = '${id(40)}'`),
        `user:${id(10)}|${id(30)}:finance`,
      );
      await sql(`UPDATE payment_request SET status = 'approved' WHERE id = '${id(20)}';`);
      assertEquals(await sql(`SELECT status FROM payment_request WHERE id = '${id(20)}'`), "approved");
      for (const stmt of [
        `SET ROLE service; UPDATE payment_request SET requester_id = '${id(11)}' WHERE id = '${id(20)}';`,
        `UPDATE payment_request SET requester_id = '${id(11)}' WHERE id = '${id(20)}';`,
        `SET ROLE service; UPDATE payment_request SET company_id = '${id(31)}' WHERE id = '${id(20)}';`,
        `UPDATE payment_request SET company_id = '${id(31)}' WHERE id = '${id(20)}';`,
      ]) {
        const failed = await psql(stmt);
        assertEquals(failed.ok, false, stmt);
        assertStringIncludes(failed.err, "22023", stmt);
      }
      for (const stmt of [
        `UPDATE request_action SET note = 'edited' WHERE id = '${id(40)}';`,
        `DELETE FROM request_action WHERE id = '${id(40)}';`,
        `DELETE FROM payment_request WHERE id = '${id(20)}';`,
      ]) {
        const failed = await psql(stmt);
        assertEquals(failed.ok, false, stmt);
        assertStringIncludes(failed.err, "request_action is append-only", stmt);
      }
    });
  } finally {
    const removed = await run(["rm", "-f", container]);
    if (!removed.ok) throw new Error(removed.err);
  }
} });
