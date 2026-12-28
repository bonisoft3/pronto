import { PGlite } from "npm:@electric-sql/pglite@0.5.17";
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { type Catalog, CATALOG_SQL, unrecorded } from "./sql-recorded.ts";

const db = await PGlite.create();
const catalog = (await db.query<{ json_build_object: Catalog }>(CATALOG_SQL)).rows[0].json_build_object;
await db.close();
const read = (expression: string) => unrecorded(`SELECT ${expression};`, catalog);

// The catalog was keyed by name alone, so AT TIME ZONE was refused as the clock
// for sharing timezone() with AT LOCAL, and age(a, b) for sharing it with age(a).
Deno.test("a call is judged by the overloads its argument count reaches", async () => {
  for (const recorded of [
    "machine_clock() AT TIME ZONE 'America/Sao_Paulo'",
    "age(a, b)",
    "make_interval(days => 1)",
    "to_timestamp(1.5)",
    "concat_ws(',', a, b, c)",
    "percentile_cont(0.5) WITHIN GROUP (ORDER BY a)",
    "count(*)",
    "to_char(a, '\"today\"')",
    "upper('now')",
    "age('2026-01-01', a)",
    "min('due today'::text)",
    "min('due ' || 'today')",
    "date_trunc('day', CASE WHEN label = 'today' THEN a ELSE b END)",
    "date_trunc('day', (SELECT max(a) FROM r WHERE label = 'today'))",
  ]) assertEquals(await read(recorded), [], recorded);

  for (const [clock, finding] of [
    ["machine_clock() AT LOCAL", "timezone(), the transaction's clock"],
    ["age(a)", "age(), the transaction's clock"],
    ["now() AT TIME ZONE 'America/Sao_Paulo'", "now(), the transaction's clock"],
    ["pg_catalog.date(machine_clock())", "casts to date, whose input reads the session"],
    // Stable with two arguments: it reads the session's zone.
    ["pg_catalog.timestamptz(a, b)", "casts to timestamptz, whose input reads the session"],
    ["random()", "random(), which the catalog marks volatile"],
    ["random(1, 6)", "random(), which the catalog marks volatile"],
    // Postgres casts an untyped literal to the type the overload takes.
    ["age(a, CASE WHEN machine_clock() < 'now' THEN b ELSE c END)", "sets an instant beside 'now'"],
    ["$$today$$ <= machine_clock()", "sets an instant beside 'today'"],
    ["machine_clock() BETWEEN a AND 'now'", "sets an instant beside 'now'"],
    ["age($$now$$, to_timestamp(0))", "gives age() 'now'"],
    ["age(a, coalesce('Today 10:00', b))", "gives age() 'Today'"],
    ["age(a, nullif('now', b))", "gives age() 'now'"],
    ["age(a, timestamptz_in('now', 0, -1))", "timestamptz_in(), the transaction's clock"],
    ["age(a, 'now'::unknown)", "gives age() 'now'"],
    ["age(a, CASE WHEN c THEN b ELSE 'now' END)", "gives age() 'now'"],
    ["date_trunc('day', 'tomorrow')", "gives date_trunc() 'tomorrow'"],
    // A count no overload takes is held to the strictest of them.
    ["random(1, 2, 3)", "random(), which the catalog marks volatile"],
    ["age(a, b, c)", "age(), the transaction's clock"],
  ]) {
    const found = await read(clock);
    assertEquals(found.length, 1, `${clock}: ${found.join("; ")}`);
    assertStringIncludes(found[0], finding);
  }
});

Deno.test("a zone's civil day is read from the machine's clock without a cast", async () => {
  assertEquals(await unrecorded(`CREATE FUNCTION f() RETURNS trigger LANGUAGE plpgsql AS $x$
    DECLARE t timestamp := machine_clock() AT TIME ZONE 'America/Sao_Paulo';
    BEGIN
      NEW.day := make_date(extract(year FROM t)::int, extract(month FROM t)::int, extract(day FROM t)::int);
      RETURN NEW;
    END $x$;`, catalog), []);
});

// Postgres casts a time to a timetz unasked, and AT TIME ZONE gives a timetz the
// zone's offset on the transaction's date: the same row converts differently in
// winter and in summer.
Deno.test("AT TIME ZONE converts only what the text shows to be an instant", async () => {
  const zoned = (value: string) => read(`(${value}) AT TIME ZONE 'America/New_York'`);
  for (const value of [
    "machine_clock()",
    "hybrid_turn.clock()",
    "machine_clock() + make_interval(days => 1)",
    "date_trunc('month', machine_clock())",
    "date_trunc('day', machine_clock() AT TIME ZONE 'UTC')",
    "make_timestamp(2026, 1, 1, 0, 0, 0)",
    "to_timestamp(epoch)",
  ]) assertEquals(await zoned(value), [], value);

  for (const value of [
    "opens_at",
    "make_time(12, 0, 0)",
    "opens_at + interval '1 hour'",
    "make_interval(hours => 1) + opens_at",
    "opens_at + (to_timestamp(1) - to_timestamp(0))",
    "max(opens_at)",
    "timetz_in('12:00+00', 0, -1)",
    "$$now$$",
    "(SELECT t FROM json_to_record('{}') AS r(t timetz))",
  ]) {
    const found = await zoned(value);
    assertStringIncludes(found.join("; "), "may be a time of day", value);
  }
});
