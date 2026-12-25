// plugins/pronto/bayt.cue — source-only bayt project for the pronto compiler.
//
// pronto ships no runtime image. It is a set of deno programs an app's verbs
// invoke from the app's own directory, so what this project exists to give is
// `plugins_pronto:setup:srcs` — the way a cross-project consumer pulls the
// compiler into a build context — and a build stage whose RUN is a typecheck
// of the programs themselves, against the context that consumer receives.
// Mirrors how omnishell exposes `plugins_omnishell:build:srcs`.
package pronto

import (
	bayt "github.com/bonisoft3/bayt/core:bayt"
	deno "github.com/bonisoft3/bayt/stacks/deno"
	mise "github.com/bonisoft3/bayt/stacks/mise"
	sayt "github.com/bonisoft3/bayt/stacks/sayt"
)

_pronto: bayt.#project & {
	dir:      "plugins/pronto"
	activate: "mise x --"
	bake: cache: {
		type:     "registry"
		registry: "registry.depot.dev/${DEPOT_PROJECT_ID:-f5k5087x1b}"
		scope:    "pronto-bake-cache-v1"
	}

	targets: {
		// Public so a project that emits an app can COPY the compiler beside
		// it. deno.lock is a source here: the programs resolve their imports
		// against it, and a context without it resolves something else.
		"setup": sayt.setup & mise.install & {
			visibility: "public"
			srcs: globs: ["*.ts", "opa.toml", "rego-reach.cue", "mecha*.js", "effects/*.js", "scales/*.ts", "deno.json", "deno.lock"]
			dockerfile: bayt.nubox
		}
		"doctor": sayt.doctor & mise.doctor

		// The rulemap owns the success stamps. An outer stamp would also
		// suppress checkout checks and rules that inspect sibling apps.
		"test": sayt.test & mise.exec & {
			deps: []
			taskfile: incremental: false
			srcs: globs: ["**"]
			cmd: builtin: {shell: "exec", do: "nu -I ../sayt ../sayt/sayt.nu test"}
		}

		// Typecheck-only build, no emitted artifact: every consumer runs these
		// .ts files directly under deno, so the typecheck is what building
		// them means.
		"build": sayt.build & mise.exec & {
			srcs: globs: ["*.ts", "opa.toml", "mecha*.js", "scales/*.ts", "simulators/*.ts", "testdata/*.ts", "testdata/native-catalog/*.ts", "bundle/held-clock.ts", "drive/compile.ts", "lean/stream-verifier.ts", "deno.json", "deno.lock"]
			// Contract tests import the terminal parser, so its source closure must
			// resolve at the same sibling path in the image as in the checkout.
			deps: ["plugins_omnishell:build:srcs"]
			cmd: "builtin": (deno.#cmd & {
				shell: "sh"
				do:    "deno run --allow-read=. --allow-run check-build.ts"
			}).out
			dockerfile: from: ref: ":setup"
		}
	}
}

project: _pronto
