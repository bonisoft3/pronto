// The Data Manager handler, driven through a fake sink over the ads simulator,
// and admitted as the airlock admits a handler at startup.

import { assert, assertEquals, assertRejects, assertStringIncludes } from "@std/assert";
import { fileURLToPath } from "node:url";
import { createSimulator } from "../simulators/ads.ts";

// The airlock endows SubtleCrypto as `Crypto`.
(globalThis as Record<string, unknown>).Crypto = crypto.subtle;
const { issue } = await import("./conversion-google-ads.js");

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
const pem = (label: string, der: ArrayBuffer) => `-----BEGIN ${label}-----\n${b64(new Uint8Array(der)).replace(/.{64}/g, "$&\n")}\n-----END ${label}-----\n`;
const pair = await crypto.subtle.generateKey(
	{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
	true,
	["sign", "verify"],
);
const CLIENT = "ads@project.iam.gserviceaccount.com";
const KEY = JSON.stringify({ client_email: CLIENT, private_key_id: "kid-1", private_key: pem("PRIVATE KEY", await crypto.subtle.exportKey("pkcs8", pair.privateKey)) });
const PUBLIC = pem("PUBLIC KEY", await crypto.subtle.exportKey("spki", pair.publicKey));
// The run's start as the airlock hands it (sink.at), and its unix seconds.
const AT = "2027-01-15T08:00:00.750Z";
const NOW = 1_800_000_000;
const ID = "3f2a6c1e-8b0d-5e4f-9a7c-2d1b0e9f8a6c";
const HASH = "b4c9a289323b21a01c3e940f150eb9b8c542587f1abfd8f0e1cc1ffc5e475514";

function sinkOf(sim: ReturnType<typeof createSimulator>, at = AT) {
	const calls: { path: string; headers: Record<string, string> }[] = [];
	return {
		calls,
		key: "conversion-google-ads:k1",
		at,
		async fetch(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
			calls.push({ path, headers: init.headers ?? {} });
			const res = await sim.fetch(new Request(`http://sink${path}`, {
				method: init.method ?? "GET",
				headers: { ...init.headers, "Content-Type": "application/json" },
				body: init.body === undefined ? undefined : JSON.stringify(init.body),
			}));
			const text = await res.text();
			return { status: res.status, body: (res.headers.get("content-type") ?? "").includes("json") ? JSON.parse(text) : text };
		},
	};
}

const input = (over: Record<string, unknown> = {}) => ({
	id: ID, key: "k1", name: "purchase", amount: 3003, currency: "USD", minor: true, at: "2026-11-26T10:00:00Z",
	person: "ana", email: null, click: { kind: "gclid", click_id: "G1" }, customer: "1234567890", login: null, action: "777", ...over,
});
const secrets = { GOOGLE_DATA_MANAGER_KEY: KEY };
const rig = (at = AT) => {
	const sim = createSimulator({ publicKey: PUBLIC });
	return { sim, sink: sinkOf(sim, at) };
};
const unb64u = (s: string) => JSON.parse(atob(s.replaceAll("-", "+").replaceAll("_", "/")));

Deno.test("a gclid conversion posts the contract body", async () => {
	const { sim, sink } = rig();
	const answer: any = await issue(input(), sink, secrets);
	assert(typeof answer.done.requestId === "string", JSON.stringify(answer));
	const body = sim.recorded[0].body as Record<string, any>;
	assertEquals(body.destinations, [{
		operatingAccount: { accountType: "GOOGLE_ADS", accountId: "1234567890" },
		loginAccount: { accountType: "GOOGLE_ADS", accountId: "1234567890" },
		productDestinationId: "777",
	}]);
	assertEquals(body.encoding, "HEX");
	assertEquals(body.consent, { adUserData: "CONSENT_GRANTED", adPersonalization: "CONSENT_GRANTED" });
	assertEquals(body.validateOnly, false);
	const [event] = body.events;
	// The Conversion row's id, not its key: deck_created's key is an owner's uuid.
	assertEquals(event.transactionId, ID);
	assertEquals(event.conversionValue, 30.03);
	assertEquals(event.currency, "USD");
	assertEquals(event.eventTimestamp, "2026-11-26T10:00:00Z");
	assertEquals(event.eventSource, "WEB");
	assertEquals(event.adIdentifiers, { gclid: "G1" });
	assertEquals(event.userData, undefined);
});

Deno.test("a login account other than the customer is the loginAccount", async () => {
	const { sim, sink } = rig();
	await issue(input({ login: "999" }), sink, secrets);
	const [d] = (sim.recorded[0].body as any).destinations;
	assertEquals([d.operatingAccount.accountId, d.loginAccount.accountId], ["1234567890", "999"]);
});

// The value is the amount over a hundred whatever the currency's own scale, and
// the currency passes through; a handler that rescaled would misreport BRL.
Deno.test("a minor-unit value divides by 100 and passes BRL, INR and ILS through", async () => {
	for (const currency of ["BRL", "INR", "ILS"]) {
		const { sim, sink } = rig();
		await issue(input({ currency, amount: 1250 }), sink, secrets);
		const [event] = (sim.recorded[0].body as any).events;
		assertEquals([event.conversionValue, event.currency], [12.5, currency]);
	}
	const { sim, sink } = rig();
	await issue(input({ minor: false, amount: 12.5 }), sink, secrets);
	assertEquals((sim.recorded[0].body as any).events[0].conversionValue, 12.5);
});

// The reducer stored Google's hash alone, normalized as Google asks; the
// handler sends it as it is.
Deno.test("no click sends the stored email hash", async () => {
	const { sim, sink } = rig();
	await issue(input({ click: null, email: HASH }), sink, secrets);
	const [event] = (sim.recorded[0].body as any).events;
	assertEquals(event.userData.userIdentifiers, [{ emailAddress: HASH }]);
	assertEquals(event.adIdentifiers, undefined);
});

Deno.test("a click and an email are both sent", async () => {
	const { sim, sink } = rig();
	await issue(input({ email: HASH }), sink, secrets);
	const [event] = (sim.recorded[0].body as any).events;
	assertEquals(event.adIdentifiers, { gclid: "G1" });
	assertEquals(event.userData.userIdentifiers, [{ emailAddress: HASH }]);
});

// Another network's click id sent as an adIdentifier would be a wrong attribution.
Deno.test("a click of another network's kind throws", async () => {
	const { sim, sink } = rig();
	await assertRejects(() => issue(input({ click: { kind: "fbclid", click_id: "F1" } }), sink, secrets), Error, "fbclid");
	assertEquals(sim.recorded.length, 0);
});

// The claim's instant once signed every retry's token, and one past the hour
// was refused 401 and settled failed for good.
Deno.test("the bearer's iat is the run's start, however late the retry", async () => {
	for (const [at, iat] of [[AT, NOW], ["2027-01-15T09:30:00.000Z", NOW + 5400], ["2024-02-29T23:59:59.999Z", 1_709_251_199]] as const) {
		const { sim, sink } = rig(at);
		assert((await issue(input(), sink, secrets)).done);
		const claims = unb64u(sim.recorded[0].headers.authorization.replace("Bearer ", "").split(".")[1]);
		assertEquals([claims.iat, claims.exp], [iat, iat + 3600]);
	}
});

Deno.test("no click and no email is skipped without a fetch", async () => {
	const { sim, sink } = rig();
	assertEquals(await issue(input({ click: null, email: null }), sink, secrets), { done: { skipped: "no match key" } });
	assertEquals(sink.calls.length, 0);
	assertEquals(sim.recorded.length, 0);
});

// A token Google no longer honours, a timeout and a rate limit are answers to
// ask again, not a refusal of the conversion.
Deno.test("a 401, 408 or 429 throws so the airlock retries", async () => {
	for (const status of [401, 408, 429]) {
		const { sim, sink } = rig();
		await sim.fetch(new Request("http://sink/_simulator/fail", { method: "POST", body: JSON.stringify({ api: "google", status, times: 1 }) }));
		await assertRejects(() => issue(input(), sink, secrets), Error, String(status));
	}
});

Deno.test("the bearer is an RS256 JWT the simulator verifies", async () => {
	const { sim, sink } = rig();
	assert((await issue(input(), sink, secrets)).done, "the simulator accepted the signature");
	const [head, claims] = sim.recorded[0].headers.authorization.replace("Bearer ", "").split(".");
	assertEquals(unb64u(head), { alg: "RS256", typ: "JWT", kid: "kid-1" });
	assertEquals(unb64u(claims), {
		iss: CLIENT, sub: CLIENT, aud: "https://datamanager.googleapis.com/", iat: NOW, exp: NOW + 3600,
	});
	assertStringIncludes(sink.calls[0].headers.Authorization, "Bearer ");
});

// Regression: AIP-4111 forbids `scope` beside `aud` in a self-signed JWT; Google
// refuses the combination and every delivery exhausted its retries.
Deno.test("the bearer carries aud and no scope", async () => {
	const { sim, sink } = rig();
	await issue(input(), sink, secrets);
	const claims = unb64u(sim.recorded[0].headers.authorization.replace("Bearer ", "").split(".")[1]);
	assert("aud" in claims && !("scope" in claims), JSON.stringify(claims));
});

Deno.test("a 400 answers failed with the status and body", async () => {
	const { sim, sink } = rig();
	await sim.fetch(new Request("http://sink/_simulator/fail", { method: "POST", body: JSON.stringify({ api: "google", status: 400, times: 1 }) }));
	const answer: any = await issue(input(), sink, secrets);
	assertEquals(answer.failed.status, 400);
	assert(answer.failed.body.error, JSON.stringify(answer));
});

// A proxy's 200 page settled the conversion sent, and once per key it was lost.
Deno.test("a 2xx without a requestId throws so the airlock retries", async () => {
	const sink = { key: "k", at: AT, fetch: async () => ({ status: 200, body: "<html>ok</html>" }) };
	await assertRejects(() => issue(input(), sink, secrets), Error, "requestId");
});

Deno.test("a 503 throws so the airlock retries", async () => {
	const { sim, sink } = rig();
	await sim.fetch(new Request("http://sink/_simulator/fail", { method: "POST", body: JSON.stringify({ api: "google", status: 503, times: 1 }) }));
	await assertRejects(() => issue(input(), sink, secrets), Error, "503");
});

Deno.test("a missing or malformed key throws", async () => {
	await assertRejects(() => issue(input(), rig().sink, {}), Error);
	await assertRejects(() => issue(input(), rig().sink, { GOOGLE_DATA_MANAGER_KEY: "{" }), Error);
	// JSON.parse's error quoted the secret, and the airlock logs a run's error.
	const leaked = await assertRejects(() => issue(input(), rig().sink, { GOOGLE_DATA_MANAGER_KEY: "sk-live-SECRET" }), Error);
	assertEquals(leaked.message.includes("SECRET"), false, leaked.message);
	await assertRejects(() => issue(input(), rig().sink, { GOOGLE_DATA_MANAGER_KEY: JSON.stringify({ client_email: CLIENT }) }), Error);
	// Without its private_key_id the bearer names no kid, which Google refuses.
	const { private_key_id: _, ...unnamed } = JSON.parse(KEY);
	await assertRejects(() => issue(input(), rig().sink, { GOOGLE_DATA_MANAGER_KEY: JSON.stringify(unnamed) }), Error, "private_key_id");
});

Deno.test("the airlock admits the handler with the endowments its effect declares", async () => {
	const dir = await Deno.makeTempDir();
	try {
		await Deno.mkdir(`${dir}/effects`);
		await Deno.copyFile(fileURLToPath(new URL("conversion-google-ads.js", import.meta.url)), `${dir}/effects/conversion-google-ads.js`);
		await Deno.writeTextFile(`${dir}/effects.json`, JSON.stringify({
			effects: {
				"conversion-google-ads": {
					table: "conversion", field: "google_status", state: "sending", onDone: "sent", onError: "failed",
					row: ["id"], key: ["id"], idempotent: true, attempts: 5, handler: "effects/conversion-google-ads.js",
					endowments: ["Crypto", "TextEncoder"], secrets: ["GOOGLE_DATA_MANAGER_KEY"],
				},
			},
			reads: {},
		}));
		const airlock = new URL("../../../libraries/mecha/services/airlock/", import.meta.url);
		const { code, stderr } = await new Deno.Command(Deno.execPath(), {
			args: ["run", "--config", fileURLToPath(new URL("deno.json", airlock)), "--frozen", "--unstable-worker-options",
				"--allow-read", "--allow-env", fileURLToPath(new URL("admit.ts", airlock)), `${dir}/effects.json`, dir],
			env: { NO_COLOR: "1" },
			stdout: "null",
		}).output();
		assertEquals(code, 0, new TextDecoder().decode(stderr));
	} finally {
		await Deno.remove(dir, { recursive: true });
	}
});
