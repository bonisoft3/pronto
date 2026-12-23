// identity.#Signin embedded in a program puts the operator's broker in each
// provider's place on mecha's own auth service, which a release turns on. No
// secret of a provider's reaches the program: the app is a public client named
// by its origin.
import { assert, assertEquals, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { cue, K8S_DEPLOYMENT, paymentProgram } from "./effects-fixtures.ts";

// As an app embeds it: at the package's root, where `code` is the program
// (here the fixture's `app`) and `cluster` what the app adds to its cluster.
const signin = (settings = "") => paymentProgram()
  .replace(`import "github.com/bonisoft3/pronto"`, `import (\n  "github.com/bonisoft3/pronto"\n  "github.com/bonisoft3/pronto/identity"\n)`)
  .replace("\napp: pronto.#App & {", "\ncode: pronto.#App & {")
  .replace("capabilities: {hatches: {},", "capabilities: {auth: required: false, hatches: {},")
  .replace("_cluster: (pronto.#DefaultCluster & {code: app, statics: []}).out", "_cluster: (pronto.#DefaultCluster & {code: app, statics: []}).out & {surface: targets: cluster.surface.targets}") +
  `\napp: code\ncluster: surface: targets: {}\nidentity.#Signin & {signin: {${settings}}}\n`;

const BROKER = `broker: "https://id.example.com"`;

async function exported(code: string, expression: string) {
  const res = await cue(["export", "-", "-e", expression, "--out", "json"], code);
  return { ...res, value: res.success ? JSON.parse(res.stdout) : undefined };
}

Deno.test("GitHub and Facebook use the broker as public clients", async () => {
  const auth = await exported(signin(`${BROKER}, providers: ["github", "facebook"]`), "code.capabilities.auth.provider");
  assertEquals(auth.success, true, auth.stderr);
  for (const id of ["github", "facebook"]) {
    assertEquals(auth.value[id], { issuer: "https://id.example.com", client: "origin", scope: "openid profile email", params: `provider=${id}` });
  }
});

Deno.test("the broker stands in each provider's place, as defaults a deployment overrides and a release turns on", async () => {
  const env = await exported(signin(BROKER), "_cluster.surface.targets.auth.compose.environment");
  assertEquals(env.success, true, env.stderr);
  // A local stack signs in by what needs no one else: each deployment's
  // section names its providers, dev's none.
  assertEquals([env.value.PRONTO_DEPLOYMENT, env.value.OIDC_PROVIDERS], ["dev", undefined]);
  assertEquals(env.value.OIDC_GOOGLE_ISSUER, "${OIDC_GOOGLE_ISSUER:-https://id.example.com}");
  assertEquals(env.value.OIDC_GOOGLE_CLIENT_ID, "${OIDC_GOOGLE_CLIENT_ID:-origin}");
  assertEquals(env.value.OIDC_GOOGLE_SCOPE, "${OIDC_GOOGLE_SCOPE:-openid profile email}");
  assertEquals(env.value.OIDC_GOOGLE_AUTHORIZE_PARAMS, "${OIDC_GOOGLE_AUTHORIZE_PARAMS:-provider=google}");
  // A public client: the program gives no secret, only the deployment's slot for one.
  assertEquals(env.value.OIDC_GOOGLE_CLIENT_SECRET, "${OIDC_GOOGLE_CLIENT_SECRET:-}");
});

Deno.test("with no broker, each provider is the app's own client, and Google's own button is the auth service's page, never the app's", async () => {
  const direct = `providers: ["google"], clients: google: {client: "c.apps.googleusercontent.com", credential: true}`;
  const env = await exported(signin(direct), "_cluster.surface.targets.auth.compose.environment");
  assertEquals(env.success, true, env.stderr);
  assertEquals(env.value.OIDC_GOOGLE_CLIENT_ID, "${OIDC_GOOGLE_CLIENT_ID:-c.apps.googleusercontent.com}");
  assertEquals(env.value.OIDC_GOOGLE_CREDENTIAL, "${OIDC_GOOGLE_CREDENTIAL:-true}");
  assertEquals(env.value.OIDC_GOOGLE_ISSUER, "${OIDC_GOOGLE_ISSUER:-}");
  // Google's script writes markup the app's Trusted Types refuse, so it runs
  // only in the auth service's framed page, whose policy the door leaves be.
  const caddy = await exported(signin(direct), `out[".pronto/docker/Caddyfile"].text`);
  assertEquals(caddy.success, true, caddy.stderr);
  assert(!caddy.value.includes("accounts.google.com"), "the app's policy admits nothing of Google's");
  assertStringIncludes(caddy.value, " /auth/oidc/google/button\n");
  // A credential is Google's alone.
  const apple = await exported(signin(`providers: ["apple"], clients: apple: {client: "x", credential: true}`), "code.capabilities.auth.provider");
  assert(!apple.success, "credential on apple is refused");
});

Deno.test("a client naming its own issuer is that issuer's, beside a broker standing in for the rest", async () => {
  // The Ory broker's `email`: an issuer and a client the operator registered
  // for this app (docs/decisions/2026-11-24-ory-broker.md).
  const both = `${BROKER}, providers: ["google", "email"], clients: email: {issuer: "https://auth.example.com/", client: "c-123"}`;
  const env = await exported(signin(both), "_cluster.surface.targets.auth.compose.environment");
  assertEquals(env.success, true, env.stderr);
  assertEquals(env.value.OIDC_GOOGLE_ISSUER, "${OIDC_GOOGLE_ISSUER:-https://id.example.com}");
  // As the issuer names itself, which discovery compares exactly.
  assertEquals(env.value.OIDC_EMAIL_ISSUER, "${OIDC_EMAIL_ISSUER:-https://auth.example.com/}");
  assertEquals(env.value.OIDC_EMAIL_CLIENT_ID, "${OIDC_EMAIL_CLIENT_ID:-c-123}");
  assertEquals(env.value.OIDC_EMAIL_SCOPE, "${OIDC_EMAIL_SCOPE:-openid profile email}");
  assertEquals(env.value.OIDC_EMAIL_AUTHORIZE_PARAMS, "${OIDC_EMAIL_AUTHORIZE_PARAMS:-}");
});

Deno.test("the app's cluster runs no broker of its own", async () => {
  const targets = await exported(signin(BROKER), "_cluster.surface.targets");
  assertEquals(targets.success, true, targets.stderr);
  assertEquals("identity-hydra" in targets.value, false);
  assertEquals("identity" in targets.value, false);
});

Deno.test("the terminal draws the way in and never sees the broker's settings", async () => {
  const files = await exported(signin(BROKER), "out");
  assertEquals(files.success, true, files.stderr);
  const auth = files.value[".pronto/shell/index.json"].data.auth;
  assertEquals(auth.providers, ["google"]);
  assertEquals("provider" in auth, false);
});

Deno.test("a provider name or broker address that is not one is refused", async () => {
  for (const settings of [`${BROKER}, providers: ["Google"]`, `${BROKER}, providers: []`, `broker: "id.example.com"`, `broker: "https://id.example.com/path"`, ""]) {
    const res = await exported(signin(settings), "{auth: _cluster.surface.targets.auth, provider: code.capabilities.auth.provider}");
    assert(!res.success, settings);
  }
});

// A pages build signs in as a guest: its in-browser cluster turns no provider
// on, so the terminal draws none there, beside a release that does.
Deno.test("every target admits social sign-in providers, pages among them", async () => {
  for (const target of ["pages", "cloudflare", "gcp", "k8s", "docker"]) {
    const program = signin(BROKER).replace("targets: []", `targets: ["${target}"]`) + (target === "k8s" ? K8S_DEPLOYMENT : "");
    const res = await cue(["export", "-", "-e", "out", "--out", "json"], program);
    assertEquals(res.success, true, res.stderr);
  }
});

Deno.test("an iOS host offers Sign in with Apple beside any other provider, as Apple's App Store requires; an Android one need not", async () => {
  const native = (hosts: string, providers: string) =>
    signin(`${BROKER}, providers: ${providers}`).replace("capabilities: {auth: required: false,", `capabilities: {native: ${hosts}, auth: required: false,`);
  const refused = await cue(["export", "-", "-e", "out", "--out", "json"], native(`["android", "ios"]`, `["google"]`));
  assertEquals(refused.success, false, "expected an iOS host with Google alone to fail");
  assertStringIncludes(refused.stderr, "App Store, which requires Sign in with Apple");
  for (const [hosts, providers] of [[`["android", "ios"]`, `["google", "apple"]`], [`["android"]`, `["google"]`]]) {
    const admitted = await cue(["export", "-", "-e", "out", "--out", "json"], native(hosts, providers));
    assertEquals(admitted.success, true, admitted.stderr);
  }
});

Deno.test("a provider signing in by its own button has no redirect, so no native host signs in by it", async () => {
  const direct = `providers: ["google"], clients: google: {client: "c.apps.googleusercontent.com", credential: true}`;
  const withHost = signin(direct).replace("capabilities: {auth: required: false,", `capabilities: {native: ["android"], auth: required: false,`);
  const refused = await cue(["export", "-", "-e", "out", "--out", "json"], withHost);
  assertEquals(refused.success, false, "expected a native host beside Google's button to fail");
  assertStringIncludes(refused.stderr, "google signs in by its own button (credential), which no native host draws");
});

Deno.test("Bluesky needs no client and no broker: AT Protocol's client is the app's origin, and no native host signs in by it", async () => {
  for (const settings of [`providers: ["bluesky"]`, `${BROKER}, providers: ["google", "bluesky"]`]) {
    const env = await exported(signin(settings), "_cluster.surface.targets.auth.compose.environment");
    assertEquals(env.success, true, env.stderr);
    const bluesky = Object.keys(env.value).filter((k) => k.startsWith("OIDC_BLUESKY_")).sort();
    assertEquals(bluesky, ["OIDC_BLUESKY_APPVIEW", "OIDC_BLUESKY_ENTRYWAY"], "nothing of a client's or broker's for Bluesky, only where it starts and reads profiles");
  }
  const withHost = signin(`providers: ["bluesky"]`).replace("capabilities: {auth: required: false,", `capabilities: {native: ["android"], auth: required: false,`);
  const refused = await cue(["export", "-", "-e", "out", "--out", "json"], withHost);
  assertEquals(refused.success, false, "expected a native host beside Bluesky to fail");
  assertStringIncludes(refused.stderr, "bluesky offers no native sign-in yet");
});

Deno.test("session admission configures both the container door and the auth runtime", async () => {
  const program = paymentProgram() + '\napp: capabilities: auth: {service: "/auth", admission: true}\n';
  const result = await exported(program, `{
    auth: out[".pronto/shell/index.json"].data.auth
    env: _cluster.surface.targets.auth.compose.environment
    door: out[".pronto/docker/Caddyfile"].text
  }`);
  assert(result.success, result.stderr);
  assertEquals(result.value.auth.guests, false);
  assertEquals(result.value.auth.required, true);
  assertEquals(result.value.auth.admission, true);
  assertEquals(result.value.env.AUTH_ACCOUNTS_ONLY, "true");
  assertEquals(result.value.env.AUTH_ADMISSION, "true");
  assertStringIncludes(result.value.door, "uri /auth/account/verify");
  assertEquals(result.value.env.AUTH_ADMISSION_GUESTS, undefined);
});

// Admission may decide guests too: the auth runtime is told so, the terminal
// still gives a browser no guest, and anything but {guests: true} is refused.
Deno.test("admission {guests: true} lets the auth runtime admit recognised guests, and nothing else changes", async () => {
  const program = (admission: string) => paymentProgram() + `\napp: capabilities: auth: {service: "/auth", admission: ${admission}}\n`;
  const result = await exported(program("{guests: true}"), `{
    auth: out[".pronto/shell/index.json"].data.auth
    env: _cluster.surface.targets.auth.compose.environment
  }`);
  assert(result.success, result.stderr);
  assertEquals(result.value.auth.guests, false);
  assertEquals(result.value.auth.required, true);
  assertEquals(result.value.auth.admission, { guests: true });
  assertEquals(result.value.env.AUTH_ACCOUNTS_ONLY, "true");
  assertEquals(result.value.env.AUTH_ADMISSION, "true");
  assertEquals(result.value.env.AUTH_ADMISSION_GUESTS, "true");
  const wrong = await cue(["export", "-", "-e", "out", "--out", "json"], program("{guests: false}"));
  assert(!wrong.success);
});

// A passkey only enrolled from an account reaches the shell's catalogue check
// and each deployment's identity, which the auth runtime reads; the dev
// stack's passkeys sign up. The default sets neither.
Deno.test("passkeys enrolled from an account configure the shell and the deployments' identity", async () => {
  const program = (passkeys: string) => paymentProgram() + `\napp: capabilities: auth: {service: "/auth", admission: true${passkeys}}\n`;
  const query = `{
    auth: out[".pronto/shell/index.json"].data.auth
    env: _cluster.surface.targets.auth.compose.environment
  }`;
  const enrolledProgram = program(`, passkeys: "enrolled", providers: ["google"]`);
  const enrolled = await exported(enrolledProgram, query);
  assert(enrolled.success, enrolled.stderr);
  assertEquals(enrolled.value.auth.passkeys, "enrolled");
  assertEquals(enrolled.value.env.AUTH_PASSKEYS, undefined);
  const dev = await exported(enrolledProgram, `out["config.json"].data.deployments.dev.identity`);
  assert(dev.success, dev.stderr);
  assertEquals(dev.value, { providers: [] });
  const signup = await exported(program(""), query);
  assert(signup.success, signup.stderr);
  // Unset, so no app that leaves it regenerates.
  assertEquals(signup.value.auth.passkeys, undefined);
  assertEquals(signup.value.env.AUTH_PASSKEYS, undefined);
  const stepUpProgram = program(`, passkeys: "step-up", providers: ["google"]`);
  const stepUp = await exported(stepUpProgram, query);
  assert(stepUp.success, stepUp.stderr);
  assertEquals(stepUp.value.auth.passkeys, "step-up");
  assertEquals(stepUp.value.env.AUTH_PASSKEYS, undefined);
  const stepUpDev = await exported(stepUpProgram, `out["config.json"].data.deployments.dev.identity`);
  assert(stepUpDev.success, stepUpDev.stderr);
  assertEquals(stepUpDev.value, { providers: [] });
  const stepUpAlone = await cue(["export", "-", "-e", "out", "--out", "json"], program(`, passkeys: "step-up"`));
  assertEquals(stepUpAlone.success, false, "passkeys step-up with no provider to sign in through was accepted");
  const offProgram = program(`, passkeys: "off", providers: ["google"]`);
  const off = await exported(offProgram, query);
  assert(off.success, off.stderr);
  assertEquals(off.value.auth.passkeys, "off");
  assertEquals(off.value.env.AUTH_PASSKEYS, undefined);
  const offDev = await exported(offProgram, `out["config.json"].data.deployments.dev.identity`);
  assert(offDev.success, offDev.stderr);
  assertEquals(offDev.value, { providers: [] });
  const offAlone = await cue(["export", "-", "-e", "out", "--out", "json"], program(`, passkeys: "off"`));
  assertEquals(offAlone.success, false, "passkeys off with no provider to sign in through was accepted");
  const unknown = await cue(["export", "-", "-e", "out", "--out", "json"], program(`, passkeys: "never"`));
  assertEquals(unknown.success, false, "a passkey mode pronto does not know was accepted");
  // With no provider, no account could ever be made.
  const alone = await cue(["export", "-", "-e", "out", "--out", "json"], program(`, passkeys: "enrolled"`));
  assertEquals(alone.success, false, "passkeys enrolled with no provider to make an account were accepted");
});
