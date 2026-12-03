import { join } from "node:path";
import { exists } from "./missing.ts";

export const AGENT_INSTRUCTIONS = "Before editing, use targeted searches to identify the smallest likely set of source files and relevant checks. Read those files to confirm ownership, follow references when needed, and revise the set when evidence changes.";

// An app outside the monorepo has no checkout of Pronto, only the source
// distribution mise installed, so the reference is named by where mise put it;
// in the monorepo, mise points at plugins/pronto, which has no llms.txt.
export const AGENT_REFERENCE = "Pronto's reference is `llms.txt`: at `$(mise where github:bonisoft3/pronto)/llms.txt` when Pronto is an installed release, and at the repository root in the Pronto monorepo. It covers the program and its types, screens and bindings, each gate and how to run it directly, and what the visual gate refuses. Read it before writing `program.cue` or a screen, and search it for a failing gate's message before reading Pronto's source.";

/** The app's AGENTS.md is the author's: bootstrapped once with Pronto's two
 * paragraphs, and never read or written again. */
export async function writeAgentInstructions(appDir: string): Promise<void> {
  const path = join(appDir, "AGENTS.md");
  if (await exists(path)) return;
  await Deno.writeTextFile(path, `${AGENT_INSTRUCTIONS}\n\n${AGENT_REFERENCE}\n`);
}
