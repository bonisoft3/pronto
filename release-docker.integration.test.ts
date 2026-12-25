// The docker appliance runs a program's migrations, effects, bridges and change
// feed inside its one container (docs/release-targets.md#docker). The fixture is
// yogurt, a real docker-released app, copied beside it under its own name with
// testdata/appliance: a row machine whose effect an embedded bridge answers, and
// a drain, whose function a forward migration creates, counting the answers off
// the change feed. Building it needs Docker and the monorepo.
import { assert, assertRejects, assertStringIncludes, assertEquals } from "jsr:@std/assert@1.0.11";
import { fromFileUrl, join } from "jsr:@std/path@1.0.8";
import { recordPing, replayPing } from "./ping-replay.ts";
import { withStreamVerifier } from "./lean/stream-verifier.ts";

const ROOT = fromFileUrl(new URL("../../", import.meta.url));
const FIXTURE = fromFileUrl(new URL("testdata/appliance/", import.meta.url));

async function run(cmd: string, args: string[], opts: { cwd?: string; stdin?: string; env?: Record<string, string> } = {}) {
  const child = new Deno.Command(cmd, { args, cwd: opts.cwd, env: opts.env, stdin: opts.stdin === undefined ? "null" : "piped", stdout: "piped", stderr: "piped" }).spawn();
  if (opts.stdin !== undefined) {
    const w = child.stdin.getWriter();
    await w.write(new TextEncoder().encode(opts.stdin));
    await w.close();
  }
  const r = await child.output();
  return { ok: r.success, out: new TextDecoder().decode(r.stdout).trim(), err: new TextDecoder().decode(r.stderr) };
}

async function must(cmd: string, args: string[], opts: { cwd?: string; stdin?: string; env?: Record<string, string> } = {}) {
  const r = await run(cmd, args, opts);
  if (!r.ok) throw new Error(`${cmd} ${args.join(" ")}\n${r.err}\n${r.out}`);
  return r.out;
}

async function until<T>(what: string, read: () => Promise<T>, done: (v: T) => boolean, seconds: number): Promise<T> {
  let last: T | undefined;
  for (let i = 0; i < seconds; i++) {
    last = await read();
    if (done(last)) return last;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${what}: still ${JSON.stringify(last)} after ${seconds}s`);
}

async function copyTree(from: string, to: string) {
  await must("rsync", ["-a", "--exclude", ".task", "--exclude", "node_modules", "--exclude", "dist", "--exclude", ".bayt", `${from}/`, `${to}/`]);
}

Deno.test({ name: "the docker appliance migrates, runs effects through an embedded bridge and drains off its change feed, and recovers", sanitizeOps: false, sanitizeResources: false, fn: async (t) => {
  const name = `applianceit${crypto.randomUUID().slice(0, 6)}`;
  const app = join(ROOT, "apps", name);
  const image = `ghcr.io/bonisoft3/${name}:latest`;
  const container = `${name}-run`;
  const volume = `${name}-data`;
  const bus = `${name}-redis`;
  await copyTree(join(ROOT, "apps", "yogurt"), app);
  try {
    // The fixture beside yogurt's own program, under the copy's name.
    await copyTree(FIXTURE, app);
    for await (const e of Deno.readDir(app)) {
      if (!e.isFile || !e.name.endsWith(".cue")) continue;
      const f = join(app, e.name);
      await Deno.writeTextFile(f, (await Deno.readTextFile(f)).replace(/^package (yogurt|APP)$/m, `package ${name}`));
    }
    const program = join(app, "program.cue");
    let text = await Deno.readTextFile(program);
    text = text.replace('meta: name:        "yogurt"', `meta: name:        "${name}"`);
    text = text.replace(/(state: entityOrder: \[[^\]]*)\]/, '$1, "Ping"]');
    // The copy has a new CDC publication name and adds Ping to the sync tables.
    text = text.replace(/^\s*\{name: "008_publication.sql", src: "services\/database\/baseline\/008_publication.sql"\},$/m, "");
    text = text.replace("capabilities: blobs: false", 'capabilities: seedBlobs: dir: "assets/seed"');
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const pngBytes = Uint8Array.from(atob(pngBase64), (c) => c.charCodeAt(0));
    const seedHash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", pngBytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const seedName = `${seedHash}.png`;
    await Deno.mkdir(join(app, "assets", "seed"), { recursive: true });
    await Deno.writeFile(join(app, "assets", "seed", seedName), pngBytes);
    await Deno.writeTextFile(program, text);

    await must(join(ROOT, "plugins/sayt/sayt.sh"), ["generate"], { cwd: app });
    // The appliance is built for a docker deployment, yogurt's shorthand one.
    await must("mise", ["exec", "--", "docker", "compose", "build", "release-docker"], { cwd: app, env: { PRONTO_DEPLOYMENT: "docker" } });
    await must("docker", ["run", "-d", "--name", container, "-v", `${volume}:/var/lib/pgsql/data`, "-v", `${bus}:/var/lib/redis`, image]);

    await t.step("Ping replays the recorded answer and can stop at the pending request", async () => {
      const dir = await Deno.makeTempDir();
      const file = join(dir, "ping.json");
      try {
        await recordPing(image, name, file);
        const recording = JSON.parse(await Deno.readTextFile(file));
        assertEquals(await replayPing(file), {
          status: "answered", answer: "from-the-stub", answered: 1, bridgeCalls: 0,
        });
        assertEquals(await replayPing(file, true), {
          status: "sending", request: recording.request, bridgeCalls: 0,
        });
        recording.outcome.data.answer = "a different reply";
        const altered = join(dir, "altered.json");
        await Deno.writeTextFile(altered, JSON.stringify(recording));
        await assertRejects(() => replayPing(altered), Error, "Ping replay diverged after delivery");
      } finally {
        await Deno.remove(dir, { recursive: true });
      }
    });
    const psql = (sql: string) => must("docker", ["exec", "-i", container, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-h", "127.0.0.1", "-U", "postgres", "-d", name], { stdin: sql });
    // Auth listens once it has read its deployment's section of config.json.
    const up = () => until("the appliance", async () => (await run("docker", ["exec", container, "sh", "-c", "portcheck --port 9997 && portcheck --port 3000 && portcheck --port 9999 && portcheck --port 3900 && httpcheck http://127.0.0.1:3002/v1/health && httpcheck http://127.0.0.1:8081/health"])).ok, (v) => v, 180);
    const ping = async (id: string) => {
      await psql(`INSERT INTO ping (id, status) VALUES ('${id}', 'pending'); UPDATE ping SET status = 'sending' WHERE id = '${id}';`);
      return until(`ping ${id}`, () => psql(`SELECT status || '|' || coalesce(answer, '') FROM ping WHERE id = '${id}'`), (v) => v.startsWith("answered"), 90);
    };
    const id = (n: number) => `00000000-0000-0000-0000-00000000000${n}`;
    await up();

    await t.step("PostgreSQL keeps acknowledged writes durable", async () => {
      assertEquals(await psql("SELECT current_setting('fsync') || '|' || current_setting('synchronous_commit') || '|' || current_setting('full_page_writes')"), "on|on|on");
      assertEquals(await psql("SELECT current_setting('max_slot_wal_keep_size')"), "1GB");
    });

    await t.step("Caddy uses the configured certificate directory", async () => {
      await until("Caddy certificate storage", async () => {
        const result = await run("docker", ["exec", container, "sh", "-c", 'tr "\\0" "\\n" < /proc/$(pidof caddy)/environ | sed -n "/^XDG_DATA_HOME=/p"']);
        return result.out;
      }, (value) => value === "XDG_DATA_HOME=/var/lib/caddy", 30);
    });

    await t.step("the blob plane loads seedBlobs, serves objects through rclone-s3 and transforms images through imgproxy", async () => {
      const seedHeaders = await must("docker", ["exec", container, "curl", "-fsSD", "-", "-o", "/dev/null", `http://127.0.0.1:8080/blobs/mecha-objects/seed/${seedName}`]);
      assertStringIncludes(seedHeaders.toLowerCase(), "content-type: image/png");
      const seedImgHeaders = await must("docker", ["exec", container, "curl", "-fsSD", "-", "-o", "/dev/null", `http://127.0.0.1:8080/img/insecure/rs:fit:2:2/plain/s3://mecha-objects/seed/${seedName}@webp`]);
      assertStringIncludes(seedImgHeaders.toLowerCase(), "content-type: image/webp");
      await must("docker", ["exec", container, "sh", "-c", `printf '%s' '${pngBase64}' | base64 -d | curl -fsS -X PUT --data-binary @- -H 'Content-Type: image/png' http://127.0.0.1:3900/mecha-objects/smoke.png`]);
      const rawStatus = await must("docker", ["exec", container, "curl", "-sS", "-o", "/dev/null", "-w", "%{http_code}", "http://127.0.0.1:8080/blobs/mecha-objects/smoke.png"]);
      assertEquals(rawStatus, "200");
      const imgHeaders = await must("docker", ["exec", container, "curl", "-fsSD", "-", "-o", "/dev/null", "http://127.0.0.1:8080/img/insecure/rs:fit:2:2/plain/s3://mecha-objects/smoke.png@webp"]);
      assertStringIncludes(imgHeaders.toLowerCase(), "content-type: image/webp");
    });

    await t.step("starting with PGHOST and no blob storage configuration fails loudly", async () => {
      const res = await run("docker", ["run", "--rm", "-e", "PGHOST=db.internal", "-e", "PGPASSWORD=x", "-e", "AUTHENTICATOR_PASSWORD=x", "-e", "ELECTRIC_PASSWORD=x", image, "true"]);
      assertEquals(res.ok, false);
      assertStringIncludes(res.err, "PRONTO_BLOBS_GCS_BUCKET");
    });

    await t.step("the migration runner seeds and evaluates a release flag before services start", async () => {
      assertEquals(await psql("SELECT pronto_flags.value('receipt') #>> '{}'"), "release receipt");
      await psql(`UPDATE pronto_flags.definitions SET value_overrides = '{"standard":"operator receipt"}' WHERE key = 'receipt'`);
    });
    let shapeHandle = "";
    await t.step("Electric serves the live rows", async () => {
      await psql(`INSERT INTO ping (id, status) VALUES ('${id(6)}', 'pending')`);
      const url = "http://127.0.0.1:3002/v1/shape?table=ping&secret=dev-electric-secret";
      const snapshot = await must("docker", ["exec", container, "curl", "-fsSi", `${url}&offset=-1`]);
      assertStringIncludes(snapshot, id(6));
      const handle = snapshot.match(/^electric-handle:\s*(.+)\r?$/im)?.[1].trim();
      const offset = snapshot.match(/^electric-offset:\s*(.+)\r?$/im)?.[1].trim();
      if (!handle || !offset) throw new Error("Electric snapshot omitted its handle or offset");
      shapeHandle = handle;
      const xid = await psql(`INSERT INTO ping (id, status) VALUES ('${id(7)}', 'pending') RETURNING xmin::text`);
      const updates = () => must("docker", ["exec", container, "curl", "-fsS", `${url}&handle=${encodeURIComponent(handle)}&offset=${encodeURIComponent(offset)}`]);
      const log = await until("Electric update", updates, (v) => v.includes(id(7)), 60);
      const messages: { headers: { operation?: string; txids?: number[] }; value?: { id: string } }[] = JSON.parse(log);
      const deliveries = messages.filter((message) => message.headers.operation).map(({ headers, value }) => {
        assert(value && headers.operation && headers.txids?.length === 1);
        return { op: headers.operation, txid: headers.txids[0], pk: value.id };
      });
      await withStreamVerifier(async (verify) => {
        await verify([{ txid: Number(xid), op: "insert", pk: id(7) }], deliveries);
      });
    });
    await t.step("a replacement container keeps Electric's shapes on the volume", async () => {
      await must("docker", ["rm", "-f", container]);
      await must("docker", ["run", "-d", "--name", container, "-v", `${volume}:/var/lib/pgsql/data`, "-v", `${bus}:/var/lib/redis`, image]);
      await up();
      assertEquals(await psql("SELECT pronto_flags.value('receipt') #>> '{}'"), "operator receipt");
      const shape = await must("docker", ["exec", container, "curl", "-fsSi", "http://127.0.0.1:3002/v1/shape?table=ping&offset=-1&secret=dev-electric-secret"]);
      assertStringIncludes(shape, id(6));
      assertStringIncludes(shape, `electric-handle: ${shapeHandle}`);
    });
    await t.step("a row moves through the effect to its onDone state, answered by the embedded bridge", async () => {
      assertEquals(await ping(id(1)), "answered|from-the-stub");
    });
    await t.step("the program's forward migrations are applied before what reads them", async () => {
      assertEquals(await psql("SELECT count(*) FROM pgroll.migrations WHERE name = '040_ping_count' AND done"), "1");
    });
    await t.step("the database runs Jessie as plv8, on pljs", async () => {
      assertEquals(await psql(`SELECT public.fn_echo('{"value": 7}'::jsonb)::text`), '{"echoed": 7}');
    });
    await t.step("the drain runs off the change feed when its table changes", async () => {
      assertEquals(await until("ping_count", () => psql("SELECT answered FROM ping_count"), (v) => v === "1", 30), "1");
    });
    await t.step("a killed airlock is restarted and answers what arrived meanwhile", async () => {
      await must("docker", ["exec", container, "sh", "-c", 'kill -9 $(pgrep -f "[a]irlock-deno run .*main.ts")']);
      assertEquals(await ping(id(2)), "answered|from-the-stub");
    });
    await t.step("a change made while Conduit is down reaches the drain once it restarts, the slot holding it", async () => {
      assertEquals(await until("settled ping_count", () => psql("SELECT answered FROM ping_count"), (v) => v === "2", 90), "2");
      await must("docker", ["exec", container, "sh", "-c", 'kill -STOP $(pgrep -f "[c]onduit run")']);
      await psql(`DELETE FROM ping WHERE id = '${id(2)}';`);
      assertEquals(await psql("SELECT answered FROM ping_count"), "2");
      await must("docker", ["exec", container, "sh", "-c", 'kill -9 $(pgrep -f "[c]onduit run")']);
      assertEquals(await until("ping_count", () => psql("SELECT answered FROM ping_count"), (v) => v === "1", 90), "1");
      assertEquals(await ping(id(5)), "answered|from-the-stub");
      assertEquals(await until("ping_count", () => psql("SELECT answered FROM ping_count"), (v) => v === "2", 90), "2");
    });
    await t.step("a killed bridge is restarted", async () => {
      await must("docker", ["exec", container, "sh", "-c", 'kill -9 $(pgrep -f "[p]ing-stub.ts")']);
      assertEquals(await ping(id(3)), "answered|from-the-stub");
    });
    const redis = (args: string) => must("docker", ["exec", container, "sh", "-c", `redis-cli -p $(pgrep -a redis-server | grep -o ':[0-9]*' | head -1 | tr -d :) ${args}`]);
    await t.step("Redis runs with maxmemory and noeviction", async () => {
      const maxmemory = (await redis("CONFIG GET maxmemory")).split("\n")[1];
      const policy = (await redis("CONFIG GET maxmemory-policy")).split("\n")[1];
      assert(Number(maxmemory) > 0, `expected maxmemory > 0, got ${maxmemory}`);
      assertEquals(policy, "noeviction");
    });
    const group = `${name}-ping-count`;
    // A field of one consumer group, as redis-cli prints XINFO GROUPS: names and values a line each.
    const groupField = async (stream: string, of: string, field: string) => {
      const lines = (await redis(`XINFO GROUPS ${stream}`)).split("\n");
      const at = lines.findIndex((line, i) => line === "name" && lines[i + 1] === of);
      if (at < 0) return "";
      const end = lines.findIndex((line, i) => i > at + 1 && line === "name");
      const block = lines.slice(at, end < 0 ? undefined : end);
      return block[block.indexOf(field) + 1] ?? "";
    };
    const retried = () => groupField(`${group}-retry`, "mecha", "pending");
    await t.step("a drain's refused change leaves the stream for durable retry, and lands once fixed", async () => {
      await until("settled ping_count", () => psql("SELECT answered FROM ping_count"), (v) => v === "3", 90);
      await psql(`UPDATE ping SET answer = 'poison' WHERE id = '${id(1)}'`);
      await until("the refused change's hand-off", async () => Number(await redis(`XLEN ${group}-retry`)), (n) => n > 0, 90);
      // The stream moved on: the refused change is no longer the drain's to hold.
      assertEquals(await until("the drain's pending list", () => groupField("cdc-events", group, "pending"), (v) => v === "0", 30), "0");
      await until("Dapr redelivering it", retried, (v) => Number(v) > 0, 60);
      await psql(`UPDATE ping SET answer = 'from-the-stub' WHERE id = '${id(1)}'`);
      assertEquals(await until("the redelivery's success", retried, (v) => v === "0", 120), "0");
    });
    await t.step("a start redrives what durable retry dead-lettered", async () => {
      await redis(`EVAL "local e = redis.call('XRANGE', 'cdc-events', '-', '+', 'COUNT', 1)[1] redis.call('XADD', KEYS[1], '*', unpack(e[2])) return 1" 1 ${group}-dead`);
      await must("docker", ["restart", container]);
      await up();
      assertEquals(await until("the dead letters' return", async () => Number(await redis(`XLEN ${group}-dead`)), (n) => n === 0, 90), 0);
      assertEquals(await until("their redelivery", retried, (v) => v === "0", 120), "0");
      assertStringIncludes((await run("docker", ["logs", container])).out + (await run("docker", ["logs", container])).err, "durable retry at start");
    });
    await t.step("a replacement container keeps the bus's stream on the volume", async () => {
      const added = async () => Number((await redis("XINFO STREAM cdc-events")).match(/entries-added\n(\d+)/)![1]);
      await until("settled ping_count", () => psql("SELECT answered FROM ping_count"), (v) => v === "3", 90);
      await must("docker", ["exec", container, "sh", "-c", 'kill -STOP $(pgrep -f "[r]edpanda-connect")']);
      assertEquals(await ping(id(8)), "answered|from-the-stub");
      await until("the drain's unread change", () => redis("XINFO GROUPS cdc-events"), (v) => /lag\n[1-9]/.test(v), 30);
      const before = await added();
      await must("docker", ["rm", "-f", container]);
      await must("docker", ["run", "-d", "--name", container, "-v", `${volume}:/var/lib/pgsql/data`, "-v", `${bus}:/var/lib/redis`, image]);
      await up();
      // An in-memory Redis starts the stream over; its log on the volume keeps every entry it had added.
      assert((await added()) >= before, `the stream restarted at ${await added()}, below ${before}`);
      assertEquals(await until("ping_count", () => psql("SELECT answered FROM ping_count"), (v) => v === "4", 90), "4");
    });
    await t.step("a replacement container resumes an effect queued before shutdown", async () => {
      // A scheduled delivery leaves the old worker free to shut down cleanly.
      const queued = await psql(`BEGIN;
        INSERT INTO ping (id, status) VALUES ('${id(4)}', 'pending');
        UPDATE ping SET status = 'sending' WHERE id = '${id(4)}';
        UPDATE graphile_worker._private_jobs SET run_at = clock_timestamp() + interval '30 seconds'
          WHERE key = airlock.job_key('ping:${id(4)}') RETURNING payload->>'key';
        COMMIT;`);
      assertEquals(queued, `ping:${id(4)}`);
      await must("docker", ["stop", "-t", "50", container]);
      await must("docker", ["rm", container]);
      await must("docker", ["run", "-d", "--name", container, "-v", `${volume}:/var/lib/pgsql/data`, "-v", `${bus}:/var/lib/redis`, image]);
      await up();
      assertEquals(await psql("SELECT pronto_flags.value('receipt') #>> '{}'"), "operator receipt");
      const shape = await must("docker", ["exec", container, "curl", "-fsSi", "http://127.0.0.1:3002/v1/shape?table=ping&offset=-1&secret=dev-electric-secret"]);
      assertStringIncludes(shape, id(6));
      assertStringIncludes(shape, `electric-handle: ${shapeHandle}`);
      assertEquals(await until("retained ping", () => psql(`SELECT status || '|' || coalesce(answer, '') FROM ping WHERE id = '${id(4)}'`),
        (value) => value.startsWith("answered"), 90), "answered|from-the-stub");
      assertEquals(await psql("SELECT count(*) FROM airlock.external_effect_ledger WHERE outcome->>'kind' = 'done'"), "6");
      assertEquals(await until("ping_count", () => psql("SELECT answered FROM ping_count"), (v) => v === "5", 60), "5");
      assertEquals(await psql("SELECT count(*) FROM pgroll.migrations WHERE name = '040_ping_count' AND done"), "1");
    });
    await t.step("a lost slot is recreated on Conduit's start and readers rebuild", async () => {
      const slot = `${name}_conduit_slot`;
      await must("docker", ["rm", "-f", container]);
      await must("docker", ["run", "-d", "--name", container, "-e", "PG_MAX_SLOT_WAL_KEEP_SIZE=1MB", "-v", `${volume}:/var/lib/pgsql/data`, "-v", `${bus}:/var/lib/redis`, image]);
      await up();
      assertEquals(await psql("SELECT current_setting('max_slot_wal_keep_size')"), "1MB");
      await until("conduit running", async () => (await run("docker", ["exec", container, "pgrep", "-f", "[c]onduit run"])).ok, (v) => v, 30);
      await must("docker", ["exec", container, "sh", "-c", 'kill -STOP $(pgrep -f "[c]onduit run")']);
      await psql(`SELECT pg_terminate_backend(active_pid) FROM pg_replication_slots WHERE slot_name = '${slot}' AND active_pid IS NOT NULL;`);
      await psql("UPDATE ping_count SET answered = 999 WHERE id = 1;");
      await until("lost slot", async () => {
        await psql("SELECT pg_logical_emit_message(true, 'test', repeat('x', 4096)); SELECT pg_switch_wal(); CHECKPOINT;");
        return await psql(`SELECT wal_status FROM pg_replication_slots WHERE slot_name = '${slot}'`);
      }, (status) => status === "lost", 60);
      await must("docker", ["exec", container, "sh", "-c", 'kill -9 $(pgrep -f "[c]onduit run")']);
      await until("recreated slot", () => psql(`SELECT wal_status FROM pg_replication_slots WHERE slot_name = '${slot}'`), (status) => status !== "" && status !== "lost", 60);
      assertEquals(await until("rebuilt ping_count", () => psql("SELECT answered FROM ping_count"), (v) => v === "5", 90), "5");
      assertEquals(await ping(id(9)), "answered|from-the-stub");
      assertEquals(await until("post-rebuild ping_count", () => psql("SELECT answered FROM ping_count"), (v) => v === "6", 90), "6");
    });
  } finally {
    await run("docker", ["rm", "-f", container]);
    await run("docker", ["volume", "rm", volume, bus]);
    await Deno.remove(app, { recursive: true });
  }
} });
