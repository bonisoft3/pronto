import { X509Certificate } from "node:crypto";
import { resolve } from "node:path";
import { exists } from "./missing.ts";

type Shell = {
	server?: boolean;
	batchLive?: boolean;
	units?: Record<string, { subdomain?: string }>;
};

export function developmentDoor(
	shell: Shell,
	port: string,
	customOrigin?: string,
	auth: Record<string, string> = {},
) {
	const subdomains = Object.values(shell.units ?? {}).flatMap((u) =>
		u.subdomain ? [`${u.subdomain}.localhost`] : []
	);
	const needsTLS = (shell.server && !shell.batchLive) ||
		subdomains.length > 0 || customOrigin?.startsWith("https://");
	const mode = Deno.env.get("PRONTO_DEV_HTTPS") ?? (needsTLS ? "1" : "0");
	if (!["0", "1"].includes(mode)) {
		throw new Error("PRONTO_DEV_HTTPS must be 0 or 1");
	}
	const https = mode === "1";
	const scheme = https ? "https" : "http";
	const localhost = new URL(`${scheme}://localhost:${port}`).origin;
	if (https && customOrigin?.startsWith("http://")) {
		throw new Error("HTTPS development requires an HTTPS ORIGIN");
	}
	if (!https && customOrigin && customOrigin !== localhost) {
		throw new Error(
			`HTTP development serves ${localhost}. Use PRONTO_DEV_HTTPS=1 for a custom origin.`,
		);
	}
	const origin = customOrigin || localhost;
	const env: Record<string, string> = {};
	if (!https) {
		const rpId = auth.WEBAUTHN_RP_ID ?? Deno.env.get("WEBAUTHN_RP_ID") ??
			"localhost";
		if (rpId !== "localhost") {
			throw new Error(
				`HTTP development requires WEBAUTHN_RP_ID=localhost. Use PRONTO_DEV_HTTPS=1 and configure an origin under ${rpId}.`,
			);
		}
		env.ORIGIN = origin;
		const primary = auth.WEBAUTHN_ORIGIN ?? Deno.env.get("WEBAUTHN_ORIGIN");
		if (!primary || primary === "https://localhost:*") {
			env.WEBAUTHN_ORIGIN = origin;
		} else if (primary !== origin) {
			const others =
				(auth.WEBAUTHN_ORIGINS ?? Deno.env.get("WEBAUTHN_ORIGINS") ?? "").split(
					",",
				).map((s) => s.trim()).filter(Boolean);
			env.WEBAUTHN_ORIGINS = [...new Set([...others, origin])].join(",");
		}
	}
	return { https, origin, subdomains, env };
}

export async function issueLocalCertificate(
	subdomains: string[],
) {
	const ca = await new Deno.Command("mise", {
		args: ["exec", "--", "mkcert", "-CAROOT"],
		stdout: "piped",
		stderr: "inherit",
	}).output();
	if (!ca.success) throw new Error("could not locate mkcert CA");
	const caFile = resolve(
		new TextDecoder().decode(ca.stdout).trim(),
		"rootCA.pem",
	);
	const hosts = [
		"localhost",
		"caddy",
		...subdomains,
		...subdomains.map((h) => h.replace(/\.localhost$/, ".caddy")),
	];
	if (
		await exists(".certs/localhost.pem") &&
		await exists(".certs/localhost-key.pem")
	) {
		const leaf = new X509Certificate(
			await Deno.readTextFile(".certs/localhost.pem"),
		);
		if (
			hosts.every((host) => leaf.checkHost(host)) &&
			(await exists(caFile) &&
				leaf.verify(
					new X509Certificate(await Deno.readTextFile(caFile)).publicKey,
				)) &&
			Date.parse(leaf.validTo) > Date.now()
		) return caFile;
	}
	await Deno.mkdir(".certs", { recursive: true });
	const result = await new Deno.Command("mise", {
		args: [
			"exec",
			"--",
			"mkcert",
			"-cert-file",
			".certs/localhost.pem",
			"-key-file",
			".certs/localhost-key.pem",
			...hosts,
			"127.0.0.1",
			"::1",
		],
		stdout: "inherit",
		stderr: "inherit",
	}).output();
	if (!result.success) {
		throw new Error("could not issue localhost HTTPS certificate");
	}
	return caFile;
}

if (import.meta.main) {
	const [port, work, caddyfile] = Deno.args;
	const shell = JSON.parse(await Deno.readTextFile(".pronto/shell/index.json"));
	const custom = Deno.env.get("ORIGIN");
	const { https, origin, subdomains, env } = developmentDoor(
		shell,
		port,
		custom,
	);
	if (https) {
		env.DENO_CERT = await issueLocalCertificate(subdomains);
	} else {
		const config = (await Deno.readTextFile(caddyfile)).replaceAll(
			"\r\n",
			"\n",
		);
		const [routes, published, ...duplicates] = config.split(
			"\n:{$PORT:8080} {\n",
		);
		if (!published || duplicates.length) {
			throw new Error(
				`expected one published listener section in ${caddyfile}`,
			);
		}
		env.BAYT_LOCAL_CADDY_CONFIG = resolve(work, "Caddyfile.http");
		await Deno.writeTextFile(
			env.BAYT_LOCAL_CADDY_CONFIG,
			routes + "\n:{$PORT:8080} {\n  bind 127.0.0.1\n  import app\n}\n",
		);
		env.CADDY_HTTP_PORT = port;
	}
	const origins = [
		origin,
		...(custom
			? []
			: subdomains.map((host) =>
				new URL(`${https ? "https" : "http"}://${host}:${port}`).origin
			)),
	];
	console.log(JSON.stringify({ env, origins }));
}
