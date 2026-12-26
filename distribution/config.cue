package distribution

import (
	"encoding/json"
	"strings"
	saycfg "github.com/bonisoft3/sayt:say"
)

#Version:     "1.63.0"
#SaytVersion: "0.59.0"

// Checkout-only modules: the compiler's test fixtures read omnishell beside
// pronto, and the portable types are refreshed from the checkout's mecha
// client. An installed pronto neither type-checks nor runs them
// (installed_test.ts holds the rest to its own tree).
#TestModules: ["mecha-fixtures.ts", "effects-fixtures.ts", "refresh-portable-types.ts", "mecha-xstate-entry.ts", "mecha-xstate-bundle.ts", "cortex-conformance.ts", "access-test-fixture.ts", "mecha-snapshot-fixture.ts", "bundle/mecha-edge-fixture.ts"]

// The mise tools that carry the three trees a browser bundle reads, for a
// checkout with no monorepo sibling to read them from.
#Runtimes: {
	pronto:    "github:bonisoft3/pronto"
	omnishell: "github:bonisoft3/omnishell"
	mecha:     "github:bonisoft3/mecha"
}

// The ICE servers a release's terminal hands an online race's
// RTCPeerConnection, by target (docs/release-targets.md#ice-servers): derived
// from where the app is released and never declared by it. A dev or CI stack
// writes none. An entry is an RTCIceServer, so a TURN relay's credentials fit.
#IceServer: {
	urls:        string | [string, ...string]
	username?:   string
	credential?: string
}
#IceServers: [string]: [...#IceServer]
#IceServers: {
	cloudflare: [{urls: "stun:stun.cloudflare.com:3478"}]
	// The images the container targets ship: docker, gcp and k8s.
	container: [{urls: "stun:stun.l.google.com:19302"}]
}

#Tools: {
	...
	"github:cue-lang/cue":     "0.18.0"
	"github:denoland/deno":    "v2.9.7"
	"github:Z3Prover/z3": {
		version:        "z3-4.15.4"
		matching_regex: "^z3-.*\\.zip$"
	}
	"github:go-task/task":     "v3.54.0"
	"github:nushell/nushell":  "0.116.1"
	"github:bonisoft3/pronto": *#Version | string
	"github:bonisoft3/sayt":   #SaytVersion
	// Compares every proto the app does not withhold against its own git
	// history (check-proto.ts).
	"github:bufbuild/buf": "1.74.0"
	// Reads every SQL file the app does not withhold (check-sql.ts). A single
	// binary per platform, windows included, so the lint runs wherever the
	// toolchain does.
	"github:sbdchd/squawk": "2.66.0"
	// Draws an entity's machines into ir.html (ir-render.ts): one binary from
	// its GitHub release, never aqua (whose registry meets rate limits).
	"github:terrastruct/d2": "v0.9.0"
	// Decrypts a deployment's `secrets` file into its release (deployments.cue).
	// Its release asset is the bare binary, named for its version and platform.
	"github:getsops/sops": {
		version: "3.12.2"
		bin:     "sops"
	}
	"http:duckdb": {
		version: "1.5.6"
		platforms: {
			for platform, asset in {
				"linux-x64":        "linux-amd64"
				"linux-arm64":      "linux-arm64"
				"linux-x64-musl":   "linux-amd64-musl"
				"linux-arm64-musl": "linux-arm64-musl"
				"macos-x64":        "osx-amd64"
				"macos-arm64":      "osx-arm64"
				"windows-x64":      "windows-amd64"
				"windows-arm64":    "windows-arm64"
			} {
				"\(platform)": url: "https://github.com/duckdb/duckdb/releases/download/v{{ version }}/duckdb_cli-\(asset).zip"
			}
		}
	}
}

#HostTools: {
	...
	"http:hydra": {
		version: "26.2.0"
		platforms: {
			for platform, asset in {
				"linux-x64":        "linux_sqlite_64bit.tar.gz"
				"linux-arm64":      "linux_sqlite_arm64.tar.gz"
				"linux-x64-musl":   "linux_sqlite_64bit.tar.gz"
				"linux-arm64-musl": "linux_sqlite_arm64.tar.gz"
				"macos-x64":        "macOS_sqlite_64bit.tar.gz"
				"macos-arm64":      "macOS_sqlite_arm64.tar.gz"
				"windows-x64":      "windows_sqlite_64bit.zip"
			} {
				"\(platform)": url: "https://github.com/ory/hydra/releases/download/v{{ version }}/hydra_{{ version }}-\(asset)"
			}
		}
	}
}

// Commands resolve an installation at execution time, never into generated
// files: where mise puts it, the pinned release or, under a checkout's
// mise.local.toml, its tree.
#Run: {
	args: string
	out:  "use tools.nu [run-mise]; let pronto = (run-mise where \(#Runtimes.pronto) | str trim); \(args)"
}

#DenoGate: "deno run --no-config --cached-only --no-prompt --deny-net --allow-env --allow-read --allow-write --allow-run=deno ($pronto | path join deno-gate.ts)"
#LintFlags: "--no-prompt --cached-only --frozen --deny-write --deny-net --deny-ffi"

#Writer: {
	root: string
	out:  "deno run --config (\(root) | path join deno.json) --allow-read --allow-write=. --allow-run --allow-env --allow-net=127.0.0.1 (\(root) | path join write.ts) ."
}

// A deployment's flag, named at the verb (`sayt release --domain=<host>`,
// SAY_<VERB>_ARGS_<NAME>), by the variable `env` names, or else by the app's
// declared default. A flag given empty reaches the command, which refuses it.
#DeploymentFlag: {
	verb:    string
	name:    string
	flag:    string
	default: string
	env:     *"SAY_\(verb)_ARGS_\(name)" | string
	// How the command reads a flag's value: as the next argument, or after `=`.
	form: *"pair" | "joined"
	let given = [if form == "pair" {"'\(flag)' $env.\(env)"}, "$'\(flag)=($env.\(env))'"][0]
	let declared = [if default == "" {""}, if form == "pair" {"\(json.Marshal(flag)) \(json.Marshal(default))"}, json.Marshal("\(flag)=\(default)")][0]
	out: "...(if ('\(env)' in $env) { [\(given)] } else { [\(declared)] })"
}

#Project: {
	let P = self
	_valid:    saycfg.say & P.say.say
	domain:    *"" | string
	ssrOrigin: *"" | string
	// The edge release's Worker, whose name every Worker, queue and bucket it
	// deploys derives from: the app's name, or `--name` at the verb.
	workerName: *"" | string
	edgeClock:  *"ticker" | "disabled"
	// The interpreter's root and mecha's, which the bundler reads from.
	_omnishell: "(run-mise where \(#Runtimes.omnishell) | str trim)"
	_mecha:     "(run-mise where \(#Runtimes.mecha) | str trim)"
	tools:      #Tools
	hostTools:  #HostTools
	// Host tools installed under another name than their backend's.
	hostToolAliases: *{} | {[string]: string}
	// What host tools' postinstalls read from the roster: their recipes.
	hostVars: *{} | {[string]: string}
	mise: {
		...
		settings: {
			locked:   true
			lockfile: true
			// Releases are not verified against GitHub's attestation API, which
			// is rate-limited unauthenticated, as in every monorepo app. The
			// global toggles go alongside the backend-scoped ones, which do not
			// override them.
			disable_backends:    ["aqua"]
			github_attestations: false
			slsa:                false
			github:              {slsa: false, github_attestations: false}
			aqua:                {github_attestations: false, cosign: false, slsa: false, minisign: false}
		}
		tools: P.tools
	}
	miseHost: {
		...
		settings: P.mise.settings
		if len(P.hostToolAliases) > 0 {tool_alias: P.hostToolAliases}
		if len(P.hostVars) > 0 {vars: P.hostVars}
		tools: P.hostTools
	}
	_run:     #Run
	compiler: "^\((#Writer & {root: "(^mise where \(#Runtimes.pronto) | str trim)"}).out)"
	write:    (_run & {args: "run-mise exec -- \((#Writer & {root: "$pronto"}).out)"}).out
	launch:   (_run & {args: "run-mise exec -- deno run --config ($pronto | path join deno.json) --allow-read --allow-write=. --allow-run --allow-env ($pronto | path join launch-watch.ts)"}).out
	hasReducers: *false | bool
	// The live tables a pages release fills from the settled container
	// cluster, and the streams that cluster runs; none where the app runs no
	// stream and no computation.
	derived: {
		tables:  *[] | [...string]
		streams: *[] | [...string]
	}
	_derivedOut: "dist/derived.sql"
	derive:      (_run & {args: "run-mise exec -- deno run -A --config ($pronto | path join bundle deno.json) ($pronto | path join bundle derived.ts) . --tables \(strings.Join(P.derived.tables, ","))\([if len(P.derived.streams) > 0 {" --streams \(strings.Join(P.derived.streams, ","))"}, ""][0]) --out \(P._derivedOut)"}).out
	// The browser tier's artifact: the app bundled into dist/browser/index.html,
	// under the path prefix `sayt release@pages --base=/<prefix>` names.
	bundle: (_run & {args: "run-mise exec -- deno run -A --config ($pronto | path join bundle deno.json) ($pronto | path join bundle bundle.ts) . --omnishell \(P._omnishell) --mecha \(P._mecha) --out dist/browser \((#DeploymentFlag & {verb: "RELEASE", name: "DEPLOYMENT", flag: "--deployment", default: ""}).out) --base ($env.SAY_RELEASE_ARGS_BASE? | default \"\")\([if len(P.derived.tables) > 0 {" --derived \(P._derivedOut)"}, ""][0])\([if P.edgeClock == "disabled" {" --clock disabled"}, ""][0])"}).out
	// The edge tier's artifact, dist/cloudflare (bundle/edge.ts): the page, the
	// Worker on mecha's edge cluster and the data directory its object loads.
	// `--from`, given to `sayt release@cloudflare`, starts that directory from
	// an archive built elsewhere instead of the migrations and derived rows;
	// derive then has nothing to do.
	_edgeData:  "let data = if ($env.SAY_RELEASE_ARGS_FROM? | is-not-empty) { ['--from' $env.SAY_RELEASE_ARGS_FROM] } else { [\([if len(P.derived.tables) > 0 {"'--derived' '\(P._derivedOut)'"}, ""][0])] }"
	edge:          (_run & {args: "\(P._edgeData); run-mise exec -- deno run -A --config ($pronto | path join bundle deno.json) ($pronto | path join bundle edge.ts) . --omnishell \(P._omnishell) --mecha \(P._mecha) --out dist/cloudflare ...$data --ice-servers '\(json.Marshal(#IceServers.cloudflare))'\([if P.edgeClock == "disabled" {" --clock disabled"}, ""][0]) \((#DeploymentFlag & {verb: "RELEASE", name: "DOMAIN", flag: "--domain", default: P.domain}).out) \((#DeploymentFlag & {verb: "RELEASE", name: "SSR_ORIGIN", flag: "--ssr-origin", default: P.ssrOrigin}).out) \((#DeploymentFlag & {verb: "RELEASE", name: "NAME", flag: "--name", default: P.workerName}).out) \((#DeploymentFlag & {verb: "RELEASE", name: "DEPLOYMENT", env: "PRONTO_DEPLOYMENT", flag: "--deployment", default: ""}).out)"}).out
	nativeAndroid: (_run & {args: "run-mise exec -- deno run -A --config ($pronto | path join bundle deno.json) ($pronto | path join bundle native.ts) . --platform android --omnishell \(P._omnishell) --mecha \(P._mecha) --out dist/android \((#DeploymentFlag & {verb: "BUILD", name: "DOMAIN", flag: "--domain", default: P.domain}).out)"}).out
	nativeIos:     (_run & {args: "run-mise exec -- deno run -A --config ($pronto | path join bundle deno.json) ($pronto | path join bundle native.ts) . --platform ios --omnishell \(P._omnishell) --mecha \(P._mecha) --out dist/ios \((#DeploymentFlag & {verb: "BUILD", name: "DOMAIN", flag: "--domain", default: P.domain}).out)"}).out
	edgeDerive: "if ($env.SAY_RELEASE_ARGS_FROM? | is-empty) { \(P.derive) }"
	// `--reset` replaces the object's data with this release's; `--temporary`
	// deploys to a throwaway account when none is logged in.
	publishEdge: (_run & {args: "run-mise exec -- deno run -A --config ($pronto | path join bundle deno.json) ($pronto | path join bundle publish-edge.ts) dist/cloudflare --mecha \(P._mecha) ...(if ($env.SAY_RELEASE_ARGS_RESET? | is-empty) { [] } else { ['--reset'] }) ...(if ($env.SAY_RELEASE_ARGS_TEMPORARY? | is-empty) { [] } else { ['--temporary'] }) ...(if ($env.SAY_RELEASE_ARGS_PREVIOUS_ARCHIVE? | is-empty) { [] } else { ['--previous-archive' $env.SAY_RELEASE_ARGS_PREVIOUS_ARCHIVE] }) ...(if ($env.SAY_RELEASE_ARGS_KEEP_JWT_SECRET? | is-empty) { [] } else { ['--keep-jwt-secret'] })"}).out
	// An operator's Rill over the events an edge release lands in Basin
	// (bundle/rill-cloudflare.ts): a local copy, served on loopback.
	rillEdge: (_run & {args: "run-mise exec -- deno run -A --config ($pronto | path join bundle deno.json) ($pronto | path join bundle rill-cloudflare.ts) . --mecha \(P._mecha) \((#DeploymentFlag & {verb: "RILL", name: "NAME", flag: "--name", default: P.workerName}).out) ...(if ($env.SAY_RILL_ARGS_PORT? | is-empty) { [] } else { ['--port' $env.SAY_RILL_ARGS_PORT] })"}).out
	// The browser tier served by Deno (bundle/deno.ts): dist/deno, and the image
	// built from it under the app directory's name. Publishing names the image:
	// a fake's registry is its consumer's, so there is no default.
	deno:        (_run & {args: "run-mise exec -- deno run -A --config ($pronto | path join bundle deno.json) ($pronto | path join bundle deno.ts) . --omnishell \(P._omnishell) --mecha \(P._mecha) --out dist/deno\([if len(P.derived.tables) > 0 {" --derived \(P._derivedOut)"}, ""][0])\([if P.edgeClock == "disabled" {" --clock disabled"}, ""][0]); docker build --tag $'($env.PWD | path basename):deno' dist/deno"}).out
	publishDeno: "use semver.nu [tag-on-head]; let tag = (tag-on-head); if ($tag | is-empty) { error make {msg: \"no release tag on HEAD to push\"} }; let image = ($env.SAY_RELEASE_ARGS_IMAGE? | default \"\"); if ($image | is-empty) { error make {msg: \"release@deno publishes the image --image names\"} }; git push origin $tag; docker tag $'($env.PWD | path basename):deno' $image; docker push $image"
	// The container tier's artifact: the self-contained appliance image.
	docker:        "docker compose build release-docker"
	publishDocker: "use semver.nu [tag-on-head]; let tag = (tag-on-head); if ($tag | is-empty) { error make {msg: \"no release tag on HEAD to push\"} }; git push origin $tag; let image_tag = ($tag | path basename); with-env { BAYT_IMAGE_TAG: $image_tag } { docker compose build release-docker; docker compose push release-docker }"
	// The kubernetes tier: cloud or kind cluster release using verified operators and Gateway API.
	k8s: (_run & {args: "run-mise exec -- nu ($pronto | path join k8s release.nu)"}).out
	// The cloud tier on GCP: Cloud Run beside Cloud SQL, with gcloud alone.
	gcp: (_run & {args: "run-mise exec -- nu ($pronto | path join gcp release.nu)"}).out
	// Post-release verification across live deployments.
	let _verifyDomain = (#DeploymentFlag & {verb: "VERIFY", name: "DOMAIN", flag: "--default-domain", default: P.domain, form: "joined"}).out
	// Docker and k8s verify at the deployment's stated domain. GCP's
	// address comes from its plan. None inherits meta.domain.
	let _givenDomain = (#DeploymentFlag & {verb: "VERIFY", name: "DOMAIN", flag: "--default-domain", default: "", form: "joined"}).out
	let _verifyArgs = "...(if ($env.SAY_VERIFY_ARGS_TARGET? | is-empty) { [] } else { ['--target', $env.SAY_VERIFY_ARGS_TARGET] }) ...(if ($env.SAY_VERIFY_ARGS_TIER? | is-empty) { [] } else { ['--tier', $env.SAY_VERIFY_ARGS_TIER] }) ...(if ($env.SAY_VERIFY_ARGS_HEADLESS? | is-empty) { [] } else { ['--headless', $env.SAY_VERIFY_ARGS_HEADLESS] }) ...(if ($env.SAY_VERIFY_ARGS_SESSION? | is-empty) { [] } else { ['--session', $env.SAY_VERIFY_ARGS_SESSION] }) ...(if ($env.SAY_VERIFY_ARGS_STORAGE_STATE? | is-empty) { [] } else { ['--storage-state', $env.SAY_VERIFY_ARGS_STORAGE_STATE] })"
	// An installed pronto sits beside no monorepo sibling, and Deno 2.9.7 panics
	// when given both --config and a data: --import-map; map all three trees
	// from `mise where` with --no-config so app verify scripts can import sibling
	// platform helpers (e.g. @bonisoft3/omnishell/test/browser-wait.ts).
	let _verifyUrl = "str replace --all '\\' '/' | str trim --left --char '/' | str replace --all ' ' '%20' | prepend 'file:///' | append"
	let _verifyExternal = "path join | open | get imports | transpose k v | where {|r| $r.v !~ '^\\.' } | transpose --header-row --as-record"
	let _verifyMap = "([([$pronto deno.json] | \(_verifyExternal)) {'@bonisoft3/pronto/': ($pronto | \(_verifyUrl) '/' | str join) '@bonisoft3/omnishell/': ($omnishell | \(_verifyUrl) '/' | str join) '@bonisoft3/mecha/': ($mecha | \(_verifyUrl) '/' | str join) '@mecha/compute/': ($mecha | \(_verifyUrl) '/services/compute/' | str join)}] | into record | {imports: $in} | to json --raw | url encode | prepend 'data:application/json,' | str join)"
	let _verifyRun = "let omnishell = \(P._omnishell); let mecha = \(P._mecha); run-mise exec -- deno run -A --no-config --unstable-raw-imports --import-map \(_verifyMap) ($pronto | path join verify verify.ts) ."
	verifyPages: (_run & {args: "\(_verifyRun) --platform pages --mecha $mecha \(_verifyDomain) \(_verifyArgs)"}).out
	verifyEdge:  (_run & {args: "\(_verifyRun) --platform cloudflare --mecha $mecha \(_verifyDomain) \((#DeploymentFlag & {verb: "VERIFY", name: "NAME", flag: "--name", default: P.workerName, form: "joined"}).out) \((#DeploymentFlag & {verb: "VERIFY", name: "DEPLOYMENT", env: "PRONTO_DEPLOYMENT", flag: "--deployment", default: "", form: "joined"}).out) \(_verifyArgs)"}).out
	verifyDocker: (_run & {args: "\(_verifyRun) --platform docker --mecha $mecha \(_givenDomain) \(_verifyArgs)"}).out
	verifyK8s:   (_run & {args: "\(_verifyRun) --platform k8s --mecha $mecha \(_givenDomain) \(_verifyArgs)"}).out
	// An address given selects the browser runner there; a browser flag alone
	// selects it at the address the drivers would run against.
	let _gcpBrowser = "\(_verifyRun) --platform gcp --mecha $mecha"
	verifyGcp: (_run & {args: "if ('SAY_VERIFY_ARGS_DOMAIN' in $env) or ([$env.SAY_VERIFY_ARGS_TARGET? $env.APP_URL?] | compact | any {|v| $v != \"\"}) { \(_gcpBrowser) \(_givenDomain) \(_verifyArgs) } else if ([$env.SAY_VERIFY_ARGS_TIER? $env.SAY_VERIFY_ARGS_HEADLESS? $env.SAY_VERIFY_ARGS_SESSION? $env.SAY_VERIFY_ARGS_STORAGE_STATE?] | compact | any {|v| $v != \"\"}) { \(_gcpBrowser) ...['--target' (run-mise exec -- nu ($pronto | path join gcp verify.nu) address | str trim)] \(_verifyArgs) } else { run-mise exec -- nu ($pronto | path join gcp verify.nu) }"}).out
	prepareMachineTests: (_run & {args: "let mecha = \(P._mecha); run-mise exec -- nu ($mecha | path join packages machine-test prepare.nu) $pronto \(P._omnishell) $mecha"}).out
	prepareMechaPglite: (_run & {args: "let mecha = \(P._mecha); run-mise exec -- deno run --no-config --no-lock --allow-read --allow-run=docker --allow-write=.pronto/development ($mecha | path join packages mecha-pglite fetch.ts) --prepare .pronto/development"}).out
	checks: {
		derive: (_run & {args: "run-mise exec -- deno run \(#LintFlags) --config ($pronto | path join deno.json) --allow-read=. ($pronto | path join derive.ts) --self-test"}).out
		// Its own tests import siblings a release of it does not carry.
		types:    (_run & {args: "let files = do { cd $pronto; [ ...(glob --no-dir --exclude [*_test.ts *.test.ts \(strings.Join(#TestModules, " "))] '*.ts') ...(glob --no-dir 'scales/*.ts') ...(glob --no-dir --exclude [*_test.ts *.test.ts] 'verify/*.ts') ] }; run-mise exec -- deno check --cached-only --frozen --config ($pronto | path join deno.json) ...$files"}).out
		identity: (_run & {args: "run-mise exec -- deno run \(#LintFlags) --config ($pronto | path join deno.json) --allow-read --allow-run=mise ($pronto | path join identity.ts) check ."}).out
		facts:    (_run & {args: "run-mise exec -- deno run \(#LintFlags) --config ($pronto | path join deno.json) --allow-read --allow-run=mise --allow-env ($pronto | path join check-facts.ts) ."}).out
		sql:      (_run & {args: "run-mise exec -- deno run \(#LintFlags) --config ($pronto | path join deno.json) --allow-read --allow-run=mise ($pronto | path join check-sql.ts) ."}).out
		proto:    (_run & {args: "run-mise exec -- deno run \(#LintFlags) --config ($pronto | path join deno.json) --allow-read --allow-run=mise,git --allow-env=CI,PRONTO_PROTO_BASELINE ($pronto | path join check-proto.ts) ."}).out
		outcomes: (_run & {args: "run-mise exec -- deno run \(#LintFlags) --config ($pronto | path join deno.json) --allow-read ($pronto | path join check-verification.ts) . --omnishell \(P._omnishell)"}).out
		mecha:    (_run & {args: "run-mise exec -- deno run \(#LintFlags) --config ($pronto | path join deno.json) --allow-read ($pronto | path join check-mecha.ts) ."}).out
		mechaCoverage: (_run & {args: "let mecha = \(P._mecha); let omnishell = \(P._omnishell); let z3 = (run-mise which z3 --tool github:Z3Prover/z3@z3-4.15.4 | str trim); with-env {MECHA_Z3_EXECUTABLE: $z3} { run-mise exec -- \(#DenoGate) test run --config ($mecha | path join packages machine-test deno.json) --lock ($mecha | path join packages machine-test deno.lock) $'--allow-run=($z3)' ($mecha | path join packages machine-test check.ts) . $omnishell @report/mecha-coverage.json --pronto $pronto }"}).out
		screenGuardBoundaries: (_run & {args: "let mecha = \(P._mecha); let omnishell = \(P._omnishell); let z3 = (run-mise which z3 --tool github:Z3Prover/z3@z3-4.15.4 | str trim); with-env {MECHA_Z3_EXECUTABLE: $z3} { run-mise exec -- \(#DenoGate) test run --config ($mecha | path join packages machine-test deno.json) --lock ($mecha | path join packages machine-test deno.lock) $'--allow-run=($z3)' ($mecha | path join packages machine-test app-guards.ts) . $pronto $omnishell @report/screen-guard-boundaries.json }"}).out
		let _reducerReport = [if P.hasReducers {
			"let reducer_report = (if ($env.MECHA_GENERATED_FUEL? | default '') == 'max' { [] } else { ['--reducer-report', '.pronto/development/mecha-coverage.json'] }); "
		}, "let reducer_report = []; "][0]
		mechaLocalCoverage: (_run & {args: "let mecha = \(P._mecha); let omnishell = \(P._omnishell); let z3 = (run-mise which z3 --tool github:Z3Prover/z3@z3-4.15.4 | str trim); \(_reducerReport)with-env {MECHA_Z3_EXECUTABLE: $z3} { run-mise exec -- \(#DenoGate) test run --config ($mecha | path join packages machine-test deno.json) --lock ($mecha | path join packages machine-test deno.lock) $'--allow-run=cue,($z3)' ($mecha | path join packages machine-test check-sql.ts) . $pronto $omnishell @report/mecha-local-coverage.json --offline ...$reducer_report }"}).out
		// Under the compute service's own pins, as it runs them: queries over
		// DuckDB, the cage's workers, the wasm.
		computations: (_run & {args: "if ('computations' | path exists) { run-mise exec -- \(#DenoGate) test test --config (\(P._mecha) | path join services compute deno.json) --permit-no-files --unstable-worker-options --allow-ffi --allow-sys=homedir computations }"}).out
		// Each module loaded as the service loads it at startup, so one it
		// would refuse fails here; the emitter appends the modules' paths.
		admit: (_run & {args: "run-mise exec -- deno run \(#LintFlags) --config (\(P._mecha) | path join services compute deno.json) --unstable-worker-options --allow-read --allow-env (\(P._mecha) | path join services compute admit.ts)"}).out
		// Each effect's handler admitted as the airlock admits it at startup,
		// against the manifest write emits beside it.
		admitEffects: (_run & {args: "run-mise exec -- deno run \(#LintFlags) --config (\(P._mecha) | path join services airlock deno.json) --unstable-worker-options --allow-read --allow-env (\(P._mecha) | path join services airlock admit.ts) .pronto/airlock/effects.json ."}).out
		effects:      (_run & {args: "run-mise exec -- deno run \(#LintFlags) --config ($pronto | path join deno.json) --allow-read --allow-env ($pronto | path join check-effects.ts) . --mecha \(P._mecha)"}).out
	}
	say: say: {
		...
		self: {version: "v\(#SaytVersion)", verbs?: [...string]}
		doctor: do:    "use tools.nu [run-mise]; run-mise exec -- cue version; run-mise exec -- deno --version; run-mise where github:bonisoft3/pronto"
		generate: rulemap: {
			...

			// An app that bootstraps its repository's root from pronto keeps that
			// project in pronto/, with the command that writes it; a pronto/
			// holding only an app's own rules has nothing to write.
			"auto-cue": cmds: [{use: "./tools.nu", do: "if ('pronto/generate_tool.cue' | path exists) { tools run-cue cmd generate ./pronto }"}]
			"pronto": {
				priority: 1
				// Joined rather than interpolated so evaluation errors in P.write
				// report their underlying failure directly.
				cmds: [{do: strings.Join(["if ('program.cue' | path exists) { ", P.write, " }"], "")}]
			}
		}
		build: do: "null"
	}
}
