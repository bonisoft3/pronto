import { fileURLToPath } from "node:url";
import { join } from "node:path";

// Every file the writer records reaches a fresh checkout, unless a .gitignore
// the writer itself wrote keeps it out. Regression: snapcards's unanchored
// `models/`, meant for its diffusion weights, also ignored rill/models/, so a
// clone held a Rill project whose metrics view named a model it lacked, and
// `git diff` after a generate stayed clean. --no-index: a file already
// tracked would otherwise pass while its siblings stay ignored.

const root = fileURLToPath(new URL("../../", import.meta.url));
const apps = join(root, "apps");

async function ignored(app: string, paths: string[]): Promise<{ path: string; source: string }[]> {
  const child = new Deno.Command("git", { args: ["check-ignore", "--no-index", "--verbose", "--stdin"], cwd: app, stdin: "piped", stdout: "piped", stderr: "piped" }).spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(paths.join("\n") + "\n"));
  await writer.close();
  const out = await child.output();
  // 1 is "none of them is ignored"; anything past it is git failing.
  if (out.code > 1) throw new Error(`git check-ignore in ${app}: ${new TextDecoder().decode(out.stderr)}`);
  // `source:line:pattern<TAB>path`; a `!pattern` matched re-includes the path.
  return new TextDecoder().decode(out.stdout).split("\n").filter(Boolean).flatMap((line) => {
    const [rule, path] = line.split("\t");
    const [source, , ...pattern] = rule.split(":");
    return pattern.join(":").startsWith("!") ? [] : [{ path, source }];
  });
}

Deno.test("every file an app's writer records is in a fresh checkout", async () => {
  const lost: string[] = [];
  for await (const entry of Deno.readDir(apps)) {
    if (!entry.isDirectory || entry.name.startsWith(".")) continue;
    const app = join(apps, entry.name);
    const manifest = await Deno.readTextFile(join(app, ".pronto/manifest.json")).catch((e) => {
      if (e instanceof Deno.errors.NotFound) return null;
      throw e;
    });
    if (manifest === null) continue;
    const written: string[] = JSON.parse(manifest).written;
    const own = new Set(written.filter((p) => p.endsWith(".gitignore")).map((p) => join(app, p)));
    for (const { path, source } of await ignored(app, written)) {
      // git names the rule's file from the repository's root.
      if (!own.has(join(root, source))) lost.push(`${entry.name}/${path} (${source})`);
    }
  }
  if (lost.length) throw new Error(`written but ignored, so no checkout has them:\n  ${lost.join("\n  ")}`);
});
