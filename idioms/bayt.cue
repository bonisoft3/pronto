// The build graph is authored in program.cue (the build seat) and
// emitted under .pronto/bayt/, which bayt generate reads and validates
// through bayt.#render. This file redeclares only the escape-hatch
// seams.
package idioms

import (
	mecha "github.com/bonisoft3/pronto/clusters:mecha"
	omnishell "github.com/bonisoft3/pronto/terminals:omnishell"
	prontoloop "github.com/bonisoft3/pronto/loops:sayt"
)

_baytProject: ".pronto/bayt"

// Escape hatches: none (ir.html) — the default runtime,
// redeclared unchanged. A program whose ir declares a hatch
// unifies its overrides right here (add a cluster target,
// modify one, null to drop one; extend the terminal).
cluster:  mecha.#Cluster
terminal: omnishell.#Terminal
loop:     prontoloop.#Loop
