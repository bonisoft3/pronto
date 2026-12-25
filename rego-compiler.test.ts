import {
	assertEquals,
	assertRejects,
	assertThrows,
} from "jsr:@std/assert@1.0.11";
import { join } from "node:path";
import { compileAuthorization, verifyAuthorization } from "./rego.ts";
import type { Entity } from "./ir-render.ts";

Deno.test("failed compilation or schema verification leaves versioned predicates intact", async () => {
	const root = await Deno.makeTempDir();
	const directory = join(root, "authorization");
	await Deno.mkdir(directory);
	const config = join(directory, "policy.cue");
	const artifact = join(directory, "one.json");
	const source =
		'package app\nrevisions: one: {module: "rules.rego", filters: test: {rule: "app/allow", mappings: {}, input: {enabled: false}}}\n';
	try {
		await Deno.writeTextFile(
			join(directory, "rules.rego"),
			"package app\nimport rego.v1\nallow if input.enabled\n",
		);
		await Deno.writeTextFile(config, source.replace("app/allow", "app/typo"));
		await assertRejects(
			() => compileAuthorization(root),
			Error,
			"does not define rule",
		);
		await Deno.writeTextFile(
			config,
			source + 'schemaBindings: {missing: {id: "uuid"}}',
		);
		await assertRejects(
			() =>
				compileAuthorization(root, {
					verify: async (bindings) => verifyAuthorization(bindings, {}),
				}),
			Error,
			"unknown table",
		);
		await assertRejects(() => Deno.stat(artifact), Deno.errors.NotFound);
		await Deno.writeTextFile(config, source);
		await compileAuthorization(root);
		const original = await Deno.readTextFile(artifact);
		assertEquals(JSON.parse(original), { test: "false" });
		await Deno.writeTextFile(
			config,
			source.replace("enabled: false", "enabled: true"),
		);
		await assertRejects(
			() => compileAuthorization(root),
			Error,
			"add a new revision",
		);
		assertEquals(await Deno.readTextFile(artifact), original);
		await Deno.writeTextFile(config, source + "schemaBindings: {missing: []}");
		await assertRejects(
			() => compileAuthorization(root),
			Error,
			"schemaBindings",
		);
		for (const durability of ["tab", "device"]) {
			assertThrows(
				() =>
					verifyAuthorization({ client: {} }, {
						Client: { table: "client", durability } as Entity,
					}),
				Error,
				"unknown table",
			);
		}
	} finally {
		await Deno.remove(root, { recursive: true });
	}
});

Deno.test("reach accepts row-local filters and refuses request-dependent SQL", async () => {
	const cwd = import.meta.dirname!;
	const compile = (filter: string) =>
		new Deno.Command("cue", {
			cwd,
			args: [
				"export",
				"rego-reach.cue",
				"-e",
				`(#RegoReachPolicy & {table: "doc", members: "members", grants: [{folder: "folder_id", group: "team", filter: ${JSON.stringify(filter)}}]}).sql`,
				"--out",
				"text",
			],
		}).output();
	const valid = await compile("resource.published_at IS NOT NULL");
	if (!valid.success) throw Error(new TextDecoder().decode(valid.stderr));
	const sql = new TextDecoder().decode(valid.stdout);
	assertEquals(sql.includes("public.pronto_doc_groups(doc)"), true);
	assertEquals(sql.includes("public.pronto_doc_groups(NEW)"), true);
	const invalid = await compile("resource.owner = pronto_actor.id");
	assertEquals(invalid.success, false);
	assertEquals(new TextDecoder().decode(invalid.stderr).includes("resource.owner = pronto_actor.id"), true);
});
