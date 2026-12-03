// A program declaring one conversion to both destinations: the ensure reducer
// on the converting entity, one machine per destination over the Conversion
// row, the framework's handlers and the ads simulator its local stack runs; and
// the same program with Google alone, which emits nothing of Meta's.
package emit

import (
	"strings"
	pronto "github.com/bonisoft3/pronto"
)

_printPaid: {
	entity: "PrintOrder"
	when:   "NEW.status IN ('placed', 'placed_br')"
	key:    "NEW.id"
	person: "NEW.owner"
	email:  "NEW.email"
	value: {amount: "NEW.margin", currency: "'BRL'"}
	google: action: "555"
}
_converting: pronto.#App & _convertingApp & {meta: ads: buy: {
	google: {id: "AW-123", hosts: ["shop.example"], customer: "1234567890"}
	meta: pixel: "987654321"
	conversions: print_paid: _printPaid & {meta: event: "Purchase"}
}}
_convertingApp: _appUser & {
	meta: {
		name:        "converting"
		description: "a conversion to both destinations"
		ir: sha256: ""
		targets: ["docker"]
		clocks: []
		decisions: {}
		tests: {}
		privacy: policy: {url: "https://shop.example/privacy", version: "1"}
	}
	state: {
		entities: {
			PrintOrder: {
				table:      "print_order"
				durability: "server"
				fields: [
					{name: "id", type: "uuid", pk: true},
					{name: "status", type: "text"},
					{name: "owner", type: "text"},
					{name: "email", type: "text"},
					{name: "margin", type: "int64"},
				]
			}
			Conversion: {
				table:      "conversion"
				durability: "server"
				access: scope: "internal"
				fields:     pronto.#conversionFields
				uniques:    pronto.#conversionUniques
			}
		}
		mecha: rows: PrintOrderMachine: {
			entity:  "PrintOrder"
			field:   "status"
			initial: "pending"
			states: {
				pending: on: {place: "placed", place_br: "placed_br"}
				placed: on: {reopen: "pending", brazil: "placed_br"}
				placed_br: on: reopen: "pending"
			}
		}
	}
	capabilities: {hatches: {}, vendored: {}}
	surface: {
		screens: orders: {
			title:  "Orders"
			route:  "/"
			markup: "<main></main>"
			reads: [{table: "print_order", kind: "live", nested: false, lists: [], route: "whole", clauses: [], embeds: [], orders: []}]
			forms: []
			states: []
		}
		handlers: {}
		design: {
			colors: {primary: "#111111", secondary: "#555555", accent: "#0055aa", danger: "#aa0000", neutral: "#fafafa", surface: "#ffffff", border: "#dddddd", "surface-muted": "#efefef"}
			dark: {primary: "#f5f5f5", secondary: "#aaaaaa", accent: "#66aaff", danger: "#ff6666", neutral: "#111111", surface: "#1a1a1a", border: "#333333", "surface-muted": "#242424"}
			shell: nav: "topbar"
		}
		flows: {}
	}
}

_convertingTerminal: (pronto.#DefaultTerminal & {code: _converting}).out
_convertingCluster:  (pronto.#DefaultCluster & {code: _converting, statics: []}).out
_convertingLoop:     (pronto.#DefaultLoop & {code: _converting, terminal: _convertingTerminal, cluster: _convertingCluster}).out
_convertingBuild:    (pronto.#DefaultBuild & {code: _converting, loop: _convertingLoop, cluster: _convertingCluster, terminal: _convertingTerminal}).out
_convertingFiles: (pronto.#emit & {
	code:     _converting
	cluster:  _convertingCluster
	terminal: _convertingTerminal
	loop:     _convertingLoop
	build:    _convertingBuild
}).files
_convertingTargets: _convertingBuild.project.targets
_convertingMachines: _convertingFiles["services/database/migrations/010_machines.sql"].text
_convertingEffects:  _convertingFiles["services/airlock/effects.json"].data.effects

// Reaching the state inserts the row once: an existing (name, key) is never
// proposed, since the row machines' BEFORE INSERT triggers, which claim, run
// for a proposed row even where ON CONFLICT then discards it. A uuid key is
// compared and stored as text: uncast, every write of the order failed on
// uuid = text, whether or not `when` held. Its instant is machine_clock():
// replay refused an app whose reducer read now(). A row with no key, value,
// currency or person is not proposed: its insert failed the order's own
// write. Two writes of one (name, key) at once serialize on the key's lock, so
// the second sees the first's committed row and proposes nothing: without it
// the second write aborted at the ledger, losing the order's own change. The
// email is stored only as each destination's hash.
conversionEnsured: strings.Contains(_convertingMachines, """
	        PERFORM pg_advisory_xact_lock(hashtextextended('print_paid:' || (NEW.id)::text, 0)) WHERE (NEW.status IN ('placed', 'placed_br')) AND (NEW.id) IS NOT NULL AND (NEW.margin) IS NOT NULL AND ('BRL') IS NOT NULL AND (NEW.owner) IS NOT NULL;
	        INSERT INTO "conversion" ("id", "name", "key", "person", "email_google", "email_meta", "amount", "currency", "minor", "at") SELECT md5('print_paid:' || (NEW.id)::text)::uuid, 'print_paid', (NEW.id)::text, (NEW.owner)::text, (SELECT encode(sha256(convert_to(CASE WHEN split_part(n, '@', 2) IN ('gmail.com', 'googlemail.com') THEN nullif(replace(split_part(split_part(n, '@', 1), '+', 1), '.', ''), '') || '@' || split_part(n, '@', 2) ELSE n END, 'UTF8')), 'hex') FROM (SELECT (SELECT CASE WHEN n ~ '^[^@]+@[^@]+$' THEN n END FROM (SELECT lower(regexp_replace((NEW.email)::text, '^\\s+|\\s+$', '', 'g')) AS n) e) AS n) g WHERE n IS NOT NULL), (SELECT encode(sha256(convert_to(n, 'UTF8')), 'hex') FROM (SELECT (SELECT CASE WHEN n ~ '^[^@]+@[^@]+$' THEN n END FROM (SELECT lower(regexp_replace((NEW.email)::text, '^\\s+|\\s+$', '', 'g')) AS n) e) AS n) m WHERE n IS NOT NULL), NEW.margin, 'BRL', true, machine_clock() WHERE (NEW.status IN ('placed', 'placed_br')) AND (NEW.id) IS NOT NULL AND (NEW.margin) IS NOT NULL AND ('BRL') IS NOT NULL AND (NEW.owner) IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "conversion" WHERE "name" = 'print_paid' AND "key" = (NEW.id)::text) ON CONFLICT ("name", "key") DO NOTHING;
	""") & true
conversionReducer: strings.Contains(_convertingMachines, "AFTER INSERT OR UPDATE OR DELETE ON \"print_order\"") & true
// One machine per destination, each over its own status column.
conversionMachines: [for f in ["google_status", "meta_status"] if strings.Contains(_convertingMachines, "CREATE TRIGGER \"trg_conversion_\(f)_machine\"") {f}] & ["google_status", "meta_status"]
conversionGoogle: _convertingEffects["conversion-google-ads"] & {
	table: "conversion", field: "google_status", state: "sending", onDone: "sent", onError: "failed"
	idempotent: true, handler: "effects/conversion-google-ads.js", secrets: ["GOOGLE_DATA_MANAGER_KEY"], endowments: ["Crypto", "TextEncoder"]
	precondition: _consentAtSend
}
// Meta's handler hashes nothing: the reducer stored its hash.
conversionMeta: _convertingEffects["conversion-meta"] & {
	table: "conversion", field: "meta_status", idempotent: false, reentry: "repeat", attempts: 5
	credential: {header: "Authorization", scheme: "Bearer", secret: "META_CAPI_TOKEN"}
	precondition: _consentAtSend
}
conversionMetaEndowed: (_convertingEffects["conversion-meta"].endowments == _|_) & true
// Each deployment's sink is config.json's section; the manifest names none.
conversionUnbridged: (_convertingEffects["conversion-meta"].bridge == _|_) & true
// Consent is read once right before each send, by the airlock's host: the
// latest choice the server received, a grant only under the declared version.
// Frozen at the claim, a refusal arriving before the send was not honoured.
_consentAtSend: {
	sql:  "SELECT coalesce((SELECT c.advertising = 'granted' AND c.version = '1' FROM public.pronto_consent c WHERE c.owner = $1::jsonb ->> 'person' ORDER BY c.at DESC, c.id DESC LIMIT 1), false)"
	skip: "consent"
}
// No raw address reaches the outbox or the ledger: each destination's input
// carries its own hash.
conversionHashes: [for n in ["conversion-google-ads", "conversion-meta"] if strings.Contains(_convertingMachines, "VALUES ('\(n):' || NEW.\"id\"::text, '\(n)', jsonb_build_object('id', NEW.\"id\"), jsonb_build_object('email', NEW.\"email_\([if n == "conversion-meta" {"meta"}, "google"][0])\"") {n}] & ["conversion-google-ads", "conversion-meta"]
// The handlers are pronto's, written into the app where the airlock reads them.
conversionHandlers: [for n in ["conversion-google-ads", "conversion-meta"] if strings.Contains(_convertingFiles["effects/\(n).js"].text, "export async function issue") {n}] & ["conversion-google-ads", "conversion-meta"]
// The action and event of each conversion, by its name.
conversionAction: strings.Contains(_convertingMachines, "'action', CASE NEW.\"name\" WHEN 'print_paid' THEN '555' END") & true
conversionEvent:  strings.Contains(_convertingMachines, "'event', CASE NEW.\"name\" WHEN 'print_paid' THEN 'Purchase' END") & true
// Meta's event_time is the row's whole second, as Google's timestamp is:
// extract(epoch) alone rounded a half second up past it.
conversionTime: strings.Contains(_convertingMachines, "'time', floor(extract(epoch FROM NEW.\"at\"))::bigint") & true
// The local stack's sink: the simulator, a container hatch of pronto's, whose
// fixture key signs the airlock's Google token.
conversionSimulator: _convertingFiles[".pronto/simulators/ads.ts"].format & "js"
conversionHatch:     _convertingTargets["ads-simulator"].dockerfile.copy[0].srcs & [".pronto/simulators/ads.ts"]
conversionEndpoint:  _convertingFiles["config.json"].data.deployments.dev.effects."conversion-meta".url & =~"ads-simulator"
conversionVerifier:  _convertingTargets["ads-simulator"].compose.environment.ADS_SIMULATOR_PUBLIC_KEY & =~"^-----BEGIN PUBLIC KEY-----[A-Za-z0-9+/=]+-----END PUBLIC KEY-----$"
// The fixture key is compose's default alone, as a stand-in's secret's is;
// a release reads its own (conversions.integration.test.ts holds every
// release-facing output to that).
conversionKey: _convertingTargets.airlock.compose.environment.GOOGLE_DATA_MANAGER_KEY & =~"^\\$\\{GOOGLE_DATA_MANAGER_KEY:-\\{.*simulator@ads.invalid.*\\}\\}$"
conversionToken:     _convertingTargets.airlock.compose.environment.META_CAPI_TOKEN & "${META_CAPI_TOKEN:-simulator}"

_googleOnly: pronto.#App & _convertingApp & {meta: ads: buy: {
	google: {id: "AW-123", hosts: ["shop.example"], customer: "1234567890"}
	conversions: print_paid: _printPaid
}}
_googleOnlyTerminal: (pronto.#DefaultTerminal & {code: _googleOnly}).out
_googleOnlyCluster:  (pronto.#DefaultCluster & {code: _googleOnly, statics: []}).out
_googleOnlyLoop:     (pronto.#DefaultLoop & {code: _googleOnly, terminal: _googleOnlyTerminal, cluster: _googleOnlyCluster}).out
_googleOnlyBuild:    (pronto.#DefaultBuild & {code: _googleOnly, loop: _googleOnlyLoop, cluster: _googleOnlyCluster, terminal: _googleOnlyTerminal}).out
_googleOnlyFiles: (pronto.#emit & {
	code:     _googleOnly
	cluster:  _googleOnlyCluster
	terminal: _googleOnlyTerminal
	loop:     _googleOnlyLoop
	build:    _googleOnlyBuild
}).files

// Google alone: no Meta machine, effect, handler or token.
googleOnlyMachines: strings.Contains(_googleOnlyFiles["services/database/migrations/010_machines.sql"].text, "meta_status") & false
googleOnlyEffects:  [for n, _ in _googleOnlyFiles["services/airlock/effects.json"].data.effects {n}] & ["conversion-google-ads"]
googleOnlyHandler:  (_googleOnlyFiles["effects/conversion-meta.js"] == _|_) & true

// The outbox is off the change feed: nothing reads it from the bus, and its
// rows hold buyers' emails. On it, every pipeline's carrier mapping met each
// row, and one it refused was logged whole at ERROR, email and person with it.
conversionOffFeed: strings.Contains(_convertingFiles["services/database/migrations/008_publication.sql"].text, "CREATE PUBLICATION converting_cdc FOR TABLE print_order,app_user;") & true

// Its instant is the portable timestamp, the type every holder reads alike.
conversionAt: strings.Contains(_convertingFiles["services/database/migrations/005_create_tables.sql"].text, "\n  \"at\" portable_timestamp NOT NULL,\n") & true

// A value in major units is stored in minor ones, so the outbox's integer
// amount holds it exactly: inserted as given, 12.50 became 13 and both
// platforms were told 13.
_major: pronto.#App & _convertingApp & {meta: ads: buy: {
	google: {id: "AW-123", hosts: ["shop.example"], customer: "1234567890"}
	conversions: print_paid: {
		entity: _printPaid.entity, when: _printPaid.when, key: _printPaid.key, person: _printPaid.person
		value: {amount: "NEW.margin::numeric / 100", currency: "'BRL'", minor: false}
		google: action: "555"
	}
}}
_majorTerminal: (pronto.#DefaultTerminal & {code: _major}).out
_majorCluster:  (pronto.#DefaultCluster & {code: _major, statics: []}).out
_majorLoop:     (pronto.#DefaultLoop & {code: _major, terminal: _majorTerminal, cluster: _majorCluster}).out
_majorBuild:    (pronto.#DefaultBuild & {code: _major, loop: _majorLoop, cluster: _majorCluster, terminal: _majorTerminal}).out
_majorFiles: (pronto.#emit & {
	code:     _major
	cluster:  _majorCluster
	terminal: _majorTerminal
	loop:     _majorLoop
	build:    _majorBuild
}).files
conversionMinorUnits: strings.Contains(_majorFiles["services/database/migrations/010_machines.sql"].text, """
	INSERT INTO "conversion" ("id", "name", "key", "person", "amount", "currency", "minor", "at") SELECT md5('print_paid:' || (NEW.id)::text)::uuid, 'print_paid', (NEW.id)::text, (NEW.owner)::text, round((NEW.margin::numeric / 100)::numeric * 100), 'BRL', true, machine_clock() WHERE
	""") & true
