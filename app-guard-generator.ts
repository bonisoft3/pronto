import { parseCel } from "./cel.ts";
import { evaluateRowGuard } from "./cel-cases.ts";
import { guardBoundary, solveAdjacent } from "./cel-guard-boundary.ts";

type Guard = {
	cel: string;
	field: string;
	direction: 1 | -1;
	payload?: Record<string, unknown>;
	values?: string[];
};
type Solve = Parameters<typeof guardBoundary>[4];
type Pair = { accepted: number | string; rejected: number | string };
export async function generateGuard(
	guard: Guard,
	reached: unknown,
	solve: Solve,
	recorded?: Pair,
): Promise<Pair | null> {
	if (typeof reached === "string") reached = JSON.parse(reached);
	if (!reached || typeof reached !== "object" || Array.isArray(reached)) {
		throw Error("guard needs a reached row");
	}
	const ir = parseCel(guard.cel);
	const row = Object.fromEntries(
		Object.entries({ ...reached, ...guard.payload }).filter(([name]) => name !== guard.field),
	);
	const columns = Object.fromEntries(
		Object.entries(row).filter(([, v]) => Number.isInteger(v)).map(([name]) => [name, "int32"]),
	);
	const test = (v: string | number) =>
		evaluateRowGuard(ir, { ...row, [guard.field]: v }, {
			...columns,
			[guard.field]: typeof v === "number" ? "int32" : "string",
		});
	const values = guard.values;
	if (
		values &&
		(values.length < 2 || values.some((v) => typeof v !== "string") || new Set(values).size !== values.length)
	) {
		throw Error("finite guard domain needs distinct strings");
	}
	let pair = recorded;
	if (!pair && values) {
		const terms = values.flatMap((v, i) => test(v) ? [`(= x ${i})`] : []);
		const indices = await solveAdjacent(
			terms.length ? `(or ${terms.join(" ")})` : "false",
			guard.direction,
			0,
			values.length - 1,
			solve,
		);
		if (!indices) return null;
		pair = { accepted: values[indices.accepted], rejected: values[indices.rejected] };
	} else if (!pair) {
		const ints = Object.fromEntries(
			Object.entries(row).filter((entry): entry is [string, number] => typeof entry[1] === "number"),
		);
		pair = await guardBoundary(ir, ints, guard.field, guard.direction, solve) ?? undefined;
	}
	if (!pair) return null;
	function position(value: number | string) {
		if (values && typeof value === "string" && values.includes(value)) return values.indexOf(value);
		if (
			!values && typeof value === "number" && Number.isInteger(value) && value >= -2147483648 &&
			value <= 2147483647
		) return value;
		throw Error(`guard witness outside domain: ${value}`);
	}
	if (
		position(pair.rejected) !== position(pair.accepted) + guard.direction || !test(pair.accepted) ||
		test(pair.rejected)
	) {
		throw Error("boundary witnesses disagree with the declared CEL");
	}
	return pair;
}
