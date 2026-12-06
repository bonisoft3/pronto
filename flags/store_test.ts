import { assertEquals, assertRejects } from "@std/assert";
import { PGlite } from "@electric-sql/pglite";

Deno.test("seeding keeps live overrides, rejects a removed variant atomically and retires flags by release", async () => {
  const db = await PGlite.create();
  try {
    await db.exec("CREATE ROLE anon");
    await db.exec(await Deno.readTextFile(new URL("../../../libraries/mecha/services/database/rls/rls.sql", import.meta.url)));
    await db.exec("CREATE ROLE app_user");
    await db.exec(await Deno.readTextFile(new URL("./store.sql", import.meta.url)));
    const flag = { state: "ENABLED", defaultVariant: "on", variants: { on: true, off: false } };
    const seed = async (release: string, flags: Record<string, typeof flag>, defaults: Record<string, string>) =>
      await db.query("SELECT pronto_flags.seed($1, $2, $3)", [release, { flags }, defaults]);
    const rows = async () => (await db.query(
      "SELECT key, coalesce(override_variant, deployment_default) AS variant FROM pronto_flags.definitions ORDER BY key",
    )).rows;
    await seed("a", { banner: flag, retired: flag }, { banner: "off", retired: "on" });
    await db.exec("UPDATE pronto_flags.definitions SET override_variant = 'off' WHERE key = 'banner'");
    await seed("b", { banner: flag }, { banner: "on" });
    await seed("b", { banner: flag }, { banner: "on" });
    assertEquals(await rows(), [{ key: "banner", variant: "off" }, { key: "retired", variant: "on" }]);
    const reduced = { ...flag, variants: { on: true } };
    const next = () => db.query("SELECT pronto_flags.seed($1, $2, $3)", ["c", { flags: { banner: reduced, fresh: flag } }, { banner: "on", fresh: "off" }]);
    await assertRejects(next, Error, "flag banner still overrides removed variant off");
    assertEquals(await rows(), [{ key: "banner", variant: "off" }, { key: "retired", variant: "on" }]);
    await db.exec("UPDATE pronto_flags.definitions SET override_variant = NULL WHERE key = 'banner'");
    await next();
    assertEquals(await rows(), [{ key: "banner", variant: "on" }, { key: "fresh", variant: "off" }]);
  } finally {
    await db.close();
  }
});

Deno.test("readers can sync client flags and only their reachable rules", async () => {
  const db = await PGlite.create();
  try {
    await db.exec("CREATE ROLE anon; ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon;");
    await db.exec(await Deno.readTextFile(new URL("../../../libraries/mecha/services/database/rls/rls.sql", import.meta.url)));
    await db.exec("CREATE ROLE app_user");
    await db.exec(await Deno.readTextFile(new URL("./store.sql", import.meta.url)));
    const flag = { state: "ENABLED", defaultVariant: "a", variants: { a: true, b: false } };
    const rules = { shared: { $ref: "nested" }, nested: { var: "targetingKey" }, secret: { var: "private" } };
    await db.query("SELECT pronto_flags.seed($1, $2, $3)", ["one", {
      flags: { page: { ...flag, metadata: { flagSetId: "client" }, targeting: { $ref: "shared" } }, private: { ...flag, targeting: { $ref: "secret" } } },
      $evaluators: rules,
    }, { page: "a", private: "b" }]);
    assertEquals((await db.query("SELECT * FROM mecha.rls_audit() WHERE table_name LIKE '%pronto%'")).rows, []);
    await db.exec("SET ROLE anon; SET app.scopes TO 'public:'");
    assertEquals((await db.query("SELECT id, scope_id, evaluators FROM public.pronto_client_flags")).rows,
      [{ id: "page", scope_id: "public:", evaluators: { shared: rules.shared, nested: rules.nested } }]);
    for (const sql of ["TRUNCATE public.pronto_client_flags", "DELETE FROM public.pronto_client_flags", "SELECT * FROM pronto_flags.definitions"]) {
      await assertRejects(() => db.exec(sql), Error, "permission denied");
    }
  } finally {
    await db.close();
  }
});

Deno.test("editing an inactive variant survives reseeding and clearing restores the current release value", async () => {
  const db = await PGlite.create();
  try {
    await db.exec("CREATE ROLE anon; CREATE ROLE app_user");
    await db.exec(await Deno.readTextFile(new URL("../../../libraries/mecha/services/database/rls/rls.sql", import.meta.url)));
    await db.exec(await Deno.readTextFile(new URL("./store.sql", import.meta.url)));
    const seed = (release: string, variants: Record<string, unknown>) => db.query("SELECT pronto_flags.seed($1,$2,$3)", [release, {
      flags: { banner: { state: "ENABLED", metadata: { flagSetId: "client" }, variants, defaultVariant: "stable" } },
    }, { banner: "stable" }]);
    const synced = async () => (await db.query<{ definition: { variants: Record<string, unknown>; defaultVariant: string } }>(
      "SELECT definition FROM public.pronto_client_flags WHERE id = 'banner'",
    )).rows[0].definition;
    await seed("one", { stable: "one", trial: "two" });
    await db.exec(`UPDATE pronto_flags.definitions SET value_overrides = '{"trial":"operator"}' WHERE key='banner'`);
    assertEquals((await synced()).variants.trial, "operator");
    assertEquals((await synced()).defaultVariant, "stable");
    await seed("two", { stable: "one", trial: "released" });
    await assertRejects(() => seed("three", { stable: "one" }), Error, "incompatible value override for variant trial");
    await assertRejects(() => seed("three", { stable: true, trial: false }), Error, "incompatible value override for variant trial");
    await db.exec("UPDATE pronto_flags.definitions SET override_variant='trial' WHERE key='banner'");
    assertEquals((await synced()).variants.trial, "operator");
    await db.exec("UPDATE pronto_flags.definitions SET value_overrides='{}' WHERE key='banner'");
    assertEquals((await synced()).defaultVariant, "trial");
    assertEquals((await synced()).variants.trial, "released");
  } finally {
    await db.close();
  }
});
