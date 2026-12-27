import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

export type Sample = { name: string; input: number[]; expected: number[] };

function run(args: string[]) {
  const r = new Deno.Command("minizinc", { args }).outputSync();
  const decode = new TextDecoder();
  if (!r.success) throw Error("minizinc exited with " + (r.signal ?? r.code) + " " + decode.decode(r.stderr));
  return decode.decode(r.stdout);
}

export function samplesFrom(model: string): Sample[] {
  if (!run(["--version"]).includes("version 2.11.1,")) throw Error("Expected MiniZinc 2.11.1");
  return parseSamples(run(["--solver", "gecode", model]));
}

export function parseSamples(output: string): Sample[] {
  const lines = output.trim().split(/\r?\n/);
  if (lines.pop() !== "----------" || !lines.length) throw Error("Expected one nonempty MiniZinc solution");
  const ids = new Set<string>();
  return lines.map((line) => {
    const row = JSON.parse(line);
    if (
      !Array.isArray(row) || row.length !== 3 || typeof row[0] !== "string" || !row[0] ||
      !row.slice(1).every((a) => Array.isArray(a) && a.every(Number.isSafeInteger))
    ) {
      throw Error("Invalid contract sample " + line);
    }
    const [name, input, expected] = row;
    const id = JSON.stringify([name, input]);
    if (ids.has(id)) throw Error("Duplicate contract input " + id);
    ids.add(id);
    return { name, input, expected };
  });
}

if (import.meta.main) {
  const oracle = Deno.args[0] === "--oracle";
  const args = oracle ? Deno.args.slice(1) : Deno.args;
  const [model] = args;
  if (args.length !== 1 || !model.endsWith(".mzn")) throw Error("Expected [--oracle] one .mzn file");
  const source = Deno.readTextFileSync(model).replaceAll("\r\n", "\n");
  if (/\binclude\s*"/.test(source)) throw Error("Compiled contracts must be self-contained");
  const cases = samplesFrom(model);
  if (cases.some((c) => c.name !== cases[0].name)) throw Error("Compile one contract per model");
  const sha256 = createHash("sha256").update(source).update(JSON.stringify(cases)).digest("hex");
  Deno.writeTextFileSync(model.slice(0, -4) + ".json", JSON.stringify({ sha256, cases }) + "\n");
  if (!oracle) {
    const adapter = Deno.readTextFileSync(new URL("minizinc-handler.ts.in", import.meta.url));
    Deno.writeTextFileSync(join(dirname(model), "minizinc.generated.ts"), adapter);
  }
}
