// The identity broker: one OpenID Connect provider the operator runs for
// every application, in front of the social providers whose clients the
// operator registers once. An application signs people in through it with no
// client, secret or console of its own (core.ts says how tenants stay apart).
//
// Plain HTTP: TLS is the platform's, as it is the door's. Its one persistent
// secret, BROKER_SECRET, derives the pairwise-subject key and the key that
// signs the round trip through a provider; the ID-token key is minted at
// start and never stored, since its tokens live five minutes and tenants
// fetch a key they do not know.
import { base64url, fromBase64url, jwksSource, type KeySource, randomToken, Refused, sha256url, signEs256, verifyIdToken } from "../oidc.ts";
import {
  type AuthRequest,
  Codes,
  idTokenClaims,
  type OptionalScope,
  pairwiseKey,
  pairwiseSubject,
  parseAuthorize,
  profileClaims,
  redeem,
  tenantTrustKey,
  tenantTxtHost,
  tenantTxtMatches,
} from "./core.ts";

const enc = new TextEncoder();

export interface Provider {
  name: string;
  label: string;
  authUrl: string;
  tokenUrl: string;
  /** An OpenID provider's: whose ID token says who signed in. */
  issuers?: readonly string[];
  keys?: KeySource;
  /** A provider with no ID token: who the access token is, in OpenID's claim
   * names. Its code is bound to the sign-in by PKCE, there being no nonce. */
  identify?: (accessToken: string, scopes: readonly OptionalScope[], fetcher: typeof fetch) => Promise<Claims>;
  clientId: string;
  clientSecret: string;
  responseMode?: "query" | "form_post";
  formatScope?: (scopes: readonly OptionalScope[]) => string;
  prompt?: string | null;
}

export function google(env: (k: string) => string | undefined): Provider | null {
  const clientId = env("GOOGLE_CLIENT_ID"), clientSecret = env("GOOGLE_CLIENT_SECRET");
  if (!clientId || !clientSecret) return null;
  return {
    name: "google",
    label: "Google",
    authUrl: env("GOOGLE_AUTH_URL") || "https://accounts.google.com/o/oauth2/v2/auth",
    tokenUrl: env("GOOGLE_TOKEN_URL") || "https://oauth2.googleapis.com/token",
    issuers: ["https://accounts.google.com", "accounts.google.com"],
    keys: jwksSource(env("GOOGLE_JWKS_URL") || "https://www.googleapis.com/oauth2/v3/certs"),
    clientId,
    clientSecret,
  };
}

export function apple(env: (k: string) => string | undefined): Provider | null {
  const clientId = env("APPLE_CLIENT_ID"), clientSecret = env("APPLE_CLIENT_SECRET");
  if (!clientId || !clientSecret) return null;
  return {
    name: "apple",
    label: "Apple",
    authUrl: env("APPLE_AUTH_URL") || "https://appleid.apple.com/auth/authorize",
    tokenUrl: env("APPLE_TOKEN_URL") || "https://appleid.apple.com/auth/token",
    issuers: ["https://appleid.apple.com", "appleid.apple.com"],
    keys: jwksSource(env("APPLE_JWKS_URL") || "https://appleid.apple.com/auth/keys"),
    clientId,
    clientSecret,
    responseMode: "form_post",
    formatScope: (scopes) => scopes.map((s) => (s === "profile" ? "name" : s)).join(" "),
    prompt: null,
  };
}

export function github(env: (k: string) => string | undefined): Provider | null {
  const clientId = env("GITHUB_CLIENT_ID"), clientSecret = env("GITHUB_CLIENT_SECRET");
  if (!clientId || !clientSecret) return null;
  const api = env("GITHUB_API_URL") || "https://api.github.com";
  return {
    name: "github",
    label: "GitHub",
    authUrl: env("GITHUB_AUTH_URL") || "https://github.com/login/oauth/authorize",
    tokenUrl: env("GITHUB_TOKEN_URL") || "https://github.com/login/oauth/access_token",
    clientId,
    clientSecret,
    // The public profile needs no scope; the addresses do.
    formatScope: (scopes) => (scopes.includes("email") ? "user:email" : ""),
    identify: async (accessToken, scopes, fetcher) => {
      const get = async (path: string) => {
        const res = await fetcher(`${api}${path}`, {
          headers: { accept: "application/vnd.github+json", authorization: `Bearer ${accessToken}`, "user-agent": "pronto-identity" },
        });
        if (!res.ok) {
          await res.body?.cancel();
          throw new Refused(`GET ${path} answered ${res.status}`);
        }
        return await res.json().catch(() => { throw new Refused(`GET ${path} answered no JSON`); });
      };
      const user = await get("/user") as { id?: unknown; name?: unknown; avatar_url?: unknown };
      // The numeric id, never the login: a login can be renamed and then taken by another person.
      if (!Number.isSafeInteger(user.id)) throw new Refused("GET /user named no id");
      const claims: Claims = { sub: String(user.id), name: user.name, picture: user.avatar_url };
      if (scopes.includes("email")) {
        const emails = await get("/user/emails?per_page=100") as { email?: unknown; primary?: unknown; verified?: unknown }[];
        // The primary address alone, and only verified: /user's own is whatever the person made public.
        const primary = Array.isArray(emails) ? emails.find((e) => e.primary === true && e.verified === true) : undefined;
        if (primary) Object.assign(claims, { email: primary.email, email_verified: true });
      }
      return claims;
    },
  };
}

export type Claims = Record<string, unknown> & { sub: string };

/** The PKCE verifier of one sign-in: keyed, since its nonce is in the URL. */
export async function legVerifier(key: CryptoKey, nonce: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(`pkce\u0000${nonce}`))));
}

/** Who the provider's code signed in, or Refused with why. */
export async function exchange(provider: Provider, p: {
  code: string;
  redirectUri: string;
  nonce: string;
  scopes: readonly OptionalScope[];
  key: CryptoKey;
  fetcher?: typeof fetch;
}): Promise<Claims> {
  const fetcher = p.fetcher ?? fetch;
  const form = new URLSearchParams({
    grant_type: "authorization_code", code: p.code, client_id: provider.clientId,
    client_secret: provider.clientSecret, redirect_uri: p.redirectUri,
  });
  if (provider.identify) form.set("code_verifier", await legVerifier(p.key, p.nonce));
  const res = await fetcher(provider.tokenUrl, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
    body: form,
  });
  if (!res.ok) throw new Refused(`token exchange answered ${res.status}: ${await res.text()}`);
  const tokens = await res.json().catch(() => { throw new Refused("token exchange answered no JSON"); });
  if (provider.identify) {
    // GitHub says no in a 200's `error`, which carries no token.
    if (typeof tokens.access_token !== "string") throw new Refused(`token exchange gave no access token: ${tokens.error}`);
    return await provider.identify(tokens.access_token, p.scopes, fetcher);
  }
  return await verifyIdToken(String(tokens.id_token ?? ""), {
    alg: "RS256", issuers: provider.issuers!, audience: provider.clientId, nonce: p.nonce, keys: provider.keys!,
  });
}

export function parseAppleUserJson(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as {
      name?: { firstName?: string; lastName?: string };
      email?: string;
    };
    const out: Record<string, unknown> = {};
    const fullName = [parsed?.name?.firstName, parsed?.name?.lastName]
      .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      .join(" ")
      .trim();
    if (fullName) out.name = fullName;
    if (typeof parsed?.email === "string" && parsed.email.trim().length > 0) {
      out.email = parsed.email.trim();
    }
    return out;
  } catch {
    return {};
  }
}

export async function hmacKey(secret: string, label: string): Promise<CryptoKey> {
  const root = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const derived = new Uint8Array(await crypto.subtle.sign("HMAC", root, enc.encode(label)));
  return crypto.subtle.importKey("raw", derived, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

// The round trip through a provider: the tenant's request, sealed under the
// broker's key so the provider's callback cannot be handed someone else's.
export async function seal(key: CryptoKey, claims: Record<string, unknown>): Promise<string> {
  const body = base64url(enc.encode(JSON.stringify(claims)));
  return `${body}.${base64url(new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(body))))}`;
}
export async function unseal(key: CryptoKey, token: unknown): Promise<Record<string, unknown> | null> {
  if (typeof token !== "string") return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  try {
    if (!(await crypto.subtle.verify("HMAC", key, fromBase64url(sig), enc.encode(body)))) return null;
    const claims = JSON.parse(new TextDecoder().decode(fromBase64url(body)));
    return typeof claims.exp === "number" && claims.exp > Date.now() / 1000 ? claims : null;
  } catch {
    return null;
  }
}

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'";

export function page(title: string, body: string, status = 200): Response {
  return new Response(`<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;font:17px/1.5 system-ui,sans-serif;background:#fafaf7;color:#1d1b20}
main{max-width:28rem;padding:2rem 1.5rem}h1{font-size:1.5rem;margin:0 0 .75rem}.origin{font-weight:700;word-break:break-all}
a.go{display:inline-flex;align-items:center;min-height:48px;padding:0 20px;border-radius:12px;background:#1f4f9e;color:#fff;font-weight:700;text-decoration:none}
.err{color:#a3331f;font-weight:600}small{color:#5a4d6e}@media (prefers-color-scheme:dark){body{background:#141316;color:#ece7ef}small{color:#b8adc6}.err{color:#f0a06b}}</style></head>
<body><main>${body}</main></body></html>
`, { status, headers: { "content-type": "text/html; charset=utf-8", "content-security-policy": PAGE_CSP, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export function back(redirectUri: string, params: Record<string, string>): Response {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { location: url.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer" } });
}

export type TxtResolver = (hostname: string) => Promise<readonly string[]>;

const RESERVED_DNS = /(^|\.)(localhost|example|invalid|test)$/i;

export const systemTxtResolver: TxtResolver = async (hostname) => {
  if (RESERVED_DNS.test(hostname) || hostname.includes(":") || /^\d+(\.\d+){3}$/.test(hostname)) return [];
  try {
    const rows = await Deno.resolveDns(`${hostname}.`, "TXT");
    return rows.map((chunks) => chunks.join(""));
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return [];
    throw e;
  }
};

export async function tenantVerifier(p: {
  issuer: string;
  secret: string;
  resolveTxt?: TxtResolver;
  now?: () => number;
  positiveTtlMs?: number;
  negativeTtlMs?: number;
  maxEntries?: number;
}): Promise<(tenant: string) => Promise<boolean>> {
  const issuer = p.issuer.replace(/\/$/, "");
  const key = await tenantTrustKey(p.secret);
  const resolveTxt = p.resolveTxt ?? systemTxtResolver;
  const now = p.now ?? Date.now;
  const posTtl = p.positiveTtlMs ?? 5 * 60_000;
  const negTtl = p.negativeTtlMs ?? 30_000;
  const maxEntries = p.maxEntries ?? 1024;
  const cache = new Map<string, { ok: boolean; expires: number }>();
  return async (tenant: string) => {
    const t = now();
    const hit = cache.get(tenant);
    if (hit && hit.expires > t) return hit.ok;
    const records = await resolveTxt(tenantTxtHost(tenant));
    const ok = await tenantTxtMatches(key, issuer, tenant, records);
    if (cache.size >= maxEntries && !cache.has(tenant)) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(tenant, { ok, expires: t + (ok ? posTtl : negTtl) });
    return ok;
  };
}

export async function broker(p: { issuer: string; secret: string; providers: Provider[]; codes?: Codes; resolveTxt?: TxtResolver }) {
  if (p.secret.length < 32) throw new Error("BROKER_SECRET is at least 32 characters");
  const issuer = p.issuer.replace(/\/$/, "");
  const providers = new Map(p.providers.map((x) => [x.name, x]));
  const pairwise = await pairwiseKey(p.secret);
  const stateKey = await hmacKey(p.secret, "broker round trip");
  const isTrusted = await tenantVerifier({ issuer, secret: p.secret, resolveTxt: p.resolveTxt });
  const codes = p.codes ?? new Codes();
  const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const kid = randomToken(8);
  const publicJwk = { ...(await crypto.subtle.exportKey("jwk", signing.publicKey)), kid, alg: "ES256", use: "sig" };
  const callback = (provider: string) => `${issuer}/callback/${provider}`;

  async function toProvider(provider: Provider, legToken: string, pn: string, scopes: readonly OptionalScope[] = []): Promise<Response> {
    const to = new URL(provider.authUrl);
    const scopeStr = provider.formatScope ? provider.formatScope(scopes) : ["openid", ...scopes].join(" ");
    const params: Record<string, string> = {
      client_id: provider.clientId,
      redirect_uri: callback(provider.name),
      response_type: "code",
      state: legToken,
      nonce: pn,
    };
    if (scopeStr) params.scope = scopeStr;
    if (provider.identify) {
      params.code_challenge = await sha256url(await legVerifier(stateKey, pn));
      params.code_challenge_method = "S256";
    }
    if (provider.responseMode === "form_post" && scopeStr) {
      params.response_mode = "form_post";
    }
    if (provider.prompt !== null) {
      params.prompt = provider.prompt ?? "select_account";
    }
    to.search = new URLSearchParams(params).toString();
    return new Response(null, { status: 302, headers: { location: to.toString(), "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  }

  async function authorize(url: URL): Promise<Response> {
    const parsed = parseAuthorize(url.searchParams, [...providers.keys()]);
    if (!parsed.ok) {
      if (parsed.redirect) return back(parsed.redirect, { error: parsed.error, state: url.searchParams.get("state") ?? "" });
      return page("Sign-in refused", `<h1>This sign-in can't continue</h1><p class="err">${esc(parsed.error)}</p>`, 400);
    }
    const r = parsed.request;
    const provider = providers.get(r.provider)!;
    const pn = randomToken(16);
    const trusted = await isTrusted(r.tenant);
    const scopes = trusted ? r.scopes : [];
    const leg = await seal(stateKey, { r: { ...r, scopes }, pn, exp: Math.floor(Date.now() / 1000) + 600 });
    if (trusted) return toProvider(provider, leg, pn, scopes);
    const host = new URL(r.tenant).host;
    return page(`Sign in to ${host}`, `<h1>Sign in to <span class="origin">${esc(host)}</span></h1>
<p>You'll continue with ${esc(provider.label)}. Only <span class="origin">${esc(r.tenant)}</span> learns that it's you, and it can't tell you apart in any other app.</p>
<p><a class="go" href="${esc(`${issuer}/authorize/continue?leg=${encodeURIComponent(leg)}`)}">Continue with ${esc(provider.label)}</a></p>
<p><small>If you didn't start this from ${esc(host)}, close this page.</small></p>`);
  }

  async function proceed(url: URL): Promise<Response> {
    const legToken = url.searchParams.get("leg");
    const leg = await unseal(stateKey, legToken);
    if (!leg || !legToken) return page("Sign-in expired", `<h1>This sign-in expired</h1><p>Go back to the app and start again.</p>`, 400);
    const r = leg.r as AuthRequest;
    const provider = providers.get(r.provider)!;
    return toProvider(provider, legToken, leg.pn as string);
  }

  async function arrive(name: string, req: Request, url: URL): Promise<Response> {
    const params = new URLSearchParams(url.searchParams);
    if (req.method === "POST") {
      const form = new URLSearchParams(await req.text());
      for (const [k, v] of form.entries()) params.set(k, v);
    }
    const provider = providers.get(name);
    const leg = await unseal(stateKey, params.get("state"));
    if (!provider || !leg || (leg.r as AuthRequest).provider !== name) {
      return page("Sign-in refused", `<h1>This sign-in can't continue</h1><p>Go back to the app and start again.</p>`, 400);
    }
    const r = leg.r as AuthRequest;
    // Each refusal says why on the broker's log: the app is told only access_denied.
    if (params.get("error")) {
      console.error(`broker: ${name} refused: ${params.get("error")}`);
      return back(r.redirectUri, { error: "access_denied", state: r.state });
    }
    let claims: Claims;
    try {
      claims = await exchange(provider, {
        code: params.get("code") ?? "", redirectUri: callback(provider.name), nonce: leg.pn as string, scopes: r.scopes ?? [], key: stateKey,
      });
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      console.error(`broker: ${name}'s sign-in refused: ${e.message}`);
      return back(r.redirectUri, { error: "access_denied", state: r.state });
    }
    const mergedClaims = provider.name === "apple"
      ? { ...parseAppleUserJson(params.get("user")), ...claims }
      : claims;
    const sub = await pairwiseSubject(pairwise, r.tenant, provider.name, claims.sub);
    const code = codes.issue({
      tenant: r.tenant, redirectUri: r.redirectUri, challenge: r.challenge, nonce: r.nonce, sub, provider: provider.name,
      ...profileClaims(mergedClaims, r.scopes ?? []),
    });
    return back(r.redirectUri, { code, state: r.state });
  }

  async function token(req: Request): Promise<Response> {
    const form = new URLSearchParams(await req.text());
    const out = await redeem(codes, form);
    if (!out.ok) return json(400, { error: out.error });
    const id_token = await signEs256(signing.privateKey, kid, idTokenClaims({ issuer, grant: out.grant }));
    return json(200, { id_token, token_type: "Bearer", expires_in: 300 });
  }

  const discovery = {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    jwks_uri: `${issuer}/jwks`,
    response_types_supported: ["code"],
    subject_types_supported: ["pairwise"],
    id_token_signing_alg_values_supported: ["ES256"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["openid", "profile", "email"],
    providers: [...providers.values()].map((x) => ({ name: x.name, label: x.label })),
  };

  return async function handler(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;
    try {
      if (req.method === "GET" && path === "/.well-known/openid-configuration") return json(200, discovery);
      if (req.method === "GET" && path === "/jwks") return json(200, { keys: [publicJwk] });
      if (req.method === "GET" && path === "/authorize") return await authorize(url);
      if (req.method === "GET" && path === "/authorize/continue") return await proceed(url);
      if ((req.method === "GET" || req.method === "POST") && path.startsWith("/callback/")) {
        return await arrive(path.slice("/callback/".length), req, url);
      }
      if (req.method === "POST" && path === "/token") return await token(req);
      if (req.method === "GET" && path === "/health") return json(200, { ok: true });
      return json(404, { error: "not found" });
    } catch (e) {
      console.error(e);
      return json(500, { error: "internal error" });
    }
  };
}

if (import.meta.main) {
  const env = (k: string) => Deno.env.get(k);
  const issuer = env("BROKER_ISSUER");
  const secret = env("BROKER_SECRET");
  if (!issuer || !secret) throw new Error("BROKER_ISSUER and BROKER_SECRET are required");
  const providers = [google(env), apple(env), github(env)].filter((x): x is Provider => x !== null);
  if (providers.length === 0) throw new Error("no provider is configured: GOOGLE_CLIENT_ID/GOOGLE_CLIENT_SECRET or APPLE_CLIENT_ID/APPLE_CLIENT_SECRET or GITHUB_CLIENT_ID/GITHUB_CLIENT_SECRET");
  Deno.serve({ port: Number(env("PORT") ?? 28443) }, await broker({ issuer, secret, providers }));
}
