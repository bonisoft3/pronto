// A program with privacy whose release migrates restates the telemetry SQL in
// its migrate step, also where the app extends the cluster it is given, as
// Snapcards does: spelled as a bare conditional field, the reconcile read as
// incomplete there, and the migrate step's epilogue failed to evaluate.
package emit

import (
	"strings"

	pronto "github.com/bonisoft3/pronto"
)

_consenting: _code & {
	meta: ads: buy: google: {id: "AW-123", hosts: ["shop.example"]}
	meta: privacy: policy: {url: "https://shop.example/privacy", version: "1"}
	state: migrations: "01_profile_nick": _migration
}
_consentingCluster: (pronto.#DefaultCluster & {code: _consenting, statics: []}).out
_consentingCluster: surface: targets: sidecar: {
	cmd: "builtin": null
	activate: ""
	entrypoint: {shell: "nu", do: "sleep 1"}
	dockerfile: from: name: "alpine:3.22"
}

telemetryReconciled: len([for l in _consentingCluster.surface.targets.migrate.dockerfile.epilogue if strings.HasPrefix(l, "COPY <<'RECONCILE' /pgroll/telemetry.sql\n") {l}]) & 1
