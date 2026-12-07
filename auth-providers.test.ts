// A provider an app signs in through reaches both halves that run it: the
// terminal, which draws its way in and adopts its session (shell.json's auth),
// and the cluster's auth service, which runs the sign-in and is refused a start
// without the provider's client (mecha's capabilities.signIn).
import { assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { APP_USER, cue, paymentProgram } from "./effects-fixtures.ts";

const withAuth = (auth: string) =>
  paymentProgram().replace("capabilities: {hatches: {},", `capabilities: {auth: ${auth}, hatches: {},`);

async function exported(code: string, expression: string) {
  const res = await cue(["export", "-", "-e", expression, "--out", "json"], code);
  return { ...res, value: res.success ? JSON.parse(res.stdout) : undefined };
}

Deno.test("a provider reaches the terminal's auth, and the auth service as one a release turns on", async () => {
  const code = withAuth(`{required: false, service: "/auth", providers: ["google"]}`);
  const files = await exported(code, "out");
  assertEquals(files.success, true, files.stderr);
  assertEquals(files.value[".pronto/shell/index.json"].data.auth.providers, ["google"]);
  const env = await exported(code, "_cluster.surface.targets.auth.compose.environment");
  assertEquals(env.success, true, env.stderr);
  // On where the running deployment's section turns it on (mecha's
  // services/auth/deployment.ts), the local stack's being dev's, whose
  // client the service then requires (oidc.ts).
  assertEquals([env.value.PRONTO_CONFIG, env.value.PRONTO_DEPLOYMENT, env.value.OIDC_PROVIDERS], ["/auth/config.json", "dev", undefined]);
  assertEquals(env.value.OIDC_GOOGLE_CLIENT_ID, "${OIDC_GOOGLE_CLIENT_ID:-}");
});

Deno.test("an app naming no provider leaves the terminal and the auth service as they were", async () => {
  const code = withAuth(`{required: false, service: "/auth"}`);
  const files = await exported(code, "out");
  assertEquals(files.success, true, files.stderr);
  assertEquals("providers" in files.value[".pronto/shell/index.json"].data.auth, false);
  const env = await exported(code, "_cluster.surface.targets.auth.compose.environment");
  assertEquals(Object.keys(env.value).some((k) => k.startsWith("OIDC_")), false);
});

// Regression: a guestbook declared the auth plane and no app_user. The auth
// service exited 1 at its first migration (relation "public.app_user" does not
// exist), every /auth call answered 502, and nothing named the cause.
Deno.test("an auth plane with no app_user, or one lacking a column the auth service writes, is refused", async () => {
  // A server entity alone runs the auth service for its guests (emit.cue _authOn).
  const served = paymentProgram().replace(APP_USER, "");
  for (const bare of [served, served.replace("capabilities: {hatches: {},", `capabilities: {auth: {required: false, service: "/auth"}, hatches: {},`)]) {
    const missing = await exported(bare, "out");
    assertEquals(missing.success, false);
    assertStringIncludes(missing.stderr, "signs people and guests in as rows of app_user, which no entity declares");
  }
  const handleless = await exported(withAuth(`{required: false, service: "/auth"}`).replace(`{name: "handle", type: "string", unique: true}`, `{name: "nick", type: "string"}`), "out");
  assertEquals(handleless.success, false);
  assertStringIncludes(handleless.stderr, "app_user has no handle field, which the auth service writes");
});

Deno.test("a provider the terminal does not offer, a repeated one, and an empty list are refused", async () => {
  // Each refused for its own reason, not for one the program shares with them.
  // A provider nobody offers meets the cluster's providers before the terminal's.
  for (const [providers, why] of [[`["myspace"]`, "signIn.myspace: field not allowed"], [`["google", "google"]`, "list.UniqueItems"], [`[]`, "app.capabilities.auth.providers: incompatible list lengths"]]) {
    const res = await exported(withAuth(`{required: false, service: "/auth", providers: ${providers}}`), "out");
    assertEquals(res.success, false, providers);
    assertStringIncludes(res.stderr, why, providers);
  }
});

// A provider's settings reach the auth service as defaults the deployment's
// variables override, and never the terminal: a compose run handed no
// environment, as the visual check's is, still starts.
Deno.test("a provider's settings reach the auth service as defaults and not the terminal", async () => {
  const code = withAuth(`{required: false, service: "/auth", providers: ["google"], provider: google: {issuer: "http://localhost:28443", client: "origin", params: "provider=google"}}`);
  const files = await exported(code, "out");
  assertEquals(files.success, true, files.stderr);
  assertEquals(files.value[".pronto/shell/index.json"].data.auth.providers, ["google"]);
  assertEquals("provider" in files.value[".pronto/shell/index.json"].data.auth, false);
  const env = await exported(code, "_cluster.surface.targets.auth.compose.environment");
  assertEquals(env.success, true, env.stderr);
  assertEquals(env.value.OIDC_GOOGLE_CLIENT_ID, "${OIDC_GOOGLE_CLIENT_ID:-origin}");
  assertEquals(env.value.OIDC_GOOGLE_ISSUER, "${OIDC_GOOGLE_ISSUER:-http://localhost:28443}");
  assertEquals(env.value.OIDC_GOOGLE_AUTHORIZE_PARAMS, "${OIDC_GOOGLE_AUTHORIZE_PARAMS:-provider=google}");
  // Settings for a provider the app does not name are refused, not dropped.
  const stray = await exported(withAuth(`{required: false, service: "/auth", providers: ["google"], provider: github: {client: "origin"}}`), "out");
  assertEquals(stray.success, false);
  assertStringIncludes(stray.stderr, "github");
});

Deno.test("invalid provider settings are refused rather than replaced by defaults", async () => {
  for (const settings of [
    `client: "bad$client", issuer: "https://login.example"`,
    `client: "valid", issuer: "https://login.example/}"`,
    `client: "", issuer: "https://login.example"`,
  ]) {
    const res = await exported(withAuth(`{required: false, service: "/auth", providers: ["google"], provider: google: {${settings}}}`), "out");
    assertEquals(res.success, false, settings);
    assertStringIncludes(res.stderr, "signIn.google", settings);
  }
});

Deno.test("provider settings require a provider list while an empty settings map needs none", async () => {
  const stray = await exported(withAuth(`{required: false, service: "/auth", provider: google: {client: "valid"}}`), "out");
  assertEquals(stray.success, false);
  assertStringIncludes(stray.stderr, "_providersPresent");
  const empty = await exported(withAuth(`{required: false, service: "/auth", provider: {}}`), "out");
  assertEquals(empty.success, true, empty.stderr);
  assertEquals("providers" in empty.value[".pronto/shell/index.json"].data.auth, false);
  const unauthenticated = await exported(paymentProgram(), "out");
  assertEquals(unauthenticated.success, true, unauthenticated.stderr);
  assertEquals("auth" in unauthenticated.value[".pronto/shell/index.json"].data, false);
});
