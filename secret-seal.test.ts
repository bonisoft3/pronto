// The seal the page makes (omnishell's data-sync.js) is the seal the airlock
// opens (mecha's services/airlock/seal.ts): two statements of one envelope,
// held to each other here, where pronto already reads both trees.
import { assertEquals, assertMatch, assertRejects } from "jsr:@std/assert@1.0.11";
import { sealKid, sealValue } from "../omnishell/interpreter/data-sync.js";
import { generateSealKey, openSealed, seal, seal1, SEAL_MAX_BYTES, SEALED, SealError, sealKeys, sealLabel } from "../../libraries/mecha/services/airlock/seal.ts";
import { emitFiles, paymentProgram } from "./effects-fixtures.ts";
import { PGlite } from "npm:@electric-sql/pglite@0.5.17";

Deno.test("what the page seals the airlock opens, for the row it was typed for and no other", async () => {
  const keys = await sealKeys(await generateSealKey());
  assertEquals(await sealKid(keys.current.public), keys.current.kid);
  await assertRejects(() => sealKid({ kty: "X-Wing" }), Error, "invalid X-Wing public key");
  const id = "00000000-0000-0000-0000-000000000001";
  const sealed = await sealValue(keys.current.public, keys.current.kid, "payment", "pin", id, "4321");
  assertMatch(sealed, SEALED);
  assertEquals(await openSealed(keys, sealed, sealLabel("payment", "pin", id)), "4321");
  await assertRejects(() => openSealed(keys, sealed, sealLabel("payment", "pin", "00000000-0000-0000-0000-000000000002")), SealError);
});

// One RSA-OAEP block holds 318 bytes: the page could not seal a 391-byte
// bearer token until the envelope became seal2's hybrid.
Deno.test("the page seals a value longer than one RSA block, up to the airlock's cap", async () => {
  const keys = await sealKeys(await generateSealKey());
  const id = "00000000-0000-0000-0000-000000000001";
  const page = (value: string, row = id) => sealValue(keys.current.public, keys.current.kid, "session", "token", row, value);
  for (const value of ["t".repeat(391), "k".repeat(4096), "x".repeat(SEAL_MAX_BYTES)]) {
    const sealed = await page(value);
    assertMatch(sealed, /^seal3\./);
    assertMatch(sealed, SEALED);
    assertEquals(await openSealed(keys, sealed, sealLabel("session", "token", id)), value);
    await assertRejects(() => openSealed(keys, sealed, sealLabel("session", "token", "00000000-0000-0000-0000-000000000002")), SealError);
  }
  await assertRejects(() => page("x".repeat(SEAL_MAX_BYTES + 1)), RangeError, "session.token holds at most 16384 bytes");
  // The page's envelope and the airlock's own are one: neither side's value
  // is longer than the other's for the same bytes.
  assertEquals((await page("x".repeat(SEAL_MAX_BYTES))).length, (await seal(keys.current.public, "x".repeat(SEAL_MAX_BYTES), sealLabel("session", "token", id))).length);
});

// The stash's shape check is the airlock's SEALED restated in SQL, where a
// bound stops at 255: a trigger admitting seal1 alone refused every bearer
// token the page had sealed.
Deno.test("a secret field's stash keeps what the airlock opens, seal1 through seal3 up to its cap, and refuses the rest", async () => {
  const machines = (await emitFiles(paymentProgram({ effect: `secrets: ["PIX_KEY", {field: "pin"}]` }).replace(`{name: "failure", type: "string"},`, `{name: "failure", type: "string"},\n          {name: "pin", type: "string", secret: true},`)))[".pronto/database/migrations/010_machines.sql"].text;
  const stash = machines.slice(machines.indexOf(`CREATE OR REPLACE FUNCTION "trg_payment_pin_secret"()`), machines.indexOf(`EXECUTE FUNCTION "trg_payment_pin_secret_kept"();`) + `EXECUTE FUNCTION "trg_payment_pin_secret_kept"();`.length);
  const keys = await sealKeys(await generateSealKey(), await Deno.readTextFile(new URL("../../libraries/mecha/services/airlock/dev-seal.key", import.meta.url)));
  const rsa = keys.previous!;
  const label = (id: string) => sealLabel("payment", "pin", id);
  const db = new PGlite();
  try {
    await db.exec(`CREATE SCHEMA airlock;
      CREATE TABLE airlock.secret (tbl TEXT NOT NULL, row JSONB NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (tbl, row, field));
      CREATE TABLE payment (id TEXT PRIMARY KEY, pin TEXT CHECK (pin IS NULL));`);
    await db.exec(stash);
    const admitted = { a: await seal1(rsa.public, "4321", label("a")), b: await sealValue(rsa.public, rsa.kid, "payment", "pin", "b", "t".repeat(391)), c: await seal(keys.current.public, "x".repeat(SEAL_MAX_BYTES), label("c")) };
    for (const [id, sealed] of Object.entries(admitted)) {
      await db.query("INSERT INTO payment (id, pin) VALUES ($1, $2)", [id, sealed]);
      const kept = await db.query<{ value: string }>("SELECT value FROM airlock.secret WHERE row = jsonb_build_object('id', $1::text)", [id]);
      assertEquals(kept.rows, [{ value: sealed }]);
      assertEquals(await openSealed(keys, kept.rows[0].value, label(id)), id === "a" ? "4321" : id === "b" ? "t".repeat(391) : "x".repeat(SEAL_MAX_BYTES));
    }
    const refused = [await seal(rsa.public, "x".repeat(SEAL_MAX_BYTES), label("b")) + "A", "4321", admitted.c + "AAAA", admitted.b.replace("seal2.", "seal3."), admitted.b.split(".").slice(0, 4).join(".") + "." + "A".repeat(21), admitted.a + ".AAAA", admitted.b + "\n"];
    for (const [i, bad] of refused.entries()) {
      assertEquals(SEALED.test(bad), false, bad.slice(0, 40));
      const error = await db.query("INSERT INTO payment (id, pin) VALUES ($1, $2)", [`r${i}`, bad]).then(() => undefined, (e) => e as Error & { code: string });
      assertEquals(error?.code, "22023", bad.slice(0, 40));
      assertEquals(error?.message, "payment.pin takes a value sealed to the airlock's key, and this one is not");
    }
    assertEquals((await db.query("SELECT count(*)::int AS n FROM airlock.secret")).rows, [{ n: 3 }]);
    assertEquals((await db.query("SELECT count(*)::int AS n FROM payment WHERE pin IS NOT NULL")).rows, [{ n: 0 }]);
  } finally { await db.close(); }
});
