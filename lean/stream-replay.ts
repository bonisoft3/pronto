import { openShape } from "./shape-reader.ts";
import assert from "node:assert/strict";
import { replaySteps } from "../bundle/replay-steps.ts";
import { deno, docker, type StreamHost } from "./stream-hosts.ts";
import { type StreamEvent, type VerifyStream, withStreamVerifier } from "./stream-verifier.ts";

type Receipt = { tx: number; op: string; pk: string; n?: string }[];
type StreamPlan = { format: "ledger_item/v1"; steps: string[][] };
export type StreamTrace = StreamPlan & { receipts: Receipt[] };
export const streamHosts = { Deno: deno, Docker: docker };

export async function readTrace(path: string | URL): Promise<StreamTrace> {
  const trace = JSON.parse(await Deno.readTextFile(path));
  if (!Array.isArray(trace.receipts)) throw new Error("missing expected receipts");
  return trace;
}

export async function replayStream(host: StreamHost, trace: StreamPlan, verify: VerifyStream, expected?: Receipt[], through = trace.steps.length) {
  if (!Array.isArray(trace.steps) || !trace.steps.length) throw new Error("expected SQL checkpoints");
  if (trace.format !== "ledger_item/v1") throw new Error("unknown stream fixture");
  const shape = await openShape("ledger_item", "id", host.shape);
  assert.ok(shape.snapshot.every(m => !m.headers.operation));
  const commits: StreamEvent[] = [], deliveries: StreamEvent[] = [];
  const transactions = new Map<number, number>();
  const receipts = await replaySteps(trace.steps, async statements => {
    if (!Array.isArray(statements) || !statements.length) throw new Error("expected SQL statements for this checkpoint");
    for (const statement of statements) await host.sql(statement);
    const changed = await host.commits();
    commits.push(...changed);
    for (const { txid } of changed) {
      if (!transactions.has(txid)) transactions.set(txid, transactions.size + 1);
    }
    const observed: StreamEvent[] = [];
    const receipt: Receipt = [];
    for (const { event, value } of await shape.changes(changed.length)) {
      observed.push(event);
      const tx = transactions.get(event.txid);
      assert.ok(tx, `delivery from unknown transaction ${event.txid}`);
      const row = { tx, op: event.op, pk: event.pk };
      if (event.op === "delete") receipt.push(row);
      else {
        assert.ok(value.n != null, "row change omitted n");
        receipt.push({ ...row, n: String(value.n) });
      }
    }
    if (changed.length || observed.length) await verify(changed, observed);
    deliveries.push(...observed);
    return receipt;
  }, expected, through);
  return { receipts, commits, deliveries };
}

if (import.meta.main) {
  const [mode, file, option] = Deno.args;
  const record = mode === "--record";
  const prefix = option?.match(/^--through=(0|[1-9][0-9]*)$/);
  if (!file || Deno.args.length > 3 || (record ? !option : mode !== "--replay" || (option && !prefix))) {
    throw new Error("expected --record PLAN TRACE or --replay TRACE [--through=N]");
  }
  const trace = record ? JSON.parse(await Deno.readTextFile(file)) as StreamPlan : await readTrace(file);
  let expected: Receipt[] | undefined = record ? undefined : (trace as StreamTrace).receipts;
  const through = prefix ? Number(prefix[1]) : trace.steps.length;
  await withStreamVerifier(async verify => {
    const failures: Error[] = [];
    for (const [name, start] of Object.entries(streamHosts)) {
      console.error(`Running ${name} through step ${through}`);
      try {
        await start(async host => {
          const { receipts } = await replayStream(host, trace, verify, expected, through);
          expected ??= receipts;
          console.log(JSON.stringify({ tier: name, through, receipts }));
        });
      } catch (cause) {
        failures.push(new Error(name, { cause }));
      }
    }
    if (failures.length) throw new AggregateError(failures, "stream replay failed");
  });
  if (record) await Deno.writeTextFile(option!, JSON.stringify({ ...trace, receipts: expected }, null, 2) + "\n", { createNew: true });
}
