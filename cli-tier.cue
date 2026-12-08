package pronto

import (
	"encoding/json"
	"list"
	"strings"

	prontobuild "github.com/bonisoft3/pronto/builders:bayt"
	prontoloop "github.com/bonisoft3/pronto/loops:sayt"
)

// A command-line program: utilities whose control flow is a machine, as the
// server tiers write one (#Machine), and whose guards and reductions are the
// program's Rust rules. The host performs what the rules ask as rows and
// answers with one of these events (docs/cli.md).
#CliEvent: "start" | "stdin" | "entries" | "done" | "error" | "changed" | "data" | "tick"

#CliApp: {
	name: =~"^[a-z][a-z0-9-]*$"
	utilities: [=~"^[a-z][a-z0-9]*$"]: {
		machine: #Machine & {setup: types: events: [#CliEvent]: {tier: "mecha", payload: {type: "object", fields: {}}}}
		// Whether the utility asks the host to watch directories, which links
		// libuv's event loop into the binary.
		watches: *false | bool
	}
	// The program's own checks beside the ones every CLI program runs.
	checks: [string]: {verb: "lint" | "test" | "integrate", cmds: [...string], note: string, priority?: int}
}

// Where a rule finds pronto's scripts: the pinned release, or under
// mise.local.toml the monorepo's tree.
_cliPronto: "(^mise where github:bonisoft3/pronto | str trim)"
_cliRun: {
	script: string
	// No caret: a container stage runs it after `mise x --`.
	out: "deno run -A (\(_cliPronto) | path join cli/\(script)) ."
}

// What a CLI program emits: its charts, each machine as #Reducer flattens it,
// which the binary embeds and interprets (cli/core); the loop's .say.yaml;
// and the build graph (#CliBuild) as bayt.json, which bayt.cue points bayt
// at. cli/write.ts writes them, projecting the verbs as write.ts does a web
// program's.
#cliEmit: {
	let E = self
	app: #CliApp
	_pkg: strings.Replace(E.app.name, "-", "_", -1)

	// A stage's RUN: the program's checks for its verb, in order.
	_checks: {for verb in ["test", "integrate"] {
		(verb): [for _, c in E.app.checks if c.verb == verb for d in c.cmds {d}]
	}}
	// A stage runs its command under `mise x --`, which reaches only the first
	// of several: each after it takes its own.
	_then:  "; mise x -- "
	_build: (_cliRun & {script: "build.ts"}).out
	_write: (_cliRun & {script: "write.ts"}).out

	loop: prontoloop.#Loop & {
		meta: app: E.app.name
		surface: {
			// argv-shaped, for an editor's tasks and sayt's test builtin; build
			// is the `do` below, which replaces its builtin.
			buildCmd: "./saytw build"
			testCmd:  "deno test -A tests/"
			verbs: pronto: {verb: "generate", cmds: [E._write], note: "writes what program.cue emits"}
			checks: E.app.checks
			sayYaml: say: {
				build: do: E._build
				// After the writer, whose bayt.json it renders.
				generate: rulemap: "auto-bayt": {priority: 2, cmds: [{do: "auto-bayt", use: "./auto-bayt.nu"}]}
			}
		}
	}
	build: prontobuild.#CliBuild & {
		meta: {
			app:          E.app.name
			generateCmd:  E._write
			buildCmd:     E._build
			testCmd:      strings.Join(list.Concat([[E.loop.surface.testCmd], E._checks.test]), E._then)
			integrateCmd: [if len(E._checks.integrate) > 0 {strings.Join(E._checks.integrate, E._then)}, "true"][0]
		}
	}

	files: {
		".pronto/charts.json": {
			format: "text"
			text: json.Indent(json.Marshal({
				watches: [for _, u in E.app.utilities if u.watches {true}] != []
				charts: {for n, u in E.app.utilities {
					let r = (#Reducer & {machine: u.machine}).out
					(n): {
						name: r.name
						initial: r.initial
						fuel: r.fuel
						if r.delays != _|_ {delays: r.delays}
						states: r.states
					}
				}}
				// Each machine's configuration, for checking the interpreter against XState.
				configs: {for n, u in E.app.utilities {(n): u.machine.config}}
			}), "", "  ") + "\n"
		}
		".pronto/charts.min.json": {
			format: "text"
			text: json.Marshal({
				charts: {for n, u in E.app.utilities {
					let r = (#Reducer & {machine: u.machine}).out
					(n): {
						name: r.name
						initial: r.initial
						fuel: r.fuel
						if r.delays != _|_ {delays: r.delays}
						states: r.states
					}
				}}
			})
		}
		".say.yaml": {format: "yaml", data: E.loop.surface.sayYaml}
		// What sayt's build and test builtins run.
		".vscode/tasks.json": {format: "json", data: E.loop.surface.tasksJson}
		"bayt.json": {format: "json", data: E.build.project}
		"bayt.cue": {
			format: "cue"
			text: """
				// The build graph is the CLI program's (#CliBuild), emitted as
				// bayt.json, which bayt generate reads.
				package \(E._pkg)

				_baytJson: true

				"""
		}
		"compose.yaml": {
			format: "yaml"
			data: include: [{path: "./.bayt/compose.yaml"}]
		}
		"monorepo/docker-image.yaml": {format: "yaml", data: {}}
	}
	// The checkout's own, as mise.local.toml is: under MONOREPO_COMPOSE_MODE,
	// the service that copies pronto's trees into the toolchain image.
	let up = strings.Repeat("../", len(strings.Split(E.build.meta.dir, "/"))+1)
	checkout: "monorepo/service.yaml": {
		format: "yaml"
		data: include: ["\(up).bayt/compose.pronto-sources.yaml"]
	}
}
