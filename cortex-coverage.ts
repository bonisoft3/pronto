import { isSharedInputs, verification } from "./verification-files.ts";
import {
	compileCortexInputSql,
	compileCortexSql,
	installCortexTraceSql,
	type CortexInputDefinition,
	type CortexSqlRecipe,
} from "./cortex-machine.ts";

type Machine = {
	name: string;
	entity: string;
	field: string;
	cortex?: unknown;
};
type CheckInputs = {
	machines: Record<string, Machine>;
	entities: Record<string, { server?: boolean; table?: string; fields: { name: string; pk?: boolean }[] }>;
	effects: unknown;
};
export type CortexTraceIdentity = {
	machine: string;
	table: string;
	field: string;
	state: string;
	event: string;
	branch: number;
	key: string;
	index: number;
	to: string;
};
export type CortexCoverageSql = {
	sql: string;
	productionSql: string;
	traces: CortexTraceIdentity[];
	cells: CortexInputDefinition[];
	compatibility: string;
};

/** Evaluates `expression` in the pronto package with `input` bound to `_input`,
 * handed to cue as a file on stdin: an argument carrying a program's entities,
 * effects and machines exceeds Linux's per-argument limit. */
async function cue<T>(cwd: string, input: unknown, expression: string): Promise<T> {
	const child = new Deno.Command("cue", {
		args: ["export", ".", "-", "-e", expression, "--out", "json"],
		cwd,
		stdin: "piped",
		stdout: "piped",
		stderr: "piped",
	}).spawn();
	const writer = child.stdin.getWriter();
	await writer.write(
		new TextEncoder().encode(`package pronto\n_input: ${JSON.stringify(input)}\n`),
	);
	await writer.close();
	const result = await child.output();
	if (!result.success) throw Error(new TextDecoder().decode(result.stderr));
	return JSON.parse(new TextDecoder().decode(result.stdout));
}

function recipes(sql: string): CortexSqlRecipe[] {
	const out: CortexSqlRecipe[] = [];
	for (
		const match of sql.matchAll(
			/^[\t ]*@PRONTO_XSTATE('+)([A-Za-z0-9+/=]+)\1$/gm,
		)
	) {
		out.push(
			JSON.parse(
				new TextDecoder().decode(
					Uint8Array.from(atob(match[2]), (c) => c.charCodeAt(0)),
				),
			),
		);
	}
	return out;
}

function traceIdentity(
	machine: Machine,
	table: string,
	recipe: CortexSqlRecipe,
): CortexTraceIdentity[] {
	const branches = new Map<string, number>();
	return recipe.transitions.map((transition) => {
		const branch = branches.get(transition.event) ?? 0;
		branches.set(transition.event, branch + 1);
		if (transition.key === undefined || transition.index === undefined) {
			throw Error(
				`Cortex recipe lacks arrow identity: ${machine.name}:${recipe.state}:${transition.event}[${branch}]`,
			);
		}
		return {
			machine: machine.name,
			table,
			field: machine.field,
			state: recipe.state,
			event: transition.event,
			branch,
			key: transition.key,
			index: transition.index,
			to: transition.target ?? recipe.state,
		};
	});
}

async function cortexSources(app: string, pronto: string) {
	const input = JSON.parse(
		await Deno.readTextFile(`${app}/.pronto/check-inputs.json`),
	) as CheckInputs & { version?: number };
	if (isSharedInputs(input)) {
		input.machines = await (await verification(app)).rows();
	} else if (input?.version !== 1 || !input.machines || typeof input.machines !== "object" || Array.isArray(input.machines)) {
		throw Error("invalid checker inputs; regenerate the application");
	}
	if (!Object.hasOwn(input, "effects")) {
		throw Error(
			"Cortex coverage requires effects in .pronto/check-inputs.json",
		);
	}
	const machines = Object.values(input.machines).filter((machine) =>
		machine.cortex && input.entities[machine.entity]?.server
	);
	const sources = machines.length
		? await cue<string[]>(
			pronto,
			{ entities: input.entities, effects: input.effects, machines },
			"[for m in _input.machines {(#mechaMachineSql & {machine: m, entities: _input.entities, effects: _input.effects, runtime: false}).out}]",
		)
		: [];
	return { sources, machines, input };
}

/** Instrument the released function only when its migrated body still matches the compiler. */
export async function emitCortexCommandTracing(app: string, pronto: string) {
	const { sources, machines, input } = await cortexSources(app, pronto);
	const functions = machines.map((machine, i) => {
		const table = input.entities[machine.entity].table ?? machine.entity;
		const name = `trg_${table}_${machine.field}_machine`;
		const prefix = `CREATE OR REPLACE FUNCTION "${name}"() RETURNS trigger\n`;
		const start = sources[i].indexOf(prefix);
		const body = sources[i].indexOf(" AS $$\n", start);
		const end = sources[i].indexOf("\nEND $$;", body);
		if (start < 0 || body < 0 || end < 0) {
			throw Error(`cannot locate emitted Cortex trigger ${name}`);
		}
		const source = sources[i].slice(body + " AS $$".length, end + "\nEND ".length);
		return {
			machine: machine.name, table, name,
			body: compileCortexSql(source),
			tracedBody: compileCortexSql(source, { trace: true, traceKey: input.entities[machine.entity].fields.find(f => f.pk)?.name }),
		};
	});
	return { schema: installCortexTraceSql(), functions };
}

// Reinstalls an already-migrated app's Cortex row triggers with test tracing.
export async function emitCortexCoverageSql(app: string, pronto: string): Promise<CortexCoverageSql> {
	const { sources, machines, input } = await cortexSources(app, pronto);
	const traced: string[] = [],
		production: string[] = [],
		traces: CortexTraceIdentity[] = [],
		cells: CortexInputDefinition[] = [],
		compatibility: string[] = [];
	for (const [index, machine] of machines.entries()) {
		const source = sources[index];
		production.push(compileCortexSql(source));
		const compiled = compileCortexInputSql(source, {
			namespace: machine.name,
			trace: true,
		});
		traced.push(compiled.sql);
		cells.push(...compiled.cells);
		compatibility.push(compiled.compatibility);
		traces.push(
			...recipes(source).flatMap((recipe) =>
				traceIdentity(
					machine,
					input.entities[machine.entity].table ?? machine.entity,
					recipe,
				)
			),
		);
	}
	return {
		sql: traced.join("\n\n"),
		productionSql: production.join("\n\n"),
		traces,
		cells,
		compatibility: compatibility.join("\n\n"),
	};
}
