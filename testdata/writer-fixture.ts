import { fileURLToPath } from "node:url";
import { join } from "node:path";

export const repo = fileURLToPath(new URL("../../../", import.meta.url));
export const writer = join(repo, "plugins/pronto/write.ts");

export async function copyJsfb(app: string): Promise<void> {
  await copyApp(join(repo, "apps/jsfb"), app);
  const dir = `apps/${app.replaceAll("\\", "/").split("/").pop()}`;
  await Deno.writeTextFile(join(app, "place.cue"), `package jsfb\n\nbuild: meta: dir: ${JSON.stringify(dir)}\n`);
}

async function copyApp(source: string, target: string): Promise<void> {
  await Deno.mkdir(target, { recursive: true });
  // Bayt indexes sibling projects; fixtures must not register the copied app's graph.
  for await (const entry of Deno.readDir(source)) {
    if ([".bayt", ".task", "node_modules", "dist", "bayt.cue"].includes(entry.name)) {
      continue;
    }
    const from = join(source, entry.name), to = join(target, entry.name);
    if (entry.isDirectory) await copyApp(from, to);
    else if (entry.isFile) await Deno.copyFile(from, to);
    else throw new Error(`unsupported fixture entry: ${from}`);
  }
}
