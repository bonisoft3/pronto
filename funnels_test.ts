// The funnel models testdata/emit/events/funnels.cue pins, run in the DuckDB the lake
// writer pins over a fixture lake.events, and the refusal of funnels where no
// events land.
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { DuckDBInstance } from "npm:@duckdb/node-api@1.5.6-r.1";
import { EVENTS_COLUMNS } from "@bonisoft3/mecha/services/lake/event.ts";
import { checkRillModels } from "./check-sql.ts";
import { cue, paymentProgram } from "./effects-fixtures.ts";

const here = import.meta.dirname!;

const models = new Map<string, Promise<string>>();
const model = (name: string) => models.get(name) ?? models.set(name, exported(name)).get(name)!;

async function exported(name: string): Promise<string> {
  const out = await new Deno.Command("cue", {
    args: ["export", "./testdata/emit/events", "-e", `_funnelFiles[".pronto/rill/models/${name}.sql"].text`, "--out", "text"],
    cwd: here,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!out.success) throw new Error(new TextDecoder().decode(out.stderr));
  return new TextDecoder().decode(out.stdout);
}

type Row = [id: string, type: string, name: string, anonymous: string, user: string | null, at: string, received: string, deck?: string];

// One hour's window. g1 converts, its cards.open delivered twice; g2's steps
// arrive in reverse, and its one in-order cards.open is the wrong deck; g3's
// first visit's hour ends before its signup, but its second visit converts
// within its own hour, and counts: a guest id outlives a visit, so a funnel
// anchored on an actor's first step one would lose every returning visitor; g4 browses as a guest and signs in before cards.open; g5 is a
// person throughout.
const rows: Row[] = [
  ["00000000-0000-4000-8000-000000000001", "page", "/", "g1", null, "10:00", "10:00:01"],
  ["00000000-0000-4000-8000-000000000002", "track", "cards.open", "g1", null, "10:10", "10:10:01", "starter"],
  ["00000000-0000-4000-8000-000000000002", "track", "cards.open", "g1", null, "10:10", "10:12:00", "starter"],
  ["00000000-0000-4000-8000-000000000003", "track", "intent.signup", "g1", null, "10:20", "10:20:01"],
  ["00000000-0000-4000-8000-000000000003", "track", "intent.signup", "g1", null, "10:20", "10:25:00"],
  ["00000000-0000-4000-8000-000000000011", "track", "intent.signup", "g2", null, "09:50", "09:50:01"],
  ["00000000-0000-4000-8000-000000000012", "track", "cards.open", "g2", null, "09:55", "09:55:01", "starter"],
  ["00000000-0000-4000-8000-000000000013", "page", "/", "g2", null, "10:00", "10:00:01"],
  ["00000000-0000-4000-8000-000000000014", "track", "cards.open", "g2", null, "10:05", "10:05:01", "pro"],
  ["00000000-0000-4000-8000-000000000021", "page", "/", "g3", null, "10:00", "10:00:01"],
  ["00000000-0000-4000-8000-000000000022", "track", "cards.open", "g3", null, "10:30", "10:30:01", "starter"],
  ["00000000-0000-4000-8000-000000000023", "page", "/", "g3", null, "11:05", "11:05:01"],
  ["00000000-0000-4000-8000-000000000024", "track", "cards.open", "g3", null, "11:10", "11:10:01", "starter"],
  ["00000000-0000-4000-8000-000000000025", "track", "intent.signup", "g3", null, "11:30", "11:30:01"],
  ["00000000-0000-4000-8000-000000000031", "page", "/", "g4", null, "10:00", "10:00:01"],
  ["00000000-0000-4000-8000-000000000032", "track", "cards.open", "g4", "p1", "10:05", "10:05:01", "starter"],
  ["00000000-0000-4000-8000-000000000033", "track", "intent.signup", "g4", "p1", "10:10", "10:10:01"],
  ["00000000-0000-4000-8000-000000000041", "page", "/", "g5", "p2", "10:00", "10:00:01"],
  ["00000000-0000-4000-8000-000000000042", "track", "cards.open", "g5", "p2", "10:05", "10:05:01", "starter"],
  ["00000000-0000-4000-8000-000000000043", "track", "intent.signup", "g5", "p2", "10:10", "10:10:01"],
];

const literal = (v: string | null) => v === null ? "NULL" : `'${v.replaceAll("'", "''")}'`;
const stamp = (t: string) => `TIMESTAMPTZ '2026-11-27 ${t.length === 5 ? `${t}:00` : t}+00'`;

async function lake() {
  const con = await (await DuckDBInstance.create(":memory:")).connect();
  await con.run("SET TimeZone = 'UTC'; ATTACH ':memory:' AS lake");
  await con.run(`CREATE TABLE lake.events (${EVENTS_COLUMNS})`);
  await con.run(`INSERT INTO lake.events (message_id, type, name, anonymous_id, user_id, "at", properties, received_at) VALUES ${
    rows.map(([id, type, name, anonymous, user, at, received, deck]) =>
      `(${literal(id)}, ${literal(type)}, ${literal(name)}, ${literal(anonymous)}, ${literal(user)}, ${stamp(at)}, ${
        literal(JSON.stringify(deck ? { deck } : {}))
      }, ${stamp(received)})`
    ).join(", ")
  }`);
  await con.run(`CREATE VIEW events_dedup AS ${await model("events_dedup")}`);
  return con;
}

Deno.test("events_dedup keeps each message once, as first received", async () => {
  const con = await lake();
  const kept = (await con.runAndReadAll(
    `SELECT count(*)::INTEGER AS n, count(DISTINCT message_id)::INTEGER AS ids,
            max(received_at) FILTER (WHERE message_id = '00000000-0000-4000-8000-000000000002')::VARCHAR AS received
       FROM events_dedup`,
  )).getRowObjectsJson();
  assertEquals(kept, [{ n: 18, ids: 18, received: "2026-11-27 10:10:01+00" }]);
});

Deno.test("a funnel by guest counts each actor at the steps it reached in order within the window", async () => {
  const con = await lake();
  const result = await con.runAndReadAll(await model("funnel_signup"));
  assertEquals(result.columnNames(), ["step", "stage", "event", "entrants"]);
  assertEquals(result.columnTypes().map(String), ["INTEGER", "VARCHAR", "VARCHAR", "BIGINT"]);
  assertEquals(result.getRowObjectsJson(), [
    { step: 1, stage: "1. page:/", event: "page:/", entrants: "5" },
    { step: 2, stage: "2. cards.open", event: "cards.open", entrants: "4" },
    { step: 3, stage: "3. intent.signup", event: "intent.signup", entrants: "4" },
  ]);
});

// g4's first page view was a guest's: by person, only p2 entered.
Deno.test("a funnel by person counts only steps taken signed in", async () => {
  const con = await lake();
  assertEquals((await con.runAndReadAll(await model("funnel_signup_person"))).getRowObjectsJson(), [
    { step: 1, stage: "1. page:/", event: "page:/", entrants: "1" },
    { step: 2, stage: "2. cards.open", event: "cards.open", entrants: "1" },
    { step: 3, stage: "3. intent.signup", event: "intent.signup", entrants: "1" },
  ]);
});

// Regression: the stage was the step's event alone, so two steps on one event
// were one stage, and the metrics view's sum(entrants) grouped by it drew one
// bar of 5 + 1. g2 opens a starter deck and then a pro one within the hour.
Deno.test("two steps on one event stay two stages through the metrics view's grouping", async () => {
  const con = await lake();
  const grouped = await con.runAndReadAll(
    `SELECT stage, any_value(event) AS event, sum(entrants)::INTEGER AS entrants FROM (${await model("funnel_decks")}) GROUP BY stage ORDER BY stage`,
  );
  assertEquals(grouped.getRowObjectsJson(), [
    { stage: "1. cards.open", event: "cards.open", entrants: 5 },
    { stage: "2. cards.open", event: "cards.open", entrants: 1 },
  ]);
});

Deno.test("funnels without events are refused: there is no lake to read", async () => {
  const program = paymentProgram() +
    `app: meta: funnels: signup: {steps: [{event: "page:/"}, {event: "intent.signup"}], window: "1 days"}\n`;
  const { success, stderr } = await cue(["export", "-", "-e", "out", "--out", "json"], program);
  assertEquals(success, false);
  assertStringIncludes(stderr, "meta.funnels read the events lake: declare meta.events");
});

// An empty meta.funnels emitted a canvas of no rows.
Deno.test("an empty meta.funnels is refused", async () => {
  const program = paymentProgram() +
    `app: meta: {events: {}, funnels: {}}\napp: capabilities: auth: {required: false, service: "/auth"}\n`;
  const { success, stderr } = await cue(["export", "-", "-e", "out", "--out", "json"], program);
  assertEquals(success, false);
  assertStringIncludes(stderr, "meta.funnels declares no funnel: name one, or leave meta.funnels out");
});

// A `where` is pasted into the model, so DuckDB, not squawk's Postgres
// parser, is what holds it: the lint binds every rill/ model against the
// lake's columns, so a misspelled column fails there and not in Rill.
// The app sits under pronto so its mise config's DuckDB pin answers the lint,
// as an app's own pin does: a system temp dir pins nothing, and CI's mise has
// no global DuckDB to fall back on.
Deno.test("a model DuckDB cannot plan is a lint finding, and the emitted ones are none", async () => {
  const app = await Deno.makeTempDir({ dir: import.meta.dirname });
  try {
    await Deno.mkdir(`${app}/.pronto/rill/models`, { recursive: true });
    await Deno.writeTextFile(`${app}/.pronto/rill/models/funnel_signup.sql`, await model("funnel_signup"));
    await Deno.writeTextFile(`${app}/.pronto/rill/models/events_dedup.sql`, await model("events_dedup"));
    await Deno.writeTextFile(`${app}/.pronto/rill/models/funnel_broken.sql`, "SELECT 1 FROM events_dedup WHERE (properties->>'deck' = )");
    // DuckDB's planner refuses these with errors of other classes, which the
    // lint threw on instead of reporting; a second statement ran unchecked.
    await Deno.writeTextFile(
      `${app}/.pronto/rill/models/funnel_pattern.sql`,
      (await model("funnel_signup")).replace("properties->>'deck' = 'starter'", "regexp_matches(name, '[unclosed')"),
    );
    await Deno.writeTextFile(`${app}/.pronto/rill/models/funnel_limit.sql`, "SELECT 1 FROM events_dedup LIMIT 'x'");
    await Deno.writeTextFile(`${app}/.pronto/rill/models/funnel_range.sql`, "SELECT 1 FROM events_dedup LIMIT 2147483647::INTEGER + 1");
    await Deno.writeTextFile(`${app}/.pronto/rill/models/funnel_two.sql`, "SELECT 1 FROM events_dedup; SELECT 2");
    // Rill's DuckDB fetches no extension and reads no file, so neither may the lint's.
    await Deno.writeTextFile(`${app}/.pronto/rill/models/funnel_file.sql`, "SELECT * FROM read_text('/etc/hosts')");
    await Deno.writeTextFile(
      `${app}/.pronto/rill/models/funnel_typo.sql`,
      (await model("funnel_signup")).replace("properties->>'deck'", "propertes->>'deck'"),
    );
    const found = await checkRillModels(app, [
      ".pronto/rill/models/events_dedup.sql",
      ".pronto/rill/models/funnel_broken.sql",
      ".pronto/rill/models/funnel_file.sql",
      ".pronto/rill/models/funnel_limit.sql",
      ".pronto/rill/models/funnel_pattern.sql",
      ".pronto/rill/models/funnel_range.sql",
      ".pronto/rill/models/funnel_signup.sql",
      ".pronto/rill/models/funnel_two.sql",
      ".pronto/rill/models/funnel_typo.sql",
    ], EVENTS_COLUMNS);
    assertEquals(found.map((f) => f.path), [
      ".pronto/rill/models/funnel_broken.sql",
      ".pronto/rill/models/funnel_file.sql",
      ".pronto/rill/models/funnel_limit.sql",
      ".pronto/rill/models/funnel_pattern.sql",
      ".pronto/rill/models/funnel_range.sql",
      ".pronto/rill/models/funnel_two.sql",
      ".pronto/rill/models/funnel_typo.sql",
    ]);
    assertStringIncludes(found[0].message, "syntax error");
    assertStringIncludes(found[1].message, "Permission Error");
    assertStringIncludes(found[2].message, "Conversion Error");
    assertStringIncludes(found[3].message, "Invalid Input Error: missing ]");
    assertStringIncludes(found[4].message, "Out of Range Error");
    assertStringIncludes(found[5].message, "syntax error");
    assertStringIncludes(found[6].message, "propertes");
  } finally {
    await Deno.remove(app, { recursive: true });
  }
});
