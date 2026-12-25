import { join } from "node:path";
const text = { type: "string", maxLength: 256 };
const integer = { type: "integer", min: -2147483648, max: 2147483647 };
const option = {
	type: "object",
	fields: {
		id: text,
		owner: text,
		label: text,
		disabled: { type: "boolean" },
		order: integer,
	},
};
const grouped = {
	type: "object",
	fields: { ...option.fields, group: text, groupOrder: integer },
};
const array = (items: unknown) => ({ type: "array", maxItems: 100, items });
const field = (name: string, type = "string", shape?: unknown) => ({
	name,
	type,
	...(name === "id" ? { pk: true } : {}),
	...(shape ? { shape } : {}),
});
export async function interactionSchema(
	appDir: string,
	declarations: Record<string, any>,
	entities: Record<string, any>,
) {
	let previous = "";
	try {
		previous = await Deno.readTextFile(
			join(appDir, "program_interactions.cue"),
		);
	} catch (error) {
		if (!(error instanceof Deno.errors.NotFound)) throw error;
	}
	const generatedTables = new Set(
		[...previous.matchAll(/table:\s*"([^"]+)"/g)].map((match) => match[1]),
	);
	const sourceTables = new Set(
		Object.values(declarations).flatMap(
			(
				spec,
			) => [
				...(spec.options ? [spec.options.table] : []),
				...(spec.query ? [spec.query.table] : []),
				...((spec.input ?? spec.output)
					? [(spec.input ?? spec.output).table]
					: []),
			],
		),
	);
	const ownedTables = new Set<string>();
	const owned: any[] = [];
	const add = (
		table: string,
		fallback: string,
		fields: any[],
		seed?: any[],
	) => {
		const found = Object.entries(entities).find(([, entity]) =>
			entity.table === table
		);
		if (
			sourceTables.has(table) || ownedTables.has(table) ||
			(found && !generatedTables.has(table))
		) {
			throw new Error(
				`component internal table ${table} collides with another declaration or app-owned entity`,
			);
		}
		ownedTables.add(table);
		const [name, prior] = found ?? [fallback, undefined];
		const next = fields.map((field) => ({
			...field,
			...(prior?.fields.find((old: any) => old.name === field.name)?.ordinal
				? {
					ordinal:
						prior.fields.find((old: any) => old.name === field.name).ordinal,
				}
				: {}),
		}));
		for (const old of prior?.fields ?? []) {
			if (!fields.some((field) => field.name === old.name)) {
				next.push({
					name: old.name,
					type: old.type,
					ordinal: old.ordinal,
					retired: true,
				});
			}
		}
		owned.push({ name, id: prior?.id, table, fields: next, seed });
	};
	for (const [name, spec] of Object.entries(declarations)) {
		if ((spec.kind === "basecoat-control" && !spec.output) || (spec.kind === "sdk-control" && spec.bindingMode === "none") || (spec.kind === "sdk-combobox" && spec.repeated !== undefined)) {
			if (spec.input || spec.output || spec.state) {
				throw Error(`interaction ${name} cannot bind stateless control data`);
			}
			continue;
		}
		const stem = "Interaction" +
			name.split(/[_-]/).map((part) => part[0].toUpperCase() + part.slice(1))
				.join("");
		const source = Object.values(entities).find((entity) =>
			entity.table === spec.options?.table
		);
		const binding = spec.input ?? spec.output;
		const output = Object.values(entities).find((entity) =>
			entity.table === binding.table
		);
		if (
			(!source && !(["sdk-calendar", "sdk-control", "basecoat-control"].includes(spec.kind))) ||
			!output
		) {
			throw new Error(
				`interaction ${name} must bind declared option and output entities`,
			);
		}
		const queryEntity = spec.query
			? Object.values(entities).find((entity) =>
				entity.table === spec.query.table
			)
			: undefined;
		if (spec.query && !queryEntity) {
			throw new Error(
				`interaction ${name} must bind declared query entity`,
			);
		}
		const initial = output.seed?.find((row: any) => row.id === binding.id)
			?.[binding.field];
		if (
			initial === undefined &&
			(spec.kind !== "sdk-combobox" || output.durability === "tab")
		) {
			throw new Error(`interaction ${name} output needs its initial seed row`);
		}
		if (spec.query && queryEntity.durability === "tab") {
			const queryInitial = queryEntity.seed?.find((row: any) =>
				row.id === spec.query.id
			)?.[spec.query.field];
			if (queryInitial === undefined) {
				throw new Error(`interaction ${name} query needs its initial seed row`);
			}
		}
		if (spec.kind === "basecoat-control" && (output.durability !== "tab" || binding.field === "id" || !output.fields.some((f:any)=>f.name===binding.field && f.type==="string"))) {
			throw Error("Bound Basecoat control needs a non-key string field on a tab row");
		}
		if (spec.kind === "sdk-control" && spec.input) continue;
		if (
			spec.kind === "token-editor" || spec.kind === "sdk-combobox" ||
			spec.kind === "sdk-calendar" || spec.kind === "sdk-control" || spec.kind === "basecoat-control"
		) {
			add(spec.state.table, `${stem}State`, [field("id"), field("phase")], [{
				id: spec.state.id,
				phase: "ready",
			}]);
		} else if (spec.kind === "combobox") {
			add(spec.state.table, `${stem}State`, [
				field("id"),
				field("phase"),
				field("draft"),
				field("active"),
				field("choice"),
				field("choiceKey"),
				field("candidateDraft"),
				field("activeDom"),
				field("expanded", "bool"),
				field("empty", "bool"),
				field("all", "json", array(option)),
				field("candidates", "json", array(option)),
				field("enabled", "json", array(option)),
				field("writes", "int32"),
			], [{
				id: spec.state.id,
				phase: "closed",
				draft: source.seed.find((row: any) =>
					row.owner === spec.state.id && row.id === initial
				)?.label ?? "",
				active: "",
				choice: "",
				choiceKey: "",
				candidateDraft: "",
				activeDom: "",
				expanded: false,
				empty: false,
				all: [],
				candidates: [],
				enabled: [],
				writes: 0,
			}]);
			add(spec.views.options, `${stem}Options`, [
				field("id"),
				field("owner"),
				field("label"),
				field("disabled", "bool"),
				field("order", "int32"),
				field("active", "bool"),
				field("selected", "bool"),
			]);
		} else {
			add(spec.state.table, `${stem}State`, [
				field("id"),
				field("phase"),
				field("active"),
				field("anchor"),
				field("current"),
				field("activeDom"),
				field("selected", "json", array(text)),
				field("all", "json", array(grouped)),
				field("writes", "int32"),
			], [{
				id: spec.state.id,
				phase: "ready",
				active: "",
				anchor: "",
				current: "",
				activeDom: "",
				selected: [],
				all: [],
				writes: 0,
			}]);
			for (const [index, table] of Object.keys(spec.views.groups).entries()) {
				add(table, `${stem}Group${index}`, [
					field("id"),
					field("owner"),
					field("label"),
					field("disabled", "bool"),
					field("order", "int32"),
					field("selected", "bool"),
					field("group"),
					field("active", "bool"),
					field("groupOrder", "int32"),
				]);
			}
			add(spec.views.chips, `${stem}Chips`, [field("id"), field("label")]);
		}
	}
	// Generated tables also participate in Pronto's append-only identity history.
	for (const [name, entity] of Object.entries(entities)) {
		if (entity.id && generatedTables.has(entity.table) && !ownedTables.has(entity.table)) {
			add(entity.table, name, [field("id")], []);
		}
	}
	if (!owned.length) {
		if (previous) await Deno.remove(join(appDir, "program_interactions.cue"));
		return;
	}
	const program = await Deno.readTextFile(join(appDir, "program.cue"));
	const importPath = /"([^"\n]*\/pronto)"/.exec(program)?.[1];
	if (!importPath) {
		throw new Error("component schema needs the app Pronto import");
	}
	const lines = [
		`// Generated component state and read-only projections; declarations live in code.surface.interactions.`,
		`package ${/package\s+(\w+)/.exec(program)![1]}`,
		...(owned.some((entity) => entity.fields.some((field: any) => field.shape))
			? [`import pronto ${JSON.stringify(importPath)}`]
			: []),
		`code: state: entities: {`,
	];
	for (const entity of owned) {
		lines.push(
			`\t${entity.name}: {`,
			...(entity.id ? [`\t\tid: ${JSON.stringify(entity.id)}`] : []),
			`\t\ttable: ${JSON.stringify(entity.table)}`,
			`\t\tdurability: "tab"`,
			`\t\tfields: [`,
		);
		for (const f of entity.fields) {
			const { shape, ordinal, ...rest } = f;
			const entries = [
				...(ordinal ? [`ordinal: ${ordinal}`] : []),
				...Object.entries(rest).map(([key, value]) =>
					`${key}: ${JSON.stringify(value)}`
				),
				...(shape
					? [`cel: (pronto.#ShapeCel & {shape: ${JSON.stringify(shape)}}).out`]
					: []),
			];
			lines.push(`\t\t\t{${entries.join(", ")}},`);
		}
		lines.push(
			"\t\t]",
			...(entity.seed ? [`\t\tseed: ${JSON.stringify(entity.seed)}`] : []),
			"\t}",
		);
	}
	lines.push("}");
	await Deno.writeTextFile(
		join(appDir, "program_interactions.cue"),
		lines.join("\n") + "\n",
	);
}
