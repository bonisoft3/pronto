import { fileURLToPath } from "node:url";
import { assert, assertEquals, assertThrows } from "jsr:@std/assert@1.0.11";
import { compileMechaReducer, sesLockdownGuard } from "./mecha-reducer.ts";
import { ROOT, fixture, initial, request, run, terminal } from "./mecha-fixtures.ts";

Deno.test("the SQL engine bootstraps SES inside a function and reuses it across transitions", async () => {
  const { compiled } = await fixture();
  const body = compiled.sql.match(/RETURNS jsonb LANGUAGE plv8 AS \$mecha\$([\s\S]*?)\$mecha\$;/)?.[1];
  assert(body);
  // A bundle's top-level strict directive is lost when embedded inside the SES guard.
  const result = await run("deno", ["eval", "--no-config", `
    const engine = new Function("input", await new Response(Deno.stdin.readable).text());
    const input = {state: ${JSON.stringify(initial())}, event: ${JSON.stringify(request(0).event)}, context: {actor: "a", tier: "omnishell", now: 1000}, viewers: ["a", "b"]};
    const first = engine(input);
    const second = engine({...input, state: first.state, event: ${JSON.stringify(request(1, "play", { card: 3 }).event)}, context: {...input.context, actor: "b"}});
    console.log(JSON.stringify([first.kind, second.kind, second.state.plays.length]));
  `], body);
  assert(result.ok, result.err);
  assertEquals(JSON.parse(result.out), ["accepted", "accepted", 2]);
});

Deno.test("SES lockdown guard fails loudly when an existing session holds a different SES bundle digest", () => {
  const guard = sesLockdownGuard(terminal.ses);
  // Simulate an older PLV8 backend session locked down before an SES upgrade.
  const child = new Function(`
    const g = { lockdown() {} };
    Object.defineProperty(g, "__prontoHybridSES", { value: true });
    ${guard.replaceAll("globalThis", "g")}
  `);
  assertThrows(() => child(), Error, "stale PLV8 SES runtime; reconnect");
});

Deno.test("SQL entropy omits UUID version and variant nibbles and fills byte boundaries", async () => {
  const { spec, rules } = await fixture();
  const sizes = [1, 15, 16, 31, 1024];
  const functions: string[] = [];
  for (const entropy of sizes) {
    const name = `entropy_${entropy}`;
    const compiled = await compileMechaReducer(
      { ...spec, name, entropy },
      rules, terminal,
    );
    const draw = compiled.sql.match(
      /CREATE OR REPLACE FUNCTION hybrid_\w+\.draw\(\)[\s\S]*?\$draw\$;/,
    )?.[0];
    assert(draw);
    functions.push(`CREATE SCHEMA hybrid_${name}; ${draw}`);
  }
  const result = await run(
    "deno",
    [
      "run",
      "-A",
      "--no-lock",
      "--config",
      fileURLToPath(new URL("libraries/mecha/packages/mecha-edge/deno.json", ROOT)),
      "-",
    ],
    `
    import { PGlite } from "@electric-sql/pglite";
    const db = await PGlite.create();
    try {
      await db.exec("CREATE SCHEMA entropy_source; CREATE FUNCTION entropy_source.gen_random_uuid() RETURNS uuid LANGUAGE sql VOLATILE AS $$ SELECT '01234567-89ab-4cde-8f01-23456789abcd'::uuid $$; SET search_path = entropy_source, pg_catalog;");
      await db.exec(${JSON.stringify(functions.join("\n"))});
      const results = [];
      for (const size of ${JSON.stringify(sizes)}) {
        const {rows} = await db.query('SELECT hybrid_entropy_' + size + '.draw() AS entropy');
        results.push(rows[0].entropy);
      }
      console.log(JSON.stringify(results));
    } finally {
      await db.close();
    }
  `,
  );
  assert(result.ok, result.err);
  const randomHex = "0123456789abcdef0123456789abcd";
  assertEquals(
    JSON.parse(result.out),
    sizes.map((bytes) =>
      randomHex.repeat(Math.ceil(bytes * 2 / 30)).slice(0, bytes * 2)
    ),
  );
});
