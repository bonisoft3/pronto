// Events through what a container release runs for meta.events: the emitted
// door, Vector on the emitted config, mecha's lake writer and the `lake`
// database the migrate step's `databases` reconcile creates, and Rill on the
// emitted project. Regression rationale (Review Focus 1): a burst or a
// malformed batch is refused at the door, 413 past its 64 KB and 400 from
// Vector's decoder for anything else, so neither Vector's sink nor the writer
// ever sees it. (Review Focus 3 and 5): a batch delivered twice is two copies
// in the lake and one row in Rill's events_dedup, read from Parquet once the
// writer flushes it, and Rill cannot write the lake: not through its read-only
// attach, nor by re-attaching it read-write or reaching Postgres itself, since
// it logs in as lake_reader, whose grants are SELECT alone. An attach connector, the shape Rill's own DuckLake page shows, made
// the lake Rill's database, read-only, and Rill refused every model.
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { cue, paymentProgram } from "./effects-fixtures.ts";

const POSTGRES = "postgres:18-trixie@sha256:073e7c8b84e2197f94c8083634640ab37105effe1bc853ca4d5fbece3219b0e8";
const MECHA = new URL("../../libraries/mecha/", import.meta.url);
const cluster = await Deno.readTextFile(new URL("cluster.cue", MECHA));
const pinned = (name: string) => {
  const found = cluster.match(new RegExp(`"(${name}:[^"@]+@sha256:[0-9a-f]{64})"`))?.[1];
  if (!found) throw new Error(`cluster.cue pins no ${name} image`);
  return found;
};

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
  if (!done.ok) throw new Error(done.err);
  return done.out;
};

const program = () =>
  paymentProgram()
    .replace("ir: sha256: \"\"", `ir: sha256: ""\n    events: {}\n    funnels: decks: {steps: [{event: "page:/decks"}, {event: "deck_created"}], window: "1 hours"}`)
    .replace("capabilities: {hatches: {},", "capabilities: {auth: {required: false, service: \"/auth\"}, hatches: {},");

type Emitted = {
  door: string;
  databases: string;
  vector: string[];
  lake: Record<string, string>;
  rill: {
    from: string;
    add: { url: string; checksum: string; dest: string }[];
    copy: { srcs: string[]; dst: string }[];
    epilogue: string[];
    user: string;
    do: string;
    environment: Record<string, string>;
  };
  project: Record<string, { text?: string; data?: unknown }>;
};
async function emitted(): Promise<Emitted> {
  const res = await cue(["export", "-", "-e", `{
    door: out[".pronto/docker/Caddyfile"].text
    databases: _cluster.state.reconcile.databases
    vector: _cluster.surface.targets.vector.dockerfile.epilogue
    lake: _cluster.surface.targets.lake.compose.environment
    rill: {
      let r = _cluster.surface.targets.rill
      from: r.dockerfile.from.name
      add: [for a in r.dockerfile.add {url: a.url, checksum: a.checksum, dest: a.dest}]
      copy: [for c in r.dockerfile.copy {srcs: c.srcs, dst: c.dst}]
      epilogue: r.dockerfile.epilogue
      user: r.dockerfile.user
      do: r.entrypoint.do
      environment: r.compose.environment
    }
    project: {for p, f in out if p =~ "^[.]pronto/rill/" {(p): f}}
  }`, "--out", "json"], program());
  if (!res.success) throw new Error(res.stderr);
  return JSON.parse(res.stdout);
}

// Compose's `${VAR:-default}`, with the deployment's values where it sets one.
const substitute = (text: string, values: Record<string, string>) =>
  text.replace(/\$\{([A-Z_]+):-([^}]*)\}/g, (_, name, fallback) => values[name] ?? fallback);

const event = (n: number) => ({
  message_id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  type: n % 2 ? "track" : "page",
  name: n % 2 ? "deck_created" : "/decks",
  anonymous_id: "guest-1",
  user_id: n % 2 ? "person-1" : null,
  at: "2026-11-27T12:00:00.000-03:00",
  properties: { n },
});

Deno.test({ name: "a batch at /e lands in lake.events, and a refused one reaches neither Vector's sink nor the writer", sanitizeOps: false, sanitizeResources: false, fn: async (t) => {
  const out = await emitted();
  const tag = crypto.randomUUID().slice(0, 8);
  const image = `bayt-libraries_mecha-lake-image:events-${tag}`;
  const network = `events-${tag}`, db = `events-pg-${tag}`, lake = `events-lake-${tag}`, vector = `events-vector-${tag}`, door = `events-door-${tag}`, rill = `events-rill-${tag}`;
  const rillImage = `events-rill:${tag}`;
  const dir = await Deno.makeTempDir();
  const deployment = { POSTGRES_USER: "postgres", POSTGRES_PASSWORD: "pw", LAKE_PASSWORD: "lake-pw", LAKE_READER_PASSWORD: "reader-pw" };
  await Deno.writeTextFile(`${dir}/Caddyfile`, out.door);
  const [heredoc] = out.vector;
  await Deno.writeTextFile(`${dir}/vector.yaml`, heredoc.split("\n").slice(1, -1).join("\n") + "\n");
  const psql = (sql: string, user = "postgres", password = deployment.LAKE_PASSWORD) =>
    // The lake role through the network alias, as the writer reaches it: the
    // image trusts loopback, and only `host all all all` asks the password.
    run("docker", ["exec", "-i", "-e", `LAKE_PASSWORD=${deployment.LAKE_PASSWORD}`, "-e", `LAKE_READER_PASSWORD=${deployment.LAKE_READER_PASSWORD}`, "-e", `PGPASSWORD=${password}`, db, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1",
      ...(user === "postgres" ? [] : ["-h", "database"]), "-U", user, "-d", "postgres"], sql);
  // Detach and close DuckDB explicitly before exit; leaking the postgres/ducklake catalog into process teardown trips glibc fastbins corruption.
  const rows = async () => JSON.parse(await must(run("docker", ["exec", "-i", lake, "deno", "run", "-A", "--config", "/app/deno.json", "-"], `
    import { duckdb } from "/app/lake.ts";
    const db = await duckdb();
    const con = await db.connect();
    try {
      await con.run("LOAD postgres; LOAD ducklake");
      await con.run("ATTACH 'ducklake:postgres:" + Deno.env.get("LAKE_CATALOG") + "' AS lake (DATA_PATH '/lake/data/', READ_ONLY)");
      const r = await con.runAndReadAll('SELECT message_id, type, name, anonymous_id, user_id, properties FROM lake.events ORDER BY message_id');
      console.log(JSON.stringify(r.getRowObjectsJson()));
      await con.run("DETACH lake");
    } finally {
      con.closeSync();
      db.closeSync();
    }`))) as Record<string, unknown>[];
  try {
    await must(run("docker", ["compose", "-f", new URL(".bayt/compose.lake-image.yaml", MECHA).pathname, "build", "libraries_mecha-lake-image"]));
    await must(run("docker", ["tag", "bayt-libraries_mecha-lake-image:latest", image]));
    await must(run("docker", ["network", "create", network]));
    await must(run("docker", ["run", "-d", "--rm", "--name", db, "--network", network, "--network-alias", "database", "-e", "POSTGRES_PASSWORD=pw", POSTGRES]));
    for (let i = 0; !(await run("docker", ["exec", db, "pg_isready", "-qh", "127.0.0.1", "-U", "postgres"])).ok; i++) {
      if (i > 60) throw new Error("postgres did not start");
      await new Promise((r) => setTimeout(r, 500));
    }
    // An app table under the app's default grants, which name its API roles alone.
    await must(psql(`
      CREATE ROLE anon NOLOGIN; CREATE ROLE app_user NOLOGIN; CREATE ROLE service NOLOGIN;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO anon, app_user, service;
      CREATE TABLE public.deck (id int PRIMARY KEY);`));
    // As the migrate runner restates it on every release: outside a
    // transaction, and twice over a live database.
    for (let i = 0; i < 2; i++) await must(psql(out.databases));
    assertEquals(await must(psql("SELECT datname || ' ' || pg_get_userbyid(datdba) FROM pg_database WHERE datname = 'lake'")), "lake lake");
    // The writer's login is its password, set by the reconcile.
    const wrong = await psql("SELECT 1", "lake", "not-the-password");
    assertEquals(wrong.ok, false);
    assertStringIncludes(wrong.err, "password authentication failed");
    // The writer's login holds nothing of the app's.
    const denied = await psql("SELECT * FROM public.deck", "lake");
    assertEquals(denied.ok, false);
    assertStringIncludes(denied.err, "permission denied for table deck");

    const lakeEnv = Object.entries(out.lake).flatMap(([k, v]) => ["-e", `${k}=${substitute(v, deployment)}`]);
    await must(run("docker", ["run", "-d", "--rm", "--name", lake, "--network", network, "--network-alias", "lake", ...lakeEnv, "-v", "/lake/data", image]));
    await must(run("docker", ["run", "-d", "--rm", "--name", vector, "--network", network, "--network-alias", "vector",
      "-v", `${dir}/vector.yaml:/etc/vector/vector.yaml:ro`, pinned("timberio/vector")]));
    await must(run("docker", ["run", "-d", "--rm", "--name", door, "--network", network, "-p", "127.0.0.1::8080", "-e", "ORIGIN=http://door.example", "-e", "ELECTRIC_SECRET=unused",
      "-v", `${dir}/Caddyfile:/etc/caddy/Caddyfile:ro`, pinned("caddy"), "caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]));
    const port = (await run("docker", ["port", door, "8080"])).out.split(":").pop();
    const post = async (body: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/e`, { method: "POST", body, headers: { "content-type": "application/json" } });
      return { status: res.status, body: await res.text() };
    };
    // The writer creates lake.events once it reaches its catalog.
    const healthy = () => run("docker", ["exec", lake, "deno", "eval", "Deno.exit((await fetch('http://127.0.0.1:8700/health')).ok ? 0 : 1)"]);
    for (let i = 0; !(await healthy()).ok || (await post("{}").catch(() => ({ status: 0 }))).status !== 400; i++) {
      if (i > 240) throw new Error(`the stack did not start:\n${(await run("docker", ["logs", lake])).err}\n${(await run("docker", ["logs", vector])).err}`);
      await new Promise((r) => setTimeout(r, 500));
    }

    await t.step("a valid batch is accepted and lands, exactly the seven keys", async () => {
      const res = await post(JSON.stringify({ batch: [event(1), event(2)] }));
      assertEquals(res.status, 200, res.body);
      let landed: Record<string, unknown>[] = [];
      for (let i = 0; landed.length < 2; i++) {
        if (i > 60) throw new Error(`no rows landed:\n${(await run("docker", ["logs", vector])).err}\n${(await run("docker", ["logs", lake])).err}`);
        await new Promise((r) => setTimeout(r, 500));
        landed = await rows();
      }
      assertEquals(landed.map((r) => [r.message_id, r.type, r.name, r.user_id]), [
        [event(1).message_id, "track", "deck_created", "person-1"],
        [event(2).message_id, "page", "/decks", null],
      ]);
    });

    await t.step("a body past 64 KB is refused at the door", async () => {
      const big = JSON.stringify({ batch: [{ ...event(3), properties: { pad: "x".repeat(2 * 1024 * 1024) } }] });
      const res = await post(big);
      assertEquals(res.status, 413, res.body);
    });

    // Regression: the 413 left the rest of the body unread on a kept-alive
    // connection, and the door read it as the next request, answering 431.
    await t.step("101 events are refused, naming the bound, on the connection a 413 ended", async () => {
      const res = await post(JSON.stringify({ batch: Array.from({ length: 101 }, (_, i) => event(100 + i)) }));
      assertEquals(res.status, 400);
      assertStringIncludes(res.body, "a batch holds at most 100 events");
    });

    // Vector inflates a gzip body before its decoder runs, so a few KB on the
    // wire past the door's bound became megabytes in Vector and the lake.
    await t.step("a compressed body is refused at the door", async () => {
      const gz = new Response(new Blob([JSON.stringify({ batch: [event(6)] })]).stream().pipeThrough(new CompressionStream("gzip")));
      const res = await fetch(`http://127.0.0.1:${port}/e`, { method: "POST", body: await gz.arrayBuffer(), headers: { "content-type": "application/json", "content-encoding": "gzip" } });
      await res.body?.cancel();
      assertEquals(res.status, 415);
    });

    await t.step("a body that is not JSON is refused", async () => {
      assertEquals((await post("not json")).status, 400);
    });

    await t.step("a batch with one bad event is refused whole, naming it", async () => {
      const res = await post(JSON.stringify({ batch: [event(4), { ...event(5), context: {} }] }));
      assertEquals(res.status, 400);
      assertStringIncludes(res.body, "batch[1].context is not a field of an event");
    });

    await t.step("nothing refused reached the lake", async () => {
      // Past Vector's batch timeout, so anything it had accepted would be written.
      await new Promise((r) => setTimeout(r, 3000));
      assertEquals((await rows()).length, 2);
    });

    await t.step("Rill, on loopback, reads a twice-delivered batch once and cannot write the lake", async () => {
      // The image as bayt writes it from the rill target, over the emitted project.
      const { rill: r } = out;
      for (const [path, file] of Object.entries(out.project)) {
        await Deno.mkdir(`${dir}/${path.slice(0, path.lastIndexOf("/"))}`, { recursive: true });
        // A structured file as JSON, which is YAML.
        await Deno.writeTextFile(`${dir}/${path}`, file.text ?? JSON.stringify(file.data));
      }
      await Deno.writeTextFile(`${dir}/Dockerfile`, [
        `FROM ${r.from}`,
        ...r.add.map((a) => `ADD --checksum=${a.checksum} ${a.url} ${a.dest}`),
        ...r.copy.map((c) => `COPY ${c.srcs.join(" ")} ${c.dst}`),
        ...r.epilogue,
        `USER ${r.user}`,
        `ENTRYPOINT ${JSON.stringify(["sh", "-c", r.do])}`,
      ].join("\n") + "\n");
      await must(run("docker", ["buildx", "build", "--load", "--platform", "linux/amd64", "-t", rillImage, dir]));
      const rillEnv = Object.entries(r.environment).flatMap(([k, v]) => ["-e", `${k}=${substitute(v, deployment)}`]);
      await must(run("docker", ["run", "-d", "--rm", "--name", rill, "--platform", "linux/amd64", "--network", network, "-p", "127.0.0.1::9009",
        ...rillEnv, "--volumes-from", `${lake}:ro`, rillImage]));
      const rillPort = (await run("docker", ["port", rill, "9009"])).out.split(":").pop();
      const api = `http://127.0.0.1:${rillPort}`;
      for (let i = 0; !(await fetch(`${api}/v1/health`).then((res) => res.body?.cancel().then(() => res.ok)).catch(() => false)); i++) {
        if (i > 240) throw new Error(`Rill did not answer /v1/health:\n${(await run("docker", ["logs", rill])).err}`);
        await new Promise((r) => setTimeout(r, 500));
      }
      const query = async (sql: string) => {
        const res = await fetch(`${api}/v1/instances/default/query`, { method: "POST", body: JSON.stringify({ sql }), headers: { "content-type": "application/json" } });
        return { ok: res.ok, body: await res.json() as { data?: Record<string, unknown>[]; message?: string } };
      };

      // Vector's retry after a writer timeout: the same batch again, and
      // beside it an event Rill has not seen, guest-1's later deck_created.
      const later = { ...event(7), at: "2026-11-27T12:30:00.000-03:00" };
      assertEquals((await post(JSON.stringify({ batch: [event(1), event(2), later] }))).status, 200);
      for (let i = 0; (await rows()).length < 5; i++) {
        if (i > 60) throw new Error(`the second delivery did not land:\n${(await run("docker", ["logs", lake])).err}`);
        await new Promise((r) => setTimeout(r, 500));
      }
      // The writer's maintenance, now: the inlined rows become Parquet on the
      // volume Rill mounts read-only, which DuckDB 1.5.5 reads from 1.5.6.
      await must(run("docker", ["exec", "-i", lake, "deno", "run", "-A", "--config", "/app/deno.json", "-"], `
        import { duckdb } from "/app/lake.ts";
        const db = await duckdb();
        const con = await db.connect();
        try {
          await con.run("LOAD postgres; LOAD ducklake");
          await con.run("ATTACH 'ducklake:postgres:" + Deno.env.get("LAKE_CATALOG") + "' AS lake (DATA_PATH '/lake/data/')");
          await con.run("CALL ducklake_flush_inlined_data('lake')");
          await con.run("DETACH lake");
        } finally {
          con.closeSync();
          db.closeSync();
        }`));
      assertEquals((await must(run("docker", ["exec", lake, "find", "/lake/data", "-name", "*.parquet"]))).split("\n").filter(Boolean).length > 0, true);
      assertEquals((await rows()).length, 5);
      // Every resource the project declares, reconciled: a model answering
      // says nothing of the ones still reconciling after it.
      type Resource = { meta: { name: { kind: string; name: string }; reconcileStatus?: string; reconcileError?: string }; projectParser?: { state: { parseErrors: unknown[] } } };
      const declared = ["events", "events_dedup", "funnel_decks", "funnels"];
      let resources: Resource[] = [];
      for (let i = 0; ; i++) {
        resources = (await (await fetch(`${api}/v1/instances/default/resources`)).json() as { resources: Resource[] }).resources;
        const named = new Set(resources.map((x) => x.meta.name.name));
        // The project parser watches the files under `rill start`, so it runs throughout.
        const settled = resources.filter((x) => x.projectParser === undefined).every((x) => x.meta.reconcileStatus === "RECONCILE_STATUS_IDLE");
        if (declared.every((n) => named.has(n)) && settled) break;
        if (i > 240) throw new Error(`Rill's resources did not reconcile: ${JSON.stringify(resources.map((x) => [x.meta.name.name, x.meta.reconcileStatus]))}\n${(await run("docker", ["logs", rill])).err}`);
        await new Promise((r) => setTimeout(r, 500));
      }
      assertEquals(resources.flatMap((x) => x.projectParser?.state.parseErrors ?? []), []);
      assertEquals(resources.filter((x) => x.meta.reconcileError).map((x) => `${x.meta.name.name}: ${x.meta.reconcileError}`), []);
      assertEquals(resources.map((x) => x.meta.name.name).filter((n) => n.includes("decks")).sort(), ["funnel_decks", "funnel_decks"]);

      // Rill reads the event it had not seen, at the latest when its models
      // next refresh, a minute apart, and once though delivered twice.
      let dedup = await query("SELECT message_id, type, name FROM events_dedup ORDER BY message_id");
      for (let i = 0; (dedup.body.data?.length ?? 0) < 3; i++) {
        if (i > 180) throw new Error(`events_dedup never read the later event: ${JSON.stringify(dedup.body)}`);
        await new Promise((r) => setTimeout(r, 500));
        dedup = await query("SELECT message_id, type, name FROM events_dedup ORDER BY message_id");
      }
      assertEquals(dedup.body.data?.map((x) => [x.message_id, x.type, x.name]), [
        [event(1).message_id, "track", "deck_created"],
        [event(2).message_id, "page", "/decks"],
        [later.message_id, "track", "deck_created"],
      ]);
      // guest-1's first deck_created shares its page's instant, and a later
      // step must come after the one before it; the later one converts.
      const funnelSql = "SELECT step, stage, event, entrants FROM funnel_decks ORDER BY step";
      let funnel = await query(funnelSql);
      for (let i = 0; Number(funnel.body.data?.[1]?.entrants ?? 0) < 1; i++) {
        if (i > 180) throw new Error(`funnel_decks never counted the later step: ${JSON.stringify(funnel.body)}`);
        await new Promise((r) => setTimeout(r, 500));
        funnel = await query(funnelSql);
      }
      assertEquals(funnel.body.data?.map((x) => [x.step, x.stage, x.event, Number(x.entrants)]), [
        [1, "1. page:/decks", "page:/decks", 1],
        [2, "2. deck_created", "deck_created", 1],
      ], JSON.stringify(funnel.body));

      const write = await query("INSERT INTO lake.events SELECT * FROM lake.events");
      assertEquals(write.ok, false);
      assertStringIncludes(write.body.message ?? "", "read-only");

      // Postgres itself, as Rill's login: DDL is refused.
      const catalog = `postgresql://${r.environment.LAKE_CATALOG.split("//")[1]}`;
      const ddl = await query(`ATTACH '${catalog}' AS pg (TYPE postgres); CALL postgres_execute('pg', 'CREATE TABLE rill_was_here (i int)')`);
      assertEquals(ddl.ok, false, JSON.stringify(ddl.body));
      assertStringIncludes(ddl.body.message ?? "", "permission denied");

      // The lake re-attached read-write: the catalog refuses the insert. Last,
      // since it leaves Rill's lake attached as this one.
      const detached = await query("DETACH lake");
      assertEquals(detached.ok, true, JSON.stringify(detached.body));
      const reattached = await query(`ATTACH 'ducklake:postgres:${catalog}' AS lake (DATA_PATH '/lake/data/')`);
      const insert = await query("INSERT INTO lake.events SELECT * FROM lake.events");
      assertEquals(insert.ok, false, JSON.stringify({ reattached: reattached.body, insert: insert.body }));
      assertStringIncludes(`${reattached.body.message ?? ""} ${insert.body.message ?? ""}`, "permission denied");
      assertEquals((await rows()).length, 5);
    });

    // /e is open and its ids are claims, so one address could fill the lake.
    // Vector's throttle keeps each address the door forwards to its bound a
    // minute and leaves every other address its own.
    await t.step("one address past its bound a minute is cut short, and another still lands", async () => {
      const bound = Number(cluster.match(/^#EventsPerClient: (\d+)$/m)?.[1]);
      if (!bound) throw new Error("cluster.cue sets no #EventsPerClient");
      const flood = (n: number) => ({ ...event(n), anonymous_id: "flood" });
      for (let b = 0; b * 100 < bound + 200; b++) {
        const res = await post(JSON.stringify({ batch: Array.from({ length: 100 }, (_, i) => flood(10_000 + b * 100 + i)) }));
        assertEquals(res.status, 200, res.body);
      }
      // From inside the door's own container: another address, as the door sees it.
      const other = JSON.stringify({ batch: [{ ...event(20_000), anonymous_id: "other" }] });
      await must(run("docker", ["exec", door, "wget", "-qO-", "--header", "Content-Type: application/json", "--post-data", other, "http://127.0.0.1:8080/e"]));
      let landed: Record<string, unknown>[] = [];
      for (let i = 0; !landed.some((r) => r.anonymous_id === "other"); i++) {
        if (i > 60) throw new Error(`the other address's event never landed:\n${(await run("docker", ["logs", vector])).err}`);
        await new Promise((r) => setTimeout(r, 500));
        landed = await rows();
      }
      await new Promise((r) => setTimeout(r, 3000));
      const flooded = (await rows()).filter((r) => r.anonymous_id === "flood").length;
      // The bound replenishes as the minute passes, so a little more than it lands.
      if (flooded < bound - 10 || flooded >= bound + 100) throw new Error(`${flooded} of ${bound + 200} flooded events landed, not about ${bound}`);
    });
  } finally {
    await run("docker", ["rm", "-f", rill, door, vector, lake, db]);
    await run("docker", ["network", "rm", network]);
    await run("docker", ["rmi", image, rillImage]);
    await Deno.remove(dir, { recursive: true });
  }
} });
