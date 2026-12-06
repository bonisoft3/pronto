import { assertEquals } from "@std/assert";
import { sqlFlagKeys } from "./sql-refs.ts";

Deno.test("SQL flag literals are checked inside database functions without reading prose or dynamic arguments", async () => {
  assertEquals(await sqlFlagKeys(`
    SELECT 'pronto_flags.value(''prose'')', "pronto_flags".VALUE(/* key */ 'quoted''key');
    CREATE FUNCTION f(k text) RETURNS jsonb LANGUAGE plpgsql AS $$
    BEGIN RETURN pronto_flags.value(k) || pronto_flags.value('inner'); END $$;
    CREATE FUNCTION g() RETURNS jsonb LANGUAGE sql AS $$ SELECT pronto_flags.value('sql'::text) $$;
  `), new Set(["quoted'key", "inner", "sql"]));
});
