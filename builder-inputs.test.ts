// The default builders take their inputs as `_`, so a seat a builder reads is
// required by name. The build serves its terminal's statics, and without the
// terminal it once failed deep inside the bayt builder on a non-concrete path.
// Asked of cue over testdata/emit/builders, because a value that fails to unify cannot
// sit in the package `cue vet` holds.

const dir = new URL("./testdata/emit/builders", import.meta.url);

async function built(expr: string): Promise<{ ok: boolean; out: string }> {
  const out = await new Deno.Command("cue", {
    args: ["export", ".", "-e", expr],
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

Deno.test("integration checks cannot omit their app inputs silently", async () => {
  const got = await built('(#installedWithTerminal.out & {checks: legacy: {cmds: ["true"], note: "legacy"}}).project.targets["check-legacy"].srcs.globs');
  if (got.ok || !/required field missing: srcs/.test(got.out)) throw new Error(`exported or refused elsewhere: ${got.out}`);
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
  for (const path of [".pronto/shell/**", "screens/board.html", "styles/board.css"]) {
    if (!paths.includes(path)) throw new Error(`integration image omits ${path}`);
  }
});

Deno.test("host integration can select several suites without changing the isolated roster", async () => {
  const got = await built(`{
    original: #installedWithTerminal.out.project.targets.integrate.cmd.builtin.do
    shared: (#installedWithTerminal.out & {hostIntegration: suites: ["replay", "visual"]}).project.targets.integrate.cmd.builtin.do
  }`);
  if (!got.ok) throw new Error(got.out);
  const { original, shared } = JSON.parse(got.out);
  if (!original.includes("let shared_suites = []")) throw new Error("Default host roster changed");
  if (!shared.includes("let shared_suites = ['replay' 'visual']")) throw new Error("Shared suites were not emitted independently");
  const roster = (script: string) => script.split("\n").find((line: string) => line.includes("let original_suites ="));
  if (roster(original) !== roster(shared)) throw new Error("Shared selection erased the isolated roster");
  const decision = shared.split("\n").find((line: string) => line.startsWith("let shared ="));
  if (!decision) throw new Error("Missing host lifetime selection");
  const select = new Deno.Command("nu", {
    args: ["--no-config-file", "-c", `
      def shares [profile: string, shared_suites: list<string>] {
        let original_suites = [replay visual]
        ${decision}
        $shared
      }
      use std/assert
      assert (shares shared [visual])
      assert not (shares default [visual])
      assert (shares default [visual replay])
      assert not (shares isolated [visual replay])
      assert not (shares default [])
    `],
    stderr: "piped",
  });
  const selection = await select.output();
  if (!selection.success) throw new Error(new TextDecoder().decode(selection.stderr));
  const start = shared.lastIndexOf("try {", shared.indexOf("let timed_suites ="));
  const report = shared.slice(start, shared.indexOf("\n    }", start));
  const sdir = await Deno.makeTempDir();
  try {
    const log = [
      "26-12-17 23:59:58.000 INF Started command=[secret] process=database",
      "26-12-17 23:59:59.000 INF Started command=[secret] process=replay",
      "26-12-18 00:00:01.000 INF Exited exit_code=0 process=replay",
      "26-12-18 00:00:01.000 INF Started command=[secret] process=visual",
      "\x1b[90m26-12-18 00:00:04.000\x1b[0m INF Exited exit_code=0 \x1b[36mprocess=\x1b[0mvisual",
    ];
    const overlapLog = [
      "26-12-17 23:59:58.000 INF Started command=[secret] process=database",
      "26-12-17 23:59:59.000 INF Started command=[secret] process=replay",
      "26-12-18 00:00:01.000 INF Started command=[secret] process=visual",
      "26-12-18 00:00:03.000 INF Exited exit_code=0 process=replay",
      "26-12-18 00:00:04.000 INF Exited exit_code=0 process=visual",
    ];
    const outOfOrderFailedLog = [
      "26-12-17 23:59:58.000 INF Started command=[secret] process=database",
      "26-12-17 23:59:59.000 INF Started command=[secret] process=replay",
      "26-12-18 00:00:01.000 INF Started command=[secret] process=visual",
      "26-12-18 00:00:04.000 INF Exited exit_code=0 process=visual",
    ];
    for (const mode of ["ok", "overlap", "failed", "out_of_order_failed", "truncated", "malformed"]) {
      const failed = mode === "failed" || mode === "out_of_order_failed" || mode === "malformed";
      const records = mode === "malformed" ? ["bad stamp INF Started command=[] process=replay"]
        : mode === "truncated" ? log.slice(2) : mode === "overlap" ? overlapLog : mode === "out_of_order_failed" ? outOfOrderFailedLog : failed ? log.slice(0, 3) : log;
      await Deno.writeTextFile(sdir + "/pc.log", records.join("\n"));
      const script = `
        let shared = true
        let shared_suites = [replay visual]
        let suite = 'host-cycle'
        let suite_err = ${failed ? "{msg: 'failed'}" : "null"}
        let elapsed_cycle = 6sec
        let sdir = '.'
        ${report}
      `;
      const result = await new Deno.Command("nu", {
        args: ["--no-config-file", "-c", script], cwd: sdir, stdout: "piped", stderr: "piped",
      }).output();
      const lines = new TextDecoder().decode(result.stderr).trim().split(/\r?\n/);
      if (mode === "truncated" || mode === "malformed") {
        if (!result.success || !lines[0].startsWith("integrate@host timing unavailable:")) throw new Error(lines.join("\n"));
        continue;
      }
      const expected = mode === "overlap"
        ? [
          "integrate@host replay 4sec",
          "integrate@host visual 3sec",
          "integrate@host stack and teardown 1sec of 6sec",
        ]
        : mode === "out_of_order_failed"
        ? [
          "integrate@host visual 3sec",
          "integrate@host stack and teardown 3sec of 6sec",
        ]
        : [
          "integrate@host replay 2sec",
          ...(failed ? [] : ["integrate@host visual 3sec"]),
          `integrate@host stack and teardown ${failed ? 4 : 1}sec of 6sec`,
        ];
      if (!result.success || lines.join(",") !== expected.join(",")) throw new Error(lines.join("\n"));
    }
  } finally {
    await Deno.remove(sdir, { recursive: true });
  }
});

Deno.test("host integration overlaps replay with serial suites without indexing empty lists", async () => {
  const got = await built(`#installedWithTerminal.out.project.targets.integrate.cmd.builtin.do`);
  if (!got.ok) throw new Error(got.out);
  const script: string = JSON.parse(got.out);
  const start = script.indexOf("let parallel_suites =");
  const end = script.indexOf("\n\t\t# Host integration", start);
  const endAlt = script.indexOf("\n    # Host integration", start);
  const stop = end >= 0 ? end : endAlt >= 0 ? endAlt : script.indexOf("# Host integration", start);
  if (start < 0 || stop < 0) throw new Error("host integration suite graph block missing");
  const block = script.slice(start, stop);
  const cases = [
    { shared: false, pending: ["replay", "visual"], chain: {}, group: {}, suites: ["replay", "visual"] },
    {
      shared: true,
      pending: ["replay"],
      chain: {},
      group: { "host-cycle": { entrypoint: ["nu", "-c", "exit"], depends_on: { replay: { condition: "process_completed_successfully" } }, availability: { exit_on_skipped: true } } },
      suites: ["host-cycle"],
    },
    {
      shared: true,
      pending: ["visual", "api"],
      chain: { api: { depends_on: { visual: { condition: "process_completed_successfully" } } } },
      group: { "host-cycle": { entrypoint: ["nu", "-c", "exit"], depends_on: { api: { condition: "process_completed_successfully" } }, availability: { exit_on_skipped: true } } },
      suites: ["host-cycle"],
    },
    {
      shared: true,
      pending: ["replay", "visual", "api"],
      chain: { api: { depends_on: { visual: { condition: "process_completed_successfully" } } } },
      native_after: {},
      group: { "host-cycle": { entrypoint: ["nu", "-c", "exit"], depends_on: { replay: { condition: "process_completed_successfully" }, api: { condition: "process_completed_successfully" } }, availability: { exit_on_skipped: true } } },
      suites: ["host-cycle"],
    },
    {
      shared: true,
      pending: ["replay", "visual", "check-mecha-native"],
      chain: { "check-mecha-native": { depends_on: { visual: { condition: "process_completed_successfully" } } } },
      native_after: { "check-mecha-native": { depends_on: { replay: { condition: "process_completed_successfully" } } } },
      group: { "host-cycle": { entrypoint: ["nu", "-c", "exit"], depends_on: { replay: { condition: "process_completed_successfully" }, "check-mecha-native": { condition: "process_completed_successfully" } }, availability: { exit_on_skipped: true } } },
      suites: ["host-cycle"],
    },
    {
      shared: true,
      pending: ["replay", "check-renderer", "visual", "check-mecha-native"],
      chain: {
        visual: { depends_on: { "check-renderer": { condition: "process_completed_successfully" } } },
        "check-mecha-native": { depends_on: { visual: { condition: "process_completed_successfully" } } },
      },
      replay_after: { replay: { depends_on: { "check-renderer": { condition: "process_completed_successfully" } } } },
      native_after: { "check-mecha-native": { depends_on: { replay: { condition: "process_completed_successfully" } } } },
      group: { "host-cycle": { entrypoint: ["nu", "-c", "exit"], depends_on: { replay: { condition: "process_completed_successfully" }, "check-mecha-native": { condition: "process_completed_successfully" } }, availability: { exit_on_skipped: true } } },
      suites: ["host-cycle"],
    },
    {
      shared: true,
      pending: ["replay", "check-renderer", "visual"],
      chain: { visual: { depends_on: { "check-renderer": { condition: "process_completed_successfully" } } } },
      replay_after: { replay: { depends_on: { "check-renderer": { condition: "process_completed_successfully" } } } },
      native_after: {},
      group: { "host-cycle": { entrypoint: ["nu", "-c", "exit"], depends_on: { replay: { condition: "process_completed_successfully" }, visual: { condition: "process_completed_successfully" } }, availability: { exit_on_skipped: true } } },
      suites: ["host-cycle"],
    },
    {
      shared: true,
      pending: ["replay", "check-mecha-native", "check-renderer"],
      chain: { "check-renderer": { depends_on: { "check-mecha-native": { condition: "process_completed_successfully" } } } },
      replay_after: {},
      native_after: { "check-mecha-native": { depends_on: { replay: { condition: "process_completed_successfully" } } } },
      group: { "host-cycle": { entrypoint: ["nu", "-c", "exit"], depends_on: { replay: { condition: "process_completed_successfully" }, "check-renderer": { condition: "process_completed_successfully" } }, availability: { exit_on_skipped: true } } },
      suites: ["host-cycle"],
    },
  ];
  for (const c of cases) {
    const nuScript = [
      `let shared = ${c.shared}`,
      `let pending = ${JSON.stringify(c.pending)}`,
      `let shared_suites = (if $shared { $pending } else { [] })`,
      block,
      `{ chain: $chain, replay_after: $replay_after, native_after: $native_after, group: $group, suites: $suites } | to json -r`,
    ].join("\n");
    const run = await new Deno.Command("nu", { args: ["--no-config-file", "-c", nuScript], stdout: "piped", stderr: "piped" }).output();
    if (!run.success) throw new Error(new TextDecoder().decode(run.stderr));
    const parsed = JSON.parse(new TextDecoder().decode(run.stdout));
    const want = { chain: c.chain, replay_after: c.replay_after ?? {}, native_after: c.native_after ?? {}, group: c.group, suites: c.suites };
    if (JSON.stringify(parsed) !== JSON.stringify(want)) {
      throw new Error(`unexpected graph for ${JSON.stringify(c.pending)}: ${JSON.stringify(parsed)}`);
    }
  }
  const replayGot = await built('#installedWithTerminal.out.project.targets.replay');
  if (!replayGot.ok) throw new Error(replayGot.out);
  const replayTarget = JSON.parse(replayGot.out) as { entrypoint: { do: string; env: Record<string, unknown> } };
  if (!replayTarget.entrypoint.do.includes("PRONTO_REPLAY_ISOLATED_DIR: $work") || !replayTarget.entrypoint.do.includes("--allow-net=127.0.0.1")) {
    throw new Error("host replay target must run against an isolated postgres cluster");
  }
  if (!String(replayTarget.entrypoint.env.PRONTO_REPLAY_PG_ARGS ?? "").includes("pg_ivm")) {
    throw new Error("host replay target must forward mecha postgres args");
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

let cachedLaunchDo: Promise<{ ok: boolean; out: string }> | undefined;
const launchDo = () =>
  cachedLaunchDo ??= built("#installedWithTerminal.out.project.targets.launch.cmd.launch.do");

// Regression: launch@host printed no URL, so agents hunted for Caddy with `ss`;
// a stack whose launch was skipped shut down with its socket while the wait
// polled for that socket for five minutes, then buried the process that died
// under its siblings' restarts; and stopping a stack meant copying a
// process-compose line from the launch output.
Deno.test("launch@host names the door it serves and the commands that reach its stack, and stops waiting on one that shut down", async () => {
  const got = await launchDo();
  if (!got.ok) throw new Error(got.out);
  const command: string = JSON.parse(got.out);
  for (const part of [
    `parse -r 'CADDY_TLS_HOST_PORT:-(?<p>[0-9]+)'`,
    `path join development-door.ts`,
    `merge $door.env`,
    `print $"launch@host: serving ($o)/"`,
    `print $"launch@host: logs: ($pc_cmd) process logs <process> -n 100"`,
    `print "launch@host: stop: sayt launch@host --down"`,
    `if "--down" in $arguments { exit 0 }`,
    `} else if $listened or (ps -l | where (($it.command? | default "") | str contains $sock) | is-empty) {`,
    `$rows | where process? == $name`,
  ]) {
    if (!command.includes(part)) throw new Error(`launch@host lacks ${part}`);
  }
});

// Regression: `--down` swallowed a failed `process-compose down`, then removed
// the socket and state file it would need to retry, so a supervisor that
// refused to stop was reported stopped and left orphaned. A stack that no
// longer answers is gone and its leftovers go; one that still answers keeps
// them and fails the command.
Deno.test("launch@host keeps a live stack's socket and state when it fails to stop it", async () => {
  const got = await launchDo();
  if (!got.ok) throw new Error(got.out);
  const command: string = JSON.parse(got.out);
  for (const part of [
    `let down = (do { ^$pc_bin ...$prev_conn down } | complete)`,
    `if $down.exit_code != 0 and (do { ^$pc_bin ...$prev_conn process list } | complete).exit_code == 0 {`,
    `its socket and state stay for a retry`,
  ]) {
    if (!command.includes(part)) throw new Error(`launch@host lacks ${part}`);
  }
  if (command.includes(`try { ^$pc_bin ...$prev_conn down } catch { }`)) throw new Error("launch@host still swallows a failed down");
});

// Regression: nushell's `into int -r 16` still honors a leading `0b` as a
// binary radix prefix, so ~1 path in 256 (any sha256 starting with `0b`)
// either failed `Can't convert to int` or misparsed binary digits.
Deno.test("launch@host parses 0b-prefixed path hashes as hexadecimal ports", async () => {
  const got = await launchDo();
  if (!got.ok) throw new Error(got.out);
  const command: string = JSON.parse(got.out);
  if (command.includes("into int -r 16")) {
    throw new Error("launch@host uses `into int -r 16`, which treats `0b` prefixes as binary");
  }
  const lines = command.split("\n");
  const bindings = ["let h_int = ", "let def_port = ", "let start_p = "].map((prefix) => {
    const line = lines.find((l) => l.startsWith(prefix));
    if (!line) throw new Error(`launch@host lacks \`${prefix}...\``);
    return line;
  });
  for (const prefix of ["0b1a2f3", "0b01010"]) {
    const h = prefix.padEnd(64, "0");
    const script = [`let h = "${h}"`, ...bindings, `{ def_port: $def_port, start_p: $start_p } | to json -r`].join("\n");
    const run = await new Deno.Command("nu", { args: ["-c", script], stdout: "piped", stderr: "piped" }).output();
    if (!run.success) {
      throw new Error(`nu failed for ${prefix}: ${new TextDecoder().decode(run.stderr)}`);
    }
    const parsed = JSON.parse(new TextDecoder().decode(run.stdout)) as { def_port: string; start_p: number };
    const n = parseInt(prefix, 16);
    const wantDef = String(28000 + (n % 9000));
    const wantStart = 20000 + (n % 7000);
    if (parsed.def_port !== wantDef || parsed.start_p !== wantStart) {
      throw new Error(`ports for ${prefix}: got ${JSON.stringify(parsed)}, want def_port=${wantDef} start_p=${wantStart}`);
    }
  }
});

// Regression: host work preparation interpolated unescaped directories into
// Nushell `glob` (failing on paths containing `(` or `[`), and treated door
// attribute names/values as raw regex and `$` capture replacements.
Deno.test("launch@host escapes serving attribute regex/$ metacharacters and globs inside bracketed work paths", async () => {
  const got = await launchDo();
  if (!got.ok) throw new Error(got.out);
  const command: string = JSON.parse(got.out);
  if (/glob \(\$|glob \$"/.test(command)) {
    throw new Error("launch@host interpolates a directory path directly into `glob`");
  }
  const start = command.indexOf("for d in $serving.attributes {");
  const end = command.indexOf("let request = ($served_dir");
  if (start < 0 || end < 0) throw new Error("launch@host lacks serving.attributes block");
  const block = command.slice(start, end);
  const root = await Deno.makeTempDir({ prefix: "pronto-host-(1)-[a]-" });
  try {
    const tree = `${root}/tree`;
    await Deno.mkdir(tree, { recursive: true });
    await Deno.writeTextFile(`${tree}/index.html`, `<div data-x.y="old" data-xay="untouched"></div>\n`);
    const script = [
      `let tree_dir = ${JSON.stringify(tree)}`,
      `let serving = { attributes: [{ name: "data-x.y", value: "a$1+b?c.d", hatch: "door" }] }`,
      block,
    ].join("\n");
    const run = await new Deno.Command("nu", { args: ["-c", script], stdout: "piped", stderr: "piped" }).output();
    if (!run.success) throw new Error(new TextDecoder().decode(run.stderr));
    const html = await Deno.readTextFile(`${tree}/index.html`);
    if (html !== `<div data-x.y="a$1+b?c.d" data-xay="untouched"></div>\n`) {
      throw new Error(`unexpected rewritten html: ${html}`);
    }
  } finally {
    await Deno.remove(root, { recursive: true });
  }
});

Deno.test("Docker batches preserve priority, skip cached runners and forward flags", async () => {
  const result = await new Deno.Command("cue", {
    cwd: dir,
    args: [
      "export", ".",
      "-e", "[integrationGroupsSamePriority, integrationKeepsLaterPriority]",
    ],
  }).output();
  const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes).trim();
  if (!result.success) throw new Error(decode(result.stderr));
  const [batch, later] = JSON.parse(decode(result.stdout));
  const cwd = await Deno.makeTempDir();
  try {
    await Deno.writeTextFile(cwd + "/integrate.nu", 'export def --wrapped main [...args] { print ($args | str join " ") }');
    for (const [command, hits, expected] of [
      [batch, [], "ci-first,ci-second"],
      [batch, ["check-first"], "ci-second"],
      [batch, ["check-first", "check-second"], ""],
      [later, ["check-second"], "ci-last"],
    ] as const) {
      const run = await new Deno.Command("nu", {
        cwd,
        args: ["-I", cwd, "-c", command + " --jobs 3"],
        env: { PRONTO_CACHED_CHECKS: JSON.stringify(hits) },
      }).output();
      const want = expected && "--bake --no-up --with-buildx --target " + expected + " --jobs 3";
      if (!run.success || decode(run.stdout) !== want) throw new Error(decode(run.stderr) || JSON.stringify({ want, got: decode(run.stdout) }));
    }
  } finally {
    await Deno.remove(cwd, { recursive: true });
  }
});
