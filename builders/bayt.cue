// Pronto's builder roster, by indirection: each file here re-exports one
// build-graph implementation from its product home. Pronto owns the list;
// the implementations own themselves (bayt's lives in bonisoft3/bayt).
// Consumers import github.com/bonisoft3/pronto/builders:<name>.
//
// The build graph reaches bayt the way .say.yaml reaches sayt: the
// program's `build:` seat is authored here as #Build, `write.ts` emits
// `.pronto/bayt/project.json` + `.pronto/bayt/targets/*.json`, and `bayt generate`
// reads that split directory and validates it through bayt.#render.
// The emitted bayt.cue stub declares `_baytProject: ".pronto/bayt"` and redeclares only
// the escape-hatch seams (`cluster`, `terminal`, `loop`). Ownership: both
// `.pronto/bayt/` and `bayt.cue` are do-not-edit artifacts authored from `program.cue`.
package bayt

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/yaml"
	"list"
	"regexp"
	"strings"

	"github.com/bonisoft3/pronto/initdb"
	core "github.com/bonisoft3/bayt/core:bayt"
	deno "github.com/bonisoft3/bayt/stacks/deno"
	sayt "github.com/bonisoft3/bayt/stacks/sayt"
	mise "github.com/bonisoft3/bayt/stacks/mise"
	mecha "github.com/bonisoft3/pronto/clusters:mecha"
	distribution "github.com/bonisoft3/pronto/distribution"
	omnishell "github.com/bonisoft3/pronto/terminals:omnishell"
	"github.com/bonisoft3/pronto/resilience"
	apt "github.com/bonisoft3/bayt/distros/apt"
)

#AutoBayt: {
	priority: 2
	cmds: [{do: "auto-bayt", use: sayt.#Modules.generate, ...}]
	...
}

// bayt's own project schema, re-exported so a compiler (or anyone) can
// validate a build graph directly by unifying against it.
#Project: core.#project

// The Playwright a browser check runs: the version of bayt's pinned image,
// whose browsers the check's container carries, so the installer, the marker
// and the image never disagree. Readers outside this package (Studio's
// builder image) take it from here.
#Playwright: {
	version: regexp.FindSubmatch(#"playwright:v([0-9]+\.[0-9]+\.[0-9]+)"#, core.lock.images.playwright)[1]
	marker:  ".playwright-chromium-\(version)"
}

#Toolchain: {
	...
	tools:     {"github:bonisoft3/bayt": "0.95.0", ...}
	hostTools: {"github:F1bonacc1/process-compose": "v1.124.0", ...}
	say: say: {
		...

		generate: rulemap: {"auto-bayt": #AutoBayt, ...}
	}
}

// The platform trees mise.local.toml resolves an app's toolchain to in the
// monorepo (docs/monorepo.md).
#CompilerSources: {
	paths:   ["cue.mod", "plugins/pronto", "plugins/omnishell", "plugins/bayt", "plugins/sayt", "libraries/mecha"]
	exclude: [
		"**/docs/**", "**/README.md", "**/SPEC.md", "**/spikes/**", "**/.github/workflows/**",
		"**/testdata/**", "**/*_test.*", "**/*.test.*",
		"**/.bayt/**", "**/.task/**", "**/node_modules/**",
	]
}

// One switch decides what is the monorepo's: MONOREPO_COMPOSE_MODE, which
// mise.local.toml sets and a mirror never has. Its value is the context
// scheme itself, so a context it switches reads the monorepo's service, or
// else the pinned image. The app's images take the monorepo's layout under
// it (project.imageDir), so whatever a view brings lands where the
// checkout keeps it, and mise.local.toml's relative paths hold inside.
#Switch: {
	let S = self
	service: string
	pin:     string
	out:     "${MONOREPO_COMPOSE_MODE:-docker-image://\(S.pin)}${MONOREPO_COMPOSE_MODE:+:\(S.service)}"
}

// The runtime's toolchain, which mise.local.toml names: brought in after the
// pinned install, so an edit to the tree leaves that layer cached, and
// resolved by a second install, which fetches nothing for a `path:` tool. In
// a mirror nothing is copied and the second install has nothing to do.
#ToolchainViews: ["workspaceroot-pronto-sources_srcs"]
_toolchainTrees: {
	// Not a source: a source lands ahead of the pinned install, which would
	// then resolve the trees before they are copied.
	dockerfile: epilogue: list.Concat([
		[for v in #ToolchainViews {"COPY --from=\(v) /monorep[o] /monorepo/"}],
		[{srcs: ["[m]ise.local.toml"]}, "RUN mise install"],
	])
	compose: build: additional_contexts: {for v in #ToolchainViews {(v): (#Switch & {service: v, pin: core.lock.images.busybox}).out}}
}

#DenoWarmPath: string & =~#"^[A-Za-z0-9._@+-](?:[A-Za-z0-9._/@+ -]*[A-Za-z0-9._@+-])?$"# & !~#"(^|/)\.\.?(/|$)"#
#DenoWarmFlag: string & =~#"^(--allow-import(=[A-Za-z0-9.,_:\[\]-]+)?|--unstable-[a-z0-9-]+|--node-modules-dir=(none|auto|manual)|--vendor=(true|false))$"#

// Frozen Deno dependency set pre-warmed into DENO_DIR at image build.
// A tree supplies the lock and config. App tests use workspace entrypoints
// even with a platform lock. Platform checks run the installed tree itself.
#DenoWarm: {
	let W = self
	tree?: "pronto" | "omnishell" | "mecha"
	if tree != _|_ {treeEntrypoints: *false | true}
	_entryRoot: [if tree != _|_ if W.treeEntrypoints {"$tree_\(tree)"}, "."][0]
	config?:     #DenoWarmPath
	lock:        #DenoWarmPath
	flags:       *[] | [...#DenoWarmFlag]
	entrypoints: [#DenoWarmPath, ...#DenoWarmPath]
}

// The canonical pronto build graph for one app, authored as the program's
// `build:` seat.
#Build: {
	let B = self
	meta: {
		app: string
		// Where the app sits under the monorepo's root, which its images take
		// under the switch (project.imageDir); write.ts holds it to the
		// checkout.
		dir:         *"apps/\(app)" | string
		domain:      *"" | string
		native:      *[] | [...("android" | "ios" | "macos" | "windows" | "linux")]
		generateCmd: string
		testCmd:     string
		targets:     *[] | [...string]
		hatchDirs:   *[] | [...string]
		// What the program refuses to every release (#conversionPlan), which
		// the appliance, built for a release alone, refuses at its build.
		releaseRefusals: *[] | [...string]
		// The deployments the appliance may run as, those whose target is
		// docker: it runs as the one PRONTO_DEPLOYMENT names, at its build
		// or its start.
		dockerDeployments: *[] | [...string]
		// The keys each of them requires of the environment: those of the
		// effects it reaches.
		dockerSecrets: *{} | {[string]: [...string]}
		// The declared deployments released at a platform of their own
		// (#DeploymentRules), each to its target, whose gates it takes.
		deploymentTargets: *{} | {[string]: string}
		// Declared raw migration step names held as already-applied history.
		appliedMigrations: *[] | [...string]
		// What a launch or integrate on the host sets where its environment
		// does not, as compose's defaults do in containers: the local stack's
		// fixtures, which process-compose's file, the appliance's too, never holds.
		localEnv: *{} | {[string]: string}
	}
	// The runtime, as the cluster states it: one bayt target per service,
	// with bare names, lowered into this project by mecha's own #Runtime.
	cluster!: _

	// A declared host battery may own several checks' fixtures in one service lifetime.
	// The isolated profile retains the complete generated roster for comparison.
	hostIntegration: *null | {suites: [string, ...string]}
	fixtureSeeds?: {visual?: bool, replay?: bool}

	// A stage that runs cue over the app: it starts from the image the program
	// evaluates in and reads the app's whole tree, since its subpackages, embeds
	// and derived sources are its own to add. The set sits in the
	// framework-side slot, so a stage-level `globs` adds to it.
	_program: {
		deps: *[B._base] | [...string]
		dockerfile: from: ref: *B._base | string
		srcs: {
			defaultGlobs: "pronto-tree": {glob: "**"}
			// Generated, the checks' own, or local to a checkout.
			defaultExclude: {
				"pronto-bayt":    *{glob: ".bayt/**"} | null
				"pronto-tests":   *{glob: "tests/**"} | null
				"pronto-task":    {glob: ".task/**"}
				"pronto-certs":   {glob: ".certs/**"}
				"pronto-history": *{glob: ".pronto/proto-baseline.json"} | null
				"pronto-live":    *{glob: ".pronto/live/**"} | null
				"pronto-batteries": {glob: ".pronto/development/batteries/**"}
				"pronto-mecha-reports": {glob: ".pronto/development/mecha-*.json"}
				"pronto-guard-reports": {glob: ".pronto/development/screen-guard-boundaries*.json"}
				"pronto-node":    {glob: "**/node_modules/**"}
				// A checkout's mise lock records its absolute paths.
				"pronto-local-lock": {glob: "mise.local.lock"}
				"pronto-local-sources": {glob: "bayt.local.json"}
				"pronto-host-mise":  {glob: ".mise.host.toml"}
				"pronto-host-lock":  {glob: "mise.host.lock"}
			}
		}
	}

	_prontoNu: "(run-mise where github:bonisoft3/pronto | str trim)"

	// A line of its own where there is anything to load, in base64 so no
	// character of a value meets the quoting it is carried in.
	_loadLocalEnv: [if len(B.meta.localEnv) > 0 {"\nload-env ('\(base64.Encode(null, json.Marshal(B.meta.localEnv)))' | decode base64 | decode utf-8 | from json | items {|k, v| {k: $k, v: ($env | get -o $k | default $v)} } | reduce -f {} {|it, acc| $acc | insert $it.k $it.v })"}, ""][0]

	_integrationSetup: #"if '--no-cache' in $args { $env.BAYT_CACHE_ENABLED = 'false' }; if ($env.BATTERY_SEED? | is-empty) and ($env.GITHUB_SHA? | is-not-empty) { $env.BATTERY_SEED = $env.GITHUB_SHA }; "#
	_hostChecks: #"use config.nu [load-config]; use rulemap.nu [run-rules]; with-env { SAYT_CONFIG: '.bayt/checks.yaml' } { let config = (load-config --config $env.SAYT_CONFIG | update say.integrate.platform host); run-rules $config integrate ...$args }"#
	_visualEnv: {
		BATTERY_SEED: "${BATTERY_SEED:-}"
		SCREEN_GENERATED_FUEL: "${SCREEN_GENERATED_FUEL:-}"
	}
	_replayEnv: {
		BATTERY_SEED: "${BATTERY_SEED:-}"
		REPLAY_FUEL:  "${REPLAY_FUEL:-}"
	}
	_integrationEnv: [
		if B.cluster.capabilities.server {"REPLAY_FUEL"},
		"BATTERY_SEED", "SCREEN_GENERATED_FUEL", "MECHA_GENERATED_FUEL", "CORTEX_FAST_GENERATED_FUEL",
		"HOST_GENERATED_FUEL", "HOST_BATTERY_PROFILE", "HOST_WORKERS", "CASE_FILTER",
		"MECHA_Z3_EXECUTABLE", "DUCKDB_EXTENSIONS_DIR", "MECHA_SQL_SOURCE", "PRONTO_DIR", "OMNISHELL_DIR", "MECHA_DIR",
	]
	// An integration verdict includes the fixtures and generated stack that
	// build excludes. Keep host inputs on the host-only command so they
	// never become COPY sources for the visual image.
	_integrationSources: ["[t]ests/**", ".bayt/**", ".pronto/check-inputs.json", ".pronto/verification/**"]

	_checkCache: """
		let runtime = (^mise where github:bonisoft3/bayt | str trim | path join runtime)
		let cache = (^mise where github:bonisoft3/pronto | str trim | path join integration-cache.nu)
		"""
	_recordChecks: #"if ($plan.stamps | is-not-empty) { ^nu -I $runtime $cache record ($plan.stamps | to json -r) }"#
	_ensureLocalCoverage: {for verb, cond in {docker: "not-in $plan.hits", host: "in $pending"} {
		(verb): [if B.checks["mecha-native"] != _|_ {
			"\n" + """
				if ('check-mecha-native' \(cond)) and (($env.MECHA_GENERATED_FUEL? | default '') != 'max') {
				  ^nu -I $runtime $cache ensure-local-coverage \(sayt.#Modules.saytDir)
				}
				"""
		}, ""][0]
	}}
	_dockerIntegrate: """
		\(B._checkCache)
		let plan = (^nu -I $runtime $cache plan integrate-action \(B._dockerSuites) | from json)\(B._ensureLocalCoverage.docker)
		with-env {PRONTO_CACHED_CHECKS: ($plan.hits | to json -r)} {
		  ^nu -I \(sayt.#Modules.libs) -c 'use task-leaf.nu; task-leaf integrate'
		}
		\(B._recordChecks)
		"""
	_actions: {for verb in ["generate", "build", "lint", "test", "launch", "integrate"] {
		(verb): [if verb == "lint" {
			"^nu -I \(sayt.#Modules.libs) -c 'use task-leaf.nu; with-env {PRONTO_PROTO_BASELINE: (open --raw .pronto/proto-baseline.json)} { task-leaf lint }'"
		}, if verb == "integrate" {B._dockerIntegrate}, "^nu -I \(sayt.#Modules.libs) -c 'use task-leaf.nu; task-leaf \(verb)'"][0]
	}}

	_ciTask: {
		taskfile: incremental:   false
		dockerfile: incremental: true
	}

	// Where pronto's scripts sit as a target's command sees them: where mise
	// resolves it, the pinned release or, under mise.local.toml, the monorepo's.
	_pronto: "${PRONTO_DIR:-$(mise where github:bonisoft3/pronto)}"
	// The image the program evaluates in.
	_base: ":setup"

	// The app's own integrate checks that run beside the stack: a container on
	// the runtime's compose network, reaching the app at the TLS door, whose
	// exit code is the verdict. One container per check rather than one per
	// app, so each keeps its own rule, priority and verdict on the loop.
	checks: [string]~(Name,_): {
		let C = self

		// Run in order from the app's directory, under its toolchain's mise.
		cmds:      [string, ...string]
		note:      string
		priority?: int
		// Whether BATTERY_SEED enters this check's integration-cache key.
		seeded: *true | bool
		// Playwright's base, with its browsers; without, setup's image.
		browser: *false | true
		// Disable only when the check owns its servers and needs no app peers.
		application: *true | false
		// The cluster's database and the secret its sessions are signed under,
		// for a check that grades or seeds what the app stores. Only a cluster
		// with a database publishes them.
		database: *false | true
		if C.database {application: true}
		// The cluster's lake (meta.events), as a reader attaches it: the
		// catalog as the database's own role at LAKE_CATALOG, the writer's
		// data, read-only, at LAKE_DATA, where the catalog names its files,
		// and the writer's DuckDB extensions at LAKE_EXTENSIONS.
		lake: *false | true
		// Include entrypoints, shared helpers, fixtures and workspace warm inputs.
		srcs!: [...string]
		// Frozen Deno dependency sets pre-warmed into DENO_DIR at image build.
		warm: *[] | [...#DenoWarm]
		// Runtime env forwarded into check-\(Name) compose service and ci-\(Name) runner.
		env: *{} | {[string]: string}
		// The loop's rule: the check's bkid runner (omnishell.#BkidCheck).
		rule: {
			verb: "integrate"
			if C.priority != _|_ {priority: C.priority}
			note: C.note
			cmds: [(omnishell.#BkidCheck & {runner: "ci-\(Name)"}).out]
		}
	}
	_browser: len([for _, c in B.checks if c.browser {c}]) > 0
	_installBrowser: #"""
		let os = (match $nu.os-info.name { "macos" => "macos", "windows" => "windows", _ => "linux" })
		let home = ($env.HOME? | default ($env.USERPROFILE? | default ('~' | path expand)))
		let default_pw = (match $os {
		  "macos" => ($home | path join "Library/Caches/ms-playwright")
		  "windows" => (($env.LOCALAPPDATA? | default ($home | path join "AppData/Local")) | path join "ms-playwright")
		  _ => ($home | path join ".cache/ms-playwright")
		})
		let pw_dir = (if (($env.PLAYWRIGHT_BROWSERS_PATH? | default "") != "") { $env.PLAYWRIGHT_BROWSERS_PATH } else { $default_pw })
		mkdir $pw_dir
		let marker = ($pw_dir | path join "\#(#Playwright.marker)")
		let has_chromium = ((do { cd $pw_dir; glob "chromium-*" } | length) > 0)
		if (not ($marker | path exists)) or (not $has_chromium) {
		  ^mise x -- deno run -A --node-modules-dir=none npm:playwright@\#(#Playwright.version) install chromium
		  "" | save -f $marker
		}
		let omnishell = (if (($env.OMNISHELL_DIR? | default "") != "") { $env.OMNISHELL_DIR } else { (^mise where github:bonisoft3/omnishell | str trim) })
		let check_visual = ($omnishell | path join "check-visual.ts")
		let nm_marker = ($omnishell | path join "node_modules/.omnishell-visual-nm-v1")
		# Deno rewrites a shared lock when resolving a single entrypoint.
		let lock = (".task/visual.lock" | path expand)
		mkdir .task
		let source = ($omnishell | path join deno.lock)
		if ($source | path exists) { cp -f $source $lock }
		if ($check_visual | path exists) and (not ($nm_marker | path exists)) {
		  let deno_bin = (which deno | get 0.path)
		  do { cd $omnishell; ^$deno_bin install --lock $lock --node-modules-dir=auto --entrypoint $check_visual }
		  "" | save -f $nm_marker
		}
		"""#
	_checkOrder: [for item in list.Sort([for n, c in B.checks {
		name: n
		p:    [if c.priority != _|_ {c.priority}, 0][0]
	}], {x: _, y: _, less: (x.p < y.p) || (x.p == y.p && x.name < y.name)}) {item.name}]
	_dockerSuites: strings.Join([for s in list.Concat([
		[if B.cluster.capabilities.server {"replay"}],
		[for name, _ in B.checks {"check-\(name)"}],
		["visual"],
	]) {"'\(s)'"}], " ")
	_localSuites: strings.Join([for s in list.Concat([
		[if B.cluster.capabilities.server {"replay"}],
		[for _, name in B._checkOrder {"check-\(name)"}],
		["visual"],
	]) {"'\(s)'"}], " ")
	_sharedSuites: strings.Join([if B.hostIntegration != null for s in B.hostIntegration.suites {"'\(s)'"}], " ")
	_prepareIntegrationCerts: """
		let subs = (if (".pronto/shell/index.json" | path exists) { open .pronto/shell/index.json | get -o units | default {} | values | get -o subdomain | where ($it != null and $it != "") | uniq | each {|s| [$"($s).localhost" $"($s).caddy"] } | flatten } else { [] })
		let dns_hosts = (["localhost" "caddy"] | append $subs)
		let san = (if (".certs/localhost.pem" | path exists) { try { ^openssl x509 -in .certs/localhost.pem -noout -ext subjectAltName } catch { "" } } else { "" })
		if (not (".certs/localhost.pem" | path exists)) or (not (".certs/localhost-key.pem" | path exists)) or ($dns_hosts | any {|h| not ($san | str contains $"DNS:($h)") }) {
		  mkdir .certs
		  with-env { CAROOT: (".certs" | path expand) } {
		    ^mise x -- mkcert -cert-file .certs/localhost.pem -key-file .certs/localhost-key.pem ...$dns_hosts 127.0.0.1 ::1
		  }
		}
		let caroot_ca = ((^mise x -- mkcert -CAROOT | str trim) | path join "rootCA.pem")
		let cert_p = ($work | path join "ca.pem")
		([".certs/localhost.pem" ".certs/rootCA.pem" $caroot_ca] | where ($it | path exists) | each {|p| open --raw $p } | str join (char nl)) | save -f $cert_p
		"""
	_prepareHostWork: """
		let served_dir = ($work | path join "served")
		if (".bayt/bayt.served.json" | path exists) {
		  let omnishell = (if (($env.OMNISHELL_DIR? | default "") != "") { $env.OMNISHELL_DIR } else { (^mise where github:bonisoft3/omnishell | str trim) })
		  let tree_dir = ($served_dir | path join "tree")
		  let caddy_dir = ($served_dir | path join "caddy")
		  let srv_dir = ($served_dir | path join "srv")
		  let omni_dir = ($served_dir | path join "omnishell")
		  let scripts_out = ($caddy_dir | path join "release-scripts")
		  mkdir $tree_dir $caddy_dir $srv_dir
		  let serving = (open .bayt/serving.json)
		  if $serving.version != 1 { error make {msg: "unsupported serving input version"} }
		  $serving.inputs | each {|p|
		    let runtime = ($p.target | str starts-with "/omnishell/")
		    let source = (if $runtime { ($omnishell | path join ($p.target | str replace "/omnishell/" "")) } else { $p.file })
		    let target = ($p.target | str replace -r '^/srv/' '' | str trim --left --char '/')
		    let dest = ($tree_dir | path join $target)
		    mkdir ($dest | path dirname)
		    cp -f $source $dest
		  } | ignore
		  for d in $serving.attributes {
		    mut matched = false
		    for f in (do { cd $tree_dir; glob "**/*.html" }) {
		      let raw = (open --raw $f)
		      let pat = ('(\\s' + ($d.name | str escape-regex) + '=)\\x22[^\\x22]*\\x22')
		      let rep = ('$1' + (char dquote) + ($d.value | str replace -a '$' '$$') + (char dquote))
		      let next = ($raw | str replace -a -r $pat $rep)
		      if $next != $raw { $next | save --raw -f $f }
		      if ($next =~ ('[\\s]' + ($d.name | str escape-regex) + '=' + (char dquote) + ($d.value | str escape-regex) + (char dquote))) { $matched = true }
		    }
		    if not $matched { error make { msg: $"no document carries ($d.name) for door hatch ($d.hatch)" } }
		  }
		  let request = ($served_dir | path join "prepare-request.json")
		  let result = ($served_dir | path join "prepare-result.json")
		  {version: 1, operation: 'finalize', tree: $tree_dir, scripts: $scripts_out, binding: {frames: $serving.frames}} | to json | save -f $request
		  ^mise x -- deno run --frozen --lock ($omnishell | path join "server/deno.lock") --config ($omnishell | path join "server/deno.json") --allow-read --allow-write ($omnishell | path join "server/prepare.ts") --request $request --result $result
		  do { cd $tree_dir; glob "*" } | each {|item| cp -rf $item $srv_dir } | ignore
		  if (($tree_dir | path join "omnishell") | path exists) { cp -rf ($tree_dir | path join "omnishell") $omni_dir }
		  for rdir in [$srv_dir $omni_dir] {
		    if ($rdir | path exists) {
		      do { cd $rdir; glob "**/*" } | where ($it | path type) == "file" and (not ($it | str ends-with ".etag")) | each {|f|
		        let h = (open --raw $f | hash sha256)
		        ((char dquote) + $h + (char dquote)) | save --raw -f $"($f).etag"
		      } | ignore
		    }
		  }
		}
		"""
	// A detached process-compose whose launch is skipped shuts down and takes
	// its socket with it, so a socket that vanished, or never came, ends the
	// wait. A failure dumps each process's own tail, so one that exits at start
	// is not buried under a sibling's restarts. A ready stack prints the door's
	// origins and the commands that reach it. Every launch first takes down the
	// stack the previous one left, so `--down` is that step alone.
	_localLaunchDo: """
		if (($env.SAYT_TASK_VERB? | default "") != "launch") or (($env.SAYT_PLATFORM? | default "") != "host") { exit 0 }
		def dump-logs [work: string] {
		  let pc = ($work | path join "pc.log")
		  if ($pc | path exists) { open --raw $pc | lines | last 60 | str join (char nl) | print -e $in }
		  let p = ($work | path join "proc.log")
		  if ($p | path exists) {
		    let rows = (open --raw $p | lines | where (not ($it | str contains "http.log.access")) | each {|l| try { $l | from json } catch { {process: "", message: $l} } })
		    for name in ($rows | get -o process | compact | uniq) {
		      print -e $"--- ($name)"
		      $rows | where process? == $name | get -o message | compact | last 40 | str join (char nl) | print -e $in
		    }
		  }
		}
		def cleanup-work [w: string] {
		  if ($w | is-empty) or (not ($w | path exists)) { return }
		  let w_fwd = ($w | str replace -a (char -u 5c) "/")
		  for pf in (do { cd $w; glob "pg-*/postmaster.pid" }) {
		    try { ^mise x -- pg_ctl -D ($pf | path dirname) -m immediate -w stop | ignore } catch { }
		  }
		  try {
		    ps -l | where ((($it.command? | default "") | str contains $w) or (($it.command? | default "") | str contains $w_fwd)) and ($it.pid != $nu.pid) and ($it.name =~ '(?i)(postgres|caddy|postgrest|deno|daprd|conduit|redis-server|rclone|imgproxy|redpanda-connect|mailpit|hydra)') | each {|p| try { kill -f $p.pid } catch { } } | ignore
		  } catch { }
		  try { rm -rf $w } catch { }
		}
		load-env { MISE_ENV: "host" }\(B._loadLocalEnv)
		let pc_bin = (^mise which process-compose | str trim)
		let arguments = (if (($env.SAYT_TASK_ARGS? | default "") != "") { $env.SAYT_TASK_ARGS | from json } else { [] })
		if ("--watch" in $arguments) or ("-w" in $arguments) { error make {msg: "Native watch is disabled; use sayt launch --watch for Docker"} }
		let os = (match $nu.os-info.name { "macos" => "macos", "windows" => "windows", _ => "linux" })
		let h = (pwd | hash sha256)
		let h_int = ($"0x($h | str substring 0..6)" | into int)
		let sock = ($nu.temp-dir | path join $"bayt-launch-($h | str substring 0..12).sock")
		let def_port = (28000 + ($h_int mod 9000) | into string)
		let state_file = ($nu.temp-dir | path join $"bayt-launch-($h | str substring 0..12).work")
		mut prev_work = ""
		mut prev_port = $def_port
		if ($state_file | path exists) {
		  let raw_st = (open --raw $state_file | str trim)
		  if ($raw_st | str starts-with "{") {
		    let parsed = ($raw_st | from json)
		    $prev_work = ($parsed.work? | default "")
		    $prev_port = ($parsed.port? | default $def_port)
		  } else {
		    $prev_work = $raw_st
		  }
		}
		if $os == "windows" or ($sock | path exists) {
		  let prev_conn = (if $os == "windows" { ["-p" $prev_port] } else { ["-U" "-u" $sock] })
		  let down = (do { ^$pc_bin ...$prev_conn down } | complete)
		  if $down.exit_code != 0 and (do { ^$pc_bin ...$prev_conn process list } | complete).exit_code == 0 {
		    error make {msg: $"launch@host: process-compose down exited ($down.exit_code) and the stack still answers at ($prev_conn | str join ' '); its socket and state stay for a retry\n($down.stderr)"}
		  }
		  if ($sock | path exists) { rm -f $sock }
		}
		if ($prev_work | is-not-empty) {
		  cleanup-work $prev_work
		}
		if ($state_file | path exists) { rm -f $state_file }
		if "--down" in $arguments { exit 0 }
		let work = ($nu.temp-dir | path join $"bayt-lw-(random chars -l 8)")
		let work_fwd = ($work | str replace -a (char -u 5c) "/")
		let wbin = ($work | path join "bin")
		mkdir $wbin
		if $os == "windows" {
		  (["@echo off" "exit /b 0" ""] | str join (char crlf)) | save -f ($wbin | path join "task.cmd")
		} else {
		  (["#!/bin/sh" "exit 0" ""] | str join (char nl)) | save -f ($wbin | path join "task")
		  ^chmod +x ($wbin | path join "task")
		}
		let door_defaults = (open --raw .bayt/process-compose.yaml | parse -r '\(B.cluster.meta.door.env):-(?<p>[0-9]+)' | get p | uniq)
		if ($door_defaults | length) != 1 { error make {msg: $"launch@host: .bayt/process-compose.yaml gives \(B.cluster.meta.door.env) ($door_defaults | length) defaults, not one"} }
		let door_set = ($env | get -o "\(B.cluster.meta.door.env)" | default "")
		let door_port = (if ($door_set | is-empty) { $door_defaults | first } else { $door_set })
		let pronto = (if (($env.PRONTO_DIR? | default "") != "") { $env.PRONTO_DIR } else { ^mise where github:bonisoft3/pronto | str trim })
		let door = (^mise x -- deno run --allow-read --allow-write --allow-env --allow-run=mise ($pronto | path join development-door.ts) $door_port $work "\(B.cluster.meta.caddyfile)" | from json)
		\(B._prepareHostWork)
		$"log_location: ($work_fwd)/proc.log\n" | save -f ($work | path join "pc-logs.yaml")
		let pvars = (open --raw .bayt/process-compose.yaml | lines | parse -r '(?<var>[A-Z0-9_]+_PORT):-(?<def>[0-9]+)' | where (($it.def | into int) >= 10000) and ($it.var != "\(B.cluster.meta.door.env)") | get var | uniq | sort | append (if $os == "windows" { ["_PC_PORT"] } else { [] }))
		let start_p = (20000 + ($h_int mod 7000))
		let alloc = (^mise x -- deno eval --no-config 'const vars = JSON.parse(Deno.args[0]); let p = Number(Deno.args[1]); const out = {}; for (const k of vars) { while (true) { if (p === Number(Deno.args[2])) p++; try { const l = Deno.listen({ hostname: "127.0.0.1", port: p }); l.close(); break; } catch { p++; } } out[k] = String(p++); } console.log(JSON.stringify(out));' ($pvars | to json -r) ($start_p | into string) $door_port | from json)
		let port = ($alloc._PC_PORT? | default $def_port)
		let pc_conn = (if $os == "windows" { ["-p" $port] } else { ["-U" "-u" $sock] })
		({ work: $work, port: $port } | to json -r) | save -f $state_file
		let path_key = (if ("PATH" in $env) { "PATH" } else { "Path" })
		let bins = [$wbin ((^mise where github:bonisoft3/bayt | str trim) | path join "bin")]
		let raw_p = ($env | get -o $path_key | default [])
		let cur_p = (if (($raw_p | describe) == "string") { $raw_p | split row (char esep) } else { $raw_p })
		let val_p = (if $os == "windows" { ($bins | append $cur_p) | str join (char esep) } else { $bins | append $cur_p })
		let pc_env = (($alloc | reject -o _PC_PORT) | merge {
		  MISE_ENV: "host"
		  BAYT_LOCAL_WORK_DIR: $work
		  BAYT_LOCAL_SERVED_DIR: $served_dir
		  BAYT_LOCAL_MOCK_AI: ($env.BAYT_LOCAL_MOCK_AI? | default "1")
		  SAYT_PLATFORM: "host"
		  PC_DISABLE_TUI: "true"
		  DENO_NO_PROMPT: "1"
		} | merge $door.env | insert $path_key $val_p)
		try {
		  with-env $pc_env {
		    ^$pc_bin ...$pc_conn -D -L ($work | path join "pc.log") -f .bayt/process-compose.yaml -f ($work | path join "pc-logs.yaml") up launch
		  }
		} catch {|e|
		  dump-logs $work
		  cleanup-work $work
		  rm -f $sock $state_file
		  error make {msg: ($e.msg? | default ($e | to text))}
		}
		mut ready = false
		mut listened = false
		for _ in 1..600 {
		  sleep 500ms
		  if $os != "windows" {
		    if ($sock | path exists) {
		      $listened = true
		    } else if $listened or (ps -l | where (($it.command? | default "") | str contains $sock) | is-empty) {
		      break
		    } else {
		      continue
		    }
		  }
		  let res = (do { ^$pc_bin ...$pc_conn process get launch -o json } | complete)
		  if $res.exit_code != 0 { continue }
		  let proc = (try { $res.stdout | from json | get -o 0 } catch { null })
		  if $proc == null { continue }
		  let st = ($proc.status? | default "")
		  let rdy = ($proc.is_ready? | default "")
		  if $st == "Running" and $rdy == "Ready" {
		    $ready = true
		    break
		  }
		  if $st in ["Skipped" "Error" "Completed" "Disabled"] { break }
		}
		if not $ready {
		  dump-logs $work
		  do { ^$pc_bin ...$pc_conn down } | complete
		  cleanup-work $work
		  rm -f $sock $state_file
		  error make {msg: "launch@host failed to become ready"}
		}
		if ($env.SAYT_LAUNCH_ONCE? | default "") == "1" {
		  do { ^$pc_bin ...$pc_conn down } | complete
		  cleanup-work $work
		  rm -f $sock $state_file
		} else {
		  for o in $door.origins { print $"launch@host: serving ($o)/" }
		  let pc_cmd = $"MISE_ENV=host mise x -- process-compose ($pc_conn | str join ' ')"
		  print $"launch@host: processes: ($pc_cmd) process list"
		  print $"launch@host: logs: ($pc_cmd) process logs <process> -n 100"
		  print "launch@host: stop: sayt launch@host --down"
		}
		"""
	// The shared cycle hides individual exits from CI. Read only lifecycle
	// records before cleanup, without publishing command lines or service logs.
	_hostStart: strings.Join([if B.hostIntegration != null {"let started = (date now)\n    "}], "")
	// Exec probes keep starting subprocesses after readiness, throughout the shared run.
	_hostProbeFilter: strings.Join([if B.hostIntegration != null {"(not $shared or $p.spec.readiness_probe?.exec? == null) and "}], "")
	_hostTimings: strings.Join([if B.hostIntegration != null {
		"""

		    if ($sdir | path join "pc.log" | path exists) {
		      let elapsed_cycle = ((date now) - $started)
		      try {
		        let timed_suites = (if $shared { $shared_suites } else { [$suite] })
		        let events = (open --raw ($sdir | path join "pc.log") | ansi strip | lines
		          | parse -r '^(?<stamp>[^ ]+ [^ ]+) INF (?<event>Started|Exited) .* process=(?<name>[^ ]+)$'
		          | where {|row| $row.name in $timed_suites }
		          | update stamp {|row| $row.stamp | into datetime -f "%y-%m-%d %H:%M:%S%.3f" })
		        mut intervals = []
		        for name in $timed_suites {
		          let times = ($events | where name == $name)
		          let exits = ($times | where event == Exited)
		          if ($exits | is-empty) and $suite_err != null { continue }
		          let starts = ($times | where event == Started)
		          if ($starts | is-empty) or ($exits | is-empty) {
		            error make {msg: $"incomplete process log for ($name)"}
		          }
		          let start = ($starts | first | get stamp)
		          let end = ($exits | last | get stamp)
		          $intervals = ($intervals | append {start: $start, end: $end})
		          print -e $"integrate@host ($name) ($end - $start)"
		        }
		        let sorted = ($intervals | sort-by start)
		        mut active = 0sec
		        if ($sorted | is-not-empty) {
		          mut cur_start = ($sorted | first | get start)
		          mut cur_end = ($sorted | first | get end)
		          for span in ($sorted | skip 1) {
		            if $span.start <= $cur_end {
		              if $span.end > $cur_end { $cur_end = $span.end }
		            } else {
		              $active = $active + ($cur_end - $cur_start)
		              $cur_start = $span.start
		              $cur_end = $span.end
		            }
		          }
		          $active = $active + ($cur_end - $cur_start)
		        }
		        print -e $"integrate@host stack and teardown ($elapsed_cycle - $active) of ($elapsed_cycle)"
		      } catch {|err|
		        print -e $"integrate@host timing unavailable: ($err.msg)"
		      }
		    }
		"""
	}], "")
	_hostCritical: strings.Join([if B.hostIntegration != null {
		"""

		        $plines | where ($it | str contains '"message":"critical ') | each {|line| print -e $line } | ignore
		"""
	}], "")

	_localIntegrateDo: """
		\(B._loadLocalEnv)
		let profile = ($env.PRONTO_HOST_PROFILE? | default "default")
		if $profile not-in ["default" "isolated" "shared"] { error make {msg: $"Unknown PRONTO_HOST_PROFILE: ($profile)"} }
		let original_suites = [\(B._localSuites)]
		let shared_suites = [\(B._sharedSuites)]
		let shared = (($shared_suites | is-not-empty) and ($profile == "shared" or ($profile == "default" and ($shared_suites | length) == ($original_suites | length))))
		if ($shared_suites | uniq | length) != ($shared_suites | length) or ($shared_suites | any {|s| $s not-in $original_suites }) {
		  error make {msg: "Host integration must name distinct generated suites"}
		}
		\(B._checkCache)
		let selected = (if $shared { $shared_suites } else { $original_suites })
		let plan = (^nu -I $runtime $cache plan integrate ...$selected | from json)
		let pending = ($selected | where {|s| $s not-in $plan.hits })
		if ($pending | is-empty) { exit 0 }\(B._ensureLocalCoverage.host)
		let shared_suites = (if $shared { $pending } else { [] })
		\(B._installBrowser)
		let base_tmp = (if (($env.RUNNER_TEMP? | default "") != "") { $env.RUNNER_TEMP } else { $nu.temp-dir })
		let work = ($base_tmp | path join $"bayt-host-\(B.meta.app)-($nu.pid)-(random int 100000..999999)")
		let wbin = ($work | path join "bin")
		mkdir $wbin
		if $os == "windows" {
		  (["@echo off" "exit /b 0" ""] | str join (char crlf)) | save -f ($wbin | path join "task.cmd")
		} else {
		  (["#!/bin/sh" "exit 0" ""] | str join (char nl)) | save -f ($wbin | path join "task")
		  ^chmod +x ($wbin | path join "task")
		}
		\(B._prepareIntegrationCerts)
		\(B._prepareHostWork)
		let path_key = (if ("PATH" in $env) { "PATH" } else { "Path" })
		let raw_p = ($env | get -o $path_key | default [])
		let cur_p = (if (($raw_p | describe) == "string") { $raw_p | split row (char esep) } else { $raw_p })
		let new_p = ([$wbin ((^mise where github:bonisoft3/bayt | str trim) | path join "bin")] | append $cur_p)
		let val_p = (if $os == "windows" { $new_p | str join (char esep) } else { $new_p })
		load-env {
		  ($path_key): $val_p
		  MISE_ENV: "host"
		  BAYT_LOCAL_SERVED_DIR: $served_dir
		  BAYT_LOCAL_MOCK_AI: ($env.BAYT_LOCAL_MOCK_AI? | default "1")
		  SAYT_PLATFORM: "host"
		  PC_DISABLE_TUI: "true"
		  DENO_NO_PROMPT: "1"
		  DENO_CERT: $cert_p
		}
		let pc_bin = (^mise which process-compose | str trim)
		let parallel_suites = ($shared_suites | where {|s| $s == "replay" })
		let serial_suites = ($shared_suites | where {|s| $s != "replay" })
		let chain = (if $shared and (($serial_suites | length) > 1) {
		  $serial_suites | enumerate | skip 1 | each {|s| {($s.item): {depends_on: {($serial_suites | get ($s.index - 1)): {condition: "process_completed_successfully"}}}} } | reduce -f {} {|item, acc| $acc | merge $item }
		} else { {} })
		let replay_after = (if $shared and ("replay" in $parallel_suites) and ("check-renderer" in $serial_suites) {
		  let r_idx = ($serial_suites | enumerate | where item == "check-renderer" | get 0.index)
		  let n_idx = ($serial_suites | enumerate | where item == "check-mecha-native" | get -o 0.index)
		  if ($n_idx == null) or ($r_idx < $n_idx) {
		    {replay: {depends_on: {"check-renderer": {condition: "process_completed_successfully"}}}}
		  } else { {} }
		} else { {} })
		let native_after = (if $shared and ("replay" in $parallel_suites) and ("check-mecha-native" in $serial_suites) {
		  {"check-mecha-native": {depends_on: {replay: {condition: "process_completed_successfully"}}}}
		} else { {} })
		let group_deps = (if $shared {
		  ($parallel_suites | append (if ($serial_suites | is-not-empty) { [($serial_suites | last)] } else { [] }))
		  | reduce -f {} {|s, acc| $acc | merge {($s): {condition: "process_completed_successfully"}} }
		} else { {} })
		let group = (if $shared { {"host-cycle": {entrypoint: ["nu" "-c" "exit"], depends_on: $group_deps, availability: {exit_on_skipped: true}}} } else { {} })
		let suites = (if $shared { ["host-cycle"] } else { $pending })
		# Host integration polls promptly without shortening the startup failure window.
		let pc_raw = (open .bayt/process-compose.yaml)
		let probes = ($pc_raw | get processes | transpose name spec
		  | where {|p| \(B._hostProbeFilter)(($p.spec.readiness_probe?.period_seconds? | default 1) > 1) and ($p.spec.readiness_probe?.failure_threshold? != null) }
		  | each {|p| {($p.name): {readiness_probe: ($p.spec.readiness_probe | merge {
		      period_seconds: 1
		      failure_threshold: ($p.spec.readiness_probe.failure_threshold * $p.spec.readiness_probe.period_seconds)
		    })}} }
		  | reduce -f {} {|item, acc| $acc | merge $item })
		let pvars = (open --raw .bayt/process-compose.yaml | lines | parse -r '(?<var>[A-Z0-9_]+_PORT):-(?<def>[0-9]+)' | where (($it.def | into int) >= 10000) | get var | uniq | sort)
		mut next_p = (15000 + (((($nu.pid * 2654435761) + (random int 0..999999)) mod 85) * 200))
		let ok = (try {
		  for suite in $suites {
		    let sdir = ($work | path join $"suite-($suite)")
		    mkdir $sdir
		    let alloc = (^mise x -- deno eval --no-config 'const vars = JSON.parse(Deno.args[0]); let p = Number(Deno.args[1]); const out = {}; for (const k of vars) { while (true) { try { const l = Deno.listen({ hostname: "127.0.0.1", port: p }); l.close(); break; } catch { p++; } } out[k] = String(p++); } out._next = String(p); console.log(JSON.stringify(out));' ($pvars | to json -r) ($next_p | into string) | from json)
		    $next_p = ($alloc._next | into int)
		    load-env ($alloc | reject _next | merge { BAYT_LOCAL_WORK_DIR: $sdir })
		    let sdir_fwd = ($sdir | str replace -a (char -u 5c) '/')
		    # One merged file: process-compose drops the environment of a process a
		    # second config file touches, and the probes touch every service.
		    ($pc_raw | merge deep {log_location: $"($sdir_fwd)/proc.log", processes: ($probes | merge deep $chain | merge deep $replay_after | merge deep $native_after | merge deep $group)}) | to yaml | save -f ($sdir | path join "pc.yaml")
		    \(B._hostStart)let suite_err = (try {
		      ^$pc_bin --no-server -L ($sdir | path join "pc.log") -f ($sdir | path join "pc.yaml") run $suite
		      null
		    } catch {|err|
		      $err
		    })
		    for pf in (do { cd $sdir; glob "pg-*/postmaster.pid" }) {
		      try { ^mise x -- pg_ctl -D ($pf | path dirname) -m immediate -w stop | ignore } catch { }
		    }
		    try {
		      ps -l | where ((($it.command? | default "") | str contains $sdir) or (($it.command? | default "") | str contains $sdir_fwd)) and ($it.pid != $nu.pid) and ($it.name =~ '(?i)(postgres|caddy|postgrest|deno|daprd|conduit|redis-server|rclone|imgproxy|redpanda-connect|mailpit|hydra)') | each {|p| try { kill -f $p.pid } catch { } } | ignore
		    } catch { }\(B._hostTimings)
		    if $suite_err != null {
		      let proc_log = ($sdir | path join "proc.log")
		      if ($proc_log | path exists) {
		        let plines = (open --raw $proc_log | lines | where (not ($it | str contains "http.log.access")) and (not ($it | str contains "NOTICE:")) and (not ($it | str contains "WARNING:  cast will be ignored")))
		        print -e ($plines | where ($it | str contains $"\"process\":\"($suite)\"") | last 80 | str join (char nl))
		        print -e ($plines | last 120 | str join (char nl))\(B._hostCritical)
		      }
		      let pc_log = ($sdir | path join "pc.log")
		      if ($pc_log | path exists) {
		        print -e (open --raw $pc_log | lines | last 80 | str join (char nl))
		      }
		      error make { msg: ($suite_err.msg? | default $"suite ($suite) failed") }
		    }
		  }
		  true
		} catch {|err|
		  print -e ($err.msg? | default ($err | to text))
		  false
		})
		try { rm -rf $work } catch { }
		if (not $ok) { exit 1 }
		\(B._recordChecks)
		"""

	_switch: #Switch
	// mecha's images, named by #DefaultCluster.
	_mechaContexts: {
		for s, pin in mecha.published if mecha.#PackageImages[s] == _|_ {
			"libraries_mecha-\(s)-image": (_switch & {service: "libraries_mecha-\(s)-image", "pin": pin}).out
		}

		// An image mecha has not published yet builds in the monorepo alone:
		// elsewhere a build that needs it pulls a reference that names why.
		for s in list.Concat([mecha.#Images, [if B.cluster.state.events != _|_ for e in mecha.#EventsImages {e}]]) if mecha.#PackageImages[s] == _|_ if mecha.published[s] == _|_ {
			"libraries_mecha-\(s)-image": "${MONOREPO_COMPOSE_MODE:-docker-image://unpublished.invalid/mecha-publishes-no-\(s)-image-yet}${MONOREPO_COMPOSE_MODE:+:libraries_mecha-\(s)-image}"
		}
	}
	// omnishell's runtime tree, as one image.
	_omnishell:        omnishell.#RuntimeImage
	_omnishellContext: (_switch & {service: _omnishell, pin: omnishell.published.runtime}).out
	_omnishellCopy:    "COPY --from=\(B._omnishell) / /omnishell"
	// Monorepo trees a stage carries in the monorepo: views of the siblings'
	// targets, which in a mirror switch to an image with no /monorepo, and
	// so copy nothing.
	_views: {
		let V = self
		#views: [...string]
		dockerfile: defaultCopy: {for v in V.#views {
			(v): {
				from: name: v
				srcs: ["/monorep[o]"]
				dst:  "/monorepo/"
			}
		}}
		compose: build: additional_contexts: {for v in V.#views {(v): (_switch & {service: v, pin: core.lock.images.busybox}).out}}
	}
	_toolchainViews:    #ToolchainViews
	_toolchainEpilogue: _toolchainTrees.dockerfile.epilogue
	_toolchain:         _toolchainTrees
	// What a stack builds its images from beyond the app: mecha's and
	// omnishell's targets, with the compose files that declare them.
	_imageViews: list.Concat([
		[for s in mecha.#Images if mecha.#PackageImages[s] == _|_ {"libraries_mecha-\(s)-image_bayt"}],
		[for s in mecha.#Sourced {"libraries_mecha-\(s)-image_srcs"}],
		[if B.cluster.state.events != _|_ for s in mecha.#EventsImages for v in ["bayt", "srcs"] {"libraries_mecha-\(s)-image_\(v)"}],
		[for v in ["srcs", "bayt"] {"\(_omnishell)_\(v)"}],
		["workspaceroot-pronto-sources_bayt"],
	])

	_mechaRuntime: mecha.#Runtime & {"project": B.meta.app, "cluster": B.cluster}
	// A runner rebuilds the stack its closure brings up, from the sources the
	// runtime's images are built from. Launch reaches them through `:outs`
	// edges, which a `:srcs` view does not follow, so each is named.
	_stackSrcs: [for k, _ in B._mechaRuntime.targets
	let t = project.targets[k]
	if t != null if t.dockerfile != _|_
	if len(t.srcs.globs) > 0 || t.srcs.defaultGlobs != null {":\(k):srcs"}]
	// A runner's RUN builds its stack inside, where only what its image holds
	// and its build args reach: the switch, bayt's runtime the host names, the
	// siblings' views, and every mode's file, since the views carry only the
	// one the outer build's mode named.
	_runner: (_views & {#views: list.Concat([_toolchainViews, _imageViews])}) & {
		_env: *{} | {[string]: string}
		dockerfile: {
			preamble: list.Concat([
				[if B.accountsOnly {
					"ENV WEBAUTHN_RP_ID=caddy WEBAUTHN_ORIGIN=https://caddy:8443"
				}],
				[
					"ARG MONOREPO_COMPOSE_MODE",
					"ENV MONOREPO_COMPOSE_MODE=$MONOREPO_COMPOSE_MODE",
					"ARG BAYT_RUNTIME",
					"ENV BAYT_RUNTIME=$BAYT_RUNTIME",
				],
				[for k in list.SortStrings([for k, _ in _env {k}]) for line in ["ARG \(k)", "ENV \(k)=$\(k)"] {line}],
			])
			copy: [{srcs: ["monorepo/*.yaml"], dst: "./", parents: true}]
		}
		compose: build: args: {
			MONOREPO_COMPOSE_MODE: "${MONOREPO_COMPOSE_MODE:-}"
			BAYT_RUNTIME:          "${BAYT_RUNTIME:-}"
			for k, v in _env {(k): v}
		}
	}

	_processComposeAdd: [{
		platforms: {
			amd64: {
				url:      "https://github.com/F1bonacc1/process-compose/releases/download/v1.124.0/process-compose_linux_amd64.tar.gz"
				checksum: "sha256:487ce011d5324b4578d3ec1860aaa1dd3a95bd4b2b433e03791f73a23d215fd3"
			}
			arm64: {
				url:      "https://github.com/F1bonacc1/process-compose/releases/download/v1.124.0/process-compose_linux_arm64.tar.gz"
				checksum: "sha256:98e02400a05d1da74a6506a4ffb2682b1205b18f02ecfbfdea1005f9389fc52d"
			}
		}
		dest:   "/usr/local/bin/process-compose"
		unpack: true
	}]

	// The terminal's statics served from omnishell's tree (target /omnishell/),
	// which the caddy copies from that image; the cluster serves the app's
	// own (#DefaultCluster). Named from omnishell's root, and never none: a
	// caddy without them would serve no interpreter.
	terminalStatics: [_, ...{file: string, target: string, ...}]
	screenSources:   [...string]
	accountsOnly:    *false | bool
	_runtimeStatics: [for s in B.terminalStatics if strings.HasPrefix(s.target, "/omnishell/") {s}]

	_presentation: {
		caddy: {
			workdir: "/pronto"
			hmr: {
				native:    true
				code:      [".pronto/live/readiness/**"]
				configs:   [B.cluster.meta.caddyfile]
				reactions: {code: "none", configs: "restart", assets: "restart"}
				assets:    [".certs/**"]
				tools:     []
				docs:      []
			}
		}
		render: {
			workdir: "/render"
			hmr: {
				native: true
				// The development door's entry (emit.cue's _doorPolicy).
				code:      [".pronto/development/index.html"]
				reactions: {code: "none", assets: "restart"}
				assets:    [".pronto/development/shell.json"]
				configs:   []
				tools:     []
				docs:      []
			}
		}
	}

	project: core.#project & sayt.gate & {
		if len(B.checks) > 0 || B.fixtureSeeds != _|_ {
			files: "integration-checks.json": {
				for name, c in B.checks {"check-\(name)": {seeded: c.seeded}}
				if B.fixtureSeeds != _|_ {
					for name, flag in B.fixtureSeeds {(name): {seeded: flag}}
				}
			}
		}
		if B.cluster.meta.served != _|_ {
			files: "serving.json": {version: 1, inputs: B.cluster.meta.served.inputs, attributes: B.cluster.meta.served.attributes, frames: B.cluster.meta.served.frames}
		}
		files: "presentation.json": {
			dockerfile: """
				FROM \(B.cluster.surface.targets.caddy.dockerfile.from.name) AS caddy
				WORKDIR /pronto
				RUN mkdir -p /pronto/.pronto/live/readiness
				COPY --chown=65534:65534 \(B.cluster.meta.caddyfile) /pronto/\(B.cluster.meta.caddyfile)
				COPY --chown=65534:65534 .certs/ /pronto/.certs/
				COPY --chown=65534:65534 .pronto/live/srv/ /pronto/.pronto/live/srv/
				COPY --chown=65534:65534 .pronto/live/omnishell/ /pronto/.pronto/live/omnishell/
				RUN mkdir -p /data /config /etc/caddy && chown 65534:65534 /pronto /data /config /etc/caddy
				USER 65534:65534
				"""
			caddyfile: B.cluster.meta.caddyfile
			for name, part in B._presentation {
				(name): {watch: (core.#hmrCompose & {hmr: part.hmr, workdir: part.workdir}).watch}
			}
		}

		files: "say.yaml": say: {for verb in ["launch", "integrate"] {
			(verb): rulemap: {
				builtin: {
					stop: true
					cmds: [{use: sayt.#Modules.task, do: [
						if verb == "integrate" {#"def --wrapped run-integration [...args] { \#(B._integrationSetup)bayt-task integrate-action --generate ...$args }; run-integration"#},
						"bayt-task launch-action --generate",
					][0]}]
				}
				host: {
					let setup = [if verb == "integrate" {B._integrationSetup}, ""][0]
					let afterStack = [if verb == "integrate" {"; \(B._hostChecks)"}, ""][0]
					platform: "host"
					stop:     true
					cmds:     [{use: sayt.#Modules.task, do: "def --wrapped host-verb [...args] { if (\"--watch\" in $args) or (\"-w\" in $args) { error make {msg: \"Native watch is disabled; use sayt launch --watch for Docker\"} }; \(setup)with-env { MISE_ENV: 'host' } { ^mise install; bayt-task \(verb) --generate ...$args }\(afterStack) }; host-verb"}]
				}
			}
		}}
		// A verb that reads omnishell's tree (OMNISHELL_DIR, else `mise
		// where`) — build's served tree, launch's and integrate's live tree,
		// release@pages's interpreter, release@cloudflare's fragment
		// (bundle/bundle.ts, bundle/edge.ts) and release@k8s's baked door —
		// runs this first at each such platform. sayt keeps a rule without a
		// platform at the verb's default platform alone, and a platform's own
		// rules alone under `verb@platform`; it runs rules in ascending priority, and the
		// builtin (0) and every platform rule stop. omnishell's data-plane
		// bundle is a build product (omnishell's bayt `bundle`): in the
		// monorepo, where the switch is set, the verb builds it from the
		// checkout's mecha; a release ships it, and one without it is refused
		// here rather than served as a dead terminal. The graph cannot carry
		// this edge: the targets an app commits are its mirror's, and a
		// cross-project dep includes a tree the mirror lacks.
		_nativeDistribution: distribution.#Project & {domain: B.meta.domain}
		_bundleGates: {
			build:     {default: true, platforms: [for p in B.meta.native if p == "android" || p == "ios" {p}]}
			launch:    {default: true, platforms: ["host", "compose"]}
			integrate: {default: true, platforms: ["host"]}
			release: {default: false, platforms: list.Concat([
				[for t in B.meta.targets if t == "pages" || t == "cloudflare" || t == "k8s" {t}],
				[for n, t in B.meta.deploymentTargets if t == "pages" || t == "cloudflare" || t == "k8s" {n}],
			])}
		}
		_bundleCommands: [{do: "\(_omnishellBundle); omnishell-bundle"}]
		_bundleGate: {priority: -2, cmds: _bundleCommands}
		// Cache the test modules after setup installs the tools that build their imports.
		files: "say.yaml": say: setup: rulemap: "omnishell-bundle": {priority: 1, cmds: _bundleCommands}
		if len(B.meta.native) > 0 {
			files: "say.yaml": say: build: rulemap: {
				if list.Contains(B.meta.native, "android") {
					android: {
						platform: "android"
						stop:     true
						cmds:     [{do: _nativeDistribution.nativeAndroid}]
					}
				}
				if list.Contains(B.meta.native, "ios") {
					ios: {
						platform: "ios"
						stop:     true
						cmds:     [{do: _nativeDistribution.nativeIos}]
					}
				}
			}
		}
		files: "say.yaml": say: {for verb, g in _bundleGates if g.default || len(g.platforms) > 0 {
			(verb): rulemap: {
				if g.default {"omnishell-bundle": _bundleGate}
				for p in g.platforms {"omnishell-bundle-\(p)": _bundleGate & {platform: p}}
			}
		}}
		_omnishellBundle: "use tools.nu [run-mise]; def --wrapped omnishell-bundle [...args] { let omnishell = (if ($env.OMNISHELL_DIR? | default '') != '' { $env.OMNISHELL_DIR } else { (run-mise where github:bonisoft3/omnishell | str trim) }); if (run-mise env --json | from json | get -o MONOREPO_COMPOSE_MODE | default '') != '' { run-mise tool-stub ((run-mise where github:bonisoft3/sayt | str trim) | path join task.toml) -t ($omnishell | path join .bayt Taskfile.yml) bayt:bundle } else if not ($omnishell | path join interpreter vendor mecha-client.js | path exists) { error make {msg: $\"($omnishell) carries no interpreter/vendor/mecha-client.js, the terminal's data-plane bundle an omnishell release ships\"} } }"
		if len(B.meta.hatchDirs) > 0 {
			_hatchBuildCmd: strings.Join([for d in B.meta.hatchDirs {
				"if ('\(d)/build.ts' | path exists) { run-mise exec -- deno run -A '\(d)/build.ts' }"
			}], "; ")
			_hatchGate: {priority: -1, cmds: [{do: "use tools.nu [run-mise]; \(_hatchBuildCmd)"}]}
			_hatchGates: {
				generate:  {default: true, platforms: []}
				build:     {default: true, platforms: []}
				lint:      {default: true, platforms: []}
				test:      {default: true, platforms: []}
				launch:    {default: true, platforms: ["host", "compose"]}
				integrate: {default: true, platforms: ["host"]}
				release: {default: false, platforms: list.Concat([
					[for t in B.meta.targets if t == "cloudflare" || t == "docker" || t == "k8s" {t}],
					[for n, t in B.meta.deploymentTargets if t == "cloudflare" || t == "docker" || t == "k8s" {n}],
				])}
			}
			files: "say.yaml": say: {for verb, g in _hatchGates if g.default || len(g.platforms) > 0 {
				(verb): rulemap: {
					if g.default {"hatch-build": _hatchGate}
					for p in g.platforms {"hatch-build-\(p)": _hatchGate & {platform: p}}
				}
			}}
		}

		// The app is its repository's root, in its mirror and in the monorepo
		// alike: the files it commits are its mirror's. Its images take the
		// monorepo's layout where the switch is on.
		dir:      "."
		name:     B.meta.app
		imageDir: "${MONOREPO_COMPOSE_MODE:+\(B.meta.dir)}"
		bake: cache: {
			type:     "registry"
			registry: "registry.depot.dev/${DEPOT_PROJECT_ID:-f5k5087x1b}"
			scope:    "\(B.meta.app)-bake-cache-v1"
		}

		// Cluster targets built from or copying omnishell's tree or mecha's
		// images resolve them through the monorepo switch.
		targets: {for k, t in B._mechaRuntime.targets {
			if k != "launch" {(k): t}
			if t != null if t.dockerfile != _|_ {
				if t.dockerfile.from != null if t.dockerfile.from.name != _|_ if B._mechaContexts[t.dockerfile.from.name] != _|_ {
					(k): compose: build: additional_contexts: (t.dockerfile.from.name): B._mechaContexts[t.dockerfile.from.name]
				}
				if t.dockerfile.copy != _|_ {
					for c in t.dockerfile.copy if c.from != _|_ if c.from.name != _|_ {
						if c.from.name == B._omnishell {
							(k): compose: build: additional_contexts: (B._omnishell): B._omnishellContext
						}
						if B._mechaContexts[c.from.name] != _|_ {
							(k): compose: build: additional_contexts: (c.from.name): B._mechaContexts[c.from.name]
						}
					}
				}
			}
		}}
		// What every up closure includes: the switch's file, and the networks
		// the cluster's targets join, declared in a file of the app's (emit.cue
		// writes both). One list, since two declarations of it would conflict
		// where both apply.
		compose: includes: [
			"monorepo/${MONOREPO_COMPOSE_MODE:-docker-image}.yaml",
			if B.cluster.surface.networks != _|_ {"compose.networks.yaml"},
		]
		// A door built as a release takes them from the release.
		if len(B._runtimeStatics) > 0 if B.cluster.meta.served == _|_ {
			targets: caddy: {
				dockerfile: defaultCopy: {for s in B._runtimeStatics {
					(s.target): {from: name: B._omnishell, srcs: [s.file], dst: s.target, chown: core.#users.nobody}
				}}
				compose: build: additional_contexts: (B._omnishell): B._omnishellContext
			}
		}
		targets: {
			test: cmd: builtin: srcs: env: ["OMNISHELL_GENERATED_FUEL"]

			// The app's pinned toolchain, and in the monorepo the runtime's tree,
			// which mise.local.toml names (_toolchain).
			"setup": sayt.setup & mise.install & B._toolchain & {
				dockerfile: core.nubox
			}

			// Git refs are outside the app tree; sample them before lint's cache check.
			"lint-inputs": mise.exec & {
				deps: [":generate"]
				taskfile: incremental: false
				cmd: builtin: {
					shell: "nu"
					do:    "^nu -I \(sayt.#Modules.saytDir) -c 'use tools.nu [run-mise]; let pronto = \(B._prontoNu); run-mise exec -- deno run --config ($pronto | path join deno.json) --allow-read --allow-write=.pronto --allow-run --allow-env ($pronto | path join check-proto.ts) --baseline .'"
				}
			}
			// lint and test carry their check as the RUN, so a bake runs them and
			// an unchanged one is a cache hit.
			"lint": sayt.lint & mise.exec & B._program & {
				deps: [":generate", ":lint-inputs"]
				cache: full: false
				dockerfile: from: ref: ":generate"
				srcs: {
					globs:          [".bayt/checks.yaml", ".pronto/facts/*.jsonl"]
					defaultExclude: {"pronto-tests": null, "pronto-bayt": null, "pronto-history": null}
				}
				cmd: builtin: {do: B._actions.lint, shell: "nu", dockerfile: do: "cue vet -c ./..."}
			}
			"generate": sayt.generate & mise.exec & B._program & {
				state: globs: [".bayt/checks.yaml", ".bayt/say.yaml", ".bayt/Taskfile.yml", ".bayt/Taskfile.bayt.yml", ".pronto/check-inputs.json", ".pronto/verification/**"]
				dockerfile: {}
				cmd: builtin: {do: B._actions.generate, shell: "nu", dockerfile: do: B.meta.generateCmd}
			}
			"build": sayt.build & mise.exec & B._program & {
				deps: [":generate"]
				dockerfile: from: ref: ":generate"
				srcs: {globs: [".bayt/checks.yaml"], defaultExclude: "pronto-bayt": null}
				cmd: builtin: {do: B._actions.build, shell: "nu"}
			}
			"test": sayt.test & mise.exec & {
				srcs: B._program.srcs & {
					globs:          [".bayt/checks.yaml", ".pronto/facts/*.jsonl"]
					defaultExclude: {"pronto-tests": null, "pronto-bayt": null}
				}
				cmd: builtin: {do: B._actions.test, shell: "nu", dockerfile: do: B.meta.testCmd}
				dockerfile: from: ref: *":build" | string
			}
			for verb in ["launch", "integrate"] {
				"\(verb)-action": {
					deps:     [":build"]
					taskfile: {incremental: verb == "integrate", run: "always"}
					if verb == "integrate" {
						srcs: {
							globs: B._integrationSources
							env: list.Concat([B._integrationEnv, ["MONOREPO_COMPOSE_MODE", "BAYT_IMAGE_TAG", "BAYT_PULL_POLICY"]])
						}
					}
					cmd: builtin: {do: B._actions[verb], shell: "nu"}
				}
			}

			// The cluster's aggregate; the sayt template gives it the entry
			// flags and the profile `skaffold dev` fires on.
			"launch": sayt.launch & {
				for k, v in B._mechaRuntime.targets.launch if k != "deps" {(k): v}
				deps: list.Concat([[":build:outs"], B._mechaRuntime.targets.launch.deps])
				taskfile: incremental: false
				cmd: "launch": {
					shell:      "nu"
					dockerfile: null
					do:         B._localLaunchDo
				}
			}
			"visual": {
				"process-compose": activate: "mise x --"
				activate: ""
				entrypoint: {
					shell: "nu"
					do:    "if ('tests/visual-fixture.ts' | path exists) { ^deno run --no-lock --allow-env --allow-net --unsafely-ignore-certificate-errors=caddy,localhost,127.0.0.1 tests/visual-fixture.ts }; let omni = (if (($env.OMNISHELL_DIR? | default '') != '') { $env.OMNISHELL_DIR } else { (^mise where github:bonisoft3/omnishell | str trim) }); ^deno run --lock .task/visual.lock --node-modules-dir=auto --allow-all --unsafely-ignore-certificate-errors=caddy,localhost,127.0.0.1 ($omni | path join 'check-visual.ts') ."
					env: {
						APP_URL: {peer: "caddy", port: "door", host: "localhost", prefix: "https://"}
						let door = resilience.resilience.timeouts.door
						SETTLE_TIMEOUT_MS: "\((door.auth+door.crud)*1000)"
					}
					after: {
						launch: "healthy"
					}
				}
			}
			// Visual lint. `up: true, manual: true` is a load-by-name point
			// kept off the bare-up stack, which is the shape this needs: a
			// browser cannot reach a running caddy from a build RUN, so the
			// check is the container's CMD and the verdict is its exit code.
			"integrate": {
				// Image-only runtime dependencies keep its toolchain out of the visual checker.
				deps: [":launch:outs"]
				taskfile: incremental: true
				srcs: globs:           list.Concat([[".pronto/shell/**"], [if B.accountsOnly if B.project.targets.integrate.srcs.defaultGlobs["visual-fixtures"] == _|_ {"tests/visual-session.ts"}], B.screenSources])
				activate: ""
				dockerfile: {
					from: name: core.lock.images.playwright
					preamble: [
						"COPY --from=\(core.lock.images.deno_bin) /deno /usr/local/bin/deno",
						"ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright",
						"ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1",
						"ENV DENO_DIR=/deno-cache",
						B._omnishellCopy,
					]
				}
				cmd: {
					"builtin": {
						shell:      "nu"
						dockerfile: null
						srcs: {
							globs: list.Concat([B._integrationSources, [".mise.host.toml", "mise.host.lock"], [for _, c in B.checks for s in c.srcs if !list.Contains(B._integrationSources, s) {s}]])
							env: list.Concat([B._integrationEnv, ["PRONTO_HOST_PROFILE", "BAYT_LOCAL_MOCK_AI", "PLAYWRIGHT_BROWSERS_PATH"]])
						}
						do: B._localIntegrateDo
					}
					"deno-install": (deno.#containerCmd & {
						do: "deno install --node-modules-dir=auto --entrypoint /omnishell/check-visual.ts"
					}).out
				}
				compose: {
					up:     true
					manual: true
					// Compose resolves this from .bayt/, not the app directory.
					build: additional_contexts: (B._omnishell): B._omnishellContext
					// The TLS door, so the browser speaks h2 as a reader's does (see
					// the Caddyfile's door), whose certificate Caddy's own CA signs.
					environment: {
						APP_URL: "https://caddy:8443"
						for k, v in B._visualEnv {(k): v}
						// A screen settles once its guest and its reads have
						// answered, each inside its door's bound.
						let door = resilience.resilience.timeouts.door
						SETTLE_TIMEOUT_MS: "\((door.auth+door.crud)*1000)"
					}
					// The aggregate the whole runtime hangs off, healthy: loaded on its
					// own the closure brings the plane up, and under the verb, which
					// brought it up first, this is a health check — see the visual
					// check in omnishell/terminal.cue. Qualified, as bayt names it.
					depends_on: "\(B.meta.app)-launch": condition: "service_healthy"
					command: [
						"deno", "run", "--node-modules-dir=auto",
						"--allow-all",
						"--unsafely-ignore-certificate-errors=caddy",
						"/omnishell/check-visual.ts", ".",
					]
				}
				// The container's exit code IS the verdict, and `cmd: builtin:
				// null` leaves the image carrying only the playwright base's own
				// CMD — so a command that lost the checker would exit 0 having
				// photographed nothing. Stated as a constraint, dropping it is a
				// generate-time error instead.
				_runsChecker: list.Contains(compose.command, "/omnishell/check-visual.ts")
				_runsChecker: true
			}
			"ci-visual": sayt.ci & B._ciTask & B._runner & {
				#closure: "integrate"
				#check:   "visual"
				_env:     B._visualEnv
				deps:     list.Concat([[":integrate:srcs", ":integrate:bayt"], B._stackSrcs])
			}
			if B.cluster.capabilities.server {
				let schema = B.cluster.surface.schema
				"replay": {
					activate: "mise x --"
					entrypoint: {
						do:    #"let pronto = (if (($env.PRONTO_DIR? | default '') != '') { $env.PRONTO_DIR } else { (^mise where github:bonisoft3/pronto | str trim) }); if (($env.BAYT_LOCAL_WORK_DIR? | default '') != '') { let work = $env.BAYT_LOCAL_WORK_DIR; let pgroll = ($work | path join 'replay-pgroll'); if ('.bayt/bayt.migrate.json' | path exists) { rm -rf $pgroll; mkdir $pgroll; let m = (open .bayt/bayt.migrate.json | get dockerfile); ($m | get -o copy | default []) | each {|c| $c.srcs | each {|s| cp $s ($pgroll | path join (if ($c.dst | str ends-with '/') { $s | path basename } else { $c.dst | path basename })) } } | ignore; ($m | get -o epilogue | default []) | each {|e| let lines = ($e | lines); if ($lines.0 | str starts-with "COPY <<'PGROLL' /tmp/") { let name = ($lines.0 | parse "COPY <<'PGROLL' /tmp/{name}.parts" | get 0.name); ($lines | skip 1 | take while {|l| $l != "PGROLL" } | str join "" | decode base64) | save --raw -f ($pgroll | path join $name) } else if ($lines.0 | str starts-with "COPY <<'PGROLL' /pgroll/") { let name = ($lines.0 | parse "COPY <<'PGROLL' /pgroll/{name}" | get 0.name); $lines.1 | save --raw -f ($pgroll | path join $name) } else if ($lines.0 | str starts-with "COPY <<'RECONCILE' /pgroll/") { let name = ($lines.0 | parse "COPY <<'RECONCILE' /pgroll/{name}" | get 0.name); ($lines | skip 1 | drop 1 | str join "\n") | save --raw -f ($pgroll | path join $name) } } | ignore }; let os = (match $nu.os-info.name { 'macos' => 'macos', 'windows' => 'windows', _ => 'linux' }); let sh = (if ('services/migrate/migrate.nu' | path exists) { 'services/migrate/migrate.nu' } else if ('services/migrate/migrate.sh' | path exists) and ($os != 'windows') { 'services/migrate/migrate.sh' } else { ((^mise where github:bonisoft3/mecha | str trim) | path join 'services/migrate/migrate.nu') }); with-env { PRONTO_REPLAY_INITDB: ($work | path join 'initdb.d'), PRONTO_REPLAY_PGROLL_DIR: $pgroll, PRONTO_MIGRATE_SH: $sh, PRONTO_REPLAY_ISOLATED_DIR: $work } { ^deno run --config ($pronto | path join 'deno.json') --allow-read --allow-write --allow-run --allow-env --allow-net=127.0.0.1 ($pronto | path join 'check-replay.ts') . } } else { ^deno run --config ($pronto | path join 'deno.json') --allow-read --allow-write --allow-run --allow-env ($pronto | path join 'check-replay.ts') . }"#
						shell: "nu"
						env: {
							for k, v in B.cluster.surface.targets[schema.target].compose.environment {(k): v}
							if schema.pgroll != _|_ for k, v in B.cluster.surface.targets[schema.pgroll.target].compose.environment if k != "DATABASE_URL" {(k): v}
							for k, v in B._replayEnv {(k): v}
							PRONTO_REPLAY_PG_ARGS: json.Marshal(mecha.#PostgresArgs)
							PGHOST:                {peer: schema.target, port: "pg", part: "host"}
							PGPORT:                {peer: schema.target, port: "pg", part: "port"}
						}
						after: (schema.target): "healthy"
					}
				}
				"ci-replay": {
					activate: ""
					taskfile: incremental: false
					compose: build: args: B._replayEnv
					deps: list.Concat([
						[B._base, ":\(schema.target)"],
						[if schema.pgroll != _|_ {":\(schema.pgroll.target)"}],
					])
					srcs: globs: list.Concat([[
						".bayt/process-compose.yaml",
						".pronto/cluster.json",
						"tests/[r]eplay.json",
						"tests/[r]eplay/**",
					], B.cluster.state.migrations])
					dockerfile: {
						from: ref: ":\(schema.target)"
						add: B._processComposeAdd
						copy: list.Concat([
							[
								{from: {ref: B._base}, srcs: ["/root/.local"], dst: "/root/.local"},
								{from: {ref: B._base}, srcs: ["/monorep[o]"], dst: "/monorepo/"},
							],
							[if schema.pgroll != _|_ {{from: {ref: ":\(schema.pgroll.target)"}, srcs: [schema.pgroll.dir], dst: schema.pgroll.dir}}],
						])
						preamble: [
							for k in list.SortStrings([for k, _ in B._replayEnv {k}]) for line in ["ARG \(k)", "ENV \(k)=$\(k)"] {line},
							"USER root",
							"ENV PATH=/root/.local/bin:/root/.local/share/mise/shims:/root/.local/share/lazybox/bin:$PATH",
							"ENV MISE_TRUSTED_CONFIG_PATHS=/monorepo",
							"ENV \(B.cluster.meta.door.env)=\(B.cluster.meta.door.port)",
							"RUN printf '#!/bin/sh\\nexit 0\\n' > /usr/local/bin/task && chmod 755 /usr/local/bin/task",
						]
					}
					cmd: builtin: {
						shell: "sh"
						do:    "PC_DISABLE_TUI=true process-compose --no-server -f .bayt/process-compose.yaml run replay"
					}
				}
			}

			let _denoStoreRestore = #"k="${kh%% *}"; case "$k" in *[!0-9a-f]*|"") exit 1;; esac; [ "${#k}" -eq 64 ]; d="${DENO_DIR:-/root/.cache/deno}"; s="${DENO_STORE:-/deno-store}"; mkdir -p "$d" "$s/entries" "$s/keys"; test ! -L "$s"; test ! -L "$s/entries"; test ! -L "$s/keys"; if [ -e "$s/keys/$k" ] || [ -L "$s/keys/$k" ]; then test -f "$s/keys/$k"; test ! -L "$s/keys/$k"; IFS= read -r prev < "$s/keys/$k"; suffix="${prev#"$k."}"; [ "$suffix" != "$prev" ]; case "$suffix" in *[!A-Za-z0-9_-]*|"") exit 1;; esac; test -d "$s/entries/$prev"; test ! -L "$s/entries/$prev"; for sub in remote npm jsr; do if [ -e "$s/entries/$prev/$sub" ] || [ -L "$s/entries/$prev/$sub" ]; then test -d "$s/entries/$prev/$sub"; test ! -L "$s/entries/$prev/$sub"; mkdir -p "$d/$sub"; cp -af "$s/entries/$prev/$sub"/. "$d/$sub"/; fi; done; fi"#
			let _denoStoreCommit = #"e="$(mktemp -d "$s/entries/$k.XXXXXX")"; g="${e##*/}"; for sub in remote npm jsr; do if [ -d "$d/$sub" ]; then mkdir -p "$e/$sub"; cp -af "$d/$sub"/. "$e/$sub"/ || { chmod -R u+w "$e"; rm -rf "$e"; exit 1; }; fi; done; chmod -R u+w "$e" || { rm -rf "$e"; exit 1; }; p="$(mktemp "$s/keys/.$k.XXXXXX")"; printf '%s\n' "$g" > "$p" || { rm -rf "$e" "$p"; exit 1; }; mv -f "$p" "$s/keys/$k" || { rm -rf "$e" "$p"; exit 1; }; find "$s" -mindepth 1 -maxdepth 1 ! -name entries ! -name keys -exec rm -rf {} +; find "$s/keys" -mindepth 1 -maxdepth 1 ! -name "$k" -exec rm -rf {} +; find "$s/entries" -mindepth 1 -maxdepth 1 ! -name "$g" -exec rm -rf {} +"#

			// Playwright's base with mise: its browsers need the libraries of the
			// distribution they were built for, so the toolchain comes to them.
			if B._browser {
				"browser": sayt.setup & mise.install & {
					let _warmBody = "#!/bin/sh\n" + #"set -eu; omni="$(mise where github:bonisoft3/omnishell)"; test -n "$omni"; test -d "$omni"; test -f "$omni/test/deno.json"; test -f "$omni/test/deno.lock"; test -f "$omni/test/harness.ts"; h1="$(sha256sum "$omni/test/deno.lock")"; h2="$(sha256sum "$omni/test/deno.json")"; kh="$(printf '%s\n%s\n' "${h1%% *}" "${h2%% *}" | sha256sum)"; \#(_denoStoreRestore); set -- "$omni/test/harness.ts"; for f in "$omni/test/screen-harness.ts" "$omni/test/localhost-door.ts" "$omni/test/engine-confidence/readiness.ts" "$omni/test/engine-confidence/journeys.ts" "$omni/test/engine-confidence/serve.ts" "$omni/test/engine-confidence/host-"*.ts; do if [ -f "$f" ]; then set -- "$@" "$f"; fi; done; mise x -- deno install --allow-import --config "$omni/test/deno.json" --lock "$omni/test/deno.lock" --frozen --entrypoint "$@"; \#(_denoStoreCommit)"#
					taskfile: incremental: false
					cmd: "playwright": {
						priority:   1
						shell:      "nu"
						dockerfile: null
						do:         B._installBrowser
					}
					dockerfile: {
						from: name: core.lock.images.playwright
						defaultPreamble: {
							"lazybox-copy":    {priority: -10, line: "COPY --from=\(core.lock.images.lazybox) /lazybox/ /root/.local/share/lazybox/"}
							"path-env":        {priority: -9, line: "ENV PATH=/root/.local/bin:/root/.local/share/lazybox/bin:$PATH"}
							"mise-trusted":    {priority: -8, line: "ENV MISE_TRUSTED_CONFIG_PATHS=/monorepo"}
							"playwright-path": {priority: -7, line: "ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright"}
							"playwright-skip": {priority: -6, line: "ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1"}
						}
						epilogue: list.Concat([
							B._toolchainEpilogue,
							["RUN --mount=type=cache,target=/deno-store,id=\(B.meta.app)-browser:/deno-store,sharing=locked <<'DENO_WARM'\n\(_warmBody)\nDENO_WARM"],
						])
					}
					compose: build: additional_contexts: B._toolchain.compose.build.additional_contexts
				}
			}

			for _, name in B._checkOrder {
				let c = B.checks[name]
				let base = [if c.browser {":browser"}, ":setup"][0]

				// The image is the base, which carries the toolchain, with
				// omnishell's runtime tree at /omnishell. The commands are nushell
				// on both paths, the host's process-compose and the image's
				// compose: a check that runs code of a platform tree finds the
				// tree with `mise where` (pronto's #Platform).
				if c.lake if B.cluster.state.events == _|_ {
					"check-\(name)": error("check \(name) reads the lake, which only an app that declares meta.events keeps")
				}
				"check-\(name)": {
					// The plane is an image-only dep, as visual lint's is.
					deps: [base, ":launch:outs"]
					// The tests grade the cluster .pronto/cluster.json describes.
					srcs: globs:                 [".pronto/cluster.json", for s in c.srcs {s}]
					"process-compose": activate: "mise x --"
					entrypoint: {
						shell: "nu"
						// The host writer's data directory (mecha's lake target).
						let lakeData = [if c.lake {"$env.LAKE_DATA = (($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir) | path join 'lake-data'); $env.LAKE_EXTENSIONS = (($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir) | path join 'lake-extensions'); "}, ""][0]
						do: lakeData + strings.Replace(strings.Join(c.cmds, "; "), "--unsafely-ignore-certificate-errors=caddy", "--unsafely-ignore-certificate-errors=caddy,localhost,127.0.0.1", -1)
						env: {
							if c.application {
								APP_URL: {peer: "caddy", port: "door", host: "localhost", prefix: "https://"}
								DOOR:    {peer: "caddy", port: "http", prefix: "http://"}
								ORIGIN:  ["${ORIGIN:-\(B.cluster.meta.door.scheme)://", {peer: "caddy", port: "door", host: "localhost"}, "}"]
							}
							if c.browser {
								let door = resilience.resilience.timeouts.door
								SETTLE_TIMEOUT_MS: "\((door.auth+door.crud)*1000)"
							}
							if c.database {
								DATABASE_URL:     ["postgres://${POSTGRES_USER:-postgres}:${POSTGRES_PASSWORD:-postgres}@", {peer: "database", port: "pg"}, "/${POSTGRES_DB:-\(B.meta.app)}"]
								PGRST_JWT_SECRET: B.cluster.surface.jwtSecret
							}
							if c.lake {
								LAKE_CATALOG: ["postgresql://${POSTGRES_USER:-postgres}:${POSTGRES_PASSWORD:-postgres}@", {peer: "database", port: "pg"}, "/lake"]
							}
						}
						if c.application {after: launch: "healthy"}
					}
					dockerfile: {
						from: ref: base
						copy: [{from: name: B._omnishell, srcs: ["/"], dst: "/omnishell"}]
						if len(c.warm) > 0 {
							let _needTrees = [
								for t in ["omnishell", "pronto", "mecha"]
								if (t == "omnishell" && c.browser) || len([for w in c.warm if w.tree != _|_ if w.tree == t {t}]) > 0 {t},
							]
							let _resolveTrees = [
								for t in _needTrees {
									#"tree_\#(t)="$(mise where github:bonisoft3/\#(t))"; test -n "$tree_\#(t)"; test -d "$tree_\#(t)""#
								},
							]
							let _baseHash = [
								if c.browser {
									#"test -f "$tree_omnishell/test/deno.lock"; test -f "$tree_omnishell/test/deno.json"; hb1="$(sha256sum "$tree_omnishell/test/deno.lock")"; hb2="$(sha256sum "$tree_omnishell/test/deno.json")"; acc="$acc;B:${hb1%% *}:${hb2%% *}""#
								},
							]
							let _entryChecksAndHashes = [
								for i, w in c.warm {
									let _rootPfx = [if w.tree != _|_ {"$tree_\(w.tree)"}, "."][0]
									let _tagPfx = [if w.tree != _|_ {"\(w.tree):"}, "ws:"][0]
									let _lkExpr = "\"\(_rootPfx)/\(w.lock)\""
									let _flagsTag = strings.Join(w.flags, "|")
									let _epChecks = strings.Join([for ep in w.entrypoints {"test -f \"\(w._entryRoot)/\(ep)\""}], "; ")
									strings.Join(list.Concat([
										[if w.config != _|_ {"test -f \"\(_rootPfx)/\(w.config)\""}],
										["test -f \(_lkExpr)", _epChecks],
										["hl=\"$(sha256sum \(_lkExpr))\""],
										[[
											if w.config != _|_ {
												"hc=\"$(sha256sum \"\(_rootPfx)/\(w.config)\")\"; acc=\"$acc;W\(i):\(_tagPfx)\(w.config):${hc%% *}:\(_tagPfx)\(w.lock):${hl%% *}|\(_flagsTag)\""
											},
											"acc=\"$acc;W\(i):no-config:\(_tagPfx)\(w.lock):${hl%% *}|\(_flagsTag)\"",
										][0]],
									]), "; ")
								},
							]
							let _entryInstalls = [
								for w in c.warm {
									let _rootPfx = [if w.tree != _|_ {"$tree_\(w.tree)"}, "."][0]
									let _cfgArg = [if w.config != _|_ {"--config \"\(_rootPfx)/\(w.config)\""}, "--no-config"][0]
									let _lkArg = "--lock \"\(_rootPfx)/\(w.lock)\""
									let _flagArgs = strings.Join([for fl in w.flags {"\"\(fl)\""}], " ")
									let _epArgs = strings.Join([for ep in w.entrypoints {"\"\(w._entryRoot)/\(ep)\""}], " ")
									strings.Join([
										for part in ["mise x -- deno install --allow-import", _cfgArg, _lkArg, "--frozen", _flagArgs, "--entrypoint", _epArgs]
										if part != "" {part},
									], " ")
								},
							]
							let _warmBody = "#!/bin/sh\n" + strings.Join(list.Concat([
								["set -eu"],
								_resolveTrees,
								[#"acc="v2""#],
								_baseHash,
								_entryChecksAndHashes,
								[#"kh="$(printf '%s\n' "$acc" | sha256sum)""#, _denoStoreRestore],
								_entryInstalls,
								[_denoStoreCommit],
							]), "; ")
							epilogue: [
								"RUN --mount=type=cache,target=/deno-store,id=\(B.meta.app)-check-\(name):/deno-store,sharing=locked <<'DENO_WARM'\n\(_warmBody)\nDENO_WARM",
							]
						}
					}
					cmd: "builtin": null
					compose: {
						up:     true
						manual: true
						build: additional_contexts: (B._omnishell): B._omnishellContext
						environment: {
							// The TLS door, whose certificate Caddy's own CA signs.
							if c.application {APP_URL: "https://caddy:8443"}
							// The plain listener, where a check reaches the door under any Host.
							if c.application {DOOR: "http://caddy:8080"}
							// What the app's absolute addresses are spelled against.
							if c.application {ORIGIN: B.cluster.surface.origin}
							// A browser check waits on screens as visual lint does.
							if c.browser {
								let door = resilience.resilience.timeouts.door
								SETTLE_TIMEOUT_MS: "\((door.auth+door.crud)*1000)"
							}
							if c.database {
								DATABASE_URL:     B.cluster.surface.databaseUrl
								PGRST_JWT_SECRET: B.cluster.surface.jwtSecret
							}
							if c.lake {
								LAKE_CATALOG: "postgresql://${POSTGRES_USER:-postgres}:${POSTGRES_PASSWORD:-postgres}@database:5432/lake"
								LAKE_DATA:    "/lake/data"
								// The writer's installed extensions, which the reader
								// loads and never fetches.
								LAKE_EXTENSIONS: mecha.#LakeExtensions
							}
							for k, v in c.env {(k): v}
						}
						if c.lake {volumes_from: ["\(B.meta.app)-lake:ro"]}
						if c.application {depends_on: "\(project.name)-launch": condition: "service_healthy"}
						// `$$` so compose leaves a variable to the container's shell.
						command: ["mise", "x", "--", "nu", "-c", strings.Join([for x in c.cmds {strings.Replace(x, "$", "$$", -1)}], "; ")]
					}
				}
				// The check's bkid runner (omnishell.#BkidCheck).
				"ci-\(name)": sayt.ci & B._ciTask & B._runner & {
					_env:     c.env
					#closure: "check-\(name)"
					#check:   name
					deps:     list.Concat([[":check-\(name):srcs", ":check-\(name):bayt"], B._stackSrcs])
				}
			}

			// Every suite in one runner, in turn: the target a CI with one
			// build per app runs (sayt/depot's `ci`). Each suite brings its own
			// stack up on the runner's daemon, so they run one at a time.
			"ci": sayt.ci & B._ciTask & B._runner & {
				_suites: [for n, _ in project.targets if strings.HasPrefix(n, "ci-") {n}]
				deps:    [for n in _suites for v in ["srcs", "bayt"] {":\(n):\(v)"}]
				srcs: defaultGlobs: graph: {glob: ".bayt/**"}
				cmd: builtin: do: #"""
					set -eu
					export DOCKER_HOST_TCP="$DOCKER_HOST"
					export DEPOT_DISABLE_OTEL=1
					docker compose --profile '*' config -o /tmp/ci-compose.yaml
					docker buildx bake --allow=fs.read=/ -f /tmp/ci-compose.yaml --print \#(strings.Join(_suites, " ")) > /tmp/ci-bake.json
					for target in \#(strings.Join(_suites, " ")); do
					 docker buildx bake -f /tmp/ci-bake.json --progress plain --set '*.output=type=cacheonly' ${SAYT_NO_CACHE:+--no-cache --set "*.cache-from=" --set "*.cache-to="} ${SAYT_NO_CACHE_FROM:+--set "*.cache-from="} ${SAYT_NO_CACHE_TO:+--set "*.cache-to="} "$target"
					done
					"""#
			}
			if list.Contains(B.meta.targets, "docker") && B.cluster.capabilities.server {
				// The appliance runs the airlock as the compose stack does: the
				// same images' contents as processes beside the database, one
				// address (127.0.0.1) under each service's compose name.
				let _renders = B.cluster.surface.targets.render != _|_
				let _effects = len(B.cluster.state.effects) > 0

				// Whether a process reads the running deployment's section: the
				// airlock, and auth for its providers.
				let _deployed = _effects || B.cluster.capabilities.auth
				let _ai = _effects && (len([for e in B.cluster.state.effects if e.ai != _|_ {e}]) > 0 || B.cluster.capabilities.ai != _|_)
				let _bridges = [for b in B.cluster.state.bridges if list.Contains(b.targets, "docker") {b}]

				// A container several bridges share (one per action) runs once.
				let _containers = {for b in _bridges {(b.container): b.appliance}}

				// The change feed, as compose runs it: Conduit off the logical slot,
				// the bus on daprd and Redis, and Redpanda Connect running the
				// pipelines and the drains' streams. These are process-compose's own
				// processes (.bayt/process-compose.yaml), given the images' binaries.
				let _capture = B.cluster.surface.containerCapture
				let _compute = len(B.cluster.state.computations) > 0
				let _risingwave = _compute && B.cluster.state.duckstreamEngine == "risingwave"
				// Both Conduit and RisingWave open replication connections as the owner.
				let _ownerReplication = [if _capture || _risingwave {"\n" + """
					  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolreplication)) THEN
					    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rds_replication') THEN
					      EXECUTE format('ALTER ROLE %I REPLICATION', current_user);
					    ELSIF NOT pg_has_role(current_user, 'rds_replication', 'MEMBER') THEN
					      RAISE EXCEPTION 'appliance: % reads the change feed, so it needs replication: GRANT rds_replication TO %', current_user, quote_ident(current_user);
					    END IF;
					  END IF;
					"""}, ""][0]

				// The transform runs the pipelines and the drains' streams.
				let _streams = len(B.cluster.state.pipelines) > 0

				// Durable retry (mecha's change-capture): a released appliance hands
				// each generated stream's failed record to its group's retry stream,
				// which mesh-events' daprd redelivers to the stream's /replay with
				// backoff and dead-letters past its attempts.
				let _replays = [for p in B.cluster.state.pipelines if p.replay != _|_ if p.group != _|_ {p}]
				let _replayPort = 4195
				let _subscriptions = strings.Join([for p in _replays {yaml.Marshal({
					apiVersion: "dapr.io/v2alpha1"
					kind:       "Subscription"
					metadata: name: "\(p.group)-retry"
					spec: {
						pubsubname: "redis-streams"
						topic:      "\(p.group)-retry"
						routes: default: "/\(p.name)/replay"
						deadLetterTopic: "\(p.group)-dead"
					}
					scopes: ["mechaed"]
				})}], "---\n")

				// The ticker sweeps schedules and timers; the airlock runs for as
				// long as the appliance does, so nothing wakes it.
				let _wakes = len(B.cluster.state.schedules) > 0 || len(B.cluster.state.timers) > 0
				let _timers = len(B.cluster.state.timers) > 0

				// Vector and the lake writer, each on its image's own binary.
				let _events = B.cluster.state.events != _|_
				let _blobs = B.cluster.capabilities.blobs
				let _seedBlobs = B.cluster.surface.targets["seed-blobs"] != _|_

				// A secret field's seal key: a released appliance holds a key of its
				// own, never the repository's development one (mecha.#DevSealKey).
				let _secrets = [if len([for e in B.cluster.state.effects if e.secretFields != _|_ {e}]) > 0 {"AIRLOCK_SEAL_KEY"}]

				// A computation's files, by the paths the processes' environment
				// names them, relative to the app.
				let _computed = [for f, _ in {for c in B.cluster.state.computations for f in list.Concat([[c.file], c.wasm, [if c.risingwave != _|_ {c.risingwave}], [if c.steps != _|_ {"\(c.steps).bundle.js"}]]) {(f): true}} {f}]

				// The forward migrations, which compose's migrate service applies: the
				// appliance runs that same process (process-compose.yaml), which what
				// reads the schema already waits on, over the migrate image's files.
				let _pgroll = B.cluster.surface.schema.pgroll
				let _requiredTables = [if len(B.cluster.state.schedules) > 0 {"schedule"}, ""][0]

				// process-compose expands ${VAR} in its files as it loads them, before
				// the YAML: a secret there (a quote in a password) breaks the file, so the
				// commands expand theirs in the shell ($$), and the admin URL is the one
				// appliance-entrypoint.sh encodes.
				let _ready = {period_seconds: 1, timeout_seconds: 5, failure_threshold: 120}

				// process-compose.yaml declares these processes too: an override's
				// `command` replaces their entrypoint (an override's entrypoint would
				// not), and its environment merges over theirs by name.
				// Each argument single-quoted for the shell, a quote closed and
				// escaped. process-compose expands variables in commands as it
				// loads the file, which the appliance's own commands rely on; a
				// bridge's command, the app's, is taken as written: its `$` doubled.
				let _command = {
					args:    [...string]
					literal: *false | bool
					out: strings.Join([for a in args {
						let q = strings.Replace(a, "'", "'\\''", -1)
						"'" + [if literal {strings.Replace(q, "$", "$$", -1)}, q][0] + "'"
					}], " ")
				}
				let _overlay = {
					version: "0.5"
					processes: {
						database: {
							command: (_command & {args: list.Concat([["docker-entrypoint.sh", "postgres"], mecha.#PostgresArgs, ["-c", "fsync=on", "-c", "synchronous_commit=on", "-c", "full_page_writes=on", "-c", "shared_buffers=512MB", "-c", "max_slot_wal_keep_size=${PG_MAX_SLOT_WAL_KEEP_SIZE:-1GB}"]])}).out
							readiness_probe: {
								exec: command: (_command & {args: ["sh", "-c", "if [ -n \"$${PGHOST:-}\" ] && [ ! -f /tmp/pronto-db-ready ]; then exit 1; fi; exec pg_isready -h \"$${PRONTO_PGHOST:-127.0.0.1}\" -p \"$${PRONTO_PGPORT:-5432}\" -d \"$${POSTGRES_DB:-\(B.meta.app)}\" -U \"$${POSTGRES_USER:-postgres}\""]}).out
								period_seconds:    1
								timeout_seconds:   5
								failure_threshold: 330
							}
						}
						// The bus keeps what it acknowledged to Conduit across a restart:
						// its log written before each reply in Debian's directory for it,
						// a cut or torn tail repaired on load.
						if _capture {
							redis: command: (_command & {literal: true, args: ["sh", "-c", "mkdir -p /var/lib/redis && exec redis-server --port \"$REDIS_PORT\" --save '' --appendonly yes --appendfsync always --aof-load-corrupt-tail-max-size 65536 --maxmemory \"${REDIS_MAXMEMORY:-256mb}\" --maxmemory-policy noeviction --dir /var/lib/redis"]}).out
						}
						electric: {
							readiness_probe: _ready & {exec: command: "httpcheck http://127.0.0.1:3002/v1/health"}
							command:         (_command & {args: ["sh", "-c", "set -eu; case \"$${PGHOST:-}\" in /*) echo \"electric: PGHOST is a Unix socket directory ($$PGHOST); Electric requires TCP (use the Cloud SQL Auth Proxy sidecar with PGHOST=127.0.0.1)\" >&2; exit 1;; esac; db=\"$${PRONTO_ADMIN_DB_URL:?appliance-entrypoint.sh sets it}\"; edb=\"$${PRONTO_ELECTRIC_DB_URL:-postgresql://electric:$${ELECTRIC_PASSWORD:-dev-electric-password}@127.0.0.1:5432/$${POSTGRES_DB:-\(B.meta.app)}?sslmode=disable}\"; edir=\"$${PRONTO_ELECTRIC_STORAGE_DIR:-$${PGDATA:-/var/lib/pgsql/data}/electric}\"; lost=$$(psql \"$$db\" -XAt -v ON_ERROR_STOP=1 -c \"SELECT 1 FROM pg_replication_slots WHERE slot_name = 'electric_slot_default' AND wal_status = 'lost';\"); if [ \"$$lost\" = \"1\" ]; then echo 'electric: slot electric_slot_default was lost; dropping it and clearing shape storage to rebuild' >&2; psql \"$$db\" -X -v ON_ERROR_STOP=1 -c \"SELECT pg_drop_replication_slot('electric_slot_default');\"; rm -rf \"$$edir\"; fi; exec env \"DATABASE_URL=$$edb\" \"ELECTRIC_SECRET=$${ELECTRIC_SECRET:-dev-electric-secret}\" ELECTRIC_MANUAL_TABLE_PUBLISHING=true ELECTRIC_PORT=3002 \"ELECTRIC_STORAGE_DIR=$$edir\" LD_LIBRARY_PATH=/electric-libs ELIXIR_ERL_OPTIONS=+fnu /electric-app/bin/entrypoint start"]}).out
						}
						// Large subset predicates exceed Bandit's HTTP/1 request line bound.
						caddy: {
							environment: ["PRONTO_UPSTREAM_ELECTRIC=h2c://127.0.0.1:3002", if _renders {"PRONTO_SSR=1"}, if _renders {"PRONTO_UPSTREAM_RENDER=127.0.0.1:8090"}, if _blobs {"PRONTO_UPSTREAM_RCLONE_S3=127.0.0.1:3900"}, if _blobs {"PRONTO_UPSTREAM_IMGPROXY=127.0.0.1:8081"}]
							if _blobs {
								depends_on: {
									"rclone-s3": condition: "process_healthy"
									imgproxy: condition: "process_healthy"
									if _seedBlobs {
										"seed-blobs": condition: "process_completed_successfully"
									}
								}
							}
						}
						if _blobs {
							"rclone-s3": {
								command:         (_command & {args: ["/usr/local/bin/appliance-rclone.sh"]}).out
								readiness_probe: _ready & {exec: command: "portcheck --port 3900"}
								availability:    {restart: "on_failure", exit_on_end: true}
							}
							imgproxy: {
								command: (_command & {args: ["/opt/imgproxy/bin/imgproxy"]}).out
								environment: [
									"IMGPROXY_BIND=127.0.0.1:8081",
									"IMGPROXY_USE_S3=true",
									"IMGPROXY_S3_ENDPOINT=http://127.0.0.1:3900",
									"AWS_ACCESS_KEY_ID=${RCLONE_ACCESS_KEY:-GK000000000000000000000000}",
									"AWS_SECRET_ACCESS_KEY=${RCLONE_SECRET_KEY:-0000000000000000000000000000000000000000000000000000000000000000}",
									"AWS_REGION=rclone",
									"IMGPROXY_MAX_SRC_RESOLUTION=50",
									"IMGPROXY_SET_CANONICAL_HEADER=false",
									"IMGPROXY_CACHE_CONTROL_PASSTHROUGH=true",
									"VIPS_WARNING=0",
									"MALLOC_ARENA_MAX=2",
									"FONTCONFIG_PATH=/etc/fonts",
									"VIPS_VECTOR=167772160",
									"LD_LIBRARY_PATH=/opt/imgproxy/lib",
								]
								depends_on: "rclone-s3": condition: "process_healthy"
								readiness_probe: _ready & {exec: command: "httpcheck http://127.0.0.1:8081/health"}
								availability:    {restart: "on_failure", exit_on_end: true}
							}
						}
						if _seedBlobs {
							"seed-blobs": {
								command: (_command & {args: ["/usr/local/bin/appliance-seed-blobs.sh"]}).out
								depends_on: "rclone-s3": condition: "process_healthy"
								availability: restart: "no"
							}
						}
						if _renders {
							render: {
								command:         (_command & {literal: true, args: ["sh", "-c", "exec /usr/local/bin/render-deno \(omnishell.#Render.serveArgs)"]}).out
								working_dir:     omnishell.#Render.workdir
								shutdown:        {signal: 15, timeout_seconds: 3}
								environment:     ["DENO_DIR=/render-deno-dir", "ENTRY=/render/entry.html", "PORT=\(omnishell.#Render.port)", "DOOR=http://127.0.0.1:${PORT:-8080}"]
								readiness_probe: _ready & {exec: command: "httpcheck \(omnishell.#Render.health)"}
							}
						}
						if _effects {
							for c, a in _containers {
								(c): {
									command:         (_command & {args: a.command, literal: true}).out
									readiness_probe: _ready & {exec: command: "portcheck --port \(a.port)"}
									availability:    {restart: "on_failure", exit_on_end: true}
								}
							}
							"airlock-mesh": {
								// As compose runs it: its deployment's endpoints rendered, then
								// every listener on loopback, metrics and profiling off.
								command:    (_command & {args: ["sh", "-c", "airlock-deno run --no-config --allow-read --allow-env --allow-write=/dapr/airlock/effects /app/airlock/render.ts /airlock/config.json /dapr/airlock/effects docker && exec /daprd --app-id airlock --dapr-listen-addresses 127.0.0.1 --dapr-internal-grpc-listen-address 127.0.0.1 --resources-path /dapr/airlock --resources-path /dapr/airlock/effects --config /dapr/config.yaml --dapr-http-port \(mecha.#AppliancePort.meshHttp) --dapr-grpc-port \(mecha.#AppliancePort.meshGrpc) --dapr-internal-grpc-port \(mecha.#AppliancePort.meshInternal) --metrics-port 0 --profile-port 0 --log-level info"]}).out
								depends_on: {
									for c, _ in _containers {(c): condition: "process_healthy"}
									if _blobs {"rclone-s3": condition: "process_healthy"}
								}
								// Each endpoint reads its bridge's address from the environment:
								// the bridge's process, on its appliance port.
								environment: list.Concat([["DENO_DIR=/airlock-deno-dir"], [if _blobs {"BLOBS_S3_URL=http://127.0.0.1:3900"}], [for b in _bridges {
									let _act = [if b.action != _|_ {"/actions/\(b.action)"}, ""][0]
									"BRIDGE_\(strings.ToUpper(strings.Replace(b.name, "-", "_", -1)))_URL=http://\(b.container):\(b.appliance.port)\(_act)"
								}]])
								readiness_probe: _ready & {exec: command: "portcheck --port \(mecha.#AppliancePort.meshHttp)"}
								availability:    {restart: "on_failure", exit_on_end: true}
							}
							airlock: {
								command:     (_command & {args: ["sh", "-c", "allow_net=\"$${PRONTO_AIRLOCK_ALLOW_NET:-database:\(mecha.#AppliancePort.database),airlock-mesh:\(mecha.#AppliancePort.meshHttp),0.0.0.0:\(mecha.#AppliancePort.airlock)}\"; case \"$${PGHOST:-}\" in /*) exec airlock-deno run --frozen --unstable-worker-options \"--allow-net=$$allow_net\" \"--allow-write=$$PGHOST\" --allow-read --allow-env --allow-sys main.ts;; *) exec airlock-deno run --frozen --unstable-worker-options \"--allow-net=$$allow_net\" --allow-read --allow-env --allow-sys main.ts;; esac"]}).out
								working_dir: "/app/airlock"
								// A release's airlock, which takes no development seal key
								// whatever the base's environment says (seal.ts sealLocal):
								// process-compose appends this list to the base's.
								environment: list.Concat([["DATABASE_URL=${PRONTO_ADMIN_DB_URL}", "MESH_URL=http://airlock-mesh:\(mecha.#AppliancePort.meshHttp)", "AIRLOCK_DIR=/airlock", "DENO_DIR=/airlock-deno-dir", "PORT=\(mecha.#AppliancePort.airlock)", "AIRLOCK_RELEASE=docker", "AIRLOCK_SEAL_DEV="], [if _blobs {"BLOB_URL=/img/insecure/plain/s3://mecha-objects/"}]])
								depends_on: {
									database: condition: "process_healthy"
									"airlock-mesh": condition: "process_healthy"
								}
								readiness_probe: _ready & {exec: command: "portcheck --port \(mecha.#AppliancePort.airlock)"}
								availability:    {restart: "on_failure", exit_on_end: true}
							}
						}

						if _events {
							lake: {
								// Its data directory is made at start, as redis's is: without a
								// volume mounted there, the image holds none.
								command:     (_command & {literal: true, args: ["sh", "-c", "mkdir -p /var/lib/lake && exec lake-deno run --frozen --allow-ffi --allow-read --allow-write --allow-net --allow-env --allow-sys main.ts"]}).out
								working_dir: "/lake-app"
								environment: ["LAKE_CATALOG=${PRONTO_LAKE_CATALOG}", "PGPASSWORD=${LAKE_PASSWORD:-\(mecha.#DevLakePassword)}", "LAKE_DATA=/var/lib/lake", "DENO_DIR=/lake-deno-dir"]
								// Its health reads the catalog, queued behind maintenance.
								readiness_probe: {period_seconds: 5, timeout_seconds: 30, failure_threshold: 120, exec: command: "httpcheck http://127.0.0.1:\(mecha.#LakePort)/health"}
								availability:    {restart: "on_failure", exit_on_end: true}
							}
							vector: {
								command:         (_command & {args: ["vector", "--config", "/etc/vector/vector.yaml"]}).out
								readiness_probe: _ready & {exec: command: "portcheck --port \(mecha.#EventsPort)"}
								availability:    {restart: "on_failure", exit_on_end: true}
							}
						}

						// The timers' check from the script the image carries, its
						// connection the base process's.
						if _timers {
							"timer-check": command: (_command & {args: ["psql", "-X", "--set=ON_ERROR_STOP=1", "--single-transaction", "--file=/timer-check.sql"]}).out
						}
						if _wakes {
							ticker: {
								command:     (_command & {args: ["ticker-deno", "run", "--frozen", "--allow-net", "--allow-env", "main.ts"]}).out
								working_dir: "/ticker-app"
								environment: list.Concat([
									["CRUD_URL=http://crud:3000", "CALL_TIMEOUT_MS=\(B.cluster.meta.bounds.tickerCallMs)", "SERVICE_JWT=${SERVICE_JWT:-\(mecha.#DevServiceJwt)}", "DENO_DIR=/ticker-deno-dir", "PORT=\(mecha.#AppliancePort.ticker)"],
									[[if _effects {"WAKE_URLS=http://airlock:\(mecha.#AppliancePort.airlock)/healthz"}, "WAKE_URLS="][0]],
								])
								depends_on: crud: condition: "process_healthy"
								readiness_probe: _ready & {exec: command: "portcheck --port \(mecha.#AppliancePort.ticker)"}
								availability:    {restart: "on_failure", exit_on_end: true}
							}
							// The clock's poke, at the cadence compose's clock keeps. A
							// refused one ends the clock, which its restart makes visible.
							clock: {
								// A script, since process-compose expands variables in commands.
								command:     (_command & {args: ["/usr/local/bin/appliance-clock.sh"]}).out
								environment: ["SERVICE_JWT=${SERVICE_JWT:-\(mecha.#DevServiceJwt)}"]
								depends_on: ticker: condition: "process_healthy"
								availability: {restart: "on_failure", exit_on_end: true}
							}
						}
						if _streams {
							if !_capture {transform: command: (_command & {args: ["redpanda-connect", "streams", "--no-api", for p in B.cluster.state.pipelines {p.file}]}).out}
							transform: environment: list.Concat([
								["CDC_GROUPS=\(B.cluster.surface.targets.transform.entrypoint.env.CDC_GROUPS)"],
								[if len(_replays) > 0 {"CDC_REPLAY_PORT=\(_replayPort)"}],
								[if len(_replays) > 0 {"CDC_RETRY_GROUPS=\(json.Marshal([for p in _replays {p.group}]))"}],
							])
						}
						if len(_replays) > 0 {
							"mesh-events": environment: ["MESH_SUBSCRIPTIONS_DIR=/mesh-events/subscriptions", "MESH_APP_PORT=\(_replayPort)"]
						}
						if _risingwave {
							risingwave: {
								// A script, since process-compose expands variables in commands.
								command: (_command & {args: ["/usr/local/bin/appliance-risingwave.sh"]}).out
								environment: [
									"CONNECTOR_LIBS_PATH=/risingwave/bin/connector-node/libs",
									"ADBC_DRIVER_PATH=/risingwave/lib/adbc",
									"LD_LIBRARY_PATH=/risingwave/lib:/risingwave/lib/adbc:/risingwave/jre/lib/server",
									"JAVA_HOME=/risingwave/jre",
									"JAVA_TOOL_OPTIONS=-Xmx256m",
									"PATH=/risingwave/jre/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
									"ENABLE_TELEMETRY=false",
								]
								depends_on: database: condition: "process_healthy"
								readiness_probe: _ready & {exec: command: "portcheck --port 4566"}
								availability:    {restart: "on_failure", exit_on_end: true}
							}
						}

						// A server out of restarts ends the appliance, so the container exits
						// for its supervisor; the base file's cap alone would leave it running
						// with the server gone. Skip `compute`: process-compose v1.122.0 drops
						// base env entries whose value contains `=` (such as COMPUTATIONS) when
						// merging a process across `-f` files, so the epilogue sets
						// `compute.availability.exit_on_end` directly in process-compose.yaml.
						// Skip a container-only (`host: false`) target too: the base file
						// has no process for it, and one named here alone has no command.
						for n, t in B.cluster.surface.targets if t.compose != _|_ if t.compose.restart != _|_ if t.compose.restart == "on-failure" && n != "compute" if t.entrypoint == _|_ || (t.entrypoint.host & false) == _|_ {
							(n): availability: exit_on_end: true
						}
					}
				}

				// The deployment the airlock, its daprd and auth run as: the one
				// the image was built for (its PRONTO_DEPLOYMENT), or another of
				// docker's a start names, never none nor another target's. The
				// secrets the airlock inherits from the container:
				// the appliance does not start without one, as compose's airlock
				// does not (process-compose substitutes no `:?` refusal). An
				// effect's are required where that deployment reaches the effect.
				let _keyed = [for n, ks in B.meta.dockerSecrets if len(ks) > 0 {"'  \(n)) keys=\"\(strings.Join(ks, " "))\";;' "}]
				let _secretCheck = strings.Join([
					if _deployed {"'case \"${PRONTO_DEPLOYMENT:-}\" in \(strings.Join(B.meta.dockerDeployments, "|"))) ;; *) echo \"appliance: PRONTO_DEPLOYMENT is ${PRONTO_DEPLOYMENT:-not set}, and the appliance runs as one of its docker deployments: \(strings.Join(B.meta.dockerDeployments, " "))\" >&2; exit 1;; esac' "},
					if len(_keyed) > 0 {"'keys=' 'case \"$PRONTO_DEPLOYMENT\" in' \(strings.Join(_keyed, ""))'esac' 'for k in $keys; do' '  eval \"v=\\${$k:-}\"' '  [ -n \"$v\" ] || { echo \"appliance: $k is required: deployment $PRONTO_DEPLOYMENT reaches an effect that declares it\" >&2; exit 1; }' 'done' "},
					if len(_secrets) > 0 {"'for k in \(strings.Join(_secrets, " ")); do' '  eval \"v=\\${$k:-}\"' '  [ -n \"$v\" ] || { echo \"appliance: $k is required: an effect declares it\" >&2; exit 1; }' 'done' "},
				], "")

				// The seal key is the deployment's own: the repository's development
				// one is the local stack's alone. The airlock refuses it by its id at
				// start (seal.ts refuseDevKey); this refuses its usual spellings, the
				// bytes it decodes to in either base64 alphabet, before anything runs.
				// Nor does it take the local stack's word that it is the local stack.
				let _devSealCheck = [if list.Contains(_secrets, "AIRLOCK_SEAL_KEY") {"'[ -z \"${AIRLOCK_SEAL_DEV:-}\" ] || { echo \"appliance: AIRLOCK_SEAL_DEV says this is the local stack, which seals to the development key: unset it\" >&2; exit 1; }' 'for k in AIRLOCK_SEAL_KEY AIRLOCK_SEAL_KEY_PREVIOUS; do' '  eval \"v=\\${$k:-}\"' '  s=$(printf %s \"$v\" | tr -d \" \\t\\r\\n=\" | tr -- -_ +/)' '  while [ $(( ${#s} % 4 )) -ne 0 ]; do s=\"$s=\"; done' '  [ -z \"$s\" ] || [ \"$(printf %s \"$s\" | base64 -d 2>/dev/null | (command -v sha256sum >/dev/null 2>&1 && sha256sum || shasum -a 256) | cut -d\" \" -f1)\" != \(hex.Encode(sha256.Sum256(base64.Decode(null, mecha.#DevSealKey)))) ] || { echo \"appliance: $k is the development key in the repository: give the appliance a key of its own\" >&2; exit 1; }' 'done' "}, ""][0]

				// With an external database, refuse silent local blob storage.
				let _blobCheck = [if _blobs {"'if [ -n \"${PGHOST:-}\" ] && [ -z \"${PRONTO_BLOBS_GCS_BUCKET:-}\" ] && [ -z \"${RCLONE_CONFIG_BLOBS_UPSTREAMS:-}\" ] && [ -z \"${PRONTO_BLOBS_DIR:-}\" ]; then echo \"appliance: PGHOST is set with blobs enabled; set PRONTO_BLOBS_GCS_BUCKET, RCLONE_CONFIG_BLOBS_UPSTREAMS, or PRONTO_BLOBS_DIR\" >&2; exit 1; fi' "}, ""][0]

				// The door's port, which the one starting the appliance may move, is
				// no port a bridge's process of it listens on.
				let _portCheck = strings.Join([for c, a in _containers {"'if [ \"$PORT\" = \(a.port) ]; then echo \"appliance: PORT \(a.port) is where the bridge process \(c) listens; set another\" >&2; exit 1; fi' "}], "")
				let _hosts = strings.Join(list.Concat([["crud", "database", "auth"], if _effects {["airlock-mesh", "airlock"]}, if _blobs {["rclone-s3", "imgproxy"]}, if _wakes {["ticker"]}, if _events {["lake", "vector"]}, if _risingwave {["risingwave"]}, [for c, _ in _containers {c}]]), " ")
				let _applied = B.meta.appliedMigrations
				"release-docker": {
					activate: ""
					deps: list.Concat([
						[":database", ":crud", ":caddy", ":electric:outs"],
						if _pgroll != _|_ {[":\(_pgroll.target):outs"]},
						// Image-only: these images keep their files outside the
						// monorepo tree, which a workdir dependency copies.
						if B.cluster.meta.served != _|_ {[":served-release:outs"]},
						if _renders {[":render:outs"]},
						if B.cluster.capabilities.auth {[":auth:outs"]},
						if _effects {[":airlock:outs", ":airlock-mesh:outs"]},
						if _blobs {[":rclone-s3:outs", ":imgproxy:outs"]},
						if _seedBlobs {[":seed-blobs:outs"]},
						if _capture {[":mesh-events:outs", ":conduit:outs"]},
						if _streams {[":transform:outs"]},
						if _wakes {[":ticker:outs"]},
						if _events {[":lake:outs", ":vector:outs"]},
						if _timers {[":timer-check:outs"]},
						if _compute {[":compute:outs"]},
						if _risingwave {[":risingwave:outs"]},
						[for c, _ in _containers {":\(c)-appliance:outs"}],
					])
					srcs: globs: list.Concat([[".bayt/process-compose.yaml"], if _capture || _streams {[".pronto/docker/*.yaml"]}, _computed])
					compose: {
						manual: true
						// mecha's extensions image, which the runtime's targets are not.
						build: additional_contexts: "libraries_mecha-extensions-image": B._mechaContexts["libraries_mecha-extensions-image"]
						if _deployed {build: args: PRONTO_DEPLOYMENT: "${PRONTO_DEPLOYMENT:-}"}
						ports: ["${PORT:-8080}:${PORT:-8080}"]
						image: "${BAYT_DOCKER_REPOSITORY:-ghcr.io/bonisoft3/\(B.meta.app)}:${BAYT_IMAGE_TAG:-latest}"
					}
					dockerfile: core.nubox & {
						defaultPreamble: {
							"pgdg": {priority: -6, line: mecha.#AppliancePgdg}
							"postgres": (apt.#install & {
								pkgs: ["postgresql-\(mecha.#AppliancePostgres)=\(mecha.#AppliancePostgres).*"]
								then: ["mkdir -p /run/postgresql && chown -R postgres:postgres /run/postgresql"]
							}).out
						}
						add: B._processComposeAdd
						copy: list.Concat([
							[
								{from: {name: core.lock.images.microcheck}, srcs: ["/bin/httpcheck"], dst: "/usr/local/bin/httpcheck"},
								{from: {name: core.lock.images.microcheck}, srcs: ["/bin/portcheck"], dst: "/usr/local/bin/portcheck"},
								{from: {ref: ":database"}, srcs: ["/docker-entrypoint-initdb.d"], dst: "/docker-entrypoint-initdb.d"},
								{from: {ref: ":crud"}, srcs: ["/bin/postgrest"], dst: "/usr/local/bin/postgrest"},
								{from: {ref: ":electric"}, srcs: ["/app/"], dst: "/electric-app/"},
								{from: {ref: ":electric"}, srcs: ["/lib/*-linux-gnu/libtinfo.so.6*"], dst: "/electric-libs/"},
								{from: {ref: ":caddy"}, srcs: ["/usr/bin/caddy"], dst: "/usr/bin/caddy"},
								{from: {ref: ":caddy"}, srcs: ["/etc/caddy/Caddyfile"], dst: "/etc/caddy/Caddyfile"},
								{srcs: [".bayt/process-compose.yaml"], dst: "/.bayt/process-compose.yaml"},
								// pljs as `plv8` and pg_ivm, which PGDG ships without, built once by
								// mecha against this same server (mecha.#AppliancePostgres).
								{from: name: "libraries_mecha-extensions-image", srcs: ["/pg-extensions/lib/"], dst: "/usr/lib/postgresql/\(mecha.#AppliancePostgres)/lib/"},
								{from: name: "libraries_mecha-extensions-image", srcs: ["/pg-extensions/extension/"], dst: "/usr/share/postgresql/\(mecha.#AppliancePostgres)/extension/"},
							],
							// The door's tree as this target releases it (emit.cue's
							// served-release), and the inline scripts its policy names.
							if B.cluster.meta.served != _|_ {[
								{from: {ref: ":served-release"}, srcs: ["\(omnishell.#Address.tree)/omnishell/"], dst: "/omnishell/"},
								{from: {ref: ":served-release"}, srcs: ["\(omnishell.#Address.tree)/"], dst: "/srv/"},
								{from: {ref: ":served-release"}, srcs: [omnishell.#Address.scripts], dst: "/etc/caddy/release-scripts"},
							]},
							if B.cluster.meta.served == _|_ {[
								{from: {ref: ":caddy"}, srcs: ["/srv"], dst: "/srv"},
								{from: {ref: ":caddy"}, srcs: ["/omnishell"], dst: "/omnishell"},
							]},
							if B.cluster.capabilities.auth {[
								{from: {name: core.lock.images.deno_bin}, srcs: ["/deno"], dst: "/usr/local/bin/deno"},
								{from: {ref: ":auth"}, srcs: ["/app"], dst: "/app"},
								{from: {ref: ":auth"}, srcs: ["/deno-dir"], dst: "/deno-dir"},
								// The base's auth reads config.json in its working directory,
								// the appliance's, so the overlay names no auth
								// (release-docker.test.ts).
								{from: {ref: ":auth"}, srcs: ["/auth/config.json"], dst: B.cluster.meta.config},
								// The siblings its deployment.ts imports, where it imports them.
								{from: {ref: ":auth"}, srcs: ["/airlock/"], dst: "/airlock/"},
								{from: {ref: ":auth"}, srcs: ["/compute/"], dst: "/compute/"},
							]},
							// pgroll, its runner and the program's forward migrations, from the
							// image compose's migrate service runs.
							if _pgroll != _|_ {[
								{from: {ref: ":\(_pgroll.target)"}, srcs: [_pgroll.dir], dst: _pgroll.dir},
								{from: {ref: ":\(_pgroll.target)"}, srcs: ["/migrate.sh"], dst: "/migrate.sh"},
								{from: {ref: ":\(_pgroll.target)"}, srcs: ["/pgroll-history.sql"], dst: "/pgroll-history.sql"},
								{from: {ref: ":\(_pgroll.target)"}, srcs: ["/usr/local/bin/pgroll"], dst: "/usr/local/bin/pgroll"},
							]},
							// The airlock and auth carry separate Deno runtimes and caches.
							if _effects {[
								{from: {ref: ":airlock"}, srcs: ["/usr/bin/deno"], dst: "/usr/local/bin/airlock-deno"},
								{from: {ref: ":airlock"}, srcs: ["/deno-dir"], dst: "/airlock-deno-dir"},
								{from: {ref: ":airlock"}, srcs: ["/app"], dst: "/app"},
								{from: {ref: ":airlock"}, srcs: ["/airlock"], dst: "/airlock"},
								{from: {ref: ":airlock"}, srcs: ["/packages"], dst: "/packages"},
								{from: {ref: ":airlock-mesh"}, srcs: ["/daprd"], dst: "/daprd"},
								{from: {ref: ":airlock-mesh"}, srcs: ["/dapr"], dst: "/dapr"},
							]},
							if _blobs {[
								{from: {ref: ":rclone-s3"}, srcs: ["/usr/local/bin/rclone"], dst: "/usr/local/bin/rclone"},
								{from: {ref: ":imgproxy"}, srcs: ["/opt/imgproxy"], dst: "/opt/imgproxy"},
								{from: {ref: ":imgproxy"}, srcs: ["/usr/local/bin/imgproxy"], dst: "/usr/local/bin/imgproxy"},
								{from: {ref: ":imgproxy"}, srcs: ["/etc/fonts"], dst: "/etc/fonts"},
								{from: {ref: ":imgproxy"}, srcs: ["/usr/share/fonts"], dst: "/usr/share/fonts"},
								{from: {ref: ":imgproxy"}, srcs: ["/etc/mime.types"], dst: "/etc/mime.types"},
							]},
							if _seedBlobs {[
								{from: {ref: ":seed-blobs"}, srcs: ["/seed/"], dst: "/seed-blobs/"},
							]},
							// The change feed's binaries and mecha's files, where the processes'
							// overrides name them, and the app's pipeline files beside its tree.
							if _capture {[
								{from: {name: mecha.#RedisImage}, srcs: ["/usr/local/bin/redis-server", "/usr/local/bin/redis-cli"], dst: "/usr/local/bin/"},
								{from: {ref: ":mesh-events"}, srcs: ["/daprd"], dst: "/usr/local/bin/daprd"},
								{from: {ref: ":mesh-events"}, srcs: ["/dapr/components/"], dst: "/mesh-events/dapr/components/"},
								{from: {ref: ":conduit"}, srcs: ["/app/conduit"], dst: "/usr/local/bin/conduit"},
								{from: {ref: ":conduit"}, srcs: ["/app/connectors/"], dst: "/usr/local/bin/"},
							]},
							if _capture || _streams {[
								{srcs: [".pronto/docker/*.yaml"], dst: ".pronto/docker/"},
							]},
							if _streams {[
								{from: {ref: ":transform"}, srcs: ["/redpanda-connect"], dst: "/usr/local/bin/redpanda-connect"},
								{from: {ref: ":transform"}, srcs: ["/cdc-trace.yaml"], dst: "/transform/cdc-trace.yaml"},
								{from: {ref: ":transform"}, srcs: ["/durable-retry.yaml"], dst: "/transform/durable-retry.yaml"},
							]},
							// The timers' check, which the overlay's timer-check runs.
							if _timers {[
								{from: {ref: ":timer-check"}, srcs: ["/timer-check.sql"], dst: "/timer-check.sql"},
							]},
							// Compute's app, its cache and DuckDB's extensions, its sibling
							// sources where its imports reach them, and the program's
							// computations where the environment names them.
							if _compute {list.Concat([
								[
									{from: {ref: ":compute"}, srcs: ["/app/"], dst: "/compute-app/"},
									// One cache, content-addressed, beside auth's.
									{from: {ref: ":compute"}, srcs: ["/deno-dir"], dst: "/deno-dir"},
									{from: {ref: ":compute"}, srcs: ["/durex"], dst: "/durex"},
									{from: {ref: ":compute"}, srcs: ["/airlock"], dst: "/airlock"},
									{from: {ref: ":compute"}, srcs: ["/packages"], dst: "/packages"},
								],
								[if !B.cluster.capabilities.auth {{from: {name: core.lock.images.deno_bin}, srcs: ["/deno"], dst: "/usr/local/bin/deno"}}],
								if _risingwave {[
									{from: {ref: ":risingwave"}, srcs: ["/risingwave/bin/risingwave"], dst: "/risingwave/bin/risingwave"},
									{from: {ref: ":risingwave"}, srcs: ["/risingwave/bin/connector-node"], dst: "/risingwave/bin/connector-node"},
									{from: {ref: ":risingwave"}, srcs: ["/risingwave/lib"], dst: "/risingwave/lib"},
									{from: {ref: ":risingwave"}, srcs: ["/lib/*-linux-gnu/libpython3.12.so.1*", "/lib/*-linux-gnu/libexpat.so.1*"], dst: "/risingwave/lib/"},
									{from: {ref: ":risingwave"}, srcs: ["/usr/lib/jvm/java-21-openjdk-*/bin"], dst: "/risingwave/jre/bin"},
									{from: {ref: ":risingwave"}, srcs: ["/usr/lib/jvm/java-21-openjdk-*/conf"], dst: "/risingwave/jre/conf"},
									{from: {ref: ":risingwave"}, srcs: ["/usr/lib/jvm/java-21-openjdk-*/lib"], exclude: ["**/src.zip"], dst: "/risingwave/jre/lib"},
									{from: {ref: ":risingwave"}, srcs: ["/etc/java-21-openjdk"], dst: "/etc/java-21-openjdk"},
									{from: {ref: ":risingwave"}, srcs: ["/etc/ssl/certs/java"], dst: "/etc/ssl/certs/java"},
								]},
								[for f in _computed {srcs: [f], dst: f}],
							])},
							if _renders {[
								{from: {ref: ":render"}, srcs: ["/usr/bin/deno"], dst: "/usr/local/bin/render-deno"},
								{from: {ref: ":render"}, srcs: ["/deno-dir"], dst: "/render-deno-dir"},
								{from: {ref: ":render"}, srcs: ["/render/plugins"], dst: "/render/plugins"},
								{from: {ref: ":served-release"}, srcs: ["/served/shell/index.html"], dst: "/render/entry.html"},
							]},
							// The lake writer, with its own Deno, cache and installed
							// extensions, and Vector with the config its image holds.
							if _events {[
								{from: {ref: ":lake"}, srcs: ["/usr/bin/deno"], dst: "/usr/local/bin/lake-deno"},
								{from: {ref: ":lake"}, srcs: ["/deno-dir"], dst: "/lake-deno-dir"},
								{from: {ref: ":lake"}, srcs: ["/app"], dst: "/lake-app"},
								{from: {ref: ":vector"}, srcs: ["/usr/bin/vector"], dst: "/usr/local/bin/vector"},
								{from: {ref: ":vector"}, srcs: ["/etc/vector/vector.yaml"], dst: "/etc/vector/vector.yaml"},
							]},
							// The ticker, with its own Deno and cache.
							if _wakes {[
								{from: {ref: ":ticker"}, srcs: ["/usr/bin/deno"], dst: "/usr/local/bin/ticker-deno"},
								{from: {ref: ":ticker"}, srcs: ["/deno-dir"], dst: "/ticker-deno-dir"},
								{from: {ref: ":ticker"}, srcs: ["/app"], dst: "/ticker-app"},
							]},
							[for c, a in _containers for f in a.srcs {from: {ref: ":\(c)-appliance"}, srcs: [f], dst: f}],
						])
						preamble: list.Concat([
							[for r in B.meta.releaseRefusals {"RUN echo '\(strings.Replace(r, "'", "'\\''", -1))' >&2 && exit 1"}],
							// The AI gateway is no process of the appliance yet, so an
							// effect answered through it would never run.
							if _ai {[
								#"RUN echo "release@docker does not yet run the AI gateway; refusing to omit a runtime service" >&2 && exit 1"#,
							]},
							if _blobs {[
								#"""
									COPY <<'RCLONE' /usr/local/bin/appliance-rclone.sh
									#!/bin/sh
									set -eu
									if [ -n "${PRONTO_BLOBS_GCS_BUCKET:-}" ] || [ -n "${RCLONE_CONFIG_BLOBS_UPSTREAMS:-}" ]; then
									  export RCLONE_CONFIG_GCS_TYPE="${RCLONE_CONFIG_GCS_TYPE:-google cloud storage}"
									  export RCLONE_CONFIG_GCS_BUCKET_POLICY_ONLY="${RCLONE_CONFIG_GCS_BUCKET_POLICY_ONLY:-true}"
									  export RCLONE_CONFIG_BLOBS_TYPE="${RCLONE_CONFIG_BLOBS_TYPE:-combine}"
									  export RCLONE_CONFIG_BLOBS_UPSTREAMS="${RCLONE_CONFIG_BLOBS_UPSTREAMS:-mecha-objects=gcs:${PRONTO_BLOBS_GCS_BUCKET}}"
									  exec /usr/local/bin/rclone serve s3 --addr=127.0.0.1:3900 --vfs-cache-mode=off blobs:
									fi
									dir="${PRONTO_BLOBS_DIR:-/var/lib/blobs}"
									mkdir -p "$dir/mecha-objects"
									exec /usr/local/bin/rclone serve s3 --addr=127.0.0.1:3900 --vfs-cache-mode=off "$dir"
									RCLONE
									"""#,
								"RUN chmod 755 /usr/local/bin/appliance-rclone.sh && mkdir -p /var/cache/fontconfig && chmod 777 /var/cache/fontconfig",
							]},
							if _seedBlobs {[
								#"""
									COPY <<'SEED_BLOBS' /usr/local/bin/appliance-seed-blobs.sh
									#!/bin/sh
									set -eu
									for f in /seed-blobs/*; do
									  [ -L "$f" ] && { echo "seed-blobs: $f is a symlink" >&2; exit 1; }
									  [ -e "$f" ] || continue
									  [ -f "$f" ] || { echo "seed-blobs: $f is not a regular file" >&2; exit 1; }
									  case "$f" in
									    *.webp) t=image/webp; ext=.webp;;
									    *.png) t=image/png; ext=.png;;
									    *.jpg) t=image/jpeg; ext=.jpg;;
									    *) echo "seed-blobs: no type for $f" >&2; exit 1;;
									  esac
									  name="${f##*/}"
									  expected="${name%"$ext"}"
									  actual=$( (command -v sha256sum >/dev/null 2>&1 && sha256sum "$f" || shasum -a 256 "$f") | cut -d' ' -f1 )
									  [ "$actual" = "$expected" ] || { echo "seed-blobs: $name hashes to $actual" >&2; exit 1; }
									  curl -fsS -o /dev/null -X PUT -H "content-type: $t" --data-binary "@$f" "http://127.0.0.1:3900/mecha-objects/seed/$name"
									done
									SEED_BLOBS
									"""#,
								"RUN chmod 755 /usr/local/bin/appliance-seed-blobs.sh",
							]},
							// The computations on RisingWave: compute and RisingWave run as
							// processes in the appliance container; DuckDB snapshots are only
							// for pages and cloudflare.
							if _compute && !_risingwave {[
								#"RUN echo "release@docker runs computations on RisingWave; refusing DUCKSTREAM_ENGINE=duckdb-snapshot" >&2 && exit 1"#,
							]},
							if _compute {[
								"ENV COMPUTE_APP_DIR=/compute-app",
								"ENV COMPUTE_STATE_DIR=/var/lib/duckstream",
								"ENV BAYT_LOCAL_DUCKDB_EXTENSIONS=/compute-app/extensions",
								"ENV DENO_DIR=/deno-dir",
							]},
							if _risingwave {[
								"ENV DUCKSTREAM_ENGINE=risingwave",
								"ENV RISINGWAVE_URL=http://risingwave:4566",
								#"RUN printf '%s\n' '#!/bin/sh' 'set -eu' 'dir="${COMPUTE_STATE_DIR:-/var/lib/duckstream}/risingwave"' 'mkdir -p "$dir/state_store"' 'deno eval '\''import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(Deno.args[0]); db.exec("PRAGMA journal_mode=WAL"); db.close();'\'' "$dir/metadata.db"' 'compute_mem="${RISINGWAVE_MEMORY_BYTES:-1342177280}"' 'parallelism="${RISINGWAVE_PARALLELISM:-2}"' 'printf "%s\n" "[system]" "time_travel_retention_ms = 0" "max_concurrent_creating_streaming_jobs = 4" "" "[meta]" "default_parallelism = $parallelism" "max_heartbeat_interval_secs = 300" "meta_leader_lease_secs = 300" "gc_history_retention_time_sec = 0" "clean_all_foreground_jobs_on_recovery = false" "enable_compaction_group_normalize = false" "" "[meta.compaction_config]" "disable_auto_group_scheduling = true" "" "[meta.developer]" "actor_cnt_per_worker_parallelism_soft_limit = 2000" "actor_cnt_per_worker_parallelism_hard_limit = 8000" "time_travel_vacuum_interval_sec = 3600" "" "[streaming]" "in_flight_barrier_nums = 64" "actor_runtime_worker_threads_num = 4" "async_stack_trace = \"Off\"" "" "[streaming.developer]" "enable_snapshot_backfill = false" "" "[storage]" "shared_buffer_min_batch_flush_size_mb = 32" "" "[storage.object_store.retry]" "read_attempt_timeout_ms = 15000" "streaming_read_attempt_timeout_ms = 15000" > "$dir/risingwave.toml"' 'exec /risingwave/bin/risingwave standalone --config-path "$dir/risingwave.toml" \' '  --meta-opts="--listen-addr 127.0.0.1:5690 --advertise-addr 127.0.0.1:5690 --backend sqlite --sql-endpoint $dir/metadata.db --state-store hummock+fs://$dir/state_store --data-directory hummock_001" \' '  --compute-opts="--listen-addr 127.0.0.1:5688 --meta-address http://127.0.0.1:5690 --total-memory-bytes $compute_mem --role both --parallelism $parallelism" \' '  --frontend-opts="--listen-addr 0.0.0.0:4566 --meta-addr http://127.0.0.1:5690 --frontend-total-memory-bytes 268435456" \' '  --compactor-opts="--listen-addr 127.0.0.1:6660 --meta-address http://127.0.0.1:5690 --compactor-total-memory-bytes 1073741824 --compactor-meta-cache-memory-bytes 67108864 --compaction-worker-threads-number 1"' > /usr/local/bin/appliance-risingwave.sh && chmod 755 /usr/local/bin/appliance-risingwave.sh"#,
							]},
							if _capture {[
								"ENV MECHA_MESH_DIR=/mesh-events",
								"ENV MECHA_TRANSFORM_DIR=/transform",
							]},
							["COPY <<'APPLIANCE' /.bayt/process-compose.appliance.yaml\n\(yaml.Marshal(_overlay))APPLIANCE"],
							[if len(_replays) > 0 {"COPY <<'SUBSCRIPTIONS' /mesh-events/subscriptions/retry.yaml\n\(_subscriptions)SUBSCRIPTIONS"}],
							if _wakes {[
								#"RUN printf '%s\n' '#!/bin/sh' 'set -e' 'while sleep "${POKE_INTERVAL_SECONDS:-60}"; do' '  curl -fsS -X POST -H "Authorization: Bearer ${SERVICE_JWT}" "http://ticker:\#(mecha.#AppliancePort.ticker)/poke?caller=appliance" >/dev/null || { echo "clock: the ticker refused its poke" >&2; exit 1; }' 'done' > /usr/local/bin/appliance-clock.sh && chmod 755 /usr/local/bin/appliance-clock.sh"#,
							]},
							[
								"ENV PATH=/usr/lib/postgresql/\(mecha.#AppliancePostgres)/bin:/usr/local/bin:$PATH",
								"ENV PGDATA=/var/lib/pgsql/data",
								"ENV DATABASE_PG_PORT=5432",
								"ENV CRUD_HTTP_PORT=3000",
								"ENV CRUD_ADMIN_PORT=3001",
								"ENV ELECTRIC_HTTP_PORT=3002",
								"ENV PRONTO_UPSTREAM_ELECTRIC=h2c://127.0.0.1:3002",
								"ENV AUTH_HTTP_PORT=9999",
								"ENV CADDY_HTTP_PORT=8080",
								"ENV PORT=8080",
								"ENV ORIGIN=http://localhost:8080",
								"ENV CADDY_TLS_HOST_PORT=8080",
								// Pin the door to its packaged config.
								"ENV CADDY_CONFIG_FILE=/etc/caddy/Caddyfile",
								"ENV CADDY_DATA_HOME=/var/lib/caddy",
							],
							if B.cluster.capabilities.auth {[
								"ENV DENO_DIR=/deno-dir",
							]},
							if _events {[
								"ENV LAKE_HTTP_PORT=\(mecha.#LakePort)",
								"ENV VECTOR_HTTP_PORT=\(mecha.#EventsPort)",
							]},
						])
						epilogue: [
							// The temporary server starts with the server's options.
							#"RUN printf '%s\n' '#!/bin/sh' 'set -e' 'if [ "$1" = "postgres" ]; then shift; fi' 'if [ -n "${PGHOST:-}" ]; then' '  rm -f /tmp/pronto-db-ready' '  /usr/local/bin/appliance-external-initdb.sh' '  touch /tmp/pronto-db-ready' '  trap '\''rm -f /tmp/pronto-db-ready; exit 0'\'' INT TERM' '  while true; do sleep 60 & wait $!; done' 'fi' 'export PGDATA="${PGDATA:-/var/lib/pgsql/data}"' 'export POSTGRES_DB="${POSTGRES_DB:-\#(B.meta.app)}"' 'export PATH="/usr/lib/postgresql/\#(mecha.#AppliancePostgres)/bin:$PATH"' 'q=$(printf "\047")' 'if [ ! -s "$PGDATA/PG_VERSION" ]; then' '  mkdir -p "$PGDATA" /run/postgresql' '  chown -R postgres:postgres "$PGDATA" /run/postgresql' '  setpriv --reuid=postgres --regid=postgres --clear-groups initdb -D "$PGDATA" --no-sync --encoding=UTF8 --auth=trust --locale-provider=icu --icu-locale=und --locale=C' '  setpriv --reuid=postgres --regid=postgres --clear-groups pg_ctl -D "$PGDATA" -w -o "-c listen_addresses='\'''\'' $*" start' '  if [ "$POSTGRES_DB" != "postgres" ]; then setpriv --reuid=postgres --regid=postgres --clear-groups psql -U postgres -d postgres -c "CREATE DATABASE \"$POSTGRES_DB\""; fi' '  setpriv --reuid=postgres --regid=postgres --clear-groups psql -U postgres -d "$POSTGRES_DB" -c "CREATE TABLE IF NOT EXISTS _pronto_migrations (name text primary key, applied_at timestamptz default now())"' '  for f in /docker-entrypoint-initdb.d/*.sql; do' '    if [ -f "$f" ]; then' '      echo "Applying $f..."' '      setpriv --reuid=postgres --regid=postgres --clear-groups psql -v ON_ERROR_STOP=1 -U postgres -d "$POSTGRES_DB" -f "$f"' '      base=$(basename "$f")' '      setpriv --reuid=postgres --regid=postgres --clear-groups psql -U postgres -d "$POSTGRES_DB" -c "INSERT INTO _pronto_migrations (name) VALUES ($q$base$q) ON CONFLICT DO NOTHING"' '    fi' '  done' '  setpriv --reuid=postgres --regid=postgres --clear-groups pg_ctl -D "$PGDATA" -m fast -w stop' 'else' '  setpriv --reuid=postgres --regid=postgres --clear-groups pg_ctl -D "$PGDATA" -w -o "-c listen_addresses='\'''\'' $*" start' '  setpriv --reuid=postgres --regid=postgres --clear-groups psql -U postgres -d "$POSTGRES_DB" -c "CREATE TABLE IF NOT EXISTS _pronto_migrations (name text primary key, applied_at timestamptz default now())"' '  for f in /docker-entrypoint-initdb.d/*.sql; do' '    if [ -f "$f" ]; then' '      base=$(basename "$f")' '      case "$base" in *seed*) continue;; esac' '      applied=$(setpriv --reuid=postgres --regid=postgres --clear-groups psql -t -A -U postgres -d "$POSTGRES_DB" -c "SELECT count(*) FROM _pronto_migrations WHERE name = $q$base$q")' '      if [ "$applied" = "0" ]; then' '        echo "Applying pending migration $f..."' '        setpriv --reuid=postgres --regid=postgres --clear-groups psql -v ON_ERROR_STOP=1 -U postgres -d "$POSTGRES_DB" -f "$f"' '        setpriv --reuid=postgres --regid=postgres --clear-groups psql -U postgres -d "$POSTGRES_DB" -c "INSERT INTO _pronto_migrations (name) VALUES ($q$base$q)"' '      fi' '    fi' '  done' '  setpriv --reuid=postgres --regid=postgres --clear-groups pg_ctl -D "$PGDATA" -m fast -w stop' 'fi' 'exec setpriv --reuid=postgres --regid=postgres --clear-groups postgres -D "$PGDATA" -c listen_addresses=127.0.0.1 "$@"' > /usr/local/bin/docker-entrypoint.sh && chmod 755 /usr/local/bin/docker-entrypoint.sh"#,
							#"RUN printf '%s\n' '#!/bin/sh' 'if [ "$1" = "microcheck" ]; then' '  shift' '  exec "$@"' 'fi' 'exec "$@"' > /usr/local/bin/bayt && chmod 755 /usr/local/bin/bayt"#,
							// nu, wherever mise installed it, by its own account.
							#"RUN cp "$(/root/.local/share/lazybox/bin/nu -c '$nu.current-exe')" /usr/local/bin/nu && chmod 755 /usr/local/bin/nu && /usr/local/bin/nu --version"#,
							#"RUN printf '%s\n' '#!/bin/sh' 'while [ $# -gt 0 ]; do if [ "$1" = "--" ]; then shift; break; fi; shift; done' 'exec "$@"' > /usr/local/bin/mise && chmod 755 /usr/local/bin/mise"#,
							"RUN printf '#!/bin/sh\\nexit 0\\n' > /usr/local/bin/task && chmod 755 /usr/local/bin/task",
							#"RUN printf '%s\n' '#!/bin/sh' 'set -e' 'urlencode() { LC_ALL=C awk '\''BEGIN { for (i = 1; i < 256; i++) ord[sprintf("%c", i)] = i; s = ARGV[1]; for (i = 1; i <= length(s); i++) { c = substr(s, i, 1); if (c ~ /^[A-Za-z0-9._~-]$/) printf "%s", c; else printf "%%%02X", ord[c] } }'\'' "$1"; }' 'if [ -n "${PGHOST:-}" ]; then' '  PGPORT="${PGPORT:-5432}"' '  DATABASE_PG_PORT="$PGPORT"' '  PGDATABASE="${PGDATABASE:-${POSTGRES_DB:-\#(B.meta.app)}}"' '  POSTGRES_DB="$PGDATABASE"' '  PGUSER="${PGUSER:-${POSTGRES_USER:-postgres}}"' '  POSTGRES_USER="$PGUSER"' '  PGPASSWORD="${PGPASSWORD:-${POSTGRES_PASSWORD:-}}"' '  POSTGRES_PASSWORD="$PGPASSWORD"' '  PGSSLMODE="${PGSSLMODE:-disable}"' '  [ -n "$PGPASSWORD" ] || { echo "appliance: PGPASSWORD (or POSTGRES_PASSWORD) is required when PGHOST is set" >&2; exit 1; }' '  [ -n "${AUTHENTICATOR_PASSWORD:-}" ] || { echo "appliance: AUTHENTICATOR_PASSWORD is required when PGHOST is set" >&2; exit 1; }' '  [ -n "${ELECTRIC_PASSWORD:-}" ] || { echo "appliance: ELECTRIC_PASSWORD is required when PGHOST is set" >&2; exit 1; }' '  export PGHOST PGPORT DATABASE_PG_PORT PGDATABASE POSTGRES_DB PGUSER POSTGRES_USER PGPASSWORD POSTGRES_PASSWORD PGSSLMODE AUTHENTICATOR_PASSWORD ELECTRIC_PASSWORD' '  export PRONTO_PGHOST="$PGHOST" PRONTO_PGPORT="$PGPORT" PRONTO_ELECTRIC_STORAGE_DIR="${ELECTRIC_STORAGE_DIR:-/tmp/electric}"' '  u_user=$(urlencode "$PGUSER")' '  u_pass=$(urlencode "$PGPASSWORD")' '  u_auth=$(urlencode "$AUTHENTICATOR_PASSWORD")' '  u_elec=$(urlencode "$ELECTRIC_PASSWORD")' '  u_db=$(urlencode "$PGDATABASE")' '  u_ssl=$(urlencode "$PGSSLMODE")' '  case "$PGHOST" in' '    /*)' '      u_host=$(urlencode "$PGHOST")' '      export PRONTO_ADMIN_DB_URL="postgres://${u_user}:${u_pass}@/${u_db}?host=${u_host}&port=${PGPORT}&sslmode=${u_ssl}"' '      export PRONTO_CRUD_DB_URI="postgres://authenticator:${u_auth}@/${u_db}?host=${u_host}&port=${PGPORT}&sslmode=${u_ssl}"' '      export PRONTO_ELECTRIC_DB_URL="postgresql://electric:${u_elec}@/${u_db}?host=${u_host}&port=${PGPORT}&sslmode=${u_ssl}"' '      export PRONTO_LAKE_CATALOG="postgresql://lake@/lake?host=${u_host}&port=${PGPORT}&sslmode=${u_ssl}"' '      export PRONTO_AIRLOCK_ALLOW_NET="airlock-mesh:\#(mecha.#AppliancePort.meshHttp),0.0.0.0:\#(mecha.#AppliancePort.airlock)"' '      ;;' '    *)' '      case "$PGHOST" in *:*) host_part="[$PGHOST]";; *) host_part="$PGHOST";; esac' '      export PRONTO_ADMIN_DB_URL="postgres://${u_user}:${u_pass}@${host_part}:${PGPORT}/${u_db}?sslmode=${u_ssl}"' '      export PRONTO_CRUD_DB_URI="postgres://authenticator:${u_auth}@${host_part}:${PGPORT}/${u_db}?sslmode=${u_ssl}"' '      export PRONTO_ELECTRIC_DB_URL="postgresql://electric:${u_elec}@${host_part}:${PGPORT}/${u_db}?sslmode=${u_ssl}"' '      export PRONTO_LAKE_CATALOG="postgresql://lake@${host_part}:${PGPORT}/lake?sslmode=${u_ssl}"' '      export PRONTO_AIRLOCK_ALLOW_NET="${host_part}:${PGPORT},airlock-mesh:\#(mecha.#AppliancePort.meshHttp),0.0.0.0:\#(mecha.#AppliancePort.airlock)"' '      ;;' '  esac' 'else' '  POSTGRES_USER="${POSTGRES_USER:-postgres}"' '  POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-postgres}"' '  POSTGRES_DB="${POSTGRES_DB:-\#(B.meta.app)}"' '  AUTHENTICATOR_PASSWORD="${AUTHENTICATOR_PASSWORD:-dev-authenticator-password}"' '  ELECTRIC_PASSWORD="${ELECTRIC_PASSWORD:-dev-electric-password}"' '  DATABASE_PG_PORT="${DATABASE_PG_PORT:-5432}"' '  export POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DB AUTHENTICATOR_PASSWORD ELECTRIC_PASSWORD DATABASE_PG_PORT' '  export PRONTO_PGHOST=127.0.0.1 PRONTO_PGPORT="$DATABASE_PG_PORT"' '  u_user=$(urlencode "$POSTGRES_USER")' '  u_pass=$(urlencode "$POSTGRES_PASSWORD")' '  u_auth=$(urlencode "$AUTHENTICATOR_PASSWORD")' '  u_elec=$(urlencode "$ELECTRIC_PASSWORD")' '  u_db=$(urlencode "$POSTGRES_DB")' '  export PRONTO_ADMIN_DB_URL="postgres://${u_user}:${u_pass}@127.0.0.1:${DATABASE_PG_PORT}/${u_db}?sslmode=disable"' '  export PRONTO_CRUD_DB_URI="postgres://authenticator:${u_auth}@127.0.0.1:${DATABASE_PG_PORT}/${u_db}"' '  export PRONTO_ELECTRIC_DB_URL="postgresql://electric:${u_elec}@127.0.0.1:${DATABASE_PG_PORT}/${u_db}?sslmode=disable"' '  export PRONTO_ELECTRIC_STORAGE_DIR="${ELECTRIC_STORAGE_DIR:-${PGDATA:-/var/lib/pgsql/data}/electric}"' '  export PRONTO_LAKE_CATALOG="postgresql://lake@database:${DATABASE_PG_PORT}/lake"' '  export PRONTO_AIRLOCK_ALLOW_NET="database:${DATABASE_PG_PORT},127.0.0.1:${DATABASE_PG_PORT},airlock-mesh:\#(mecha.#AppliancePort.meshHttp),0.0.0.0:\#(mecha.#AppliancePort.airlock)"' 'fi' 'case "${1:-}" in */appliance-initdb.sh) exec "$@";; esac' 'for n in \#(_hosts); do' '  [ "$n" = "database" ] && [ -n "${PGHOST:-}" ] && continue; grep -Eq "^[^#]*[[:space:]]$n([[:space:]]|$)" /etc/hosts || echo "127.0.0.1 $n" >> /etc/hosts || { echo "appliance: cannot name $n in /etc/hosts" >&2; exit 1; }' 'done' \#(_secretCheck)\#(_devSealCheck)\#(_blobCheck)'export PORT="${PORT:-8080}"' \#(_portCheck)'export CADDY_HTTP_PORT="${PORT}"' 'export CADDY_TLS_HOST_PORT="${PORT}"' 'if [ -n "$ORIGIN" ]; then' '  if [ -z "$WEBAUTHN_RP_ID" ]; then' '    h="${ORIGIN#*://}"' '    h="${h%%/*}"' '    h="${h%%:*}"' '    if [ -n "$h" ] && [ "$h" != "localhost" ]; then export WEBAUTHN_RP_ID="$h"; fi' '  fi' '  if [ -z "$WEBAUTHN_ORIGIN" ] && [ -n "$WEBAUTHN_RP_ID" ] && [ "$WEBAUTHN_RP_ID" != "localhost" ]; then export WEBAUTHN_ORIGIN="$ORIGIN"; fi' 'fi' 'exec "$@"' > /usr/local/bin/appliance-entrypoint.sh && chmod 755 /usr/local/bin/appliance-entrypoint.sh"#,
							#"""
								COPY <<'EXTERNAL_INITDB' /usr/local/bin/appliance-external-initdb.sh
								#!/bin/sh
								set -eu
								export LC_ALL=C

								pronto_initdb_psql() { psql "$PRONTO_ADMIN_DB_URL" "$@"; }
								\#(initdb.#Functions)

								i=0
								until pg_isready -h "$PGHOST" -p "$PGPORT" -d "$PGDATABASE" -U "$PGUSER" >/dev/null 2>&1; do
								  i=$((i + 1))
								  if [ "$i" -ge "${PG_WAIT_SECONDS:-60}" ]; then
								    echo "appliance: external postgres at $PGHOST:$PGPORT/$PGDATABASE not ready after ${PG_WAIT_SECONDS:-60}s" >&2
								    pg_isready -h "$PGHOST" -p "$PGPORT" -d "$PGDATABASE" -U "$PGUSER" >&2 || true
								    exit 1
								  fi
								  sleep 1
								done

								if [ "${PRONTO_INITDB:-}" = "skip" ]; then
								  marker=$(psql "$PRONTO_ADMIN_DB_URL" -v ON_ERROR_STOP=1 -XtAc "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database()")
								  if [ "$marker" != "pronto initdb" ]; then
								    echo "appliance: PRONTO_INITDB=skip but database \"$PGDATABASE\" has not been initialized ('pronto initdb' marker missing)" >&2
								    exit 1
								  fi
								  exit 0
								fi

								psql "$PRONTO_ADMIN_DB_URL" -v ON_ERROR_STOP=1 -X <<'SQL'
								DO $$ BEGIN
								  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
								    EXECUTE format('ALTER ROLE %I BYPASSRLS', current_user);
								  END IF;\#(_ownerReplication)
								END $$;
								SQL

								# The re-runnable steps not yet replayed this run, in their own order, up
								# to the first sorting at or past $2 where it is given: a pending step
								# runs after the replayed steps below it, as a fresh database applies
								# them, and never before a step one below it depends on (validations
								# follow the machines whatever their digits).
								replayed=' '
								pronto_replay_generated() {
								  replay_mode=$1
								  replay_bound=${2:-}
								  set --
								  for step in /docker-entrypoint-initdb.d/000_extensions.sql /docker-entrypoint-initdb.d/005_create_tables.sql /docker-entrypoint-initdb.d/006_policies.sql /docker-entrypoint-initdb.d/007_txid.sql /docker-entrypoint-initdb.d/008_publication.sql /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_functions.sql /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_machines.sql /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_validations.sql /docker-entrypoint-initdb.d/[0-7][0-9][0-9]_mecha_actors.sql /docker-entrypoint-initdb.d/800_schedule.sql /docker-entrypoint-initdb.d/801_schedule_seed.sql /docker-entrypoint-initdb.d/802_signals.sql; do
								    case ' \#(strings.Join([for a in _applied if a =~ "^[0-9]{3}_[a-z_]+\\.sql$" {a}], " ")) ' in *" ${step##*/} "*) continue ;; esac
								    case "$replayed" in *" ${step##*/} "*) continue ;; esac
								    [ -f "$step" ] || continue
								    if [ -n "$replay_bound" ] && ! expr "x${step##*/}" \< "x$replay_bound" >/dev/null; then break; fi
								    set -- "$@" "$step"
								    replayed="$replayed${step##*/} "
								  done
								  if [ $# -gt 0 ]; then pronto_generated_set "$replay_mode" "$@"; fi
								}
								marker=$(psql "$PRONTO_ADMIN_DB_URL" -v ON_ERROR_STOP=1 -XtAc "SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database()")
								if [ "$marker" = "pronto initdb" ]; then
								  echo "initdb: already built"
								  has_ledger=$(psql "$PRONTO_ADMIN_DB_URL" -v ON_ERROR_STOP=1 -XtAc "SELECT to_regclass('public._pronto_migrations') IS NOT NULL")
								  if [ "$has_ledger" = "t" ]; then
								    for f in /docker-entrypoint-initdb.d/*.sql; do
								      [ -f "$f" ] || continue
								      base=${f##*/}
								      case "$base" in *seed*) continue ;; esac
								      case ' \#(strings.Join([for a in _applied if a =~ "^[0-9]{3}_[a-z_]+\\.sql$" {a}], " ")) ' in
								        *" $base "*) ;;
								        *) case "$base" in 000_extensions.sql|005_create_tables.sql|006_policies.sql|007_txid.sql|008_publication.sql|[0-7][0-9][0-9]_functions.sql|[0-7][0-9][0-9]_machines.sql|[0-7][0-9][0-9]_validations.sql|[0-7][0-9][0-9]_mecha_actors.sql|800_schedule.sql|802_signals.sql) continue ;; esac ;;
								      esac
								      applied=$(psql "$PRONTO_ADMIN_DB_URL" -v ON_ERROR_STOP=1 -XtA -v name="$base" <<'SQL'
								SELECT count(*) FROM public._pronto_migrations WHERE name = :'name';
								SQL
								)
								      if [ "$applied" = "0" ]; then
								        pronto_replay_generated apply "$base"
								        echo "Applying pending migration $f..."
								        psql "$PRONTO_ADMIN_DB_URL" -v ON_ERROR_STOP=1 -X -f "$f"
								        psql "$PRONTO_ADMIN_DB_URL" -v ON_ERROR_STOP=1 -X -v name="$base" <<'SQL'
								INSERT INTO public._pronto_migrations (name) VALUES (:'name') ON CONFLICT DO NOTHING;
								SQL
								      fi
								    done
								  fi
								  interleaved=$replayed
								  pronto_replay_generated apply
								  # The whole set's digest, as an unchanged restart computes it.
								  if [ "$interleaved" != ' ' ]; then
								    replayed=' '
								    pronto_replay_generated record
								  fi
								else
								  psql "$PRONTO_ADMIN_DB_URL" -v ON_ERROR_STOP=1 -X -c "CREATE TABLE IF NOT EXISTS public._pronto_migrations (name text primary key, applied_at timestamptz default now())"
								  docker_process_sql() { psql "$PRONTO_ADMIN_DB_URL" -v ON_ERROR_STOP=1 -X "$@"; }
								  for f in /docker-entrypoint-initdb.d/*; do
								    [ -f "$f" ] || continue
								    case "$f" in
								      *.sql)
								        echo "Applying $f..."
								        psql "$PRONTO_ADMIN_DB_URL" -v ON_ERROR_STOP=1 -X -f "$f"
								        base=$(basename "$f")
								        psql "$PRONTO_ADMIN_DB_URL" -v ON_ERROR_STOP=1 -X -v name="$base" <<'SQL'
								INSERT INTO public._pronto_migrations (name) VALUES (:'name') ON CONFLICT DO NOTHING;
								SQL
								        ;;
								      *.sh)
								        echo "Sourcing $f..."
								        . "$f"
								        ;;
								    esac
								  done
								  pronto_replay_generated record
								  psql "$PRONTO_ADMIN_DB_URL" -v ON_ERROR_STOP=1 -X <<'SQL'
								DO $$ BEGIN
								  EXECUTE format('COMMENT ON DATABASE %I IS %L', current_database(), 'pronto initdb');
								END $$;
								SQL
								fi

								psql "$PRONTO_ADMIN_DB_URL" -v ON_ERROR_STOP=1 -X <<'SQL'
								DO $$
								DECLARE r text;
								BEGIN
								  FOR r IN
								    SELECT r.rolname
								    FROM pg_auth_members m
								    JOIN pg_roles r ON r.oid = m.roleid
								    JOIN pg_roles a ON a.oid = m.member
								    WHERE a.rolname = 'authenticator' AND r.rolname <> current_user
								  LOOP
								    EXECUTE format('GRANT %I TO %I WITH INHERIT FALSE, SET TRUE', r, current_user);
								  END LOOP;
								END $$;
								SQL

								if [ -f /docker-entrypoint-initdb.d/899_role_passwords.sh ]; then
								  docker_process_sql() { psql "$PRONTO_ADMIN_DB_URL" -v ON_ERROR_STOP=1 -X "$@"; }
								  . /docker-entrypoint-initdb.d/899_role_passwords.sh
								fi
								EXTERNAL_INITDB
								"""#,
							#"""
								COPY <<'INITDB_JOB' /usr/local/bin/appliance-initdb.sh
								#!/bin/sh
								set -eu
								if [ -z "${PRONTO_ADMIN_DB_URL:-}" ]; then
								  exec /usr/local/bin/appliance-entrypoint.sh /usr/local/bin/appliance-initdb.sh
								fi
								if [ -z "${PGHOST:-}" ]; then
								  echo "appliance-initdb: PGHOST is required" >&2
								  exit 1
								fi
								/usr/local/bin/appliance-external-initdb.sh
								if [ -f /migrate.sh ]; then
								  DATABASE_URL="$PRONTO_ADMIN_DB_URL" REQUIRED_TABLES="${REQUIRED_TABLES:-\#(_requiredTables)}" bash /migrate.sh \#([if _pgroll != _|_ {_pgroll.dir}, "/pgroll"][0]) 00_initdb
								fi
								if [ -f /timer-check.sql ]; then
								  psql "$PRONTO_ADMIN_DB_URL" -X --set=ON_ERROR_STOP=1 --single-transaction --file=/timer-check.sql
								fi
								INITDB_JOB
								"""#,
							"RUN chmod 755 /usr/local/bin/appliance-external-initdb.sh /usr/local/bin/appliance-initdb.sh",
							#"RUN sed -Ei 's|http://127\.0\.0\.1:\$\{CADDY_HTTP_PORT:-[0-9]+\}/health|http://127.0.0.1:${PORT:-8080}/health|g' /.bayt/process-compose.yaml"#,
							// The local stack's word that it is the local stack, and its dev
							// deployment, which the base's airlock, daprd and auth carry for
							// launch@host, go from the image.
							if _deployed {#"RUN grep -v -e AIRLOCK_SEAL_DEV -e PRONTO_DEPLOYMENT=dev /.bayt/process-compose.yaml > /tmp/process-compose.yaml && mv /tmp/process-compose.yaml /.bayt/process-compose.yaml"#},
							// The deployment the release that builds the image names
							// (release@docker's rule sets it), which a start may override.
							if _deployed {"ARG PRONTO_DEPLOYMENT"},
							if _deployed {"RUN case \"$PRONTO_DEPLOYMENT\" in \(strings.Join(B.meta.dockerDeployments, "|"))) ;; *) echo \"release-docker: PRONTO_DEPLOYMENT is '$PRONTO_DEPLOYMENT': release@docker names the deployment the appliance runs as, one of \(strings.Join(B.meta.dockerDeployments, " "))\" >&2; exit 1;; esac"},
							if _deployed {"ENV PRONTO_DEPLOYMENT=$PRONTO_DEPLOYMENT"},
							// The extensions came with compute's image: it installs none at start.
							if _compute {"RUN --network=none deno check --cached-only --frozen --config /compute-app/deno.json /compute-app/main.ts /compute-app/cage.ts /compute-app/step-worker.ts && touch /compute-app/extensions/\(mecha.#DuckdbExtensionsMarker)"},
							if _risingwave {
								#"RUN nu -c 'let f = "/.bayt/process-compose.yaml"; open $f | upsert processes.compute.depends_on.risingwave {condition: "process_healthy"} | \#([if !_capture {"reject -o processes.compute.depends_on.conduit processes.transform.depends_on.redis | "}, ""][0])upsert processes.compute.availability.exit_on_end true | if ("transform" in $in.processes) { update processes.transform.entrypoint {|p| $p.processes.transform.entrypoint | each {|a| $a | str replace " ($$cdir | path join '\''events.yaml'\'')" "" } } } else { $in } | to yaml | save -f $f'"#
							},
							// Point base processes at PRONTO_* DB variables so external PGHOST
							// rewires them without merging across process-compose -f files, and drop
							// base airlock-mesh dependencies so process-compose's map-merge across
							// -f files leaves only the overlay's docker-targeted bridge containers
							// (never dev-only simulators such as providers).
							#"RUN nu -c 'let f = "/.bayt/process-compose.yaml"; let doc = (open $f); let procs = ($doc.processes | items {|k, v| let e = ($v | get -o environment); let next = (if $e == null { $v } else if $k in ["auth" "migrate" "conduit" "compute" "airlock" "rclone-s3"] { $v | upsert environment ($e | where {|x| not ($x | str starts-with "DATABASE_URL=") } | append "DATABASE_URL=${PRONTO_ADMIN_DB_URL}") } else if $k == "electric" { $v | upsert environment ($e | where {|x| not (($x | str starts-with "ADMIN_DATABASE_URL=") or ($x | str starts-with "DATABASE_URL=")) } | append ["ADMIN_DATABASE_URL=${PRONTO_ADMIN_DB_URL}" "DATABASE_URL=${PRONTO_ELECTRIC_DB_URL}"]) } else if $k == "crud" { $v | upsert environment ($e | where {|x| not ($x | str starts-with "PGRST_DB_URI=") } | append "PGRST_DB_URI=${PRONTO_CRUD_DB_URI}") } else if $k == "timer-check" { $v | upsert environment ($e | where {|x| not (($x | str starts-with "PGHOST=") or ($x | str starts-with "PGPORT=") or ($x | str starts-with "PGDATABASE=") or ($x | str starts-with "PGUSER=") or ($x | str starts-with "PGPASSWORD=")) } | append ["PGHOST=${PRONTO_PGHOST}" "PGPORT=${PRONTO_PGPORT}" "PGDATABASE=${POSTGRES_DB}" "PGUSER=${POSTGRES_USER}" "PGPASSWORD=${POSTGRES_PASSWORD}"]) } else { $v }); {key: $k, val: $next} } | reduce -f {} {|it, acc| $acc | insert $it.key $it.val }); $doc | upsert processes $procs | reject -o processes.airlock-mesh.depends_on | to yaml | save -f $f'"#,
							// A bridge's port is no port an appliance process takes, the ones bayt
							// assigns the app included, and no other bridge's.
							if len(_bridges) > 0 {
								#"RUN ports="\#(strings.Join([for _, a in _containers {"\(a.port)"}], " "))"; for p in $ports; do if grep -Eq ":-$p\}" /.bayt/process-compose.yaml; then echo "appliance: bridge port $p is one an appliance process takes; name another" >&2; exit 1; fi; done; dup="$(printf '%s\n' $ports | sort | uniq -d)"; if [ -n "$dup" ]; then echo "appliance: bridges share port $dup" >&2; exit 1; fi"#
							},
							// process-compose runs envsubst over the file text before YAML parsing:
							// ${VAR} pastes secrets directly (a trailing `:` or ` #` corrupts plain
							// scalars) and `\\` collapses to `\`, breaking double-quoted scalars
							// that hold `\'` or `\n` (`to yaml`'s encoding of shell commands).
							// Literal blocks avoid both YAML escaping and plain-scalar splitting.
							#"""
								COPY <<'BLOCK_ENV' /usr/local/lib/block-env.nu
								def collect [v: any]: nothing -> list<string> {
								  match ($v | describe -d | get type) {
								    "string" => (if (($v | str contains '${') or ($v | str contains '\')) and (not ($v | str ends-with "\n")) { [$v] } else { [] })
								    "list" | "table" => ($v | each {|x| collect $x } | flatten)
								    "record" => ($v | values | each {|x| collect $x } | flatten)
								    _ => []
								  }
								}

								def mark [v: any, vals: list<string>]: nothing -> any {
								  match ($v | describe -d | get type) {
								    "string" => {
								      let i = ($vals | enumerate | where item == $v | get -o 0.index)
								      if $i == null { $v } else { $"PC_LITERAL_BLOCK_($i)" }
								    }
								    "list" | "table" => ($v | each {|x| mark $x $vals })
								    "record" => ($v | items {|k, x| {key: $k, val: (mark $x $vals)} } | reduce -f {} {|it, acc| $acc | insert $it.key $it.val })
								    _ => $v
								  }
								}

								def render-block [ind: string, val: string]: nothing -> string {
								  let hdr = (if ($val | str starts-with " ") { "|2-" } else { "|-" })
								  let body = ($val | split row "\n" | each {|vl| $"($ind)  ($vl)" } | str join "\n")
								  $"($hdr)\n($body)"
								}

								def main [f: string] {
								  let doc = (open $f)
								  let vals = (collect $doc.processes | uniq)
								  let procs = (mark $doc.processes $vals)
								  $doc | upsert processes $procs | to yaml | lines | each {|l|
								    let m = ($l | parse -r '^(?<ind> *)- PC_LITERAL_BLOCK_(?<i>[0-9]+)$')
								    if ($m | is-not-empty) {
								      $"($m.0.ind)- (render-block $m.0.ind ($vals | get ($m.0.i | into int)))"
								    } else {
								      let k = ($l | parse -r '^(?<ind> *)(?<key>.+): PC_LITERAL_BLOCK_(?<i>[0-9]+)$')
								      if ($k | is-not-empty) {
								        $"($k.0.ind)($k.0.key): (render-block $k.0.ind ($vals | get ($k.0.i | into int)))"
								      } else {
								        $l
								      }
								    }
								  } | str join "\n" | $in + "\n" | save -f $f
								}
								BLOCK_ENV
								"""#,
							"RUN nu /usr/local/lib/block-env.nu /.bayt/process-compose.yaml && nu /usr/local/lib/block-env.nu /.bayt/process-compose.appliance.yaml",
							// Prove imgproxy and its bundled libraries load after COPY.
							if _blobs {"RUN LD_LIBRARY_PATH=/opt/imgproxy/lib /opt/imgproxy/bin/imgproxy version"},
							// Every edit above leaves a Caddyfile the door can load, or the image fails here.
							"RUN ELECTRIC_SECRET=validation-only caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile",
						]
						entrypoint: ["/usr/local/bin/appliance-entrypoint.sh"]
						cmd: list.Concat([
							["/usr/local/bin/process-compose", "up", "-f", "/.bayt/process-compose.yaml"],
							["-f", "/.bayt/process-compose.appliance.yaml"],
							["-t=false", "--no-server", "caddy", "electric"],
							[if _renders {"render"}],
							[if B.cluster.capabilities.auth {"auth"}],
							[if _effects {"airlock"}],
							if _blobs {["rclone-s3", "imgproxy"]},
							[if _capture {"conduit"}],
							[if _streams {"transform"}],
							[if _events {"vector"}],
							[if _risingwave {"risingwave"}],
							[if _compute {"compute"}],
							if _wakes {["ticker", "clock"]},
						])
					}
				}
			}
		}
	}
}

// The build graph of a CLI program (#CliApp, cli-tier.cue): the pinned toolchain
// with, in the monorepo, the runtime's trees, then generate, lint, build, test
// and integrate, each running the program's checks (.bayt/checks.yaml) as a
// host leaf and its own command as the image's RUN, as #Build's stages do.
// Integrate is the release build for the image's platform, run as a user runs
// it; a bake runs it, and the host rule is what pull-request CI runs.
#CliBuild: {
	let B = self
	meta: {
		app: string
		dir: *"apps/\(app)" | string
		// Image RUNs: what the stage proves inside its container.
		generateCmd:  string
		buildCmd:     string
		testCmd:      string
		integrateCmd: string
	}

	_leaf: {for verb in ["generate", "build", "lint", "test"] {
		(verb): "^nu -I \(sayt.#Modules.libs) -c 'use task-leaf.nu; task-leaf \(verb)'"
	}}
	_program: {
		deps: *[":setup"] | [...string]
		dockerfile: from: ref: *":setup" | string
		srcs: {
			defaultGlobs: "pronto-tree": {glob: "**"}
			defaultExclude: {
				"pronto-bayt":       *{glob: ".bayt/**"} | null
				"pronto-task":       {glob: ".task/**"}
				"cli-target":        {glob: "target/**"}
				"cli-guest-target":  {glob: "guest/target/**"}
				"cli-dist":          {glob: "dist/**"}
				"pronto-local-lock": {glob: "mise.local.lock"}
				"pronto-local-sources": {glob: "bayt.local.json"}
			}
		}
	}

	project: core.#project & sayt.gate & {
		dir:      "."
		name:     B.meta.app
		imageDir: "${MONOREPO_COMPOSE_MODE:+\(B.meta.dir)}"
		bake: cache: {
			type:     "registry"
			registry: "registry.depot.dev/${DEPOT_PROJECT_ID:-f5k5087x1b}"
			scope:    "\(B.meta.app)-bake-cache-v1"
		}
		// The switch's file (cli-tier.cue writes both): in the monorepo, the service
		// pronto's trees are copied from.
		compose: includes: ["monorepo/${MONOREPO_COMPOSE_MODE:-docker-image}.yaml"]
		// Integrate runs its command, not the checks leaf, as #Build's stack
		// does: baked as the stage's RUN by default, on the host at `@host`.
		files: "say.yaml": say: {
			launch: {
				rulemap: {
					builtin: {stop: true, cmds: [{use: sayt.#Modules.task, do: "bayt-task launch-action --generate"}]}
					host: {
						platform: "host"
						stop:     true
						cmds: [{use: sayt.#Modules.task, do: "bayt-task launch --generate"}]
					}
				}
			}
			integrate: {
				args: "--bake --no-up"
				rulemap: {
					// The composes read the checkout's mise [env] (MONOREPO_COMPOSE_MODE),
					// which a shell without mise's activation does not carry.
					builtin: {stop: true, cmds: [{do: "use tools.nu [run-mise]; use integrate.nu; load-env (run-mise env --json | from json | reject -o PATH Path); integrate"}]}
					host: {
						platform: "host"
						stop:     true
						cmds: [{use: sayt.#Modules.task, do: "bayt-task integrate --generate"}]
					}
				}
			}
		}
		targets: {
			"setup": sayt.setup & mise.install & _toolchainTrees & {
				dockerfile: core.nubox
			}
			"generate": sayt.generate & mise.exec & B._program & {
				cmd: builtin: {do: B._leaf.generate, shell: "nu", dockerfile: do: B.meta.generateCmd}
			}
			"lint": sayt.lint & mise.exec & B._program & {
				deps: [":generate"]
				cache: full: false
				dockerfile: from: ref: ":generate"
				srcs: {globs: [".bayt/checks.yaml"], defaultExclude: "pronto-bayt": null}
				cmd: builtin: {do: B._leaf.lint, shell: "nu", dockerfile: do: "cue vet -c ./..."}
			}
			"build": sayt.build & mise.exec & B._program & {
				deps: [":generate"]
				dockerfile: from: ref: ":generate"
				srcs: {globs: [".bayt/checks.yaml"], defaultExclude: "pronto-bayt": null}
				cmd: builtin: {do: B._leaf.build, shell: "nu", dockerfile: do: B.meta.buildCmd}
			}
			"test": sayt.test & mise.exec & {
				srcs: B._program.srcs & {globs: [".bayt/checks.yaml"], defaultExclude: "pronto-bayt": null}
				cmd: builtin: {do: B._leaf.test, shell: "nu", dockerfile: do: B.meta.testCmd}
				dockerfile: from: ref: ":build"
			}
			"launch-action": {
				taskfile: {incremental: false, run: "always"}
				cmd: builtin: {do: "^nu -I \(sayt.#Modules.libs) -c 'use task-leaf.nu; task-leaf launch'", shell: "nu"}
			}
			"launch": sayt.launch & {
				deps:     [":build"]
				activate: ""
				taskfile: incremental: false
				dockerfile: {
					from: ref: ":build"
					// Keep applet symlinks out of /usr/local/bin so Debian's /bin/sleep and
					// /usr/bin/test aren't shadowed by confined utilities; expose only the
					// multi-call binary there and the full applet dir at /opt/<app>/bin.
					epilogue: [
						"RUN mkdir -p /opt/\(B.meta.app)/bin /work && cp -a dist/linux-*/* /opt/\(B.meta.app)/bin/ && ln -sf /opt/\(B.meta.app)/bin/\(B.meta.app) /usr/local/bin/\(B.meta.app) && chown 65534:65534 /work",
						"WORKDIR /work",
					]
					user: core.#users.nobody
					cmd: ["/bin/sleep", "infinity"]
					healthcheck: {
						test:         ["CMD", "/usr/bin/test", "-x", "/usr/local/bin/\(B.meta.app)"]
						interval:     "1s"
						timeout:      "5s"
						retries:      5
						start_period: "0s"
					}
				}
				compose: healthcheck: {
					test:         ["CMD", "/usr/bin/test", "-x", "/usr/local/bin/\(B.meta.app)"]
					interval:     "1s"
					timeout:      "5s"
					retries:      5
					start_period: "0s"
				}
				cmd: "launch": {
					shell:      "nu"
					dockerfile: null
					do: """
						let args = (if (($env.SAYT_TASK_ARGS? | default "") != "") { $env.SAYT_TASK_ARGS | from json } else { [] })
						if "--down" in $args { exit 0 }
						let os = (match $nu.os-info.name { "macos" => "macos", "windows" => "windows", _ => $nu.os-info.name })
						let arch = (match $nu.os-info.arch { "aarch64" => "arm64", "x86_64" => "x64", _ => $nu.os-info.arch })
						let dir = (pwd | path join "dist" $"($os)-($arch)")
						let bin_name = (if $os == "windows" { "\(B.meta.app).exe" } else { "\(B.meta.app)" })
						let bin = ($dir | path join $bin_name)
						if not ($bin | path exists) { error make {msg: $"launch@host: ($bin) not found"} }
						if ($args | is-not-empty) {
						  ^$bin ...$args
						} else if $os == "windows" {
						  print $"launch@host: ($bin)"
						  print $"launch@host: $env:PATH = \"($dir);$env:PATH\""
						  print "launch@host: run a utility: ./saytw launch@host <utility> [args...]"
						} else {
						  print $"launch@host: ($bin)"
						  print $"launch@host: export PATH=\\"($dir):$PATH\\""
						  print "launch@host: run a utility: ./saytw launch@host <utility> [args...]"
						}
						"""
				}
			}
			"integrate": sayt.integrate & mise.exec & {
				deps: [":build"]
				taskfile: incremental: true
				srcs: B._program.srcs & {globs: [".bayt/checks.yaml"], defaultExclude: "pronto-bayt": null}
				cmd: builtin: {do: B.meta.integrateCmd, shell: "nu"}
				dockerfile: from: ref: ":build"
			}
		}
	}
}
