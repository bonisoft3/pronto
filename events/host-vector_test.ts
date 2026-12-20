// A host launch's Vector is the roster's, resolved through mise: a `vector`
// merely on PATH (Homebrew's, on an Intel Mac where mise pins none) once
// passed the guard and ran unpinned.
import { assert, assertStringIncludes } from "jsr:@std/assert@1.0.11";
import { join } from "node:path";

const here = import.meta.dirname!;

async function hostDo(): Promise<string> {
  const out = await new Deno.Command("cue", {
    args: ["export", "./testdata/emit/events", "-e", "_eventfulTargets.vector.entrypoint.do", "--out", "text"],
    cwd: join(here, ".."),
    stdout: "piped",
    stderr: "piped",
  }).output();
  if (!out.success) throw new Error(new TextDecoder().decode(out.stderr));
  return new TextDecoder().decode(out.stdout).trim();
}

const nu = new TextDecoder().decode((await new Deno.Command("sh", { args: ["-c", "command -v nu"], stdout: "piped" }).output()).stdout).trim();

/** Runs the entrypoint with only `bin` on PATH, as process-compose would. */
async function run(bin: string, work: string): Promise<{ success: boolean; out: string }> {
  const out = await new Deno.Command(nu, {
    args: ["--no-config-file", "-c", await hostDo()],
    env: { PATH: `${bin}:/usr/bin:/bin`, BAYT_LOCAL_WORK_DIR: work },
    clearEnv: true,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return { success: out.success, out: new TextDecoder().decode(out.stdout) + new TextDecoder().decode(out.stderr) };
}

async function stub(dir: string, name: string, body: string): Promise<void> {
  await Deno.writeTextFile(join(dir, name), `#!/bin/sh\n${body}\n`);
  await Deno.chmod(join(dir, name), 0o755);
}

Deno.test("a host launch refuses a Vector mise does not pin, even one on PATH", async () => {
  const dir = await Deno.makeTempDir();
  try {
    await stub(dir, "mise", "exit 1");
    await stub(dir, "vector", "echo unpinned vector ran");
    const { success, out } = await run(dir, dir);
    assert(!success, out);
    assertStringIncludes(out, "mise pins no Vector for this platform");
    assert(!out.includes("unpinned vector ran"), out);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test("a host launch execs the Vector mise resolves, on the rendered config", async () => {
  const dir = await Deno.makeTempDir();
  try {
    const pinned = join(dir, "pinned");
    await Deno.mkdir(pinned);
    await stub(pinned, "vector", `echo "pinned vector $@"; cat "$2"`);
    await stub(dir, "mise", `[ "$1" = which ] && [ "$2" = vector ] && echo ${join(pinned, "vector")} || exit 1`);
    await stub(dir, "vector", "echo unpinned vector ran");
    const { success, out } = await run(dir, dir);
    assert(success, out);
    assertStringIncludes(out, "pinned vector --config");
    assertStringIncludes(out, "uri: http://127.0.0.1:8700/batch");
    assert(!out.includes("unpinned vector ran"), out);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
