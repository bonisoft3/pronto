// Cross-package contracts import mecha, app fixtures or subdirectories the
// build stage does not copy (identity/); the repo tier checks them.
const excluded = new Set(["cel-guard-boundary.integration.test.ts", "effect-machine.test.ts", "lifecycle-pglite.test.ts", "mecha-coverage.test.ts", "mecha-coverage.integration.test.ts", "mecha-row-coverage.test.ts", "endowments_test.ts", "mecha-snapshot.test.ts", "mecha-snapshot-materialize.test.ts", "mecha-snapshot-fixture.ts", "mecha-edge.integration.test.ts", "access.integration.test.ts", "duckstream-columns_test.ts", "database-functions-edge.integration.test.ts", "isolate-pdf.test.ts", "token-roles.integration.test.ts", "unaccent.integration.test.ts", "secret-seal.test.ts", "external-effects.integration.test.ts", "mecha-airlock.integration.test.ts", "funnels_test.ts", "deployments.test.ts"]);
const files = [...Deno.readDirSync(".")]
  .filter((entry) => entry.isFile && entry.name.endsWith(".ts") && !excluded.has(entry.name))
  .map((entry) => entry.name)
  .sort();
if (files.length === 0) throw new Error("no Pronto TypeScript files to check");

const result = await new Deno.Command(Deno.execPath(), {
  args: ["check", "--config", "deno.json", ...files],
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
}).spawn().status;
if (!result.success) Deno.exit(result.code);
