import { join } from "node:path";

export async function prepareCatalogFixture(app: string) {
  const shell = new URL("../../../../apps/idioms/shell/", import.meta.url);
  await Deno.mkdir(join(app, "shell/screens"), { recursive: true });
  await Deno.mkdir(join(app, ".pronto"), { recursive: true });
  await Deno.writeTextFile(join(app, "ir.html"), "<!doctype html><html><body></body></html>");
  for (const file of ["index.html", "shell.css", "design.css"]) {
    await Deno.copyFile(new URL(file, shell), join(app, "shell", file));
  }
}

if (import.meta.main) await prepareCatalogFixture(Deno.args[0]);
