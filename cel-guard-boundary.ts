import { CelUnsupported, type Expr, type ParsedExpr } from "./cel-emit.ts";
import { evaluateRowGuard } from "./cel-cases.ts";

type Model = { status: "sat" | "unsat" | "unknown"; values: Map<string, boolean | bigint> };
type Solve = (script: string, symbols: Map<string, "Int">) => Promise<Model>;

const comparisons = new Map([["_<_", "<"], ["_<=_", "<="], ["_>_", ">"], ["_>=_", ">="], ["_==_", "="], [
	"_!=_",
	"distinct",
]]);
const integer = (value: bigint) => value < 0n ? `(- ${-value})` : String(value);

/** Solve one int32 event field against the concrete row reached by a command prefix. */
export async function guardBoundary(
	ir: ParsedExpr,
	row: Record<string, number>,
	field: string,
	direction: 1 | -1,
	solve: Solve,
): Promise<{ accepted: number; rejected: number } | null> {
	if (Object.hasOwn(row, field)) throw Error(`event field shadows reached row: ${field}`);
	if (direction !== 1 && direction !== -1) throw Error("boundary direction must be +1 or -1");
	function operand(e: Expr): string {
		const c = e.constExpr?.int64Value;
		if (c !== undefined) return integer(BigInt(c));
		const s = e.selectExpr;
		if (s && !s.testOnly && s.operand.identExpr?.name === "this") {
			if (s.field === field) return "x";
			if (!Object.hasOwn(row, s.field)) throw Error(`missing reached row field: ${s.field}`);
			const value = row[s.field];
			if (!Number.isInteger(value) || value < -2147483648 || value > 2147483647) {
				throw Error(`expected int32 row field: ${s.field}`);
			}
			return integer(BigInt(value));
		}
		throw new CelUnsupported("guard boundary requires int32 fields or signed integer literals");
	}
	function predicate(e: Expr): string {
		const c = e.callExpr;
		if (!c?.target && c?.args?.length === 2) {
			const [a, b] = c.args;
			if (c.function === "_&&_" || c.function === "_||_") {
				return `(${c.function === "_&&_" ? "and" : "or"} ${predicate(a)} ${predicate(b)})`;
			}
			const op = comparisons.get(c.function);
			if (op) return `(${op} ${operand(a)} ${operand(b)})`;
		}
		throw new CelUnsupported("guard boundary requires comparisons joined by && or ||");
	}
	const pair = await solveAdjacent(predicate(ir.expr), direction, -2147483648, 2147483647, solve);
	if (!pair) return null;
	const columns = Object.fromEntries([...Object.keys(row), field].map((name) => [name, "int32"]));
	for (const [verdict, payload] of Object.entries(pair)) {
		if (evaluateRowGuard(ir, { ...row, [field]: payload }, columns) !== (verdict === "accepted")) {
			throw Error(`CEL disagrees with Z3 for ${verdict}=${payload}`);
		}
	}
	return pair;
}

export async function solveAdjacent(
	predicate: string,
	direction: 1 | -1,
	min: number,
	max: number,
	solve: Solve,
) {
	const script = `(set-logic QF_LIA)
(define-fun guard ((x Int)) Bool ${predicate})
(declare-const accepted Int)
(declare-const rejected Int)
(assert (<= ${integer(BigInt(min))} accepted ${integer(BigInt(max))}))
(assert (<= ${integer(BigInt(min))} rejected ${integer(BigInt(max))}))
(assert (= rejected (+ accepted ${integer(BigInt(direction))})))
(assert (guard accepted))
(assert (not (guard rejected)))`;
	const model = await solve(script, new Map([["accepted", "Int"], ["rejected", "Int"]]));
	if (model.status === "unsat") return null;
	if (model.status !== "sat") throw Error("Z3 could not decide the guard boundary");
	function witness(name: string): number {
		const value = model.values.get(name);
		if (typeof value !== "bigint" || value < BigInt(min) || value > BigInt(max)) {
			throw Error(`invalid int32 model for ${name}`);
		}
		return Number(value);
	}
	const accepted = witness("accepted"), rejected = witness("rejected");
	if (rejected !== accepted + direction) throw Error("Z3 boundary witnesses must be adjacent");
	return { accepted, rejected };
}
