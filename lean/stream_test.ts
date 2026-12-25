import assert from "node:assert/strict";
import { openShape } from "./shape-reader.ts";
import { readTrace, replayStream, streamHosts } from "./stream-replay.ts";
import { withStreamVerifier } from "./stream-verifier.ts";

const directory = new URL("./traces/", import.meta.url);
const traces = (await Array.fromAsync(Deno.readDir(directory))).filter(entry => entry.isFile && entry.name.endsWith(".json"));
assert.ok(traces.length, "no stream replay cases");
for (const entry of traces) {
  Deno.test(`shape replay: ${entry.name}`, async t => {
    const trace = await readTrace(new URL(entry.name, directory));
    await withStreamVerifier(async verify => {
      for (const [name, start] of Object.entries(streamHosts)) {
        await t.step(name, () => start(async host => {
          const { commits, deliveries } = await replayStream(host, trace, verify, trace.receipts);
          if (deliveries.length) await assert.rejects(verify(commits, deliveries.slice(1)), /shape stream differs from committed changes/);
        }));
      }
    });
  });
}

// Rows after a snapshot's first response leaked into changes() as unkeyed messages.
Deno.test("a shape snapshot spans every response up to its end marker", async () => {
  const pages = [
    [{ headers: { operation: "insert" }, value: { id: "1" } }],
    [{ headers: { operation: "insert" }, value: { id: "2" } }, { headers: { control: "up-to-date" } }],
  ];
  let offset = 0;
  const shape = await openShape("item", "id", () =>
    Promise.resolve(Response.json(pages[offset], { headers: { "electric-handle": "h", "electric-offset": String(++offset) } }))
  );
  assert.deepEqual(shape.snapshot.flatMap(m => m.value ? [m.value.id] : []), ["1", "2"]);
  assert.equal(offset, 2);
});
