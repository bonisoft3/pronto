import { assertEquals, assertRejects, assertStringIncludes, assertThrows } from "jsr:@std/assert@1.0.11";
import { compileFunction, functionScript } from "./database-functions.ts";
import { run, terminal } from "./mecha-fixtures.ts";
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

// The emitted module is what the engine evaluates: the app's tests run it in
// omnishell's executor instead of compiling the rules themselves.
Deno.test("the function's script evaluates to the metered function the plv8 engine runs", () => {
  const script = functionScript({ name: "round", fuel: 10000 }, ROUND, terminal);
  let spent = 0;
  const fn = new Function("__fuel", "script", "return eval(script)")(() => spent++, script);
  assertEquals(fn(round), reshaped);
  assertEquals(spent > 0, true);
  assertStringIncludes(compileFunction({ name: "round", fuel: 10000 }, ROUND, terminal), JSON.stringify(script));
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
