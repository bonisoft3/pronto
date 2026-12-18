// The broker end to end, every piece Ory's own and unmodified (compose.yaml):
// an app's auth service (mecha's services/auth/oidc.ts) signs a person in
// through Hydra as an `email` provider, Kratos proving the person by the code
// it mails them, read here from Mailpit. Needs Docker.
//   deno test --config deno.json --allow-all identity/ory/broker.integration.test.ts   (from plugins/pronto)
import { assert, assertEquals, assertMatch, assertNotEquals } from "@std/assert";
import { signJwt } from "@bonisoft3/mecha/services/auth/jwt.ts";
import { sessionClaims } from "@bonisoft3/mecha/services/auth/claims.ts";
import { type Links, oidc, type Profile, providersFrom, providerStill } from "@bonisoft3/mecha/services/auth/oidc.ts";
import { deviceSession } from "@bonisoft3/mecha/services/auth/session.ts";
import { registerClients } from "../register.ts";

const here = new URL(".", import.meta.url).pathname;
const ORIGIN = "https://app-a.test";
const SECRET = "a-test-secret-that-is-at-least-32-chars";
const HYDRA = "http://localhost:4444", HYDRA_ADMIN = "http://localhost:4445";
const KRATOS = "http://localhost:4433", KRATOS_ADMIN = "http://localhost:4434", MAILPIT = "http://localhost:8025";

const project = `pronto-broker-test-${crypto.randomUUID()}`;
const stack = ["compose", "-p", project, "-f", `${here}compose.yaml`, "-f", `${here}compose.test.yaml`];
let started = false;
globalThis.addEventListener("unload", () => {
  if (!started) return;
  const out = new Deno.Command("docker", { args: [...stack, "down", "-v", "--remove-orphans"] }).outputSync();
  if (!out.success) throw new Error(new TextDecoder().decode(out.stderr));
});

async function compose(...args: string[]) {
  started = true;
  const out = await new Deno.Command("docker", { args: [...stack, ...args] }).output();
  if (!out.success) throw new Error(`docker compose ${args.join(" ")}: ${new TextDecoder().decode(out.stderr)}`);
}

/** A browser's cookies across the broker's hosts, which share localhost. */
function browser() {
  const jar = new Map<string, string>();
  return async (url: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set("cookie", [...jar].filter(([, v]) => v !== "").map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await fetch(url, { ...init, headers, redirect: "manual" });
    for (const c of res.headers.getSetCookie()) {
      const [kv] = c.split(";");
      const i = kv.indexOf("=");
      jar.set(kv.slice(0, i), kv.slice(i + 1));
    }
    return res;
  };
}

/** The code Kratos mailed `to` after `earlier` messages, once Mailpit holds
 * it (Mailpit lists the newest first). */
async function mailedCode(to: string, earlier = 0): Promise<string> {
  for (let i = 0; i < 50; i++) {
    const { messages } = await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`)).json();
    if (messages.length > earlier) {
      const { Text } = await (await fetch(`${MAILPIT}/api/v1/message/${messages[0].ID}`)).json();
      return (Text as string).match(/\b(\d{6})\b/)![1];
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`no code reached ${to}`);
}

/** An app's auth service at ORIGIN, signing in through the broker as its
 * `email` provider, and the profiles it linked. */
/** An app the operator registered first-party, or (`registers`) one that
 * registered itself as its release does. */
async function anApp(
  origin = ORIGIN,
  registers = false,
  opts: { sessionOwner?: string } = {},
) {
  const client = registers ? null : await (await fetch(`${HYDRA_ADMIN}/admin/clients`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "an app", token_endpoint_auth_method: "none", redirect_uris: [`${origin}/auth/oidc/email/callback`],
      grant_types: ["authorization_code"], response_types: ["code"], scope: "openid email profile", subject_type: "pairwise", skip_consent: true,
    }),
  })).json();
  const asked = { OIDC_PROVIDERS: "email", OIDC_EMAIL_ISSUER: HYDRA, OIDC_EMAIL_CLIENT_ID: client?.client_id ?? "origin", OIDC_EMAIL_SCOPE: "openid email profile" };
  // Regression: a self-registering app has two providers through the broker,
  // since one pairwise client for both callbacks was refused at sign-in.
  const env: Record<string, string> = registers
    ? await registerClients({ ...asked, OIDC_PROVIDERS: "email,google", OIDC_GOOGLE_ISSUER: HYDRA, OIDC_GOOGLE_CLIENT_ID: "origin" }, origin)
    : asked;
  // registerClients takes the providers as OIDC_PROVIDERS; the auth service
  // takes them from its deployment's identity.
  const { OIDC_PROVIDERS: named, ...settings } = env;
  const providers = providersFrom((name) => settings[name], { providers: named.split(",") });
  const linked: Profile[] = [];
  const synced: Profile[] = [];
  const links: Links = {
    userFor(p) {
      linked.push(p);
      return Promise.resolve({ id: "u1", handle: "ada-0001", name: p.name, email: p.email });
    },
    addTo: () => Promise.reject(new Error("no way is added in this test")),
    handleOf: (_p, _i, _s, id) => Promise.resolve(id === "u1" ? { handle: "ada-0001", name: null, email: null } : null),
    syncFor: (p) => {
      synced.push(p);
      return Promise.resolve({ ok: true });
    },
  };
  const stands = providerStill(providers, links);
  const device = deviceSession({
    secret: SECRET,
    origin: () => origin,
    still: (way, sub) => way.kind === "provider" ? stands(way, sub) : Promise.resolve(null),
    issue: (u, proof) => signJwt(SECRET, sessionClaims(origin, u, proof, Math.floor(Date.now() / 1000) + 60)),
  });
  return {
    origin,
    serve: oidc({
      secret: SECRET,
      origin: () => origin,
      providers,
      links,
      device,
      ...(opts.sessionOwner ? { sessionOwner: () => Promise.resolve(opts.sessionOwner!) } : {}),
    }),
    linked,
    synced,
  };
}

/** The reader's way from the app to the broker's login challenge, and back
 * from the broker's answer to the app's callback, signed in. */
async function through(app: Awaited<ReturnType<typeof anApp>>, go: ReturnType<typeof browser>, prove: (challenge: string) => Promise<string>) {
  let res = await app.serve(new Request(`${app.origin}/auth/oidc/email/start?return=/after`))!;
  assertEquals(res.status, 303);
  const appCookies = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  res = await go(res.headers.get("location")!);
  const challenge = new URL(res.headers.get("location")!).searchParams.get("login_challenge")!;
  assert(challenge, `Hydra asks for a login: ${res.headers.get("location")}`);
  // Back through Hydra's consent, which a first-party app skips, to the app.
  let next = await prove(challenge);
  for (let hop = 0; hop < 6 && !next.startsWith(app.origin); hop++) {
    res = await go(next);
    // The consent step naming an app no record vouches for: the reader goes on via POST.
    if (res.status === 200 && new URL(next).pathname === "/consent") {
      const html = await res.text();
      const csrf = html.match(/name="csrf"\s+value="([^"]+)"/)?.[1] ?? "";
      const challenge = html.match(/name="consent_challenge"\s+value="([^"]+)"/)?.[1] ?? "";
      const postRes = await go(new URL("/consent", next).toString(), {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", origin: new URL(next).origin },
        body: new URLSearchParams({ consent_challenge: challenge, csrf, go: "1" }),
      });
      next = new URL(postRes.headers.get("location")!, next).toString();
      continue;
    }
    next = new URL(res.headers.get("location")!, next).toString();
  }
  assert(next.startsWith(`${app.origin}/auth/oidc/email/callback?`), next);
  res = await app.serve(new Request(next, { headers: { cookie: appCookies } }))!;
  assertEquals([res.status, res.headers.get("location")], [303, "/after"]);
  assert(res.headers.getSetCookie().some((c) => /^(__Host-)?mecha_session=/.test(c)), "the device is signed in");
}

/** What Ory's UI does with a flow, as its page's script would: the flow,
 * and a submit carrying its CSRF token. */
async function flowOf(go: ReturnType<typeof browser>, kind: "login" | "registration", challenge: string) {
  const flow = await (await go(`${KRATOS}/self-service/${kind}/browser${challenge ? "?login_challenge=" + challenge : ""}`, { headers: { accept: "application/json" } })).json();
  const csrf = flow.ui.nodes.find((n: { attributes: { name?: string } }) => n.attributes.name === "csrf_token").attributes.value;
  return async (body: Record<string, unknown>) =>
    await (await go(`${KRATOS}/self-service/${kind}?flow=${flow.id}`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json" }, body: JSON.stringify({ ...body, csrf_token: csrf }) })).json();
}

async function socialCallback(go: ReturnType<typeof browser>, redirect: string, subject: string = crypto.randomUUID()) {
  const auth = new URL(redirect);
  assertEquals(auth.origin, "http://test-issuer:8080");
  const callback = new URL(auth.searchParams.get("redirect_uri")!);
  assertEquals(callback.origin, KRATOS);
  callback.searchParams.set("state", auth.searchParams.get("state")!);
  callback.searchParams.set("code", subject);
  return await go(callback.href, { headers: { accept: "application/json" } });
}

Deno.test("Kratos offers both social providers and binds the GitHub code with PKCE", async () => {
  await compose("up", "-d", "--wait");
  const go = browser();
  const headers = { accept: "application/json" };
  const flow = await (await go(`${KRATOS}/self-service/login/browser`, { headers })).json();
  const nodes: { group: string; attributes: { name: string; value: string } }[] = flow.ui.nodes;
  const providers = nodes.filter((n) => n.group === "oidc" && n.attributes.name === "provider");
  assertEquals(providers.map((n) => n.attributes.value).sort(), ["facebook", "github", "mock", "mockgoogle"]);

  // Facebook's adapter contacts its discovery endpoint even to construct the redirect.
  const csrf = nodes.find((n) => n.attributes.name === "csrf_token")!;
  const response = await go(flow.ui.action, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ method: "oidc", provider: "github", csrf_token: csrf.attributes.value }),
  });
  const next = new URL((await response.json()).redirect_browser_to);
  assertEquals(next.hostname, "github.com");
  assertEquals(next.searchParams.get("client_id"), "test-github");
  assertEquals(next.searchParams.get("scope"), "read:user");
  assertEquals(next.searchParams.get("redirect_uri"), `${KRATOS}/self-service/methods/oidc/callback`);
  assertEquals(next.searchParams.get("code_challenge_method"), "S256");
});

Deno.test({
  name: "an OIDC callback creates a social identity and only a mailbox code adds an email login",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    await compose("up", "-d", "--wait");
    const app = await anApp();
    const go = browser();
    await through(app, go, async (challenge) => {
      const submit = await flowOf(go, "login", challenge);
      const reply = await submit({ method: "oidc", provider: "mock" });
      const res = await socialCallback(go, reply.redirect_browser_to);
      const result = await res.json();
      assertEquals(result.session.identity.traits, { social_only: true, name: "Sam" });
      return result.continue_with.find((c: { action: string }) => c.action === "redirect_browser_to").redirect_browser_to;
    });
    assertEquals(app.linked[0].email, null);
    const email = `sam+${crypto.randomUUID()}@example.test`;
    const post = (path: string, body: Record<string, string>) => go(`http://localhost:4456/broker-api/email-change/${path}`, {
      method: "POST", headers: { origin: "http://localhost:4456", "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const start = await post("start", { new_email: email });
    assertEquals(start.status, 200);
    await start.body?.cancel();
    const confirmed = await post("confirm", { code: await mailedCode(email) });
    assertEquals(await confirmed.json(), { email, email_verified: true });
    const [person] = await (await fetch(`${KRATOS_ADMIN}/admin/identities?credentials_identifier=${encodeURIComponent(email)}`)).json();
    assertEquals(person.traits, { email, name: "Sam" });
    assertEquals(person.verifiable_addresses[0].verified, true);
    const again = await anApp();
    const fresh = browser();
    await through(again, fresh, async (challenge) => {
      const submit = await flowOf(fresh, "login", challenge);
      const count = (await mailedMessages(email, 2)).length;
      assertEquals((await submit({ method: "code", identifier: email })).state, "sent_email");
      return (await submit({ method: "code", identifier: email, code: await mailedCode(email, count) })).redirect_browser_to;
    });
    assertEquals(again.linked[0].sub, app.linked[0].sub);
  },
});

Deno.test({
  name: "Workspace registration keeps the verified mailbox",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    await compose("up", "-d", "--wait");
    const go = browser();
    const submit = await flowOf(go, "registration", "");
    const reply = await submit({ method: "oidc", provider: "mockgoogle" });
    const subject = `workspace-${crypto.randomUUID()}`;
    const res = await socialCallback(go, reply.redirect_browser_to, subject);
    const { session } = await res.json();
    assertEquals(session.identity.traits.email, `${subject}@example.test`);
    assertEquals(session.identity.verifiable_addresses[0].verified, true);
    const active = await (await go(`${KRATOS}/sessions/whoami`)).json();
    assertEquals(active.authentication_methods.map((m: { method: string; provider: string }) => [m.method, m.provider]), [["oidc", "mockgoogle"]]);
    const linked = await (await fetch(`${KRATOS_ADMIN}/admin/identities/${session.identity.id}?include_credential=oidc`)).json();
    const [credential] = linked.credentials.oidc.config.providers;
    assertEquals(credential.subject, subject);
    const claims = JSON.parse(atob(credential.initial_id_token.split(".")[1].replaceAll("-", "+").replaceAll("_", "/")));
    assertEquals([claims.sub, claims.email, claims.email_verified, claims.hd], [subject, session.identity.traits.email, true, "example.test"]);
  },
});

Deno.test({
  name: "social registration cannot attach a form-supplied email to a provider subject",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    await compose("up", "-d", "--wait");
    const register = await flowOf(browser(), "registration", "");
    const code = await register({ method: "code", traits: { social_only: true } });
    assertEquals(code.session, undefined);
    assertNotEquals(code.state, "sent_email");
    for (const [provider, prefix] of [["mock", ""], ["mockgoogle", ""], ["mockgoogle", "workspace-"]]) {
      const go = browser();
      const email = `${crypto.randomUUID()}@example.test`;
      const submit = await flowOf(go, "registration", "");
      const reply = await submit({ method: "oidc", provider, traits: { email } });
      const res = await socialCallback(go, reply.redirect_browser_to, prefix + crypto.randomUUID());
      assertEquals(res.status, 400);
      await res.body?.cancel();
      const lookup = await fetch(`${KRATOS_ADMIN}/admin/identities?credentials_identifier=${encodeURIComponent(email)}`);
      assertEquals(await lookup.json(), []);
    }
  },
});

Deno.test({
  name: "an app signs a person in through the broker by the code Kratos mails them, under a subject of its own",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    await compose("up", "-d", "--wait");
    const app = await anApp();
    const email = `ada+${crypto.randomUUID()}@example.test`;
    const person = await (await fetch(`${KRATOS_ADMIN}/admin/identities`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ schema_id: "person", traits: { email, name: "Ada" } }),
    })).json();
    const go = browser();
    await through(app, go, async (challenge) => {
      const submit = await flowOf(go, "login", challenge);
      assertEquals((await submit({ method: "code", identifier: email })).state, "sent_email");
      return (await submit({ method: "code", identifier: email, code: await mailedCode(email) })).redirect_browser_to;
    });
    // The app knows the person by the address Kratos verified and a subject
    // of its own, never Kratos's identity id.
    assertEquals(app.linked.length, 1);
    const [p] = app.linked;
    assertEquals([p.provider, p.issuer, p.email, p.name], ["email", HYDRA, email, "Ada"]);
    assertMatch(p.sub, /^[0-9a-f]{64}$/);
    assertNotEquals(p.sub, person.id);
    assertEquals(p.proof.amr, ["code"]);
  },
});

Deno.test({
  name: "a reader new to the broker signs up by the code mailed to the address they give, and the app learns it verified",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    await compose("up", "-d", "--wait");
    const app = await anApp();
    const email = `bea+${crypto.randomUUID()}@example.test`;
    const go = browser();
    await through(app, go, async (challenge) => {
      const submit = await flowOf(go, "registration", challenge);
      assertEquals((await submit({ method: "code", traits: { email } })).state, "sent_email");
      // A registration answers with a session, and where the browser goes on.
      const done = await submit({ method: "code", traits: { email }, code: await mailedCode(email) });
      return done.continue_with.find((c: { action: string }) => c.action === "redirect_browser_to").redirect_browser_to;
    });
    assertEquals(app.linked.length, 1);
    assertEquals([app.linked[0].email, app.linked[0].proof.amr], [email, ["code"]]);
  },
});

Deno.test({
  name: "one person signing in to apps on two hosts is a subject of its own in each",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    await compose("up", "-d", "--wait");
    // Hydra's pairwise subject hashes the redirect's host, so apps on two hosts
    // see two subjects; the address they are both given still names the
    // person in each (docs/decisions/2026-11-24-ory-broker.md).
    const apps = [await anApp("https://app-a.test"), await anApp("https://app-b.test")];
    const email = `di+${crypto.randomUUID()}@example.test`;
    await fetch(`${KRATOS_ADMIN}/admin/identities`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ schema_id: "person", traits: { email } }),
    });
    for (const [i, app] of apps.entries()) {
      const go = browser();
      await through(app, go, async (challenge) => {
        const submit = await flowOf(go, "login", challenge);
        await submit({ method: "code", identifier: email });
        return (await submit({ method: "code", identifier: email, code: await mailedCode(email, i) })).redirect_browser_to;
      });
    }
    assertNotEquals(apps[0].linked[0].sub, apps[1].linked[0].sub);
  },
});

Deno.test({
  name: "a password is no way to sign up, so no one can set one for an address before its owner proves it",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    await compose("up", "-d", "--wait");
    const app = await anApp();
    const go = browser();
    let res = await app.serve(new Request(`${app.origin}/auth/oidc/email/start?return=/after`))!;
    res = await go(res.headers.get("location")!);
    const challenge = new URL(res.headers.get("location")!).searchParams.get("login_challenge")!;
    const submit = await flowOf(go, "registration", challenge);
    const refused = await submit({ method: "password", traits: { email: `eve+${crypto.randomUUID()}@example.test` }, password: `a long passphrase ${crypto.randomUUID()}` });
    assertEquals(refused.continue_with, undefined);
    assertEquals(refused.session, undefined);
  },
});

Deno.test({
  name: "the stock UI approves no consent, and a signed-in person changes no address the broker signs in by",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    await compose("up", "-d", "--wait");
    // Regression: the UI's own consent route named the person from the
    // browser's session and approved clients the broker's step refuses.
    const ui = await fetch("http://localhost:4455/consent?consent_challenge=any", { redirect: "manual" });
    await ui.body?.cancel();
    assert(ui.status >= 400 || !(ui.headers.get("location") ?? "").includes("localhost:4444"), `the UI's consent answered ${ui.status} ${ui.headers.get("location")}`);
    // Regression: an address changed unproven is one its owner may later sign
    // in by a code to, so two people would share the account.
    const app = await anApp();
    const email = `fay+${crypto.randomUUID()}@example.test`;
    const go = browser();
    await through(app, go, async (challenge) => {
      const submit = await flowOf(go, "registration", challenge);
      await submit({ method: "code", traits: { email } });
      const done = await submit({ method: "code", traits: { email }, code: await mailedCode(email) });
      return done.continue_with.find((c: { action: string }) => c.action === "redirect_browser_to").redirect_browser_to;
    });
    const settings = await (await go(`${KRATOS}/self-service/settings/browser`, { headers: { accept: "application/json" } })).json();
    const groups = new Set((settings.ui.nodes ?? []).map((n: { group: string }) => n.group));
    assertEquals(groups.has("oidc"), true);
    assertEquals(groups.has("password"), false);
    assertEquals(groups.has("profile"), false, `settings offers ${[...groups]}`);
  },
});

Deno.test({
  name: "an app registering its own client, as its release does, is named to the reader and learns no address",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    await compose("up", "-d", "--wait");
    // No TXT record vouches for app.example (a reserved name no lookup
    // reaches), so the broker treats it as any stranger's app.
    const app = await anApp("https://app.example", true);
    const email = `gil+${crypto.randomUUID()}@example.test`;
    const go = browser();
    await through(app, go, async (challenge) => {
      const submit = await flowOf(go, "registration", challenge);
      await submit({ method: "code", traits: { email } });
      const done = await submit({ method: "code", traits: { email }, code: await mailedCode(email) });
      return done.continue_with.find((c: { action: string }) => c.action === "redirect_browser_to").redirect_browser_to;
    });
    assertEquals(app.linked.length, 1);
    assertEquals(app.linked[0].email ?? null, null);
  },
});

Deno.test({
  name: "direct Hydra DCR is disabled and /broker-api/register refuses skip_consent and sector_identifier_uri",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    await compose("up", "-d", "--wait");
    const direct = await fetch(`${HYDRA}/oauth2/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "attacker",
        redirect_uris: ["https://attacker.test/auth/oidc/email/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
        scope: "openid email",
        subject_type: "pairwise",
      }),
    });
    await direct.body?.cancel();
    assertEquals(direct.status, 404);

    for (const extra of [
      { skip_consent: true },
      { sector_identifier_uri: "https://evil.test/sector.json" },
      { subject_type: "public" },
      { token_endpoint_auth_method: "client_secret_basic" },
    ]) {
      const refused = await fetch("http://localhost:4456/broker-api/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "attacker",
          redirect_uris: ["https://attacker.test/auth/oidc/email/callback"],
          ...extra,
        }),
      });
      await refused.body?.cancel();
      assertEquals(refused.status, 400);
    }
  },
});

async function mailedMessages(to: string, minCount = 1): Promise<{ Subject: string; Text: string }[]> {
  for (let i = 0; i < 50; i++) {
    const { messages } = await (await fetch(`${MAILPIT}/api/v1/search?query=${encodeURIComponent(`to:${to}`)}`)).json();
    if (messages.length >= minCount) {
      return await Promise.all(
        messages.map((m: { ID: string }) => fetch(`${MAILPIT}/api/v1/message/${m.ID}`).then((r) => r.json())),
      );
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`expected >=${minCount} messages for ${to}`);
}

Deno.test({
  name: "proven email change rotates verified Kratos email, notifies both addresses, and retires the old email",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    await compose("up", "-d", "--force-recreate", "--wait");
    const app = await anApp();
    const oldEmail = `ada-old+${crypto.randomUUID()}@example.test`;
    const newEmail = `ada-new+${crypto.randomUUID()}@example.test`;
    const go = browser();
    let identityId = "";

    await through(app, go, async (challenge) => {
      const submit = await flowOf(go, "registration", challenge);
      await submit({ method: "code", traits: { email: oldEmail } });
      const done = await submit({ method: "code", traits: { email: oldEmail }, code: await mailedCode(oldEmail) });
      identityId = done.session.identity.id;
      return done.continue_with.find((c: { action: string }) => c.action === "redirect_browser_to").redirect_browser_to;
    });

    const sessionRes = await go("http://localhost:4456/broker-api/session");
    assertEquals(sessionRes.status, 200);
    const sessionBody = await sessionRes.json();
    assertEquals(sessionBody.identityId, identityId);
    assertEquals(sessionBody.email, oldEmail);
    assertEquals(sessionBody.emailVerified, true);
    assertEquals(sessionBody.privileged, true);

    const startRes = await go("http://localhost:4456/broker-api/email-change/start", {
      method: "POST",
      headers: { origin: "http://localhost:4456", "content-type": "application/json" },
      body: JSON.stringify({ new_email: newEmail }),
    });
    assertEquals(startRes.status, 200);
    const challengeCookie = (startRes.headers.get("set-cookie") ?? "").split(";")[0];
    assert(challengeCookie.startsWith("broker_email_change="));
    const payloadB64 = challengeCookie.slice("broker_email_change=".length).split(".")[0].replaceAll("-", "+").replaceAll("_", "/");
    const cookiePayload = JSON.parse(atob(payloadB64 + "=".repeat((4 - (payloadB64.length % 4)) % 4)));
    assertEquals(Object.keys(cookiePayload).sort(), ["exp", "id", "identityId", "purpose"]);
    assertEquals(await startRes.json(), { pending_email: newEmail, expires_in: 600 });

    const code = await mailedCode(newEmail);
    const oldAlerts = await mailedMessages(oldEmail, 2);
    assert(oldAlerts.some((m) => /email change requested/i.test(m.Subject)));

    // Before confirmation, the old email remains active and wrong codes lock out atomically in Postgres.
    const wrongCode = code === "000000" ? "111111" : "000000";
    const parallelWrong = await Promise.all(
      Array.from({ length: 6 }, () =>
        go("http://localhost:4456/broker-api/email-change/confirm", {
          method: "POST",
          headers: { origin: "http://localhost:4456", "content-type": "application/json" },
          body: JSON.stringify({ code: wrongCode }),
        }).then(async (r) => ({ status: r.status, body: await r.json() }))
      ),
    );
    assert(parallelWrong.some((r) => r.status === 429 && r.body.error === "too_many_attempts"));
    const preIdentity = await (await fetch(`${KRATOS_ADMIN}/admin/identities/${identityId}`)).json();
    assertEquals(preIdentity.traits.email, oldEmail);

    // Start a clean challenge after lockout and confirm atomically.
    const startRes2 = await go("http://localhost:4456/broker-api/email-change/start", {
      method: "POST",
      headers: { origin: "http://localhost:4456", "content-type": "application/json" },
      body: JSON.stringify({ new_email: newEmail }),
    });
    assertEquals(startRes2.status, 200);
    await startRes2.body?.cancel();
    const code2 = await mailedCode(newEmail, 1);

    const confirmRes = await go("http://localhost:4456/broker-api/email-change/confirm", {
      method: "POST",
      headers: { origin: "http://localhost:4456", "content-type": "application/json" },
      body: JSON.stringify({ code: code2 }),
    });
    assertEquals(confirmRes.status, 200);
    assertEquals(await confirmRes.json(), { email: newEmail, email_verified: true });

    // Immediately after confirmation (before any fresh code login), Kratos stores verified=true
    // and /broker-api/session reports the rotated verified address.
    const postIdentity = await (await fetch(`${KRATOS_ADMIN}/admin/identities/${identityId}`)).json();
    assertEquals(postIdentity.traits.email, newEmail);
    assert(
      (postIdentity.verifiable_addresses ?? []).some(
        (a: { value: string; verified: boolean; status?: string }) =>
          a.value === newEmail && a.verified === true && a.status === "completed",
      ),
    );
    const postSessionRes = await go("http://localhost:4456/broker-api/session");
    assertEquals(postSessionRes.status, 200);
    const postSessionBody = await postSessionRes.json();
    assertEquals(postSessionBody.email, newEmail);
    assertEquals(postSessionBody.emailVerified, true);

    const postOldMsgs = await mailedMessages(oldEmail, 4);
    assert(postOldMsgs.some((m) => /email address was changed/i.test(m.Subject)));
    const postNewMsgs = await mailedMessages(newEmail, 3);
    assert(postNewMsgs.some((m) => /email address has been updated/i.test(m.Subject)));

    // Old email no longer exists in Kratos credential lookup; new email signs in.
    const oldLookup = await (await fetch(`${KRATOS_ADMIN}/admin/identities?credentials_identifier=${encodeURIComponent(oldEmail)}`)).json();
    assertEquals(oldLookup.length, 0);

    const app2 = await anApp();
    const goNew = browser();
    await through(app2, goNew, async (challenge) => {
      const submit = await flowOf(goNew, "login", challenge);
      assertEquals((await submit({ method: "code", identifier: newEmail })).state, "sent_email");
      return (await submit({ method: "code", identifier: newEmail, code: await mailedCode(newEmail, 3) })).redirect_browser_to;
    });
    assertEquals(app2.linked.length, 1);
    assertEquals(app2.linked[0].email, newEmail);
    assertEquals(app2.linked[0].sub, app.linked[0].sub);
  },
});

Deno.test({
  name: "OIDC reauth via POST /auth/oidc/email/start forces Kratos refresh=true and syncs new email + fresh auth_time",
  sanitizeResources: false,
  sanitizeOps: false,
  async fn() {
    await compose("up", "-d", "--force-recreate", "--wait");
    const app = await anApp(ORIGIN, false, { sessionOwner: "u1" });
    const oldEmail = `reauth-old+${crypto.randomUUID()}@example.test`;
    const newEmail = `reauth-new+${crypto.randomUUID()}@example.test`;
    const go = browser();

    await through(app, go, async (challenge) => {
      const submit = await flowOf(go, "registration", challenge);
      await submit({ method: "code", traits: { email: oldEmail } });
      const done = await submit({ method: "code", traits: { email: oldEmail }, code: await mailedCode(oldEmail) });
      return done.continue_with.find((c: { action: string }) => c.action === "redirect_browser_to").redirect_browser_to;
    });
    assertEquals(app.linked.length, 1);
    const firstSub = app.linked[0].sub;
    const firstAuthTime = app.linked[0].proof.auth_time!;

    const startChange = await go("http://localhost:4456/broker-api/email-change/start", {
      method: "POST",
      headers: { origin: "http://localhost:4456", "content-type": "application/json" },
      body: JSON.stringify({ new_email: newEmail }),
    });
    assertEquals(startChange.status, 200);
    await startChange.body?.cancel();
    const confirmChange = await go("http://localhost:4456/broker-api/email-change/confirm", {
      method: "POST",
      headers: { origin: "http://localhost:4456", "content-type": "application/json" },
      body: JSON.stringify({ code: await mailedCode(newEmail) }),
    });
    assertEquals(confirmChange.status, 200);
    await confirmChange.body?.cancel();

    // Passive sync (?sync=1) reuses existing Kratos SSO without a code login and delivers the verified new email.
    let res = await app.serve(new Request(`${app.origin}/auth/oidc/email/start?sync=1&return=/account`))!;
    assertEquals(res.status, 303);
    const passiveCookies = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    let passiveNext = res.headers.get("location")!;
    for (let hop = 0; hop < 8 && !passiveNext.startsWith(app.origin); hop++) {
      res = await go(passiveNext);
      passiveNext = new URL(res.headers.get("location")!, passiveNext).toString();
    }
    assert(passiveNext.startsWith(`${app.origin}/auth/oidc/email/callback?`), passiveNext);
    res = await app.serve(new Request(passiveNext, { headers: { cookie: passiveCookies } }))!;
    assertEquals([res.status, res.headers.get("location")], [303, "/account#ways=synced"]);
    assertEquals(app.synced.length, 1);
    assertEquals(app.synced[0].sub, firstSub);
    assertEquals(app.synced[0].email, newEmail);

    // Start OIDC reauth from the app -> Hydra (prompt=login&max_age=0) -> /start -> Kratos refresh=true.
    res = await app.serve(new Request(`${app.origin}/auth/oidc/email/start`, {
      method: "POST",
      headers: { origin: app.origin },
      body: new URLSearchParams({ reauth: "1", return: "/account" }),
    }))!;
    assertEquals(res.status, 303);
    const appCookies = res.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");

    res = await go(res.headers.get("location")!);
    const startUrl = res.headers.get("location")!;
    assertMatch(startUrl, /\/start\?login_challenge=/);

    res = await go(startUrl);
    assertEquals(res.status, 302);
    const kratosFlowUrl = new URL(res.headers.get("location")!);
    assertEquals(kratosFlowUrl.pathname, "/self-service/login/browser");
    assertEquals(kratosFlowUrl.searchParams.get("refresh"), "true");

    const flow = await (await go(kratosFlowUrl.toString(), { headers: { accept: "application/json" } })).json();
    const csrf = flow.ui.nodes.find((n: { attributes: { name?: string } }) => n.attributes.name === "csrf_token").attributes.value;
    const sendCode = await (await go(`${KRATOS}/self-service/login?flow=${flow.id}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ method: "code", identifier: newEmail, csrf_token: csrf }),
    })).json();
    assertEquals(sendCode.state, "sent_email");
    const done = await (await go(`${KRATOS}/self-service/login?flow=${flow.id}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ method: "code", identifier: newEmail, code: await mailedCode(newEmail, 2), csrf_token: csrf }),
    })).json();

    let next = done.redirect_browser_to as string;
    for (let hop = 0; hop < 6 && !next.startsWith(app.origin); hop++) {
      res = await go(next);
      next = new URL(res.headers.get("location")!, next).toString();
    }
    assert(next.startsWith(`${app.origin}/auth/oidc/email/callback?`), next);
    res = await app.serve(new Request(next, { headers: { cookie: appCookies } }))!;
    assertEquals([res.status, res.headers.get("location")], [303, "/account#ways=synced"]);
    assertEquals(app.synced.length, 2);
    assertEquals(app.synced[1].sub, firstSub);
    assertEquals(app.synced[1].email, newEmail);
    assert((app.synced[1].proof.auth_time ?? 0) >= firstAuthTime);
  },
});
