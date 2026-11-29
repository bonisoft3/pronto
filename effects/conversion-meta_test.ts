// The Meta Conversions API handler, driven through a fake sink over the ads
// simulator, and admitted as the airlock admits a handler at startup.

import { assert, assertEquals, assertRejects } from "@std/assert";
import { fileURLToPath } from "node:url";
import { createSimulator } from "../simulators/ads.ts";

const { issue } = await import("./conversion-meta.js");

function sinkOf(sim: ReturnType<typeof createSimulator>) {
	const calls: { path: string }[] = [];
	return {
		calls,
		key: "conversion-meta:k1",
		async fetch(path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
			calls.push({ path });
			// The host adds the credential; the handler never holds it.
			const res = await sim.fetch(new Request(`http://sink${path}`, {
				method: init.method ?? "GET",
				headers: { ...init.headers, Authorization: "Bearer test", "Content-Type": "application/json" },
				body: init.body === undefined ? undefined : JSON.stringify(init.body),
			}));
			const text = await res.text();
			return { status: res.status, body: (res.headers.get("content-type") ?? "").includes("json") ? JSON.parse(text) : text };
		},
	};
}

const ID = "3f2a6c1e-8b0d-5e4f-9a7c-2d1b0e9f8a6c";
const input = (over: Record<string, unknown> = {}) => ({
	id: ID, key: "k1", name: "purchase", amount: 3003, currency: "USD", minor: true, at: "2026-11-26T10:00:00Z", time: 1_795_687_200,
	person: "ana", email: null, pixel: "555", event: "Purchase", landing: "https://example.com/lp",
	user_agent: "Mozilla/5.0 test", page: "https://example.com/checkout",
	fbclick: { click_id: "IwAR_x-Y.z", clicked_ms: 1_795_000_000_123 }, ...over,
});
const rig = () => {
	const sim = createSimulator();
	return { sim, sink: sinkOf(sim) };
};
const HASH = "b4c9a289323b21a01c3e940f150eb9b8c542587f1abfd8f0e1cc1ffc5e475514";

Deno.test("a click and an email post the contract body to the pixel's events path", async () => {
	const { sim, sink } = rig();
	const answer: any = await issue(input({ email: HASH }), sink);
	assertEquals(answer.done.events_received, 1);
	assert(typeof answer.done.fbtrace_id === "string", JSON.stringify(answer));
	assertEquals(sink.calls[0].path, "/v27.0/555/events");
	assertEquals(sim.recorded[0].pixel, "555");
	const body = sim.recorded[0].body as any;
	assertEquals(body.data.length, 1);
	const [event] = body.data;
	assertEquals(event.event_name, "Purchase");
	// The Conversion row's id, not its key: deck_created's key is an owner's uuid.
	assertEquals(event.event_id, ID);
	assertEquals(event.event_time, 1_795_687_200);
	assertEquals(event.action_source, "website");
	assertEquals(event.event_source_url, "https://example.com/lp");
	assertEquals(event.user_data.client_user_agent, "Mozilla/5.0 test");
	assertEquals(event.user_data.fbc, "fb.1.1795000000123.IwAR_x-Y.z");
	// The reducer stored Meta's hash alone; the handler sends it as it is.
	assertEquals(event.user_data.em, [HASH]);
	assertEquals(event.custom_data, { value: 30.03, currency: "USD" });
});

// event_time is the input's time, which the claim computes: parsing at with
// Date put the handler past lint's denylist, and an app's lint refused it.
Deno.test("event_time is the input's time, whatever at reads", async () => {
	const { sim, sink } = rig();
	await issue(input({ at: "2026-11-26T10:00:00.900-03:00", time: 1_795_705_200 }), sink);
	assertEquals((sim.recorded[0].body as any).data[0].event_time, 1_795_705_200);
});

// A website event needs the browser's user agent and the page's address;
// an email-only conversion has no click landing, so the consent row's page
// stands in.
Deno.test("no click sends no fbc, and the consent row's page is the event_source_url", async () => {
	const { sim, sink } = rig();
	await issue(input({ fbclick: null, landing: null, email: HASH }), sink);
	const [event] = (sim.recorded[0].body as any).data;
	assertEquals("fbc" in event.user_data, false);
	assertEquals(event.event_source_url, "https://example.com/checkout");
	assertEquals(event.user_data.client_user_agent, "Mozilla/5.0 test");
	assertEquals(event.user_data.em.length, 1);
});

Deno.test("without a user agent or a page address is skipped as no website context, without a fetch", async () => {
	for (const over of [{ user_agent: null }, { landing: null, page: null }]) {
		const { sim, sink } = rig();
		assertEquals(await issue(input(over), sink), { done: { skipped: "no website context" } });
		assertEquals(sink.calls.length, 0);
		assertEquals(sim.recorded.length, 0);
	}
});

Deno.test("no email sends no em", async () => {
	const { sim, sink } = rig();
	await issue(input(), sink);
	assertEquals("em" in (sim.recorded[0].body as any).data[0].user_data, false);
});

// The value is the amount over a hundred whatever the currency's own scale.
Deno.test("a minor-unit value divides by 100 and passes INR through", async () => {
	const { sim, sink } = rig();
	await issue(input({ currency: "INR", amount: 1250 }), sink);
	assertEquals((sim.recorded[0].body as any).data[0].custom_data, { value: 12.5, currency: "INR" });
	const other = rig();
	await issue(input({ minor: false, amount: 12.5 }), other.sink);
	assertEquals((other.sim.recorded[0].body as any).data[0].custom_data.value, 12.5);
});

// Meta rejects an event with no customer-information match key, and failed
// is a platform's refusal: a reader with nothing to match is no refusal.
Deno.test("neither click nor email is skipped without a fetch", async () => {
	const { sim, sink } = rig();
	assertEquals(await issue(input({ fbclick: null, email: null }), sink), { done: { skipped: "no match key" } });
	assertEquals(sink.calls.length, 0);
	assertEquals(sim.recorded.length, 0);
});

Deno.test("a 400 answers failed with the status and body", async () => {
	const { sim, sink } = rig();
	await sim.fetch(new Request("http://sink/_simulator/fail", { method: "POST", body: JSON.stringify({ api: "meta", status: 400, times: 1 }) }));
	const answer: any = await issue(input(), sink);
	assertEquals(answer.failed.status, 400);
	assert(answer.failed.body.error, JSON.stringify(answer));
});

// A timeout and a rate limit are answers to ask again, not a refusal of the
// conversion.
Deno.test("a 408 or 429 throws so the airlock retries", async () => {
	for (const status of [408, 429]) {
		const { sim, sink } = rig();
		await sim.fetch(new Request("http://sink/_simulator/fail", { method: "POST", body: JSON.stringify({ api: "meta", status, times: 1 }) }));
		await assertRejects(() => issue(input(), sink), Error, String(status));
	}
});

// Meta answers an expired or revoked access token with a 400 of code 190
// (Graph API error handling): a refusal the operator answers by rotating the
// token, which no retry within the run's attempts does.
Deno.test("an expired token, a 400 of code 190, answers failed", async () => {
	const body = { error: { code: 190, type: "OAuthException", message: "Error validating access token" } };
	assertEquals(await issue(input(), { key: "conversion-meta:k1", fetch: async () => ({ status: 400, body }) }), { failed: { status: 400, body } });
});

// Meta answers some retryable errors with a 4xx; its body says so, and
// failed would settle the conversion for good.
Deno.test("a 4xx whose error is transient or of a retryable code throws, another fails", async () => {
	const answering = (body: unknown) => ({ key: "conversion-meta:k1", fetch: async () => ({ status: 400, body }) });
	for (const error of [{ code: 100, is_transient: true }, ...[1, 2, 4, 17, 341, 613].map((code) => ({ code }))]) {
		await assertRejects(() => issue(input(), answering({ error })), Error, "400");
	}
	assertEquals(await issue(input(), answering({ error: { code: 100, is_transient: false } })), { failed: { status: 400, body: { error: { code: 100, is_transient: false } } } });
	assertEquals(await issue(input(), answering("not json")), { failed: { status: 400, body: "not json" } });
});

// A proxy's 200 page, or a 200 receiving nothing, settled the conversion sent.
Deno.test("a 2xx that did not receive the event throws so the airlock retries", async () => {
	for (const body of ["<html>ok</html>", { events_received: 0, fbtrace_id: "t" }]) {
		await assertRejects(() => issue(input(), { key: "conversion-meta:k1", fetch: async () => ({ status: 200, body }) }), Error, "without receiving");
	}
});

Deno.test("a 500 throws so the airlock retries", async () => {
	const { sim, sink } = rig();
	await sim.fetch(new Request("http://sink/_simulator/fail", { method: "POST", body: JSON.stringify({ api: "meta", status: 500, times: 1 }) }));
	await assertRejects(() => issue(input(), sink), Error, "500");
});

Deno.test("the airlock admits the handler with no endowment", async () => {
	const dir = await Deno.makeTempDir();
	try {
		await Deno.mkdir(`${dir}/effects`);
		await Deno.copyFile(fileURLToPath(new URL("conversion-meta.js", import.meta.url)), `${dir}/effects/conversion-meta.js`);
		await Deno.writeTextFile(`${dir}/effects.json`, JSON.stringify({
			effects: {
				"conversion-meta": {
					table: "conversion", field: "meta_status", state: "sending", onDone: "sent", onError: "failed",
					row: ["id"], key: ["id"], idempotent: false, reentry: "repeat", attempts: 5, handler: "effects/conversion-meta.js",
					sink: { origin: "https://graph.facebook.com", idempotent: false, credential: { header: "Authorization", scheme: "Bearer", secret: "META_CAPI_TOKEN" } },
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
