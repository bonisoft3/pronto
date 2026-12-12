package emit

import (
	"list"
	"strings"

	pronto "bonisoft.org/plugins/pronto"
)

_quietFiles: (pronto.#emit & {
	code:     _code
	cluster:  _cluster
	terminal: _terminal
	loop:     _loop
	build:    (pronto.#DefaultBuild & {code: _code, loop: _loop, cluster: _cluster, terminal: _terminal}).out
}).files
_pipeline: ".pronto/docker/conduit-pipeline.yaml"

quietRunsNoFeed:          list.Contains([for t, _ in _cluster.surface.targets {t}], "conduit") & false
quietEmitsNoPipeline:     list.Contains([for f, _ in _quietFiles {f}], _pipeline) & false
scheduledRunsNoFeed:      list.Contains([for t, _ in _scheduledCluster.surface.targets {t}], "conduit") & false
scheduledEmitsNoPipeline: list.Contains([for f, _ in _scheduledFiles {f}], _pipeline) & false

// A consumer names the request behind a row by the marker preceding it; a
// table left unmarked would read as part of the transaction before it.
_quietPub:            _quietFiles[".pronto/database/migrations/008_publication.sql"].text
_drainedPub:          strings.Split(_drainedFiles[".pronto/database/migrations/008_publication.sql"].text, "-- Electric")
quietMarksNothing:    (strings.Contains(_quietPub, "txn_trace") || strings.Contains(_quietPub, "mark_txn")) & false
drainMarkerPublished: strings.Contains(_drainedPub[0], "ALTER PUBLICATION emit_cdc ADD TABLE mecha.txn_trace;") & true
drainMarkerNotSynced: strings.Contains(_drainedPub[1], "txn_trace") & false
drainMarksEveryTable: [for t in ["profile", "app_user"] {
	strings.Contains(_drainedPub[0], "CREATE OR REPLACE TRIGGER mark_txn BEFORE INSERT OR UPDATE OR DELETE ON \(t)\n  FOR EACH STATEMENT EXECUTE FUNCTION mecha.mark_txn();")
}] & [true, true]
