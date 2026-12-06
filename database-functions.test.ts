import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "jsr:@std/assert@1.0.11";
import { compileFunction, functionScript } from "./database-functions.ts";
import { run, runEngines, terminal } from "./mecha-fixtures.ts";
import { reshaped, ROUND, round } from "./testdata/function-fixtures.ts";
import { emitFiles, paymentProgram } from "./effects-fixtures.ts";

Deno.test("a function compiles to a plv8 engine behind a wrapper every tier declares", () => {
  const sql = compileFunction({ name: "round", fuel: 10000 }, ROUND, terminal);
  assertStringIncludes(sql, "CREATE OR REPLACE FUNCTION pronto_functions.round(input jsonb) RETURNS jsonb LANGUAGE plv8");
  assertStringIncludes(sql, "CREATE OR REPLACE FUNCTION public.fn_round(input jsonb)");
});

Deno.test("the SQL function initializes SES and reuses it for successive calls", async () => {
  const sql = compileFunction({ name: "round", fuel: 10000 }, ROUND, terminal);
  const body = sql.match(/LANGUAGE plv8 AS \$function\$([\s\S]*?)\$function\$;/)?.[1];
  assertEquals(typeof body, "string");
  const result = await run("deno", ["eval", "--no-config", `
    const fn = new Function("input", ${JSON.stringify(body)});
    console.log(JSON.stringify([fn(${JSON.stringify(round)}), fn(${JSON.stringify(round)})]));
  `]);
  assertEquals(result.ok, true, result.err);
  assertEquals(JSON.parse(result.out), [reshaped, reshaped]);
});

// The emitted module is what the app's tests run in omnishell's executor
// instead of compiling the rules themselves.
Deno.test("the function's script evaluates to the metered function `.pronto/functions.json` carries", () => {
  const script = functionScript({ name: "round", fuel: 10000 }, ROUND, terminal);
  let spent = 0;
  const fn = new Function("__fuel", "script", "return eval(script)")(() => spent++, script);
  assertEquals(fn(round), reshaped);
  assertEquals(spent > 0, true);
});

Deno.test("a function's declaration and module are refused before they compile", () => {
  const compile = (spec: { name: string; fuel: number; endowments?: string[] }, source = ROUND) => () => compileFunction(spec, source, terminal);
  assertThrows(compile({ name: "Round", fuel: 1 }), Error, "invalid function name");
  assertThrows(compile({ name: "round", fuel: 0 }), Error, "invalid fuel");
  assertThrows(compile({ name: "round", fuel: 1000001 }), Error, "invalid fuel");
  assertThrows(compile({ name: "round", fuel: 1, endowments: ["Cheerio"] }), Error, "endowments are not supported");
  assertThrows(compile({ name: "round", fuel: 1 }, "(x) => Date.now()"), Error, "reaches");
  assertThrows(compile({ name: "round", fuel: 1 }, "({ x: 1 })"), Error, "must end in an arrow");
});

Deno.test("a function engine rejects a stale PLV8 SES runtime instead of running on older intrinsics", () => {
  const sql = compileFunction({ name: "round", fuel: 10000 }, ROUND, terminal);
  const body = sql.match(/LANGUAGE plv8 AS \$function\$([\s\S]*?)\$function\$;/)?.[1];
  if (!body) throw new Error("missing function body");
  const invoke = new Function("input", "g", body.replaceAll("globalThis", "g"));
  const staleGlobal = {};
  Object.defineProperty(staleGlobal, "__prontoHybridSES", { value: true });
  assertThrows(() => invoke(round, staleGlobal), Error, "stale PLV8 SES runtime; reconnect");
});

Deno.test("a program's functions are one migration and one local module file the writer compiles, and the schema refuses a bad declaration", async () => {
  const program = (decl: string) => paymentProgram().replace("    effects: charge: {", `    functions: ${decl}\n    effects: charge: {`);
  const files = await emitFiles(program(`round: {rules: "rules/round.js", fuel: 10000, note: "a provider's round"}`)) as unknown as Record<string, { format?: string; data?: unknown }>;
  const functions = { round: { rules: "rules/round.js", fuel: 10000, note: "a provider's round" } };
  assertEquals(files["services/database/migrations/009_functions.sql"], { format: "function-sql", data: { functions } });
  assertEquals(files[".pronto/functions.json"], { format: "function-local", data: { functions } });
  await assertRejects(() => emitFiles(program(`Round: {rules: "rules/round.js", fuel: 10000, note: "n"}`)));
  await assertRejects(() => emitFiles(program(`round: {rules: "rules/round.js", fuel: 0, note: "n"}`)));
  await assertRejects(() => emitFiles(program(`round: {rules: "../round.js", fuel: 1, note: "n"}`)));
});

const functionBody = (spec: { name: string; fuel: number }, source = ROUND) =>
  compileFunction(spec, source, terminal).match(/LANGUAGE plv8 AS \$function\$([\s\S]*?)\$function\$;/)![1];


// App modules may keep top-level state (Jessie allows let and mutable const); one call's state must never reach another's.
Deno.test("a function engine runs the module's top-level statements afresh on every call", async () => {
  const counter = functionBody({ name: "counter", fuel: 10000 }, "let n = 0;\n(input) => ({ n: ++n })");
  const seen = functionBody({ name: "seen", fuel: 10000 }, "const seen = [];\n(input) => { seen.push(input.who); return { seen }; }");
  const answer = await runEngines({ counter, seen }, `
    const who = name => engines.seen({who: name});
    console.log(JSON.stringify({counts: [1, 2, 3].map(() => engines.counter({}).n), alice: who("alice"), bob: who("bob")}));
  `);
  assertEquals(answer, { counts: [1, 1, 1], alice: { seen: ["alice"] }, bob: { seen: ["bob"] } });
});

// Platform code is built once per connection, not per call; the answers must stay right across calls.
Deno.test("a function engine builds its compartment once per connection and keeps one entry per function", async () => {
  const answer = await runEngines({ round: functionBody({ name: "round", fuel: 10000 }) }, `
    const answers = [1, 2, 3, 4, 5].map(() => engines.round(${JSON.stringify(round)}));
    console.log(JSON.stringify({answers, size: globalThis.__prontoCompartments.size}));
  `);
  assertEquals(answer, { answers: Array(5).fill(reshaped), size: 1 });
});

// The meter is shared by every call on an entry, so each call must start from zero, also after a call that threw.
Deno.test("a function engine's fuel is per call on one entry: a spinning call exhausts it, the next light call passes", async () => {
  const module = functionBody({ name: "spin", fuel: 1000 }, "(input) => { while (input.spin) {} return { ok: true }; }");
  const answer = await runEngines({ f: module }, `
    const attempt = input => { try { return engines.f(input); } catch (e) { return e.message; } };
    console.log(JSON.stringify([attempt({spin: false}), attempt({spin: true}), attempt({spin: false}), attempt({spin: true}), attempt({spin: false})]));
  `);
  assertEquals(answer, [{ ok: true }, "function spin: fuel exhausted", { ok: true }, "function spin: fuel exhausted", { ok: true }]);
});

// Top-level statements run on every call, so their work is the call's to pay for, not a free build step.
Deno.test("a function engine charges the module's top-level work to every call's fuel", async () => {
  const module = functionBody({ name: "heavy", fuel: 1000 }, "let s = 0;\nfor (let i = 0; i < 2000; i++) { s++; };\n(input) => s");
  const answer = await runEngines({ f: module }, `
    const attempt = () => { try { return engines.f({}); } catch (e) { return e.message; } };
    console.log(JSON.stringify([attempt(), attempt(), attempt()]));
  `);
  assertEquals(answer, Array(3).fill("function heavy: fuel exhausted"));
});
