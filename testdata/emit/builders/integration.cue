package emit

import (
	"list"

	pronto "github.com/bonisoft3/pronto"
)

_batchedBuild: (pronto.#DefaultBuild & {code: _code, loop: _loop, cluster: _cluster, terminal: _terminal}).out & {
	checks: {
		first: {priority: 1, srcs: [], cmds: ["check-first"], note: "first"}
		second: {priority: 1, srcs: [], cmds: ["check-second"], note: "second"}
		last: {priority: 2, srcs: [], cmds: ["check-last"], note: "last"}
	}
}
_batchedEmission: pronto.#emit & {code: _code, loop: _loop, cluster: _cluster, terminal: _terminal, build: _batchedBuild}
_batchedRules: _batchedEmission.files[".say.json"].data.say.integrate.rulemap

integrationComposeOnly: list.SortStrings(_batchedEmission.composeRules) & ["pronto-integrate-1", "pronto-integrate-2", "replay", "visual"]
integrationPreservesPriority:  _batchedRules["pronto-integrate-1"].priority & 1
integrationGroupsSamePriority: _batchedRules["pronto-integrate-1"].cmds[0].do & =~"first' 'check-second'.*--target \\$targets$"
integrationKeepsLaterPriority: _batchedRules["pronto-integrate-2"].cmds[0].do & =~"last'.*--target \\$targets$"

mountedEventsWithoutGuardDeclarations: _loop.surface.checks.screenGuardBoundaries.verb & "test"
