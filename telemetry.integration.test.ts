// The consent and attribution RPCs through what a container release runs: the door's
// routes and the real PostgREST. Regression rationale: an owner a client could name
// would let one reader write another's consent or click; and the tables carry the
// database's default grants to the API roles, which must not make them readable.
import { assertEquals } from "jsr:@std/assert@1.0.11";
import { cue, emitFiles, paymentProgram } from "./effects-fixtures.ts";

const POSTGRES = "postgres:18-trixie@sha256:073e7c8b84e2197f94c8083634640ab37105effe1bc853ca4d5fbece3219b0e8";
const cluster = await Deno.readTextFile(new URL("../../libraries/mecha/cluster.cue", import.meta.url));
const pinned = (name: string) => {
  const found = cluster.match(new RegExp(`"(${name}:[^"@]+@sha256:[0-9a-f]{64})"`))?.[1];
  if (!found) throw new Error(`cluster.cue pins no ${name} image`);
  return found;
};
const RLS = new URL("../../libraries/mecha/services/database/rls/rls.sql", import.meta.url);
const SECRET = "telemetry-test-secret-of-32-characters";
const GUEST = "00000000-0000-0000-0000-0000000000a1";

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

async function token(sub: string): Promise<string> {
  const b64 = (t: string | Uint8Array) => btoa(typeof t === "string" ? t : String.fromCharCode(...t)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  const body = `${b64(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64(JSON.stringify({ role: "app_user", sub, acr: "0" }))}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return `${body}.${b64(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body))))}`;
}

const program = () => paymentProgram().replace(
  "ir: sha256: \"\"",
  `ir: sha256: ""\n    ads: buy: google: {id: "AW-123", hosts: ["shop.example"]}\n    privacy: {consent: "bar", policy: {url: "https://shop.example/privacy", version: "1"}}`,
);

Deno.test("a program without consent emits no telemetry step", async () => {
  const files = await emitFiles(paymentProgram());
  assertEquals(files[".pronto/database/migrations/804_telemetry.sql"], undefined);
});

// A live database ran its initdb before the program declared consent, and initdb
// files never run again there: without the release's reconcile its claim
// trigger and RPCs met no pronto_consent.
const reconcileOf = async (code: string) => {
  const res = await cue(["export", "-", "-e", "_cluster.state.reconcile", "--out", "json"], code);
  if (!res.success) throw new Error(res.stderr);
  return JSON.parse(res.stdout) as Record<string, string>;
};

Deno.test("a release reconciles the telemetry tables into a live database", async () => {
  const files = await emitFiles(program());
  assertEquals((await reconcileOf(program())).telemetry, files[".pronto/database/migrations/804_telemetry.sql"].text.trimEnd());
  assertEquals("telemetry" in await reconcileOf(paymentProgram()), false);
});

Deno.test({ name: "consent and attribution are rows written under the token's subject", sanitizeOps: false, sanitizeResources: false, fn: async (t) => {
  const files = await emitFiles(program());
  const tag = crypto.randomUUID().slice(0, 8);
  const network = `tele-${tag}`, db = `tele-pg-${tag}`, rest = `tele-rest-${tag}`, door = `tele-door-${tag}`;
  const dir = await Deno.makeTempDir();
  await Deno.writeTextFile(`${dir}/Caddyfile`, files[".pronto/docker/Caddyfile"].text);
  const psql = (sql: string) => run("docker", ["exec", "-i", db, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], sql);
  const must = async (r: Promise<{ ok: boolean; err: string }>) => {
    const done = await r;
    if (!done.ok) throw new Error(done.err);
  };
  try {
    await must(run("docker", ["network", "create", network]));
    await must(run("docker", ["run", "-d", "--rm", "--name", db, "--network", network, "--network-alias", "database", "-e", "POSTGRES_PASSWORD=pw", POSTGRES]));
    for (let i = 0; !(await run("docker", ["exec", db, "pg_isready", "-qh", "127.0.0.1", "-U", "postgres"])).ok; i++) {
      if (i > 60) throw new Error("postgres did not start");
      await new Promise((r) => setTimeout(r, 500));
    }
    // The database's default grants (002_grants) reach every table made after them.
    await must(psql(`
      CREATE ROLE anon NOLOGIN; CREATE ROLE app_user NOLOGIN; CREATE ROLE service NOLOGIN; CREATE ROLE electric NOLOGIN;
      CREATE ROLE partner NOLOGIN;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO anon, app_user, service;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT ON TABLES TO electric, partner;`));
    await must(psql(await Deno.readTextFile(RLS)));
    // A live database that ran an earlier 804: a consent table without the
    // browser's context or the choice's time, and three- and five-argument RPCs. The release's reconcile, run
    // on every release as the migrate runner runs it, brings it to the current
    // shape, twice over, without an ambiguous record_consent.
    await must(psql(`
      CREATE TABLE public.pronto_consent (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner text NOT NULL,
        advertising text NOT NULL CHECK (advertising IN ('granted', 'denied')), version text NOT NULL,
        source text NOT NULL CHECK (source IN ('bar', 'gpc', 'none')), at timestamptz NOT NULL DEFAULT now());
      INSERT INTO public.pronto_consent (owner, advertising, version, source, at) VALUES ('${GUEST}', 'granted', '0', 'bar', '2026-10-01T00:00:00Z');
      CREATE FUNCTION public.record_consent(advertising text, version text, source text) RETURNS void
        LANGUAGE sql SECURITY DEFINER AS $$ SELECT $$;
      CREATE FUNCTION public.record_consent(advertising text, version text, source text, user_agent text DEFAULT NULL, page text DEFAULT NULL) RETURNS void
        LANGUAGE sql SECURITY DEFINER AS $$ SELECT $$;`));
    const { telemetry } = await reconcileOf(program());
    for (let i = 0; i < 2; i++) await must(run("docker", ["exec", "-i", db, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-U", "postgres"], telemetry));
    // A program without sign-in has no app_user role (pronto's #accessModel);
    // its telemetry step still runs. The rename rolls back with the rest.
    await must(psql(`BEGIN; ALTER ROLE app_user RENAME TO app_user_away;\n${telemetry}\nROLLBACK;`));
    await must(run("docker", ["run", "-d", "--rm", "--name", rest, "--network", network, "--network-alias", "crud",
      "-e", "PGRST_DB_URI=postgres://postgres:pw@database:5432/postgres", "-e", "PGRST_DB_ANON_ROLE=anon", `-e`, `PGRST_JWT_SECRET=${SECRET}`, pinned("postgrest/postgrest")]));
    await must(run("docker", ["run", "-d", "--rm", "--name", door, "--network", network, "-p", "127.0.0.1::8080", "-e", "ORIGIN=http://door.example", "-e", "ELECTRIC_SECRET=unused", "-v", `${dir}/Caddyfile:/etc/caddy/Caddyfile:ro`,
      pinned("caddy"), "caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]));
    const port = (await run("docker", ["port", door, "8080"])).out.split(":").pop();
    const call = async (rpc: string, body: unknown, who?: string) => {
      const res = await fetch(`http://127.0.0.1:${port}/crud/rpc/${rpc}`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json", ...(who ? { authorization: `Bearer ${await token(who)}` } : {}) },
      });
      return { status: res.status, body: await res.text() };
    };
    const consent = { advertising: "granted", version: "1", source: "bar" };
    const click = { kind: "gclid", click_id: "Cj0KCQ", landing: "https://shop.example/?gclid=Cj0KCQ", clicked_at: "2026-11-26T10:00:00Z" };
    for (let i = 0; (await call("record_consent", consent).catch(() => ({ status: 0 }))).status === 0; i++) {
      if (i > 120) throw new Error("the door or PostgREST did not start");
      await new Promise((r) => setTimeout(r, 500));
    }

    // An earlier shape's rows had no chosen_at; the column is now required.
    await t.step("an earlier row's choice time is its arrival", async () => {
      assertEquals((await psql("SELECT chosen_at = at FROM pronto_consent")).out, "t");
      assertEquals((await psql("SELECT attnotnull FROM pg_attribute WHERE attrelid = 'public.pronto_consent'::regclass AND attname = 'chosen_at'")).out, "t");
      await psql("DELETE FROM pronto_consent");
    });
    // Regression: the tables were in public with RLS enabled, not forced, and
    // in no exemption, so the cluster's audit was never empty.
    await t.step("the RLS audit passes both tables", async () => {
      assertEquals((await psql("SELECT count(*) FROM mecha.rls_unprotected WHERE table_name LIKE 'public.pronto_%'")).out, "0");
    });
    await t.step("record_consent as a guest writes one row owned by the token's sub", async () => {
      const res = await call("record_consent", consent, GUEST);
      assertEquals(res.status < 300, true, res.body);
      assertEquals((await psql("SELECT owner || ' ' || advertising || ' ' || version || ' ' || source FROM pronto_consent")).out, `${GUEST} granted 1 bar`);
    });
    // Meta's website events need the browser's user agent and the page even
    // without an ad click; an older terminal sends neither and still records.
    await t.step("record_consent keeps the browser's user agent and page when sent", async () => {
      const res = await call("record_consent", { ...consent, user_agent: "Mozilla/5.0 test", page: "https://shop.example/kids" }, GUEST);
      assertEquals(res.status < 300, true, res.body);
      assertEquals((await psql("SELECT coalesce(user_agent, '-') || ' ' || coalesce(page, '-') FROM pronto_consent ORDER BY at")).out,
        "- -\nMozilla/5.0 test https://shop.example/kids");
    });
    await t.step("record_consent keeps when the reader chose, as the device's clock says", async () => {
      await psql("DELETE FROM pronto_consent");
      for (const chosen_at of ["2026-11-01T10:00:00Z", "2999-01-01T00:00:00Z", undefined]) {
        const res = await call("record_consent", { ...consent, chosen_at }, GUEST);
        assertEquals(res.status < 300, true, res.body);
      }
      assertEquals((await psql(`SELECT count(*) FILTER (WHERE chosen_at IN ('2026-11-01T10:00:00Z', '2999-01-01T00:00:00Z')) || ' ' || count(*) FILTER (WHERE chosen_at <= at) FROM pronto_consent`)).out, "2 2");
      await psql("DELETE FROM pronto_consent");
    });
    // Owner's rule: the latest choice is the last the server received. A
    // device's clock running behind does not keep its later grant from
    // standing, nor an earlier denial dated ahead from outranking it.
    await t.step("a grant that arrives last stands, whatever the device's clock says", async () => {
      const ahead = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
      assertEquals((await call("record_consent", { ...consent, advertising: "denied", chosen_at: ahead(6) }, GUEST)).status < 300, true);
      assertEquals((await call("record_consent", { ...consent, chosen_at: ahead(-5) }, GUEST)).status < 300, true);
      assertEquals((await call("record_attribution", { ...click, click_id: "late-grant" }, GUEST)).status < 300, true);
      assertEquals((await call("record_consent", { ...consent, advertising: "denied", chosen_at: ahead(-10) }, GUEST)).status < 300, true);
      assertEquals((await call("record_attribution", click, GUEST)).status, 403);
      await psql("DELETE FROM pronto_consent; DELETE FROM pronto_attribution");
    });
    // Regression: an answer was skipped if any earlier row held it, so a tab's
    // delayed grant that landed after another tab's denial stood, and this
    // tab's denial, re-sent after it, was dropped as already recorded.
    await t.step("a denial re-sent after a delayed grant is recorded and holds", async () => {
      const denial = { ...consent, advertising: "denied", chosen_at: "2026-11-21T10:00:02Z" };
      assertEquals((await call("record_consent", denial, GUEST)).status < 300, true);
      assertEquals((await call("record_consent", { ...consent, chosen_at: "2026-11-21T10:00:01Z" }, GUEST)).status < 300, true);
      assertEquals((await call("record_consent", denial, GUEST)).status < 300, true);
      assertEquals((await psql(`SELECT advertising FROM pronto_consent WHERE owner = '${GUEST}' ORDER BY at DESC LIMIT 1`)).out, "denied");
      assertEquals((await call("record_attribution", click, GUEST)).status, 403);
      await psql("DELETE FROM pronto_consent");
    });
    // Two tabs hear one answer, and each records it unless the other's
    // record is already remembered on the device: the answer is one row, also
    // when both calls arrive at once.
    await t.step("an answer already recorded for the owner is not a second row", async () => {
      const before = Number((await psql("SELECT count(*) FROM pronto_consent")).out);
      const answer = { ...consent, chosen_at: "2026-11-20T10:00:00Z" };
      for (let i = 0; i < 2; i++) assertEquals((await call("record_consent", answer, GUEST)).status < 300, true);
      const at_once = { ...consent, chosen_at: "2026-11-20T11:00:00Z" };
      for (const res of await Promise.all(Array.from({ length: 6 }, () => call("record_consent", at_once, GUEST)))) assertEquals(res.status < 300, true, res.body);
      assertEquals(Number((await psql("SELECT count(*) FROM pronto_consent")).out), before + 2);
    });
    await t.step("a renewal's denial is a source", async () => {
      const res = await call("record_consent", { advertising: "denied", version: "2", source: "renewal" }, GUEST);
      assertEquals(res.status < 300, true, res.body);
      assertEquals((await psql("SELECT count(*) FROM pronto_consent WHERE source = 'renewal'")).out, "1");
    });
    // Owner's rule: consent holds at the moment data leaves, and fails
    // closed. A stale or racing terminal's click after a denial is refused.
    await t.step("record_attribution refuses an owner whose latest choice is not a grant", async () => {
      for (const who of [GUEST, "00000000-0000-0000-0000-0000000000b2"]) {
        const res = await call("record_attribution", click, who);
        assertEquals(res.status, 403, res.body);
      }
      assertEquals((await psql("SELECT count(*) FROM pronto_attribution")).out, "0");
      assertEquals((await call("record_consent", { ...consent, version: "2" }, GUEST)).status < 300, true);
    });
    await t.step("record_attribution refuses a body owner", async () => {
      const res = await call("record_attribution", { ...click, owner: "someone-else" }, GUEST);
      assertEquals(res.status >= 400 && res.status < 500, true, res.body);
      assertEquals((await psql("SELECT count(*) FROM pronto_attribution")).out, "0");
    });
    await t.step("attribution is idempotent per (owner, kind, click_id) and derives the network", async () => {
      assertEquals((await call("record_attribution", click, GUEST)).status < 300, true);
      assertEquals((await call("record_attribution", click, GUEST)).status < 300, true);
      assertEquals((await psql("SELECT count(*) || ' ' || min(network) FROM pronto_attribution")).out, "1 google");
      assertEquals((await call("record_attribution", { ...click, kind: "fbclid", click_id: "IwAR" }, GUEST)).status < 300, true);
      assertEquals((await psql("SELECT network FROM pronto_attribution WHERE kind = 'fbclid'")).out, "meta");
    });
    await t.step("the API role cannot read either table", async () => {
      for (const table of ["pronto_consent", "pronto_attribution"]) {
        const res = await fetch(`http://127.0.0.1:${port}/crud/${table}`, { headers: { authorization: `Bearer ${await token(GUEST)}` } });
        await res.body?.cancel();
        assertEquals([401, 403].includes(res.status), true, `${table} answered ${res.status}`);
      }
    });
    // Electric reads the tables the cluster's default grants give it, and serves a shape of any table in its publication.
    await t.step("no role the default grants reach reads either table", async () => {
      for (const role of ["anon", "app_user", "service", "electric", "partner"]) {
        for (const table of ["pronto_consent", "pronto_attribution"]) {
          const res = await run("docker", ["exec", "-i", db, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], `SET ROLE ${role}; SELECT count(*) FROM ${table}`);
          assertEquals(res.ok, false, `${role} read ${table}`);
        }
      }
      assertEquals((await psql("SELECT count(*) FROM pg_publication_tables WHERE tablename LIKE 'pronto_%'")).out, "0");
    });
    await t.step("an anonymous call raises and writes no row", async () => {
      const before = (await psql("SELECT (SELECT count(*) FROM pronto_consent) || ' ' || (SELECT count(*) FROM pronto_attribution)")).out;
      for (const [rpc, body] of [["record_consent", consent], ["record_attribution", click]] as const) {
        const res = await call(rpc, body);
        assertEquals(res.status >= 400 && res.status < 500, true, res.body);
      }
      assertEquals((await psql("SELECT (SELECT count(*) FROM pronto_consent) || ' ' || (SELECT count(*) FROM pronto_attribution)")).out, before);
    });
    await t.step("a value outside the vocabulary is refused", async () => {
      assertEquals((await call("record_consent", { ...consent, advertising: "maybe" }, GUEST)).status >= 400, true);
      assertEquals((await call("record_attribution", { ...click, kind: "msclkid" }, GUEST)).status >= 400, true);
    });
    // A guest's token is free to mint, so what one owner may write is bounded.
    await t.step("an empty id, an oversized value or a future click is refused or clamped", async () => {
      const before = (await psql("SELECT (SELECT count(*) FROM pronto_consent) || ' ' || (SELECT count(*) FROM pronto_attribution)")).out;
      for (const [rpc, body] of [
        ["record_attribution", { ...click, click_id: "" }],
        ["record_attribution", { ...click, click_id: "x".repeat(513) }],
        ["record_attribution", { ...click, landing: "https://shop.example/" + "x".repeat(2048) }],
        ["record_consent", { ...consent, version: "x".repeat(65) }],
        ["record_consent", { ...consent, version: null }],
        ["record_attribution", { ...click, click_id: null }],
        ["record_attribution", { ...click, landing: null }],
        ["record_attribution", { ...click, clicked_at: null }],
      ] as const) assertEquals((await call(rpc, body, GUEST)).status, 400, `${rpc} ${JSON.stringify(body).slice(0, 80)}`);
      assertEquals((await psql("SELECT (SELECT count(*) FROM pronto_consent) || ' ' || (SELECT count(*) FROM pronto_attribution)")).out, before);
      assertEquals((await call("record_attribution", { ...click, click_id: "future", clicked_at: "2999-01-01T00:00:00Z" }, GUEST)).status < 300, true);
      assertEquals((await psql("SELECT clicked_at <= now() FROM pronto_attribution WHERE click_id = 'future'")).out, "t");
    });
    // Regression: the context is optional, and an oversized one refused the
    // whole call, so a withdrawal never reached the server and the grant stood.
    await t.step("a withdrawal with oversized context is recorded without it", async () => {
      const WIDE = "00000000-0000-0000-0000-0000000000d4";
      assertEquals((await call("record_consent", { ...consent, advertising: "denied", user_agent: "x".repeat(1025), page: "x".repeat(2049) }, WIDE)).status < 300, true);
      assertEquals((await psql(`SELECT advertising || ' ' || (user_agent IS NULL) || ' ' || (page IS NULL) FROM pronto_consent WHERE owner = '${WIDE}'`)).out, "denied true true");
    });
    // Regression: the two RPCs took different locks, so a click that read the
    // grant could commit after a withdrawal that committed first.
    await t.step("a click waits for a withdrawal in flight, then is refused", async () => {
      const RACE = "00000000-0000-0000-0000-0000000000e5";
      assertEquals((await call("record_consent", consent, RACE)).status < 300, true);
      const withdrawal = run("docker", ["exec", "-i", db, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], `BEGIN;
        SELECT set_config('request.jwt.claims', '{"sub":"${RACE}"}', true);
        SELECT public.record_consent('denied', '1', 'bar', NULL, NULL, now() + interval '1 minute');
        SELECT pg_sleep(2);
        COMMIT;`);
      await new Promise((r) => setTimeout(r, 700));
      assertEquals((await call("record_attribution", { ...click, click_id: "raced" }, RACE)).status, 403);
      await must(withdrawal);
      assertEquals((await psql(`SELECT count(*) FROM pronto_attribution WHERE owner = '${RACE}'`)).out, "0");
    });
    await t.step("one owner's recent rows are capped", async () => {
      const BUSY = "00000000-0000-0000-0000-0000000000c3";
      await must(psql(`INSERT INTO pronto_consent (owner, advertising, version, source) SELECT '${BUSY}', 'granted', '1', 'bar' FROM generate_series(1, 100);
        INSERT INTO pronto_attribution (owner, network, click_id, kind, landing, clicked_at) SELECT '${BUSY}', 'google', 'c' || i, 'gclid', 'https://shop.example/', now() FROM generate_series(1, 1000) i;`));
      assertEquals((await call("record_consent", consent, BUSY)).status, 429);
      assertEquals((await call("record_attribution", { ...click, click_id: "one-more" }, BUSY)).status, 429);
      // A reload re-sends the landing's clicks: one already held is no new row.
      assertEquals((await call("record_attribution", { ...click, click_id: "c1" }, BUSY)).status < 300, true);
      // Regression: the cap refused the withdrawal too, and the grant stood.
      assertEquals((await call("record_consent", { ...consent, advertising: "denied" }, BUSY)).status < 300, true);
      assertEquals((await psql(`SELECT advertising FROM pronto_consent WHERE owner = '${BUSY}' ORDER BY at DESC LIMIT 1`)).out, "denied");
      assertEquals((await call("record_consent", { ...consent, advertising: "denied" }, BUSY)).status, 429);
      // Once a withdrawal is the last choice received, the cap holds the next
      // denial, however far ahead the grant was dated.
      const AHEAD = "00000000-0000-0000-0000-0000000000f6";
      await must(psql(`INSERT INTO pronto_consent (owner, advertising, version, source, chosen_at) SELECT '${AHEAD}', 'granted', '1', 'bar', '2999-01-01' FROM generate_series(1, 100);`));
      assertEquals((await call("record_consent", { ...consent, advertising: "denied", source: "gpc" }, AHEAD)).status < 300, true);
      assertEquals((await call("record_consent", { ...consent, advertising: "denied", source: "gpc" }, AHEAD)).status, 429);
    });
  } finally {
    for (const name of [door, rest, db]) await run("docker", ["rm", "-f", name]);
    await run("docker", ["network", "rm", network]);
    await Deno.remove(dir, { recursive: true });
  }
} });
