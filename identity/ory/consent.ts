// The broker's consent step, in place of Ory's UI's: Hydra asks it what an
// app may know of the person a login was accepted for, and it answers from
// that person's own Kratos identity — the subject of Hydra's consent request,
// read through Kratos's admin API — never from whichever session the
// browser happens to hold when consent runs, so a reader switching accounts
// mid-flow carries no one else's address into an app.
//
// Any app registers its own client (hydra.yml), so a client is the
// operator's — told the person's address and name without a word — when the
// operator registered it first-party (skip_consent) or when every one of its
// callbacks is on one origin whose _pronto-identity TXT record the
// hand-written broker's secret signed (../broker/core.ts, `serve.sh txt`).
// Any other app on one origin is named to the person, who goes on or not, and
// learns only a subject of its own; a client spanning origins is refused.
//   HYDRA_ADMIN=http://hydra:4445 KRATOS_ADMIN=http://kratos:4434 KRATOS_BROWSER=https://id.example \
//   KRATOS_PROVIDERS=google TRUST_ISSUER=https://id.example BROKER_SECRET=… deno run --allow-net --allow-env consent.ts
// It serves start.ts at /start too.
import { tenantOf } from "../broker/core.ts";
import { esc, hmacKey, page, seal, tenantVerifier, unseal } from "../broker/main.ts";
import { sanitizeBrand } from "../brand.ts";
import { fromBase64url, randomToken, sha256url } from "../oidc.ts";
import { pgClient } from "./pg.ts";
import { start } from "./start.ts";

export type SecurityEvent = {
  type: "email_changed";
  identityId: string;
  oldEmail?: string;
  newEmail: string;
  occurredAt: string;
};

export type MailMessage = { to: string; subject: string; text: string };

export type EmailChangeVerifyResult =
  | { status: "matched"; currentEmail: string; newEmail: string }
  | { status: "invalid_code" }
  | { status: "too_many_attempts" }
  | { status: "expired" };

export type QueuedEmailNotification = {
  id: string;
  identityId: string;
  recipient: string;
  subject: string;
  body: string;
  ready?: boolean;
  expectedEmail?: string | null;
  rotationId?: string | null;
};

export type EmailRotationRecord = {
  id: string;
  identityId: string;
  oldEmail: string;
  newEmail: string;
};

export type EmailChangeStore = {
  withIdentityLock: <T>(identityId: string, fn: () => Promise<T>) => Promise<T>;
  createChallenge: (input: {
    id: string;
    identityId: string;
    currentEmail: string;
    newEmail: string;
    codeHmac: string;
    maxAttempts: number;
    expiresAt: Date;
  }) => Promise<{ ok: true } | { ok: false; reason: "rate_limited" }>;
  cancelChallenge: (id: string) => Promise<void>;
  verifyAndConsume: (input: { id: string; identityId: string; codeHmac: string }) => Promise<EmailChangeVerifyResult>;
  stageRotation: (rotation: EmailRotationRecord) => Promise<void>;
  completeRotationAndActivate: (id: string) => Promise<void>;
  deleteRotation: (id: string) => Promise<void>;
  getResumableRotation: (input: { id: string; identityId: string; codeHmac: string }) => Promise<EmailRotationRecord | null>;
  listPendingRotations: (olderThanSeconds: number, limit: number, identityId?: string) => Promise<EmailRotationRecord[]>;
  enqueueNotifications: (items: QueuedEmailNotification[]) => Promise<void>;
  deleteNotificationsForRotation: (rotationId: string) => Promise<void>;
  listNotificationIdsForRotation: (rotationId: string) => Promise<string[]>;
  claimNotificationById: (id: string, leaseSeconds: number) => Promise<QueuedEmailNotification | null>;
  claimPendingNotifications: (limit: number, leaseSeconds: number) => Promise<QueuedEmailNotification[]>;
  markNotificationSent: (id: string) => Promise<void>;
  recordNotificationError: (id: string, error: string) => Promise<void>;
  listPendingNotifications: (limit: number) => Promise<QueuedEmailNotification[]>;
};

const EMAIL_CHANGE_SEND_WINDOW_IDENTITY_LIMIT = 5;
const EMAIL_CHANGE_SEND_WINDOW_DEST_LIMIT = 3;

export type Admin = {
  hydra: string;
  kratos: string;
  kratosPublic?: string;
  publicOrigin?: string;
  secret?: string;
  privilegedMaxAgeS?: number;
  fetcher?: typeof fetch;
  emailChangeStore?: EmailChangeStore;
  trusted: (origin: string) => Promise<boolean>;
  sendMail?: (msg: MailMessage) => Promise<void>;
  onSecurityEvent?: (event: SecurityEvent) => Promise<void>;
};

// Chromium checks form-action again when Hydra redirects to the registered tenant.
// URL accepts host characters (including "*") that have policy syntax in CSP.
const literalHttpsOrigin = /^https:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[0-9]+)?$/i;

const isHttps = (req: Request, url: URL) =>
  url.protocol === "https:" || (req.headers.get("x-forwarded-proto") ?? "").split(",")[0].trim() === "https";

const requestOrigin = (req: Request, url: URL) => {
  const host = (req.headers.get("x-forwarded-host") ?? req.headers.get("host"))?.split(",")[0].trim();
  return host ? `${isHttps(req, url) ? "https" : "http"}://${host}` : url.origin;
};

async function challengeCookieName(https: boolean, challenge: string): Promise<string> {
  const tag = (await sha256url(challenge)).slice(0, 16);
  return `${https ? "__Host-" : ""}broker_consent_csrf_${tag}`;
}

const csrfCookieHeader = (name: string, https: boolean, value: string, maxAge: number) =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax${https ? "; Secure" : ""}; Max-Age=${maxAge}`;

function cookieOf(req: Request, name: string): string | null {
  const raw = req.headers.get("cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}

function equalToken(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function consentPage(origin: string, title: string, body: string, cookie: string): Response {
  const res = page(title, body);
  const headers = new Headers(res.headers);
  const destination = literalHttpsOrigin.test(origin) ? ` ${origin}` : "";
  headers.set("content-security-policy", `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${destination}; frame-ancestors 'none'; base-uri 'none'`);
  headers.set("referrer-policy", "strict-origin");
  headers.append("set-cookie", cookie);
  return new Response(res.body, { status: res.status, headers });
}

type ClientInfo = {
  subject_type?: string;
  sector_identifier_uri?: string;
  skip_consent?: boolean;
  redirect_uris?: string[];
  client_name?: string;
  logo_uri?: string;
  metadata?: { brand?: unknown };
};
const MAX_LOGO_BYTES = 262_144;
const MAX_REGISTER_BYTES = 4096;
const LOGO_TIMEOUT_MS = 5000;
const REGISTER_KEYS = new Set([
  "client_name",
  "logo_uri",
  "redirect_uris",
  "token_endpoint_auth_method",
  "grant_types",
  "response_types",
  "scope",
  "subject_type",
]);

function badRegistration(reason: string): Response {
  return Response.json({ error: "invalid_client_metadata", error_description: reason }, {
    status: 400,
    headers: { "cache-control": "no-store" },
  });
}

async function readBoundedBytes(res: Response, limit: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(res.headers.get("content-length") ?? "0");
  if (declared > limit) {
    await res.body?.cancel();
    return null;
  }
  if (!res.body) {
    const bytes = new Uint8Array(await res.arrayBuffer());
    return bytes.byteLength > 0 && bytes.byteLength <= limit ? bytes : null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  if (total === 0) return null;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
type ConsentRequest = {
  amr?: string[];
  request_url?: string;
  subject: string;
  requested_scope: string[];
  requested_access_token_audience: string[];
  client: ClientInfo;
};
type LoginRequest = { client: ClientInfo };
type VerifiableAddress = { value: string; verified: boolean; via?: string; status?: string; verified_at?: string };
type Identity = {
  id?: string;
  schema_id?: string;
  state?: string;
  metadata_public?: unknown;
  metadata_admin?: unknown;
  traits: { email?: string; name?: string; [key: string]: unknown };
  verifiable_addresses?: VerifiableAddress[];
};
type KratosSession = {
  active?: boolean;
  authentication_methods?: { method: string; provider?: string }[];
  authenticated_at?: string;
  identity?: Identity & { id?: string };
};

const EMAIL_CHANGE_TTL_S = 600;
const EMAIL_CHANGE_MAX_ATTEMPTS = 5;
const EMAIL_FORMAT = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CONTROL_CHARS = /[\r\n\x00-\x1f\x7f]/;

const emailChangeCookieName = (https: boolean) => `${https ? "__Host-" : ""}broker_email_change`;

const emailChangeCookieHeader = (name: string, https: boolean, value: string, maxAge: number) =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Strict${https ? "; Secure" : ""}; Max-Age=${maxAge}`;

function normalizeEmail(raw: unknown): string | null {
  if (typeof raw !== "string" || CONTROL_CHARS.test(raw)) return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length < 3 || trimmed.length > 254 || !EMAIL_FORMAT.test(trimmed)) return null;
  return trimmed;
}

function generateSixDigitCode(): string {
  const limit = 0x1_0000_0000 - (0x1_0000_0000 % 1_000_000);
  const buf = new Uint32Array(1);
  while (true) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return String(buf[0] % 1_000_000).padStart(6, "0");
  }
}

function jsonNoStore(status: number, body: unknown, extraHeaders?: Record<string, string>, setCookie?: string): Response {
  const headers = new Headers({ "content-type": "application/json", "cache-control": "no-store", ...extraHeaders });
  if (setCookie) headers.append("set-cookie", setCookie);
  return new Response(JSON.stringify(body), { status, headers });
}

async function readJsonBody(req: Request, limit = 2048): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; res: Response }> {
  const ct = (req.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase();
  if (ct !== "application/json") {
    return { ok: false, res: jsonNoStore(415, { error: "unsupported_media_type" }) };
  }
  const bytes = await readBoundedBytes(new Response(req.body, { headers: req.headers }), limit);
  if (!bytes) return { ok: false, res: jsonNoStore(400, { error: "invalid_body" }) };
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, res: jsonNoStore(400, { error: "invalid_body" }) };
    }
    return { ok: true, value: parsed as Record<string, unknown> };
  } catch {
    return { ok: false, res: jsonNoStore(400, { error: "invalid_json" }) };
  }
}

const stripLineBreaks = (s: string) => s.replace(/[\r\n]+/g, " ").trim();

function mailFromHttp(url: string, auth: string, from: string): (msg: MailMessage) => Promise<void> {
  return async (msg) => {
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({ from, to: msg.to, subject: stripLineBreaks(msg.subject), text: msg.text }),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(`mail delivery failed (${res.status}): ${detail.slice(0, 200)}`);
    }
    await res.body?.cancel();
  };
}

function mailFromSmtp(hostname: string, port: number, from: string): (msg: MailMessage) => Promise<void> {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  return async (msg) => {
    const conn = await Deno.connect({ hostname, port });
    let buf = "";
    const readLine = async () => {
      while (true) {
        const nl = buf.indexOf("\n");
        if (nl !== -1) {
          const line = buf.slice(0, nl).replace(/\r$/, "");
          buf = buf.slice(nl + 1);
          return line;
        }
        const chunk = new Uint8Array(1024);
        const n = await conn.read(chunk);
        if (n === null) throw new Error("unexpected SMTP EOF");
        buf += dec.decode(chunk.subarray(0, n));
      }
    };
    const expect = async (codePrefix: string) => {
      while (true) {
        const line = await readLine();
        if (!line.startsWith(codePrefix)) throw new Error(`SMTP expected ${codePrefix}, got ${line}`);
        if (line.length < 4 || line[3] === " ") return;
      }
    };
    const send = async (line: string) => {
      const bytes = enc.encode(`${line}\r\n`);
      let written = 0;
      while (written < bytes.length) written += await conn.write(bytes.subarray(written));
    };
    try {
      await expect("220");
      await send("EHLO localhost");
      await expect("250");
      await send(`MAIL FROM:<${stripLineBreaks(from)}>`);
      await expect("250");
      await send(`RCPT TO:<${stripLineBreaks(msg.to)}>`);
      await expect("25");
      await send("DATA");
      await expect("354");
      const escapedBody = msg.text.replace(/\r?\n/g, "\r\n").replace(/^\./gm, "..");
      const raw = [
        `From: ${stripLineBreaks(from)}`,
        `To: ${stripLineBreaks(msg.to)}`,
        `Subject: ${stripLineBreaks(msg.subject)}`,
        `Date: ${new Date().toUTCString()}`,
        "Content-Type: text/plain; charset=utf-8",
        "",
        escapedBody,
        ".",
      ].join("\r\n");
      await send(raw);
      await expect("250");
      await send("QUIT");
      await expect("221");
    } finally {
      conn.close();
    }
  };
}

const go = (to: string) => new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store", "referrer-policy": "no-referrer" } });

/** The claims an app is given for the scopes it asked: its verified address
 * for `email`, the name the person gave for `profile`. */
export function claimsOf(identity: Identity, scopes: string[]): Record<string, unknown> {
  const email = identity.traits.email;
  const verified = identity.verifiable_addresses?.some((a) => a.value === email && a.verified) ?? false;
  return {
    ...(scopes.includes("email") && email !== undefined ? { email, email_verified: verified } : {}),
    ...(scopes.includes("profile") && identity.traits.name ? { name: identity.traits.name } : {}),
  };
}

type OidcBinding = { provider: string; subject: string; initial_id_token?: string };
type LinkedIdentity = Identity & { credentials?: { oidc?: { config?: { providers?: OidcBinding[] } } } };

// Kratos validates the ID token at linking and retains it in its private
// credential record. It dates that mailbox proof, never the current login.
function googleVerification(identity: LinkedIdentity, email: string) {
  const google = identity.credentials?.oidc?.config?.providers?.filter((p) => p.provider === "google");
  if (google?.length !== 1 || !google[0].subject || !google[0].initial_id_token) return;
  const parts = google[0].initial_id_token.split(".");
  if (parts.length !== 3) return;
  const c = JSON.parse(new TextDecoder().decode(fromBase64url(parts[1])));
  if (c.iss !== "https://accounts.google.com" || c.sub !== google[0].subject ||
    c.email_verified !== true || typeof c.email !== "string" || c.email.toLowerCase() !== email ||
    !Number.isSafeInteger(c.iat) || c.iat <= 0 || c.iat > Date.now() / 1000) return;
  if (!email.endsWith("@gmail.com") && !email.endsWith("@googlemail.com") &&
    !(typeof c.hd === "string" && c.hd.trim())) return;
  return { provider: "google", verified_at: c.iat };
}

/** The one origin every callback of a client is on, or null. */
export function originOf(redirectUris: readonly string[] | undefined): string | null {
  const origins = new Set((redirectUris ?? []).map((u) => URL.parse(u)?.origin ?? ""));
  if (origins.size !== 1) return null;
  return tenantOf([...origins][0]);
}

const APP_CALLBACK_PATH = /^\/auth\/oidc\/[a-z][a-z0-9]*\/callback$/;

/** True only when every redirect URI is a clean pronto OIDC callback path. */
export function hasOnlyAppCallbacks(redirectUris: readonly string[] | undefined): boolean {
  if (!redirectUris || redirectUris.length === 0) return false;
  return redirectUris.every((raw) => {
    const u = URL.parse(raw);
    return u !== null && u.search === "" && u.hash === "" && APP_CALLBACK_PATH.test(u.pathname);
  });
}

async function hmacSha256Url(key: CryptoKey, value: string): Promise<string> {
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value)));
  let bin = "";
  for (const b of sig) bin += String.fromCharCode(b);
  return btoa(bin).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

export function postgresEmailChangeStore(databaseUrl: string): EmailChangeStore {
  const db = pgClient(databaseUrl);
  let schemaPromise: Promise<void> | null = null;
  const ensureSchema = () => {
    if (!schemaPromise) {
      schemaPromise = db.exec(`
        CREATE TABLE IF NOT EXISTS broker_email_change (
          id TEXT PRIMARY KEY,
          identity_id TEXT NOT NULL,
          current_email TEXT NOT NULL,
          new_email TEXT NOT NULL,
          code_hmac TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          max_attempts INTEGER NOT NULL DEFAULT 5,
          expires_at TIMESTAMPTZ NOT NULL,
          consumed_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        DROP INDEX IF EXISTS idx_broker_email_change_identity;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_broker_email_change_active ON broker_email_change (identity_id) WHERE consumed_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_broker_email_change_rate_id ON broker_email_change (identity_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_broker_email_change_rate_dest ON broker_email_change (new_email, created_at);
        CREATE TABLE IF NOT EXISTS broker_email_rotation (
          id TEXT PRIMARY KEY,
          identity_id TEXT NOT NULL,
          old_email TEXT NOT NULL,
          new_email TEXT NOT NULL,
          verified_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        CREATE INDEX IF NOT EXISTS idx_broker_email_rotation_pending
          ON broker_email_rotation (created_at) WHERE verified_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_broker_email_rotation_identity
          ON broker_email_rotation (identity_id) WHERE verified_at IS NULL;
        CREATE TABLE IF NOT EXISTS broker_email_notification (
          id TEXT PRIMARY KEY,
          identity_id TEXT NOT NULL,
          recipient TEXT NOT NULL,
          subject TEXT NOT NULL,
          body TEXT NOT NULL,
          ready BOOLEAN NOT NULL DEFAULT true,
          expected_email TEXT,
          rotation_id TEXT,
          claimed_until TIMESTAMPTZ,
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          sent_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT now()
        );
        ALTER TABLE broker_email_notification ADD COLUMN IF NOT EXISTS ready BOOLEAN NOT NULL DEFAULT true;
        ALTER TABLE broker_email_notification ADD COLUMN IF NOT EXISTS expected_email TEXT;
        ALTER TABLE broker_email_notification ADD COLUMN IF NOT EXISTS rotation_id TEXT;
        ALTER TABLE broker_email_notification ADD COLUMN IF NOT EXISTS claimed_until TIMESTAMPTZ;
        DROP INDEX IF EXISTS idx_broker_email_notification_pending;
        CREATE INDEX IF NOT EXISTS idx_broker_email_notification_pending
          ON broker_email_notification (created_at) WHERE ready = true AND sent_at IS NULL AND attempts < 5;
      `).catch((err) => {
        schemaPromise = null;
        throw err;
      });
    }
    return schemaPromise;
  };
  return {
    withIdentityLock(identityId, fn) {
      return db.withLock(`email-change:${identityId}`, fn);
    },
    async createChallenge(input) {
      await ensureSchema();
      return await db.withLock(`email-change-dest:${input.newEmail}`, async () => {
        const rate = await db.query(
          `SELECT
             count(*) FILTER (WHERE identity_id = $1 AND created_at > now() - interval '15 minutes') AS by_identity,
             count(*) FILTER (WHERE new_email = $2 AND created_at > now() - interval '15 minutes') AS by_destination
           FROM broker_email_change
           WHERE created_at > now() - interval '15 minutes' AND (identity_id = $1 OR new_email = $2)`,
          [input.identityId, input.newEmail],
        );
        const counts = rate.rows[0] ?? {};
        if (
          Number(counts.by_identity ?? 0) >= EMAIL_CHANGE_SEND_WINDOW_IDENTITY_LIMIT ||
          Number(counts.by_destination ?? 0) >= EMAIL_CHANGE_SEND_WINDOW_DEST_LIMIT
        ) {
          return { ok: false, reason: "rate_limited" } as const;
        }
        await db.query(
          "UPDATE broker_email_change SET consumed_at = now() WHERE identity_id = $1 AND consumed_at IS NULL",
          [input.identityId],
        );
        await db.query(
          `INSERT INTO broker_email_change (id, identity_id, current_email, new_email, code_hmac, max_attempts, expires_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7::timestamptz)`,
          [input.id, input.identityId, input.currentEmail, input.newEmail, input.codeHmac, input.maxAttempts, input.expiresAt.toISOString()],
        );
        return { ok: true } as const;
      });
    },
    async cancelChallenge(id) {
      await ensureSchema();
      await db.query("UPDATE broker_email_change SET consumed_at = now() WHERE id = $1 AND consumed_at IS NULL", [id]);
    },
    async verifyAndConsume(input) {
      await ensureSchema();
      const updated = await db.query(
        `UPDATE broker_email_change
         SET
           attempts = CASE WHEN code_hmac = $3 THEN attempts ELSE attempts + 1 END,
           consumed_at = CASE WHEN code_hmac = $3 THEN now() ELSE consumed_at END
         WHERE id = $1 AND identity_id = $2 AND consumed_at IS NULL AND expires_at > now() AND attempts < max_attempts
         RETURNING current_email, new_email, (consumed_at IS NOT NULL) AS matched, attempts, max_attempts`,
        [input.id, input.identityId, input.codeHmac],
      );
      if (updated.rows.length === 1) {
        const row = updated.rows[0];
        if (row.matched === "t" || row.matched === "true") {
          return { status: "matched", currentEmail: row.current_email ?? "", newEmail: row.new_email ?? "" };
        }
        if (Number(row.attempts) >= Number(row.max_attempts)) {
          return { status: "too_many_attempts" };
        }
        return { status: "invalid_code" };
      }
      const inspect = await db.query(
        `SELECT attempts, max_attempts, (consumed_at IS NOT NULL) AS consumed, (expires_at <= now()) AS expired
         FROM broker_email_change WHERE id = $1 AND identity_id = $2`,
        [input.id, input.identityId],
      );
      if (inspect.rows.length === 1) {
        const row = inspect.rows[0];
        const consumed = row.consumed === "t" || row.consumed === "true";
        const expired = row.expired === "t" || row.expired === "true";
        if (!consumed && !expired && Number(row.attempts) >= Number(row.max_attempts)) {
          return { status: "too_many_attempts" };
        }
      }
      return { status: "expired" };
    },
    async stageRotation(rotation) {
      await ensureSchema();
      await db.query(
        `INSERT INTO broker_email_rotation (id, identity_id, old_email, new_email)
         VALUES ($1, $2, $3, $4) ON CONFLICT (id) DO NOTHING`,
        [rotation.id, rotation.identityId, rotation.oldEmail, rotation.newEmail],
      );
    },
    async completeRotationAndActivate(id) {
      await ensureSchema();
      await db.query(
        `WITH done AS (
           UPDATE broker_email_rotation SET verified_at = now()
           WHERE id = $1 AND verified_at IS NULL
         )
         UPDATE broker_email_notification SET ready = true
         WHERE rotation_id = $1 AND sent_at IS NULL`,
        [id],
      );
    },
    async deleteRotation(id) {
      await ensureSchema();
      await db.query("DELETE FROM broker_email_rotation WHERE id = $1 AND verified_at IS NULL", [id]);
    },
    async getResumableRotation(input) {
      await ensureSchema();
      const res = await db.query(
        `SELECT r.id, r.identity_id, r.old_email, r.new_email
         FROM broker_email_rotation r
         JOIN broker_email_change c ON c.id = r.id
         WHERE r.id = $1 AND r.identity_id = $2 AND r.verified_at IS NULL AND c.code_hmac = $3`,
        [input.id, input.identityId, input.codeHmac],
      );
      if (res.rows.length !== 1) return null;
      const r = res.rows[0];
      return { id: r.id!, identityId: r.identity_id!, oldEmail: r.old_email!, newEmail: r.new_email! };
    },
    async listPendingRotations(olderThanSeconds, limit, identityId) {
      await ensureSchema();
      const res = identityId !== undefined
        ? await db.query(
          `SELECT id, identity_id, old_email, new_email
           FROM broker_email_rotation
           WHERE verified_at IS NULL AND identity_id = $1
           ORDER BY created_at ASC
           LIMIT $2`,
          [identityId, limit],
        )
        : await db.query(
          `SELECT id, identity_id, old_email, new_email
           FROM broker_email_rotation
           WHERE verified_at IS NULL AND created_at <= now() - make_interval(secs => $1::int)
           ORDER BY created_at ASC
           LIMIT $2`,
          [olderThanSeconds, limit],
        );
      return res.rows.map((r) => ({
        id: r.id!,
        identityId: r.identity_id!,
        oldEmail: r.old_email!,
        newEmail: r.new_email!,
      }));
    },
    async enqueueNotifications(items) {
      await ensureSchema();
      for (const item of items) {
        await db.query(
          `INSERT INTO broker_email_notification (id, identity_id, recipient, subject, body, ready, expected_email, rotation_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING`,
          [
            item.id,
            item.identityId,
            item.recipient,
            item.subject,
            item.body,
            item.ready ?? true,
            item.expectedEmail ?? null,
            item.rotationId ?? null,
          ],
        );
      }
    },
    async deleteNotificationsForRotation(rotationId) {
      await ensureSchema();
      await db.query("DELETE FROM broker_email_notification WHERE rotation_id = $1 AND ready = false AND sent_at IS NULL", [rotationId]);
    },
    async listNotificationIdsForRotation(rotationId) {
      await ensureSchema();
      const res = await db.query(
        "SELECT id FROM broker_email_notification WHERE rotation_id = $1 AND sent_at IS NULL ORDER BY created_at ASC",
        [rotationId],
      );
      return res.rows.map((r) => r.id!);
    },
    async claimNotificationById(id, leaseSeconds) {
      await ensureSchema();
      const res = await db.query(
        `UPDATE broker_email_notification
         SET claimed_until = now() + make_interval(secs => $2::int)
         WHERE id = $1 AND ready = true AND sent_at IS NULL AND attempts < 5 AND (claimed_until IS NULL OR claimed_until <= now())
         RETURNING id, identity_id, recipient, subject, body`,
        [id, leaseSeconds],
      );
      if (res.rows.length !== 1) return null;
      const r = res.rows[0];
      return { id: r.id!, identityId: r.identity_id!, recipient: r.recipient!, subject: r.subject!, body: r.body! };
    },
    async claimPendingNotifications(limit, leaseSeconds) {
      await ensureSchema();
      const res = await db.query(
        `UPDATE broker_email_notification
         SET claimed_until = now() + make_interval(secs => $2::int)
         WHERE id IN (
           SELECT id FROM broker_email_notification
           WHERE ready = true AND sent_at IS NULL AND attempts < 5 AND (claimed_until IS NULL OR claimed_until <= now())
           ORDER BY created_at ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         RETURNING id, identity_id, recipient, subject, body`,
        [limit, leaseSeconds],
      );
      return res.rows.map((r) => ({
        id: r.id!,
        identityId: r.identity_id!,
        recipient: r.recipient!,
        subject: r.subject!,
        body: r.body!,
      }));
    },
    async markNotificationSent(id) {
      await ensureSchema();
      await db.query("UPDATE broker_email_notification SET sent_at = now(), claimed_until = NULL WHERE id = $1 AND sent_at IS NULL", [id]);
    },
    async recordNotificationError(id, error) {
      await ensureSchema();
      await db.query(
        "UPDATE broker_email_notification SET attempts = attempts + 1, last_error = $2, claimed_until = NULL WHERE id = $1 AND sent_at IS NULL",
        [id, error.slice(0, 500)],
      );
    },
    async listPendingNotifications(limit) {
      await ensureSchema();
      const res = await db.query(
        `SELECT id, identity_id, recipient, subject, body
         FROM broker_email_notification
         WHERE ready = true AND sent_at IS NULL AND attempts < 5
         ORDER BY created_at ASC
         LIMIT $1`,
        [limit],
      );
      return res.rows.map((r) => ({
        id: r.id!,
        identityId: r.identity_id!,
        recipient: r.recipient!,
        subject: r.subject!,
        body: r.body!,
      }));
    },
  };
}

const NOTIFICATION_LEASE_SECONDS = 60;

async function ensureKratosEmailVerified(
  kratosAdmin: string,
  fetcher: typeof fetch,
  identityId: string,
  expectedEmail: string,
  identity: Identity,
): Promise<void> {
  // Kratos PUT /admin/identities/{id} omits verifiable_addresses; PATCH persists verified state.
  const addrIdx = (identity.verifiable_addresses ?? []).findIndex(
    (a) => a.value.toLowerCase() === expectedEmail,
  );
  if (addrIdx === -1) {
    throw new Error("Kratos did not create verifiable address for rotated email");
  }
  if (identity.verifiable_addresses![addrIdx].verified === true) return;
  const patchRes = await fetcher(`${kratosAdmin}/admin/identities/${encodeURIComponent(identityId)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify([
      { op: "replace", path: `/verifiable_addresses/${addrIdx}/verified`, value: true },
      { op: "replace", path: `/verifiable_addresses/${addrIdx}/status`, value: "completed" },
    ]),
  });
  if (!patchRes.ok) {
    await patchRes.body?.cancel();
    throw new Error(`PATCH /admin/identities/${identityId}: ${patchRes.status}`);
  }
  const patched = await patchRes.json() as Identity;
  const isVerified = patched.verifiable_addresses?.some(
    (a) => a.value.toLowerCase() === expectedEmail && a.verified === true,
  );
  if (!isVerified) {
    throw new Error("Kratos did not persist verified status for rotated email");
  }
}

export async function reconcilePendingRotations(
  store: EmailChangeStore,
  kratosAdmin: string,
  fetcher: typeof fetch = fetch,
  opts?: { identityId?: string; minAgeSeconds?: number; limit?: number },
): Promise<number> {
  const pending = await store.listPendingRotations(opts?.minAgeSeconds ?? 30, opts?.limit ?? 20, opts?.identityId);
  let healed = 0;
  for (const rot of pending) {
    await store.withIdentityLock(rot.identityId, async () => {
      try {
        const res = await fetcher(`${kratosAdmin}/admin/identities/${encodeURIComponent(rot.identityId)}`);
        if (res.status === 404) {
          await res.body?.cancel();
          await store.deleteNotificationsForRotation(rot.id);
          await store.deleteRotation(rot.id);
          return;
        }
        if (!res.ok) {
          await res.body?.cancel();
          console.error(`[consent] rotation reconciliation lookup failed (${res.status}) for ${rot.identityId}`);
          return;
        }
        const identity = await res.json() as Identity;
        const liveEmail = typeof identity.traits?.email === "string" ? identity.traits.email.trim().toLowerCase() : "";
        if (liveEmail !== rot.newEmail) {
          await store.deleteNotificationsForRotation(rot.id);
          await store.deleteRotation(rot.id);
          return;
        }
        await ensureKratosEmailVerified(kratosAdmin, fetcher, rot.identityId, rot.newEmail, identity);
        await store.completeRotationAndActivate(rot.id);
        healed++;
      } catch (err) {
        console.error(`[consent] rotation reconciliation failed for ${rot.identityId}:`, err);
      }
    });
  }
  return healed;
}

export async function flushPendingNotifications(
  store: EmailChangeStore,
  sendMail: (msg: MailMessage) => Promise<void>,
  limit = 20,
  reconcile?: { kratosAdmin: string; fetcher?: typeof fetch; minAgeSeconds?: number },
): Promise<number> {
  if (reconcile) {
    await reconcilePendingRotations(store, reconcile.kratosAdmin, reconcile.fetcher ?? fetch, {
      minAgeSeconds: reconcile.minAgeSeconds ?? 30,
      limit,
    });
  }
  let delivered = 0;
  for (let i = 0; i < limit; i++) {
    const [item] = await store.claimPendingNotifications(1, NOTIFICATION_LEASE_SECONDS);
    if (!item) break;
    try {
      await sendMail({ to: item.recipient, subject: item.subject, text: item.body });
      await store.markNotificationSent(item.id);
      delivered++;
    } catch (err) {
      await store.recordNotificationError(item.id, err instanceof Error ? err.message : String(err)).catch((e) => {
        console.error("[consent] failed to record email notification error:", e);
      });
    }
  }
  return delivered;
}

export function consent(admin: Admin): (req: Request) => Promise<Response> {
  const fetcher = admin.fetcher ?? fetch;
  const maxPrivilegedAgeS = admin.privilegedMaxAgeS ?? EMAIL_CHANGE_TTL_S;
  const cookieKeyPromise = admin.secret ? hmacKey(admin.secret, "broker-email-change-cookie") : null;
  const codeKeyPromise = admin.secret ? hmacKey(admin.secret, "broker-email-change-code") : null;
  const handoffKeyPromise = admin.secret ? hmacKey(admin.secret, "broker-settings-handoff") : null;
  const mintSettingsHint = async (identityId: string) => {
    const key = await handoffKeyPromise!;
    const nonce = randomToken(16);
    const exp = Math.floor(Date.now() / 1000) + EMAIL_CHANGE_TTL_S;
    const mac = await hmacSha256Url(key, `${nonce}:${exp}:${identityId}`);
    return `${nonce}.${exp}.${mac}`;
  };
  const verifySettingsHint = async (token: string, identityId: string): Promise<"ok" | "expired" | "mismatch"> => {
    const parts = token.split(".");
    if (parts.length !== 3) return "mismatch";
    const [nonce, rawExp, mac] = parts;
    if (!nonce || !/^\d+$/.test(rawExp) || !mac) return "mismatch";
    const expected = await hmacSha256Url(await handoffKeyPromise!, `${nonce}:${rawExp}:${identityId}`);
    if (!equalToken(mac, expected)) return "mismatch";
    return Math.floor(Date.now() / 1000) > Number(rawExp) ? "expired" : "ok";
  };
  const json = async (url: string, init?: RequestInit) => {
    const res = await fetcher(url, init);
    // The path and status alone: the query carries the live challenge.
    if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${new URL(url).pathname}: ${res.status}`);
    return await res.json();
  };
  const resolveChallenge = async (url: URL) => {
    const loginChallenge = url.searchParams.get("login_challenge");
    const consentChallenge = url.searchParams.get("consent_challenge");
    if (!loginChallenge && !consentChallenge) {
      const rawOrigin = url.searchParams.get("origin");
      const clientId = url.searchParams.get("client_id");
      if (!rawOrigin && !clientId) return null;
      const originFromQuery = rawOrigin ? tenantOf(rawOrigin) : null;
      if (rawOrigin && originFromQuery === null) return { badOrigin: true as const };
      if (clientId) {
        const res = await fetcher(`${admin.hydra}/admin/clients/${encodeURIComponent(clientId)}`);
        if (res.status === 404) {
          await res.body?.cancel();
          if (!originFromQuery) return { badOrigin: true as const };
          return {
            badOrigin: false as const,
            challengeParam: `origin=${encodeURIComponent(originFromQuery)}`,
            origin: originFromQuery,
            trusted: false,
            brand: { name: new URL(originFromQuery).host },
          };
        }
        if (!res.ok) {
          await res.body?.cancel();
          throw new Error(`GET /admin/clients: ${res.status}`);
        }
        const client = await res.json() as ClientInfo;
        const clientOrigin = originOf(client.redirect_uris);
        if (originFromQuery && clientOrigin && originFromQuery !== clientOrigin) {
          return { badOrigin: true as const };
        }
        const effectiveOrigin = originFromQuery ?? clientOrigin;
        if (!effectiveOrigin) return { badOrigin: true as const };
        const trusted = !client.sector_identifier_uri && (
          client.skip_consent === true ||
          (clientOrigin === effectiveOrigin && hasOnlyAppCallbacks(client.redirect_uris) && await admin.trusted(effectiveOrigin))
        );
        const brand = client.skip_consent === true
          ? sanitizeBrand({
            name: client.client_name,
            logo: client.logo_uri,
            ...(client.metadata?.brand && typeof client.metadata.brand === "object" ? client.metadata.brand : {}),
          }, effectiveOrigin)
          : { name: new URL(effectiveOrigin).host };
        return {
          badOrigin: false as const,
          challengeParam: `client_id=${encodeURIComponent(clientId)}&origin=${encodeURIComponent(effectiveOrigin)}`,
          origin: effectiveOrigin,
          trusted,
          brand,
        };
      }
      const trusted = await admin.trusted(originFromQuery!);
      return {
        badOrigin: false as const,
        challengeParam: `origin=${encodeURIComponent(originFromQuery!)}`,
        origin: originFromQuery!,
        trusted,
        brand: { name: new URL(originFromQuery!).host },
      };
    }
    const challengeParam = loginChallenge
      ? `login_challenge=${encodeURIComponent(loginChallenge)}`
      : `consent_challenge=${encodeURIComponent(consentChallenge!)}`;
    const asked = loginChallenge
      ? (await json(`${admin.hydra}/admin/oauth2/auth/requests/login?${challengeParam}`) as LoginRequest)
      : (await json(`${admin.hydra}/admin/oauth2/auth/requests/consent?${challengeParam}`) as ConsentRequest);
    const client = asked.client;
    const origin = originOf(client.redirect_uris);
    const trusted = !client.sector_identifier_uri && (client.skip_consent === true || (origin !== null && hasOnlyAppCallbacks(client.redirect_uris) && await admin.trusted(origin)));
    // Open DCR is unauthenticated, so client-supplied branding is trusted only
    // for operator-registered first-party clients (skip_consent). TXT-vouched
    // DCR apps get a host label here and receive custom visuals from Electric.
    const brand = client.skip_consent === true
      ? sanitizeBrand({
        name: client.client_name,
        logo: client.logo_uri,
        ...(client.metadata?.brand && typeof client.metadata.brand === "object" ? client.metadata.brand : {}),
      }, origin)
      : (origin ? { name: new URL(origin).host } : null);
    return { badOrigin: false as const, challengeParam, origin, trusted, brand };
  };
  const activeSession = async (req: Request) => {
    if (!admin.kratosPublic) return { error: jsonNoStore(503, { error: "session_lookup_not_configured" }) };
    const cookie = req.headers.get("cookie");
    const res = await fetcher(`${admin.kratosPublic}/sessions/whoami`, {
      headers: { accept: "application/json", ...(cookie ? { cookie } : {}) },
    });
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      return { error: jsonNoStore(401, { error: "not_signed_in" }) };
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`GET /sessions/whoami: ${res.status}`);
    }
    const session = await res.json() as KratosSession;
    const id = session?.identity?.id;
    if (!session?.active || typeof id !== "string" || !id) {
      return { error: jsonNoStore(401, { error: "not_signed_in" }) };
    }
    return { session, id };
  };
  const googleProof = async (req: Request, asked: ConsentRequest, path: string, email: string) => {
    if (!asked.amr?.includes("oidc") || !asked.request_url ||
      new URL(asked.request_url).searchParams.get("provider") !== "google") return;
    const active = await activeSession(req);
    const methods = active.session?.authentication_methods;
    if (active.id !== asked.subject || methods?.length !== 1 ||
      methods[0].method !== "oidc" || methods[0].provider !== "google") return;
    const linked = await json(path + "?include_credential=oidc") as LinkedIdentity;
    if (linked.id !== asked.subject || linked.traits.email?.toLowerCase() !== email) return;
    return googleVerification(linked, email);
  };
  const sessionOf = async (req: Request) => {
    const active = await activeSession(req);
    if (!active.session) return { error: active.error };
    const { session, id } = active;
    const authenticatedAt = typeof session.authenticated_at === "string" ? session.authenticated_at : null;
    const authMs = authenticatedAt ? Date.parse(authenticatedAt) : NaN;
    const privileged = Number.isFinite(authMs) && (Date.now() - authMs) <= maxPrivilegedAgeS * 1000;
    const email = typeof session.identity?.traits?.email === "string" ? session.identity.traits.email.trim().toLowerCase() : null;
    const name = typeof session.identity?.traits?.name === "string" ? session.identity.traits.name : null;
    const emailVerified = Boolean(
      email && session.identity?.verifiable_addresses?.some((a) => a.value.toLowerCase() === email && a.verified),
    );
    return { session: { identityId: id, email, name, emailVerified, authenticatedAt, privileged } };
  };
  const deliverAndRecord = async (store: EmailChangeStore, sendMail: (msg: MailMessage) => Promise<void>, ids: readonly string[]) => {
    let anyFailed = false;
    for (const id of ids) {
      const item = await store.claimNotificationById(id, NOTIFICATION_LEASE_SECONDS);
      if (!item) continue;
      try {
        await sendMail({ to: item.recipient, subject: item.subject, text: item.body });
        await store.markNotificationSent(item.id);
      } catch (err) {
        anyFailed = true;
        await store.recordNotificationError(item.id, err instanceof Error ? err.message : String(err)).catch((e) => {
          console.error("[consent] failed to record email notification error:", e);
        });
      }
    }
    return anyFailed;
  };
  return async (req) => {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/internal/oidc-registration") {
      if ((await req.json()).allowed === true) return Response.json({});
      return Response.json({ messages: [{
        instance_ptr: "#/traits/email",
        messages: [{ id: 4000001, type: "error", text: "Sign in with your provider before adding an email address." }],
      }] }, { status: 400 });
    }
    if (url.pathname === "/health") return new Response("ok");
    if (req.method === "GET" && url.pathname === "/broker-api/brand") {
      const resolved = await resolveChallenge(url);
      if (!resolved) return new Response("login_challenge, consent_challenge, or origin required", { status: 400 });
      if (resolved.badOrigin) return new Response("invalid origin", { status: 400 });
      const brand = resolved.trusted && resolved.brand?.logo
        ? { ...resolved.brand, logo: `/broker-api/logo?${resolved.challengeParam}` }
        : resolved.brand;
      return Response.json({ trusted: resolved.trusted, origin: resolved.origin, brand }, { headers: { "cache-control": "no-store" } });
    }
    if (req.method === "GET" && url.pathname === "/broker-api/session") {
      let looked = await sessionOf(req);
      if (looked.error) return looked.error;
      if (admin.emailChangeStore) {
        const pendingRotations = await admin.emailChangeStore.listPendingRotations(0, 5, looked.session.identityId);
        if (pendingRotations.length > 0) {
          const healed = await reconcilePendingRotations(admin.emailChangeStore, admin.kratos, fetcher, {
            identityId: looked.session.identityId,
            minAgeSeconds: 0,
          });
          if (healed > 0) {
            const refreshed = await sessionOf(req);
            if (!refreshed.error) looked = refreshed;
          }
        }
      }
      const rawAccountHint = url.searchParams.get("account_hint");
      if (rawAccountHint !== null && handoffKeyPromise) {
        const verdict = await verifySettingsHint(rawAccountHint, looked.session.identityId);
        return jsonNoStore(200, {
          ...looked.session,
          accountMismatch: verdict !== "ok",
          ...(verdict === "expired" ? { handoffExpired: true } : {}),
        });
      }
      return jsonNoStore(200, looked.session);
    }
    if (req.method === "POST" && (url.pathname === "/broker-api/email-change/start" || url.pathname === "/broker-api/email-change/confirm")) {
      const effectiveOrigin = admin.publicOrigin ?? requestOrigin(req, url);
      const originHeader = req.headers.get("origin");
      if (originHeader === null || originHeader !== effectiveOrigin) {
        return jsonNoStore(403, { error: "forbidden" });
      }
      const parsedBody = await readJsonBody(req);
      if (!parsedBody.ok) return parsedBody.res;
      if (!admin.emailChangeStore) {
        return jsonNoStore(503, { error: "email_change_not_configured" });
      }
      if (!admin.sendMail || !cookieKeyPromise || !codeKeyPromise) {
        return jsonNoStore(503, { error: "mail_not_configured" });
      }
      const looked = await sessionOf(req);
      if (looked.error) return looked.error;
      const { identityId, privileged } = looked.session;
      const https = effectiveOrigin.startsWith("https://");
      const cookieName = emailChangeCookieName(https);
      if (!privileged) {
        return jsonNoStore(403, {
          error: "session_refresh_required",
          redirect_to: "/self-service/login/browser?refresh=true&return_to=/settings",
        });
      }
      const store = admin.emailChangeStore;
      const cookieKey = await cookieKeyPromise;
      const codeKey = await codeKeyPromise;
      const nowS = Math.floor(Date.now() / 1000);

      if (url.pathname === "/broker-api/email-change/start") {
        const rawAccountHint = parsedBody.value.account_hint;
        if (rawAccountHint !== undefined) {
          if (typeof rawAccountHint !== "string" || !rawAccountHint || !handoffKeyPromise) {
            return jsonNoStore(409, { error: "account_mismatch" });
          }
          const verdict = await verifySettingsHint(rawAccountHint, identityId);
          if (verdict === "expired") return jsonNoStore(409, { error: "handoff_expired" });
          if (verdict === "mismatch") return jsonNoStore(409, { error: "account_mismatch" });
        }
        const newEmail = normalizeEmail(parsedBody.value.new_email);
        if (!newEmail) return jsonNoStore(400, { error: "invalid_email" });
        const rawExpected = parsedBody.value.expected_email;
        const expectedEmail = rawExpected === undefined ? null : normalizeEmail(rawExpected);
        if (rawExpected !== undefined && !expectedEmail) return jsonNoStore(400, { error: "invalid_expected_email" });
        return await store.withIdentityLock(identityId, async () => {
          const identity = await json(`${admin.kratos}/admin/identities/${encodeURIComponent(identityId)}`) as Identity;
          const currentEmail = typeof identity.traits?.email === "string" ? identity.traits.email.trim().toLowerCase() : "";
          if (expectedEmail !== null && currentEmail !== expectedEmail) {
            return jsonNoStore(409, { error: "account_mismatch" });
          }
          if (currentEmail === newEmail) return jsonNoStore(400, { error: "same_email" });
          const matches = await json(
            `${admin.kratos}/admin/identities?credentials_identifier=${encodeURIComponent(newEmail)}`,
          ) as Identity[];
          if (Array.isArray(matches) && matches.some((m) => m.id !== identityId)) {
            return jsonNoStore(409, { error: "email_taken" });
          }
          const challengeId = randomToken(24);
          const code = generateSixDigitCode();
          const codeHmac = await hmacSha256Url(codeKey, `${challengeId}:${code}`);
          const expS = nowS + EMAIL_CHANGE_TTL_S;
          const created = await store.createChallenge({
            id: challengeId,
            identityId,
            currentEmail,
            newEmail,
            codeHmac,
            maxAttempts: EMAIL_CHANGE_MAX_ATTEMPTS,
            expiresAt: new Date(expS * 1000),
          });
          if (!created.ok) {
            return jsonNoStore(429, { error: "too_many_requests" });
          }
          try {
            await admin.sendMail!({
              to: newEmail,
              subject: "Confirm your new email address",
              text: `Your confirmation code is ${code}. It works for ten minutes. If you did not ask to change your email address, ignore this message.`,
            });
          } catch (err) {
            await store.cancelChallenge(challengeId).catch((e) => console.error("[consent] cancelChallenge failed:", e));
            throw err;
          }
          let oldAlertPending = false;
          if (currentEmail) {
            const preAlert: QueuedEmailNotification = {
              id: randomToken(16),
              identityId,
              recipient: currentEmail,
              subject: "Security alert: email change requested",
              body: `A request was made to change your account email address from ${currentEmail} to ${newEmail}. If this was not you, sign in and review your account immediately.`,
              ready: true,
            };
            try {
              await store.enqueueNotifications([preAlert]);
            } catch (err) {
              await store.cancelChallenge(challengeId).catch((e) => console.error("[consent] cancelChallenge failed:", e));
              throw err;
            }
            oldAlertPending = await deliverAndRecord(store, admin.sendMail!, [preAlert.id]);
          }
          const sealed = await seal(cookieKey, {
            purpose: "email_change_id",
            id: challengeId,
            identityId,
            exp: expS,
          });
          return jsonNoStore(
            200,
            {
              pending_email: newEmail,
              expires_in: EMAIL_CHANGE_TTL_S,
              ...(oldAlertPending ? { notifications_pending: true } : {}),
            },
            undefined,
            emailChangeCookieHeader(cookieName, https, sealed, EMAIL_CHANGE_TTL_S),
          );
        });
      }

      const rawCode = typeof parsedBody.value.code === "string" ? parsedBody.value.code.trim() : "";
      if (!/^\d{6}$/.test(rawCode)) return jsonNoStore(400, { error: "invalid_code" });
      const rawCookie = cookieOf(req, cookieName);
      const claims = rawCookie ? await unseal(cookieKey, rawCookie) : null;
      if (!claims || claims.purpose !== "email_change_id" || claims.identityId !== identityId || typeof claims.id !== "string") {
        return jsonNoStore(400, { error: "challenge_expired" }, undefined, emailChangeCookieHeader(cookieName, https, "", 0));
      }
      const submittedHmac = await hmacSha256Url(codeKey, `${claims.id}:${rawCode}`);
      const committed = await store.withIdentityLock(identityId, async (): Promise<{ res: Response } | {
        rotated: { currentEmail: string; newEmail: string; nowIso: string; notificationIds: string[] };
      }> => {
        const challengeId = claims.id as string;
        const verified = await store.verifyAndConsume({ id: challengeId, identityId, codeHmac: submittedHmac });
        if (verified.status === "expired") {
          const resumable = await store.getResumableRotation({ id: challengeId, identityId, codeHmac: submittedHmac });
          if (resumable) {
            const identity = await json(`${admin.kratos}/admin/identities/${encodeURIComponent(identityId)}`) as Identity;
            const liveEmail = typeof identity.traits?.email === "string" ? identity.traits.email.trim().toLowerCase() : "";
            if (liveEmail === resumable.newEmail) {
              try {
                await ensureKratosEmailVerified(admin.kratos, fetcher, identityId, resumable.newEmail, identity);
              } catch (err) {
                console.error("[consent] resume verification PATCH failed:", err);
                return { res: jsonNoStore(503, { error: "verification_pending" }) };
              }
              await store.completeRotationAndActivate(resumable.id);
              const notificationIds = await store.listNotificationIdsForRotation(resumable.id);
              return {
                rotated: {
                  currentEmail: resumable.oldEmail,
                  newEmail: resumable.newEmail,
                  nowIso: new Date().toISOString(),
                  notificationIds,
                },
              };
            }
          }
          return { res: jsonNoStore(400, { error: "challenge_expired" }, undefined, emailChangeCookieHeader(cookieName, https, "", 0)) };
        }
        if (verified.status === "too_many_attempts") {
          return { res: jsonNoStore(429, { error: "too_many_attempts" }, undefined, emailChangeCookieHeader(cookieName, https, "", 0)) };
        }
        if (verified.status === "invalid_code") {
          return { res: jsonNoStore(400, { error: "invalid_code" }) };
        }

        const identity = await json(`${admin.kratos}/admin/identities/${encodeURIComponent(identityId)}`) as Identity;
        const liveEmail = typeof identity.traits?.email === "string" ? identity.traits.email.trim().toLowerCase() : "";
        if (liveEmail !== verified.currentEmail) {
          return { res: jsonNoStore(409, { error: "email_changed_concurrently" }, undefined, emailChangeCookieHeader(cookieName, https, "", 0)) };
        }
        const matches = await json(
          `${admin.kratos}/admin/identities?credentials_identifier=${encodeURIComponent(verified.newEmail)}`,
        ) as Identity[];
        if (Array.isArray(matches) && matches.some((m) => m.id !== identityId)) {
          return { res: jsonNoStore(409, { error: "email_taken" }, undefined, emailChangeCookieHeader(cookieName, https, "", 0)) };
        }
        const notifications: QueuedEmailNotification[] = [];
        if (verified.currentEmail) {
          notifications.push({
            id: randomToken(16),
            identityId,
            recipient: verified.currentEmail,
            subject: "Security notice: your email address was changed",
            body: `Your account email address was changed from ${verified.currentEmail} to ${verified.newEmail}.`,
            ready: false,
            expectedEmail: verified.newEmail,
            rotationId: challengeId,
          });
        }
        notifications.push({
          id: randomToken(16),
          identityId,
          recipient: verified.newEmail,
          subject: "Your email address has been updated",
          body: `Your account email address is now verified as ${verified.newEmail}.`,
          ready: false,
          expectedEmail: verified.newEmail,
          rotationId: challengeId,
        });
        const notificationIds = notifications.map((n) => n.id);
        try {
          await store.stageRotation({
            id: challengeId,
            identityId,
            oldEmail: verified.currentEmail,
            newEmail: verified.newEmail,
          });
          await store.enqueueNotifications(notifications);
        } catch (err) {
          await store.deleteNotificationsForRotation(challengeId).catch((e) => console.error("[consent] deleteNotificationsForRotation failed:", e));
          await store.deleteRotation(challengeId).catch((e) => console.error("[consent] deleteRotation failed:", e));
          throw err;
        }

        const nowIso = new Date().toISOString();
        const putRes = await fetcher(`${admin.kratos}/admin/identities/${encodeURIComponent(identityId)}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            schema_id: identity.schema_id ?? "person",
            state: identity.state ?? "active",
            ...(identity.metadata_public !== undefined ? { metadata_public: identity.metadata_public } : {}),
            ...(identity.metadata_admin !== undefined ? { metadata_admin: identity.metadata_admin } : {}),
            traits: { ...identity.traits, social_only: undefined, email: verified.newEmail },
          }),
        });
        if (putRes.status === 409) {
          await putRes.body?.cancel();
          await store.deleteNotificationsForRotation(challengeId).catch((e) => console.error("[consent] deleteNotificationsForRotation failed:", e));
          await store.deleteRotation(challengeId).catch((e) => console.error("[consent] deleteRotation failed:", e));
          return { res: jsonNoStore(409, { error: "email_taken" }, undefined, emailChangeCookieHeader(cookieName, https, "", 0)) };
        }
        if (!putRes.ok) {
          await putRes.body?.cancel();
          await store.deleteNotificationsForRotation(challengeId).catch((e) => console.error("[consent] deleteNotificationsForRotation failed:", e));
          await store.deleteRotation(challengeId).catch((e) => console.error("[consent] deleteRotation failed:", e));
          throw new Error(`PUT /admin/identities/${identityId}: ${putRes.status}`);
        }
        const updated = await putRes.json() as Identity;

        try {
          await ensureKratosEmailVerified(admin.kratos, fetcher, identityId, verified.newEmail, updated);
        } catch (err) {
          console.error("[consent] post-PUT verification PATCH failed; keeping rotation resumable:", err);
          return { res: jsonNoStore(503, { error: "verification_pending" }) };
        }
        await store.completeRotationAndActivate(challengeId);

        return { rotated: { currentEmail: verified.currentEmail, newEmail: verified.newEmail, nowIso, notificationIds } };
      });
      if ("res" in committed) return committed.res;
      const { currentEmail, newEmail, nowIso, notificationIds } = committed.rotated;

      const notificationsPending = await deliverAndRecord(store, admin.sendMail, notificationIds);
      try {
        await admin.onSecurityEvent?.({
          type: "email_changed",
          identityId,
          oldEmail: currentEmail || undefined,
          newEmail,
          occurredAt: nowIso,
        });
      } catch (err) {
        console.error("[consent] onSecurityEvent failed after email rotation:", err);
      }
      return jsonNoStore(
        200,
        {
          email: newEmail,
          email_verified: true,
          ...(notificationsPending ? { notifications_pending: true } : {}),
        },
        undefined,
        emailChangeCookieHeader(cookieName, https, "", 0),
      );
    }
    if (req.method === "POST" && url.pathname === "/broker-api/register") {
      const rawBytes = await readBoundedBytes(new Response(req.body, { headers: req.headers }), MAX_REGISTER_BYTES);
      if (!rawBytes) return badRegistration("request body missing or oversized");
      let raw: unknown;
      try {
        raw = JSON.parse(new TextDecoder().decode(rawBytes));
      } catch {
        return badRegistration("invalid json body");
      }
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return badRegistration("registration payload must be an object");
      }
      const body = raw as Record<string, unknown>;
      for (const k of Object.keys(body)) {
        if (!REGISTER_KEYS.has(k)) return badRegistration(`unsupported field: ${k}`);
      }
      if (body.token_endpoint_auth_method !== undefined && body.token_endpoint_auth_method !== "none") {
        return badRegistration("only public clients (token_endpoint_auth_method: none) are allowed");
      }
      if (body.subject_type !== undefined && body.subject_type !== "pairwise") {
        return badRegistration("only pairwise subjects are allowed");
      }
      if (body.grant_types !== undefined && (!Array.isArray(body.grant_types) || body.grant_types.length !== 1 || body.grant_types[0] !== "authorization_code")) {
        return badRegistration("only grant_types: [authorization_code] is allowed");
      }
      if (body.response_types !== undefined && (!Array.isArray(body.response_types) || body.response_types.length !== 1 || body.response_types[0] !== "code")) {
        return badRegistration("only response_types: [code] is allowed");
      }
      if (!Array.isArray(body.redirect_uris) || body.redirect_uris.length === 0 || body.redirect_uris.length > 8 || !body.redirect_uris.every((u) => typeof u === "string")) {
        return badRegistration("redirect_uris must be 1..8 callback URLs");
      }
      const redirectUris = body.redirect_uris as string[];
      const origin = originOf(redirectUris);
      if (origin === null) return badRegistration("all redirect_uris must share one https origin");
      const safe = sanitizeBrand({ name: body.client_name, logo: body.logo_uri }, origin);
      const created = await json(`${admin.hydra}/admin/clients`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: safe?.name ?? new URL(origin).host,
          ...(safe?.logo ? { logo_uri: safe.logo } : {}),
          redirect_uris: redirectUris,
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code"],
          response_types: ["code"],
          scope: "openid email profile",
          subject_type: "pairwise",
          skip_consent: false,
        }),
      }) as { client_id?: unknown };
      if (typeof created.client_id !== "string") {
        return new Response("registration failed", { status: 502, headers: { "cache-control": "no-store" } });
      }
      return Response.json({ client_id: created.client_id }, { status: 201, headers: { "cache-control": "no-store" } });
    }
    if (req.method === "GET" && url.pathname === "/broker-api/logo") {
      const resolved = await resolveChallenge(url);
      if (!resolved) return new Response("login_challenge, consent_challenge, or origin required", { status: 400 });
      if (resolved.badOrigin || !resolved.trusted || resolved.origin === null) return new Response("not found", { status: 404 });
      const srcParam = url.searchParams.get("src");
      const target = srcParam
        ? sanitizeBrand({ logo: srcParam }, resolved.origin)?.logo
        : resolved.brand?.logo;
      if (!target) return new Response("not found", { status: 404 });
      const res = await fetcher(target, { redirect: "error", signal: AbortSignal.timeout(LOGO_TIMEOUT_MS) });
      if (!res.ok) {
        await res.body?.cancel();
        return new Response("logo unavailable", { status: 502 });
      }
      const ct = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
      if (!ct.startsWith("image/")) {
        await res.body?.cancel();
        return new Response("logo unavailable", { status: 502 });
      }
      const bytes = await readBoundedBytes(res, MAX_LOGO_BYTES);
      if (!bytes) return new Response("logo unavailable", { status: 502 });
      return new Response(bytes, {
        status: 200,
        headers: {
          "content-type": ct,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox",
        },
      });
    }
    if ((req.method !== "GET" && req.method !== "POST") || url.pathname !== "/consent") return new Response("not found", { status: 404 });
    const effectiveOrigin = admin.publicOrigin ?? requestOrigin(req, url);
    const https = effectiveOrigin.startsWith("https://");
    let challenge = url.searchParams.get("consent_challenge");
    let verdict: string | null = null;
    let postCookieName: string | null = null;
    if (req.method === "POST") {
      const originHeader = req.headers.get("origin");
      if (originHeader !== null && originHeader !== effectiveOrigin) return new Response("forbidden", { status: 403 });
      const form = await req.formData();
      const postChallenge = form.get("consent_challenge");
      const postGo = form.get("go");
      const csrf = form.get("csrf");
      if (typeof postChallenge !== "string" || !postChallenge) return new Response("consent_challenge required", { status: 400 });
      if (postGo !== "1" && postGo !== "0") return new Response("go must be 0 or 1", { status: 400 });
      postCookieName = await challengeCookieName(https, postChallenge);
      const cookie = cookieOf(req, postCookieName);
      if (typeof csrf !== "string" || !cookie || !equalToken(csrf, cookie)) return new Response("forbidden", { status: 403 });
      challenge = postChallenge;
      verdict = postGo;
    }
    if (!challenge) return new Response("consent_challenge required", { status: 400 });
    const at = `${admin.hydra}/admin/oauth2/auth/requests/consent`;
    const q = `consent_challenge=${encodeURIComponent(challenge)}`;
    const put = async (verb: "accept" | "reject", body: unknown) => {
      const res = go((await json(`${at}/${verb}?${q}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).redirect_to);
      if (!postCookieName) return res;
      const headers = new Headers(res.headers);
      headers.append("set-cookie", csrfCookieHeader(postCookieName, https, "", 0));
      return new Response(null, { status: res.status, headers });
    };
    const asked = await json(`${at}?${q}`) as ConsentRequest;
    if (asked.client.subject_type !== "pairwise") {
      return put("reject", { error: "access_denied", error_description: "clients must use pairwise subjects" });
    }
    if (asked.client.sector_identifier_uri) {
      return put("reject", { error: "access_denied", error_description: "clients must not set sector_identifier_uri" });
    }
    const origin = originOf(asked.client.redirect_uris);
    if (origin === null) return put("reject", { error: "access_denied", error_description: "a client's callbacks are on one origin" });
    if (verdict === "0") return put("reject", { error: "access_denied", error_description: "the person declined" });
    const settingsHint = handoffKeyPromise ? await mintSettingsHint(asked.subject) : null;
    if (asked.client.skip_consent === true || (hasOnlyAppCallbacks(asked.client.redirect_uris) && await admin.trusted(origin))) {
      const path = `${admin.kratos}/admin/identities/${encodeURIComponent(asked.subject)}`;
      const identity = await json(path) as Identity;
      const claims = claimsOf(identity, asked.requested_scope);
      if (claims.email_verified === true && typeof claims.email === "string") {
        const verification = await googleProof(req, asked, path, claims.email.toLowerCase());
        if (verification) claims.email_verification = verification;
      }
      return put("accept", {
        grant_scope: asked.requested_scope,
        grant_access_token_audience: asked.requested_access_token_audience,
        session: {
          id_token: {
            ...claims,
            ...(settingsHint ? { settings_hint: settingsHint } : {}),
          },
        },
      });
    }
    if (verdict === "1") {
      return put("accept", {
        grant_scope: ["openid"],
        grant_access_token_audience: [],
        ...(settingsHint ? { session: { id_token: { settings_hint: settingsHint } } } : {}),
      });
    }
    const host = new URL(origin).host;
    const csrf = randomToken(16);
    const cookieName = await challengeCookieName(https, challenge);
    return consentPage(
      origin,
      `Sign in to ${host}`,
      `<style>form{display:flex;gap:.75rem;flex-wrap:wrap;margin:1rem 0}button{font:inherit;min-height:48px;padding:0 20px;border-radius:12px;border:1px solid currentColor;background:transparent;color:inherit;font-weight:700;cursor:pointer}button.go{border:0;background:#1f4f9e;color:#fff}</style><h1>Sign in to <span class="origin">${esc(host)}</span></h1>
<p>Only <span class="origin">${esc(origin)}</span> learns that it's you, and apps on other hosts can't tell it's you. It isn't told your address.</p>
<form method="post" action="/consent"><input type="hidden" name="consent_challenge" value="${esc(challenge)}"><input type="hidden" name="csrf" value="${esc(csrf)}"><button type="submit" name="go" value="1" class="go">Continue</button><button type="submit" name="go" value="0">Cancel</button></form>
<p><small>If you didn't start this from ${esc(host)}, close this page.</small></p>`,
      csrfCookieHeader(cookieName, https, csrf, 600),
    );
  };
}

if (import.meta.main) {
  const need = (name: string) => Deno.env.get(name) ?? (() => { throw new Error(`${name} is required`); })();
  const secret = need("BROKER_SECRET");
  const trusted = await tenantVerifier({ issuer: need("TRUST_ISSUER"), secret });
  const rawOrigin = Deno.env.get("PUBLIC_ORIGIN");
  const publicOrigin = rawOrigin ? new URL(rawOrigin).origin : undefined;
  const from = Deno.env.get("MAIL_FROM") || "sign-in@id.bonisoft3.com";
  const mailApiUrl = Deno.env.get("MAIL_API_URL");
  const mailApiAuth = Deno.env.get("MAIL_API_AUTH");
  const smtpHost = Deno.env.get("MAIL_SMTP_HOST");
  const smtpPort = Number(Deno.env.get("MAIL_SMTP_PORT") || "1025");
  const sendMail = mailApiUrl && mailApiAuth
    ? mailFromHttp(mailApiUrl, mailApiAuth, from)
    : smtpHost
    ? mailFromSmtp(smtpHost, smtpPort, from)
    : undefined;
  const dbUrl = Deno.env.get("DATABASE_URL");
  const emailChangeStore = dbUrl ? postgresEmailChangeStore(dbUrl) : undefined;
  if (emailChangeStore && sendMail) {
    const kratosAdmin = need("KRATOS_ADMIN");
    let flushing = false;
    setInterval(() => {
      if (flushing) return;
      flushing = true;
      flushPendingNotifications(emailChangeStore, sendMail, 20, { kratosAdmin })
        .catch((err) => console.error("[consent] periodic notification flush failed:", err))
        .finally(() => { flushing = false; });
    }, 60_000);
  }
  const consenting = consent({
    hydra: need("HYDRA_ADMIN"),
    kratos: need("KRATOS_ADMIN"),
    kratosPublic: Deno.env.get("KRATOS_PUBLIC") || undefined,
    publicOrigin,
    secret,
    emailChangeStore,
    trusted,
    sendMail,
  });
  // KRATOS_PROVIDERS: the social providers Kratos signs in with, by id.
  const starting = start({ hydra: need("HYDRA_ADMIN"), kratos: need("KRATOS_BROWSER"), providers: (Deno.env.get("KRATOS_PROVIDERS") ?? "").split(",").filter(Boolean) });
  Deno.serve({ port: Number(Deno.env.get("PORT") ?? "4456") }, (req) => new URL(req.url).pathname === "/start" ? starting(req) : consenting(req));
}
