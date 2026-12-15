// What a `cel:` rule must admit and refuse: the examples stated beside it, and
// the boundary cases minted for a new one.
//
// A rule cannot be its own oracle. Cases derived from the rule on every run
// follow the rule wherever an edit takes it, so a weakened `>=` derives cases
// that pass the weakened rule. Cases are therefore derived ONCE, when the
// field or entity is minted (identity.ts), and written beside the rule as
// `admits` and `refuses`; from then on they are the author's, and generate
// holds the rule to them on every run. The argument is
// docs/types-and-identity.md#examples.
//
// Both halves read the IR in .pronto/cel.json, never the source: evaluation
// is @bufbuild/cel's, the parser's own evaluator.

import { celEnv, plan } from "npm:@bufbuild/cel@0.5.0";
import { strings } from "npm:@bufbuild/cel@0.5.0/ext";
import { fromJson } from "npm:@bufbuild/protobuf@2.14.1";
import { ParsedExprSchema } from "npm:@bufbuild/cel-spec@0.5.0/cel/expr/syntax_pb.js";
import type { Expr, ParsedExpr } from "./cel-emit.ts";
import { quoteKey } from "./cue.ts";

/** Column name to type, for the entity a rule is stated on. */
export type Columns = Record<string, string>;

/** Where a rule is stated and what is stated beside it. `col` is the column a
 * field-level `this` stands for, null for an entity's invariant. */
export type CaseSite = {
  where: string;
  cel: string;
  col: string | null;
  admits?: unknown[];
  refuses?: unknown[];
};

const INTEGER = new Set(["int32", "int64", "int", "bigint"]);
// A length case longer than this is no example a person reads.
const LONGEST = 1n << 20n;
const env = celEnv({ funcs: strings });

/** An example the rule cannot judge: not a row where one is read, or a value
 * the rule evaluates to an error on. */
class Unjudged extends Error {}

/** A JSON value as CEL is handed it: an integer column's value as an int, a
 * record as a map. A json column is not read as a type, so its numbers stay
 * doubles, as the runtime holds them. */
function bind(value: unknown, type: string | undefined): unknown {
  if (type !== undefined && INTEGER.has(type) && (Number.isInteger(value) || (typeof value === "string" && /^-?\d+$/.test(value)))) {
    return BigInt(value as number | string);
  }
  if (Array.isArray(value)) return value.map((v) => bind(v, undefined));
  if (value !== null && typeof value === "object") return new Map(Object.entries(value).map(([k, v]) => [k, bind(v, undefined)]));
  return value;
}

function binding(value: unknown, col: string | null, columns: Columns): unknown {
  if (col !== null) return bind(value, columns[col]);
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Unjudged("is not a row, which an invariant reads");
  return new Map(Object.entries(value).map(([k, v]) => [k, bind(v, columns[k])]));
}

function evaluator(expr: Expr): (v: unknown) => unknown {
  const run = plan(env, fromJson(ParsedExprSchema, { expr } as never));
  return (v) => run({ this: v } as never);
}

/** The rule as a predicate over a bound value; anything but a bool is Unjudged. */
function predicate(expr: Expr): (v: unknown) => boolean {
  const run = evaluator(expr);
  return (v) => {
    const out = run(v);
    if (typeof out !== "boolean") throw new Unjudged(`evaluates to ${String((out as { message?: string })?.message ?? out)}`);
    return out;
  };
}

export function evaluateRowGuard(ir: ParsedExpr, row: Record<string, unknown>, columns: Columns): boolean {
  return predicate(ir.expr)(binding(row, null, columns));
}

/** Top-level `&&` operands, left to right. */
function conjuncts(e: Expr): Expr[] {
  const c = e.callExpr;
  return c?.function === "_&&_" && c.args?.length === 2 ? [...conjuncts(c.args[0]), ...conjuncts(c.args[1])] : [e];
}

/** The source of each top-level `&&` operand, for messages: the IR carries no
 * source positions. */
export function splitAnd(src: string): string[] {
  const out: string[] = [];
  let depth = 0, quote = "", start = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (quote !== "") {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"') quote = ch;
    else if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
    else if (depth === 0 && src.startsWith("&&", i)) {
      out.push(src.slice(start, i).trim());
      start = i + 2;
      i++;
    }
  }
  out.push(src.slice(start).trim());
  return out;
}

const FLIP: Record<string, string> = { "_<_": "_>_", "_<=_": "_>=_", "_>_": "_<_", "_>=_": "_<=_" };

/** Where a comparison `x OP k` turns: the value just inside it and the one
 * just outside, over the integers. */
function edge(op: string, k: bigint): { inner: bigint; outer: bigint } {
  switch (op) {
    case "_>=_": return { inner: k, outer: k - 1n };
    case "_>_": return { inner: k + 1n, outer: k };
    case "_<=_": return { inner: k, outer: k + 1n };
    default: return { inner: k - 1n, outer: k };
  }
}

/** What a boundary atom compares: a number, a length, or one column against
 * another (`a OP b`, read as `a - b OP 0`). `col` is null for the field's own
 * value. */
type Subject = { kind: "num" | "size"; col: string | null } | { kind: "pair"; a: string; b: string };
/** `at` reads what the atom compares off a bound example, as the rule does. */
type Atom = { subject: Subject; inner: bigint; outer: bigint; at: (v: unknown) => bigint | null };

const int = (e: Expr) => {
  const run = evaluator(e);
  return (v: unknown) => {
    const out = run(v);
    return typeof out === "bigint" ? out : null;
  };
};

function integral(e: Expr): bigint | null {
  const c = e.constExpr;
  if (c?.int64Value !== undefined) return BigInt(c.int64Value);
  if (c?.uint64Value !== undefined) return BigInt(c.uint64Value);
  if (c?.doubleValue !== undefined && Number.isInteger(c.doubleValue)) return BigInt(c.doubleValue);
  return null;
}

/** The column `e` reads under the rule's convention: `this` under the field
 * convention, `this.c` under the row's. */
function column(e: Expr, col: string | null): { col: string | null } | null {
  if (col !== null) return e.identExpr?.name === "this" ? { col: null } : null;
  const s = e.selectExpr;
  return s !== undefined && !s.testOnly && s.operand.identExpr?.name === "this" ? { col: s.field } : null;
}

function subject(e: Expr, col: string | null, columns: Columns): Subject | null {
  const typeOf = (c: string | null) => columns[c ?? col!];
  const direct = column(e, col);
  if (direct !== null) return INTEGER.has(typeOf(direct.col)) ? { kind: "num", col: direct.col } : null;
  const c = e.callExpr;
  if (c?.function !== "size") return null;
  let of = c.target ?? (c.args?.length === 1 ? c.args[0] : undefined);
  // A case has nothing to trim, so its trimmed length is its length.
  if (of?.callExpr?.function === "trim" && of.callExpr.target !== undefined && (of.callExpr.args ?? []).length === 0) of = of.callExpr.target;
  const read = of === undefined ? null : column(of, col);
  return read !== null && typeOf(read.col) === "string" ? { kind: "size", col: read.col } : null;
}

/** A top-level conjunct that is a comparison against an integer, or one
 * integer column against another, as an atom; anything else is null. */
function atom(e: Expr, col: string | null, columns: Columns): Atom | null {
  const c = e.callExpr;
  if (c === undefined || FLIP[c.function] === undefined || c.args?.length !== 2) return null;
  const [l, r] = c.args;
  if (col === null) {
    const a = column(l, null), b = column(r, null);
    if (a !== null && b !== null && INTEGER.has(columns[a.col!]) && INTEGER.has(columns[b.col!]) && a.col !== b.col) {
      const [x, y] = [int(l), int(r)];
      const at = (v: unknown) => {
        const [p, q] = [x(v), y(v)];
        return p === null || q === null ? null : p - q;
      };
      return { subject: { kind: "pair", a: a.col!, b: b.col! }, ...edge(c.function, 0n), at };
    }
  }
  for (const [x, k, op] of [[l, r, c.function], [r, l, FLIP[c.function]]] as const) {
    const n = integral(k);
    const s = n === null ? null : subject(x, col, columns);
    if (s !== null) return { subject: s, ...edge(op, n!), at: int(x) };
  }
  return null;
}

/** Whether an expression compares anything: a rule that does has a boundary. */
function compares(e: unknown): boolean {
  if (Array.isArray(e)) return e.some(compares);
  if (e === null || typeof e !== "object") return false;
  const fn = (e as Expr).callExpr?.function;
  return (fn !== undefined && FLIP[fn] !== undefined) || Object.values(e).some(compares);
}

/** An atom's two sides as values of the column(s) it reads. */
function realize(s: Subject, n: bigint): Record<string, unknown> | unknown {
  if (s.kind === "pair") return { [s.a]: Number(n), [s.b]: 0 };
  const v = s.kind === "size" ? "a".repeat(Number(n)) : Number(n);
  return s.col === null ? v : { [s.col]: v };
}

type Judged = { rule: (v: unknown) => boolean; parts: { src: string; holds: (v: unknown) => boolean; atom: Atom | null }[] };

function judged(ir: ParsedExpr, cel: string, col: string | null, columns: Columns): Judged {
  const exprs = conjuncts(ir.expr);
  const texts = splitAnd(cel);
  return {
    rule: predicate(ir.expr),
    parts: exprs.map((e, i) => ({
      src: texts.length === exprs.length ? texts[i] : `conjunct ${i + 1}`,
      holds: predicate(e),
      atom: atom(e, col, columns),
    })),
  };
}

/** The boundary cases of a rule that has one and states it as a conjunction
 * of comparisons over integers and lengths (with any other conjunct the cases
 * happen to meet): for each comparison, the value at its edge admitted and the
 * value just past it refused, the refusal breaking that comparison alone.
 * Null where the rule has no boundary or no case is derivable, which is the
 * author's to state (docs/types-and-identity.md#examples). */
export function deriveCases(ir: ParsedExpr, cel: string, col: string | null, columns: Columns): { admits: unknown[]; refuses: unknown[] } | null {
  if (!compares(ir.expr)) return null;
  const j = judged(ir, cel, col, columns);
  const atoms = j.parts.map((p) => p.atom);
  // Every comparison must be a conjunct this reading turns into an edge;
  // one inside a disjunction or a call is the author's.
  if (j.parts.some((p, i) => atoms[i] === null && compares(conjuncts(ir.expr)[i]))) return null;
  const live = atoms.filter((a): a is Atom => a !== null);
  // A length below zero is no value: the comparison cannot be met (or refused).
  if (live.some((a) => a.subject.kind === "size" && (a.inner < 0n || a.outer > LONGEST))) return null;
  const cols = (s: Subject) => s.kind === "pair" ? [s.a, s.b] : [s.col ?? ""];
  let admits: unknown[];
  let refuses: { value: unknown; part: number }[];
  if (col !== null) {
    admits = live.map((a) => realize(a.subject, a.inner));
    refuses = live.flatMap((a) => a.subject.kind === "size" && a.outer < 0n ? [] : [{ value: realize(a.subject, a.outer), part: atoms.indexOf(a) }]);
  } else {
    // One row meets every edge at once, so the atoms must read disjoint columns.
    const read = live.flatMap((a) => cols(a.subject));
    if (new Set(read).size !== read.length) return null;
    const base = Object.assign({}, ...live.map((a) => realize(a.subject, a.inner)));
    admits = [base];
    refuses = live.flatMap((a) => a.subject.kind === "size" && a.outer < 0n ? [] : [{ value: { ...base, ...realize(a.subject, a.outer) as object }, part: atoms.indexOf(a) }]);
  }
  const bound = (v: unknown) => binding(v, col, columns);
  try {
    if (!admits.every((v) => j.rule(bound(v)))) return null;
    for (const r of refuses) {
      if (j.rule(bound(r.value)) || !j.parts.every((p, i) => (i === r.part) !== p.holds(bound(r.value)))) return null;
    }
  } catch (e) {
    // A case the rule cannot judge (a column it reads that the case leaves out) derives nothing.
    if (e instanceof Unjudged) return null;
    throw e;
  }
  const uniq = (vs: unknown[]) => [...new Map(vs.map((v) => [JSON.stringify(v), v])).values()];
  return { admits: uniq(admits), refuses: uniq(refuses.map((r) => r.value)) };
}

/** Whether the rule's examples hold, and pin it: every admit admitted, every
 * refuse refused, each conjunct of a conjunction broken alone by some refuse,
 * and each comparison's edge admitted and the value past it refused. A site
 * that states no examples is not judged here. */
export function judgeCases(site: CaseSite, ir: ParsedExpr, columns: Columns): string[] {
  const admits = site.admits ?? [], refuses = site.refuses ?? [];
  if (admits.length === 0 && refuses.length === 0) return [];
  const out: string[] = [];
  const say = (m: string) => out.push(`${site.where}: ${m}`);
  const show = (v: unknown) => JSON.stringify(v);
  const j = judged(ir, site.cel, site.col, columns);
  const verdict = (v: unknown, holds: (v: unknown) => boolean): boolean | string => {
    try {
      return holds(binding(v, site.col, columns));
    } catch (e) {
      if (e instanceof Unjudged) return e.message;
      throw e;
    }
  };
  const contradicts = (stated: string, v: unknown, got: boolean | string) =>
    say(typeof got === "string"
      ? `${stated} ${show(v)}, which cel ${show(site.cel)} cannot judge: it ${got}`
      : `${stated} ${show(v)}, and cel ${show(site.cel)} ${got ? "admits" : "refuses"} it: a rule and its examples change together`);
  for (const v of admits) {
    const got = verdict(v, j.rule);
    if (got !== true) contradicts("admits", v, got);
  }
  // Refusals that break exactly one conjunct, by conjunct.
  const alone = j.parts.map(() => [] as unknown[]);
  for (const v of refuses) {
    const got = verdict(v, j.rule);
    if (got !== false) {
      contradicts("refuses", v, got);
      continue;
    }
    const broken = j.parts.map((p) => verdict(v, p.holds) === false);
    if (broken.filter(Boolean).length === 1) alone[broken.indexOf(true)].push(v);
  }
  if (out.length > 0) return out;
  // Every example binds by now: one that does not was named above.
  const at = (a: Atom, v: unknown) => a.at(binding(v, site.col, columns));
  j.parts.forEach((p, i) => {
    if (j.parts.length > 1 && alone[i].length === 0) say(`no refused example breaks ${show(p.src)} alone, so nothing tells this rule from one without it`);
    const a = p.atom;
    if (a === null) return;
    if (!admits.some((v) => at(a, v) === a.inner)) {
      say(`no admitted example sits on ${show(p.src)}'s edge (${a.inner}), so nothing tells it from the strict comparison`);
    }
    const vacuous = a.subject.kind === "size" && a.outer < 0n;
    const past = j.parts.length > 1 ? alone[i] : refuses;
    if (!vacuous && !past.some((v) => at(a, v) === a.outer)) {
      say(`no refused example sits just past ${show(p.src)}'s edge (${a.outer}), so nothing tells it from a looser comparison`);
    }
  });
  return out;
}

/** A case as CUE source; a long run of one letter is `strings.Repeat`. */
function cueValue(v: unknown): string {
  if (typeof v === "string") {
    const m = /^(a)\1{8,}$/.exec(v);
    return m === null ? JSON.stringify(v) : `strings.Repeat("a", ${v.length})`;
  }
  if (v !== null && typeof v === "object") return `{${Object.entries(v).map(([k, x]) => `${quoteKey(k)}: ${cueValue(x)}`).join(", ")}}`;
  return JSON.stringify(v);
}

/** `admits: [...], refuses: [...]` as mint writes them beside the rule. */
export function renderCases(cases: { admits: unknown[]; refuses: unknown[] }): string {
  return `admits: [${cases.admits.map(cueValue).join(", ")}], refuses: [${cases.refuses.map(cueValue).join(", ")}]`;
}

type CaseField = { name: string; type: string; cel?: string; admits?: unknown[]; refuses?: unknown[] };
type CaseEntity = { fields: CaseField[]; invariant?: { cel: string; admits?: unknown[]; refuses?: unknown[] } };

/** Every stated example judged, and the cases mint writes beside a rule that
 * states none: generate's half (derive.ts) and identity.ts's. */
export function programCases(entities: Record<string, CaseEntity>, irs: Map<string, ParsedExpr>): {
  findings: string[];
  mintable: (entity: string, field: string | null) => string | undefined;
} {
  const ir = (cel: string) => irs.get(cel) ?? (() => { throw new Error(`no IR for ${JSON.stringify(cel)}`); })();
  const sites = new Map<string, { site: CaseSite; columns: Columns; json: boolean }>();
  for (const [name, e] of Object.entries(entities)) {
    const columns: Columns = Object.fromEntries(e.fields.map((f) => [f.name, f.type]));
    for (const f of e.fields) {
      if (f.cel === undefined) continue;
      const where = `${name}.${f.name}`;
      sites.set(where, { site: { where, cel: f.cel, col: f.name, admits: f.admits, refuses: f.refuses }, columns, json: f.type === "json" });
    }
    const inv = e.invariant;
    if (inv !== undefined) {
      sites.set(`${name}.`, { site: { where: `${name} invariant`, cel: inv.cel, col: null, admits: inv.admits, refuses: inv.refuses }, columns, json: false });
    }
  }
  return {
    findings: [...sites.values()].flatMap(({ site, columns }) => judgeCases(site, ir(site.cel), columns)),
    mintable: (entity, field) => {
      const s = sites.get(`${entity}.${field ?? ""}`);
      if (s === undefined || s.json || s.site.admits !== undefined || s.site.refuses !== undefined) return undefined;
      const cases = deriveCases(ir(s.site.cel), s.site.cel, s.site.col, s.columns);
      return cases === null ? undefined : renderCases(cases);
    },
  };
}
