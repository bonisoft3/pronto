// `sayt rill@cloudflare` against an Iceberg REST catalog standing in for
// Basin's (apache/iceberg-rest-fixture, its warehouse a local directory),
// reached through a proxy that records every request. Regression rationale:
// an operator opening Rill over production reads only, so
// the catalog sees no request but GET and HEAD and the warehouse's files are
// exactly as they were, and Rill opens the local copy read-only. Here the
// warehouse is a directory any process could write; on R2 the token's
// Workers R2 Storage Bucket Item Read refuses a storage write. DuckDB 1.5.6's
// iceberg_to_ducklake refuses a DuckLake 1.0 catalog ("only support version
// 0.4"), and would leave the files on R2 where Rill holds no key, so the
// command copies rows; a second run replaces that copy once it is whole, and a
// failed one leaves the last.
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import * as path from "node:path";
import { cue, paymentProgram } from "../effects-fixtures.ts";
import { copyEvents } from "./rill-cloudflare.ts";

const FIXTURE = "apache/iceberg-rest-fixture:1.10.0@sha256:df2e9dd421928b7aab01557678ce8e2bb73064d0e253baebd72adad3439ffc2e";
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
    project: {for p, f in out if p =~ "^rill/" {(p): f}}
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

/** Every file under the warehouse, with its size and modification time. */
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

// The test's own DuckDB extensions, apart from the command's and the operator's.
const testExtensions = await Deno.makeTempDir();

const event = (n: number, received: number) =>
  `('00000000-0000-4000-8000-${String(n).padStart(12, "0")}', '${n % 2 ? "track" : "page"}', '${n % 2 ? "deck_created" : "page:/decks"}', 'guest-1', ${n % 2 ? "'person-1'" : "NULL"}, TIMESTAMPTZ '2026-11-27 12:00:00+00', '{"n":${n}}', TIMESTAMPTZ '2026-11-27 12:00:0${received}+00')`;

const local = async (lake: string, sql: string) =>
  JSON.parse(await must(run("duckdb", ["-json", "-c", `SET extension_directory = '${testExtensions}'; INSTALL ducklake; LOAD ducklake; ATTACH 'ducklake:${lake}/catalog.ducklake' AS lake (DATA_PATH '${lake}/data/', READ_ONLY); ${sql}`])) || "[]");

Deno.test({ name: "rill@cloudflare copies Basin's events into a local DuckLake, writes nothing to the catalog, and runs Rill over the copy", sanitizeOps: false, sanitizeResources: false, fn: async (t) => {
  const tag = crypto.randomUUID().slice(0, 8);
  const fixture = `rill-cloudflare-iceberg-${tag}`;
  const tmp = await Deno.realPath(await Deno.makeTempDir());
  const warehouse = path.join(tmp, "warehouse"), app = path.join(tmp, "app");
  await Deno.mkdir(warehouse);
  await appTree(app, await emitted());
  const requests: string[] = [];
  let proxy: Deno.HttpServer | undefined;
  let command: Deno.ChildProcess | undefined;
  let exited: Deno.CommandStatus | undefined;
  try {
    // The warehouse at the same path inside and out, so the files the catalog
    // names are the ones DuckDB reads here. The catalog runs as this process's
    // user: on Linux the image's own user cannot write a directory this process
    // made, and the seed's commit answers 500. Java's Unix login names that
    // user from /etc/passwd and fails on a uid it lacks, so the user is given one.
    const passwd = path.join(tmp, "passwd");
    await Deno.writeTextFile(passwd, `iceberg:x:${Deno.uid()}:${Deno.gid()}::/tmp:/sbin/nologin\n`);
    await must(run("docker", ["run", "-d", "--rm", "--name", fixture, "--user", `${Deno.uid()}:${Deno.gid()}`, "-v", `${passwd}:/etc/passwd:ro`, "-p", "127.0.0.1::8181", "-v", `${warehouse}:${warehouse}`, "-e", `CATALOG_WAREHOUSE=${warehouse}`, FIXTURE]));
    const catalog = `http://127.0.0.1:${(await must(run("docker", ["port", fixture, "8181"]))).split(":").pop()}`;
    for (let i = 0; !(await fetch(`${catalog}/v1/config`).then((r) => r.body?.cancel().then(() => r.ok)).catch(() => false)); i++) {
      if (i > 120) throw new Error(`the Iceberg fixture did not start:\n${(await run("docker", ["logs", fixture])).err}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    // Basin's table: its stream's types, the JSON as a string; one event delivered twice.
    const seed = (sql: string) =>
      must(run("duckdb", ["-bail"], `SET extension_directory = '${testExtensions}'; INSTALL iceberg; INSTALL httpfs; LOAD iceberg; LOAD httpfs; CREATE SECRET (TYPE ICEBERG, TOKEN 'pipeline'); ATTACH 'warehouse' AS basin (TYPE ICEBERG, ENDPOINT '${catalog}'); ${sql}`));
    await seed(`CREATE SCHEMA basin.lake;
      CREATE TABLE basin.lake.events (message_id VARCHAR, type VARCHAR, name VARCHAR, anonymous_id VARCHAR, user_id VARCHAR, "at" TIMESTAMPTZ, properties VARCHAR, received_at TIMESTAMPTZ);
      INSERT INTO basin.lake.events VALUES ${event(1, 1)}, ${event(2, 1)}, ${event(1, 2)};`);

    const proxyPort = freePort();
    proxy = Deno.serve({ hostname: "127.0.0.1", port: proxyPort, onListen: () => {} }, async (req) => {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname} ${req.headers.get("authorization")}`);
      const res = await fetch(`${catalog}${url.pathname}${url.search}`, { method: req.method, headers: req.headers, body: req.body });
      // fetch decoded the body, so its encoding and length no longer hold.
      const headers = new Headers(res.headers);
      headers.delete("content-encoding");
      headers.delete("content-length");
      return new Response(res.body, { status: res.status, headers });
    });
    const operator = { endpoint: `http://127.0.0.1:${proxyPort}`, warehouse: "warehouse", token: "operator-token", columns: EVENTS_COLUMNS };
    const dir = path.join(app, ".pronto/development/rill-cloudflare");
    const current = path.join(dir, "current");
    // The warehouse's whole file set, taken after any seed and just before the
    // command reads it, is the same set after.
    const untouched = async <T>(read: () => Promise<T>): Promise<T> => {
      const before = await files(warehouse);
      const result = await read();
      assertEquals(await files(warehouse), before);
      return result;
    };

    await t.step("the copy holds Basin's rows, typed as the writer's lake.events", async () => {
      const { lake, events } = await untouched(() => copyEvents(dir, operator));
      assertEquals(events, 3);
      assertEquals(await Deno.realPath(current), lake);
      const rows = await local(await Deno.realPath(current), `SELECT message_id, name, user_id, properties->>'n' AS n, typeof(properties) AS json FROM lake.events ORDER BY message_id, received_at`);
      assertEquals(rows.map((r: Record<string, unknown>) => [r.message_id, r.name, r.user_id, r.n, r.json]), [
        ["00000000-0000-4000-8000-000000000001", "deck_created", "person-1", "1", "JSON"],
        ["00000000-0000-4000-8000-000000000001", "deck_created", "person-1", "1", "JSON"],
        ["00000000-0000-4000-8000-000000000002", "page:/decks", null, "2", "JSON"],
      ]);
      // Parquet on this machine, and no WAL beside the catalog Rill opens read-only.
      assertEquals((await files(lake)).filter((f) => f.includes(".parquet")).length > 0, true);
      assertEquals((await files(lake)).filter((f) => f.includes(".wal")), []);
      // The extensions the copy loaded are its own, beside it.
      assertEquals((await files(path.join(dir, "extensions"))).some((f) => f.includes("/iceberg.duckdb_extension ")), true);
    });

    await t.step("a failed run leaves the last copy, and its error never shows the token", async () => {
      const last = await Deno.realPath(current);
      // The warehouse name is echoed in DuckDB's error, so naming it the token
      // puts the token where a careless error would show it.
      const failed = await copyEvents(dir, { ...operator, endpoint: "http://127.0.0.1:1", warehouse: "s3cr3t-token", token: "s3cr3t-token" }).then(() => undefined, (e: Error) => e);
      assertEquals(failed instanceof Error, true);
      assertStringIncludes(failed!.message, "<BASIN_READ_TOKEN>");
      assertEquals(failed!.message.includes("s3cr3t"), false, failed!.message);
      assertEquals(await Deno.realPath(current), last);
      assertEquals((await Array.fromAsync(Deno.readDir(path.join(dir, "runs")))).map((e) => path.join(dir, "runs", e.name)), [last]);
      assertEquals((await local(await Deno.realPath(current), "SELECT count(*) AS n FROM lake.events"))[0].n, 3);
    });

    await t.step("a second run replaces the copy with what Basin holds now", async () => {
      const last = await Deno.realPath(current);
      await seed(`INSERT INTO basin.lake.events VALUES ${event(3, 3)};`);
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
      const before = await files(warehouse);
      command = new Deno.Command("deno", {
        args: ["run", "-A", "--config", new URL("deno.json", import.meta.url).pathname, new URL("rill-cloudflare.ts", import.meta.url).pathname,
          app, "--mecha", MECHA, "--name", "emit", "--catalog", operator.endpoint, "--warehouse", operator.warehouse, "--port", String(port)],
        env: { BASIN_READ_TOKEN: operator.token },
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
      assertEquals(await files(warehouse), before);
    });

    await t.step("the catalog saw reads alone, under the operator's token", () => {
      assertEquals(requests.filter((r) => !/^(GET|HEAD) /.test(r)), []);
      assertEquals(requests.some((r) => r.startsWith("GET /v1/namespaces/lake/tables/events ")), true, requests.join("\n"));
      assertEquals(requests.every((r) => r.endsWith(" Bearer operator-token")), true, requests.join("\n"));
    });
  } finally {
    if (command && !exited) command.kill();
    await command?.status;
    await run("docker", ["rm", "-f", "emit-rill-cloudflare", fixture]);
    await run("docker", ["rmi", "emit-rill:cloudflare"]);
    await proxy?.shutdown();
    await Deno.remove(tmp, { recursive: true });
    await Deno.remove(testExtensions, { recursive: true });
  }
} });
