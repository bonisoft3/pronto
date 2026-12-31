package pronto

import (
	"list"
	"strings"

	bayt "github.com/bonisoft3/bayt/core:bayt"
	stack "github.com/bonisoft3/bayt/stacks/sayt"
	"github.com/bonisoft3/pronto/distribution"
)

#DenoGate: distribution.#DenoGate

// A check that runs code of a platform tree runs it under that tree's own
// config and lock, found where mise puts the tree as the command runs
// (docs/monorepo.md#commands-find-the-platform-with-mise-where): the
// checkout's tree under mise.local.toml, the pinned release in a mirror. The
// binding is `$<tree>`. A loop check is a sayt rule, with tools.nu on its
// include path; a check beside the stack runs under `mise x`, with mise on
// PATH and the config already trusted.
#Platform: {
	let P = self
	tree:  "pronto" | "omnishell" | "mecha"
	rule:  "use tools.nu [run-mise]; let \(P.tree) = (run-mise where github:bonisoft3/\(P.tree) | str trim)"
	check: "let \(P.tree) = (^mise where github:bonisoft3/\(P.tree) | str trim)"
	...
}

// Tests that consume compiled artifacts and never inspect the CUE program.
// Keep new runtime inputs shared unless a rule declares them private.
#CompiledUnit: {
	deps: false
	exclude: ["**/*.cue", ".pronto/facts/**", ".pronto/flags-release"]
	...
}

#ScreenBattery: (#Platform & {tree: "omnishell"}) & {
	// Linkedom opens the files of the mounted routes, not the browser entry.
	code?: _
	if code != _|_ {
		let files = {for name, screen in code.surface.screens {
			for file in list.Concat([
				[screen.files.html, screen.files.css],
				code._screenShared[name], screen.files.handlers, screen.files.adapters,
				[if screen.files.renderers != _|_ for r in screen.files.renderers {r}],
			]) if !strings.HasPrefix(file, "/omnishell/components/") {(file): true}
		}}
		srcs: [".pronto/shell/**", "messages/**", for file in list.SortStrings([for f, _ in files {f}]) {file}]
	}
	flags: "--config ($omnishell | path join test deno.json) --lock ($omnishell | path join test deno.lock) --frozen"
	warm: {
		tree:   "omnishell"
		config: "test/deno.json"
		lock:   "test/deno.lock"
		...
	}
}

let _platformURL = "str replace --all '\\' '/' | str trim --left --char '/' | str replace --all ' ' '%20' | prepend 'file:///' | append"
let _externalImports = "path join | open | get imports | transpose k v | where {|r| $r.v !~ '^\\.' } | transpose --header-row --as-record"

// Cross-tree environment for checks that reach more than one platform tree at
// once: maps each installed tree by its `mise where` path at execution time
// and holds external specifiers against the app's `tests/deno.lock`.
#Platforms: {
	rule:  "use tools.nu [run-mise]; let pronto = (run-mise where github:bonisoft3/pronto | str trim); let omnishell = (run-mise where github:bonisoft3/omnishell | str trim); let mecha = (run-mise where github:bonisoft3/mecha | str trim)"
	check: "let pronto = (^mise where github:bonisoft3/pronto | str trim); let omnishell = (^mise where github:bonisoft3/omnishell | str trim); let mecha = (^mise where github:bonisoft3/mecha | str trim)"
	flags: "--no-config --import-map ([([$pronto deno.json] | \(_externalImports)) ([$mecha services compute deno.json] | \(_externalImports)) {'@bonisoft3/pronto/': ($pronto | \(_platformURL) '/' | str join) '@bonisoft3/omnishell/': ($omnishell | \(_platformURL) '/' | str join) '@bonisoft3/mecha/': ($mecha | \(_platformURL) '/' | str join) '@mecha/compute/': ($mecha | \(_platformURL) '/services/compute/' | str join) '@mecha/client/types': ($mecha | \(_platformURL) '/services/compute/portable-contract.ts' | str join)}] | into record | {imports: $in} | to json --raw | url encode | prepend 'data:application/json,' | str join) --lock tests/deno.lock --frozen"
}

// Configs are Nushell path expressions. Their order determines which
// mapping wins when multiple configs declare the same external import.
#Battery: {
	rule:     #Platforms.rule
	check:    #Platforms.check
	configs!: [...string]
	let _maps = strings.Join([for c in configs {"([\(c)] | \(_externalImports))"}], " ")
	imports: "([\(_maps) {'@bonisoft3/pronto/': ($pronto | \(_platformURL) '/' | str join) '@bonisoft3/omnishell/': ($omnishell | \(_platformURL) '/' | str join) '@bonisoft3/mecha/': ($mecha | \(_platformURL) '/' | str join) '@mecha/compute/': ($mecha | \(_platformURL) '/services/compute/' | str join) '@mecha/client/types': ($mecha | \(_platformURL) '/services/compute/portable-contract.ts' | str join) '@mecha/incremental-views': ($mecha | \(_platformURL) '/packages/incremental-views/runtime.ts' | str join) '@mecha/postgrest-js': ($mecha | \(_platformURL) '/packages/postgrest-js/src/index.ts' | str join)}] | into record | {imports: $in} | to json --raw | url encode | prepend 'data:application/json,' | str join)"
	flags:   "--no-config --import-map \(imports) --lock tests/deno.lock --frozen"
}

#MachineBattery: #Battery & {
	configs: ["$mecha packages machine-test deno.json", "$omnishell test deno.json"]
}

// The outer test gate orders generation. A dependency on :generate here
// would fold the entire program back into each suite's fingerprint.
#TestSuites: {
	let L = self
	checks:  {...}
	targets: {...}
	tests: [=~"^[a-z][a-z0-9-]*$"]: {
		verb:   *"test" | "integrate"
		srcs!:  [...(string | {private: string})]
		if verb == "integrate" {srcs: [...string]}
		env:    *[] | [...string]
		args:   *true | bool
		seeded: *true | bool
		do!:    string
		note!:  string
	}
	// The gate can skip before any suite runs. It needs the union of their inputs.
	let inputs = {for _, t in L.tests if t.verb == "test" for key in t.env {(key): true}}
	if len(inputs) > 0 {
		targets: test: {
			srcs: {env: list.SortStrings([for key, _ in inputs {key}]), ...}
			...
		}
	}
	// Compose runs the suite rules inside integrate-action. Host runs them
	// after its stack verdict, so only the individual suite keys apply there.
	let integrationInputs = {for _, t in L.tests if t.verb == "integrate" for key in t.env {(key): true}}
	if len(integrationInputs) > 0 {
		targets: "integrate-action": {
			cmd: builtin: srcs: env: list.SortStrings([for key, _ in integrationInputs {key}])
			...
		}
	}
	for name, t in L.tests {
		let private = [for f in t.srcs if f.private != _|_ {f.private}]
		let suiteTarget = "\(t.verb)-\(name)"

		// An explicit seed takes precedence over the per-commit CI fallback.
		let seed = [if t.seeded {"if ($env.BATTERY_SEED? | default '') != '' { hide-env -i GITHUB_SHA }; "}, ""][0]

		// Nu keeps -- in a wrapped command. Consume it before spreading
		// selectors as values so they cannot trigger the adapter's flags.
		let forward = [if t.args {" ...$args"}, ""][0]
		checks: (name): {
			verb: t.verb
			if t.verb == "integrate" {use: stack.#Modules.task}
			if t.verb == "test" {unit: {
				target: suiteTarget
				if len(private) > 0 {files: private}
				seeded: t.seeded
				env:    t.env
			}}
			let load = [if t.verb == "test" {"use bayt-task.nu; "}, ""][0]
			cmds: ["\(load)def --wrapped run-suite [delimiter, ...args] { \(seed)bayt-task \(suiteTarget)\(forward) }; run-suite --"]
			note: t.note
			...
		}
		targets: (suiteTarget): bayt.cache.test & {
			taskfile: {}
			deps:     []
			srcs: {
				globs: [".mise.toml", "mise.lock", "[m]ise.local.toml", for f in t.srcs {[if f.private != _|_ {f.private}, f][0]}]
				env: [
					if t.seeded {"BATTERY_SEED"},
					if t.seeded {"GITHUB_SHA"},
					for key in t.env {key},
				]
				...
			}
			cmd: builtin: {
				shell: "nu"
				if t.args {
					do: "\(t.do) ...($env.SAYT_TASK_ARGS? | default '[]' | from json)"
				}
				if !t.args {do: t.do}
				...
			}
			...
		}
	}
}
