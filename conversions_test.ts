import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { cue, emitFiles, paymentProgram } from "./effects-fixtures.ts";

const conversionEntity = `Conversion: {
        table: "conversion"
        durability: "server"
        access: scope: "internal"
        fields: pronto.#conversionFields
        uniques: pronto.#conversionUniques
      }`;
const decl = `{entity: "Payment", when: "NEW.status = 'settled'", key: "NEW.id::text", person: "NEW.id::text", value: {amount: "(NEW.total * 100)::bigint::text", currency: "'BRL'"}, google: action: "123456", meta: event: "Purchase"}`;
const ads = `app: meta: ads: buy: google: {id: "AW-123", hosts: ["shop.example"], customer: "1234567890"}
app: meta: ads: buy: meta: pixel: "987654321"
app: meta: privacy: policy: {url: "https://shop.example/privacy", version: "3"}
app: meta: ads: buy: conversions: purchase: ${decl}
`;
const program = (extra = "", { entity = conversionEntity, targets = `["docker"]`, on = "Payment" } = {}) =>
  paymentProgram({ entity }).replace("targets: []", `targets: ${targets}`) + ads.replace('entity: "Payment"', `entity: "${on}"`) + extra;

const refused = async (code: string, message: string) => {
  const res = await cue(["export", "-", "-e", "app"], code);
  assertEquals(res.success, false);
  assertStringIncludes(res.stderr, message);
};

Deno.test("a conversion program that declares its entity, privacy and a destination compiles", async () => {
  await emitFiles(program());
});

// Consent hosts came from Google's tag alone, so an app whose one destination
// was Meta was refused for its meta.privacy, which conversions require.
Deno.test("a Meta-only conversion program compiles, its bar asking with no tag", async () => {
  const metaOnly = program().replace(/app: meta: ads: buy: google: .*\n/, "").replace(`google: action: "123456", `, "");
  const files = await emitFiles(metaOnly);
  assertEquals(Object.keys((files[".pronto/airlock/effects.json"].data as { effects: Record<string, unknown> }).effects).sort(), ["charge", "conversion-meta"]);
  assertEquals((files[".pronto/shell/index.json"].data as { consent: unknown }).consent, { mode: "bar", policy: { url: "https://shop.example/privacy", version: "3" }, tag: false });
});

// An empty map compiled, and its reducer's CASE with no WHEN broke the migration.
Deno.test("conversions declare at least one", async () => {
  await refused(program().replace(/app: meta: ads: buy: conversions: purchase: .*\n/, "app: meta: ads: buy: conversions: {}\n"), "ads.buy.conversions declares no conversion");
});

Deno.test("conversions need the Conversion entity declared with #conversionFields", async () => {
  const message = "ads.buy.conversions needs an entity Conversion declared with #conversionFields";
  await refused(program("", { entity: "" }), message);
  // A missing field or a field of another type is as absent as the entity.
  const changed = (name: string, change: string) =>
    `Conversion: {table: "conversion", durability: "server", uniques: pronto.#conversionUniques, fields: [for f in pronto.#conversionFields {if f.name == "${name}" {name: "${name}", type: f.type, ${change}}, if f.name != "${name}" {f}}]}`;
  await refused(program("", { entity: `Conversion: {table: "conversion", durability: "server", fields: [{name: "id", type: "uuid", pk: true}]}` }), message);
  await refused(program("", { entity: changed("amount", `type: "text"`).replace("type: f.type, type", "type") }), message);
  // The reducer inserts without the status columns, and a pk that is not the
  // id would let a replayed insert land twice.
  await refused(program("", { entity: changed("id", "pk: false") }), message);
  await refused(program("", { entity: changed("google_status", "required: true") }), message);
});

Deno.test("the Conversion entity is internal: no API role reads its emails or writes a row to be reported", async () => {
  const message = "ads.buy.conversions needs an entity Conversion declared with access: scope internal";
  await refused(program("", { entity: conversionEntity.replace('access: scope: "internal"', "") }), message);
  await refused(program("", { entity: conversionEntity.replace('access: scope: "internal"', 'access: scope: "public"') }), message);
});

Deno.test("the Conversion entity's table is the one the derived reducer writes", async () => {
  await refused(program("", { entity: conversionEntity.replace('table: "conversion"', 'table: "outbox"') }), "needs an entity Conversion declared with table conversion");
});

Deno.test("conversions are one row per (name, key): the Conversion entity declares that unique", async () => {
  await refused(program("", { entity: conversionEntity.replace("uniques: pronto.#conversionUniques", "") }), "needs an entity Conversion declared with #conversionUniques");
});

Deno.test("a conversion's entity is a declared cluster entity", async () => {
  await refused(program("", { on: "Nowhere" }), "names the undeclared entity Nowhere");
  const tab = `${conversionEntity}
      Draft: {table: "draft", durability: "tab", fields: [{name: "id", type: "uuid", pk: true}]}`;
  await refused(program("", { entity: tab, on: "Draft" }), "whose rows do not live in the cluster");
  await refused(program("", { entity: tab.replace('"tab"', '"device"'), on: "Draft" }), "whose rows do not live in the cluster");
});

Deno.test("conversions need privacy, a destination, its identifiers, and a server", async () => {
  const base = program();
  await refused(base.replace(/app: meta: privacy:.*\n/, ""), "ads.buy.conversions need meta.privacy");
  await refused(base.replace(/, customer: "1234567890"/, "").replace(/app: meta: ads: buy: meta: pixel.*\n/, ""), "ads.buy.conversions need a destination");
  await refused(base.replace(`google: action: "123456", `, ""), "conversion purchase needs google.action");
  await refused(base.replace(`, meta: event: "Purchase"`, ""), "conversion purchase needs meta.event");
  // An empty event name compiled, and Meta refused every report of it.
  await refused(base.replace(`meta: event: "Purchase"`, `meta: event: ""`), "meta.event");
  await refused(program("", { targets: `["pages"]` }), "ads.buy.conversions need a server");
  await refused(program("", { targets: "[]" }), "ads.buy.conversions need a server");
});

// release@gcp's airlock reaches the database and the AI gateway alone, so a
// conversion released there would wait forever for a sink it cannot reach.
Deno.test("conversions refuse a gcp target at compile time", async () => {
  await refused(program("", { targets: `["docker", "gcp"]` }), "ads.buy.conversions cannot release to gcp");
});

// Once per key: a conversion reported to a placeholder destination is never
// reported again, so no release may send one. The local stack's simulator
// takes any id, so launch and integrate accept the placeholder.
Deno.test("a release refuses a placeholder conversion action or pixel, and the local stack accepts it", async () => {
  const refusalsOf = async (code: string) => {
    const files = await emitFiles(code);
    return files[".pronto/cluster.json"].data.releaseRefusals as string[] | undefined;
  };
  assertEquals(await refusalsOf(program()), undefined);
  assertEquals(await refusalsOf(program().replace(`google: action: "123456"`, `google: action: "0"`)), [
    `conversion purchase's google.action is "0", a placeholder: a release would report it once, to no conversion action, and never again; give it the action's id`,
  ]);
  assertEquals(await refusalsOf(program().replace(`pixel: "987654321"`, `pixel: "0"`)), [
    `ads.buy.meta.pixel is "0", a placeholder: a release would report each conversion once, to no pixel, and never again; give it the pixel's id`,
  ]);
});

// The appliance is built for a release alone, so its build is where the
// docker release refuses.
Deno.test("the docker release's appliance refuses to build with a placeholder", async () => {
  const preambleOf = async (code: string) => {
    const res = await cue(["export", "-", "-e", `_build.project.targets["release-docker"].dockerfile.preamble`, "--out", "json"], code);
    assertEquals(res.success, true, res.stderr);
    return (JSON.parse(res.stdout) as string[]).join("\n");
  };
  assertEquals((await preambleOf(program())).includes("placeholder"), false);
  assertStringIncludes(await preambleOf(program().replace(`google: action: "123456"`, `google: action: "0"`)),
    `RUN echo 'conversion purchase'\\''s google.action is "0", a placeholder: a release would report it once, to no conversion action, and never again; give it the action'\\''s id' >&2 && exit 1`);
});

// Admin's Conversions (mecha's services/auth/core.ts) joins the ledger on its
// primary key spelled `'<effect>:' || c.id`: a key of another shape joins no
// row, and every sent report would read as sent, its skip lost.
Deno.test("each destination claims its ledger key as '<effect>:' and the Conversion row's id", async () => {
  const files = await emitFiles(program());
  const claims = Object.values(files).flatMap((file) =>
    [...((file as { text?: string }).text ?? "").matchAll(/INSERT INTO "airlock"\."external_effect_ledger" \("key", "effect", "row", "input"\)\s*VALUES \(([^,]+), '(conversion-[a-z-]+)'/g)]
      .map((m) => [m[2], m[1]]));
  assertEquals(Object.fromEntries(claims), {
    "conversion-google-ads": `'conversion-google-ads:' || NEW."id"::text`,
    "conversion-meta": `'conversion-meta:' || NEW."id"::text`,
  });
});

Deno.test("Admin's auth policy says the program declares conversions, so its Conversions reads the conversion table", async () => {
  const admin = program().replace("capabilities: {hatches: {},", `capabilities: {
  admin: {emails: ["operator@example.test"]}
  auth: {required: false, service: "/auth", providers: ["google"], provider: google: client: "origin"}
  hatches: {},`) + "\napp: meta: events: {}\n";
  const res = await cue(["export", "-", "-e", "_cluster.capabilities.admin.conversions"], admin);
  assertEquals(res.success, true, res.stderr);
  assertEquals(res.stdout.trim(), "true");
});
