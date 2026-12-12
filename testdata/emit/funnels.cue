// A program that declares meta.funnels beside meta.events: each funnel is a
// Rill model over the deduplicated events, which an app with events alone
// has too. funnels_test.ts runs these files in DuckDB.
package emit

import (
	"strings"

	pronto "bonisoft.org/plugins/pronto"
)

_funnelSteps: [
	{event: "page:/"},
	{event: "cards.open", where: "properties->>'deck' = 'starter'"},
	{event: "intent.signup"},
]
_funnelful: pronto.#App & {
	state:        _code.state
	capabilities: _eventful.capabilities
	surface:      _code.surface
	meta: _eventsMeta & {
		events: {}
		funnels: {
			signup:        {steps: _funnelSteps, window: "1 hours"}
			signup_person: {steps: _funnelSteps, window: "1 hours", by: "user_id"}
			// One event at two steps, told apart by `where`.
			decks: {steps: [{event: "cards.open", where: "properties->>'deck' = 'starter'"}, {event: "cards.open", where: "properties->>'deck' = 'pro'"}], window: "1 hours"}
		}
	}
}

_funnelfulTerminal: (pronto.#DefaultTerminal & {code: _funnelful}).out
_funnelfulCluster:  (pronto.#DefaultCluster & {code: _funnelful, statics: []}).out
_funnelfulLoop:     (pronto.#DefaultLoop & {code: _funnelful, terminal: _funnelfulTerminal, cluster: _funnelfulCluster}).out
_funnelfulBuild:    (pronto.#DefaultBuild & {code: _funnelful, loop: _funnelfulLoop, cluster: _funnelfulCluster, terminal: _funnelfulTerminal}).out
_funnelFiles: (pronto.#emit & {
	code:     _funnelful
	cluster:  _funnelfulCluster
	terminal: _funnelfulTerminal
	loop:     _funnelfulLoop
	build:    _funnelfulBuild
}).files

funnelModels: [for p, _ in _funnelFiles if p =~ "^[.]pronto/rill/models/" {p}] & [".pronto/rill/models/events_dedup.sql", ".pronto/rill/models/funnel_signup.sql", ".pronto/rill/models/funnel_signup_person.sql", ".pronto/rill/models/funnel_decks.sql"]

funnelDedup: _funnelFiles[".pronto/rill/models/events_dedup.sql"].text & """
	SELECT * FROM lake.events
	QUALIFY row_number() OVER (PARTITION BY message_id ORDER BY received_at) = 1

	"""

funnelSignup: _funnelFiles[".pronto/rill/models/funnel_signup.sql"].text & """
	WITH
	  step1 AS (SELECT anonymous_id AS actor, "at" FROM events_dedup WHERE anonymous_id IS NOT NULL AND type = 'page' AND name = '/'),
	  step2 AS (SELECT anonymous_id AS actor, "at" FROM events_dedup WHERE anonymous_id IS NOT NULL AND type = 'track' AND name = 'cards.open' AND (properties->>'deck' = 'starter')),
	  step3 AS (SELECT anonymous_id AS actor, "at" FROM events_dedup WHERE anonymous_id IS NOT NULL AND type = 'track' AND name = 'intent.signup'),
	  reached1 AS (SELECT actor, "at" AS start, "at" FROM step1),
	  reached2 AS (SELECT r.actor, r.start, min(s."at") AS "at" FROM reached1 r JOIN step2 s ON s.actor = r.actor AND s."at" > r."at" AND s."at" <= r.start + INTERVAL '1 hours' GROUP BY r.actor, r.start),
	  reached3 AS (SELECT r.actor, r.start, min(s."at") AS "at" FROM reached2 r JOIN step3 s ON s.actor = r.actor AND s."at" > r."at" AND s."at" <= r.start + INTERVAL '1 hours' GROUP BY r.actor, r.start)
	SELECT 1 AS step, '1. page:/' AS stage, 'page:/' AS event, count(DISTINCT actor) AS entrants FROM reached1
	UNION ALL SELECT 2, '2. cards.open', 'cards.open', count(DISTINCT actor) FROM reached2
	UNION ALL SELECT 3, '3. intent.signup', 'intent.signup', count(DISTINCT actor) FROM reached3
	ORDER BY step

	"""

funnelPerson: strings.Contains(_funnelFiles[".pronto/rill/models/funnel_signup_person.sql"].text, "step1 AS (SELECT user_id AS actor, \"at\" FROM events_dedup WHERE user_id IS NOT NULL AND type = 'page' AND name = '/')") & true

// Undeclared, no funnel models: the events program above declares no funnels.
funnellessModels: [for p, _ in _eventfulFiles if p =~ "^[.]pronto/rill/models/" {p}] & [".pronto/rill/models/events_dedup.sql"]

// A funnel is two steps or more, over a window of at least one minute, hour
// or day, and a `where` is one fragment, never a second statement. A zero
// window and a page with no path compiled and matched nothing past step one.
funnelOneStepRefused:   ((pronto.#Funnel & {steps: [{event: "page:/"}], window: "1 days"}).steps == _|_) & true
funnelWindowRefused:    ((pronto.#Funnel & {steps: _funnelSteps, window: "1 week"}).window == _|_) & true
funnelStatementRefused: ((pronto.#Funnel & {steps: [{event: "page:/"}, {event: "x.y", where: "true; DROP TABLE events"}], window: "1 days"}).steps == _|_) & true
funnelZeroWindowRefused: ((pronto.#Funnel & {steps: _funnelSteps, window: "0 hours"}).window == _|_) & true
funnelPathlessRefused:   ((pronto.#Funnel & {steps: [{event: "page:/"}, {event: "page:"}], window: "1 days"}).steps == _|_) & true
