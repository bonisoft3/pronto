// A program that declares privacy and runs a server: the framework's telemetry
// step beside the blob claims, and no step for the same program without privacy.
package emit

import (
	"list"
	pronto "github.com/bonisoft3/pronto"
)

_telemetric: _effecting & {
	meta: {
		ads: buy: google: {id: "AW-123", hosts: ["shop.example"]}
		privacy:   {consent: "bar", policy: {url: "https://shop.example/privacy", version: "1"}}
	}
}

_telemetricTerminal: (pronto.#DefaultTerminal & {code: _telemetric}).out
_telemetricCluster:  (pronto.#DefaultCluster & {code: _telemetric, statics: []}).out
_telemetricLoop:     (pronto.#DefaultLoop & {code: _telemetric, terminal: _telemetricTerminal, cluster: _telemetricCluster}).out
_telemetricBuild:    (pronto.#DefaultBuild & {code: _telemetric, loop: _telemetricLoop, cluster: _telemetricCluster, terminal: _telemetricTerminal}).out
_telemetricFiles: (pronto.#emit & {
	code:     _telemetric
	cluster:  _telemetricCluster
	terminal: _telemetricTerminal
	loop:     _telemetricLoop
	build:    _telemetricBuild
}).files

telemetrySql:       _telemetricFiles["services/database/migrations/804_telemetry.sql"].format & "sql"
telemetryAbsent:    (_effectingFiles["services/database/migrations/804_telemetry.sql"] == _|_) & true
telemetryStepped:   list.Contains(_telemetricBuild.project.targets.database.dockerfile.copy[0].srcs, "services/database/migrations/804_telemetry.sql") & true
telemetryUnstepped: list.Contains(_effectingTargets.database.dockerfile.copy[0].srcs, "services/database/migrations/804_telemetry.sql") & false
