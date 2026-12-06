import { assertEquals, assertThrows } from "jsr:@std/assert@1.0.11";
import { references } from "../../../libraries/mecha/services/airlock/expand.ts";
import { declaredSecrets, dispatcherSecrets, requireSecrets, wranglerSecretNames } from "./secrets.ts";
import { dispatcherUploads, missingDispatcherSecrets } from "../bundle/publish-edge-secrets.ts";

const manifest = JSON.stringify({
  effects: {
    pay: { credential: { header: "Authorization", scheme: "Bearer", secret: "PAY_KEY" } },
    sign: { secrets: ["SIGNING_KEY", "PAY_KEY"] },
    plain: {},
    quote: {},
  },
});
const reaching = (quote: string) => ({
  name: "shop",
  effects: { pay: { origin: "https://api.pay.example" }, sign: { origin: "https://sign.example" }, plain: { bridge: "b", url: "${BRIDGE_B_URL:-http://b:8080}" }, quote: { origin: quote } },
});

Deno.test("a manifest's handlers' and credentials' secrets, once each", () => {
  assertEquals(declaredSecrets(manifest), ["PAY_KEY", "SIGNING_KEY"]);
});

// A named origin is held where its key is: a deployment without it would
// fail every run of the effect, so verify and the publish ask for it by name;
// a defaulted reference, a bridge's address, is no deployment's to hold.
Deno.test("the dispatcher's secrets are the effects', the variables their sinks require and its AI settings', once each", () => {
  assertEquals(dispatcherSecrets(manifest, { AI_IMAGE_HEAVY: {}, PAY_KEY: {} }, reaching("${VENDOR_ORIGIN}"), references).required, ["AI_IMAGE_HEAVY", "PAY_KEY", "SIGNING_KEY", "VENDOR_ORIGIN"]);
  assertEquals(dispatcherSecrets(manifest, {}, reaching("https://api.vendor.example"), references).required, ["PAY_KEY", "SIGNING_KEY"]);
});

// Regression: an optional reference, `${NAME:-default}`, was dropped from
// the list the publish uploads, so a value the release's environment or SOPS
// file held never reached the Worker, which expanded the default instead. It
// is carried where held; only a reference without a default is required.
Deno.test("a defaulted reference is carried where the release holds it and required by no one", async () => {
  const { required, optional } = dispatcherSecrets(manifest, {}, reaching("${VENDOR_ORIGIN:-https://sandbox.vendor.example}"), references);
  assertEquals([required, optional], [["PAY_KEY", "SIGNING_KEY"], ["BRIDGE_B_URL", "VENDOR_ORIGIN"]]);
  const airlock = { secrets: required, optional, providers: [], routes: {} };
  const env: Record<string, string> = { PAY_KEY: "p", SIGNING_KEY: "s", VENDOR_ORIGIN: "https://api.vendor.example" };
  assertEquals(dispatcherUploads(airlock, (n) => env[n]).filter((n) => env[n] !== undefined), ["PAY_KEY", "SIGNING_KEY", "VENDOR_ORIGIN"]);
  assertEquals(await missingDispatcherSecrets(airlock, (n) => ({ PAY_KEY: "p", SIGNING_KEY: "s" } as Record<string, string>)[n], () => Promise.resolve([])), []);
  // A name some sink requires is required, wherever another defaults it.
  const both = { name: "shop", effects: { ...reaching("${VENDOR_ORIGIN}").effects, plain: { bridge: "b", url: "${VENDOR_ORIGIN:-http://b:8080}" } } };
  assertEquals(dispatcherSecrets(manifest, {}, both, references), { required: ["PAY_KEY", "SIGNING_KEY", "VENDOR_ORIGIN"], optional: [] });
});

// The object settles an effect its deployment does not reach without a
// dispatch, so its keys are no deployment's to hold: a sandbox holds no
// production key of conversions it never sends.
Deno.test("an effect the deployment does not reach asks the dispatcher for none of its secrets", () => {
  const bridged = JSON.stringify({
    effects: {
      sent: { secrets: ["SENT_KEY"] },
      settled: { secrets: ["SETTLED_KEY"], credential: { header: "Authorization", secret: "SETTLED_TOKEN" } },
      off: { secrets: ["OFF_KEY"] },
    },
  });
  const deployment = { name: "staging", effects: { sent: { origin: "https://a.example" }, settled: { bridge: "b", deployed: false }, off: null } };
  assertEquals(dispatcherSecrets(bridged, {}, deployment, references).required, ["SENT_KEY"]);
  assertThrows(() => dispatcherSecrets(bridged, {}, { name: "staging", effects: {} }, references), Error, "deployment staging names no sink for effect sent");
});

// Codex: a cloudflare deployment's model naming its environment was carried
// by no publish, and the dispatcher called the default, or no model.
Deno.test("the variables a deployment's models name are the dispatcher's, as its sinks' are", () => {
  const deployment = {
    name: "live",
    effects: {},
    section: { ai: { text: ["cheap", "heavy"], image: ["heavy"], models: {
      text: { cheap: "${TEXT_MODEL}", heavy: { model: "${HEAVY_MODEL:-gemini-2.5-flash}", provider: "google", params: { note: "$LITERAL" } } },
      // A route's variable is read where its setting selects it alone.
      image: { heavy: { secret: "AI_IMAGE_HEAVY", routes: { google: { model: "${GEMINI_IMAGE}" }, cloudflare: "@cf/flux" } } },
    } } },
  };
  assertEquals(dispatcherSecrets(JSON.stringify({ effects: {} }), {}, deployment, references), { required: ["TEXT_MODEL"], optional: ["GEMINI_IMAGE", "HEAVY_MODEL"] });
});

Deno.test("the default image route requires its model reference while other routes carry theirs when available", () => {
  const heavy = { requestRoute: "google", routes: {
    google: { provider: "google", model: "${GOOGLE_MODEL}" }, cloudflare: { model: "${CF_MODEL}" },
  } };
  const deployment = { name: "live", effects: {}, section: { ai: { models: { image: { heavy } } } } };
  assertEquals(dispatcherSecrets(JSON.stringify({ effects: {} }), {}, deployment, references),
    { required: ["GOOGLE_MODEL"], optional: ["CF_MODEL"] });
});

// Regression: a missing key reached the edge's sink as a 401 on the first order.
Deno.test("a declared secret the target lacks is named, and a value is never asked for", () => {
  requireSecrets(["A"], ["A", "B"]);
  requireSecrets([], ["GOOGLE_API_KEY"], [["GEMINI_API_KEY", "GOOGLE_API_KEY"]]);
  assertThrows(() => requireSecrets([], [], [["GEMINI_API_KEY", "GOOGLE_API_KEY"]]), Error, "GEMINI_API_KEY or GOOGLE_API_KEY");
  assertThrows(() => requireSecrets(["A", "C"], ["A"]), Error, "holds no C");
});

Deno.test("wrangler's listing reads as names", () => {
  assertEquals(wranglerSecretNames('[{"name":"A","type":"secret_text"}]'), ["A"]);
});
