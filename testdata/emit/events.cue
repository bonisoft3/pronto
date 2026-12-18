// A program that declares meta.events, and the same program without it: the
// door's /e, Vector, the lake writer and the lake's database are the first's
// alone, in compose, in the docker appliance and in the migrate step.
package emit

import (
	"encoding/base64"
	"list"
	"regexp"
	"strings"

	pronto "github.com/bonisoft3/pronto"
	mecha "github.com/bonisoft3/pronto/clusters:mecha"
)

_eventsMeta: {
	name:        "emit"
	description: "an app that measures itself"
	ir: sha256: ""
	targets: ["docker"]
	clocks: []
	decisions: {}
	tests: {}
}
_eventful: pronto.#App & {
	state:        _code.state
	capabilities: _code.capabilities & {auth: {required: false, service: "/auth"}}
	surface:      _code.surface
	meta:         _eventsMeta & {events: {}}
}
_eventless: pronto.#App & {
	state:        _code.state
	capabilities: _code.capabilities
	surface:      _code.surface
	meta:         _eventsMeta
}

_eventfulTerminal: (pronto.#DefaultTerminal & {code: _eventful}).out
_eventfulCluster:  (pronto.#DefaultCluster & {code: _eventful, statics: []}).out
_eventfulLoop:     (pronto.#DefaultLoop & {code: _eventful, terminal: _eventfulTerminal, cluster: _eventfulCluster}).out
_eventfulBuild:    (pronto.#DefaultBuild & {code: _eventful, loop: _eventfulLoop, cluster: _eventfulCluster, terminal: _eventfulTerminal}).out
_eventfulEmit: pronto.#emit & {
	code:     _eventful
	cluster:  _eventfulCluster
	terminal: _eventfulTerminal
	loop:     _eventfulLoop
	build:    _eventfulBuild
}
_eventfulFiles: _eventfulEmit.files
_eventfulTargets: _eventfulBuild.project.targets
_eventfulDoor:    _eventfulFiles[".pronto/docker/Caddyfile"].text

_eventlessTerminal: (pronto.#DefaultTerminal & {code: _eventless}).out
_eventlessCluster:  (pronto.#DefaultCluster & {code: _eventless, statics: []}).out
_eventlessLoop:     (pronto.#DefaultLoop & {code: _eventless, terminal: _eventlessTerminal, cluster: _eventlessCluster}).out
_eventlessBuild:    (pronto.#DefaultBuild & {code: _eventless, loop: _eventlessLoop, cluster: _eventlessCluster, terminal: _eventlessTerminal}).out
_eventlessFiles: (pronto.#emit & {
	code:     _eventless
	cluster:  _eventlessCluster
	terminal: _eventlessTerminal
	loop:     _eventlessLoop
	build:    _eventlessBuild
}).files
_eventlessTargets: _eventlessBuild.project.targets
_eventlessDoor:    _eventlessFiles[".pronto/docker/Caddyfile"].text

// Vector, pinned, holding a config whose source is the decoder pronto renders
// from events/shape.ts, and whose sink is the writer.
eventsVector:     _eventfulTargets.vector.dockerfile.from.name & "timberio/vector:0.62.0-debian@sha256:6266b1d35c844918ff1c48ea2ec4f57c2b0664c46f3e17fc2418d5dda1692068"
_vectorConfig:    _eventfulTargets.vector.dockerfile.epilogue[0]
eventsVectorPath: strings.Contains(_vectorConfig, "path: /e\n") & true
eventsVectorVrl:  strings.Contains(_vectorConfig, "a batch holds at most 100 events") & true
eventsVectorSink: strings.Contains(_vectorConfig, "uri: http://lake:8700/batch\n") & true
// A host launch runs the pinned Vector on the same config, listening and
// sending on loopback, and refuses loudly where mise pins none.
_vectorHost:         _eventfulTargets.vector.entrypoint.do
_vectorHostConfig:   "\(base64.Decode(null, regexp.FindSubmatch("'([A-Za-z0-9+/=]+)' \\| decode base64", _vectorHost)[1]))"
eventsHostListen:    strings.Contains(_vectorHostConfig, "address: \"127.0.0.1:8686\"\n") & true
eventsHostSink:      strings.Contains(_vectorHostConfig, "uri: http://127.0.0.1:8700/batch\n") & true
eventsHostVrl:       strings.Contains(_vectorHostConfig, "a batch holds at most 100 events") & true
eventsHostUnpinned:  strings.Contains(_vectorHost, "mise pins no Vector for this platform") & true
eventsHostExec:      strings.Contains(_vectorHost, "exec $vector --config") & true
// The launch aggregate waits on both, so a launch that answers is one whose
// /e lands: without, `up --wait launch` returned with neither started.
eventsLaunchVector: _eventfulTargets.launch.entrypoint.after.vector & "healthy"
eventsLaunchLake:   _eventfulTargets.launch.entrypoint.after.lake & "healthy"
// A check that reads the lake: the catalog as the database's own role, and
// the writer's data, read-only, where its catalog names the files.
_eventfulBuild: checks: "lake-probe": {srcs: [], cmds: ["true"], note: "reads the lake", lake: true}
_lakeProbe:                _eventfulTargets["check-lake-probe"]
eventsCheckVolume:         _lakeProbe.compose.volumes_from & ["emit-lake:ro"]
eventsCheckCatalog:        _lakeProbe.compose.environment.LAKE_CATALOG & "postgresql://${POSTGRES_USER:-postgres}:${POSTGRES_PASSWORD:-postgres}@database:5432/lake"
eventsCheckData:           _lakeProbe.compose.environment.LAKE_DATA & "/lake/data"
eventsCheckExtensions:     _lakeProbe.compose.environment.LAKE_EXTENSIONS & "/app/extensions"
eventsCheckHostExtensions: strings.Contains(_lakeProbe.entrypoint.do, "$env.LAKE_EXTENSIONS = (($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir) | path join 'lake-extensions'); ") & true
eventsCheckHostData:       strings.HasPrefix(_lakeProbe.entrypoint.do, "$env.LAKE_DATA = (($env.BAYT_LOCAL_WORK_DIR? | default $nu.temp-dir) | path join 'lake-data'); ") & true
eventsCheckHostCatalog:    _lakeProbe.entrypoint.env.LAKE_CATALOG & ["postgresql://${POSTGRES_USER:-postgres}:${POSTGRES_PASSWORD:-postgres}@", {peer: "database", port: "pg"}, "/lake"]

// The writer, on mecha's image, its data on a volume and its catalog the
// lake database beside the app's.
eventsLake: _eventfulTargets.lake.dockerfile.from.name & "libraries_mecha-lake-image"
eventsLakeInclude: [for path in _eventfulEmit.checkout["monorepo/service.yaml"].data.include if strings.HasSuffix(path, "/compose.lake-image.yaml") {path}] & [string]
if mecha.published.lake != _|_ {
	eventsLakePin: _eventfulTargets.lake.compose.build.additional_contexts["libraries_mecha-lake-image"] & "${MONOREPO_COMPOSE_MODE:-docker-image://\(mecha.published.lake)}${MONOREPO_COMPOSE_MODE:+:libraries_mecha-lake-image}"
}
eventsLakeEnv: _eventfulTargets.lake.compose.environment & {
	LAKE_CATALOG:          "postgresql://lake@database:5432/lake"
	PGPASSWORD:            "${LAKE_PASSWORD:-dev-lake-password}"
	LAKE_DATA:             "/lake/data"
	LAKE_MAINTAIN_EVERY:   "300"
	LAKE_RETAIN_SNAPSHOTS: "86400"
}
eventsLakeVolume: _eventfulTargets.lake.compose.volumes & ["/lake/data", "/app/extensions"]
eventsLakeWaits:  [for k, _ in _eventfulTargets.lake.compose.depends_on {k}] & ["emit-database", "emit-migrate"]
eventsDatabase:   strings.Contains(_eventfulCluster.state.reconcile.databases, "CREATE DATABASE lake OWNER lake") & true
eventsMigrateKey: _eventfulTargets.migrate.compose.environment.LAKE_PASSWORD & "${LAKE_PASSWORD:-dev-lake-password}"
// No password rides in a URI the writer is handed.
eventsNoUriPassword: strings.Contains(_applianceOverlay, "postgresql://lake:") & false

// The door: /e bounded at 64 KB and dialed under its own hop's bound.
eventsRoute:   strings.Contains(_eventfulDoor, "  handle_errors 413 {\n    respond 413 {\n      close\n    }\n  }\n  handle /e {\n    @encoded header Content-Encoding *\n    respond @encoded 415 {\n      close\n    }\n    request_body {\n      max_size 65536\n    }\n    reverse_proxy {$PRONTO_UPSTREAM_EVENTS:vector:8686} {\n      header_up dapr-app-id vector\n      header_up X-Forwarded-For {client_ip}\n      import bounded-events\n") & true
eventsBound:   strings.Contains(_eventfulDoor, "(bounded-events) {\n") & true
// Behind k8s's Gateway the door forwarded the Gateway's address, and every
// reader shared one /e rate limit: it believes a trusted proxy's header, and
// only the rightmost address none wrote.
eventsTrust: strings.Contains(_eventfulDoor, "  servers {\n    trusted_proxies static {$PRONTO_TRUSTED_PROXIES:127.0.0.1/32 ::1/128}\n    trusted_proxies_strict\n  }\n") & true
eventsUpstream: _eventfulTargets.caddy.compose.environment.PRONTO_UPSTREAM_EVENTS & "vector:8686"

// The docker appliance runs both as processes.
_eventfulAppliance: _eventfulTargets["release-docker"].dockerfile
_applianceEpilogue: strings.Join(_eventfulAppliance.epilogue, "\n")
eventsAppliance:    list.Contains(_eventfulAppliance.cmd, "vector") & true
_applianceOverlay:  [for l in _eventfulAppliance.preamble if strings.HasPrefix(l, "COPY <<'APPLIANCE'") {l}][0]
eventsApplianceLake: strings.Contains(_applianceOverlay, "LAKE_CATALOG=${PRONTO_LAKE_CATALOG}") & true
eventsApplianceLakeDefault: strings.Contains(_applianceEpilogue, "PRONTO_LAKE_CATALOG=\"postgresql://lake@database:${DATABASE_PG_PORT}/lake\"") & true
eventsNoUriPasswordEpilogue: strings.Contains(_applianceEpilogue, "postgresql://lake:") & false
// The appliance named /var/lib/lake and made it nowhere, so a container
// without a volume there had no data directory for the lake to flush to.
eventsApplianceLakeDir: strings.Contains(_applianceOverlay, "mkdir -p /var/lib/lake && exec lake-deno run") & true
// Rill runs in no appliance: a process the overlay names and the base file
// does not has no command, so it exits at once and, ending on exit, takes the
// appliance down with it.
eventsApplianceNoRill: strings.Contains(_applianceOverlay, "\n  rill:") & false

// Undeclared, none of it.
eventlessTargets:   [for n in ["vector", "lake"] if _eventlessTargets[n] != _|_ {n}] & []
eventlessRoute:     strings.Contains(_eventlessDoor, "handle /e {") & false
eventlessBound:     strings.Contains(_eventlessDoor, "bounded-events") & false
eventlessErrors:    strings.Contains(_eventlessDoor, "handle_errors") & false
eventlessDatabase:  (_eventlessCluster.state.reconcile.databases == _|_) & true
eventlessAppliance: list.Contains(_eventlessTargets["release-docker"].dockerfile.cmd, "vector") & false
eventlessUpstream:  (_eventlessTargets.caddy.compose.environment.PRONTO_UPSTREAM_EVENTS == _|_) & true
