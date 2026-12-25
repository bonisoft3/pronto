// Lint's markup and handler checks, rerun as launch --watch's sources change.

import { dirname } from "node:path";

export type Finding = { severity: string; path: string; message: string };

const CHECKS = ["markup", "handlers"];

/** The errors a check printed; one that printed no findings at all is itself one. */
export function findingsOf(check: string, out: { stdout: Uint8Array; stderr: Uint8Array }): Finding[] {
  const text = new TextDecoder();
  const said = text.decode(out.stdout);
  if (said.trim() !== "") return JSON.parse(said).filter((finding: Finding) => finding.severity === "error");
  return [{ severity: "error", path: `omnishell check ${check}`, message: text.decode(out.stderr).trim() || "ended without a report" }];
}

/** What the checks find; nothing once `signal` has stopped them. */
export async function lint(signal: AbortSignal): Promise<Finding[]> {
  const out = await Promise.all(CHECKS.map((check) =>
    new Deno.Command("mise", { args: ["-q", "exec", "--", "omnishell", "check", check, "."], signal }).output()
  ));
  return signal.aborted ? [] : CHECKS.flatMap((check, at) => findingsOf(check, out[at]));
}

export const report = (findings: Finding[]) =>
  findings.length === 0
    ? "\npronto launch: lint's markup and handler checks are clean again."
    : `\npronto launch: lint found ${findings.length} problem(s):\n${findings.map((f) => `  ${f.path}: ${f.message}`).join("\n")}`;

/** Looks at `files`, and again after each edit, until `signal`, and tells what
 * it found. An edit made meanwhile stops the look it outdates, untold.
 * `quietMs` outlasts Compose Watch, which syncs a save once no file it watches
 * has changed for 500 ms: serving the save comes first. */
export async function followEdits<T>(
  files: string[],
  look: (signal: AbortSignal) => Promise<T>,
  tell: (found: T) => Promise<void>,
  signal: AbortSignal,
  quietMs = 1000,
): Promise<void> {
  if (files.length === 0 || signal.aborted) return;
  const watched = new Set(files);
  const watcher = Deno.watchFs([...new Set(files.map((file) => dirname(file)))], { recursive: false });
  const ended = new AbortController();
  let outdated = new AbortController();
  ended.signal.addEventListener("abort", () => {
    watcher.close();
    outdated.abort();
  }, { once: true });
  signal.addEventListener("abort", () => ended.abort(), { once: true });
  let looking = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const settle = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      looking = looking.then(async () => {
        const { signal } = outdated;
        const found = await look(signal);
        if (!signal.aborted) await tell(found);
      });
      looking.catch(() => ended.abort());
    }, quietMs);
  };
  settle();
  for await (const event of watcher) {
    if (event.kind === "access" || !event.paths.some((path) => watched.has(path))) continue;
    outdated.abort();
    outdated = new AbortController();
    settle();
  }
  clearTimeout(timer);
  await looking;
}
