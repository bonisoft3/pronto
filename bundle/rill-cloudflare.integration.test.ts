// The copy `sayt rill@cloudflare` opens, against a local S3 standing in for R2
// (MinIO), its bucket seeded with Parquet files in the layout Basin's R2 sink
// writes (edge-events.ts: `events/year=…/month=…/day=…/<uuid>.parquet`).
// Regression rationale: an operator opening Rill over production reads only,
// so the key here, as on R2, may list and read the bucket and nothing else,
// and its objects are exactly as they were. A second run replaces the copy
// once it is whole, and a failed one leaves the last.
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import * as path from "node:path";
import { copyEvents } from "./rill-cloudflare.ts";

// MinIO's own images left Docker Hub; Bitnami's legacy build of its 2025-07-23 release stays.
const FIXTURE = "bitnamilegacy/minio:2025.7.23-debian-12-r5@sha256:6dabb4a2088c9a79908de3bc05f4586c23ad2182c8908e7e3acbf61c1467fb20";
const MECHA = new URL("../../../libraries/mecha/", import.meta.url).pathname;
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

// The test's own DuckDB extensions, apart from the copy's and the operator's.
const testExtensions = await Deno.makeTempDir();

/** An event as Basin's stream holds it: `at` and `received_at` its timestamps, `properties` JSON text. */
const event = (n: number, received: number) =>
  `('00000000-0000-4000-8000-${String(n).padStart(12, "0")}', '${n % 2 ? "track" : "page"}', '${n % 2 ? "deck_created" : "page:/decks"}', 'guest-1', ${n % 2 ? "'person-1'" : "NULL"}, TIMESTAMPTZ '2026-11-27 12:00:00+00', '{"n":${n}}', TIMESTAMPTZ '2026-11-27 12:00:0${received}+00')`;
const COLUMNS = "message_id, type, name, anonymous_id, user_id, \"at\", properties, received_at";

const local = async (lake: string, sql: string) =>
  JSON.parse(await must(run("duckdb", ["-json", "-c", `SET extension_directory = '${testExtensions}'; INSTALL ducklake; LOAD ducklake; ATTACH 'ducklake:${lake}/catalog.ducklake' AS lake (DATA_PATH '${lake}/data/', READ_ONLY); ${sql}`])) || "[]");

Deno.test({ name: "rill@cloudflare copies the sink's Parquet into a local DuckLake and writes nothing to the bucket", sanitizeOps: false, sanitizeResources: false, fn: async (t) => {
  const tag = crypto.randomUUID().slice(0, 8);
  const fixture = `rill-cloudflare-s3-${tag}`;
  const tmp = await Deno.realPath(await Deno.makeTempDir());
  try {
    // The server itself: the image's entrypoint answers from a temporary one
    // first, then stops it under whatever upload has begun.
    await must(run("docker", ["run", "-d", "--rm", "--name", fixture, "-p", "127.0.0.1::9000", "-e", "MINIO_ROOT_USER=root-user", "-e", "MINIO_ROOT_PASSWORD=root-password", "--entrypoint", "minio", FIXTURE, "server", "/bitnami/minio/data"]));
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

    const operator = { endpoint: `http://127.0.0.1:${s3}`, bucket: "emit-events", prefix: "events", keyId: "operator-key", secret: "operator-secret", columns: EVENTS_COLUMNS };
    const dir = path.join(tmp, "rill-cloudflare");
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
  } finally {
    await run("docker", ["rm", "-f", fixture]);
    await Deno.remove(tmp, { recursive: true });
    await Deno.remove(testExtensions, { recursive: true });
  }
} });
