import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { cue, emitFiles, paymentProgram } from "./effects-fixtures.ts";

const withCapabilities = (capabilities: string, targets = "[]") =>
  paymentProgram().replace("targets: []", `targets: ${targets}`) + `\napp: capabilities: ${capabilities}\n`;

const door = async (capabilities: string) =>
  (await emitFiles(withCapabilities(capabilities)))[".pronto/docker/Caddyfile"].text;

const blobRoute = (text: string) => text.slice(text.indexOf("  handle /blobs/* {"), text.indexOf("  handle /health {"));

async function refusal(program: string): Promise<string> {
  const res = await cue(["vet", "-c", "-"], `${program}\n_whole: pronto.#emit & {code: app, cluster: _cluster, terminal: _terminal, loop: _loop, build: _build}\n`);
  assertEquals(res.success, false);
  return res.stderr;
}

Deno.test("private blobs with guests: the auth service decides each read, and only reads change", async () => {
  const text = await door(`{privateBlobs: true, auth: {service: "/auth", required: false}}`);
  assertStringIncludes(text, "  import sources-{$PRONTO_FILE_MODE:release}");
  const blobs = blobRoute(text);
  assertStringIncludes(blobs, "uri /auth/blob/verify");
  // An upload is the app's to allow, as without the switch: an account check
  // would refuse every person signed in with no passkey or link.
  assertEquals(blobs.includes("uri /auth/account/verify"), false);
  assertStringIncludes(blobs, "uri /rpc/upload_allowed?key=");
  // /img transforms what the bucket holds, so it would read past the decision.
  assertStringIncludes(text, "  handle /img/* {\n    respond 403\n  }");
  assertEquals(text.includes("reverse_proxy {$PRONTO_UPSTREAM_IMGPROXY"), false);
  assertEquals(text.includes("@guestRegistration"), false);
  const crud = text.slice(text.indexOf("  handle /crud/* {"), text.indexOf("  handle /signal/* {"));
  assertEquals(crud.includes("/auth/account/verify"), false);
  assertStringIncludes(text, "@withoutAuthCookies not path /auth/* /blobs/*");
});

Deno.test("without guests, blob reads are decided as before and uploads still need an account", async () => {
  const blobs = blobRoute(await door(`{auth: {service: "/auth", guests: false}}`));
  assertStringIncludes(blobs, "uri /auth/blob/verify");
  assertStringIncludes(blobs, "uri /auth/account/verify");
});

Deno.test("blobs without the switch stay open to whoever holds a key", async () => {
  const text = await door(`{blobs: true, auth: {service: "/auth", required: false}}`);
  assertEquals(blobRoute(text).includes("/auth/blob/verify"), false);
  assertStringIncludes(text, "reverse_proxy {$PRONTO_UPSTREAM_IMGPROXY");
});

Deno.test("private blobs need the auth service", async () => {
  assertStringIncludes(await refusal(withCapabilities(`{privateBlobs: true}`)), "capabilities.privateBlobs requires capabilities.auth");
});

Deno.test("private blobs are refused on cloudflare, whose edge would serve them openly with guests", async () => {
  assertStringIncludes(
    await refusal(withCapabilities(`{privateBlobs: true, auth: {service: "/auth", required: false}}`, `["cloudflare"]`)),
    "capabilities.privateBlobs is not available on cloudflare",
  );
});
