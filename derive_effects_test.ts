// The fact rows derive writes for an effect's handler, which lint's denylist
// joins: a denied name reached, and a grant the effect declared excepted.

import { assertEquals } from "jsr:@std/assert@1.0.11";
import { effectModules, SHIPPED_HANDLERS } from "./derive.ts";

async function app(handlers: Record<string, string>): Promise<string> {
  const dir = await Deno.makeTempDir();
  await Deno.mkdir(`${dir}/effects`);
  for (const [name, source] of Object.entries(handlers)) await Deno.writeTextFile(`${dir}/effects/${name}.js`, source);
  return dir;
}

Deno.test("a handler's reach is a fact row in the effect role, its declared endowments excepted", async () => {
  const dir = await app({
    charge: `export const issue = async (input, sink) => ({ done: await Crypto.digest("SHA-256", new TextEncoder().encode(input.id)) });`,
    leak: `export const issue = async (input) => fetch(input.url);`,
  });
  try {
    assertEquals(await effectModules(dir, { charge: { endowments: ["Crypto", "TextEncoder"] }, leak: {} }, false), [
      { path: "effects/charge.js", references: [], completion: "exports", role: "effect" },
      { path: "effects/leak.js", references: ["fetch"], completion: "exports", role: "effect" },
    ]);
    assertEquals((await effectModules(dir, { charge: {} }, false))[0].references, ["Crypto", "TextEncoder"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// A handler pronto ships is read from pronto, since derive runs before emit
// writes its copy into the app: an app's first generate with conversions failed
// on a handler that was not yet its file.
Deno.test("a handler pronto ships is read from pronto's effects, not the app's", async () => {
  const dir = await app({});
  try {
    const [row] = await effectModules(dir, { "conversion-meta": { endowments: ["Crypto", "TextEncoder"] } }, true);
    assertEquals(row, { path: "effects/conversion-meta.js", references: [], completion: "exports", role: "effect" });
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// Only the framework's handlers are pronto's, the names emit.cue embeds: any
// file under pronto's effects/ answered every effect of that name before.
Deno.test("an app effect outside the framework's handlers is read from the app", async () => {
  const embedded = await new Deno.Command("cue", { args: ["export", ".", "-e", "[for n, _ in _frameworkHandlers {n}]", "--out", "json"], cwd: new URL(".", import.meta.url), stdout: "piped", stderr: "piped" }).output();
  if (!embedded.success) throw new Error(new TextDecoder().decode(embedded.stderr));
  assertEquals([...SHIPPED_HANDLERS], JSON.parse(new TextDecoder().decode(embedded.stdout)));
  const dir = await app({ "conversion-meta_test": `export const issue = async (input) => fetch(input.url);` });
  try {
    assertEquals((await effectModules(dir, { "conversion-meta_test": {} }, true))[0].references, ["fetch"]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

// Emit writes pronto's handlers only where conversions are declared
// (_frameworkEffects), so an app without them that names an effect
// conversion-meta keeps its own handler, and derive reads that one.
Deno.test("without conversions declared, an effect named as pronto's is the app's own", async () => {
  const dir = await app({ "conversion-meta": `export const issue = async (input) => fetch(input.url);` });
  try {
    assertEquals((await effectModules(dir, { "conversion-meta": {} }, false))[0].references, ["fetch"]);
    assertEquals((await effectModules(dir, { "conversion-meta": { endowments: ["Crypto", "TextEncoder"] } }, true))[0].references, []);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
