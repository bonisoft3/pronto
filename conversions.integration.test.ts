// Declared conversions through what the local stack runs: the emitted
// migrations in postgres, mecha's airlock (main.ts) over the emitted manifest
// and pronto's handlers, and the ads simulator behind a stand-in for the
// airlock's daprd, which hands each call to the bridge's simulator.
// Regression rationale: a row machine's BEFORE INSERT trigger runs for a row
// that ON CONFLICT then discards, so a reducer proposing an existing (name, key)
// would claim a second report of one conversion, and two orders sharing a key
// written at once both passed that check, so the second claim met the
// first's ledger key and aborted the second order's own write: the two now
// take the key's lock in turn, the second sees the first's row and proposes
// nothing, and the row's id stays its (name, key)'s; a uuid key compared with
// the text column uncast failed every write of the order; the claim reads
// consent and clicks, which no API role may read, so it must read them as their
// owner, whoever wrote the order; and a Conversion row an API role could write
// would be reported, so none may touch the table. A NULL key or value failed
// the order's own write (the row's id is the key's md5; amount is required),
// so such a row proposes nothing. The platforms' transaction id is the row's
// id, never the app's key, which may name a person. A grant under an older
// policy version was reported as consent to the current one. Meta's website
// events went out without the browser's user agent, and without a page
// address where no click gave one. The latest choice is the last the server
// received, whatever the device's clock said. Consent frozen at the claim
// sent a conversion whose person refused, or was erased, before the send. A
// value in major units was rounded into the outbox's integer amount, so 12.50
// was reported as 13. The buyer's raw address was stored and frozen into the
// ledger, and hashed alike for both platforms, which normalize it
// differently. A NULL currency failed the order's own write. It needs Docker.
import { assert, assertEquals, assertMatch } from "jsr:@std/assert@1.0.11";
import { cue, paymentProgram } from "./effects-fixtures.ts";
import { generateTypeAggregatesSQL, generateTypeSQL } from "./type-sql.ts";
import { createSimulator, type Recorded } from "./simulators/ads.ts";

const POSTGRES = "postgres:18-trixie@sha256:073e7c8b84e2197f94c8083634640ab37105effe1bc853ca4d5fbece3219b0e8";
const MECHA = new URL("../../libraries/mecha/", import.meta.url);
const AIRLOCK = new URL("services/airlock/", MECHA);
const SIMULATORS = new URL("./simulators/", import.meta.url);
// The realm's Date.parse takes RFC 3339 with its offset alone (mecha's compute/realm.ts).
const PLACED = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

const MACHINE = `
        pending: on: {pay: "charging", place: "placed", place_br: "placed_br"}
        charging: invoke: {src: "charge", onDone: "settled", onError: "failed"}
        settled: type: "final"
        failed: on: retry: "pending"
        placed: on: {reopen: "pending", brazil: "placed_br"}
        placed_br: on: reopen: "pending"`;
const CONVERSION = `Conversion: {table: "conversion", durability: "server", access: scope: "internal", fields: pronto.#conversionFields, uniques: pronto.#conversionUniques}`;

const program = ({ meta = true } = {}) =>
  paymentProgram({ machine: MACHINE, entity: CONVERSION })
    .replace("targets: []", `targets: ["docker"]`)
    .replace(
      `{name: "failure", type: "string"},`,
      `{name: "failure", type: "string", required: false},
          {name: "owner", type: "string"},
          {name: "email", type: "string", required: false},
          {name: "margin", type: "int64", required: false},
          {name: "ref", type: "uuid", required: false},
          {name: "cur", type: "string", required: false},`,
    ) + `
app: meta: ads: buy: google: {id: "AW-123", hosts: ["shop.example"], customer: "1234567890"}
${meta ? `app: meta: ads: buy: meta: pixel: "987654321"` : ""}
app: meta: privacy: policy: {url: "https://shop.example/privacy", version: "2"}
app: meta: ads: buy: conversions: print_paid: {entity: "Payment", when: "NEW.status IN ('placed', 'placed_br')", key: "NEW.ref", person: "NEW.owner", email: "NEW.email", value: {amount: "NEW.margin", currency: "'BRL'"}, google: action: "555"${meta ? `, meta: event: "Purchase"` : ""}}
app: meta: ads: buy: conversions: tip_paid: {entity: "Payment", when: "NEW.status = 'placed' AND NEW.owner = 'fay'", key: "NEW.ref::text || ':tip'", person: "NEW.owner", email: "NEW.email", value: {amount: "NEW.margin::numeric / 100", currency: "NEW.cur", minor: false}, google: action: "556"${meta ? `, meta: event: "Donate"` : ""}}
`;

type Files = Record<string, { format: string; text?: string; data?: unknown }>;
async function emitted(source: string): Promise<{ files: Files; migrations: string[] }> {
  const r = await cue(["export", "-", "-e", "{files: out, migrations: _cluster.state.migrations}", "--out", "json"], source);
  if (!r.success) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}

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

const hex = async (text: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))), (b) => b.toString(16).padStart(2, "0")).join("");

Deno.test("an app declaring only the Google destination emits no meta machine and no conversion-meta effect", async () => {
  const { files } = await emitted(program({ meta: false }));
  const manifest = files[".pronto/airlock/effects.json"].data as { effects: Record<string, unknown> };
  assertEquals(Object.keys(manifest.effects).sort(), ["charge", "conversion-google-ads"]);
  assertEquals(files[".pronto/database/migrations/010_machines.sql"].text!.includes("meta_status"), false);
  assertEquals(files["effects/conversion-meta.js"], undefined);
});

// What a release reads of the airlock's environment: the appliance its
// process-compose, built from the entrypoint's environment; k8s the names in
// compose's, with values from the release's own environment; gcp its secrets.
// The simulator's key is compose's default, read by none of them, and what a
// launch or integrate on the host loads before process-compose starts: with
// "simulator" in its place every Google conversion there retried unparsed.
Deno.test("the fixture key is the local stack's alone: compose's default and the host runners' environment", async () => {
  const { files } = await emitted(program());
  const fixture = JSON.parse(await Deno.readTextFile(new URL("ads-fixture-key.json", SIMULATORS))).client_email;
  const found: string[] = [];
  const walk = (v: unknown, at: string[]): void => {
    if (typeof v === "string" && v.includes(fixture)) found.push(at.join("."));
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) walk(x, [...at, k]);
  };
  walk(files, []);
  assertEquals(found, [".pronto/bayt/targets/airlock.json.data.targets".replace(".targets", "") + ".compose.environment.GOOGLE_DATA_MANAGER_KEY"].map(() => ".pronto/bayt/targets/airlock.json.data.compose.environment.GOOGLE_DATA_MANAGER_KEY"));
  // deno-lint-ignore no-explicit-any
  const airlock = (files[".pronto/bayt/targets/airlock.json"].data as any);
  assertMatch(airlock.compose.environment.GOOGLE_DATA_MANAGER_KEY, /^\$\{GOOGLE_DATA_MANAGER_KEY:-\{.*\}\}$/);
  assertEquals(airlock.entrypoint.env.GOOGLE_DATA_MANAGER_KEY, "${GOOGLE_DATA_MANAGER_KEY:-simulator}");
  const fixtureKey = (await Deno.readTextFile(new URL("ads-fixture-key.json", SIMULATORS))).trim();
  for (const verb of ["launch", "integrate"]) {
    // deno-lint-ignore no-explicit-any
    const loaded = JSON.stringify((files[`.pronto/bayt/targets/${verb}.json`].data as any).cmd).match(/load-env \('([A-Za-z0-9+/=]+)' \| decode base64/);
    assert(loaded, `${verb} on the host loads no local environment`);
    assertEquals(JSON.parse(atob(loaded[1])), { GOOGLE_DATA_MANAGER_KEY: fixtureKey });
  }
});

Deno.test({ name: "declared conversions are claimed once per destination and delivered to the ads simulator", sanitizeOps: false, sanitizeResources: false, fn: async (t) => {
  const { files, migrations } = await emitted(program());
  const text = (m: string) => files[m].text ?? (files[m].format === "type-sql" ? generateTypeSQL(files[m].data as { precision: number; scale: number }[]) : files[m].format === "type-aggregates-sql" ? generateTypeAggregatesSQL() : null) ?? (() => { throw new Error(`${m} has no text`); })();
  const container = `pronto-conversions-${crypto.randomUUID().slice(0, 8)}`;
  const dir = await Deno.makeTempDir();
  const sim = createSimulator({ publicKey: await Deno.readTextFile(new URL("ads-fixture-key.pem", SIMULATORS)) });
  // daprd's service invocation as the airlock calls it, routed where the
  // effect's docker sink goes: the ads bridge's simulator.
  const mesh = Deno.serve({ hostname: "127.0.0.1", port: 0, onListen() {} }, (req) => {
    const url = new URL(req.url);
    const path = url.pathname.replace(/^\/v1\.0\/invoke\/[^/]+\/method/, "");
    return sim.fetch(new Request(`http://ads-simulator:8080${path}${url.search}`, { method: req.method, headers: req.headers, body: req.body }));
  });
  const psql = (sql: string) => run("docker", ["exec", "-i", container, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres"], sql);
  const must = async (sql: string) => {
    const r = await psql(sql);
    if (!r.ok) throw new Error(r.err);
    return r.out;
  };
  let airlock: Deno.ChildProcess | undefined;
  try {
    const started = await run("docker", ["run", "-d", "--rm", "--name", container, "-p", "127.0.0.1::5432", "-e", "POSTGRES_PASSWORD=pw", POSTGRES, "-c", "wal_level=logical"]);
    if (!started.ok) throw new Error(started.err);
    for (let i = 0; !(await run("docker", ["exec", container, "pg_isready", "-qh", "127.0.0.1", "-U", "postgres"])).ok; i++) {
      if (i > 60) throw new Error("postgres did not start");
      await new Promise((r) => setTimeout(r, 500));
    }
    const port = (await run("docker", ["port", container, "5432"])).out.split("\n")[0].split(":").pop();
    // The database's steps in the order the cluster places them: the tenancy
    // floor, the app's, then Graphile, the airlock's ledger and its job key.
    for (const sql of [
      "CREATE ROLE app_user NOLOGIN;",
      await Deno.readTextFile(new URL("services/database/rls/rls.sql", MECHA)),
      ...[...migrations].sort((a, b) => a.split("/").pop()! < b.split("/").pop()! ? -1 : 1).map(text),
      await Deno.readTextFile(new URL("services/durex/graphile.sql", MECHA)),
      await Deno.readTextFile(new URL("services/ticker/schedule.sql", MECHA)) + await Deno.readTextFile(new URL("airlock.sql", AIRLOCK)),
      await Deno.readTextFile(new URL("job_key.sql", AIRLOCK)),
    ]) await must(sql);
    // What conduit reads: the app's publication, decoded from here on.
    await must(`SELECT 1 FROM pg_create_logical_replication_slot('feed', 'pgoutput')`);

    // Ana's latest clicks and her consent; Bo granted, then refused; Cy granted
    // under the policy's earlier version alone; Dee granted with no click; Eve
    // chose to refuse after granting, but the grant arrived last; Fay granted;
    // Hal and Ivy granted, before Hal refuses and Ivy is erased; Gus and Kim
    // granted, their emails a Gmail one and a blank one.
    await must(`
      INSERT INTO pronto_consent (owner, advertising, version, source, user_agent, page) VALUES ('ana', 'granted', '2', 'bar', 'Mozilla/5.0 ana', 'https://shop.example/'),
        ('dee', 'granted', '2', 'bar', 'Mozilla/5.0 dee', 'https://shop.example/kids'), ('fay', 'granted', '2', 'bar', 'Mozilla/5.0 fay', 'https://shop.example/'),
        ('hal', 'granted', '2', 'bar', 'Mozilla/5.0 hal', 'https://shop.example/'), ('ivy', 'granted', '2', 'bar', 'Mozilla/5.0 ivy', 'https://shop.example/'),
        ('gus', 'granted', '2', 'bar', 'Mozilla/5.0 gus', 'https://shop.example/'), ('kim', 'granted', '2', 'bar', 'Mozilla/5.0 kim', 'https://shop.example/'),
        ('lou', 'granted', '2', 'bar', 'Mozilla/5.0 lou', 'https://shop.example/');
      INSERT INTO pronto_consent (owner, advertising, version, source, at) VALUES ('bo', 'granted', '2', 'bar', now() - interval '1 hour'), ('bo', 'denied', '2', 'bar', now()),
        ('cy', 'granted', '1', 'bar', now() - interval '1 hour'), ('cy', 'denied', '2', 'renewal', now() - interval '2 hours');
      INSERT INTO pronto_consent (owner, advertising, version, source, chosen_at, at) VALUES
        ('eve', 'denied', '2', 'bar', now() - interval '10 minutes', now() - interval '5 minutes'),
        ('eve', 'granted', '2', 'bar', now() - interval '20 minutes', now());
      INSERT INTO pronto_attribution (owner, network, click_id, kind, landing, clicked_at) VALUES
        ('ana', 'google', 'Cj0-old', 'gclid', 'https://shop.example/old', now() - interval '2 days'),
        ('ana', 'google', 'Cj0-new', 'gclid', 'https://shop.example/?gclid=Cj0-new', now() - interval '1 hour'),
        ('ana', 'meta', 'IwAR-fb', 'fbclid', 'https://shop.example/?fbclid=IwAR-fb', '2026-11-26T12:00:00.250Z'),
        ('bo', 'google', 'Cj0-bo', 'gclid', 'https://shop.example/?gclid=Cj0-bo', now() - interval '1 hour');`);
    const one = "00000000-0000-0000-0000-000000000001";
    const two = "00000000-0000-0000-0000-000000000002";
    const three = "00000000-0000-0000-0000-000000000003";
    const four = "00000000-0000-0000-0000-000000000004";
    // Five has no key and six no value.
    const [five, six] = ["00000000-0000-0000-0000-000000000005", "00000000-0000-0000-0000-000000000006"];
    // Each order's key; three and four share one. Seven is Cy's, eight Dee's.
    const [r1, r2, r3] = ["10000000-0000-0000-0000-000000000001", "10000000-0000-0000-0000-000000000002", "10000000-0000-0000-0000-000000000003"];
    const [seven, r7] = ["00000000-0000-0000-0000-000000000007", "10000000-0000-0000-0000-000000000007"];
    const [eight, r8] = ["00000000-0000-0000-0000-000000000008", "10000000-0000-0000-0000-000000000008"];
    // Nine is Eve's; ten is Fay's, whose tip is declared in major units, and
    // eleven hers with no currency. Twelve is Hal's, thirteen Ivy's, fourteen
    // Gus's and fifteen Kim's.
    const [nine, r9] = ["00000000-0000-0000-0000-000000000009", "10000000-0000-0000-0000-000000000009"];
    const [ten, r10] = ["00000000-0000-0000-0000-000000000010", "10000000-0000-0000-0000-000000000010"];
    const [eleven, r11] = ["00000000-0000-0000-0000-000000000011", "10000000-0000-0000-0000-000000000011"];
    const [twelve, r12] = ["00000000-0000-0000-0000-000000000012", "10000000-0000-0000-0000-000000000012"];
    const [thirteen, r13] = ["00000000-0000-0000-0000-000000000013", "10000000-0000-0000-0000-000000000013"];
    const [fourteen, r14] = ["00000000-0000-0000-0000-000000000014", "10000000-0000-0000-0000-000000000014"];
    const [fifteen, r15] = ["00000000-0000-0000-0000-000000000015", "10000000-0000-0000-0000-000000000015"];
    // Sixteen is Lou's, a Gmail address nothing remains of for Google.
    const [sixteen, r16] = ["00000000-0000-0000-0000-000000000016", "10000000-0000-0000-0000-000000000016"];
    await must(`INSERT INTO payment (id, status, total, owner, email, margin, ref) VALUES
      ('${one}', 'pending', 10, 'ana', ' Ana@Example.com ', 1990, '${r1}'), ('${two}', 'pending', 10, 'bo', NULL, 500, '${r2}'),
      ('${three}', 'pending', 10, 'bo', NULL, 700, '${r3}'), ('${four}', 'pending', 10, 'bo', NULL, 700, '${r3}'),
      ('${five}', 'pending', 10, 'ana', NULL, 300, NULL), ('${six}', 'pending', 10, 'ana', NULL, NULL, '10000000-0000-0000-0000-000000000006'),
      ('${seven}', 'pending', 10, 'cy', 'cy@example.com', 900, '${r7}'), ('${eight}', 'pending', 10, 'dee', 'Dee.D+kids@Example.com', 400, '${r8}'),
      ('${nine}', 'pending', 10, 'eve', 'eve@example.com', 600, '${r9}'), ('${ten}', 'pending', 10, 'fay', 'fay@example.com', 1250, '${r10}');
      UPDATE payment SET cur = 'BRL' WHERE id = '${ten}';
      INSERT INTO payment (id, status, total, owner, email, margin, ref) VALUES
      ('${eleven}', 'pending', 10, 'fay', 'fay@example.com', 800, '${r11}'), ('${twelve}', 'pending', 10, 'hal', 'hal@example.com', 100, '${r12}'),
      ('${thirteen}', 'pending', 10, 'ivy', 'ivy@example.com', 100, '${r13}'), ('${fourteen}', 'pending', 10, 'gus', E' Jane.Doe+shop@GMail.com\\t', 100, '${r14}'),
      ('${fifteen}', 'pending', 10, 'kim', '  ', 100, '${r15}'), ('${sixteen}', 'pending', 10, 'lou', '+x@gmail.com', 100, '${r16}');`);
    // The writer is an API role, which may not read the telemetry tables.
    const write = (id: string, status: string) => must(`BEGIN; SET LOCAL ROLE app_user; UPDATE payment SET status = '${status}' WHERE id = '${id}'; COMMIT;`);
    const claims = async () => (await must(`SELECT key FROM airlock.external_effect_ledger ORDER BY key`)).split("\n").filter(Boolean);

    let conversion = "";
    await t.step("an order reaching placed writes one Conversion row and claims one ledger key per destination", async () => {
      await write(one, "placed");
      const rows = (await must(`SELECT id || ' ' || name || ' ' || key || ' ' || person || ' ' || amount || ' ' || currency || ' ' || minor FROM conversion`)).split("\n");
      assertEquals(rows.length, 1);
      conversion = rows[0].split(" ")[0];
      assertEquals(rows[0], `${conversion} print_paid ${r1} ana 1990 BRL true`);
      assertEquals(conversion, await must(`SELECT md5('print_paid:${r1}')::uuid`));
      assertEquals(await claims(), [`conversion-google-ads:${conversion}`, `conversion-meta:${conversion}`]);
      const google = JSON.parse(await must(`SELECT input FROM airlock.external_effect_ledger WHERE key = 'conversion-google-ads:${conversion}'`));
      assertMatch(google.at, PLACED);
      assertEquals({ ...google, at: undefined }, {
        id: conversion, key: r1, name: "print_paid", person: "ana", amount: 1990, currency: "BRL", minor: true, at: undefined,
        email: await hex("ana@example.com"), click: { kind: "gclid", click_id: "Cj0-new" },
        customer: "1234567890", login: null, action: "555",
      });
      const meta = JSON.parse(await must(`SELECT input FROM airlock.external_effect_ledger WHERE key = 'conversion-meta:${conversion}'`));
      assertEquals([meta.pixel, meta.event, meta.landing, meta.fbclick], ["987654321", "Purchase", "https://shop.example/?fbclid=IwAR-fb", { click_id: "IwAR-fb", clicked_ms: 1795694400250 }]);
      assertEquals([meta.email, meta.user_agent, meta.page], [await hex("ana@example.com"), "Mozilla/5.0 ana", "https://shop.example/"]);
      assertEquals(await must(`SELECT count(*) FROM airlock.external_effect_ledger WHERE input::text ILIKE '%ana@example%'`), "0");
    });

    // The change feed carried the Conversion table, and every pipeline's
    // carrier mapping refused its rows' instant, logging each row whole at
    // ERROR, buyer's email and person with it. Nothing reads it from the bus.
    await t.step("the change feed carries the order and never its Conversion row", async () => {
      const published = (await must(`SELECT tablename FROM pg_publication_tables WHERE pubname = 'test_effects_cdc' ORDER BY 1`)).split("\n");
      assert(published.includes("payment"), published.join(","));
      assert(!published.includes("conversion"), published.join(","));
      const fed = await must(`SELECT coalesce(string_agg(encode(data, 'escape'), ''), '') FROM pg_logical_slot_peek_binary_changes('feed', NULL, NULL, 'proto_version', '1', 'publication_names', 'test_effects_cdc')`);
      assert(fed.includes("payment"), "the order's write reached the feed");
      assert(!fed.includes("conversion"), "a Conversion row reached the feed");
    });

    await t.step("re-entering placed, then placed_br, adds no row and no claim", async () => {
      await write(one, "pending");
      await write(one, "placed");
      await write(one, "placed_br");
      assertEquals(await must(`SELECT count(*) FROM conversion`), "1");
      assertEquals(await claims(), [`conversion-google-ads:${conversion}`, `conversion-meta:${conversion}`]);
      assertEquals(await must(`SELECT count(*) FROM graphile_worker._private_jobs`), "2");
    });

    await t.step("no API role reads, writes, changes or removes a Conversion row", async () => {
      // An app with sign-in grants app_user table DML, leaving RLS to block it,
      // while anon holds SELECT alone so writes fail at table privileges too.
      await must(`GRANT SELECT, INSERT, UPDATE, DELETE ON conversion TO app_user`);
      for (const role of ["anon", "app_user"]) {
        const as = (sql: string) => psql(`BEGIN; SET LOCAL ROLE ${role}; ${sql}; COMMIT;`);
        const forged = await as(`INSERT INTO conversion (id, name, key, person, amount, currency, minor, at) VALUES (gen_random_uuid(), 'print_paid', 'forged', 'ana', 1, 'BRL', true, now())`);
        assertEquals(forged.ok, false);
        assertMatch(forged.err, role === "anon" ? /permission denied/ : /row-level security/);
        assertEquals((await as(`SELECT count(*) FROM conversion`)).out, "0");
        if (role === "anon") {
          for (const dml of [
            `UPDATE conversion SET email_meta = 'x'`,
            `DELETE FROM conversion`,
          ]) {
            const refused = await as(dml);
            assertEquals(refused.ok, false);
            assertMatch(refused.err, /permission denied/);
          }
        } else {
          assertEquals((await as(`WITH u AS (UPDATE conversion SET email_meta = 'x' RETURNING 1) SELECT count(*) FROM u`)).out, "0");
          assertEquals((await as(`WITH d AS (DELETE FROM conversion RETURNING 1) SELECT count(*) FROM d`)).out, "0");
        }
      }
      assertEquals(await must(`SELECT count(*) || ',' || bool_and(email_meta = '${await hex("ana@example.com")}') FROM conversion`), "1,true");
      assertEquals(await claims(), [`conversion-google-ads:${conversion}`, `conversion-meta:${conversion}`]);
    });

    await t.step("two orders sharing a key, written at once, both commit and claim once", async () => {
      // The first holds the key's lock uncommitted; the second waits on it,
      // then finds the first's row.
      const first = run("docker", ["exec", "-i", container, "psql", "-qtAX", "-v", "ON_ERROR_STOP=1", "-U", "postgres"],
        `BEGIN; SET LOCAL ROLE app_user; UPDATE payment SET status = 'placed' WHERE id = '${three}'; SELECT pg_sleep(2); COMMIT;`);
      for (let i = 0; (await must(`SELECT count(*) FROM pg_stat_activity WHERE wait_event = 'PgSleep'`)) !== "1"; i++) {
        if (i > 200) throw new Error("the first write never held its lock");
        await new Promise((r) => setTimeout(r, 25));
      }
      const second = psql(`BEGIN; SET LOCAL ROLE app_user; UPDATE payment SET status = 'placed' WHERE id = '${four}'; COMMIT;`);
      for (let i = 0; (await must(`SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND wait_event = 'advisory'`)) !== "1"; i++) {
        if (i > 200) throw new Error("the second write never waited on the key's lock");
        await new Promise((r) => setTimeout(r, 25));
      }
      const [a, b] = await Promise.all([first, second]);
      assertEquals([a.ok, b.ok], [true, true], a.err + b.err);
      const id = await must(`SELECT md5('print_paid:${r3}')::uuid`);
      assertEquals(await must(`SELECT count(*) FROM conversion WHERE key = '${r3}'`), "1");
      assertEquals((await claims()).filter((k) => k.endsWith(id)), [`conversion-google-ads:${id}`, `conversion-meta:${id}`]);
      assertEquals(await must(`SELECT string_agg(status, ',' ORDER BY id) FROM payment WHERE id IN ('${three}', '${four}')`), "placed,placed");
    });

    await t.step("an order with no key or no value is written and reports nothing", async () => {
      const before = await claims();
      await write(five, "placed");
      await write(six, "placed");
      assertEquals(await must(`SELECT string_agg(status, ',' ORDER BY id) FROM payment WHERE id IN ('${five}', '${six}')`), "placed,placed");
      assertEquals(await must(`SELECT count(*) FROM conversion WHERE person = 'ana'`), "1");
      assertEquals(await claims(), before);
    });

    await t.step("each destination stores its own hash of the email, and a blank one is none", async () => {
      await write(fourteen, "placed");
      await write(fifteen, "placed");
      // Google drops a Gmail local part's dots and +suffix; Meta trims and lowercases alone.
      assertEquals(await must(`SELECT email_google || ' ' || email_meta FROM conversion WHERE key = '${r14}'`),
        `${await hex("janedoe@gmail.com")} ${await hex("jane.doe+shop@gmail.com")}`);
      assertEquals(await must(`SELECT coalesce(email_google, 'null') || ' ' || coalesce(email_meta, 'null') FROM conversion WHERE key = '${r15}'`), "null null");
      await write(sixteen, "placed");
      assertEquals(await must(`SELECT coalesce(email_google, 'null') || ' ' || email_meta FROM conversion WHERE key = '${r16}'`), `null ${await hex("+x@gmail.com")}`);
    });

    await t.step("an order with no currency is written and reports nothing of it", async () => {
      await write(eleven, "placed");
      assertEquals(await must(`SELECT status FROM payment WHERE id = '${eleven}'`), "placed");
      assertEquals(await must(`SELECT string_agg(name, ',' ORDER BY name) FROM conversion WHERE key LIKE '${r11}%'`), "print_paid");
    });

    await t.step("a person who refuses, or is erased, after the claim and before the send", async () => {
      await write(twelve, "placed");
      await write(thirteen, "placed");
      await must(`INSERT INTO pronto_consent (owner, advertising, version, source) VALUES ('hal', 'denied', '2', 'bar'); DELETE FROM pronto_consent WHERE owner = 'ivy';`);
    });

    // What the simulator recorded of one conversion, by the row's id.
    const reported = async (key: string, api: "google" | "meta") => {
      const id = await must(`SELECT id FROM conversion WHERE key = '${key}'`);
      // deno-lint-ignore no-explicit-any
      return sim.recorded.filter((r: Recorded) => r.api === api && ((r.body as any).events?.[0]?.transactionId ?? (r.body as any).data?.[0]?.event_id) === id);
    };

    const settled = async (key: string) => {
      for (let i = 0; i < 120; i++) {
        const status = await must(`SELECT google_status || ',' || meta_status FROM conversion WHERE key = '${key}'`);
        if (status === "sent,sent" || status.includes("failed")) return status;
        await new Promise((r) => setTimeout(r, 250));
      }
      throw new Error(`conversion ${key} did not settle`);
    };

    await t.step("the airlock delivers each claim to the simulator, and both statuses end sent", async () => {
      await Deno.mkdir(`${dir}/effects`);
      await Deno.writeTextFile(`${dir}/effects.json`, JSON.stringify(files[".pronto/airlock/effects.json"].data));
      await Deno.writeTextFile(`${dir}/config.json`, JSON.stringify(files["config.json"].data));
      for (const n of ["conversion-google-ads", "conversion-meta"]) await Deno.writeTextFile(`${dir}/effects/${n}.js`, files[`effects/${n}.js`].text!);
      await Deno.writeTextFile(`${dir}/effects/charge.js`, "export async function issue() { return { done: {} }; }\n");
      airlock = new Deno.Command(Deno.execPath(), {
        args: ["run", "--config", new URL("deno.json", AIRLOCK).pathname, "--frozen", "--unstable-worker-options", "--allow-net", "--allow-read", "--allow-env", "--allow-sys", new URL("main.ts", AIRLOCK).pathname],
        env: {
          DATABASE_URL: `postgres://postgres:pw@127.0.0.1:${port}/postgres`,
          MESH_URL: `http://127.0.0.1:${mesh.addr.port}`,
          AIRLOCK_DIR: dir,
          // The local stack's deployment, whose conversion sinks are the ads simulator.
          PRONTO_DEPLOYMENT: "dev",
          PORT: "0",
          GOOGLE_DATA_MANAGER_KEY: (await Deno.readTextFile(new URL("ads-fixture-key.json", SIMULATORS))).trim(),
          META_CAPI_TOKEN: "simulator",
        },
        stdout: "inherit",
        stderr: "inherit",
      }).spawn();
      assertEquals(await settled(r1), "sent,sent");
      const [google, meta] = [await reported(r1, "google"), await reported(r1, "meta")];
      assertEquals(google.length, 1);
      // deno-lint-ignore no-explicit-any
      const ingest = google[0].body as any;
      assertEquals(ingest.destinations, [{ operatingAccount: { accountType: "GOOGLE_ADS", accountId: "1234567890" }, loginAccount: { accountType: "GOOGLE_ADS", accountId: "1234567890" }, productDestinationId: "555" }]);
      assertEquals(ingest.events[0].transactionId, conversion);
      assertEquals(ingest.events[0].conversionValue, 19.9);
      assertEquals(ingest.events[0].adIdentifiers, { gclid: "Cj0-new" });
      assertEquals(ingest.events[0].userData, { userIdentifiers: [{ emailAddress: await hex("ana@example.com") }] });
      assertEquals(meta.length, 1);
      assertEquals(meta[0].pixel, "987654321");
      assertEquals(meta[0].headers.authorization, "Bearer simulator");
      // deno-lint-ignore no-explicit-any
      const event = (meta[0].body as any).data[0];
      assertEquals([event.event_id, event.event_name, event.user_data.fbc, event.event_source_url], [conversion, "Purchase", "fb.1.1795694400250.IwAR-fb", "https://shop.example/?fbclid=IwAR-fb"]);
      assertEquals(event.user_data.client_user_agent, "Mozilla/5.0 ana");
    });

    await t.step("with consent refused, both end sent as skipped and the simulator records nothing", async () => {
      await write(two, "placed");
      assertEquals(await settled(r2), "sent,sent");
      const outcomes = await must(`SELECT l.outcome->'data' FROM airlock.external_effect_ledger l JOIN conversion c ON l.row->>'id' = c.id::text WHERE c.key = '${r2}' ORDER BY l.key`);
      assertEquals(outcomes.split("\n").map((o) => JSON.parse(o)), [{ skipped: "consent" }, { skipped: "consent" }]);
      assertEquals([...await reported(r2, "google"), ...await reported(r2, "meta")], []);
    });

    await t.step("a grant under the policy's earlier version reports nothing", async () => {
      await write(seven, "placed");
      assertEquals(await settled(r7), "sent,sent");
      const outcomes = await must(`SELECT l.outcome->'data' FROM airlock.external_effect_ledger l JOIN conversion c ON l.row->>'id' = c.id::text WHERE c.key = '${r7}' ORDER BY l.key`);
      assertEquals(outcomes.split("\n").map((o) => JSON.parse(o)), [{ skipped: "consent" }, { skipped: "consent" }]);
      assertEquals([...await reported(r7, "google"), ...await reported(r7, "meta")], []);
    });

    await t.step("a conversion with no click reaches Meta with the consent row's page and user agent", async () => {
      await write(eight, "placed");
      assertEquals(await settled(r8), "sent,sent");
      const meta = await reported(r8, "meta");
      assertEquals(meta.length, 1);
      // deno-lint-ignore no-explicit-any
      const event = (meta[0].body as any).data[0];
      assertEquals([event.event_source_url, event.user_data.client_user_agent, "fbc" in event.user_data], ["https://shop.example/kids", "Mozilla/5.0 dee", false]);
      // Outside Gmail, Google's hash keeps the local part's dots and +suffix.
      // deno-lint-ignore no-explicit-any
      assertEquals((await reported(r8, "google")).map((r) => (r.body as any).events[0].userData.userIdentifiers[0].emailAddress), [await hex("dee.d+kids@example.com")]);
    });

    await t.step("a grant the server received after a denial chosen later is the choice", async () => {
      await write(nine, "placed");
      assertEquals(await settled(r9), "sent,sent");
      assertEquals((await reported(r9, "google")).length, 1);
    });

    await t.step("a refusal or an erasure after the claim is honoured at the send", async () => {
      for (const key of [r12, r13]) {
        assertEquals(await settled(key), "sent,sent");
        const outcomes = await must(`SELECT l.outcome->'data' FROM airlock.external_effect_ledger l JOIN conversion c ON l.row->>'id' = c.id::text WHERE c.key = '${key}' ORDER BY l.key`);
        assertEquals(outcomes.split("\n").map((o) => JSON.parse(o)), [{ skipped: "consent" }, { skipped: "consent" }]);
      }
      for (const key of [r12, r13]) assertEquals([...await reported(key, "google"), ...await reported(key, "meta")], []);
    });

    await t.step("a value declared in major units is kept in minor ones and reported exactly", async () => {
      await write(ten, "placed");
      const tip = `${r10}:tip`;
      assertEquals(await must(`SELECT amount || ' ' || minor FROM conversion WHERE key = '${tip}'`), "1250 true");
      assertEquals(await settled(tip), "sent,sent");
      const id = await must(`SELECT id FROM conversion WHERE key = '${tip}'`);
      // deno-lint-ignore no-explicit-any
      const google = sim.recorded.filter((r: Recorded) => r.api === "google").map((r) => (r.body as any).events[0]).find((e) => e.transactionId === id);
      assertEquals(google.conversionValue, 12.5);
      // deno-lint-ignore no-explicit-any
      const meta = sim.recorded.filter((r: Recorded) => r.api === "meta").map((r) => (r.body as any).data[0]).find((e) => e.event_id === id);
      assertEquals(meta.custom_data.value, 12.5);
    });
  } finally {
    if (airlock) {
      airlock.kill("SIGTERM");
      await airlock.status;
    }
    await mesh.shutdown();
    await run("docker", ["rm", "-f", container]);
    await Deno.remove(dir, { recursive: true });
  }
} });
