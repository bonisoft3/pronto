// External PostgreSQL hook for release@docker (docs/release-targets.md#docker):
// verifies one-shot Cloud SQL-style initdb over a Unix socket and full
// appliance runtime over TCP without local postgres or a PGDATA volume.
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { fromFileUrl, join } from "jsr:@std/path@1.0.8";

const ROOT = fromFileUrl(new URL("../../", import.meta.url));
const POSTGRES = "postgres:18-trixie@sha256:073e7c8b84e2197f94c8083634640ab37105effe1bc853ca4d5fbece3219b0e8";

async function run(cmd: string, args: string[], opts: { cwd?: string; stdin?: string; env?: Record<string, string> } = {}) {
  const child = new Deno.Command(cmd, {
    args,
    cwd: opts.cwd,
    env: opts.env,
    stdin: opts.stdin === undefined ? "null" : "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  if (opts.stdin !== undefined) {
    const w = child.stdin.getWriter();
    await w.write(new TextEncoder().encode(opts.stdin));
    await w.close();
  }
  const r = await child.output();
  return { ok: r.success, code: r.code, out: new TextDecoder().decode(r.stdout).trim(), err: new TextDecoder().decode(r.stderr) };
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

async function serviceToken(secret: string): Promise<string> {
  const b64url = (v: Uint8Array) =>
    btoa(String.fromCharCode(...v)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const enc = new TextEncoder();
  const header = b64url(enc.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = b64url(enc.encode(JSON.stringify({ role: "service", exp: Math.floor(Date.now() / 1000) + 3600 })));
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(new Uint8Array(sig))}`;
}

async function copyTree(from: string, to: string) {
  await must("rsync", ["-a", "--exclude", ".task", "--exclude", "node_modules", "--exclude", "dist", "--exclude", ".bayt", `${from}/`, `${to}/`]);
}

Deno.test({ name: "release-docker runs initdb over Unix socket and serves against an external non-superuser Postgres over TCP", sanitizeOps: false, sanitizeResources: false, fn: async (t) => {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 6);
  const name = `extdb${suffix}`;
  const app = join(ROOT, "apps", name);
  const image = `ghcr.io/bonisoft3/${name}:latest`;
  const network = `${name}-net`;
  const pgContainer = `${name}-pg`;
  const appContainer = `${name}-app`;
  const sockVolume = `${name}-sock`;
  const env = {
    MISE_TRUSTED_CONFIG_PATHS: [Deno.env.get("MISE_TRUSTED_CONFIG_PATHS") ?? "", app, ROOT].filter(Boolean).join(":"),
    // The appliance is built for a docker deployment, yogurt's shorthand one.
    PRONTO_DEPLOYMENT: "docker",
  };

  const adminPass = "adm/p@ss+1=2";
  const authPass = "auth/p@ss+3=4";
  const elecPass = "elec/p@ss+5=6";
  const socketDir = "/cloudsql/test-project:us-central1:app-db";

  await copyTree(join(ROOT, "apps", "yogurt"), app);
  try {
    for await (const e of Deno.readDir(app)) {
      if (!e.isFile || !e.name.endsWith(".cue")) continue;
      const f = join(app, e.name);
      await Deno.writeTextFile(f, (await Deno.readTextFile(f)).replace(/^package (yogurt|APP)$/m, `package ${name}`));
    }
    const program = join(app, "program.cue");
    let text = await Deno.readTextFile(program);
    text = text.replace('meta: name:        "yogurt"', `meta: name:        "${name}"`);
    await Deno.writeTextFile(program, text);

    await must(join(ROOT, "plugins/sayt/sayt.sh"), ["generate"], { cwd: app, env });
    await must("mise", ["exec", "--", "docker", "compose", "build", "release-docker"], { cwd: app, env });

    await must("docker", ["network", "create", network]);
    await must("docker", ["volume", "create", sockVolume]);
    await must("docker", [
      "run", "-d", "--name", pgContainer, "--network", network,
      "-v", `${sockVolume}:/var/run/postgresql`,
      "-e", "POSTGRES_PASSWORD=super_secret",
      POSTGRES,
      "postgres", "-c", "wal_level=logical", "-c", "max_replication_slots=16", "-c", "max_wal_senders=16",
    ]);

    const psqlSuper = (db: string, sql: string) =>
      must("docker", ["exec", "-i", pgContainer, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", db], { stdin: sql });

    await until("external postgres", async () => (await run("docker", ["exec", pgContainer, "pg_isready", "-U", "postgres"])).ok, (v) => v, 60);
    // Simulate a Cloud SQL owner role: no SUPERUSER, with CREATEROLE/BYPASSRLS/REPLICATION.
    await psqlSuper("postgres", `
      CREATE ROLE cloudadmin NOSUPERUSER CREATEROLE CREATEDB REPLICATION BYPASSRLS LOGIN PASSWORD '${adminPass}';
      CREATE DATABASE appdb OWNER cloudadmin;
    `);
    await psqlSuper("appdb", "GRANT ALL ON SCHEMA public TO cloudadmin;");

    await t.step("one-shot appliance-initdb.sh initializes external DB over mounted Unix socket", async () => {
      await must("docker", [
        "run", "--rm", "--name", `${name}-initdb`,
        "--mount", `type=volume,source=${sockVolume},target=${socketDir}`,
        "--entrypoint", "/usr/local/bin/appliance-initdb.sh",
        "-e", `PGHOST=${socketDir}`,
        "-e", "PGPORT=5432",
        "-e", "PGDATABASE=appdb",
        "-e", "PGUSER=cloudadmin",
        "-e", `PGPASSWORD=${adminPass}`,
        "-e", `AUTHENTICATOR_PASSWORD=${authPass}`,
        "-e", `ELECTRIC_PASSWORD=${elecPass}`,
        image,
      ]);
      assertEquals(await psqlSuper("appdb", "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = 'appdb'"), "pronto initdb");
      assertEquals(await psqlSuper("appdb", "SELECT rolbypassrls::text FROM pg_roles WHERE rolname = 'authenticator'"), "false");
      assertEquals(await psqlSuper("appdb", "SELECT bool_or(m.set_option)::text FROM pg_auth_members m JOIN pg_roles r ON r.oid = m.roleid JOIN pg_roles a ON a.oid = m.member WHERE a.rolname = 'cloudadmin' AND r.rolname = 'anon'"), "true");
    });

    const jwt = await serviceToken("mecha-dev-secret-please-override-32ch");

    const startAppliance = async (extraEnv: string[]) => {
      await must("docker", [
        "run", "-d", "--name", appContainer, "--network", network,
        "-e", `PGHOST=${pgContainer}`,
        "-e", "PGPORT=5432",
        "-e", "PGDATABASE=appdb",
        "-e", "PGUSER=cloudadmin",
        "-e", `PGPASSWORD=${adminPass}`,
        "-e", `AUTHENTICATOR_PASSWORD=${authPass}`,
        "-e", `ELECTRIC_PASSWORD=${elecPass}`,
        ...extraEnv,
        image,
      ]);
      await until(
        "appliance services",
        async () => (await run("docker", ["exec", appContainer, "sh", "-c", "httpcheck http://127.0.0.1:8080/health && portcheck --port 3000 && httpcheck http://127.0.0.1:3002/v1/health"])).ok,
        (v) => v,
        120,
      );
    };

    await t.step("appliance serves with PRONTO_INITDB=skip, no local postgres, no database in /etc/hosts, and working crud + electric", async () => {
      await startAppliance(["-e", "PRONTO_INITDB=skip"]);
      const hasLocalPg = await run("docker", ["exec", appContainer, "pgrep", "-x", "postgres"]);
      assert(!hasLocalPg.ok, "in-container postgres must not run when PGHOST is set");

      const hosts = await must("docker", ["exec", appContainer, "cat", "/etc/hosts"]);
      assert(!/\bdatabase\b/.test(hosts), `/etc/hosts must not map database when PGHOST is set:\n${hosts}`);

      await psqlSuper("appdb", "INSERT INTO app_user (id, handle, display_name) VALUES ('00000000-0000-0000-0000-000000000001', 'alice', 'Alice');");
      const countJson = await must("docker", ["exec", appContainer, "curl", "-fsS", "-H", `Authorization: Bearer ${jwt}`, "http://127.0.0.1:3000/app_user?handle=eq.alice&select=count()"]);
      assertEquals(JSON.parse(countJson), [{ count: 1 }]);

      const shape = await must("docker", ["exec", appContainer, "curl", "-fsSi", "http://127.0.0.1:3002/v1/shape?table=app_user&offset=-1&secret=dev-electric-secret"]);
      assertStringIncludes(shape, "alice");
    });

    await t.step("restarting appliance without PRONTO_INITDB=skip re-runs idempotent steps safely", async () => {
      await must("docker", ["rm", "-f", appContainer]);
      await startAppliance([]);
      const countJson = await must("docker", ["exec", appContainer, "curl", "-fsS", "-H", `Authorization: Bearer ${jwt}`, "http://127.0.0.1:3000/app_user?handle=eq.alice&select=count()"]);
      assertEquals(JSON.parse(countJson), [{ count: 1 }]);
    });

    await t.step("electric fails loudly when PGHOST is a Unix socket path", async () => {
      const sockRes = await run("docker", [
        "run", "--rm",
        "--mount", `type=volume,source=${sockVolume},target=${socketDir}`,
        "-e", `PGHOST=${socketDir}`,
        "-e", "PGPORT=5432",
        "-e", "PGDATABASE=appdb",
        "-e", "PGUSER=cloudadmin",
        "-e", `PGPASSWORD=${adminPass}`,
        "-e", `AUTHENTICATOR_PASSWORD=${authPass}`,
        "-e", `ELECTRIC_PASSWORD=${elecPass}`,
        "-e", "PRONTO_INITDB=skip",
        image,
        "/usr/local/bin/process-compose", "up", "-f", "/.bayt/process-compose.yaml", "-f", "/.bayt/process-compose.appliance.yaml", "-t=false", "--no-server", "electric",
      ]);
      assert(!sockRes.ok, "electric must refuse Unix socket PGHOST");
      assertStringIncludes(`${sockRes.out}\n${sockRes.err}`, "Electric requires TCP");
    });
  } finally {
    await run("docker", ["rm", "-f", `${name}-initdb`, appContainer, pgContainer]);
    await run("docker", ["volume", "rm", sockVolume]);
    await run("docker", ["network", "rm", network]);
    await Deno.remove(app, { recursive: true });
  }
} });
