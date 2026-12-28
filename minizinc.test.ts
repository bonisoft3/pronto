import { deepStrictEqual, throws } from "node:assert/strict";
import { parseSamples } from "./minizinc.ts";

Deno.test("a compiled contract needs one complete solution with distinct inputs", () => {
  const line = '["week",[1,1,1],[1,1,1]]';
  const end = "----------";
  deepStrictEqual(parseSamples(line + "\r\n" + end + "\r\n"), [{
    name: "week",
    input: [1, 1, 1],
    expected: [1, 1, 1],
  }]);
  throws(() => parseSamples(end), /nonempty/);
  throws(() => parseSamples(line), /solution/);
  throws(() => parseSamples([line, '["week",[1,1,1],[2]]', end].join("\n")), /Duplicate/);
  for (const row of ['["",[],[]]', '["foo",[0.5],[]]', '["foo",[],[9007199254740992]]', '["foo",[]]']) {
    throws(() => parseSamples(row + "\n" + end), /Invalid/);
  }
});

Deno.test("CUE validates the model path and binds insert columns before running SQL", async () => {
  const { cue, paymentProgram } = await import("./effects-fixtures.ts");
  const binding = (model: string, field: string) => cue(["export", "-", "-e", "app.state.oracles"],
    paymentProgram() + `\napp: state: oracles: "${model}": {kind: "insert", entity: "Payment", scope: "id", field: "${field}"}\n`);
  const valid = await binding("tests/status.mzn", "status");
  deepStrictEqual(valid.success, true, valid.stderr);
  deepStrictEqual(JSON.parse(valid.stdout)["tests/status.mzn"].field, "status");
  for (const [path, field] of [["tests/status.mzn", "typo"], ["tests/status.mzn", "id"], ["../status.mzn", "status"]]) {
    deepStrictEqual((await binding(path, field)).success, false);
  }
});
