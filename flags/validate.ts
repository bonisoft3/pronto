import { Ajv } from "npm:ajv@8.20.0";
import flags from "./flagd-v0.19.0/flags.json" with { type: "json" };
import targeting from "./flagd-v0.19.0/targeting.json" with { type: "json" };

const ajv = new Ajv({ strict: false, ownProperties: true });
ajv.addSchema(targeting);
type Document = {
  flags: Record<string, { defaultVariant?: string; targeting?: unknown }>;
  $evaluators?: Record<string, unknown>;
};
const validate = ajv.compile<Document>(flags);

export function validateDeclaration(text: string): void {
  const document = JSON.parse(text);
  if (!validate(document)) {
    throw new Error(`flags.flagd.json: ${ajv.errorsText(validate.errors)}`);
  }
  const rules = document.$evaluators ?? {};
  const checked = new Set<string>();
  const active = new Set<string>();
  function visit(rule: unknown): void {
    if (rule === null || typeof rule !== "object") return;
    for (const [key, value] of Object.entries(rule)) {
      if (key === "$ref") {
        if (!Object.hasOwn(rules, value)) throw new Error(`flags.flagd.json: unknown evaluator ${value}`);
        checkRule(value);
      } else visit(value);
    }
  }
  function checkRule(name: string): void {
    if (checked.has(name)) return;
    if (active.has(name)) throw new Error(`flags.flagd.json: circular evaluator reference to ${name}`);
    active.add(name);
    visit(rules[name]);
    active.delete(name);
    checked.add(name);
  }
  for (const name of Object.keys(rules)) checkRule(name);
  for (const [name, flag] of Object.entries(document.flags)) {
    if (typeof flag.defaultVariant !== "string") throw new Error(`flags.flagd.json: flag ${name} needs a defaultVariant`);
    visit(flag.targeting);
  }
}
