# Monorepo mode

A pronto app lives in two places: in the monorepo at `apps/<app>`, where it
runs against the platform's trees at HEAD, and in its mirror,
`bonisoft3/<app>`, where it runs against the releases it pins. Its generated
files are the same bytes in both. What differs is a handful of monorepo-only
files that Copybara leaves out, and what mise resolves the pinned tools to.
This page is the contract. The design that introduced it is
[[archive/2026-10-03-regenerable-mirror-design|golaberto's mirror is an installed app]].

## Two layouts, one set of files

The platform is pronto, omnishell, mecha, bayt and sayt, each released as a
mise tool and a CUE module. An app's `.mise.toml` pins the tools and
`mise.lock` locks them; bootstrap's generate writes both. They are the same in
both layouts.

`write.ts` writes `mise.local.toml` where a CUE module above the app holds
the running pronto at `plugins/pronto`, which is the monorepo. It holds:

- **`path:` overrides** for the five tools, pointing at `../../plugins/pronto`,
  `../../plugins/omnishell`, `../../libraries/mecha`, `../../plugins/bayt`
  and `../../plugins/sayt`. mise layers the file over `.mise.toml`, and its
  `path:` versions win.
- **`MONOREPO_COMPOSE_MODE=service`**, the one switch for what cannot run a
  command (see [the switch](#images-the-switch)).
- **`BAYT_RUNTIME` and `COMPOSE_PROJECT_NAME`**: the checkout's bayt runtime
  and the per-checkout compose project.

pronto writes `cue.mod/local-module.cue` beside it for an app that is a CUE
module: each platform module the app's `module.cue` requires, replaced with
the checkout's tree. CUE reads the file for the main module only, so the
app's imports name `github.com/bonisoft3/<x>` in both layouts.

In the same checkout, Pronto writes `bayt.local.json`. Targets that read
`mise.local.toml` or CUE files depend on the workspace's public
`pronto-sources:srcs` view. This is the same compiler source set Docker
copies. A compiler edit invalidates the app's tests, while changes confined
to docs, README and SPEC files, spikes, workflow definitions and excluded
fixtures leave them warm. Keep compiler inputs outside those exclusions.
A host tool can read a file that Docker never copied and Bayt never hashed.
If generation needs such a file, change `#CompilerSources` in
`builders/bayt.cue` and regenerate the workspace Bayt files.

An app without its own module inherits the checkout's CUE overrides.
Bayt hashes the nearest module files for CUE inputs. Replacements outside
the compiler view contribute their own trees. Installed apps keep the
same target definitions and use their pinned tools.

Go Task checks an app's whole-test stamp at `.task/bayt/test.hash`.
Bayt includes the platform, arguments, effective seed, fuel limits,
profile and case filter in test reuse. An explicit `BATTERY_SEED` wins
over `GITHUB_SHA`. With neither set, an unchanged local run can reuse
the previous success. Set `BAYT_CACHE_ENABLED=false` to force execution
and produce fresh reports. A forced run clears prior stamps for the
checks it runs, even if a check fails.

Pronto excludes battery, Mecha and screen guard reports under
`.pronto/development/` from broad program inputs. The generated ignore
file travels with the checkout so the first test run has the same rules
as later runs. SQL replay checks the Mecha reports explicitly and
regenerates missing evidence even when the producing rule has a stamp.

Ordinary PRs, Trunk and main share a regression seed,
`repo-<repository ID>-regression-v1`. Set the `BATTERY_SEED` Actions variable
to rotate it. To explore independently, run the `ci` workflow manually.
An empty seed uses the run ID. Supply that same value to replay it.
Seeded Bayt targets and the app pass markers include the resolved seed.

Main can reuse a successful Trunk validation of the same Git tree and
seed for two days. Rerunning main bypasses
whole-tree reuse and retains the normal per-app and Bayt caches.
Trunk supersedes ordinary PR runs for matching heads in its batch.

Only Trunk runs the Windows stack and Pronto’s edge and Cloudflare compatibility
checks. It also runs Pronto distribution and Bayt healthchecks when their
inputs change. A direct push to main or a manual CI run bypasses these checks.
Trunk publishes Bayt results and app verdicts. GitHub scopes Actions cache
writes to the queue PR, so main-scoped caches such as Playwright browsers
are refreshed only when the corresponding jobs run on main.

CI restores the Bayt stack’s rule stamps from `.task/bayt/units` together with the
two Mecha coverage reports used for replay. A successful rule can be
reused even if a sibling failed.

Pronto applies `bayt.cache.test` to each `#TestSuites` target. The
target owns the suite verdict. When the whole gate misses, its rules
delegate to their targets without a second rule stamp. Unit suites and integration checks share Bayt's local
`tests/` directory across worktrees. CI archives that directory separately
from build artifacts. Returning to an earlier fingerprint can reuse its
success even after intervening edits.

Host and Docker integration use separate keys. CI also restores the
integration target stamp. A hit skips stack startup. On a miss, Pronto compares
direct file digests with the previous plan in `.task/bayt/<target>.inputs.json`.
It reports changed paths, dependency or invocation changes, or a missing
passing result. The comparison never controls whether a check runs.
CI saves small results in Actions. Apps do not share verdicts through Depot's
cache: its token exists only on Depot's runners, and CI runs on GitHub's.
Only main publishes host runtimes, browsers and download caches.

On a target miss, Pronto uses Bayt to fingerprint the shared stack and
environment once, then combines that fingerprint with each selected
`build.checks` runner's declared sources. List every test helper and fixture
a runner reads in its `srcs`. A change under `tests/` reruns the checks that
declare it. Replay and visual have their own keys. Docker batches
the remaining runners by priority. Host preserves the selected roster's
order, so a shared check must be able to run without any earlier check
setting up its fixtures. Passing arguments bypasses per-check reuse.
`--no-cache` or `BAYT_CACHE_ENABLED=false` clears matching local check results.

## Exploration budgets

The same selectors run locally and in CI. Unset or `max` runs the entire
battery. A finite budget adds cases to its mandatory checks. At a given
`BATTERY_SEED`, increasing fuel retains earlier cases. A sampled verdict
cannot satisfy a full run.

| Budget | Ordinary PR | Always exercised |
| --- | ---: | --- |
| `OMNISHELL_GENERATED_FUEL` | 15 | One draw per module, declared examples and guard witnesses |
| `SCREEN_GENERATED_FUEL` | 8 | First visual route at every width |
| `REPLAY_FUEL` | 1 | Fresh bootstrap and migration restart |

Trunk, main and manual runs use full fuel. To reproduce a sample locally,
set those budgets and the same `BATTERY_SEED`. Mutation output discovery
keeps its full search. A sample comparing no histories expands to the
full comparison.

The visual battery spends one unit per additional route and viewport
pair. Golaberto independently uses the screen budget for authored browser
scenarios, keeping a live chances read and an editor save at zero. Pass
optional cases to `generatedCases` from
`@bonisoft3/omnishell/test/generated-fuel.ts` with
`generatedFuel("SCREEN_GENERATED_FUEL")`. It samples without replacement
and returns cases in declaration order. For a unit suite using the default
draw budget, declare the suite seeded and include
`OMNISHELL_GENERATED_FUEL` in its environment.

Replay spends one unit per retained upgrade in `tests/replay.json`.
It checks the fixture definitions, SQL file availability and migration
names even when the upgrade itself is outside the sample.

When using `screenMatrix` in a custom browser check, declare
`BATTERY_SEED` and `SCREEN_GENERATED_FUEL` in `build.checks.<name>.env`
as in Golaberto. Only the built-in visual check and checks declaring
the screen budget invalidate their integration stamps when it changes.

See [[compiler#The ladder]] for the gate order.

Checks outside `#TestSuites` share the gate’s inputs by default.
For rules that exercise compiled output, use
`unit: pronto.#CompiledUnit & {files: ["tests/ledger.ts"], seeded: false}`.
This keeps runtime files shared and omits CUE sources, compiler facts,
the release digest and prerequisite hashes. Generation and build still
run first. Keep the default for checks that read those inputs directly,
invoke CUE over the app or depend on products outside the gate snapshot.

The compiler scopes Omnishell and screen guard checks to emitted shell
and verification files, route assets, modules and their runtime inputs.
Mecha coverage requires a matching local stamp and the reports named in
`unit.outputs`. Appending commands to a coverage rule restores the broad
default unless the app declares the complete rule safe for compiled reuse.

Declare `unit.files`
on a test check only for files read exclusively by that check. A change
to one of those files reruns its group. Keep shared helpers and fixtures
in the common inputs. Set `unit.seeded: false` only when the entire
group is independent of the exploration seed. See Golaberto's
`machine-coverage.cue` and `program_checks.cue`.

Sampling visual pairs and retained upgrades uses the seed even when the
fixture itself is unseeded. Full runs follow the fixture declaration.
A `tests/visual*.ts` fixture or `tests/replay.json` makes its check
seeded by default. Set `build.fixtureSeeds.visual` or
`build.fixtureSeeds.replay` to `false` only if the fixture and its helpers
are independent of the seed. Set it to `true` for a custom entrypoint
that consumes the seed.

For expensive, verdict-only suites in web apps, `pronto.#TestSuites`
pairs each rule in `checks` with a host Taskfile target in `targets`.
Wire those maps into `loop.surface.checks` and `build.project.targets`.
See Idioms for a single handler suite and Plausible for shared dashboard
inputs across seeded and authored batteries.

Suites default to `verb: "test"`. Use `verb: "integrate"` for a standalone
integration rule such as Snapcards’ Cortex catalog. It runs as an
`integrate-<name>` task with its own inputs and verdict. Use ordinary
string paths in its `srcs`. Private entrypoints and `unit` metadata apply
only to unit tests. Checks that depend on a running app belong in
`build.checks` so the stack and its inputs participate in the key.

The outer gate runs generation first. Each suite can then skip on unchanged
generated bytes even when the CUE source changed. Adding a dependency on
`:generate` would include the whole program in the key again.

List all inputs in `srcs`, including the test itself, shared helpers,
fixtures, locks and generated files. Mark an exclusive unit test entrypoint
inside that list, as in `srcs: [{private: "tests/ledger.test.ts"}, "tests/helpers.ts"]`.
Both paths enter the target fingerprint. Only the helper enters the
shared fingerprint used by other checks. A private path must exist and
must never be a dependency of an unrelated check. Keep globs shared.
Reuse shared lists through CUE. For Linkedom checks, start with
`(pronto.#ScreenBattery & {"code": code}).srcs` for the emitted shell, messages
and the local files named by its routes. Add the browser entry explicitly
if a test reads it. Pronto includes the mise
configuration and lock. Declare environment variables such as fuel controls
in `env` only on the suites that consume them. The enclosing test target
tracks their union. Seeded suites also track the battery seed
and use the commit SHA only when no explicit seed is set.
Pronto forwards each suite's list as `unit.env`. An explicit empty list
opts out of battery options. Rules without a list retain all options.
Target environment inputs outside the union stay shared across rules.
The `seeded` flag controls the seed independently.

Write `do` as a Nushell command under mise (`#Platforms.check`).
Selectors are forwarded to its final command unless `args: false`.
Keep ordinary rules for suites with unknown inputs or required side
effects such as writing a report on each invocation. CLI apps also use
ordinary rules because their Docker stages execute check commands directly
without Sayt’s Nushell modules.

Copybara's `installed_app` publishes `apps/<app>/**` at the mirror's root. It
leaves out `bayt.local.json`, `mise.local.toml`, `mise.local.lock`,
`cue.mod/local-module.cue` and `monorepo/service.yaml`. It edits no file.

## App CI requirements

The app matrix discovers each `apps/*/bayt.cue`. Declare dependencies in
`setup` and checks in the app's test or integration rules so local runs
exercise the same checks. CI derives Kubernetes releases from `config.json`
and enables native image builds for projects with a `ci-android` target.

For prerequisites that must run on each new runner, add a rule to
`loop.surface.sayYaml.say.setup.rulemap`. Keep runner-only side effects
conditional on the CI environment. A cached test verdict cannot restore
a previous machine's configuration.

## MiniZinc contracts

Declare each test model in `code.state.oracles`. The key is its path under
`tests/`. Pronto emits the bindings in `.pronto/check-inputs.json` and includes
the model and adjacent JSON in the relevant battery inputs. Undeclared models
are ignored.

```cue
code: state: oracles: {
    "tests/archive-week.mzn": {
        kind: "handler", src: "shell/handlers/archive-week.js"
        event: "value", input: "iso-date", output: "iso-date"
    }
}
```

A self-contained model emits one solution with a JSON triple per line,
for example `["archive-week",[2024,3,1],[2024,2,26]]`. The name matches the
model basename. Each input is distinct. Both vectors contain safe integers.

Compile from the monorepo root with MiniZinc 2.11.1 and Gecode on PATH.

```sh
deno run --no-config --allow-run=minizinc --allow-read --allow-write \
  plugins/pronto/minizinc.ts apps/golaberto/tests/archive-week.mzn
```

Commit the model and generated JSON together. The tests check their digest.
Recompile when reviewing changes to verify the solver output.

### Jessie handlers

The generated `handler-contracts` check evaluates each handler once in the
Omnishell interpreter. Bind the input string to a field of `event` or the
first context `item`. Inputs use Unicode `codepoints` or an `iso-date`
triple. Outputs use `iso-date` or a single `boolean` bit. Kandor exercises
both name validators this way. The default budget is 64 cases per handler.
`MECHA_GENERATED_FUEL=max` runs all cases. Zero still checks the digest.

### SQL observations

Each SQL binding uses the same model format. Mecha records observations
in the local SQL report and compares them during native replay.

- `snapshot` mounts one screen for a reader. Snapcards checks ownership
  markers and Golaberto checks the overflow row on its competitions page.
- `list` checks the visible keys and labels before and after screen creates.
  Kandor checks the current organization and the switch destinations.
  Both screen kinds declare ordered CSS regions and use a fact view in
  `tests/mecha-seed.sql`. See [libraries/mecha/docs/machine-testing](https://github.com/bonisoft3/mecha/blob/v0.84.0/docs/machine-testing.md).
- `insert` checks scoped string uniqueness. Kandor declares
  `{kind: "insert", entity: "Machine", scope: "organization_id", field: "name"}`.
  Each input is `[sameScope, sameValue]` with binary flags. The result is the
  second insert's row count. Two readers in `machine_test.screen_readers`
  must insert into different scopes. Defaults or triggers supply all other
  fields. Each probe starts from the same baseline.
- `scenario` names an observation function with `observe`. The fixture
  defines `machine_test.<function>(integer[]) RETURNS integer[]`. Mecha
  runs each input in isolation and compares the result with the entire
  expected vector. Kandor's `machine_removal` pairs two devices, removes
  one and checks both devices' admission and row visibility.

## Commands find the platform with `mise where`

The platform is pronto, omnishell and mecha; apps run on mecha and omnishell,
and pronto compiles them. Nothing imports pronto as a library, tests included:
pronto emits files into the app or runs as a command. One rule resolves every
cross-tree module: **a command that runs code of another tree passes that
tree's own Deno config and lock, found as the command runs with `mise where
github:bonisoft3/<tree>`.** In the monorepo `mise where` resolves through
`mise.local.toml`'s `path:` override to the checkout's tree; in a mirror, to
the pinned release. The caller's own imports are relative or full `npm:` and
`jsr:` specifiers; the dependency's config maps its own name onto itself
(omnishell's `test/deno.json` maps `@bonisoft3/omnishell/` to `../`, mecha's
`packages/mecha-browser/cluster.deno.json` maps `@bonisoft3/mecha/` to
`../../`), so its specifiers resolve inside its own tree, wherever it sits.

Every generated command follows the rule, with `run-mise where` in a sayt rule
and `^mise where` beside the stack (`#Platform` in `platform.cue`). The build
verbs run pronto's scripts under `($pronto | path join deno.json)`, bundles
under `bundle/deno.json`, the compute check under mecha's
`services/compute/deno.json`. Use `#ScreenBattery` for tests that import
Omnishell under its frozen `test/deno.json` and `test/deno.lock`.
Use `.rule` in a Sayt rule and `.check` inside a Bayt target.

```cue
loop: surface: checks: "screens": {
	verb: "test"
	cmds: ["\(pronto.#ScreenBattery.rule); deno test \(pronto.#ScreenBattery.flags) --allow-env --allow-read tests/screens.test.ts"]
}
build: checks: "ledger": {
	srcs: ["tests/ledger.ts"]
	cmds: ["\(pronto.#ScreenBattery.check); deno test \(pronto.#ScreenBattery.flags) --allow-net --unsafely-ignore-certificate-errors=caddy tests/ledger.ts"]
}
```

For tests that combine Mecha’s machine testing library and Omnishell,
`#MachineBattery` merges their external imports in that order and uses the
app’s frozen `tests/deno.lock`. For a different set of configs, use
`#Battery` with an ordered list of Nushell path expressions. Both expose
`.rule`, `.check`, `.imports` and `.flags`.

```cue
_battery: pronto.#Battery & {
	configs: ["$mecha packages machine-test deno.json", "tests deno.json"]
}
```

`#Platforms` supplies the default cross-tree map for Pronto and Mecha
compute. A test that imports no platform runs under the app’s own
`tests/deno.json` and `tests/deno.lock`, frozen.

What an app's tests take from pronto is what pronto emitted: the compilers'
shared inputs in `.pronto/check-inputs.json`, each Mecha reducer compiled as
PostgreSQL runs it in [[compiler#Machine verification files|its own file]], stepped through
omnishell's `test/mecha-local.ts` and walked by `test/mecha-battery.ts`, each
database function's module with its fuel in `.pronto/functions.json`, run
through `test/function-local.ts`, and the cluster's database image in
`.pronto/cluster.json`.

The platform's trees reach one another the same way. omnishell pins mecha in
its `.mise.toml` like any consumer, and `mise.local.toml` points the pin at the
checkout; its data-plane bundle, `interpreter/vendor/mecha-client.js`, is a
build product of bayt's `bundle` target (`bundle:mecha-client` in
`package.json`), bundled from mecha's own `packages/client/omnishell-entry.ts`
under mecha's config at `mise where github:bonisoft3/mecha`, and is not
committed: an app's `build`, `launch` and `integrate`, and its `release` at
pages and cloudflare, build it first at each of their platforms that reads the
tree (the `omnishell-bundle` rule `builders/bayt.cue` emits), and
the mirror's `cd.yml` builds it before its image and release. So an omnishell release needs
a mecha release that carries the entry, pinned first. The pin lags that
release: omnishell's `.mise.toml` names a mecha without the entry, so the
mirror's `cd.yml` fails at the bundle until mecha releases it and the pin and
`mise.lock` move. That rule builds the bundle in the monorepo and refuses an
omnishell tree without it, since the terminal would otherwise come up dead. An installed pronto contains its tree alone: a
module of its release imports nothing outside it, neither by a path nor by
the sibling names its `deno.json` maps, and the checkout-only harnesses are
the `#TestModules` of `distribution/config.cue` (`installed_test.ts`); which
of its tests read an app is in
[[component-contracts#the-platforms-dependency-graph|the dependency graph]].

### Integrity

`mise.lock` checksums each release's tarball, so it is what pins the
platform's bytes. `tests/deno.lock` records the `npm:` and `jsr:` graph of
the checks that run against it, and not the local files; a check under a
platform's config is held by that platform's lock. `apps/platform_pins.nu lock
<app>` writes the app's lock over the checkout's trees. `lock <app> --mirror`
adds the mirror's graph, from a copy of the app outside the repository whose
pins resolve to the releases. A frozen run accepts entries its graph does not
reach, so one lock serves both layouts.

## Images: the switch

`MONOREPO_COMPOSE_MODE` decides what a compose build context reads. Set, as in
`mise.local.toml`, `service:<name>` builds mecha's and omnishell's images, and
the `pronto-sources` view, from the checkout. Unset, as in a mirror,
`docker-image://<pin>` pulls the published image whose pin
`clusters/mecha.cue` holds. The app's images take the monorepo's layout under
the switch (`project.imageDir`), so `mise.local.toml`'s relative paths hold
inside them. `monorepo/service.yaml` includes the sibling compose fragments,
and `monorepo/docker-image.yaml` is its empty mirror counterpart.

An image mecha has not published yet builds in the monorepo alone. In a mirror
the context is `docker-image://unpublished.invalid/mecha-publishes-no-<svc>-image-yet`,
and the pull fails naming why. What a check image takes from omnishell is
its runtime image, mounted at `/omnishell`.

## The app's own workspace

An installed app is its own bayt workspace (`dir: "."`) in both layouts. bayt
roots it at itself, and a monorepo project cannot depend on it. It is its own
CUE module in both too: `cue.mod/module.cue` declares
`github.com/bonisoft3/<app>` and requires the platform's modules at the
releases a mirror resolves from the registry, and in the monorepo
`local-module.cue` puts HEAD in their place. A pronto release can carry a tool version that lags its CUE module
([[../skills/pronto-change/references/bootstrap|bootstrap]] says why). The two
pins are related, not equal: `apps/platform_pins.nu check` holds each
installed app's platform tools to what bootstrap writes, requires each in the
mirror's module within its major and no older than the tool. It also refuses
an app that reaches a platform it does not pin, by `@bonisoft3/` specifier or
by its mise tool's name (`mise where github:bonisoft3/<x>`) in a source or a
generated command.

## The escape rule

A mirror is the app alone. A path import or `new URL()` that lands outside
`apps/<app>` resolves only in the monorepo, whether it climbs with `../`, is
absolute, or is a `file:` URL. The exception is a path under the terminal's
home, `/omnishell/`, which the browser and the image serve. A generated
command that hands a tool a relative path outside the app, runs one, or `cd`s
into one, works only in the monorepo too, and so does a relative path in
`.mise.toml`, which mise evaluates on entering the mirror. A raw GitHub URL of
a platform names a tag that no lock holds to the release mise installs. All
are refused. `apps/platform_pins.nu check` refuses them on every
pull request that touches an app, the platform or the script (ci.yml's `pins`
job), import map targets and the commands in `bayt.json` and `.say.json`
included, and `check-mirror` again on the tree Copybara builds.

## Mirror lag

A mirror may lag the monorepo. An app can import a platform module its pinned
release lacks, and only the mirror waits. Pull request CI runs the checkout
only. `sync.yml` builds the tree it will push, using `.github/mirror_tree.sh`
(Copybara's `<app>_local` workflow on HEAD, cloned outside the monorepo). It
then refuses to publish until `.github/mirror_pins.sh` passes there. That
script runs `platform_pins.nu check-mirror`, which applies the escape rule,
installs deno and the platform releases the tree pins, and runs a frozen
`deno cache` of every locked check, each under the config and lock its
command names, or the `deno.lock` beside its config when a frozen run names
none, its `mise where` bindings evaluated in the mirror as the check
evaluates them: `tests/deno.lock`, omnishell's test lock for a test of the
screens, mecha's cluster lock for `retained-edge`, mecha's compute lock for
golaberto's computations. A tree none of whose checks run against a lock is
refused, since nothing would hold its imports; one held by the platforms'
locks alone carries no `tests/deno.lock`. A module only an unlocked tool
imports is resolved when that tool runs. To publish, release the platform,
bump the app's pins, and run `platform_pins.nu lock <app> --mirror`, which
writes `tests/deno.lock` alone.

## App CI

Pull requests, the merge queue and main run `sayt setup`, `sayt build`,
`CI fresh`, `sayt lint`, `sayt test` and `sayt integrate@host`. The CI-only
freshness check compares the app with HEAD after build, including new files
and excluding `mise.lock`. A local lint run can check uncommitted work.

Trunk's queue and main leave out an app job main has already passed on the
same inputs: Bayt's hash of the app's verbs, platform sources included, the
app's own tree, and the pipeline files `.github/pronto/passed.nu` names. A file
an app job reads outside those belongs in that list. A platform change moves
every app's hash, and only main records a pass. A skipped job also skips that
commit's fresh battery seed.

Trunk's queue and main also run `sayt release` and `sayt verify` for each
Kubernetes deployment, in a job of its own named for the verb, such as
`verify@k8s`. It starts a disposable k3d cluster, installs operators during
setup and build, releases into it, and runs tier 1 verification and the
node and pod digest checks. The job is separate because a cluster and the
app's `integrate@host` suites overload one two-CPU runner. Pull requests
leave it to the queue. Only main publishes reusable image fingerprints
after verification.

## The host tier

`integrate@host` and `launch@host` run the stack as host processes rather than
containers, under `MISE_ENV=host`. The extra tools come from
`.mise.host.toml`, the roster bootstrap's `#Roster` renders, and
`mise.host.lock`, which bootstrap ships. `platform_pins.nu
write` (in `just generate-all`) copies the roster and lock into each host app,
and `check` refuses a copy that differs.

Web apps run the same integration checks by default on both platforms.
`sayt integrate` executes the generated Compose rules. `sayt integrate@host`
runs the corresponding process-compose suites and then runs the app's
unscoped and host-specific Sayt rules, even on a stack cache hit. An app
rule that needs Docker still needs it when invoked this way.

A build can declare `hostIntegration: suites: ["replay", "check-commerce",
"check-acceptance"]` to run an ordered roster in one service lifetime. Each name
must be a distinct generated suite. By default, only a complete roster shares
a stack. Otherwise each suite runs in isolation. Set `PRONTO_HOST_PROFILE=shared`
to run just the declared roster when present, or `PRONTO_HOST_PROFILE=isolated`
to give every generated suite its own stack. Neither option filters app rules.

Shared suites run in order and must provide their own fixture isolation.
A failed or skipped check fails the group. For builds with a declared roster, host runs print each
completed suite’s elapsed time from process start to exit. The remaining time
includes service startup, waits between suites and teardown. Shared runs keep the
configured interval for subprocess probes because they continue polling
after readiness.

## Rejected

- **Raw mirror URLs, rewritten by an import map.** Tests imported
  `https://raw.githubusercontent.com/bonisoft3/<x>/<tag>/…`. A generated
  `apps/deno.json` workspace mapped each tag to the checkout. That made two
  graphs to lock and a network fetch from GitHub in every mirror and check
  image. Tags also had to agree with three files, the app's ordinary
  `--config` reached nothing, and a module imported conditionally became a
  dynamic `import()`. mise already installs and checksums the same trees.
- **A workspace at `apps/`.** A workspace anchors every member's lock at its
  root and has one `nodeModulesDir`. The root's `package.json` needs it manual,
  and the members want none.
- **A directory of links to the platform (`.platform/`)**, made at setup by
  symlink or junction and mapped by the app's `tests/deno.json`. Symlinks do
  not exist on Windows, so junctions were a second code path; a link is a
  per-machine file that goes stale after a pin bump until setup runs again;
  and the trees' relative imports of one another held only because the links
  copied the monorepo's layout.
- **A per-machine Deno config written at setup.** Absolute paths would sit
  in the config itself, differ between host and image, and hide which modules
  the tests import. With `mise where` in the command, the config is committed
  and the same everywhere.
- **A wrapper per deno call** that resolves the platform and runs deno with
  the right config. It is one more file in every app saying what one line in
  the command says, and the pins check would have to read through it.
- **A self-contained "slice" release of pronto carrying omnishell and mecha.**
  It changes what `mise where github:bonisoft3/pronto` means for the hundreds
  of generated commands that run pronto's scripts, and duplicates two trees
  into a third release to pin.
- **Vendoring a dependency's bundle into the tree.** A committed
  `mecha-client.js` carried whichever mecha HEAD someone last bundled from,
  with a test to catch it going stale; a pin names the version and the
  build makes the file.
- **Copybara rewriting `tests/*.json`** to mise's install paths. The paths
  differ per machine. `/omnishell` in a check image is the runtime image,
  which omits the test harness. pronto's own modules reach omnishell
  relatively.
- **JSR, or pnpm `github:` dependencies.** JSR adds a registry account beside
  the git mirrors and the CUE registry. Deno refuses to strip types under
  `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`).
