package pronto

import (
	"encoding/json"
	"list"
	"strings"

	prontobuild "github.com/bonisoft3/pronto/builders:bayt"
	"github.com/bonisoft3/pronto/distribution"
	prontoloop "github.com/bonisoft3/pronto/loops:sayt"
)

// A command-line program: utilities whose control flow is a machine, as the
// server tiers write one (#Machine), and whose guards and reductions are the
// program's Rust rules. The host performs what the rules ask as rows and
// answers with one of these events (docs/cli.md).
#CliEvent: "start" | "stdin" | "entries" | "done" | "error" | "changed" | "data" | "tick" | "delta"

#CliApp: {
	name: =~"^[a-z][a-z0-9-]*$"
	utilities: [=~"^[a-z][a-z0-9]*$"]: {
		machine: #Machine & {setup: types: events: [#CliEvent]: {tier: "mecha", payload: {type: "object", fields: {}}}}
		// Whether the utility asks the host to watch directories, which links
		// libuv's event loop into the binary.
		watches: *false | bool
	}
	// Rows, as the server tiers declare them (#App's state): entities a
	// machine's declared effects write (#CliAction), and duckstreams whose
	// SQL — SQLite's dialect here — keeps a sink entity from them. A run's
	// memory holds them, so an entity is `tab`.
	state: {
		entities: [string]~(Name,_): #Entity & {name: Name, durability: "tab"}
		duckstreams: [string]~(Name,_): #DuckStreamSQL & {name: Name}
	}
	// The program's own checks beside the ones every CLI program runs.
	checks: [string]: {verb: "lint" | "test" | "integrate", cmds: [...string], note: string, priority?: int}
	// Explicit test entrypoints run under pronto's config and lock; empty falls back to `tests/`.
	tests: *[] | [...string]
}

// The column type SQLite stores each field type as; a type missing here is
// one the CLI tier does not hold yet.
_cliSqliteType: {
	string: "TEXT", text: "TEXT", timezone: "TEXT", uuid: "TEXT", date: "TEXT"
	int32: "INTEGER", int: "INTEGER", int64: "INTEGER", bigint: "INTEGER", bool: "INTEGER"
	double: "REAL"
}

// Where a rule finds pronto's scripts: the pinned release, or under
// mise.local.toml the monorepo's tree.
_cliPronto:    "(^mise where github:bonisoft3/pronto | str trim)"
_cliDenoFlags: "--config (\(_cliPronto) | path join deno.json) --lock (\(_cliPronto) | path join deno.lock) --frozen"
_cliRun: {
	script: string
	// No caret: a container stage runs it after `mise x --`.
	out: "deno run -A \(_cliDenoFlags) (\(_cliPronto) | path join cli/\(script)) ."
}

// What a CLI program emits: its charts, each machine as #Reducer flattens it,
// which the binary embeds and interprets (cli/core); the loop's .say.json;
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
	_then:        "; mise x -- "
	_build:       (_cliRun & {script: "build.ts"}).out
	_write:       (_cliRun & {script: "write.ts"}).out
	_testTargets: [if len(E.app.tests) > 0 {strings.Join(E.app.tests, " ")}, "tests/"][0]
	// Each entity's table by name, its live primary key, and the sinks, which
	// only their streams write.
	_pks: {for _, en in E.app.state.entities {(en.table): [for f in en.fields if f.pk && !f.retired {f.name}]}}
	_sinks: {for _, ds in E.app.state.duckstreams if E.app.state.entities[ds.sink] != _|_ {(E.app.state.entities[ds.sink].table): true}}
	// Each machine as #Reducer flattens it, its declared actions compiled to
	// the statements and refreshes the CLI's chart runs.
	_charts: {for n, u in E.app.utilities {
		let r = (#cliChart & {reducer: #ReducerArrows & {machine: u.machine}, pks: _pks}).out
		(n): {
			name:    r.name
			initial: r.initial
			fuel:    r.fuel
			if r.delays != _|_ {delays: r.delays}
			states: r.states
		}
	}}
	// The declared actions of every machine, each as one item.
	_declared: [for _, u in E.app.utilities if u.machine.setup.actions != _|_ for _, a in u.machine.setup.actions if (a & [...]) != _|_ for x in a {x & #CliAction}]
	// The state as the host's SQLite takes it, compiled here so the binary
	// carries no schema compiler: each entity's CREATE TABLE and seed rows,
	// each duckstream's sink table, key (the sink's primary key) and query,
	// each entity's btree indexes,
	// and every statement a declared effect runs, the only ones the host will.
	if len(E.app.state.entities) > 0 {
		_state: {
			tables: list.Concat([[for _, en in E.app.state.entities {
				let cols = [for f in en.fields if !f.retired {
					let head = "\"\(f.name)\" \(_cliSqliteType[f.type])"
					[
						if f.generated != _|_ {"\(head) GENERATED ALWAYS AS (\(f.generated)) STORED"},
						head + strings.Join([
							if f.required || f.pk {" NOT NULL"},
							if f.unique != _|_ if f.unique {" UNIQUE"},
							if f.default != _|_ {" DEFAULT (\(f.default))"},
							if f.ref != _|_ {" REFERENCES \((_cliQuote & {n: f.ref}).out)(\"id\") ON DELETE CASCADE"},
							if en.cel.checks[f.name] != _|_ {" CHECK (\(en.cel.checks[f.name]))"},
						], ""),
					][0]
				}]
				let pk = [for f in en.fields if f.pk && !f.retired {"\"\(f.name)\""}]
				let invariant = [if en.invariant != _|_ if en.invariant.check != _|_ {["CHECK (\(en.invariant.check))"]}, []][0]
				"CREATE TABLE \"\(en.table)\"(\(strings.Join(list.Concat([cols, ["PRIMARY KEY(\(strings.Join(pk, ", ")))"], invariant]), ", ")))"
			}], [for _, en in E.app.state.entities if en.indexes != _|_ for ix in en.indexes {
				"CREATE INDEX \"idx_\(en.table)_\(ix.on)\" ON \((_cliQuote & {n: en.table}).out)(\(ix.on))"
			}], [for _, en in E.app.state.entities for row in en.seed {
				"INSERT INTO \((_cliQuote & {n: en.table}).out)(\(strings.Join([for k, _ in row {(_cliQuote & {n: k}).out}], ", "))) VALUES(\(strings.Join([for _, v in row {(#cliValue & {"v": v}).out}], ", ")))"
			}]])
			streams: {for n, ds in E.app.state.duckstreams {
				(n): {
					let S = E.app.state.entities[ds.sink]
					sink: S.table
					key: [for f in S.fields if f.pk && !f.retired {f.name}]
					sql: ds.sql
				}
			}}
			effects: [for sql, _ in {for x in _declared for r in (#cliActionRows & {action: x, pks: _pks}).out if r.effect != _|_ {(r.effect): true}} {sql}]
		}
	}
	// Every entity names a primary key: an upsert conflicts on it and a
	// stream's sink is keyed by it.
	_keyed: [for n, en in E.app.state.entities {
		[if len([for f in en.fields if f.pk && !f.retired {f}]) > 0 {true}, "entity \(n) names no live primary key"][0] & true
	}]
	// What SQLite holds as declared: a cel holds once write.ts has derived its
	// CHECK in SQLite's dialect (program_cel.cue). The names the host keeps its
	// scratch under are refused.
	_held: list.Concat([[for n, en in E.app.state.entities {
		[if !strings.HasPrefix(en.table, "pronto_") {true}, "entity \(n)'s table \(en.table) takes a name the host reserves (pronto_*)"][0] & true
	}], [for n, en in E.app.state.entities for f in en.fields if !f.retired {
		[if _cliSqliteType[f.type] != _|_ {true}, "entity \(n)'s field \(f.name) is a \(f.type), which the CLI tier's rows do not carry"][0] & true
	}], [for n, en in E.app.state.entities for f in en.fields if f.cel != _|_ if en.cel.checks[f.name] == _|_ {
		"entity \(n)'s field \(f.name) declares cel with no derived CHECK: run generate" & true
	}], [for n, en in E.app.state.entities if en.indexes != _|_ for ix in en.indexes if ix.using != "btree" {
		"entity \(n)'s index on \(ix.on) is \(ix.using), which SQLite has none of" & true
	}], [for n, en in E.app.state.entities if en.invariant != _|_ if en.invariant.check == _|_ {
		"entity \(n)'s invariant has no derived CHECK: run generate" & true
	}]])
	// A stream reads and writes entities the program declares, and is
	// recomputed whenever a machine refreshes it: always current where it is
	// read, so hot, without the windows a cold pipeline's operators keep.
	_streamed: list.Concat([[for n, ds in E.app.state.duckstreams for e in list.Concat([ds.sources, [ds.sink]]) {
		[if E.app.state.entities[e] != _|_ {true}, "duckstream \(n) names \(e), which is no entity"][0] & true
	}], [for n, ds in E.app.state.duckstreams if ds.tempo == "cold" {
		"duckstream \(n) is cold, and a CLI stream is recomputed where it is read" & true
	}], [for n, ds in E.app.state.duckstreams if ds.operators != _|_ {
		"duckstream \(n) declares operators, which the CLI tier's SQLite does not run" & true
	}]])
	// A declared effect writes an entity no stream sinks into, and a raise
	// refreshes a declared stream.
	_targets: list.Concat([[for x in _declared if x.effect != _|_ for e in [if (x.effect & [...]) != _|_ {x.effect}, [x.effect]][0] {
		[if _pks[e.table] != _|_ {true}, "an effect writes \(e.table), which is no entity's table"][0] & true
	}], [for x in _declared if x.effect != _|_ for e in [if (x.effect & [...]) != _|_ {x.effect}, [x.effect]][0] if _sinks[e.table] != _|_ {
		"an effect writes \(e.table), which its stream alone writes" & true
	}], [for x in _declared if x.raise != _|_ for r in [if (x.raise & [...]) != _|_ {x.raise}, [x.raise]][0] {
		[if E.app.state.duckstreams[r.stream] != _|_ {true}, "a raise refreshes \(r.stream), which is no duckstream"][0] & true
	}]])
	_test:        "deno test -A \(_cliDenoFlags) \(_testTargets)"
	_release:     "use tools.nu [run-mise]; let pronto = (run-mise where github:bonisoft3/pronto | str trim); run-mise exec -- deno run -A --config ($pronto | path join deno.json) --lock ($pronto | path join deno.lock) --frozen ($pronto | path join cli/build.ts) . --all --package"

	loop: prontoloop.#Loop & {
		meta: app: E.app.name
		surface: {
			// argv-shaped, for an editor's tasks and sayt's test builtin; build
			// is the `do` below, which replaces its builtin.
			buildCmd: "./saytw build"
			testCmd:  [if len(E._checks.test) == 0 {"./saytw test"}, "deno test -A tests/"][0]
			verbs: {
				pronto: {verb: "generate", cmds: [E._write], note: "writes what program.cue emits"}
				release: {
					verb:     "release"
					platform: "github"
					cmds:     [E._release]
					publish:  ["use semver.nu [tag-on-head]; let tag = (tag-on-head); if ($tag | is-empty) { error make {msg: \"no release tag on HEAD to push\"} }; git push origin $tag"]
					note:     "builds every platform's release archive, tags, and pushes to trigger mirror release"
				}
			}
			checks: E.app.checks
			sayYaml: say: {
				self: version: "v\(distribution.#SaytVersion)"
				build: do: E._build
				if len(E._checks.test) == 0 {
					test: do: E._test
				}
				release: {
					platform: "github"
					rulemap: builtin: null
				}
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
			testCmd:      strings.Join(list.Concat([[E._test], E._checks.test]), E._then)
			integrateCmd: [if len(E._checks.integrate) > 0 {strings.Join(E._checks.integrate, E._then)}, "true"][0]
		}
	}

	files: {
		".pronto/charts.json": {
			format: "text"
			text: json.Indent(json.Marshal({
				name:    E.app.name
				watches: [for _, u in E.app.utilities if u.watches {true}] != []
				if E._state != _|_ {state: E._state}
				charts: E._charts
				// Each machine's configuration, for checking the interpreter against XState.
				configs: {for n, u in E.app.utilities {(n): u.machine.config}}
			}), "", "  ") + "\n"
		}
		".pronto/charts.min.json": {
			format: "text"
			text: json.Marshal({
				if E._state != _|_ {state: E._state}
				charts: E._charts
			})
		}
		".say.json": {format: "json", data: E.loop.surface.sayYaml}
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
		// Shim for release.nu (sayt's release verb); packaging runs via cli/build.ts --package.
		".goreleaser.yaml": {
			format: "yaml"
			data:   {version: 2, project_name: E.app.name, dist: "dist/goreleaser", builds: [{builder: "zig", skip: true}], release: {disable: true}, changelog: {disable: true}}
		}
		".github/workflows/cd.yml": {
			format: "yaml"
			text: """
				# Build and publish \(E.app.name) release archives across all target platforms.
				#
				# Inert in the monorepo; copybara moves this to .github/workflows/cd.yml
				# in the mirror, where plain `v*` tags trigger a GitHub Release.

				name: cd

				on:
				  push:
				    tags:
				      - 'v*'
				  workflow_dispatch:

				permissions:
				  contents: write

				concurrency:
				  group: cd
				  cancel-in-progress: false

				jobs:
				  release:
				    runs-on: ubuntu-24.04
				    steps:
				      - uses: actions/checkout@v7
				      - uses: bonisoft3/sayt/.github/actions/sayt/install@v\(distribution.#SaytVersion)
				        with:
				          version: v\(distribution.#SaytVersion)
				      - run: sayt setup
				        working-directory: .
				      - run: sayt lint
				        working-directory: .
				      - run: sayt release --snapshot
				        working-directory: .
				      - run: sayt test
				        working-directory: .
				      - uses: actions/upload-artifact@v4
				        with:
				          name: release-assets
				          path: dist/release/*
				          if-no-files-found: error
				  verify-windows:
				    needs: release
				    runs-on: windows-latest
				    steps:
				      - uses: actions/download-artifact@v4
				        with:
				          name: release-assets
				          path: dist/release
				      - shell: pwsh
				        run: |
				          Expand-Archive -Path "dist/release/\(E.app.name)-windows-x64.zip" -DestinationPath "dist/windows-x64" -Force
				          '{"charts":{},"cases":[]}' | ./dist/windows-x64/\(E.app.name).exe pronto-conformance
				          if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
				  publish:
				    needs: [release, verify-windows]
				    if: startsWith(github.ref, 'refs/tags/')
				    runs-on: ubuntu-24.04
				    steps:
				      - uses: actions/download-artifact@v4
				        with:
				          name: release-assets
				          path: dist/release
				      - uses: softprops/action-gh-release@v2
				        with:
				          files: dist/release/*
				          generate_release_notes: true
				"""
		}
	}
	// The checkout's own, as mise.local.toml is: under MONOREPO_COMPOSE_MODE,
	// the service that copies pronto's trees into the toolchain image.
	let up = strings.Repeat("../", len(strings.Split(E.build.meta.dir, "/"))+1)
	checkout: "monorepo/service.yaml": {
		format: "yaml"
		data: include: ["\(up).bayt/compose.pronto-sources.yaml"]
	}
}
