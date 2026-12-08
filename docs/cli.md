# The CLI tier

A command-line program written as pronto writes a server machine: each
utility's control flow is a `#Machine` in CUE, its guards and reductions are
Rust rules, and everything it does outside itself is a row a thin host
performs. The monorepo's `apps/prontobox` is the program this
was built with.

## What a program writes

- `program.cue`: a `pronto.#CliApp` naming each utility's machine, and
  `out: pronto.#cliEmit & {app: code}` ([cli-tier.cue](../cli-tier.cue)). A machine's
  events are the host's: `start` (the arguments), `stdin`, `entries` (a stat
  or a listing), `done` (a completion or status), `error`, `changed`, `data`
  (a file read chunk), and `tick` (a due timer firing).
- One machine per utility (or shared CUE machine templates), in the subset the
  interpreter runs: `on` with one transition per event and guard lists,
  `always` alternatives, compound states (`initial` + child states), `reenter: true`,
  `after` timers with named `delays`, and final states. A guarded choice after an
  event is an `always` list in the state it lands in. Invoked actors and database
  guards are the server tiers' and do not load.
- A Rust crate, `#![no_std]` and `#![forbid(unsafe_code)]`, implementing
  `pronto_cli::chart::Rules` for each utility by the names its chart uses
  (`delay_ms` providing named `after` durations), and `applet(name)` choosing
  one. A reduction asks the host for what it needs by writing rows
  ([proto.rs](../cli/core/src/proto.rs)): stdin/stdout/stderr, stat (`STAT`,
  `STAT_FOLLOW`), `LIST`, `WATCH`/`NEXT`, file reads (`OPEN_READ`, `READ_FILE`,
  `CLOSE_FILE`, `SEEK_START`), owned temporary writes with source
  preconditions (`TEMP_CREATE`, `WRITE_FILE`, `COMMIT_TEMP`), confined
  filesystem & metadata operations (`MKDIR`, `RENAME`, `UNLINK`, `SET_META`,
  `CHOWN`, `SYMLINK`, `LINK`, `READLINK`, `REALPATH`, `STATFS`, `SYNC`,
  `MKFIFO`, `TRUNCATE`), recorded Newtonian time & timers (`CLOCK`,
  `ARM_TIMER`, `CANCEL_TIMERS`, `AWAIT_TICK`), and confined host helpers
  (`GET_ENV`, `ENTROPY`, `GET_CWD`, `YIELD`).
- `abi/`, a staticlib of one line: `pronto_cli_abi::export!(crate::applet)`
  (or `pronto_cli_abi::export_with_guest!(crate::applet_with_guest)` when the
  program bundles an optional `guest/`). It is the only unsafe code a program
  links ([abi](../cli/abi/src/lib.rs)). The program is a Cargo workspace of
  its own, which a container holding the app and pronto's trees builds whole.
- Optional `guest/`: a `wasm32-unknown-unknown` `cdylib` crate compiled to an
  import-free WebAssembly module (`dist/wasm/<app>.wasm`) so `std` crates stay
  isolated from ambient OS authority and hash nondeterminism. [build.ts](../cli/build.ts)
  rejects any non-empty `WebAssembly.Module.imports`, lowers the module to C via
  pinned `wabt` `1.0.42` `wasm2c`, compiles the C runtime and
  [guest.c](../cli/host/guest.c) with `-DWASM_RT_USE_MMAP=0 -DWASM_RT_USE_SEGUE=0`
  and links them into the binary behind `GuestStep` ([machine.rs](../cli/core/src/machine.rs)).
- `.mise.toml`, with Rust and Zig beside the loop's tools, and `saytw`.

## What pronto does with it

- `#cliEmit` emits what a web program's `#emit` does for the loop and the
  build, and the charts:
  - `.pronto/charts.json`: each machine as `#Reducer` flattens it, with its
    XState configuration beside it for conformance testing;
  - `.pronto/charts.min.json`: the compact runtime charts JSON embedded into
    the binary;
  - `.say.yaml` and `.vscode/tasks.json`, from sayt's loop seat: `generate`
    runs [write.ts](../cli/write.ts), `build` runs [build.ts](../cli/build.ts),
    `release` runs `build.ts --all --package` to archive every platform (`.tar.gz`
    on Linux/macOS, `.zip` on Windows) and `checksums.txt` under `dist/release/`,
    and the program's `checks` are its `lint`, `test` and `integrate`;
  - `.goreleaser.yaml` and `.github/workflows/cd.yml`, which Copybara moves to
    the mirror root so tagged releases build and publish GitHub Release assets;
  - `bayt.json`, the build graph ([#CliBuild](../builders/bayt.cue)): the pinned
    toolchain with, in the monorepo, pronto's trees, then generate, lint,
    build, test and integrate, each check also its stage's RUN; `bayt.cue`
    points bayt at it, and `compose.yaml` at what bayt writes.
- `cli/write.ts` writes them, projecting the verbs onto bayt's gates as
  `write.ts` does a web program's, and in a checkout `mise.local.toml`, which
  pins pronto, bayt and sayt to their trees. So `./saytw setup`, `doctor`,
  `generate`, `lint`, `build`, `test`, `launch`, `launch@host`, `integrate`,
  `integrate@host` and `release` are a CLI program's as they are any app's,
  and CI takes it up by its `bayt.cue`. (`launch` brings up a container with
  the binary installed at `/usr/local/bin/<app>` via sayt's default `launch.nu`;
  `launch@host` runs the host binary directly.)
- Outside the monorepo (in a mirror or against an installed pronto),
  [build.ts](../cli/build.ts) stages Cargo manifests into `target/pronto-stage`
  with path dependencies rewritten to the active pronto tree so committed
  manifests stay clean.
- The binary embeds the charts and [interprets](../cli/core/src/chart.rs)
  them. A chart naming a guard or reduction its rules do not implement
  refuses to start, and an `always` arrow back to its own state does not
  load: XState checks `always` again only when something it sees has
  changed, and the context is the rules', which it does not see.
- `build.ts` links one binary per platform, against the system's libc / CRT: the
  program's staticlib, libuv from its pinned tarball compiled by `zig cc`,
  any compiled `guest/` objects plus `-lm` (on Unix) or Win32 system libraries
  (on Windows), and the [host](../cli/host/host.zig)
  in Zig over [uv.c](../cli/host/uv.c), libuv behind plain types. It fetches a
  platform's Rust standard library (and `wasm32-unknown-unknown` when `guest/`
  exists) with `rustup target add`, as it fetches libuv and `wabt`. On Linux
  and macOS, the binary runs the utility it is called as, or the one its first
  argument names, as busybox's do (`dist/<platform>/` holds it and a link per
  utility); on Windows, it runs as `<app>.exe <utility> [args...]` without
  per-utility symlinks. Only a program with a utility that watches links
  libuv's event loop.
- The host confines every path to the working directory — via
  `openat2(RESOLVE_BENEATH)` on Linux, a component-by-component walk on macOS,
  and a component-by-component walk + `GetFinalPathNameByHandleW` verification
  (plus rejection of `:`, drive paths, and reserved DOS device names) on
  Windows — so symlinks inside the working directory cannot escape it. It records
  a run with `--ledger FILE`, replays it with `--replay FILE` performing
  nothing, resumes an interrupted run with `--resume FILE` (replaying until
  EOF then switching live), pins the Newtonian starting epoch with
  `--clock EPOCH_MS`, fast-forwards virtual timers without sleeping via
  `--fast-time`, holds before the first write with `--hold`, forces
  cross-device fallback with `--exdev`, appends every arrow each chart takes when
  `PRONTO_CHART_TRACE=FILE` is set, and logs full request/response, timer, and
  stdout records when `PRONTO_EFFECT_LOG=FILE` is set. Every time observation
  (`CLOCK` and `tick`) is recorded in the ledger so `--replay` is deterministic.

## Coverage

Two checks, each a test the program runs:

- [conformance.ts](../cli/conformance.ts) stands each chart in a state
  (including compound states and `after` delays via XState's `SimulatedClock`),
  scripts the answers to the guards it asks, delivers one event, and requires
  the guards asked, the reductions run and the state come to rest in to be
  XState's, through every binary's `pronto-conformance` utility. One case
  takes each arrow, one refuses each guarded event, one has each resting
  state ignore each event it does not take.
- The program's own tests run its utilities with `PRONTO_CHART_TRACE` set
  and require every arrow of every chart to have been taken.

## Platforms

`linux-x64` and `linux-arm64` against glibc 2.36, `macos-arm64` and
`macos-x64`, and `windows-x64` and `windows-arm64` against MinGW-w64 UCRT
(`*-pc-windows-gnullvm`). Static musl and a Cosmopolitan build are not built.
The alternatives measured are [[decisions/2026-11-27-pronto-cli|the CLI record]]'s.
