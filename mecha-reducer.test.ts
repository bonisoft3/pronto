import { fileURLToPath } from "node:url";
import { assert, assertEquals, assertRejects, assertThrows } from "jsr:@std/assert@1.0.11";
import { cachedCompartment, compileMechaReducer, sesLockdownGuard } from "./mecha-reducer.ts";
import { ROOT, fixture, initial, request, run, runEngines, terminal } from "./mecha-fixtures.ts";

Deno.test("the SQL engine bootstraps SES inside a function and reuses it across transitions", async () => {
  const { compiled } = await fixture();
  const body = engineBody(compiled.sql);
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

const engineBody = (sql: string) => {
  const body = sql.match(/RETURNS text LANGUAGE plv8 AS \$mecha\$([\s\S]*?)\$mecha\$;/)?.[1];
  assert(body);
  return `return JSON.parse((function(input) {
${body}
})(JSON.stringify(input)));`;
};
const playInput = `{state: ${JSON.stringify(initial())}, event: ${JSON.stringify(request(0).event)}, context: {actor: "a", tier: "omnishell", now: 1000}, viewers: ["a", "b"]}`;

const globals = (extra: string) => `"use strict";\n${sesLockdownGuard(terminal.ses)}\n${extra}`;
const shim = (script: string, fuel = 10, identity = "probe") => cachedCompartment({ identity, script, fuel, message: "out of fuel", binding: "run" });
// A Compartment stand-in that counts evaluations, to check what a cache reuses without SES.
function fakeCage(script: () => unknown = () => () => () => "ok") {
  const cage = { constructed: 0, evaluated: 0, globals: {} as Record<string, unknown> };
  class Compartment {
    globalThis = {};
    constructor() { cage.constructed++; }
    evaluate() { cage.evaluated++; return script(); }
  }
  const call = (code: string) => new Function("globalThis", "Compartment", "harden", `${code}\nreturn run();`);
  return { cage, Compartment, call: (code: string) => call(code)(cage.globals, Compartment, (x: unknown) => x) };
}

// Evaluating the machine script per call cost most of a transition; one connection builds the compartment once.
Deno.test("the compartment is built once however many calls follow, and answers stay correct", () => {
  const { cage, call } = fakeCage();
  for (let i = 0; i < 5; i++) assertEquals(call(shim("script")), "ok");
  assertEquals([cage.constructed, cage.evaluated], [1, 1]);
});

// App rules may keep top-level state (Jessie allows let); one call's state must never reach another's.
Deno.test("the SQL engine runs the rules' top-level statements afresh on every call", async () => {
  const { spec, rules } = await fixture();
  const counting = await compileMechaReducer(spec, `let calls = 0;\n${rules.replace("deadline: now + 20000", "deadline: ++calls")}`, terminal);
  const answer = await runEngines({ m: engineBody(counting.sql) }, `
    const input = ${playInput};
    console.log(JSON.stringify([1, 2, 3].map(() => engines.m(input).state.deadline)));
  `);
  assertEquals(answer, [1, 1, 1]);
});

// The rules are evaluated inside the script that holds the platform's runtime; none of it may carry state across calls.
Deno.test("rules cannot keep state in the platform code their script holds", async () => {
  const { spec, rules } = await fixture();
  const leaking = (name: string) => compileMechaReducer(spec, `const box = ${name}.box || (${name}.box = {n: 0});\n${rules.replace("deadline: now + 20000", "deadline: ++box.n")}`, terminal);
  // A name the scanner refuses never reaches the script.
  await assertRejects(() => leaking("Statechart"), Error, "mecha rules reach Statechart");
  // Out of the rules' scope, and frozen: each call fails as the first did.
  for (const [name, refusal] of [["xstate", "TypeError: Cannot read properties of undefined (reading 'box')"], ["runtime", "TypeError: Cannot add property box, object is not extensible"]]) {
    const answer = await runEngines({ m: engineBody((await leaking(name)).sql) }, `
      const input = ${playInput};
      const attempt = () => { try { return engines.m(input).state.deadline; } catch (e) { return e.constructor.name + ": " + e.message; } };
      console.log(JSON.stringify([attempt(), attempt(), attempt()]));
    `);
    assertEquals(answer, [refusal, refusal, refusal]);
  }
});

// The meter is shared by every call on an entry, so each call must start from zero, also after a call that threw.
Deno.test("fuel is per call on one entry, and the module's top-level work counts toward it", async () => {
  const script = `() => { for (let i = 0; i < 8; i++) __fuel(); return n => { for (let i = 0; i < n; i++) __fuel(); return n; }; }`;
  const answer = await runEngines({ f: globals(`${shim(script)}\nreturn run(input);`) }, `
    const attempt = n => { try { return engines.f(n); } catch (e) { return e.message; } };
    console.log(JSON.stringify([attempt(2), attempt(3), attempt(2), attempt(2), attempt(3), attempt(1)]));
  `);
  assertEquals(answer, [2, "out of fuel", 2, 2, "out of fuel", 1]);
});

// CREATE OR REPLACE with other rules on an open connection must run the new rules, and leave one entry per machine.
Deno.test("a machine redefined in an open connection runs its new rules and keeps one cache entry", async () => {
  const { spec, rules, compiled } = await fixture();
  const changed = await compileMechaReducer(spec, rules.replace("deadline: now + 20000", "deadline: now + 30000"), terminal);
  const other = await compileMechaReducer({ ...spec, name: `${spec.name}_other` }, rules, terminal);
  const answer = await runEngines({ old: engineBody(compiled.sql), changed: engineBody(changed.sql), other: engineBody(other.sql) }, `
    const input = ${playInput};
    const deadline = name => engines[name](input).state.deadline;
    const seq = ["old", "changed", "old", "changed", "other"].map(deadline);
    console.log(JSON.stringify({seq, size: globalThis.__prontoCompartments.size}));
  `);
  assertEquals(answer, { seq: [21000, 31000, 21000, 31000, 21000], size: 2 });
});

// A build that throws must leave nothing cached, or the next call would run a half-built entry.
Deno.test("a compartment build that throws caches nothing and the next call builds again", () => {
  let evaluations = 0;
  const { cage, call } = fakeCage(() => { if (++evaluations === 1) throw new Error("boom"); return () => () => "ok"; });
  assertThrows(() => call(shim("script")), Error, "boom");
  assertEquals((cage.globals.__prontoCompartments as Map<string, unknown>).size, 0);
  assertEquals(call(shim("script")), "ok");
  assertEquals(call(shim("script")), "ok");
  assertEquals([cage.constructed, evaluations], [2, 2]);
});

Deno.test("reducer setup.guards accepts guard names containing limit", async () => {
  const { spec, rules } = await fixture();
  const bodies: Record<string, string> = {};
  const names = ["limit", "withinLimit", "over_limit"];
  for (const name of names) {
    const s2 = structuredClone(spec);
    s2.contracts = { ...s2.contracts, [name]: { reads: [], reason: name } };
    const prev = s2.states.playing.on.play.guard ?? [];
    s2.states.playing.on.play = { ...s2.states.playing.on.play, guard: [...prev, name] };
    const rules2 = rules.replace("return {", `return {\n  ${JSON.stringify(name)}: () => true,`);
    const compiled = await compileMechaReducer(s2, rules2, terminal);
    bodies[name] = engineBody(compiled.sql);
  }
  const answer = await runEngines(bodies, `
    const input = ${playInput};
    console.log(JSON.stringify(Object.keys(engines).map((k) => engines[k](input).kind)));
  `);
  assertEquals(answer, ["accepted", "accepted", "accepted"]);
});
