// Time and randomness enter a machine's step only as recorded input: the
// step's time from its machine's clock(), its draw from draw(), both written
// on the step's receipt. Every other read of either is refused here.
//
// What reads them is Postgres's own answer, not a list of spellings: the SQL
// is parsed by Postgres's parser (libpg_query, PL/pgSQL bodies included), and
// each function and cast it reaches is looked up in the catalog of the
// database it runs on. Refused are:
//
// - a built-in function the catalog marks volatile (random(), gen_random_uuid(),
//   clock_timestamp(), nextval(), set_config(), ...);
// - a built-in the catalog marks stable that takes at most one argument and
//   returns a date, a time or an interval: the transaction's clock (now(),
//   transaction_timestamp(), ...), and what reads it or the session's zone
//   (age(timestamp), timestamptz(date), ...); a type's input function that is
//   not immutable is held to be one (timestamptz_in(), ...);
// - a cast to a type whose input function is not immutable, written as a cast
//   or as a call of the type's name, whatever it casts: 'now'::timestamptz
//   reads the clock, and so does any text that holds 'now';
// - a literal naming the clock ('now', 'today', ...) where a built-in takes a
//   date or a time, or beside an instant in an operator: Postgres casts it
//   unasked;
// - AT TIME ZONE on anything but an instant the text shows: a machine's clock,
//   a built-in returning a timestamp, or a sum with one. On a time of day it
//   reads the transaction's date, and a column's type is not in the text;
// - the SQL standard's clock keywords (CURRENT_TIMESTAMP, CURRENT_DATE, ...);
// - a function's dynamic SQL (EXECUTE), whose text is not known until it runs.
//   A DO block runs once, at deployment, and its EXECUTE reaches no step.
//
// A machine's clock() and draw() are where time and randomness are read and
// recorded, and their bodies are exempt. JavaScript bodies (plv8) are the
// rules', whose cage withholds both.
//
// What is checked is therefore a subset, as Jessie is of JavaScript: the
// PL/pgSQL Postgres's parser reads without a catalog. A function it cannot
// read is a finding, never a function let through. Assigning to a field of a
// variable typed by a table is outside it, since the parser does not know the
// table's columns; UPDATE ... RETURNING ... INTO is the spelling inside.

// The 17 build: the 18.0.0 build answers "Not implemented" or malformed JSON
// for ordinary functions, and PL/pgSQL's grammar did not move between them.
import { loadModule, parsePlPgSQLSync as parsePlPgSQL, parseSync as parse } from "npm:@libpg-query/parser@17.6.10";

/** An overload: how many arguments a call of it may write (`most` is null for a
 * variadic), which of them are dates or times, its volatility, whether it is the
 * clock, and whether it returns a timestamp. */
type Overload = { least: number; most: number | null; moments: boolean[]; volatility: "i" | "s" | "v"; clock: boolean; instant: boolean };

/** The catalog this check reads: the overloads of each function Postgres or an
 * extension provides; each type's input function's volatility. */
export type Catalog = {
  functions: Record<string, Overload[]>;
  types: Record<string, "i" | "s" | "v">;
};

const MOMENTS = "'timestamptz'::regtype, 'timestamp'::regtype, 'date'::regtype, 'time'::regtype, 'timetz'::regtype";

/** The query that reads a Catalog, as one JSON value, from the database the
 * SQL runs on. */
export const CATALOG_SQL = `SELECT json_build_object(
  'functions', (SELECT json_object_agg(proname, overloads)
    FROM (SELECT p.proname, json_agg(json_build_object(
            'least', p.pronargs - p.pronargdefaults - (p.provariadic <> 0)::int,
            'most', CASE WHEN p.provariadic = 0 THEN p.pronargs END,
            'moments', ARRAY(SELECT a.type IN (${MOMENTS}) FROM unnest(p.proargtypes) WITH ORDINALITY a(type, i) ORDER BY a.i),
            'volatility', p.provolatile,
            'instant', p.prorettype IN ('timestamptz'::regtype, 'timestamp'::regtype),
            'clock', p.provolatile = 's' AND (p.pronargs <= 1 AND p.prorettype IN (${MOMENTS}, 'interval'::regtype)
              OR EXISTS (SELECT FROM pg_type t WHERE t.typinput = p.oid)))) AS overloads
          FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = 'pg_catalog' OR EXISTS (SELECT FROM pg_depend d
            WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
          GROUP BY p.proname) f),
  'types', (SELECT json_object_agg(t.typname, p.provolatile) FROM pg_type t JOIN pg_proc p ON p.oid = t.typinput
    JOIN pg_namespace n ON n.oid = t.typnamespace WHERE n.nspname = 'pg_catalog'));`;

const CLOCK_KEYWORDS = new Set([
  "SVFOP_CURRENT_DATE", "SVFOP_CURRENT_TIME", "SVFOP_CURRENT_TIME_N", "SVFOP_CURRENT_TIMESTAMP",
  "SVFOP_CURRENT_TIMESTAMP_N", "SVFOP_LOCALTIME", "SVFOP_LOCALTIME_N", "SVFOP_LOCALTIMESTAMP", "SVFOP_LOCALTIMESTAMP_N",
]);

/** The overloads a call with `count` arguments may reach: the parser knows how
 * many it writes, not their types, so the strictest of these stands. A count
 * no overload takes (WITHIN GROUP writes some apart) is held to them all. */
function reachable(overloads: Overload[], count: number): Overload[] {
  const taken = overloads.filter((o) => o.least <= count && (o.most === null || count <= o.most));
  return taken.length > 0 ? taken : overloads;
}

type Node = unknown;
const strings = (names: Node[]): string[] => names.map((n) => (n as { String: { sval: string } }).String.sval);
const typeNamed = (typeName: Node): string => strings((typeName as { names: Node[] }).names).at(-1)!;

/** The clock's name in a string literal `node` may give untyped, as the input
 * of a date or a time reads it: any case, beside any digits. A call's result
 * has its type already, as a cast's does unless it casts to unknown, and an
 * operator's that adds to or takes from no date; a condition chooses a value
 * and is none. */
function clockLiteral(node: Node): string | undefined {
  if (node === null || typeof node !== "object") return undefined;
  const n = node as Record<string, Record<string, unknown>>;
  if (n.FuncCall) return undefined;
  if (n.TypeCast) return typeNamed(n.TypeCast.typeName) === "unknown" ? clockLiteral(n.TypeCast.arg) : undefined;
  if (n.A_Expr && n.A_Expr.kind !== "AEXPR_NULLIF" && !["+", "-"].includes(strings(n.A_Expr.name as Node[]).at(-1)!)) return undefined;
  if (n.CaseWhen) return clockLiteral(n.CaseWhen.result);
  if (n.CaseExpr) return clockLiteral([n.CaseExpr.args, n.CaseExpr.defresult]);
  const text = (n.A_Const?.sval as { sval?: string } | undefined)?.sval;
  if (text !== undefined) return /(?<![a-z])(now|today|tomorrow|yesterday)(?![a-z])/i.exec(text)?.[0];
  for (const [key, value] of Object.entries(n)) {
    if (key === "whereClause" || key === "havingClause") continue;
    const named = clockLiteral(value);
    if (named !== undefined) return named;
  }
}

/** Whether `node` is a timestamp whatever its columns' types: a machine's clock,
 * a built-in all of whose reachable overloads return one, one that may when
 * given one (date_trunc), or a sum with one. A difference may be an interval. */
function instant(node: Node, catalog: Catalog): boolean {
  if (node === null || typeof node !== "object") return false;
  const n = node as Record<string, Record<string, unknown>>;
  if (n.A_Expr) {
    return strings(n.A_Expr.name as Node[]).at(-1) === "+" &&
      [n.A_Expr.lexpr, n.A_Expr.rexpr].some((side) => instant(side, catalog));
  }
  if (!n.FuncCall) return false;
  const names = strings(n.FuncCall.funcname as Node[]);
  if (names.at(-1) === "machine_clock" || names.length === 2 && /^hybrid_[a-z0-9_]+$/.test(names[0]) && names[1] === "clock") return true;
  const args = (n.FuncCall.args ?? []) as Node[];
  const overloads = catalog.functions[names.at(-1)!];
  if (overloads === undefined || names.length === 2 && names[0] !== "pg_catalog") return false;
  const reached = reachable(overloads, args.length);
  return reached.every((o) => o.instant) || reached.some((o) => o.instant) && args.some((arg) => instant(arg, catalog));
}

/** Every unrecorded read of time or randomness in `sql`, each named by the
 * function it is in. */
export async function unrecorded(sql: string, catalog: Catalog): Promise<string[]> {
  await loadModule();
  const found = new Set<string>();
  // A machine's own functions are its schema's; any other is Postgres's or an
  // extension's, wherever it was installed.
  const builtin = (names: string[]) => names.length === 1 || !/^hybrid_[a-z0-9_]+$/.test(names[0]);
  // A SQL tree: the calls and casts it holds.
  const walk = (node: Node, where: string) => {
    if (Array.isArray(node)) return node.forEach((n) => walk(n, where));
    if (node === null || typeof node !== "object") return;
    const n = node as Record<string, Record<string, unknown>>;
    if (n.FuncCall) {
      const names = strings(n.FuncCall.funcname as Node[]);
      const overloads = catalog.functions[names.at(-1)!];
      // A call by a type's name is its cast.
      const named = names.length === 1 || names.length === 2 && names[0] === "pg_catalog";
      const input = named ? catalog.types[names.at(-1)!] : undefined;
      if (input !== undefined && input !== "i") found.add(`${where}: casts to ${names.at(-1)}, whose input reads the session`);
      else if (builtin(names) && overloads) {
        const args = (n.FuncCall.args ?? []) as { NamedArgExpr?: unknown }[];
        const reached = reachable(overloads, args.length);
        // Transaction locks order steps but supply no unrecorded input.
        const lock = names.at(-1) === "pg_advisory_xact_lock" && (names.length === 1 || names.length === 2 && names[0] === "pg_catalog");
        if (reached.some((o) => o.volatility === "v") && !lock) found.add(`${where}: calls ${names.join(".")}(), which the catalog marks volatile`);
        else if (reached.some((o) => o.clock)) found.add(`${where}: calls ${names.join(".")}(), the transaction's clock`);
        if (names.at(-1) === "timezone" && args.length === 2 && !instant(args[1], catalog)) {
          found.add(`${where}: converts to a zone what may be a time of day, by the transaction's clock`);
        }
        args.forEach((arg, i) => {
          if (!reached.some((o) => arg.NamedArgExpr ? o.moments.includes(true) : o.moments[i])) return;
          const literal = clockLiteral(arg);
          if (literal !== undefined) found.add(`${where}: gives ${names.join(".")}() '${literal}', the transaction's clock`);
        });
      }
    }
    if (n.A_Expr) {
      const { lexpr, rexpr } = n.A_Expr;
      const literal = instant(lexpr, catalog) ? clockLiteral(rexpr) : instant(rexpr, catalog) ? clockLiteral(lexpr) : undefined;
      if (literal !== undefined) found.add(`${where}: sets an instant beside '${literal}', the transaction's clock`);
    }
    if (n.TypeCast) {
      const type = typeNamed(n.TypeCast.typeName);
      const input = catalog.types[type];
      if (input !== undefined && input !== "i") found.add(`${where}: casts to ${type}, whose input reads the session`);
    }
    if (n.SQLValueFunction && CLOCK_KEYWORDS.has(n.SQLValueFunction.op as string)) {
      found.add(`${where}: reads ${String(n.SQLValueFunction.op).replace("SVFOP_", "")}, the transaction's clock`);
    }
    for (const value of Object.values(n)) walk(value, where);
  };
  // A statement's text: the expressions PL/pgSQL holds are SQL of their own.
  const query = (text: string, mode: number, where: string) => {
    const assigned = mode >= 3 ? text.slice(text.indexOf(":=") + 2) : text;
    walk(parse(mode === 0 ? assigned : `SELECT ${assigned}`), where);
  };
  const plpgsql = (statement: string, where: string, dynamic: boolean) => {
    const each = (node: Node) => {
      if (Array.isArray(node)) return node.forEach(each);
      if (node === null || typeof node !== "object") return;
      const n = node as Record<string, Record<string, unknown>>;
      if (!dynamic && (n.PLpgSQL_stmt_dynexecute || n.PLpgSQL_stmt_dynfors)) found.add(`${where}: runs dynamic SQL, which no check can read`);
      if (n.PLpgSQL_expr) query(n.PLpgSQL_expr.query as string, (n.PLpgSQL_expr.parseMode as number) ?? 0, where);
      for (const value of Object.values(n)) each(value);
    };
    let tree: Node;
    try {
      tree = parsePlPgSQL(statement);
    } catch (err) {
      // The library reads PL/pgSQL's own refusal as JSON and fails on it.
      found.add(`${where}: is PL/pgSQL Postgres's parser cannot read without a catalog (${(err as Error).message.slice(0, 80)})`);
      return;
    }
    each(tree);
  };
  const tree = parse(sql) as unknown as { stmts: { stmt: Record<string, Record<string, unknown>>; stmt_location?: number; stmt_len?: number }[] };
  // The parser places a statement in bytes, not characters.
  const bytes = new TextEncoder().encode(sql);
  for (const { stmt, stmt_location = 0, stmt_len } of tree.stmts) {
    const text = new TextDecoder().decode(bytes.subarray(stmt_location, stmt_len === undefined ? undefined : stmt_location + stmt_len));
    if (stmt.CreateFunctionStmt) {
      const names = strings(stmt.CreateFunctionStmt.funcname as Node[]);
      const where = names.join(".");
      const option = (name: string) => (stmt.CreateFunctionStmt.options as { DefElem: { defname: string; arg: unknown } }[])
        .find((o) => o.DefElem.defname === name)?.DefElem.arg;
      const language = (option("language") as { String: { sval: string } } | undefined)?.String.sval;
      if (/^hybrid_[a-z0-9_]+$/.test(names[0]) && ["clock", "draw"].includes(names[1])) continue;
      if (language === "plpgsql") plpgsql(text, where, false);
      else if (language === "sql") {
        const body = option("as") as { List: { items: { String: { sval: string } }[] } };
        for (const item of body.List.items) walk(parse(item.String.sval), where);
      } else if (language !== "plv8") walk(stmt, where);
      continue;
    }
    if (stmt.DoStmt) {
      const body = ((stmt.DoStmt.args as { DefElem: { defname: string; arg: { String: { sval: string } } } }[])
        .find((a) => a.DefElem.defname === "as"))!.DefElem.arg.String.sval;
      let tag = "$do$";
      while (body.includes(tag)) tag = tag.slice(0, -1) + "_$";
      plpgsql(`CREATE FUNCTION pg_temp.block() RETURNS void LANGUAGE plpgsql AS ${tag}${body}${tag}`, "a DO block", true);
      continue;
    }
    walk(stmt, Object.keys(stmt)[0]);
  }
  return [...found].sort();
}
