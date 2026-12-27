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
