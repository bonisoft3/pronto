// A program with one external effect, and the cluster it feeds: the airlock
// placed where the emitted manifest, binding and handler sit, Graphile's
// schema and the ledger among the database's steps, the networks around the
// airlock declared in a file every closure and the root include, and its
// daprd allowed the bindings API alone.
package emit

import (
	"list"
	"strings"
	pronto "github.com/bonisoft3/pronto"
)

_effecting: _code & {
	state: {
		entities: Payment: {
			table:      "payment"
			durability: "server"
			fields: [
				{name: "id", type: "uuid", pk: true},
				{name: "status", type: "text"},
				{name: "total", type: "int"},
			]
		}
		mecha: rows: PaymentMachine: {
			name:    "PaymentMachine"
			entity:  "Payment"
			field:   "status"
			initial: "pending"
			states: {
				pending: on: pay: "charging"
				charging: invoke: {src: "charge", onDone: "settled", onError: "failed"}
				settled: type: "final"
				failed: type:  "final"
			}
		}
		effects: charge: {
			ensures: "never throws on sink faults": "thrown == ''"
			input: {amount: "NEW.total"}
			sink: {origin: "https://api.acquirer.example", idempotent: true}
			note: "the acquirer deduplicates on Idempotency-Key"
		}
	}
}

_effectingTerminal: (pronto.#DefaultTerminal & {code: _effecting}).out
_effectingCluster: (pronto.#DefaultCluster & {code: _effecting, statics: []}).out
_effectingLoop: (pronto.#DefaultLoop & {code: _effecting, terminal: _effectingTerminal, cluster: _effectingCluster}).out
_effectingBuild: (pronto.#DefaultBuild & {code: _effecting, loop: _effectingLoop, cluster: _effectingCluster, terminal: _effectingTerminal}).out
_effectingFiles: (pronto.#emit & {
	code:     _effecting
	cluster:  _effectingCluster
	terminal: _effectingTerminal
	loop:     _effectingLoop
	build:    _effectingBuild
}).files
_effectingTargets: _effectingBuild.project.targets

// Nothing pokes the airlock: its worker hears a guard's enqueue at the commit.
effectPlaced: [for n in ["airlock", "airlock-mesh", "airlock-clock"] if _effectingTargets[n] != _|_ {n}] & ["airlock", "airlock-mesh"]
// An effect is woken by the ticker: the clock and ticker are placed, the
// schedule table rides inside the airlock's step (below), and the wake
// reaches the airlock alone, there being no change feed to wake.
effectWakes:    [for n in ["ticker", "clock"] if _effectingTargets[n] != _|_ {n}] & ["ticker", "clock"]
effectWakeUrls: _effectingTargets.ticker.compose.environment.WAKE_URLS & "http://airlock:9997/healthz"
// The cluster reads what the emitter writes, where the emitter writes it.
effectManifest: _effectingTargets.airlock.dockerfile.copy[0] & {srcs: [".pronto/airlock/effects.json"], dst: "/airlock/effects.json"}
effectManifestEmitted: (_effectingFiles[".pronto/airlock/effects.json"].data.effects.charge.handler) & "effects/charge.js"
effectConfigured: _effectingTargets.airlock.dockerfile.copy[1] & {srcs: ["config.json"], dst: "/airlock/config.json"}
effectHandler: _effectingTargets.airlock.dockerfile.copy[2] & {srcs: ["effects/charge.js"], dst: "/airlock/effects/charge.js"}
// The daprd's endpoints are rendered from config.json at its start, never
// emitted.
effectBinding: [for c in _effectingTargets["airlock-mesh"].dockerfile.copy if c.dst == "/airlock/config.json" {c.srcs}] & [["config.json"]]
effectBindingUnemitted: [for f, _ in _effectingFiles if f =~ "^services/airlock/dapr/" {f}] & []
// The program's sink is every deployment's, in each one's whole
// section: the dev deployment and the one production deployment of the
// default target.
effectConfig: _effectingFiles["config.json"].data & {
	deployments: {
		dev: {tier: "dev", target: "compose", effects: charge: origin: "https://api.acquirer.example"}
		docker: {tier: "production", target: "docker", effects: charge: origin: "https://api.acquirer.example"}
	}
}
effectConfigWhole: [for k, _ in _effectingFiles["config.json"].data {k}] & ["deployments"]
effectAllowlist: [for c in _effectingTargets["airlock-mesh"].dockerfile.copy if c.dst == "/dapr/config.yaml" {c.srcs}] & [["/app/airlock/dapr.yaml"]]
effectImage: _effectingTargets.airlock.dockerfile.from.name & "libraries_mecha-airlock-image"
effectSteps: [for c in _effectingTargets.database.dockerfile.copy if c.from.name != _|_ {c.dst}] & ["/docker-entrypoint-initdb.d/899_role_passwords.sh", "/docker-entrypoint-initdb.d/011_graphile_worker.sql", "/docker-entrypoint-initdb.d/012_airlock.sql", "/docker-entrypoint-initdb.d/013_airlock_job_key.sql"]
// Neither the airlock nor its daprd stands on the default network, where
// every other service is; the daprd goes out on a network of its own.
effectAirlockWalled: (_effectingTargets.airlock.compose.networks.default == _|_) & true
effectMeshWalled:    (_effectingTargets["airlock-mesh"].compose.networks.default == _|_) & true
effectMeshOut:       (_effectingTargets["airlock-mesh"].compose.networks["airlock-egress"] != _|_) & true
effectNetworks: _effectingFiles["compose.networks.yaml"].data.networks & {airlock: internal: true, "airlock-out": internal: true, "airlock-wake": internal: true, "airlock-egress": {}}
effectIncluded: _effectingBuild.project.compose.includes & ["monorepo/${MONOREPO_COMPOSE_MODE:-docker-image}.yaml", "compose.networks.yaml"]
effectRootIncludes: list.Contains(_effectingFiles["compose.yaml"].data.include, {path: "compose.networks.yaml"}) & true
// lint admits each handler as the airlock does, against the manifest above.
_admitEffects: _effectingLoop.surface.checks.admitEffects
admitEffectsLints: _admitEffects.verb & "lint"
admitEffectsManifest: strings.HasSuffix(_admitEffects.cmds[0], "admit.ts) .pronto/airlock/effects.json .") & true
admitEffectsUnderPins: strings.Contains(_admitEffects.cmds[0], "services airlock deno.json") & true

effectBatteryOptions: len(_effectingLoop.surface.checks.effects.unit.env) & 0

// A root JSON sweep also imports lint's changing proto baseline into every host check.
nativeMachineInputs: [for globs in [_effectingTargets["check-mecha-native"].srcs.globs, _effectingTargets.integrate.cmd.builtin.srcs.globs] {
	shared:  list.Contains(globs, ".pronto/check-inputs.json") & true
	charts:  list.Contains(globs, ".pronto/verification/**") & true
	history: list.Contains(globs, ".pronto/*.json") & false
}]
