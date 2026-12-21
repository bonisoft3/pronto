package emit

import (
	bayt "github.com/bonisoft3/bayt/core:bayt"
	pronto "github.com/bonisoft3/pronto"
)

_leaves: pronto.#TestLeaves & {
	tests: {
		reducer: {
			env:   ["BATTERY_REPORT_DIR"]
			files: ["tests/reducer.ts"]
			srcs:  ["tests/shared.ts", ".pronto/verification/reducer/**"]
			do:    "nu probe.nu reducer"
			note:  "reducer"
		}
		sql: {
			seeded: false
			args:   false
			env:    ["MISE_ENV", "BATTERY_REPORT_DIR"]
			srcs:   ["sql/**", "tests/shared.ts"]
			do:     "nu probe.nu sql"
			note:   "sql"
		}
	}
}
_leafRender: bayt.#render & {
	project: {
		name:     "leaves"
		dir:      "."
		activate: ""
		targets: {
			for name, target in _leaves.targets if name != "test" {
				(name): target
			}
			"test-sql": outs: globs: ["sql.out"]
		}
	}
	depManifests: {}
}
