// The Rill project an app that keeps events gets, and mecha's service that
// runs it: the lake attached read-only, reached on the host's loopback in a
// launch and by no route of the door (Review Focus 5). Funnels add their
// models and a canvas; an app without events has none of it.
package emit

import (
	"list"
	"strings"

	pronto "bonisoft.org/plugins/pronto"
)

rillFiles: list.SortStrings([for p, _ in _eventfulFiles if p =~ "^[.]pronto/rill/" {p}]) & [
	".pronto/rill/connectors/lake.yaml",
	".pronto/rill/dashboards/events.yaml",
	".pronto/rill/metrics/events.yaml",
	".pronto/rill/models/events_dedup.sql",
	".pronto/rill/rill.yaml",
]
rillProject: _eventfulFiles[".pronto/rill/rill.yaml"].data & {compiler: "rillv1", olap_connector: "lake"}
// Rill serves a model's metrics from cache until the model refreshes, so the
// models refresh on a schedule, in development as well.
rillRefresh: _eventfulFiles[".pronto/rill/rill.yaml"].data.models.refresh & {cron: "* * * * *", run_in_dev: true}

// Rill's own DuckDB, the lake attached read-only, and only the extensions the
// image baked loaded: none is fetched. LAKE_CATALOG is DuckLake's metadata
// path, so rill@cloudflare's local catalog file attaches as compose's Postgres.
_rillLake:          _eventfulFiles[".pronto/rill/connectors/lake.yaml"].data
rillLakeDriver:     _rillLake.driver & "duckdb"
rillLakeAttach:     strings.Contains(_rillLake.init_sql, "ATTACH 'ducklake:{{ .env.LAKE_CATALOG }}' AS lake (DATA_PATH '{{ .env.LAKE_DATA }}', READ_ONLY);") & true
rillLakeNoInstall:  strings.HasPrefix(_rillLake.init_sql, "SET autoinstall_known_extensions = false;\nSET autoload_known_extensions = false;\n") & true
rillLakeLoads:      strings.Contains(_rillLake.init_sql, "LOAD ducklake;\nLOAD postgres_scanner;\nLOAD aws;\nLOAD azure;\n") & true
rillLakeNoExternal: (_rillLake.attach == _|_) & true

rillEventsMetrics: _eventfulFiles[".pronto/rill/metrics/events.yaml"].data & {
	type:       "metrics_view"
	model:      "events_dedup"
	timeseries: "at"
	dimensions: [{name: "name", column: "name"}, {name: "type", column: "type"}, {name: "path", expression: "properties->>'path'"}]
	measures:   [{name: "events", expression: "count(*)"}, {name: "actors", expression: "count(DISTINCT anonymous_id)"}]
}
rillEventsExplore: _eventfulFiles[".pronto/rill/dashboards/events.yaml"].data & {type: "explore", metrics_view: "events"}

// One funnel widget per declared funnel, its stages in the funnel's order,
// each a step's ordinal and event: two steps on one event are two stages.
rillFunnelFiles: list.SortStrings([for p, _ in _funnelFiles if p =~ "^[.]pronto/rill/(metrics|dashboards)/" {p}]) & [
	".pronto/rill/dashboards/events.yaml",
	".pronto/rill/dashboards/funnels.yaml",
	".pronto/rill/metrics/events.yaml",
	".pronto/rill/metrics/funnel_decks.yaml",
	".pronto/rill/metrics/funnel_signup.yaml",
	".pronto/rill/metrics/funnel_signup_person.yaml",
]
rillFunnelMetrics: _funnelFiles[".pronto/rill/metrics/funnel_signup.yaml"].data & {
	type:       "metrics_view"
	model:      "funnel_signup"
	dimensions: [{name: "stage", column: "stage"}, {name: "event", column: "event"}]
	measures:   [{name: "entrants", expression: "sum(entrants)"}]
}
_rillCanvas:      _funnelFiles[".pronto/rill/dashboards/funnels.yaml"].data
rillCanvasType:   _rillCanvas.type & "canvas"
rillCanvasCharts: [for r in _rillCanvas.rows for i in r.items {i.funnel_chart.metrics_view}] & ["funnel_signup", "funnel_signup_person", "funnel_decks"]
rillCanvasStages: _rillCanvas.rows[0].items[0].funnel_chart & {
	stage: {field: "stage", sort: ["1. page:/", "2. cards.open", "3. intent.signup"]}
	measure: field: "entrants"
}
rillCanvasRepeated: _rillCanvas.rows[2].items[0].funnel_chart.stage.sort & ["1. cards.open", "2. cards.open"]

// The service: Rill pinned by digest, the extensions its DuckDB loads baked
// from checksummed downloads, on the internal network with the writer's data
// read-only, published on loopback, and in the launch the aggregate waits on.
_rill:           _eventfulTargets.rill
rillImage:       _rill.dockerfile.from.name & "rilldata/rill:v0.92.1@sha256:4a9b7c8729ab9fa4fff640c4023739d31690e2b77323b48dfbe95b018983afc6"
rillExtensions:  [for a in _rill.dockerfile.add {a.url}] & [for n in ["ducklake", "postgres_scanner", "aws", "azure"] {"https://extensions.duckdb.org/v1.5.5/linux_amd64/\(n).duckdb_extension.gz"}]
rillChecksummed: [for a in _rill.dockerfile.add if a.checksum =~ "^sha256:[0-9a-f]{64}$" {true}] & [true, true, true, true]
rillPublish:     _rill.expose.http & {port: 9009, publish: true, address: "127.0.0.1"}
rillVolume:      _rill.compose.volumes_from & ["emit-lake:ro"]
rillEnv: _rill.compose.environment & {
	LAKE_CATALOG: "postgres:postgresql://lake_reader@database:5432/lake"
	PGPASSWORD:   "${LAKE_READER_PASSWORD:-dev-lake-reader-password}"
	LAKE_DATA:    "/lake/data"
}
// The reader's role may SELECT what the writer creates, and nothing else.
rillReaderKey:     _eventfulTargets.migrate.compose.environment.LAKE_READER_PASSWORD & "${LAKE_READER_PASSWORD:-dev-lake-reader-password}"
_lakeSql:          _eventfulCluster.state.reconcile.databases
rillReaderRole:    strings.Contains(_lakeSql, "SELECT 'CREATE ROLE lake_reader LOGIN' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'lake_reader')\n\\gexec\n") & true
rillReaderGrants:  strings.Contains(_lakeSql, "\\connect lake\nSET lock_timeout = '5s';\nSET statement_timeout = '60s';\nGRANT USAGE ON SCHEMA public TO lake_reader;\nGRANT SELECT ON ALL TABLES IN SCHEMA public TO lake_reader;\nALTER DEFAULT PRIVILEGES FOR ROLE lake IN SCHEMA public GRANT SELECT ON TABLES TO lake_reader;") & true
rillReaderNoWrite: strings.Contains(_lakeSql, "INSERT") & false
rillWaits:       [for k, _ in _rill.compose.depends_on {k}] & ["emit-lake"]
rillHealth:      _rill.healthcheck & {port: 9009, path: "/v1/health"}
rillContainer:   _rill.entrypoint.host & false
// The project is the target's source: a CI image carries it, and a change to
// it rebuilds the image.
rillSrcs: [for g in _rill.srcs.globs {g}] & [".pronto/rill/**"]
rillLaunch:      _eventfulTargets.launch.compose.depends_on["emit-rill"].condition & "service_healthy"
rillHostLaunch:  (_eventfulTargets.launch.entrypoint.after.rill == _|_) & true
rillNoDoorRoute: strings.Contains(_eventfulDoor, "rill") & false

// Undeclared, no project and no service.
rillEventless: [for p, _ in _eventlessFiles if p =~ "^[.]pronto/rill/" {p}] & []
rillNoTarget:  (_eventlessTargets.rill == _|_) & true

// On cloudflare the events land in Parquet on R2, which no compose lake
// holds: `sayt rill@cloudflare` copies them into a local DuckLake and runs the
// same Rill over it (bundle/rill-cloudflare.ts), under the release's Worker
// name. An app releasing nowhere on cloudflare has no such verb.
_edgeEventful: pronto.#App & {
	state:        _code.state
	capabilities: _code.capabilities & {auth: {required: false, service: "/auth"}}
	surface:      _code.surface
	meta: {
		for k, v in _eventsMeta if k != "targets" {(k): v}
		events: {}
		targets: ["cloudflare"]
	}
}
_edgeEventfulSay:  (pronto.#DefaultLoop & {code: _edgeEventful, terminal: _eventfulTerminal, cluster: _eventfulCluster}).out.surface.sayYaml.say
rillEdgeVerb:      _edgeEventfulSay.self.verbs & ["rill"]
_rillEdgeRule:     _edgeEventfulSay.rill.rulemap.cloudflare
rillEdgePlatform:  _rillEdgeRule.platform & "cloudflare"
rillEdgeCommand:   strings.Contains(_rillEdgeRule.cmds[0].do, "($pronto | path join bundle rill-cloudflare.ts) . --mecha (run-mise where github:bonisoft3/mecha | str trim) ...(if ('SAY_RILL_ARGS_NAME' in $env) { ['--name' $env.SAY_RILL_ARGS_NAME] } else { [\"--name\" \"emit\"] })") & true
rillEdgeNone:      (_eventfulLoop.surface.sayYaml.say.rill == _|_) & (_eventfulLoop.surface.sayYaml.say.self.verbs == _|_) & true
