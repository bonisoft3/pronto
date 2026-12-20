import { assertEquals } from "@std/assert";
import { cue } from "./effects-fixtures.ts";

type Writer = { by: string; kind: string; ops: string[] };

const writers = async (entities: number, machines: number, extra = ""): Promise<Record<string, Writer[]>> => {
  const code = `package test
import ("list", "github.com/bonisoft3/pronto")
code: pronto.#App & {
	state: entities: {
		AppUser: {table: "app_user", durability: "server", access: scope: "internal", uniques: [{name: "app_user_handle_key", cols: ["handle"]}], fields: [{ordinal: 1, name: "id", type: "uuid", pk: true}, {ordinal: 2, name: "handle", type: "string"}]}
		for i in list.Range(0, ${entities}, 1) {"E\\(i)": {table: "t\\(i)", durability: "server", access: scope: "internal", fields: [{ordinal: 1, name: "id", type: "uuid", pk: true}, {ordinal: 2, name: "status", type: "string"}]}}
	}
	state: mecha: rows: {for i in list.Range(0, ${machines}, 1) {"M\\(i)": {entity: "E\\(i)", on: insert: [{effect: {op: "update", table: "t\\(i+1)", values: id: "NEW.id"}}]}}}
	surface: screens: {}
	meta: {name: "writers", description: "d"}
}
${extra}
out: {for n, e in code.state.entities {(n): e.writers}}
`;
  const res = await cue(["export", "-", "-e", "out", "--out", "json"], code);
  if (!res.success) throw new Error(res.stderr);
  return JSON.parse(res.stdout);
};

// Regression: #writers ran a comprehension per (entity, machine) and per
// (entity, chart) pair, so an app of 154 entities spent 83 s and 9.5 GB
// deriving who writes each table. This size took 6.7 s and 1.8 GB then, and
// 0.4 s and 180 MB read once per writer.
Deno.test("a machine writes the tables its effects name, each entity filtering one list of writes", async () => {
  const out = await writers(150, 80);
  assertEquals(out.E0, []);
  assertEquals(out.E1, [{ by: "M0", kind: "machine", ops: ["update"] }]);
  assertEquals(out.E80, [{ by: "M79", kind: "machine", ops: ["update"] }]);
  assertEquals(out.E81, []);
});

Deno.test("a machine moving its row's field and one whose effect lands on that table are each a writer, in declaration order", async () => {
  const out = await writers(2, 0, `code: state: mecha: rows: {
	S: {name: "S", entity: "E0", field: "status", initial: "idle", states: {idle: on: go: "done", done: {}}}
	A: {entity: "E1", on: insert: [{effect: [{op: "create", table: "t0", values: id: "NEW.id"}, {op: "update", table: "t0", values: id: "NEW.id"}, {op: "create", table: "t0", values: id: "NEW.id"}]}]}
}`);
  assertEquals(out.E0, [{ by: "S", kind: "machine", ops: ["update"] }, { by: "A", kind: "machine", ops: ["create", "update"] }]);
  assertEquals(out.E1, []);
});

// A machine's entity may be one entity's name and another's table; the row it
// moves is either's, so both are written.
Deno.test("a machine's entity naming one entity and another's table writes both", async () => {
  const out = await writers(2, 0, `code: state: entities: t1: {table: "other", durability: "server", access: scope: "internal", fields: [{ordinal: 1, name: "id", type: "uuid", pk: true}, {ordinal: 2, name: "status", type: "string"}]}
code: state: mecha: rows: S: {name: "S", entity: "t1", field: "status", initial: "idle", states: {idle: on: go: "done", done: {}}}`);
  assertEquals(out.t1, [{ by: "S", kind: "machine", ops: ["update"] }]);
  assertEquals(out.E1, [{ by: "S", kind: "machine", ops: ["update"] }]);
});
