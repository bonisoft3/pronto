// `sayt rill@cloudflare` against a local S3 standing in for R2 (MinIO), its
// bucket seeded with Parquet files in the layout Basin's R2 sink writes
// (edge-events.ts: `events/year=…/month=…/day=…/<uuid>.parquet`), reached
// through a proxy that records every request. Regression rationale: an
// operator opening Rill over production reads only, so the bucket sees no
// request but GET and HEAD, its objects are exactly as they were, and Rill
// opens the local copy read-only. The operator's key here, as on R2, may list
// and read the bucket and nothing else. A second run replaces the copy once
// it is whole, and a failed one leaves the last.
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import * as path from "node:path";
import { cue, paymentProgram } from "../effects-fixtures.ts";
import { copyEvents } from "./rill-cloudflare.ts";

// MinIO's own images left Docker Hub; Bitnami's legacy build of its 2025-07-23 release stays.
const FIXTURE = "bitnamilegacy/minio:2025.7.23-debian-12-r5@sha256:6dabb4a2088c9a79908de3bc05f4586c23ad2182c8908e7e3acbf61c1467fb20";
const MECHA = new URL("../../../libraries/mecha/", import.meta.url).pathname;
const SYNTAX = (await Deno.readTextFile(new URL("../../bayt/core/gen_compose.cue", import.meta.url))).match(/#buildkitSyntax: "([^"]+)"/)?.[1];
if (!SYNTAX) throw new Error("bayt pins no BUILDKIT_SYNTAX");
const { EVENTS_COLUMNS } = await import(path.join(MECHA, "services/lake/event.ts"));

async function run(cmd: string, args: string[], stdin?: string) {
  const child = new Deno.Command(cmd, { args, stdin: stdin === undefined ? "null" : "piped", stdout: "piped", stderr: "piped" }).spawn();
  if (stdin !== undefined) {
    const writer = child.stdin.getWriter();
    await writer.write(new TextEncoder().encode(stdin));
    await writer.close();
  }
  const res = await child.output();
  return { ok: res.success, out: new TextDecoder().decode(res.stdout).trim(), err: new TextDecoder().decode(res.stderr) };
}
const must = async (r: Promise<{ ok: boolean; out: string; err: string }>) => {
  const done = await r;
  if (!done.ok) throw new Error(done.err || done.out);
  return done.out;
};
const freePort = () => {
  const l = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const { port } = l.addr as Deno.NetAddr;
  l.close();
  return port;
};

const program = () =>
  paymentProgram()
    .replace("ir: sha256: \"\"", `ir: sha256: ""\n    events: {}\n    funnels: decks: {steps: [{event: "page:/decks"}, {event: "deck_created"}], window: "1 hours"}`)
    .replace("capabilities: {hatches: {},", "capabilities: {auth: {required: false, service: \"/auth\"}, hatches: {},");

type Emitted = {
  rill: { from: string; add: { url: string; checksum: string; dest: string }[]; copy: { srcs: string[]; dst: string }[]; epilogue: string[]; user: string; do: string };
  project: Record<string, { text?: string; data?: unknown }>;
};
async function emitted(): Promise<Emitted> {
  const res = await cue(["export", "-", "-e", `{
    rill: {
      let r = _cluster.surface.targets.rill
      from: r.dockerfile.from.name
      add: [for a in r.dockerfile.add {url: a.url, checksum: a.checksum, dest: a.dest}]
      copy: [for c in r.dockerfile.copy {srcs: c.srcs, dst: c.dst}]
      epilogue: r.dockerfile.epilogue
      user: r.dockerfile.user
      do: r.entrypoint.do
    }
    project: {for p, f in out if p =~ "^[.]pronto/rill/" {(p): f}}
  }`, "--out", "json"], program());
  if (!res.success) throw new Error(res.stderr);
  return JSON.parse(res.stdout);
}

/** An app tree as generate leaves it, as far as the command reads it: the
 * Rill project, the rill target's Dockerfile and its compose service, and
 * the git-ignored development directory. */
async function appTree(app: string, out: Emitted) {
  for (const [p, file] of Object.entries(out.project)) {
    await Deno.mkdir(path.join(app, path.dirname(p)), { recursive: true });
    await Deno.writeTextFile(path.join(app, p), file.text ?? JSON.stringify(file.data));
  }
  const r = out.rill;
  await Deno.mkdir(path.join(app, ".bayt"), { recursive: true });
  await Deno.writeTextFile(path.join(app, ".bayt/Dockerfile.rill"), [
    `FROM ${r.from} AS rill`,
    ...r.add.map((a) => `ADD --checksum=${a.checksum} ${a.url} ${a.dest}`),
    ...r.copy.map((c) => `COPY ${c.srcs.join(" ")} ${c.dst}`),
    `ENTRYPOINT ${JSON.stringify(["sh", "-c", r.do])}`,
    ...r.epilogue,
    `USER ${r.user}`,
  ].join("\n") + "\n");
  // A structured file as JSON, which is YAML.
  await Deno.writeTextFile(path.join(app, ".bayt/compose.rill.yaml"), JSON.stringify({
    services: {
      "emit-rill": { build: { context: "..", dockerfile: ".bayt/Dockerfile.rill", target: "rill", args: { BUILDKIT_SYNTAX: SYNTAX } }, platform: "linux/amd64" },
      "emit-rill_bayt": { build: { context: "..", dockerfile: ".bayt/Dockerfile.rill", target: "rill_bayt" } },
    },
  }));
  await Deno.mkdir(path.join(app, ".pronto/development"), { recursive: true });
  await Deno.writeTextFile(path.join(app, ".pronto/development/.gitignore"), "*\n");
}

/** Every file under `dir`, with its size and modification time. */
async function files(dir: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (d: string) => {
    for await (const e of Deno.readDir(d)) {
      const p = path.join(d, e.name);
      if (e.isDirectory) await walk(p);
      else {
        const s = await Deno.stat(p);
        found.push(`${p} ${s.size} ${s.mtime?.getTime()}`);
      }
    }
  };
  await walk(dir);
  return found.sort();
}

/** A TCP proxy to `port` that records each HTTP request's line, decoded, and
 * the access key its signature names. A forwarding HTTP proxy would change
 * the Host header that SigV4 signs. */
function recordingProxy(port: number, requests: string[]) {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const closed = (e: unknown) => {
    if (!(e instanceof Deno.errors.BadResource || e instanceof Deno.errors.ConnectionReset || e instanceof Deno.errors.BrokenPipe || e instanceof Deno.errors.Interrupted)) throw e;
  };
  const relay = async (client: Deno.TcpConn) => {
    const server = await Deno.connect({ hostname: "127.0.0.1", port });
    const back = server.readable.pipeTo(client.writable).catch(closed);
    const writer = server.writable.getWriter();
    let held = new Uint8Array(0);
    let body = 0;
    for await (const chunk of client.readable) {
      await writer.write(chunk);
      const joined = new Uint8Array(held.length + chunk.length);
      joined.set(held);
      joined.set(chunk, held.length);
      held = joined;
      for (;;) {
        if (body) {
          const n = Math.min(body, held.length);
          held = held.subarray(n);
          body -= n;
          if (body) break;
        }
        const head = new TextDecoder().decode(held);
        const end = head.indexOf("\r\n\r\n");
        if (end < 0) break;
        const lines = head.slice(0, end).split("\r\n");
        const header = (name: string) => lines.find((l) => l.toLowerCase().startsWith(`${name}:`))?.slice(name.length + 1).trim();
        requests.push(`${decodeURIComponent(lines[0])} ${/Credential=([^/]+)\//.exec(header("authorization") ?? "")?.[1]}`);
        held = held.subarray(new TextEncoder().encode(head.slice(0, end + 4)).length);
        body = Number(header("content-length") ?? 0);
      }
    }
    await writer.close().catch(closed);
    await back;
  };
  const served = (async () => {
    const relays: Promise<void>[] = [];
    for await (const conn of listener) relays.push(relay(conn).catch(closed));
    await Promise.all(relays);
  })().catch(closed);
  return { port: (listener.addr as Deno.NetAddr).port, close: async () => { listener.close(); await served; } };
}

// The test's own DuckDB extensions, apart from the command's and the operator's.
const testExtensions = await Deno.makeTempDir();

/** An event as Basin's stream holds it: `at` and `received_at` its timestamps, `properties` JSON text. */
const event = (n: number, received: number) =>
  `('00000000-0000-4000-8000-${String(n).padStart(12, "0")}', '${n % 2 ? "track" : "page"}', '${n % 2 ? "deck_created" : "page:/decks"}', 'guest-1', ${n % 2 ? "'person-1'" : "NULL"}, TIMESTAMPTZ '2026-11-27 12:00:00+00', '{"n":${n}}', TIMESTAMPTZ '2026-11-27 12:00:0${received}+00')`;
const COLUMNS = "message_id, type, name, anonymous_id, user_id, \"at\", properties, received_at";

const local = async (lake: string, sql: string) =>
  JSON.parse(await must(run("duckdb", ["-json", "-c", `SET extension_directory = '${testExtensions}'; INSTALL ducklake; LOAD ducklake; ATTACH 'ducklake:${lake}/catalog.ducklake' AS lake (DATA_PATH '${lake}/data/', READ_ONLY); ${sql}`])) || "[]");

Deno.test({ name: "rill@cloudflare copies the sink's Parquet into a local DuckLake, writes nothing to the bucket, and runs Rill over the copy", sanitizeOps: false, sanitizeResources: false, fn: async (t) => {
  const tag = crypto.randomUUID().slice(0, 8);
  const fixture = `rill-cloudflare-s3-${tag}`;
  const tmp = await Deno.realPath(await Deno.makeTempDir());
  const app = path.join(tmp, "app");
  await appTree(app, await emitted());
  const requests: string[] = [];
  let proxy: { port: number; close: () => Promise<void> } | undefined;
  let command: Deno.ChildProcess | undefined;
  let exited: Deno.CommandStatus | undefined;
  try {
    await must(run("docker", ["run", "-d", "--rm", "--name", fixture, "-p", "127.0.0.1::9000", "-e", "MINIO_ROOT_USER=root-user", "-e", "MINIO_ROOT_PASSWORD=root-password", FIXTURE]));
    const s3 = Number((await must(run("docker", ["port", fixture, "9000"]))).split(":").pop());
    for (let i = 0; !(await fetch(`http://127.0.0.1:${s3}/minio/health/ready`).then((r) => r.body?.cancel().then(() => r.ok)).catch(() => false)); i++) {
      if (i > 120) throw new Error(`MinIO did not start:\n${(await run("docker", ["logs", fixture])).err}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    // The operator's key lists and reads the events bucket, as an R2 token
    // with Object Read on it alone does.
    const mc = (...args: string[]) => must(run("docker", ["exec", "-i", fixture, "mc", ...args]));
    await mc("alias", "set", "local", "http://127.0.0.1:9000", "root-user", "root-password");
    await mc("mb", "local/emit-events");
    await mc("admin", "user", "add", "local", "operator-key", "operator-secret");
    await must(run("docker", ["exec", "-i", fixture, "sh", "-c", "cat > /tmp/read.json"], JSON.stringify({
      Version: "2012-10-17",
      Statement: [
        { Effect: "Allow", Action: ["s3:ListBucket"], Resource: ["arn:aws:s3:::emit-events"] },
        { Effect: "Allow", Action: ["s3:GetObject"], Resource: ["arn:aws:s3:::emit-events/*"] },
      ],
    })));
    await mc("admin", "policy", "create", "local", "events-read", "/tmp/read.json");
    await mc("admin", "policy", "attach", "local", "events-read", "--user", "operator-key");

    // A file as the sink writes one, under the day it was received. One holds
    // its timestamps without a zone, which the copy reads as UTC; one event is
    // delivered twice.
    const seed = (day: string, select: string) =>
      must(run("duckdb", ["-bail"], `SET extension_directory = '${testExtensions}'; INSTALL httpfs; LOAD httpfs;
        CREATE SECRET (TYPE S3, KEY_ID 'root-user', SECRET 'root-password', REGION 'auto', ENDPOINT '127.0.0.1:${s3}', URL_STYLE 'path', USE_SSL false);
        COPY (${select}) TO 's3://emit-events/events/year=2026/month=11/day=${day}/${crypto.randomUUID()}.parquet' (FORMAT parquet, COMPRESSION zstd);`));
    await seed("27", `SELECT * FROM (VALUES ${event(1, 1)}, ${event(2, 1)}) AS e(${COLUMNS})`);
    await seed("28", `SELECT message_id, type, name, anonymous_id, user_id, CAST("at" AT TIME ZONE 'UTC' AS TIMESTAMP) AS "at", properties::JSON AS properties, CAST(received_at AT TIME ZONE 'UTC' AS TIMESTAMP) AS received_at FROM (VALUES ${event(1, 2)}) AS e(${COLUMNS})`);

    proxy = recordingProxy(s3, requests);
    const operator = { endpoint: `http://127.0.0.1:${proxy.port}`, bucket: "emit-events", prefix: "events", keyId: "operator-key", secret: "operator-secret", columns: EVENTS_COLUMNS };
    const dir = path.join(app, ".pronto/development/rill-cloudflare");
    const current = path.join(dir, "current");
    // Every object MinIO holds, with its size and modification time, apart
    // from its own bookkeeping.
    const objects = async () => (await must(run("docker", ["exec", fixture, "find", "/bitnami/minio/data", "-type", "f", "-not", "-path", "*/.minio.sys/*", "-printf", "%p %s %T@\\n"]))).split("\n").sort();
    // The bucket's whole object set, taken after any seed and just before the
    // command reads it, is the same set after.
    const untouched = async <T>(read: () => Promise<T>): Promise<T> => {
      const before = await objects();
      const result = await read();
      assertEquals(await objects(), before);
      return result;
    };

    await t.step("the copy holds the sink's rows, typed as the writer's lake.events", async () => {
      const { lake, events } = await untouched(() => copyEvents(dir, operator));
      assertEquals(events, 3);
      assertEquals(await Deno.realPath(current), lake);
      const rows = await local(await Deno.realPath(current), `SELECT message_id, name, user_id, properties->>'n' AS n, typeof(properties) AS json, typeof("at") AS at_type, epoch_ms("at") AS at, epoch_ms(received_at) AS received FROM lake.events ORDER BY message_id, received_at`);
      const noon = Date.UTC(2026, 10, 27, 12);
      assertEquals(rows.map((r: Record<string, unknown>) => [r.message_id, r.name, r.user_id, r.n, r.json, r.at_type, r.at, r.received]), [
        ["00000000-0000-4000-8000-000000000001", "deck_created", "person-1", "1", "JSON", "TIMESTAMP WITH TIME ZONE", noon, noon + 1000],
        ["00000000-0000-4000-8000-000000000001", "deck_created", "person-1", "1", "JSON", "TIMESTAMP WITH TIME ZONE", noon, noon + 2000],
        ["00000000-0000-4000-8000-000000000002", "page:/decks", null, "2", "JSON", "TIMESTAMP WITH TIME ZONE", noon, noon + 1000],
      ]);
      // Parquet on this machine, and no WAL beside the catalog Rill opens read-only.
      assertEquals((await files(lake)).filter((f) => f.includes(".parquet")).length > 0, true);
      assertEquals((await files(lake)).filter((f) => f.includes(".wal")), []);
      // The extensions the copy loaded are its own, beside it.
      assertEquals((await files(path.join(dir, "extensions"))).some((f) => f.includes("/httpfs.duckdb_extension ")), true);
    });

    await t.step("a failed run leaves the last copy, and its error never shows the secret", async () => {
      const last = await Deno.realPath(current);
      // The bucket is echoed in DuckDB's error, so naming it the secret puts
      // the secret where a careless error would show it.
      const failed = await copyEvents(dir, { ...operator, endpoint: "http://127.0.0.1:1", bucket: "s3cr3t-key", secret: "s3cr3t-key" }).then(() => undefined, (e: Error) => e);
      assertEquals(failed instanceof Error, true);
      assertStringIncludes(failed!.message, "<BASIN_READ_SECRET_ACCESS_KEY>");
      assertEquals(failed!.message.includes("s3cr3t"), false, failed!.message);
      assertEquals(await Deno.realPath(current), last);
      assertEquals((await Array.fromAsync(Deno.readDir(path.join(dir, "runs")))).map((e) => path.join(dir, "runs", e.name)), [last]);
      assertEquals((await local(await Deno.realPath(current), "SELECT count(*) AS n FROM lake.events"))[0].n, 3);
    });

    await t.step("a second run replaces the copy with what the bucket holds now", async () => {
      const last = await Deno.realPath(current);
      await seed("28", `SELECT * FROM (VALUES ${event(3, 3)}) AS e(${COLUMNS})`);
      const { lake, events } = await untouched(() => copyEvents(dir, operator));
      assertEquals(events, 4);
      assertEquals(await Deno.realPath(current), lake);
      assertEquals((await local(await Deno.realPath(current), "SELECT count(*) AS n FROM lake.events"))[0].n, 4);
      // The last run is gone, its successor alone kept.
      assertEquals(lake === last, false);
      assertEquals((await Array.fromAsync(Deno.readDir(path.join(dir, "runs")))).map((e) => e.name), [path.basename(lake)]);
      assertEquals((await Array.fromAsync(Deno.readDir(dir))).map((e) => e.name).sort(), ["current", "extensions", "runs"]);
    });

    await t.step("the command builds the app's Rill and serves the copy on loopback, read-only", async () => {
      const port = freePort();
      const before = await objects();
      command = new Deno.Command("deno", {
        args: ["run", "-A", "--config", new URL("deno.json", import.meta.url).pathname, new URL("rill-cloudflare.ts", import.meta.url).pathname,
          app, "--mecha", MECHA, "--name", "emit", "--endpoint", operator.endpoint, "--port", String(port)],
        env: { BASIN_READ_ACCESS_KEY_ID: operator.keyId, BASIN_READ_SECRET_ACCESS_KEY: operator.secret },
        stdout: "inherit",
        stderr: "inherit",
      }).spawn();
      command.status.then((s) => exited = s);
      const api = `http://127.0.0.1:${port}`;
      for (let i = 0; !(await fetch(`${api}/v1/health`).then((r) => r.body?.cancel().then(() => r.ok)).catch(() => false)); i++) {
        if (exited) throw new Error(`the command exited ${exited.code} before Rill answered`);
        if (i > 1200) throw new Error("Rill did not answer /v1/health");
        await new Promise((r) => setTimeout(r, 500));
      }
      const query = async (sql: string) => {
        const res = await fetch(`${api}/v1/instances/default/query`, { method: "POST", body: JSON.stringify({ sql }), headers: { "content-type": "application/json" } });
        return { ok: res.ok, body: await res.json() as { data?: Record<string, unknown>[]; message?: string } };
      };
      let dedup = await query("SELECT message_id, name FROM events_dedup ORDER BY message_id");
      for (let i = 0; !dedup.ok; i++) {
        if (i > 120) throw new Error(`events_dedup never answered: ${dedup.body.message}`);
        await new Promise((r) => setTimeout(r, 500));
        dedup = await query("SELECT message_id, name FROM events_dedup ORDER BY message_id");
      }
      assertEquals(dedup.body.data?.map((x) => [x.message_id, x.name]), [
        ["00000000-0000-4000-8000-000000000001", "deck_created"],
        ["00000000-0000-4000-8000-000000000002", "page:/decks"],
        ["00000000-0000-4000-8000-000000000003", "deck_created"],
      ]);
      const resources = await (await fetch(`${api}/v1/instances/default/resources`)).json() as {
        resources: { meta: { name: { name: string }; reconcileError?: string }; projectParser?: { state: { parseErrors: unknown[] } } }[];
      };
      assertEquals(resources.resources.flatMap((x) => x.projectParser?.state.parseErrors ?? []), []);
      assertEquals(resources.resources.filter((x) => x.meta.reconcileError).map((x) => `${x.meta.name.name}: ${x.meta.reconcileError}`), []);
      const write = await query("INSERT INTO lake.events SELECT * FROM lake.events");
      assertEquals(write.ok, false);
      assertStringIncludes(write.body.message ?? "", "read-only");
      assertEquals(await objects(), before);
    });

    await t.step("the bucket saw reads alone, under the operator's key", () => {
      assertEquals(requests.filter((r) => !/^(GET|HEAD) /.test(r)), [], requests.join("\n"));
      // A listing of the sink's prefix and a read of its files.
      assertEquals(requests.some((r) => /^GET \/emit-events\/?\?.*list-type=2/.test(r)), true, requests.join("\n"));
      assertEquals(requests.some((r) => /^(GET|HEAD) \/emit-events\/events\/year=2026\/month=11\/day=2[78]\/[0-9a-f-]+\.parquet /.test(r)), true, requests.join("\n"));
      assertEquals(requests.every((r) => r.endsWith(" operator-key")), true, requests.join("\n"));
    });
  } finally {
    if (command && !exited) command.kill();
    await command?.status;
    await run("docker", ["rm", "-f", "emit-rill-cloudflare", fixture]);
    await run("docker", ["rmi", "emit-rill:cloudflare"]);
    await proxy?.close();
    await Deno.remove(tmp, { recursive: true });
    await Deno.remove(testExtensions, { recursive: true });
  }
} });
