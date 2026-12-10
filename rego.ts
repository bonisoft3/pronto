// Compile the app's versioned Rego filters before CUE embeds them in a migration.
import { type IncomingMessage, request, type RequestOptions } from "node:http";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { basename, join } from "node:path";
import type { Entity } from "./ir-render.ts";
import { ifMissing } from "./missing.ts";

const opaStub = fileURLToPath(new URL("./opa.toml", import.meta.url));
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim();

export function opaCommand(
	cwd: string,
	args: string[],
	options: Deno.CommandOptions = {},
) {
	return new Deno.Command("mise", {
		...options,
		args: ["tool-stub", opaStub, ...args],
		cwd,
		// The stub pins each release checksum. Its first install must leave consumer lockfiles alone.
		env: { MISE_LOCKED: "false", MISE_LOCKFILE: "false" },
	});
}

async function command(
	name: string,
	args: string[],
	cwd: string,
): Promise<string> {
	return await output(new Deno.Command(name, { args, cwd }), name);
}

async function output(cmd: Deno.Command, name: string) {
	const result = await cmd.output();
	if (!result.success) {
		throw new Error(
			`${name}: ${decode(result.stderr)} ${decode(result.stdout)}`,
		);
	}
	return decode(result.stdout);
}

type Filter = {
	rule: string;
	input: Record<string, unknown>;
	mappings: Record<string, Record<string, string>>;
};
type Revision = { module: string; filters: Record<string, Filter> };

type Bindings = Record<string, Record<string, string>>;

export function verifyAuthorization(
	bindings: Bindings,
	entities: Record<string, Entity>,
) {
	const tables = new Map(
		Object.values(entities).filter((entity) =>
			entity.durability !== "tab" && entity.durability !== "device"
		).map((entity) => [entity.table, entity]),
	);
	for (const [table, columns] of Object.entries(bindings)) {
		const entity = tables.get(table);
		if (!entity) {
			throw new Error(`authorization references unknown table ${table}`);
		}
		for (const [column, type] of Object.entries(columns)) {
			const field = entity.fields.find((f) => f.name === column && !f.retired);
			if (field?.type !== type) {
				throw new Error(
					`authorization requires ${table}.${column} of type ${type}`,
				);
			}
		}
	}
}

type CompileOptions = {
	rebuildBuiltin?: boolean;
	verify?: (bindings: Bindings) => Promise<void>;
};

export async function compileAuthorization(
	appDir: string,
	options: CompileOptions = {},
): Promise<void> {
	const cwd = join(appDir, "authorization");
	if (!await ifMissing(Deno.stat(join(cwd, "policy.cue")), null)) return;
	const { revisions, schemaBindings = {} }: {
		revisions: Record<string, Revision>;
		schemaBindings?: Bindings;
	} = JSON.parse(
		await command("cue", ["export", "policy.cue"], cwd),
	);
	const object = (v: unknown): v is Record<string, unknown> =>
		typeof v === "object" && v !== null && !Array.isArray(v);
	if (
		!object(schemaBindings) ||
		Object.values(schemaBindings).some((columns) =>
			!object(columns) ||
			Object.values(columns).some((type) => typeof type !== "string")
		)
	) {
		throw new Error(
			"authorization schemaBindings must map tables to column/type dictionaries",
		);
	}
	const pending: { file: string; content: string; existing: boolean }[] = [];

	for (const [name, revision] of Object.entries(revisions)) {
		if (
			!/^[a-z0-9_]+$/.test(name) || !/^\w[\w-]*\.rego$/.test(revision.module)
		) {
			throw new Error(
				`invalid policy revision ${name} or module ${revision.module}`,
			);
		}
		const filters = await compileFilters(cwd, revision);
		const file = join(cwd, name + ".json");
		const content = JSON.stringify(filters, null, 2) + "\n";
		const old = await ifMissing(Deno.readTextFile(file), null);
		if (old === content) continue;
		if (old !== null && !options.rebuildBuiltin) {
			const prior = JSON.parse(old);
			if (
				object(prior) &&
				Object.keys(prior).length === Object.keys(filters).length &&
				Object.entries(filters).every(([key, value]) => prior[key] === value)
			) continue;
			throw new Error(
				`compiled authorization revision ${name} differs from its installed artifact; add a new revision`,
			);
		}
		pending.push({ file, content, existing: old !== null });
	}
	// CUE eagerly opens @embed files, including a revision on its first build.
	// Make only complete candidates visible and undo new links if schema validation fails.
	const created: string[] = [];
	try {
		for (const { file, content, existing } of pending) {
			const tmp = await Deno.makeTempFile({ dir: cwd, prefix: ".predicates-" });
			try {
				await Deno.writeTextFile(tmp, content);
				if (existing) await Deno.rename(tmp, file);
				else {
					await Deno.link(tmp, file);
					created.push(file);
				}
			} finally {
				await ifMissing(Deno.remove(tmp), undefined);
			}
		}
		if (Object.keys(schemaBindings).length) {
			if (!options.verify) {
				throw new Error(
					"authorization schemaBindings require the app entity schema",
				);
			}
			await options.verify(schemaBindings);
		}
	} catch (error) {
		for (const path of created) await Deno.remove(path);
		throw error;
	}
}

// A policy and its bearer token must stay on loopback even on hosts with HTTP_PROXY.
async function localRequest(
	url: string,
	options: RequestOptions = {},
	body?: string,
) {
	const reply = Promise.withResolvers<IncomingMessage>();
	const req = request(url, { ...options, agent: false }, reply.resolve);
	req.once("error", reply.reject);
	req.end(body);
	const message = await reply.promise;
	const response = await text(message);
	if (message.statusCode !== 200) {
		throw new Error(`OPA HTTP ${message.statusCode}: ${response}`);
	}
	return response;
}

async function compileFilters(cwd: string, revision: Revision) {
	type Term = { type: string; value: string };
	const ast: {
		package: { path: Term[] };
		rules?: { head: { ref: Term[] } }[];
	} = JSON.parse(
		await output(
			opaCommand(cwd, ["parse", "--format=json", "./" + revision.module]),
			"opa parse",
		),
	);
	const namespace = ast.package.path.slice(1).map((t) => t.value);
	const rules = new Set(
		(ast.rules ?? []).filter(({ head }) =>
			head.ref.every((t, i) => t.type === (i === 0 ? "var" : "string"))
		).map(({ head }) =>
			[...namespace, ...head.ref.map((t) => t.value)].join("/")
		),
	);
	// Spawn OPA itself so terminating the child also releases the listener on Windows.
	const version = await output(
		opaCommand(cwd, ["eval", "--format=raw", "opa.runtime().version"]),
		"opa version",
	);
	const binary = await command("mise", [
		"which",
		"opa",
		"--tool",
		`http:opa.toml@${version}`,
	], cwd);
	const identity = crypto.randomUUID();
	const instance = crypto.randomUUID();
	const access = await Deno.makeTempFile({
		dir: cwd,
		prefix: ".opa-",
		suffix: ".rego",
	});
	try {
		await Deno.writeTextFile(
			access,
			`package system.authz
instance := "${instance}"
allow if { input.method == "GET"; input.path == ["v1", "data", "system", "authz", "instance"] }
allow if { input.identity == "${identity}"; input.method == "POST"; array.slice(input.path, 0, 2) == ["v1", "compile"] }
`,
		);
		const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
		const address = `127.0.0.1:${listener.addr.port}`;
		listener.close();
		const server = new Deno.Command(binary, {
			cwd,
			args: [
				"run",
				"--server",
				"--skip-version-check",
				"--log-level",
				"error",
				"--addr",
				address,
				"--authentication",
				"token",
				"--authorization",
				"basic",
				revision.module,
				"./" + basename(access),
			],
			stdout: "null",
			stderr: "inherit",
		}).spawn();
		let stopped = false;
		const exit = server.status.finally(() => {
			stopped = true;
		});
		const origin = "http://" + address;
		try {
			for (let i = 0;; i++) {
				if (stopped || i >= 500) {
					throw new Error(`OPA failed to start for ${revision.module}`);
				}
				let probe: string;
				try {
					probe = await localRequest(
						origin + "/v1/data/system/authz/instance",
						{ signal: AbortSignal.timeout(2000) },
					);
				} catch (error) {
					if (
						!(error instanceof Error && "code" in error &&
							error.code === "ECONNREFUSED")
					) throw error;
					await new Promise((resolve) => setTimeout(resolve, 10));
					continue;
				}
				if (JSON.parse(probe).result !== instance) {
					throw new Error("Unexpected OPA compiler instance");
				}
				break;
			}
			return await compilePredicates(origin, identity, revision, rules);
		} finally {
			if (!stopped) server.kill();
			await exit;
		}
	} finally {
		await Deno.remove(access);
	}
}

async function compilePredicates(
	origin: string,
	identity: string,
	revision: Revision,
	rules: Set<string>,
) {
	const predicates: Record<string, string> = {};
	for (
		const [key, filter] of Object.entries(revision.filters).sort((
			[a],
			[b],
		) => a < b ? -1 : a > b ? 1 : 0)
	) {
		if (!/^[a-zA-Z0-9_]+(?:\/[a-zA-Z0-9_]+)+$/.test(filter.rule)) {
			throw new Error(`invalid OPA rule ${filter.rule}`);
		}
		if (!rules.has(filter.rule)) {
			throw new Error(
				`${revision.module} does not define rule ${filter.rule}`,
			);
		}
		const response = await localRequest(
			origin + "/v1/compile/" + filter.rule,
			{
				method: "POST",
				headers: {
					Authorization: "Bearer " + identity,
					"Content-Type": "application/json",
					Accept: "application/vnd.opa.sql.postgresql+json",
				},
			},
			JSON.stringify({
				input: filter.input,
				options: {
					targetSQLTableMappings: { postgresql: filter.mappings },
				},
			}),
		);
		const answer = JSON.parse(response);
		if (!("result" in answer) && !("code" in answer)) {
			predicates[key] = "false";
			continue;
		}
		if (
			!answer.result || typeof answer.result !== "object" ||
			Array.isArray(answer.result)
		) throw new Error(`${revision.module} ${key}: ${response}`);
		const { query } = answer.result;
		if (query === undefined && Object.keys(answer.result).length === 0) {
			predicates[key] = "false";
		} else if (query === "") predicates[key] = "true";
		else if (typeof query === "string" && query.startsWith("WHERE ")) {
			predicates[key] = query.slice(6);
		} else {
			throw new Error(
				`unexpected OPA SQL response for ${key}: ${response}`,
			);
		}
	}
	return predicates;
}
