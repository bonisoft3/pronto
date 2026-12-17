import { assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { renderFunctions } from "./edge-functions.ts";
import { compileFunction } from "../database-functions.ts";
import { pljsTier } from "../../../libraries/mecha/packages/mecha-browser/fence.ts";
import { terminal } from "../mecha-fixtures.ts";
import { declared, functionApp, ROUND } from "../testdata/function-fixtures.ts";

const omnishell = new URL("../../omnishell", import.meta.url).pathname;

Deno.test("the edge installs the same SQL on new and retained directories", async () => {
  const app = await functionApp();
  try {
    const source = await renderFunctions(app, omnishell, declared);
    const { default: functions } = await import(`data:text/javascript,${encodeURIComponent(source)}`);
    assertEquals(Object.keys(functions).sort(), Object.keys(declared).sort());
    const migration = pljsTier(compileFunction({ name: "round", fuel: declared.round.fuel }, ROUND, terminal));
    assertStringIncludes(migration, "public.fn_round");
    assertStringIncludes(migration, "LANGUAGE plv8");
    assertStringIncludes(migration, functions.round);
    await assertRejects(() => renderFunctions(app, omnishell, { round: { fuel: 1, rules: "../round.js" } }), Error, "unsafe rules path");
  } finally {
    await Deno.remove(app, { recursive: true });
  }
});
