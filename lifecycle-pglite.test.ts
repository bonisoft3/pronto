import { assertEquals, assertRejects } from "@std/assert";
import { browserTier } from "../../libraries/mecha/packages/mecha-browser/fence.ts";
import { ForkableDatabase } from "../../libraries/mecha/packages/machine-test/snapshot.ts";
import { workerdFactory } from "../../libraries/mecha/packages/machine-test/workerd.ts";
import { cue, payerMigrations, paymentProgram } from "./effects-fixtures.ts";

Deno.test("PGlite validates seed writes and retains lifecycle predicates on a fork", async () => {
  const { predicates, machines } = await payerMigrations();
  const factory = await workerdFactory(new URL("../../libraries/mecha/packages/mecha-pglite/dist/", import.meta.url));
  const db = await ForkableDatabase.create({}, factory);
  const payer = "00000000-0000-0000-0000-000000000001";
  const reader = "00000000-0000-0000-0000-000000000002";
  try {
    await db.use(d => d.exec(`
      CREATE FUNCTION public.auth_uid() RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT (current_setting('request.jwt.claims', true)::json->>'sub')::uuid
      $$;
      CREATE TABLE member (group_id text NOT NULL, user_id uuid NOT NULL);
      CREATE TABLE payment (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text DEFAULT 'pending', total numeric NOT NULL, failure text, sent_by uuid);
      ${browserTier(predicates)}
      ${browserTier(machines)}
      INSERT INTO member VALUES ('payers', '${payer}'), ('readers', '${reader}');
      INSERT INTO payment (total) VALUES (1);
    `));
    const fork = await db.fork();
    try {
      const send = (actor: string, by: string) => fork.use(d => d.exec(`
        SET request.jwt.claims = '{"sub":"${actor}","role":"app_user"}';
        INSERT INTO payment (total, sent_by) VALUES (2, '${by}');
      `));
      await send(payer, payer);
      await assertRejects(() => send(reader, reader), Error, "validation payment.payer");
      await assertRejects(() => send(payer, reader), Error, "validation payment.payer");
      assertEquals((await fork.use(d => d.query("SELECT count(*)::int AS n FROM payment"))).rows, [{ n: 2 }]);
    } finally {
      await fork.close();
    }
  } finally {
    await db.close();
  }
});

Deno.test("PGlite conditionally executes create effects with rawWhere", async () => {
  const audit = 'Audit: {table: "audit", durability: "server", fields: [{name: "id", type: "uuid", pk: true}, {name: "note", type: "string"}]}';
  const program = paymentProgram({ entity: audit }) + `
app: state: mecha: rows: PaymentRules: {
  entity: "Payment"
  on: insert: actions: [
    {effect: {op: "create", table: "audit", rawWhere: "NEW.total > 10", values: {id: {raw: "gen_random_uuid()"}, note: "large"}}}
  ]
}
`;
  const emitted = await cue(["export", "-", "-e", 'out[".pronto/database/migrations/010_machines.sql"].text', "--out", "json"], program);
  assertEquals(emitted.success, true, emitted.stderr);
  const machines = JSON.parse(emitted.stdout) as string;
  const factory = await workerdFactory(new URL("../../libraries/mecha/packages/mecha-pglite/dist/", import.meta.url));
  const db = await ForkableDatabase.create({}, factory);
  try {
    await db.use(d => d.exec(`
      CREATE TABLE payment (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), status text DEFAULT 'pending', total numeric NOT NULL, failure text);
      CREATE TABLE audit (id uuid PRIMARY KEY, note text NOT NULL);
      ${browserTier(machines)}
      INSERT INTO payment (total) VALUES (5), (25);
    `));
    assertEquals((await db.use(d => d.query("SELECT note FROM audit ORDER BY note"))).rows, [{ note: "large" }]);
  } finally {
    await db.close();
  }
});
