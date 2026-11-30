// generate over a real app, as experiments/pronto-bench/grader/mutation.py
// runs it: the idioms app with its identities stripped, so mint writes every
// rule's cases as it does for a new app, then each CEL operator applied to the
// first match on a rule's line. Every mutant must fail generate.

import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const decoder = new TextDecoder();

async function copy(from: string, to: string): Promise<void> {
  await Deno.mkdir(to, { recursive: true });
  for await (const entry of Deno.readDir(from)) {
    if ([".bayt", ".task", "node_modules", "dist", "bayt.cue", "bayt.json"].includes(entry.name)) continue;
    if (entry.isDirectory) await copy(join(from, entry.name), join(to, entry.name));
    else if (entry.isFile) await Deno.copyFile(join(from, entry.name), join(to, entry.name));
    else throw new Error(`unsupported fixture entry: ${join(from, entry.name)}`);
  }
}

Deno.test("each CEL mutation operator fails generate once mint has written the rule's cases", async () => {
  const app = await Deno.makeTempDir({ dir: join(repo, "apps"), prefix: ".cel-cases-" });
  const generate = async () => {
    const out = await new Deno.Command(Deno.execPath(), {
      args: ["run", "--no-check", "--config", join(repo, "plugins/pronto/deno.json"), "--allow-read", "--allow-write=.", "--allow-run", "--allow-env", join(repo, "plugins/pronto/write.ts"), "."],
      cwd: app,
      env: { ...Deno.env.toObject(), MISE_TRUSTED_CONFIG_PATHS: repo },
      stdout: "piped",
      stderr: "piped",
    }).output();
    return { ok: out.success, text: decoder.decode(out.stderr) };
  };
  try {
    await copy(join(repo, "apps/idioms"), app);
    await Deno.writeTextFile(join(app, "place.cue"), `package idioms\n\nbuild: meta: dir: ${JSON.stringify(`apps/${app.split("/").pop()}`)}\n`);
    await Deno.remove(join(app, ".pronto/identity.json"));
    const path = join(app, "program.cue");
    const stripped = (await Deno.readTextFile(path))
      .replace(/\{ordinal: \d+, /g, "{")
      .replace(/^\t\t\tid: "0x[0-9a-f]+"\n/gm, "")
      // A rule the third operator reaches.
      .replace("this.size() >= 1 && this.size() <= 80", "this.size() > 0 && this.size() <= 80");
    await Deno.writeTextFile(path, stripped);
    const minted = await generate();
    assert(minted.ok, minted.text);
    const program = await Deno.readTextFile(path);
    assertStringIncludes(program, 'cel: "this >= -99 && this <= 99", admits: [-99, 99], refuses: [-100, 100]');
    assertStringIncludes(program, 'cel: "this.size() > 0 && this.size() <= 80", admits: ["a", strings.Repeat("a", 80)], refuses: ["", strings.Repeat("a", 81)]');
    const lines = program.split("\n");
    const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
    for (const [line, op, to] of [
      [at('name: "n", type: "int32", cel: "this >= -99'), />=/, ">"],
      [at('name: "n", type: "int32", cel: "this >= -99'), /<=/, "<"],
      [at('name: "n", type: "int32", cel: "this >= -99'), / && /, " || "],
      [at('name: "title"'), /size\(\) > 0/, "size() >= 0"],
    ] as const) {
      const mutant = lines.with(line, lines[line].replace(op, to));
      assert(mutant[line] !== lines[line], `${op} reaches no rule on line ${line + 1}`);
      await Deno.writeTextFile(path, mutant.join("\n"));
      const run = await generate();
      assertEquals(run.ok, false, `${mutant[line].trim()} passed generate`);
      assertStringIncludes(run.text, "a rule and its examples change together");
    }
  } finally {
    await Deno.remove(app, { recursive: true });
  }
});
