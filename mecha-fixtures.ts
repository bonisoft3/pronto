import { compileMechaReducer, type MechaReducerMachine } from "./mecha-reducer.ts";
import { instrument } from "../omnishell/instrument.ts";
import ses from "../omnishell/interpreter/vendor/ses.umd.min.js" with { type: "text" };

/** The compiler's terminal, omnishell's beside this tree: what write.ts
 * reads where mise puts it. */
export const terminal = { instrument, ses };

export const ROOT = new URL("../../", import.meta.url);
export const DATABASE = "bonitao/mecha-database:0.58.0@sha256:141ed9acd3fb2e7d8b381a64e904602c300df8acaa91402fdca21810cd3dfb91";
export const uuid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, "0")}`;
export const quote = (value: unknown) => `'${JSON.stringify(value).replaceAll("'", "''")}'::jsonb`;
export const initial = () => ({ phase: "playing", turn: "a", a: [0, 1, 2], b: [3, 4, 5], plays: [], deadline: 9007199254740000 });
export const request = (revision: number | string, kind = "play", payload: unknown = { card: 0 }) => ({ version: 1, expected_revision: String(revision), event: { kind, payload } });

/** The surface tables an app declares for a machine (mecha-surface.ts), bare:
 * no policy, so a test reads a seat by its actor. */
export const surface = (name: string) => `
CREATE TABLE public.${name}_seat (id text PRIMARY KEY, instance_id uuid NOT NULL, actor uuid NOT NULL, seat text NOT NULL,
  revision bigint NOT NULL, phase text NOT NULL, view text NOT NULL);
CREATE TABLE public.${name}_command (id text PRIMARY KEY, instance_id uuid NOT NULL, actor uuid NOT NULL DEFAULT public.auth_uid(),
  request text NOT NULL, outcome text, reason text, revision bigint);
GRANT SELECT ON public.${name}_seat TO app_user;
GRANT SELECT, INSERT ON public.${name}_command TO app_user;`;

export async function run(command: string, args: string[], input?: string) {
  const process = new Deno.Command(command, {
    args, cwd: ROOT, stdin: input === undefined ? "null" : "piped", stdout: "piped", stderr: "piped",
  }).spawn();
  if (input !== undefined) {
    const writer = process.stdin.getWriter();
    await writer.write(new TextEncoder().encode(input));
    await writer.close();
  }
  const result = await process.output();
  return { ok: result.success, out: new TextDecoder().decode(result.stdout).trim(), err: new TextDecoder().decode(result.stderr).trim() };
}

/** Runs `code` in one process where `engines` holds each plv8 body as a function and every body shares
 * the one `globalThis`, as calls on one plv8 connection do. `code` prints a JSON answer. */
export async function runEngines(bodies: Record<string, string>, code: string) {
  const result = await run("deno", ["eval", "--no-config", `
    const bodies = JSON.parse(await new Response(Deno.stdin.readable).text());
    const engines = Object.fromEntries(Object.entries(bodies).map(([name, body]) => [name, new Function("input", body)]));
    ${code}
  `], JSON.stringify(bodies));
  if (!result.ok) throw new Error(result.err);
  return JSON.parse(result.out);
}

/** A two-seat card machine (testdata/mecha): its chart as the compilers read
 * it, its rules, and both compiled. */
export async function fixture() {
  const result = await run("cue", ["export", "github.com/bonisoft3/pronto/testdata/mecha:proof", "-e", "reducer"]);
  if (!result.ok) throw new Error(result.err);
  const spec: MechaReducerMachine = JSON.parse(result.out);
  const rules = await Deno.readTextFile(new URL("testdata/mecha/turn.js", import.meta.url));
  return { spec, rules, compiled: await compileMechaReducer(spec, rules, terminal) };
}

/** A turn clock (testdata/mecha-timer): a state whose XState `after` waits on
 * a delay read off its context, its rules, and both compiled. */
export async function timerFixture() {
  const result = await run("cue", ["export", "github.com/bonisoft3/pronto/testdata/mecha-timer:clock", "-e", "reducer"]);
  if (!result.ok) throw new Error(result.err);
  const spec: MechaReducerMachine = JSON.parse(result.out);
  const rules = await Deno.readTextFile(new URL("testdata/mecha-timer/clock.js", import.meta.url));
  return { spec, rules, compiled: await compileMechaReducer(spec, rules, terminal) };
}

/** A race (testdata/mecha-nested): a compound state whose own timer keeps
 * running while its children hold theirs, its rules, and both compiled. */
export async function nestedFixture() {
  const result = await run("cue", ["export", "github.com/bonisoft3/pronto/testdata/mecha-nested:race", "-e", "reducer"]);
  if (!result.ok) throw new Error(result.err);
  const spec: MechaReducerMachine = JSON.parse(result.out);
  const rules = await Deno.readTextFile(new URL("testdata/mecha-nested/race.js", import.meta.url));
  return { spec, rules, compiled: await compileMechaReducer(spec, rules, terminal) };
}
