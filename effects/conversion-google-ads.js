// Reports one conversion to Google's Data Manager. The service-account key
// arrives as a secret and signs a one-hour RS256 bearer from the run's start
// (sink.at), with aud and no scope: AIP-4111's self-signed form. The realm has
// no btoa and no Date, so base64 and the calendar are spelled here.
const AUDIENCE = "https://datamanager.googleapis.com/";
const GOOGLE_KINDS = ["gclid", "gbraid", "wbraid"];
// Asked again rather than refused: a token Google no longer honours, a
// timeout, a rate limit.
const RETRIED = [401, 408, 429];
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function encode(bytes) {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += ALPHABET[n >> 18] + ALPHABET[(n >> 12) & 63];
    out += i + 1 < bytes.length ? ALPHABET[(n >> 6) & 63] : "=";
    out += i + 2 < bytes.length ? ALPHABET[n & 63] : "=";
  }
  return out;
}

function decode(text) {
  const clean = text.replace(/=+$/, "");
  const bytes = [];
  let bits = 0, acc = 0;
  for (const c of clean) {
    const v = ALPHABET.indexOf(c);
    if (v < 0) throw new Error(`not base64: ${JSON.stringify(c)}`);
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((acc >> bits) & 255);
    }
  }
  return new Uint8Array(bytes);
}

// The unix seconds of an RFC 3339 instant in UTC, as the airlock writes sink.at:
// days from the civil date (Hinnant's days_from_civil), proleptic Gregorian.
function seconds(at) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/.exec(at);
  if (!m) throw new Error(`not an RFC 3339 instant in UTC: ${JSON.stringify(at)}`);
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const yy = mo <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const doy = Math.floor((153 * (mo > 2 ? mo - 3 : mo + 9) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return (era * 146097 + doe - 719468) * 86400 + h * 3600 + mi * 60 + s;
}

const url = (bytes) => encode(bytes).replace(/=+$/, "").replaceAll("+", "-").replaceAll("/", "_");
const utf8 = (text) => new TextEncoder().encode(text);

// A parse error quotes the text it read, and an answer's error is logged.
function parsed(secret) {
  try {
    return JSON.parse(secret);
  } catch {
    throw new Error("GOOGLE_DATA_MANAGER_KEY is not a service account's JSON key");
  }
}

// `kid` names the service account's key that signed, as AIP-4111 asks: Google
// verifies against that one of the account's keys.
async function bearer(secret, now) {
  if (!secret) throw new Error("GOOGLE_DATA_MANAGER_KEY is not set");
  const { client_email, private_key, private_key_id } = parsed(secret);
  if (!client_email || !private_key || !private_key_id) throw new Error("the service-account key lacks client_email, private_key or private_key_id");
  const der = decode(private_key.replace(/-----[A-Z ]+-----|\s/g, ""));
  const key = await Crypto.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const head = url(utf8(JSON.stringify({ alg: "RS256", typ: "JWT", kid: private_key_id })));
  const claims = url(utf8(JSON.stringify({ iss: client_email, sub: client_email, aud: AUDIENCE, iat: now, exp: now + 3600 })));
  const signature = await Crypto.sign("RSASSA-PKCS1-v1_5", key, utf8(`${head}.${claims}`));
  return `${head}.${claims}.${url(new Uint8Array(signature))}`;
}

// The airlock's host settles a conversion without consent before this runs,
// and `email` is already Google's normalized SHA-256, in hex.
export async function issue(input, sink, secrets) {
  // Data Manager refuses an event it cannot match, and failed is a refusal.
  if (!input.click && !input.email) return { done: { skipped: "no match key" } };
  const event = {
    conversionValue: input.minor ? input.amount / 100 : input.amount,
    currency: input.currency,
    eventTimestamp: input.at,
    transactionId: input.id,
    eventSource: "WEB",
  };
  // The click is the person's latest Google-network one: gclid, gbraid or wbraid.
  if (input.click && !GOOGLE_KINDS.includes(input.click.kind)) throw new Error(`not a Google click kind: ${JSON.stringify(input.click.kind)}`);
  if (input.click) event.adIdentifiers = { [input.click.kind]: input.click.click_id };
  if (input.email) event.userData = { userIdentifiers: [{ emailAddress: input.email }] };
  const r = await sink.fetch("/v1/events:ingest", {
    method: "POST",
    headers: { Authorization: `Bearer ${await bearer(secrets.GOOGLE_DATA_MANAGER_KEY, seconds(sink.at))}` },
    body: {
      destinations: [{
        operatingAccount: { accountType: "GOOGLE_ADS", accountId: input.customer },
        loginAccount: { accountType: "GOOGLE_ADS", accountId: input.login ?? input.customer },
        productDestinationId: input.action,
      }],
      encoding: "HEX",
      consent: { adUserData: "CONSENT_GRANTED", adPersonalization: "CONSENT_GRANTED" },
      events: [event],
      validateOnly: false,
    },
  });
  // A 2xx that is not Data Manager's answer, as a proxy's page, is no report.
  if (r.status >= 200 && r.status < 300) {
    if (typeof r.body?.requestId !== "string" || r.body.requestId === "") throw new Error(`Data Manager answered ${r.status} without a requestId`);
    return { done: { requestId: r.body.requestId } };
  }
  if (r.status >= 400 && r.status < 500 && !RETRIED.includes(r.status)) return { failed: { status: r.status, body: r.body } };
  throw new Error(`Data Manager answered ${r.status}`);
}
