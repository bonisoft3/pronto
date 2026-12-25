import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

type RequestRow = { key: string; effect: string; row: { id: string }; input: { id: string } };
type Outcome = { target: string; kind: string; data: { answer: string }; reconciled: boolean };
type Recording = {
  version: 1;
  image: string;
  database: string;
  id: string;
  request: RequestRow;
  outcome: Outcome;
  commits: { request: string[][]; answer: string[][] };
};

async function docker(args: string[], input?: string) {
  const child = new Deno.Command("docker", {
    args, stdin: input === undefined ? "null" : "piped", stdout: "piped", stderr: "piped",
  }).spawn();
  if (input !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(input));
    await writer.close();
  }
  const result = await child.output();
  if (!result.success) throw new Error(`docker ${args[0]}: ${new TextDecoder().decode(result.stderr)}`);
  return new TextDecoder().decode(result.stdout).trim();
}

async function waitFor(label: string, read: () => Promise<string>, expected: string) {
  const deadline = Date.now() + 90000;
  let actual = await read();
  while (actual !== expected) {
    assert.ok(Date.now() < deadline, `${label}: expected ${expected}, last observed ${actual}`);
    await delay(200);
    actual = await read();
  }
}

async function run(image: string, database: string, id: string, recording?: Recording, prefix = false) {
  const container = await docker(["run", "-d", image]);
  const exec = (...args: string[]) => docker(["exec", container, ...args]);
  const sql = (query: string, vars: Record<string, string> = {}) => docker([
    "exec", "-i", container, "psql", "-XqtAX", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1",
    "-U", "postgres", "-d", database, "-v", `id=${id}`,
    ...Object.entries(vars).flatMap(([key, value]) => ["-v", `${key}=${value}`]),
  ], query);
  const calls = () => exec("curl", "-fsS", "http://127.0.0.1:8091/calls");
  const airlock = (signal: "STOP" | "CONT") => exec("sh", "-ec", `kill -${signal} $(pgrep -f '[a]irlock-deno run .*main.ts')`);
  const where = "WHERE key = 'ping:' || :'id'";
  const count = () => sql("SELECT answered FROM ping_count WHERE id=1");
  // test_decoding returns both tuple images for Ping. Only the physical txid column varies across fresh databases.
  const commits = async (): Promise<string[][]> => JSON.parse(await sql(`
    WITH changes AS (
      SELECT xid::text AS xid, pos, regexp_replace(data, ' txid\\[bigint\\]:[0-9]+( new-tuple:|$)', '\\1', 'g') AS change
      FROM pg_logical_slot_get_changes('ping_replay', NULL, NULL) WITH ORDINALITY AS w(lsn,xid,data,pos)
      WHERE data LIKE 'table public.ping: %' OR data LIKE 'table public.ping_count: %'
    ), tx AS (
      SELECT min(pos) AS pos, json_agg(change ORDER BY pos) AS rows FROM changes GROUP BY xid
    ) SELECT coalesce(json_agg(rows ORDER BY pos),'[]') FROM tx`));
  try {
    await waitFor("appliance startup", () => exec("sh", "-c",
      'if portcheck --port 9997 && httpcheck http://127.0.0.1:3002/v1/health && curl -fsS http://127.0.0.1:8091/calls >/dev/null; then echo ready; fi'), "ready");
    await airlock("STOP");
    assert.equal(await sql("SELECT count(*) FROM ping"), "0");
    await sql("SELECT count_pings()");
    assert.equal(await count(), "0");
    await sql("SELECT pg_create_logical_replication_slot('ping_replay', 'test_decoding')");
    await sql(`BEGIN;
      INSERT INTO ping (id,status) VALUES (:'id','pending');
      UPDATE ping SET status='sending' WHERE id=:'id';
      COMMIT;`);
    const request: RequestRow = JSON.parse(await sql(`SELECT json_build_object(
      'key',key,'effect',effect,'row',row,'input',input) FROM airlock.external_effect_ledger ${where} AND outcome IS NULL`));
    assert.deepEqual(request, { key: `ping:${id}`, effect: "ping", row: { id }, input: { id } });
    const pending = await sql("SELECT status FROM ping WHERE id=:'id'");
    assert.equal(pending, "sending");
    assert.equal(await calls(), "0");
    const before = await commits();
    assert.equal(before.length, 1);
    assert.equal(before[0].length, 2);
    if (recording) {
      assert.deepEqual(request, recording.request);
      assert.deepEqual(before, recording.commits.request);
      if (prefix) return { status: pending, request, bridgeCalls: 0 };
      // Resume the worker at its existing redelivery boundary, after an outcome has been committed.
      assert.equal(await sql(`UPDATE airlock.external_effect_ledger SET outcome=:'answer'::jsonb,
        settled_at=clock_timestamp() ${where} AND outcome IS NULL RETURNING key`,
        { answer: JSON.stringify(recording.outcome) }), request.key);
    }
    await airlock("CONT");
    await waitFor("machine transition", () => sql("SELECT status FROM ping WHERE id=:'id'"), "answered");
    await waitFor("drain", count, "1");
    const outcome: Outcome = JSON.parse(await sql(`SELECT outcome FROM airlock.external_effect_ledger ${where}`));
    assert.equal(await sql("SELECT answer FROM ping WHERE id=:'id'"), outcome.data.answer);
    const after = await commits();
    assert.equal(after.length, 2);
    assert.match(after[0][0], /^table public\.ping: UPDATE:/);
    assert.match(after[1][0], /^table public\.ping_count: UPDATE:/);
    assert.equal(await calls(), recording ? "0" : "1");
    if (recording) {
      assert.deepEqual(after, recording.commits.answer, "Ping replay diverged after delivery");
      assert.deepEqual(outcome, recording.outcome);
      return { status: "answered", answer: outcome.data.answer, answered: 1, bridgeCalls: 0 };
    }
    return { version: 1, image, database, id, request, outcome, commits: { request: before, answer: after } };
  } finally {
    await docker(["rm", "-fv", container]);
  }
}

export async function recordPing(imageTag: string, database: string, file: string) {
  const image = await docker(["image", "inspect", "--format", "{{.Id}}", imageTag]);
  const recording = await run(image, database, crypto.randomUUID());
  await Deno.writeTextFile(file, JSON.stringify(recording, null, 2) + "\n", { createNew: true });
}

export async function replayPing(file: string, prefix = false) {
  const recording: Recording = JSON.parse(await Deno.readTextFile(file));
  assert.equal(recording.version, 1);
  assert.match(recording.image, /^sha256:[a-f0-9]{64}$/);
  return await run(recording.image, recording.database, recording.id, recording, prefix);
}

if (import.meta.main) {
  const [command, ...args] = Deno.args;
  if (command === "record" && args.length === 3) await recordPing(args[0], args[1], args[2]);
  else if (command === "replay" && (args.length === 1 || (args.length === 2 && args[1] === "--through=request"))) {
    console.log(JSON.stringify(await replayPing(args[0], args.length === 2)));
  } else throw new Error("expected record IMAGE DATABASE FILE or replay FILE [--through=request]");
}
