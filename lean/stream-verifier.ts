import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const here = new URL(".", import.meta.url);
const proof = new URL("../docs/decisions/evidence/proven-cortex/", here);
const decoder = new TextDecoder();

export async function run(
  bin: string,
  args: string[],
  env?: Record<string, string>,
) {
  const result = await new Deno.Command(bin, {
    args,
    env,
    cwd: here,
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!result.success) {
    throw new Error(
      `${bin} exited ${result.code}: ${decoder.decode(result.stderr)}\n${decoder.decode(result.stdout)}`,
    );
  }
  return decoder.decode(result.stdout).trim();
}

export type StreamEvent = { txid: number; op: string; pk: string };
type Pair = { reader: string; group: string };
export type CountHistory = {
  initial: Pair[];
  steps: (Pair & { active: boolean; settled: number; delivered: number[] })[];
};
export type VerifyStream = (commits: StreamEvent[], deliveries: StreamEvent[], countFold?: CountHistory) => Promise<string>;
export async function withStreamVerifier(test: (verify: VerifyStream) => Promise<void>) {
  const lean = Deno.env.get("LEAN_BIN") ?? "lean";
  const pin = (await Deno.readTextFile(new URL("lean-toolchain", proof))).trim().split(
    ":v",
  )[1];
  assert.ok(
    (await run(lean, ["--version"])).includes(`version ${pin},`),
    `expected Lean ${pin}`,
  );
  const tmp = await Deno.makeTempDir();
  const evidence = `${tmp}/stream.json`;
  const verify: VerifyStream = async (commits, deliveries, countFold) => {
    await Deno.writeTextFile(evidence, JSON.stringify({ commits, deliveries, countFold }));
    return run(lean, [
      "--run",
      "ProntoLedgerVerifier.lean",
      "--stream",
      evidence,
    ], { LEAN_PATH: tmp });
  };

  try {
    await run(lean, [
      `--root=${fileURLToPath(proof)}`,
      "-o",
      `${tmp}/Pronto.olean`,
      fileURLToPath(new URL("Pronto.lean", proof)),
    ]);
    await run(lean, ["-o", `${tmp}/CountFold.olean`, "CountFold.lean"]);
    await test(verify);
  } finally {
    await Deno.remove(tmp, { recursive: true });
  }
}
