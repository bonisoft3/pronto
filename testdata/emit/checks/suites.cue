package emit

import (
	bayt "github.com/bonisoft3/bayt/core:bayt"
	pronto "github.com/bonisoft3/pronto"
)

_batteries: {
	screen:  pronto.#ScreenBattery
	machine: pronto.#MachineBattery
	custom:  pronto.#Battery & {configs: ["tests deno.json"]}
}

_testSuites: pronto.#TestSuites & {
	tests: {
		reducer: {
			env:   ["BATTERY_REPORT_DIR"]
			srcs:  [{private: "tests/reducer.ts"}, "tests/shared.ts", ".pronto/verification/reducer/**", for f in (pronto.#ScreenBattery & {code: _code}).srcs {f}]
			do:    "nu probe.nu reducer"
			note:  "reducer"
		}
		server: {
			verb: "integrate"
			env:  ["PORT"]
			srcs: ["tests/server.ts"]
			do:   "nu probe.nu server"
			note: "standalone integration"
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
_suiteRender: bayt.#render & {
	project: {
		name:     "suites"
		dir:      "."
		activate: ""
		targets: {
			for name, target in _testSuites.targets if name != "test" {
				(name): target
			}
			"test-sql": outs: globs: ["sql.out"]
		}
	}
	depManifests: {}
}

terminalBatteryOptions: [for name in ["machines", "battery"] {
	len(_terminal.surface.checks[name].unit.env) & 0
}]

sqlBatteryWithoutMachines: [for c in [
	{durability: "live", scope: "private", expected: true},
	{durability: "offline", scope: "public", expected: true},
	{durability: "server", scope: "private", expected: false},
	{durability: "live", scope: "internal", expected: false},
] {
	(pronto.#SqlBattery & {code: state: {
		mecha: reducers: {}
		entities: Note: {durability: c.durability, access: scope: c.scope}
	}}).out & c.expected
}]
