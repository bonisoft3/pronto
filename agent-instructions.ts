import { join } from "node:path";
import { ifMissing } from "./missing.ts";

export const AGENT_INSTRUCTIONS = "Before editing, use targeted searches to identify the smallest likely set of source files and relevant checks. Read those files to confirm ownership, follow references when needed, and revise the set when evidence changes.";

// An app outside the monorepo has no checkout of Pronto, only the source
// distribution mise installed, so the reference is named by where mise put it;
// in the monorepo, mise points at plugins/pronto, which has no llms.txt.
export const AGENT_REFERENCE = "Pronto's reference is `llms.txt`: at `$(mise where github:bonisoft3/pronto)/llms.txt` when Pronto is an installed release, and at the repository root in the Pronto monorepo. It covers the program and its types, screens and bindings, each gate and how to run it directly, and what the visual gate refuses. Read it before writing `program.cue` or a screen, and search it for a failing gate's message before reading Pronto's source.";

// Earlier wordings of a paragraph, replaced in place so a reworded paragraph
// updates an app's AGENTS.md rather than appending beside the old one.
const SUPERSEDED: [string, string][] = [
  ["Pronto's reference is `llms.txt` in the installed Pronto source, at `$(mise where github:bonisoft3/pronto)/llms.txt`: the program, screens, gates and the errors each gate prints. Read it before writing `program.cue` or a screen, and search it for a failing gate's message before reading Pronto's source.", AGENT_REFERENCE],
];

const PARAGRAPHS = [AGENT_INSTRUCTIONS, AGENT_REFERENCE];

export async function writeAgentInstructions(appDir: string): Promise<void> {
  const path = join(appDir, "AGENTS.md");
  const read = await ifMissing(Deno.readTextFile(path), null);
  let existing = read;
  for (const [old, now] of SUPERSEDED) {
    if (existing?.includes(old)) existing = existing.replace(old, now);
  }
  const missing = PARAGRAPHS.filter((p) => !existing?.includes(p));
  if (missing.length === 0 && existing === read) return;
  const eol = existing?.includes("\r\n") ? "\r\n" : "\n";
  const separator = existing === null || existing.length === 0 || missing.length === 0 ? "" : existing.endsWith(eol) ? eol : eol + eol;
  const appended = missing.length === 0 ? "" : `${missing.join(eol + eol)}${eol}`;
  await Deno.writeTextFile(path, `${existing ?? ""}${separator}${appended}`);
}
