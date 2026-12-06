import { assertThrows } from "@std/assert";
import { validateDeclaration } from "./validate.ts";

Deno.test("a single variant needs an explicit default and every evaluator reference resolves", () => {
  const flag = { state: "ENABLED", variants: { on: true } };
  assertThrows(() => validateDeclaration(JSON.stringify({ flags: { banner: flag } })), Error, "defaultVariant");
  const targeted = { ...flag, defaultVariant: "on", targeting: { if: [{ $ref: "known" }, "on", null] } };
  const document = (rule: unknown) => JSON.stringify({ flags: { banner: targeted }, $evaluators: { known: rule } });
  assertThrows(() => validateDeclaration(document({ if: [{ $ref: "missing" }, true, false] })), Error, "unknown evaluator missing");
  assertThrows(() => validateDeclaration(document({ if: [{ $ref: "known" }, true, false] })), Error, "circular evaluator");
  validateDeclaration(document({ "==": [{ var: "targetingKey" }, "reader"] }));
});
