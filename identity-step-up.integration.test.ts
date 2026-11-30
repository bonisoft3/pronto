import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { cue, emitFiles, paymentProgram, signalledReadProgram } from "./effects-fixtures.ts";

const POSTGRES = "postgres:18-trixie@sha256:073e7c8b84e2197f94c8083634640ab37105effe1bc853ca4d5fbece3219b0e8";
const program = paymentProgram().replace("capabilities: {hatches: {},", 'capabilities: {auth: {required: false, service: "/auth", stepUp: external: {level: "strong", maxAge: "5m"}}, hatches: {},');
async function run(cmd: string, args: string[], input?: string) {
  const child = new Deno.Command(cmd, { args, stdin: input === undefined ? "null" : "piped", stdout: "piped", stderr: "piped" }).spawn();
  if (input !== undefined) { const writer = child.stdin.getWriter(); await writer.write(new TextEncoder().encode(input)); await writer.close(); }
  const result = await child.output();
  return { ok: result.success, out: new TextDecoder().decode(result.stdout).trim(), err: new TextDecoder().decode(result.stderr) };
}

Deno.test("an effect's declared step-up is checked before its claim and queue, including direct API writes", async () => {
  const files = await emitFiles(program);
  const machines = files["services/database/migrations/010_machines.sql"].text;
  assertStringIncludes(machines, "insufficient_user_authentication");
  for (const replacement of ['level: "transaction"', 'level: "unknown"', 'maxAge: "0s"', 'maxAge: "5m; DROP TABLE payment"']) {
    const bad = program.replace(replacement.startsWith("level") ? 'level: "strong"' : 'maxAge: "5m"', replacement);
    assertEquals((await cue(["vet", "-"], bad)).success, false);
  }
  const container = `pronto-step-up-${crypto.randomUUID().slice(0, 8)}`;
  const started = await run("docker", ["run", "-d", "--rm", "--name", container, "-e", "POSTGRES_PASSWORD=pw", POSTGRES]);
  if (!started.ok) throw new Error(started.err);
  const psql = (sql: string) => run("docker", ["exec", "-i", container, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], sql);
  const must = async (sql: string) => { const result = await psql(sql); if (!result.ok) throw new Error(result.err); return result.out; };
  try {
    for (let i = 0; !(await run("docker", ["exec", container, "pg_isready", "-qh", "127.0.0.1", "-U", "postgres"])).ok; i++) {
      if (i > 60) throw new Error("postgres did not start");
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    await must(`
      CREATE ROLE anon; CREATE ROLE app_user; CREATE ROLE electric; CREATE ROLE service;
      CREATE SCHEMA graphile_worker;
      CREATE TABLE graphile_worker.added (identifier text);
      CREATE FUNCTION graphile_worker.add_job(identifier text, payload json DEFAULT NULL, queue_name text DEFAULT NULL,
        run_at timestamptz DEFAULT NULL, max_attempts int DEFAULT NULL, job_key text DEFAULT NULL, priority int DEFAULT NULL,
        flags text[] DEFAULT NULL, job_key_mode text DEFAULT 'replace') RETURNS void LANGUAGE sql AS
        $$ INSERT INTO graphile_worker.added VALUES (identifier) $$;
      CREATE TABLE payment (id uuid PRIMARY KEY, status text NOT NULL, total numeric(12,2) NOT NULL, failure text);
      ${await Deno.readTextFile(new URL("../../libraries/mecha/services/ticker/schedule.sql", import.meta.url))}
      ${await Deno.readTextFile(new URL("../../libraries/mecha/services/airlock/airlock.sql", import.meta.url))}
      ${await Deno.readTextFile(new URL("../../libraries/mecha/services/airlock/job_key.sql", import.meta.url))}
      ${machines}
      GRANT SELECT, INSERT, UPDATE ON payment TO app_user, anon, service;
      INSERT INTO payment VALUES ('00000000-0000-0000-0000-000000000001','pending',12,NULL);`);
    const now = Math.floor(Date.now() / 1000);
    const strong = { role: "app_user", sub: "person", acr: "phr", amr: ["pop", "mfa"], auth_time: now };
    for (const claims of [{}, { role: "service", sub: "person" }, { ...strong, acr: "0" }, { ...strong, amr: ["pop"] }, { ...strong, acr: "other" }, { ...strong, auth_time: now - 301 }, { ...strong, auth_time: now + 60 }, { ...strong, auth_time: "now" }]) {
      const result = await psql(`BEGIN; SET LOCAL ROLE app_user; SET LOCAL request.jwt.claims = '${JSON.stringify(claims)}'; UPDATE payment SET status='charging'; COMMIT;`);
      assertEquals(result.ok, false);
      assertStringIncludes(result.err, "insufficient_user_authentication");
      assertEquals(await must("SELECT status FROM payment; SELECT count(*) FROM airlock.external_effect_ledger; SELECT count(*) FROM graphile_worker.added;"), "pending\n0\n0");
    }
    await must(`BEGIN; SET LOCAL ROLE app_user; SET LOCAL request.jwt.claims = '${JSON.stringify(strong)}'; UPDATE payment SET status='charging'; COMMIT;`);
    assertEquals(await must("SELECT count(*) FROM airlock.external_effect_ledger; SELECT count(*) FROM graphile_worker.added;"), "1\n1");
    // Auth and database clocks may differ; a fresh assertion must survive the
    // bounded skew while the earlier far-future case remains refused.
    await must(`INSERT INTO payment VALUES ('00000000-0000-0000-0000-000000000003','pending',12,NULL);
      BEGIN; SET LOCAL ROLE app_user;
      SET LOCAL request.jwt.claims = '${JSON.stringify({ ...strong, auth_time: now + 20 })}';
      UPDATE payment SET status='charging' WHERE id='00000000-0000-0000-0000-000000000003'; COMMIT;`);
    for (const [id, role] of [[4, "service"], [5, "none"]]) {
      await must(`INSERT INTO payment VALUES ('00000000-0000-0000-0000-00000000000${id}','pending',12,NULL);
        BEGIN; SET LOCAL ROLE ${role};
        UPDATE payment SET status='charging' WHERE id='00000000-0000-0000-0000-00000000000${id}'; COMMIT;`);
    }
    assertEquals(await must("SELECT count(*) FROM airlock.external_effect_ledger;"), "4");
    const signalled = await emitFiles(program
      .replace('{name: "failure", type: "string"},', '{name: "failure", type: "string"}, {name: "nudges", type: "int32"},')
      .replace('    effects: charge:', '    signals: vendor: {machine: "PaymentMachine", event: "pay", id: {path: true}, count: "nudges"}\n    effects: charge:'));
    await must(`ALTER TABLE payment ADD COLUMN nudges int DEFAULT 0;
      ${signalled["services/database/migrations/010_machines.sql"].text}
      ${signalled["services/database/migrations/802_signals.sql"].text}
      INSERT INTO payment VALUES ('00000000-0000-0000-0000-000000000006','pending',12,NULL,0);`);
    const claimDirect = await psql("BEGIN; SET LOCAL ROLE anon; UPDATE payment SET status='charging' WHERE id='00000000-0000-0000-0000-000000000006'; COMMIT;");
    assertEquals(claimDirect.ok, false);
    assertStringIncludes(claimDirect.err, "insufficient_user_authentication");
    await must(`BEGIN; SET LOCAL ROLE anon;
      SET LOCAL request.headers = '{"x-signal-path":"/signal/vendor/00000000-0000-0000-0000-000000000006"}';
      SELECT public.signal_in('{}'); COMMIT;`);
    assertEquals(await must("SELECT status FROM payment WHERE id='00000000-0000-0000-0000-000000000006'; SELECT count(*) FROM airlock.external_effect_ledger;"), "charging\n5");
    const read = await emitFiles(signalledReadProgram() + '\napp: capabilities: auth: stepUp: external: {level:"strong",maxAge:"5m"}');
    await must(`DROP TABLE payment CASCADE;
      CREATE TABLE payment (id uuid PRIMARY KEY, status text NOT NULL, total numeric(12,2) NOT NULL, failure text, pricings int, lineage uuid, nudges int);
      ${read["services/database/migrations/010_machines.sql"].text}
      ${read["services/database/migrations/802_signals.sql"].text}
      GRANT SELECT, INSERT, UPDATE ON payment TO app_user, anon, service;
      INSERT INTO payment VALUES ('00000000-0000-0000-0000-000000000002','pending',12,NULL,0,NULL,0);`);
    const direct = await psql("BEGIN; SET LOCAL ROLE anon; UPDATE payment SET status='pricing'; COMMIT;");
    assertEquals(direct.ok, false);
    assertStringIncludes(direct.err, "insufficient_user_authentication");
    await must(`BEGIN; SET LOCAL ROLE anon;
      SET LOCAL request.headers = '{"x-signal-path":"/signal/vendor/00000000-0000-0000-0000-000000000002"}';
      SELECT public.signal_in('{}'); COMMIT;`);
    assertEquals(await must("SELECT status FROM payment;"), "pricing");

  } finally {
    const stopped = await run("docker", ["rm", "-f", container]);
    if (!stopped.ok) throw new Error(stopped.err);
  }
});
