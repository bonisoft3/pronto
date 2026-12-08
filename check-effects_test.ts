import { strict as assert } from "node:assert";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkApp, run } from "./check-effects.ts";
import { typeTable } from "./type-table.ts";

const mechaDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../libraries/mecha");

const baseInputs = {
  version: 1 as const,
  types: typeTable(),
  entities: {},
  reducers: {},
  hatches: {},
  rawMigrations: [],
  duckstreams: {},
};

async function withTempApp(
  files: Record<string, string>,
  fn: (dir: string) => Promise<void>,
) {
  const dir = await Deno.makeTempDir();
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = `${dir}/${rel}`;
      await Deno.mkdir(full.slice(0, full.lastIndexOf("/")), { recursive: true });
      await Deno.writeTextFile(full, content);
    }
    await fn(dir);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}

Deno.test("check-effects verifies scripted examples, throws, extra-call guard, and fc fault ensures", async () => {
  const handler = `
    export async function issue(input, sink) {
      if (input.bad) throw new TypeError("bad input value");
      const res = await sink.fetch("/v1/ask", { method: "POST", body: input });
      if (res.status === 429) return { retry: "429 rate limited" };
      if (res.status >= 500) return { retry: res.status + " server error" };
      if (res.status >= 400) return { failed: res.body };
      return { done: { echo: res.body } };
    }
  `;
  const throwingExtra = `
    export async function issue(input, sink) {
      await sink.fetch("/one", { method: "POST", body: input });
      await sink.fetch("/two", { method: "POST", body: input });
      return { done: {} };
    }
  `;
  const buggyFault = `
    export async function issue(_input, sink) {
      try {
        const res = await sink.fetch("/v1/ask", { method: "POST" });
        if (res.status === 429) return { failed: "gave up on rate limit" };
        return { done: res.body };
      } catch (e) {
        return { retry: String(e) };
      }
    }
  `;
  await withTempApp(
    {
      "effects/ask.js": handler,
      "effects/extra.js": throwingExtra,
      "effects/buggy.js": buggyFault,
      ".pronto/check-inputs.json": JSON.stringify({
        ...baseInputs,
        effects: {
          ask: {
            ensures: {
              "valid envelope": "thrown == '' && (has(result.done) || has(result.failed) || has(result.retry))",
              "retries 429": "!calls.exists(c, has(c.status) && c.status == 429) || has(result.retry)",
            },
            examples: [
              {
                input: { topic: "cats" },
                answers: [{ status: 200, body: { ok: true } }],
                expect: "result.done.echo.ok == true && calls[0].path == '/v1/ask'",
              },
              {
                input: { bad: true },
                throws: "bad input value",
              },
            ],
          },
          extra: {
            examples: [
              { input: { a: 1 }, answers: [{ status: 200, body: {} }] },
            ],
          },
          buggy: {
            ensures: {
              "retries 429": "!calls.exists(c, has(c.status) && c.status == 429) || has(result.retry)",
            },
            examples: [
              { input: { a: 1 }, answers: [{ status: 200, body: {} }], expect: "has(result.done)" },
            ],
          },
        },
      }),
    },
    async (dir) => {
      const ok = await checkApp(dir, { only: "ask", seed: 42, numRuns: 15, mechaDir });
      assert.deepEqual(ok.findings, []);
      assert.equal(ok.effects[0].runs, 17);

      const extra = await checkApp(dir, { only: "extra", seed: 42, numRuns: 5, mechaDir });
      assert.equal(extra.findings.length, 1);
      assert.match(extra.findings[0].message, /scripted answers only provide 1/);

      const buggy = await checkApp(dir, { only: "buggy", seed: 42, numRuns: 25, mechaDir });
      assert.equal(buggy.findings.length, 1);
      assert.match(buggy.findings[0].message, /retries 429/);
    },
  );
});

Deno.test("check-effects executes multi-step effectScenarios with blobs, signals, and bridge steps", async () => {
  const simCode = `
    export function createLocalSimulator(env) {
      const orders = new Map();
      return {
        async fetch(req) {
          const url = new URL(req.url);
          if (req.method === "POST" && url.pathname === "/orders") {
            const payload = await req.json();
            const blobRes = await env.doorFetch(new Request("http://door/blobs/mecha-objects/" + payload.file));
            if (!blobRes.ok) return new Response("missing blob", { status: 400 });
            const id = "ord_1";
            orders.set(id, { id, status: "open" });
            return Response.json({ id });
          }
          if (req.method === "POST" && url.pathname.startsWith("/_simulator/pay/")) {
            const id = url.pathname.split("/").at(-1);
            orders.get(id).status = "paid";
            await env.doorFetch(new Request("http://door/signal/pay", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ order_id: id }),
            }));
            return Response.json({ ok: true });
          }
          if (req.method === "GET" && url.pathname.startsWith("/orders/")) {
            const id = url.pathname.split("/").at(-1);
            return Response.json(orders.get(id));
          }
          return new Response("not found", { status: 404 });
        },
      };
    }
  `;
  const sessionHandler = `
    export async function issue(_input, sink) {
      const bytes = new Uint8Array([1, 2, 3]);
      return { done: { id: "s1", file: { $blob: { bytes, type: "application/pdf" } } } };
    }
  `;
  const placeHandler = `
    export async function issue(input, sink) {
      const res = await sink.fetch("/orders", { method: "POST", body: input });
      if (res.status >= 400) return { failed: res.body };
      return { done: res.body };
    }
  `;
  const statusHandler = `
    export async function issue(input, sink) {
      const res = await sink.fetch("/orders/" + input.vendor_id, { method: "GET" });
      return { done: res.body };
    }
  `;

  await withTempApp(
    {
      "sim.ts": simCode,
      "effects/make-file.js": sessionHandler,
      "effects/place.js": placeHandler,
      "effects/status.js": statusHandler,
      ".pronto/check-inputs.json": JSON.stringify({
        ...baseInputs,
        bridges: { pay: { simulatorSrc: "sim.ts", port: 8080 } },
        effectBridges: { "make-file": "pay", place: "pay", status: "pay" },
        signals: { pay: { machine: "Order", event: "paid", id: { body: ["order_id"] }, count: "checks" } },
        effects: { "make-file": {}, place: {}, status: {} },
        effectScenarios: {
          happy: {
            steps: [
              { effect: "make-file", input: {}, saveBlobs: { file: "effects/out.pdf" }, expect: "result.done.id == 's1'" },
              { effect: "place", input: { file: "effects/out.pdf" }, expect: "result.done.id == 'ord_1'" },
              { bridge: "pay", method: "POST", pathCel: "'/_simulator/pay/' + steps[1].result.done.id", expect: "status == 200" },
              { effect: "status", input: {}, inputCel: { vendor_id: "steps[1].result.done.id" }, expect: "result.done.status == 'paid'" },
            ],
            expect: "size(door) == 1 && door[0].signalId == 'ord_1'",
          },
          "missing-blob": {
            steps: [
              { effect: "place", input: { file: "effects/missing.pdf" }, expect: "has(result.failed)" },
            ],
          },
        },
      }),
    },
    async (dir) => {
      const happy = await checkApp(dir, { only: "happy", seed: 1, mechaDir });
      assert.deepEqual(happy.findings, []);
      assert.equal(happy.scenarios[0].steps, 4);

      const missing = await checkApp(dir, { only: "missing-blob", seed: 1, mechaDir });
      assert.deepEqual(missing.findings, []);
    },
  );
});

Deno.test("check-effects rejects unexercised ensures, honors string/CI seeds, and uses Airlock body encoding", async () => {
  const simCode = `
    export function createLocalSimulator() {
      return {
        async fetch(req) {
          const url = new URL(req.url);
          const contentType = req.headers.get("content-type") ?? "";
          if (url.pathname === "/upload") {
            const bytes = new Uint8Array(await req.arrayBuffer());
            const text = new TextDecoder().decode(bytes);
            return Response.json({ contentType, text });
          }
          if (url.pathname === "/form") {
            return Response.json({ contentType, text: await req.text() });
          }
          return new Response("not found", { status: 404 });
        },
      };
    }
  `;
  const echoHandler = `
    export async function issue(input, sink) {
      const res = await sink.fetch(input.path, { method: "POST", body: input.body });
      return { done: res.body };
    }
  `;
  await withTempApp(
    {
      "sim.ts": simCode,
      "effects/unexercised.js": `export async function issue(input) { if (input.bad) throw new Error("bad input"); return { done: {} }; }`,
      "effects/upload.js": echoHandler,
      "effects/form.js": echoHandler,
      ".pronto/check-inputs.json": JSON.stringify({
        ...baseInputs,
        bridges: { sim: { simulatorSrc: "sim.ts", port: 8081 } },
        effectBridges: { upload: "sim", form: "sim" },
        effects: {
          unexercised: {
            ensures: {
              "has done": "has(result.done)",
            },
            examples: [
              { input: { bad: true }, throws: "bad" },
            ],
          },
          upload: {
            sink: { contentType: "multipart/form-data" },
            examples: [
              {
                input: {
                  path: "/upload",
                  body: [
                    { name: "kind", value: "card" },
                    { name: "doc", filename: "a.bin", type: "application/octet-stream", blob: "b1" },
                  ],
                },
                blobs: { b1: "AQID" },
                expect: "result.done.contentType.startsWith('multipart/form-data; boundary=') && result.done.text.contains('filename=\"a.bin\"')",
              },
            ],
          },
          form: {
            sink: { contentType: "application/x-www-form-urlencoded" },
            examples: [
              { input: { path: "/form", body: "a=1&b=2" }, expect: "result.done.text == 'a=1&b=2'" },
              { input: { path: "/form", body: { a: 1 } }, throws: "encoded string" },
            ],
          },
        },
      }),
    },
    async (dir) => {
      const unexercised = await checkApp(dir, { only: "unexercised", seed: 1, mechaDir });
      assert.equal(unexercised.findings.length, 1);
      assert.match(unexercised.findings[0].message, /without any non-throwing example/);

      const upload = await checkApp(dir, { only: "upload", seed: 1, mechaDir });
      assert.deepEqual(upload.findings, []);

      const form = await checkApp(dir, { only: "form", seed: 1, mechaDir });
      assert.deepEqual(form.findings, []);

      const prevBattery = Deno.env.get("BATTERY_SEED");
      const prevSha = Deno.env.get("GITHUB_SHA");
      try {
        Deno.env.set("BATTERY_SEED", "seed-alpha");
        Deno.env.delete("GITHUB_SHA");
        const r1 = await checkApp(dir, { only: "upload", mechaDir });
        const r2 = await checkApp(dir, { only: "upload", mechaDir });
        assert.equal(r1.seed, "seed-alpha");
        assert.equal(r1.seed, r2.seed);
        assert.equal(r1.fcSeed, r2.fcSeed);

        Deno.env.set("BATTERY_SEED", "seed-beta");
        const r3 = await checkApp(dir, { only: "upload", mechaDir });
        assert.notEqual(r1.seed, r3.seed);
        assert.notEqual(r1.fcSeed, r3.fcSeed);

        Deno.env.delete("BATTERY_SEED");
        Deno.env.set("GITHUB_SHA", "deadbeef1234");
        const r4 = await checkApp(dir, { only: "upload", mechaDir });
        const r5 = await checkApp(dir, { only: "upload", mechaDir });
        const replayed = await checkApp(dir, { only: "upload", seed: r4.seed, mechaDir });
        assert.equal(r4.seed, r5.seed);
        assert.equal(r4.fcSeed, r5.fcSeed);
        assert.equal(replayed.fcSeed, r4.fcSeed);
      } finally {
        if (prevBattery === undefined) Deno.env.delete("BATTERY_SEED");
        else Deno.env.set("BATTERY_SEED", prevBattery);
        if (prevSha === undefined) Deno.env.delete("GITHUB_SHA");
        else Deno.env.set("GITHUB_SHA", prevSha);
      }
    },
  );
});

Deno.test("check-effects enforces airlock sink validation, evaluates expect with throws, and rejects unmatched --only", async () => {
  const simCode = `
    export function createLocalSimulator() {
      return {
        async fetch() {
          return Response.json({ ok: true });
        },
      };
    }
  `;
  const throwingCaller = `
    export async function issue(input, sink) {
      if (input.callFirst) {
        await sink.fetch("/v1/ping", { method: "POST", body: { ok: true } });
      }
      throw new Error("declined");
    }
  `;
  await withTempApp(
    {
      "sim.ts": simCode,
      "effects/bad_get.js": `export async function issue(_i, sink) { return { done: await sink.fetch("/ok", { method: "GET", body: { x: 1 } }) }; }`,
      "effects/bad_header.js": `export async function issue(_i, sink) { return { done: await sink.fetch("/ok", { method: "POST", headers: { Authorization: "Bearer nope" }, body: {} }) }; }`,
      "effects/bad_path.js": `export async function issue(_i, sink) { return { done: await sink.fetch("/../secret", { method: "POST", body: {} }) }; }`,
      "effects/throw_calls.js": throwingCaller,
      ".pronto/check-inputs.json": JSON.stringify({
        ...baseInputs,
        bridges: { sim: { simulatorSrc: "sim.ts" } },
        effectBridges: { bad_header: "sim", throw_calls: "sim" },
        effects: {
          bad_get: { examples: [{ input: {}, answers: [{ status: 200, body: {} }] }] },
          bad_header: {
            sink: { credential: { header: "Authorization", scheme: "Bearer", secret: "API_TOKEN" } },
            examples: [{ input: {}, secrets: { API_TOKEN: "tok" } }],
          },
          bad_path: { examples: [{ input: {}, answers: [{ status: 200, body: {} }] }] },
          throw_calls: {
            examples: [
              { input: { callFirst: false }, throws: "declined", expect: 'size(calls) == 0 && thrown == "declined"' },
              { input: { callFirst: true }, throws: "declined", expect: "size(calls) == 0" },
            ],
          },
        },
        effectScenarios: {
          scenario_throw_check: {
            steps: [
              {
                effect: "throw_calls",
                input: { callFirst: true },
                throws: "declined",
                expect: "size(calls) == 0",
              },
            ],
          },
        },
      }),
    },
    async (dir) => {
      const badGet = await checkApp(dir, { only: "bad_get", seed: 1, mechaDir });
      assert.equal(badGet.findings.length, 1);
      assert.match(badGet.findings[0].message, /takes no body/);

      const badHeader = await checkApp(dir, { only: "bad_header", seed: 1, mechaDir });
      assert.equal(badHeader.findings.length, 1);
      assert.match(badHeader.findings[0].message, /sink header/);

      const badPath = await checkApp(dir, { only: "bad_path", seed: 1, mechaDir });
      assert.equal(badPath.findings.length, 1);
      assert.match(badPath.findings[0].message, /sink path/);

      const throwCalls = await checkApp(dir, { only: "throw_calls", seed: 1, mechaDir });
      assert.equal(throwCalls.findings.length, 1);
      assert.match(throwCalls.findings[0].message, /example 1: expect "size\(calls\) == 0" was false/);

      const scenarioThrow = await checkApp(dir, { only: "scenario_throw_check", seed: 1, mechaDir });
      assert.equal(scenarioThrow.findings.length, 1);
      assert.match(scenarioThrow.findings[0].message, /step 0 \(throw_calls\): expect "size\(calls\) == 0" was false/);

      assert.equal(await run([dir, "--mecha", mechaDir, "--only", "nonexistent", "--seed", "1"]), 1);
    },
  );
});
