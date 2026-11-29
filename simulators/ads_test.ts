import { strict as assert } from "node:assert";
import { createSimulator } from "./ads.ts";

const b64u = (bytes: Uint8Array | string) =>
	btoa(typeof bytes === "string" ? bytes : String.fromCharCode(...bytes))
		.replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const keypair = () =>
	crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	);
const pem = async (key: CryptoKey) =>
	`-----BEGIN PUBLIC KEY-----\n${
		btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("spki", key))))
	}\n-----END PUBLIC KEY-----`;
const claims = (over: Record<string, unknown> = {}) => ({
	iss: "sa@p.iam.gserviceaccount.com",
	sub: "sa@p.iam.gserviceaccount.com",
	aud: "https://datamanager.googleapis.com/",
	iat: 1000,
	exp: 4600,
	...over,
});
const jwt = async (key: CryptoKey, payload: unknown, header: Record<string, unknown> = { alg: "RS256", typ: "JWT", kid: "k1" }) => {
	const head = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
	const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(head));
	return `${head}.${b64u(new Uint8Array(sig))}`;
};
const setup = async () => {
	const pair = await keypair();
	const sim = createSimulator({ publicKey: await pem(pair.publicKey) });
	const call = (path: string, init?: RequestInit) => sim.fetch(new Request(`http://ads${path}`, init));
	const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
		call(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
	const ingest = async (token: string | null, body: unknown = { destinations: [{}], events: [{}] }) =>
		post("/v1/events:ingest", body, token ? { authorization: `Bearer ${token}` } : {});
	const recorded = async () => await (await call("/_simulator/events")).json();
	return { pair, sim, call, post, ingest, recorded };
};

Deno.test("a validly signed ingest is recorded", async () => {
	const { pair, ingest, recorded } = await setup();
	const res = await ingest(await jwt(pair.privateKey, claims()));
	assert.equal(res.status, 200);
	assert.match((await res.json()).requestId, /^[0-9a-f-]{36}$/);
	const [event] = await recorded();
	assert.equal(event.api, "google");
	assert.deepEqual(event.body.events, [{}]);
});

Deno.test("a bad signature is 401", async () => {
	const { ingest, recorded } = await setup();
	const other = await keypair();
	assert.equal((await ingest(await jwt(other.privateKey, claims()))).status, 401);
	assert.equal((await ingest(null)).status, 401);
	assert.deepEqual(await recorded(), []);
});

Deno.test("a missing aud, a scope beside aud, a wrong aud, iss/sub or lifetime is 401", async () => {
	const { pair, ingest } = await setup();
	for (const over of [{ aud: "https://x/" }, { aud: undefined }, { scope: "https://www.googleapis.com/auth/datamanager" }, { sub: "else" }, { exp: 1000 }]) {
		assert.equal((await ingest(await jwt(pair.privateKey, claims(over)))).status, 401, JSON.stringify(over));
	}
});

// Google picks the service account's key by the header's kid, the key's
// private_key_id (AIP-4111, https://google.aip.dev/auth/4111): a token
// without one is refused there, so the simulator refuses it too.
Deno.test("a token whose header names no kid is 401", async () => {
	const { pair, ingest, recorded } = await setup();
	for (const header of [{ alg: "RS256", typ: "JWT" }, { alg: "RS256", typ: "JWT", kid: "" }]) {
		const res = await ingest(await jwt(pair.privateKey, claims(), header));
		assert.equal(res.status, 401, JSON.stringify(header));
		assert.match((await res.json()).error.message, /kid/);
	}
	assert.deepEqual(await recorded(), []);
});

Deno.test("a token with alg none or HS256, or malformed, is 401", async () => {
	const { pair, ingest } = await setup();
	const body = b64u(JSON.stringify(claims()));
	for (const alg of ["none", "HS256"]) {
		const head = b64u(JSON.stringify({ alg, typ: "JWT" }));
		const signature = alg === "none" ? "" : (await jwt(pair.privateKey, claims())).split(".")[2];
		assert.equal((await ingest(`${head}.${body}.${signature}`)).status, 401, alg);
	}
	assert.equal((await ingest("a$.b$.c$")).status, 401);
	assert.equal((await ingest(`${b64u("nope")}.${body}.sig`)).status, 401);
});

Deno.test("a missing events or destinations field is 400", async () => {
	const { pair, ingest } = await setup();
	const token = await jwt(pair.privateKey, claims());
	assert.equal((await ingest(token, { destinations: [{}] })).status, 400);
	assert.equal((await ingest(token, { events: [{}] })).status, 400);
});

Deno.test("a Meta post is recorded with its path pixel", async () => {
	const { post, recorded } = await setup();
	const res = await post("/v27.0/123/events", { data: [{}, {}] }, { authorization: "Bearer t" });
	assert.equal(res.status, 200);
	const ok = await res.json();
	assert.equal(ok.events_received, 2);
	assert.ok(ok.fbtrace_id);
	const [event] = await recorded();
	assert.equal(event.api, "meta");
	assert.equal(event.pixel, "123");
	assert.equal(event.headers.authorization, "Bearer t");
});

Deno.test("a Meta post without Authorization is 401 and without data is 400", async () => {
	const { post } = await setup();
	assert.equal((await post("/v27.0/123/events", { data: [] })).status, 401);
	assert.equal((await post("/v27.0/123/events", { data: [] }, { authorization: "t" })).status, 401);
	assert.equal((await post("/v27.0/123/events", {}, { authorization: "Bearer t" })).status, 400);
});

// Meta requires both of a website event; an event without them passed the
// simulator while Meta would refuse it.
Deno.test("a Meta website event without client_user_agent or event_source_url is 400", async () => {
	const { post, recorded } = await setup();
	const website = { action_source: "website", event_source_url: "https://shop.example/p", user_data: { client_user_agent: "Mozilla/5.0" } };
	assert.equal((await post("/v27.0/1/events", { data: [website] }, { authorization: "Bearer t" })).status, 200);
	assert.equal((await post("/v27.0/1/events", { data: [{ ...website, event_source_url: undefined }] }, { authorization: "Bearer t" })).status, 400);
	assert.equal((await post("/v27.0/1/events", { data: [{ ...website, user_data: {} }] }, { authorization: "Bearer t" })).status, 400);
	assert.equal((await recorded()).length, 1);
});

Deno.test("the fail control returns the configured status once", async () => {
	const { post, call, recorded } = await setup();
	await post("/_simulator/fail", { api: "meta", status: 503, times: 1 });
	const send = () => post("/v27.0/1/events", { data: [{}] }, { authorization: "Bearer t" });
	assert.equal((await send()).status, 503);
	assert.equal((await send()).status, 200);
	assert.equal((await recorded()).length, 1);
	await post("/_simulator/reset", {});
	assert.deepEqual(await recorded(), []);
	assert.equal((await call("/_simulator/health")).status, 200);
});
