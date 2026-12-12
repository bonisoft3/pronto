// This tree's module in the monorepo and in its mirror. The releases under
// `deps` are what the mirror resolves from the Central Registry; in the
// monorepo local-module.cue replaces each with the checkout's tree.
module: "github.com/bonisoft3/pronto@v1"

language: {
	version: "v0.18.0"
}

source: {
	kind: "git"
}

// The adapters import one sibling each — terminals/omnishell.cue, clusters/
// mecha.cue, loops/sayt.cue — and emit.cue imports bayt's build vocabulary.
// The mirror resolves all four from the Central Registry. `cue mod publish`
// refuses an untidy module, and `cue mod tidy` writes this block by fetching
// the registry — a write the publish would then refuse as an unclean tree.
// Stating it here keeps the mirror publishable from a pure copy, and the
// `cue mod tidy --check` the mirror's cd.yml runs before publishing is what
// fails when one of these versions falls behind.
deps: {
	"github.com/bonisoft3/bayt@v0": {
		v:       "v0.81.0"
		default: true
	}
	"github.com/bonisoft3/mecha@v0": {
		v:       "v0.57.0"
		default: true
	}
	"github.com/bonisoft3/omnishell@v0": {
		v:       "v0.57.0"
		default: true
	}
	"github.com/bonisoft3/sayt@v0": {
		v:       "v0.51.1"
		default: true
	}
}
