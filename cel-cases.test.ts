import { assert, assertEquals } from "jsr:@std/assert@1.0.11";
import { PGlite } from "npm:@electric-sql/pglite@0.5.17";
import { parseCel } from "./cel.ts";
import { sqlCheck } from "./cel-emit.ts";
import { type Columns, deriveCases, judgeCases, programCases, renderCases } from "./cel-cases.ts";

const field = (type: string): Columns => ({ v: type });
const cases = (cel: string, columns: Columns, col: string | null = "v") => deriveCases(parseCel(cel), cel, col, columns);

Deno.test("a comparison's cases sit on its edge and just past it", () => {
  assertEquals(cases("this >= 0", field("int32")), { admits: [0], refuses: [-1] });
  assertEquals(cases("this > 0", field("int32")), { admits: [1], refuses: [0] });
  assertEquals(cases("this >= 0 && this <= 81", field("int32")), { admits: [0, 81], refuses: [-1, 82] });
  assertEquals(cases("this.size() > 0", field("string")), { admits: ["a"], refuses: [""] });
  assertEquals(cases("this.trim().size() > 0 && this.size() <= 3", field("string")), { admits: ["a", "aaa"], refuses: ["", "aaaa"] });
  // Another conjunct is kept when the cases happen to meet it.
  assertEquals(cases("this.matches('^[a-z]+$') && this.size() <= 2", field("string")), { admits: ["aa"], refuses: ["aaa"] });
  // A length cannot be refused below zero, so a vacuous bound refuses nothing.
  assertEquals(cases("this.size() >= 0", field("string")), { admits: [""], refuses: [] });
  assertEquals(cases("this.last >= this.first", { first: "int32", last: "int32" }, null), {
    admits: [{ last: 0, first: 0 }],
    refuses: [{ last: -1, first: 0 }],
  });
});

// What derives nothing is the author's to state: no edge over the integers,
// a comparison under a disjunction, a case another conjunct refuses, a row
// whose other conjuncts read columns the case leaves out.
Deno.test("a rule with no mechanical boundary derives no cases", () => {
  assertEquals(cases("this in ['a', 'b']", field("string")), null);
  assertEquals(cases("this.matches('^x$')", field("string")), null);
  assertEquals(cases("this >= 0", field("double")), null);
  assertEquals(cases("this == '' || this.size() <= 4", field("string")), null);
  assertEquals(cases("this.matches('^[0-9]+$') && this.size() <= 4", field("string")), null);
  assertEquals(cases("this.ends >= this.begins", { begins: "timestamp", ends: "timestamp" }, null), null);
  assertEquals(cases("(this.mode == 'break' && this.left <= 300) || this.mode == 'focus'", { mode: "string", left: "int32" }, null), null);
});

Deno.test("long cases render as strings.Repeat", () => {
  assertEquals(renderCases(cases("this.size() <= 64", field("string"))!), 'admits: [strings.Repeat("a", 64)], refuses: [strings.Repeat("a", 65)]');
  assertEquals(renderCases(cases("this.last >= this.first", { first: "int32", last: "int32" }, null)!), "admits: [{last: 0, first: 0}], refuses: [{last: -1, first: 0}]");
});

const judge = (cel: string, columns: Columns, admits: unknown[], refuses: unknown[], col: string | null = "v") =>
  judgeCases({ where: "E.v", cel, col, admits, refuses }, parseCel(cel), columns);

Deno.test("stated examples that hold and pin the rule pass", () => {
  assertEquals(judge("this >= 0 && this <= 81", field("int32"), [0, 81, 40], [-1, 82]), []);
  // An opaque rule is held to what is stated, and to nothing it cannot read.
  assertEquals(judge("this == '' || this.matches('^[A-Z]{2}$')", field("string"), ["", "BR"], ["br"]), []);
  // An edge is read as the rule reads it: blanks refused by a trimmed length sit on its edge.
  assertEquals(judge("this.trim().size() > 0", field("string"), [" a "], ["  "]), []);
});

Deno.test("an example of the wrong kind is named, not thrown", () => {
  assertEquals(judge("this >= 0", field("int32"), ["zero"], [-1]).length, 1);
  assertEquals(judge("this.a <= this.b", { a: "int32", b: "int32" }, [3], [], null), [
    'E.v: admits 3, which cel "this.a <= this.b" cannot judge: it is not a row, which an invariant reads',
  ]);
});

Deno.test("an example the rule contradicts, or one that pins nothing, is named", () => {
  assertEquals(judge("this >= 0", field("int32"), [5], [-1]), [
    "E.v: no admitted example sits on \"this >= 0\"'s edge (0), so nothing tells it from the strict comparison",
  ]);
  assertEquals(judge("this >= 0 && this <= 81", field("int32"), [0, 81], [-1]), [
    "E.v: no refused example breaks \"this <= 81\" alone, so nothing tells this rule from one without it",
    "E.v: no refused example sits just past \"this <= 81\"'s edge (82), so nothing tells it from a looser comparison",
  ]);
  assertEquals(judge("this >= 0", field("int32"), [-1], []), [
    'E.v: admits -1, and cel "this >= 0" refuses it: a rule and its examples change together',
  ]);
});

// The mutation operators of experiments/pronto-bench/grader/mutation.py
// (CEL_OPS), applied as it applies them: the first match on the rule's line.
const CEL_OPS: [RegExp, string][] = [[/>=/, ">"], [/<=/, "<"], [/ && /, " || "], [/size\(\) > 0/, "size() >= 0"]];

// Rules agent-built apps state, one per shape the operators reach.
const RULES: { cel: string; columns: Columns; col: string | null }[] = [
  { cel: "this >= 0", columns: field("int32"), col: "v" },
  { cel: "this >= 0 && this <= 1500", columns: field("int32"), col: "v" },
  { cel: "this >= -71 && this <= 10", columns: field("int32"), col: "v" },
  { cel: "this.size() > 0", columns: field("string"), col: "v" },
  { cel: "this.size() <= 64", columns: field("string"), col: "v" },
  { cel: "this.size() > 0 && this.size() <= 128", columns: field("string"), col: "v" },
  { cel: "this.trim().size() > 0 && this.size() <= 2000", columns: field("string"), col: "v" },
  { cel: "this.last >= this.first", columns: { first: "int32", last: "int32" }, col: null },
  { cel: "this.done >= 0 && this.total <= 9", columns: { done: "int32", total: "int32" }, col: null },
];

Deno.test("every mutation operator, on every rule it reaches, fails the gate", () => {
  const reached = new Set<string>();
  for (const r of RULES) {
    const minted = cases(r.cel, r.columns, r.col);
    assert(minted !== null, `${r.cel} derives no cases`);
    const entity = r.col === null
      ? { fields: Object.entries(r.columns).map(([name, type]) => ({ name, type })), invariant: { cel: r.cel, ...minted } }
      : { fields: [{ name: "v", type: r.columns.v, cel: r.cel, ...minted }] };
    const gate = (cel: string) => {
      const e = r.col === null ? { ...entity, invariant: { ...entity.invariant!, cel } } : { fields: [{ ...entity.fields[0], cel }] };
      return programCases({ E: e }, new Map([[cel, parseCel(cel)]])).findings;
    };
    assertEquals(gate(r.cel), [], `${r.cel}'s own cases fail it`);
    for (const [op, to] of CEL_OPS) {
      const mutant = r.cel.replace(op, to);
      if (mutant === r.cel) continue;
      reached.add(String(op));
      assert(gate(mutant).length > 0, `${r.cel} → ${mutant} survives its cases ${JSON.stringify(minted)}`);
    }
  }
  assertEquals(reached.size, CEL_OPS.length);
});

// The pomodoro invariant both its bench mutants survived: no case derives, and
// the rows its author states are what tell it from either mutant.
Deno.test("an underivable invariant is held by the rows its author states", () => {
  const cel = "(this.mode == 'focus' && this.remaining <= 1500) || (this.mode == 'break' && this.remaining <= 300)";
  const columns = { mode: "string", remaining: "int32" };
  assertEquals(cases(cel, columns, null), null);
  const site = {
    where: "Pomodoro invariant",
    col: null,
    admits: [{ mode: "focus", remaining: 1500 }, { mode: "break", remaining: 300 }],
    refuses: [{ mode: "break", remaining: 301 }, { mode: "focus", remaining: 1501 }],
  };
  assertEquals(judgeCases({ ...site, cel }, parseCel(cel), columns), []);
  for (const [op, to] of CEL_OPS) {
    const mutant = cel.replace(op, to);
    if (mutant !== cel) assert(judgeCases({ ...site, cel: mutant }, parseCel(mutant), columns).length > 0, mutant);
  }
});

Deno.test("mint writes cases only beside a rule that states none and derives some", () => {
  const entities = {
    E: {
      fields: [
        { name: "n", type: "int32", cel: "this >= 0" },
        { name: "m", type: "int32", cel: "this >= 0", admits: [3], refuses: [-3] },
        { name: "s", type: "string", cel: "this in ['a']" },
      ],
      invariant: { cel: "this.n <= this.m" },
    },
  };
  const irs = new Map(["this >= 0", "this in ['a']", "this.n <= this.m"].map((c) => [c, parseCel(c)]));
  const { findings, mintable } = programCases(entities, irs);
  assertEquals(findings, [
    "E.m: no admitted example sits on \"this >= 0\"'s edge (0), so nothing tells it from the strict comparison",
    "E.m: no refused example sits just past \"this >= 0\"'s edge (-1), so nothing tells it from a looser comparison",
  ]);
  assertEquals(mintable("E", "n"), "admits: [0], refuses: [-1]");
  assertEquals(mintable("E", "m"), undefined);
  assertEquals(mintable("E", "s"), undefined);
  assertEquals(mintable("E", null), "admits: [{n: 0, m: 0}], refuses: [{n: 1, m: 0}]");
});

// The cluster keeps a rule as the CHECK rendered from the same IR: the minted
// cases hold there too, and a mutant's CHECK lets one of them through or
// refuses one.
Deno.test("the cases hold against the rendered CHECK in Postgres, and a mutant's CHECK breaks one", async () => {
  const pg = new PGlite();
  try {
    const sqlType = (t: string) => (t === "string" ? "text" : "integer");
    const lit = (v: unknown) => (typeof v === "string" ? `'${v.replaceAll("'", "''")}'` : String(v));
    // Only a CHECK violation is a refusal; any other error is the test's.
    const passes = async (table: string, row: unknown, col: string | null) => {
      const values = col === null ? row as Record<string, unknown> : { [col]: row };
      try {
        await pg.query(`INSERT INTO ${table} (${Object.keys(values).join(", ")}) VALUES (${Object.values(values).map(lit).join(", ")})`);
        return true;
      } catch (e) {
        if ((e as { code?: string }).code === "23514") return false;
        throw e;
      }
    };
    let n = 0;
    for (const r of RULES) {
      const minted = cases(r.cel, r.columns, r.col)!;
      const cols = Object.keys(r.columns);
      const table = async (cel: string) => {
        const t = `t${n++}`;
        await pg.exec(`CREATE TABLE ${t} (${cols.map((c) => `${c} ${sqlType(r.columns[c])}`).join(", ")}, CHECK (${sqlCheck(parseCel(cel), r.col)}))`);
        return t;
      };
      const held = async (cel: string) => {
        const t = await table(cel);
        const out: boolean[] = [];
        for (const v of minted.admits) out.push(await passes(t, v, r.col));
        for (const v of minted.refuses) out.push(!(await passes(t, v, r.col)));
        return out;
      };
      assert((await held(r.cel)).every(Boolean), `${r.cel}: a minted case disagrees with its CHECK`);
      for (const [op, to] of CEL_OPS) {
        const mutant = r.cel.replace(op, to);
        if (mutant !== r.cel) assert(!(await held(mutant)).every(Boolean), `${mutant}: its CHECK agrees with every case of ${r.cel}`);
      }
    }
  } finally {
    await pg.close();
  }
});
