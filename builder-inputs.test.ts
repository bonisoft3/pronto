// The default builders take their inputs as `_`, so a seat a builder reads is
// required by name. The build serves its terminal's statics, and without the
// terminal it once failed deep inside the bayt builder on a non-concrete path.
// Asked of cue over testdata/emit, because a value that fails to unify cannot
// sit in the package `cue vet` holds.

const dir = new URL("./testdata/emit", import.meta.url);

async function built(expr: string): Promise<{ ok: boolean; out: string }> {
  const out = await new Deno.Command("cue", {
    args: ["export", "app-user.cue", "builder.cue", "installed-surface.cue", "optional.cue", "-e", expr],
    cwd: dir,
    stdout: "piped",
    stderr: "piped",
  }).output();
  return { ok: out.success, out: new TextDecoder().decode(out.success ? out.stdout : out.stderr).trim() };
}

let cachedWithTerminal: Promise<{ ok: boolean; out: string }> | undefined;
const withTerminal = () =>
  cachedWithTerminal ??= built(
    '{terminalStatics: #installedWithTerminal.out.terminalStatics, additionalContexts: #installedWithTerminal.out.project.targets["ci"].compose.build.additional_contexts}',
  );

Deno.test("a build without its terminal names the missing seat", async () => {
  const got = await built("(#installedBuild & {seats: {}}).out.terminalStatics");
  if (got.ok || !/required field missing: terminal/.test(got.out)) throw new Error(`exported or refused elsewhere: ${got.out}`);
});

Deno.test("a build with its terminal serves the terminal's statics", async () => {
  const got = await withTerminal();
  if (!got.ok || !/"\/omnishell\//.test(got.out)) throw new Error(`refused or no omnishell statics: ${got.out}`);
});

Deno.test("a checkout runner carries Activepieces image and source views", async () => {
  const got = await withTerminal();
  if (!got.ok) throw new Error(got.out);
  const { additionalContexts: contexts } = JSON.parse(got.out);
  for (const target of ["activepieces-image"]) {
    for (const view of ["bayt", "srcs"]) {
      const name = `libraries_mecha-${target}_${view}`;
      if (!contexts[name]?.includes(`:${name}`)) throw new Error(`runner lacks ${name}`);
    }
  }
});

Deno.test("visual integration carries authored screens outside the default directory", async () => {
  const got = await built('#installedAuthored.project.targets.integrate.srcs.globs');
  if (!got.ok) throw new Error(got.out);
  const paths: string[] = JSON.parse(got.out);
  for (const path of ["shell/shell.yaml", "screens/board.html", "styles/board.css"]) {
    if (!paths.includes(path)) throw new Error(`integration image omits ${path}`);
  }
});

// Agent runners may allocate a PTY; terminal detection must not enable a TUI.
Deno.test("automated host and replay commands explicitly disable the process-compose TUI", async () => {
  const got = await built(`{
    launch: #installedWithTerminal.out.project.targets.launch.cmd.launch.do
    integrate: #installedWithTerminal.out.project.targets.integrate.cmd.builtin.do
    replay: #installedWithTerminal.out.project.targets["ci-replay"].cmd.builtin.do
  }`);
  if (!got.ok) throw new Error(got.out);
  for (const [name, command] of Object.entries(JSON.parse(got.out) as Record<string, string>)) {
    if (!/PC_DISABLE_TUI(?:: "true"|=true)/.test(command)) throw new Error(`${name} may start an interactive TUI`);
  }
});

// Regression: launch@host printed no URL, so agents hunted for Caddy with `ss`;
// and a stack whose launch was skipped shut down with its socket while the wait
// polled for that socket for five minutes, then buried the process that died
// under its siblings' restarts.
Deno.test("launch@host names the door it serves and the commands that reach its stack, and stops waiting on one that shut down", async () => {
  const got = await built("#installedWithTerminal.out.project.targets.launch.cmd.launch.do");
  if (!got.ok) throw new Error(got.out);
  const command: string = JSON.parse(got.out);
  for (const part of [
    `parse -r 'CADDY_TLS_HOST_PORT:-(?<p>[0-9]+)'`,
    `$"https://localhost:($door_port)"`,
    `print $"launch@host: serving ($o)/"`,
    `print $"launch@host: logs: ($pc_cmd) process logs <process> -n 100"`,
    `print $"launch@host: stop: ($pc_cmd) down"`,
    `} else if $listened or (ps -l | where (($it.command? | default "") | str contains $sock) | is-empty) {`,
    `$rows | where process? == $name`,
  ]) {
    if (!command.includes(part)) throw new Error(`launch@host lacks ${part}`);
  }
});
