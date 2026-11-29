// A local ad-conversion API for the compose stack: Google Data Manager's
// events:ingest, which verifies the service-account JWT the airlock mints, and
// Meta's Conversions API. Accepted posts are recorded at /_simulator/events.
export interface SimulatorOptions {
	// PEM SPKI; defaults to ADS_SIMULATOR_PUBLIC_KEY.
	publicKey?: string;
}

export type Recorded = {
	api: "google" | "meta";
	body: unknown;
	headers: Record<string, string>;
	pixel?: string;
};

const audience = "https://datamanager.googleapis.com/";
const decoder = new TextDecoder();

const unb64u = (text: string): Uint8Array<ArrayBuffer> =>
	Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
const spki = (pem: string) =>
	Uint8Array.from(atob(pem.replace(/-----[A-Z ]+-----|\s/g, "")), (c) => c.charCodeAt(0));

class Rejected extends Error {
	constructor(readonly status: number, message: string) {
		super(message);
	}
}

export function createSimulator(options: SimulatorOptions = {}) {
	const recorded: Recorded[] = [];
	const failures = new Map<string, { status: number; times: number }>();
	let key: Promise<CryptoKey> | undefined;
	const publicKey = () =>
		key ??= (() => {
			const pem = options.publicKey ?? Deno.env.get("ADS_SIMULATOR_PUBLIC_KEY");
			if (!pem) throw new Error("Missing simulator setting: ADS_SIMULATOR_PUBLIC_KEY");
			return crypto.subtle.importKey(
				"spki",
				spki(pem),
				{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
				false,
				["verify"],
			);
		})();

	async function verify(header: string | null) {
		const token = /^Bearer (.+)$/.exec(header ?? "")?.[1];
		const parts = token?.split(".");
		if (parts?.length !== 3) throw new Rejected(401, "missing or malformed bearer token");
		const [head, payload, signature] = parts;
		// deno-lint-ignore no-explicit-any
		let jwtHeader: any, claims: any, sig: Uint8Array<ArrayBuffer>;
		try {
			jwtHeader = JSON.parse(decoder.decode(unb64u(head)));
			claims = JSON.parse(decoder.decode(unb64u(payload)));
			sig = unb64u(signature);
		} catch {
			throw new Rejected(401, "malformed bearer token");
		}
		if (jwtHeader?.alg !== "RS256") throw new Rejected(401, "alg must be RS256");
		// AIP-4111: the header's kid is the key's private_key_id, by which Google
		// picks the service account's key to verify with.
		if (typeof jwtHeader?.kid !== "string" || jwtHeader.kid === "") throw new Rejected(401, "kid must name the signing key's private_key_id (AIP-4111)");
		const valid = await crypto.subtle.verify(
			"RSASSA-PKCS1-v1_5",
			await publicKey(),
			sig,
			new TextEncoder().encode(`${head}.${payload}`),
		);
		if (!valid) throw new Rejected(401, "invalid signature");
		if (claims.aud !== audience) throw new Rejected(401, "invalid aud");
		if ("scope" in claims) throw new Rejected(401, "aud and scope are exclusive (AIP-4111)");
		if (!claims.iss || claims.iss !== claims.sub) throw new Rejected(401, "iss must equal sub");
		if (!(claims.exp > claims.iat)) throw new Rejected(401, "exp must follow iat");
	}

	const injected = (api: string) => {
		const failure = failures.get(api);
		if (!failure || failure.times <= 0) return undefined;
		failure.times--;
		return Response.json({ error: { message: "injected failure" } }, { status: failure.status });
	};
	const headersOf = (req: Request) => Object.fromEntries(req.headers);
	const reject = (status: number, message: string) =>
		Response.json({ error: { code: status, message } }, { status });

	async function ingest(req: Request) {
		await verify(req.headers.get("authorization"));
		const failed = injected("google");
		if (failed) return failed;
		const body = await req.json();
		if (!body?.destinations || !body?.events) {
			return reject(400, "INVALID_ARGUMENT: destinations and events are required");
		}
		recorded.push({ api: "google", body, headers: headersOf(req) });
		return Response.json({ requestId: crypto.randomUUID() });
	}

	async function meta(req: Request, pixel: string) {
		if (!/^Bearer .+/.test(req.headers.get("authorization") ?? "")) {
			throw new Rejected(401, "missing access token");
		}
		const failed = injected("meta");
		if (failed) return failed;
		const body = await req.json();
		if (!Array.isArray(body?.data)) return reject(400, "data is required");
		// deno-lint-ignore no-explicit-any
		const bare = body.data.find((e: any) => e?.action_source === "website" && !(e.user_data?.client_user_agent && e.event_source_url));
		if (bare) return reject(400, "a website event requires user_data.client_user_agent and event_source_url");
		recorded.push({ api: "meta", pixel, body, headers: headersOf(req) });
		return Response.json({ events_received: body.data.length, fbtrace_id: crypto.randomUUID() });
	}

	async function control(req: Request, path: string) {
		if (req.method === "GET" && path === "/_simulator/health") return new Response("ok");
		if (req.method === "GET" && path === "/_simulator/events") return Response.json(recorded);
		if (req.method === "POST" && path === "/_simulator/reset") {
			recorded.length = 0;
			failures.clear();
			return Response.json({});
		}
		if (req.method === "POST" && path === "/_simulator/fail") {
			const { api, status, times } = await req.json();
			failures.set(api, { status, times });
			return Response.json({});
		}
		return new Response("Not found", { status: 404 });
	}

	return {
		recorded,
		async fetch(req: Request): Promise<Response> {
			const path = new URL(req.url).pathname;
			try {
				if (path.startsWith("/_simulator/")) return await control(req, path);
				if (req.method === "POST" && path === "/v1/events:ingest") return await ingest(req);
				const pixel = /^\/v27\.0\/([^/]+)\/events$/.exec(path)?.[1];
				if (req.method === "POST" && pixel) return await meta(req, pixel);
				return new Response("Not found", { status: 404 });
			} catch (error) {
				if (!(error instanceof Rejected)) throw error;
				return reject(error.status, error.message);
			}
		},
	};
}

if (import.meta.main) {
	const sim = createSimulator();
	const isHost = Deno.env.get("SAYT_PLATFORM") === "host";
	Deno.serve(
		{ hostname: isHost ? "127.0.0.1" : "0.0.0.0", port: Number(Deno.env.get("PORT") ?? "8080") },
		sim.fetch,
	);
}
