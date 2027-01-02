// #emit derives the emitted-file bundle from an #App. `cue export -e out`
// yields the whole program surface: `manifest` is the list of files, `files`
// maps each path to its content or its source. Derived structure renders in
// CUE (strings for raw formats, structs for the writer to serialize — the
// bayt #render division of labor); assembly files (html, css, jessie,
// bloblang, complex sql) are never CUE strings — they live in the app tree
// and their entries carry `src`. Where a derived config's consumer cannot
// reference a file, the content is inlined via @embed at the reference site.
//
// Not emitted here: .mise.toml (bootstrap CUE-owned) and the ir view (ir.html is
// the pinned artifact itself). bayt.cue is emitted as a thin stub over
// bayt.json (the build seat's export), and the sayt verbs run on their
// builtins against emitted files (tasks.json, compose.yaml, .say.json lint
// rules).
@extern(embed)

package pronto

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"list"
	pathpkg "path"
	"regexp"
	"strconv"
	"strings"

	bayt "github.com/bonisoft3/bayt/core:bayt"
	prontobuild "github.com/bonisoft3/pronto/builders:bayt"
	"github.com/bonisoft3/pronto/clusters:mecha"
	prontoloop "github.com/bonisoft3/pronto/loops:sayt"
	"github.com/bonisoft3/pronto/scales"
	"github.com/bonisoft3/pronto/resilience"
	"github.com/bonisoft3/pronto/distribution"
	"github.com/bonisoft3/pronto/terminals:omnishell"
)

#File: {
	format: "flag-release" | "sql" | "cortex-sql" | "local-handler" | "mecha-reducer-sql" | "mecha-engine-sql" | "function-sql" | "function-local" | "type-sql" | "type-aggregates-sql" | "carrier-sql" | "seed-sql" | "proto" | "yaml" | "json" | "jsonl" | "caddyfile" | "html" | "css" | "cue" | "bloblang" | "jessie" | "js" | "text" | "toml" | "document"
	text?:  string // raw formats, writer-materialized
	data?:  _      // structured formats, writer-serialized
	src?:   string // assembly file authored in place; writer verifies presence
}

_flagReconcile: string @embed(file="flags/reconcile.sql",type=text)
_flagRetire: string @embed(file="flags/retire.sql",type=text)
_flagStore: string @embed(file="flags/store.sql",type=text)
_caddyfileAsset:   _ @embed(file="assets/Caddyfile", type=text)
_privateBlobDoor: _ @embed(file="assets/Caddyfile-private-blobs", type=text)
// What events/shape.ts renders (events/render.ts): Vector's decoder, and
// the bound the door holds a request to.
_eventsVrl:   _ @embed(file="events/validate.vrl", type=text)
_eventsShape: _ @embed(file="events/shape.json", type=json)
_cdcTypesAsset:    _ @embed(file="assets/cdc-types.blobl", type=text)
_cdcCarriersAsset: _cdcTypesAsset

// The image the ads simulator runs in.
_denoImage: "denoland/deno:debian-2.9.7@sha256:fa335acdf6b72106eda2cb6a8cb5f4187e7630e357467489db4b2e7352d5e432"

// The handlers of the effects pronto derives (#conversionState), written into
// the app where the airlock reads every effect's handler.
_frameworkHandlers: {
	"conversion-google-ads": _ @embed(file="effects/conversion-google-ads.js", type=text)
	"conversion-meta":       _ @embed(file="effects/conversion-meta.js", type=text)
}

// The ads simulator the local stack's ads-simulator hatch serves, and the
// service account whose token it verifies: a test-only key pair, handed to
// the airlock where its sink is the simulator and nowhere else.
_adsSimulator:        _ @embed(file="simulators/ads.ts", type=text)
_adsFixtureKeyFile:   _ @embed(file="simulators/ads-fixture-key.json", type=text)
_adsFixtureKey:       strings.TrimSpace(_adsFixtureKeyFile)
_adsFixturePemFile:   _ @embed(file="simulators/ads-fixture-key.pem", type=text)
_adsFixturePublicKey: strings.Replace(strings.TrimSpace(_adsFixturePemFile), "\n", "", -1)

// The isolates pronto publishes, each a module of its own under
// isolates/<name>/, which an isolate hatch names by `uses: "pronto/<name>"` and
// the emission writes into the app under .pronto/isolates/<name>/, where the
// hatch's build reads it as it reads any other
// ([[docs/isolate-hatches#Published isolates]]).
_publishedIsolates: pdf: {
	"main.ts":   {format: "js", text: _ @embed(file="isolates/pdf/main.ts", type=text)}
	"deno.json": {format: "text", text: _ @embed(file="isolates/pdf/deno.json", type=text)}
	"deno.lock": {format: "text", text: _ @embed(file="isolates/pdf/deno.lock", type=text)}
}

// A container door's own hosts, each answered by a realm subdomain's site
// block. No tree names a realm host: each door adds its label under its own
// hosts to its documents' frame-src, as the edge release does under its
// domain (bundle/edge-addresses.ts), and under the host a local Kubernetes release's
// gateway gives the app (`<app>.localhost`, k8s/schema/k8s.cue), whose
// listeners terminate the realm's TLS in front of the door.
_doorHosts: ["localhost", "caddy"]
#doorFrames: {
	vendored: _
	app:      string
	labels: list.SortStrings([for s, _ in {
		for _, v in vendored if v.isolation == "realm" if v.subdomain != _|_ {(v.subdomain): true}
	} {s}])
	out: [for s in labels for h in list.Concat([_doorHosts, ["\(app).localhost"]]) {"https://\(s).\(h):*"}]
}

// `policy` with `frames` added to its frame-src, which it must have
// (omnishell's admitFrames, at a release).
#admitFrames: {
	policy: string
	frames: [...string]
	let parts = strings.Split(policy, "; ")
	if len(frames) > 0 if !list.Contains([for part in parts {strings.Split(part, " ")[0]}], "frame-src") {
		_refused: error("the terminal's Content-Security-Policy has no frame-src to admit \(strings.Join(frames, " "))")
	}
	out: [if len(frames) == 0 {policy}, strings.Join([for part in parts {
		[if strings.Split(part, " ")[0] == "frame-src" {strings.Join(list.Concat([[part], frames]), " ")}, part][0]
	}], "; ")][0]
}

// The type a bus row's column is converted to, by its label: the physical
// labels a program may still use name their type, and a tsvector is an
// index, not a value anyone states, so it passes through. A timestamptz
// column is the base type, not timestamp's domain, and conduit spells it
// otherwise, so it has a carrier of its own that converts to timestamp's form.
_busType:    {for k, v in #typeAlias if k != "tsvector" if k != "timestamptz" {(k): v}, timestamptz: "timestamptz", for k, _ in #types {(k): k}}
_busCarrier: _busType

// The types cdc-types.blobl has a measured bus spelling for — the
// asset's own dispatch, stated once here beside it and held equal to it by
// cdc-types.integration.test.ts. A server column of any other type would
// wedge its whole table at runtime, every change to it dropped by every
// pipeline and visible only in a log, so it is refused where the app is built.
_busTypes:       ["string", "bool", "int32", "int64", "double", "uuid", "timestamp", "timestamptz", "date", "time", "timezone", "duration", "decimal", "json", "geojson"]
_busCarriers:    _busTypes
_busConvertible: or(_busTypes)

// The one address a route answers at in one locale: the locale's prefix, empty
// for the default, ahead of that locale's own pattern. Three emitted artifacts
// read it — the Caddyfile's matcher list, the sitemap's <loc> and its hreflang
// alternates — and they must agree, because a sitemap naming an address the
// door does not route is a 404 handed to a crawler on purpose.
#address: {
	let A = self
	route: _
	i18n?: _
	_prefix: [
		if A.i18n != _|_ if A.tag != A.i18n.default {"/" + A.i18n.locales[A.tag].path},
		"",
	][0]
	_pattern: [if A.i18n != _|_ if A.route.paths != _|_ {A.route.paths[A.tag]}, A.route.path][0]
	// The bare prefix reads /es rather than /es/, and the default locale's root
	// keeps the slash it cannot drop.
	_joined: strings.TrimSuffix(A._prefix+A._pattern, "/")
	tag:     string | *""
	out:     [if A._joined == "" {"/"}, A._joined][0]
}

// A pattern's :params in the order it holds them. A translated spelling may
// order them differently from the default's, so a capture is read back by
// name and never by position.
#params: {
	let P = self
	pattern: string
	out:     [for seg in strings.Split(P.pattern, "/") if strings.HasPrefix(seg, ":") {strings.TrimSuffix(strings.TrimPrefix(seg, ":"), "?")}]
}

// Every concrete address one spelling answers at. A trailing `:name?` segment
// is optional and its values are the route's strip entries' (nav.entries), so
// the spelling expands to the bare address and one per value — `/`, `/mine`,
// `/gallery` — while a required :param stays a pattern. The door's matchers,
// the sitemap and the served regexp all read this expansion, so none of them
// has to know a segment is optional, and `/anything` reaches no screen.
#addresses: {
	let X = self
	pattern:   string
	entries:   [...]
	_segs:     strings.Split(X.pattern, "/")
	_last:     _segs[len(_segs)-1]
	_optional: strings.HasPrefix(_last, ":") && strings.HasSuffix(_last, "?")
	_name:     strings.TrimSuffix(strings.TrimPrefix(_last, ":"), "?")
	_values:   list.SortStrings([for v, _ in {for e in X.entries if e.params != _|_ if e.params[_name] != _|_ {(e.params[_name]): true}} {v}])
	_bare:     [if len(_segs) <= 2 {"/"}, strings.Join(list.Slice(_segs, 0, len(_segs)-1), "/")][0]
	out: [
		if !_optional {X.pattern},
		if _optional for a in list.Concat([[_bare], [for v in _values {strings.TrimSuffix(_bare, "/") + "/" + v}]]) {a},
	]
}
#entriesOf: {route: _, out: [if route.nav != _|_ if route.nav.entries != _|_ {route.nav.entries}, []][0]}

#routeRegexp: {
	path:  string
	_base: strings.TrimSuffix(path, "/")
	out: [if _base == "" {"/"}, strings.Join([
		for seg in strings.Split(_base, "/") {
			[if strings.HasPrefix(seg, ":") {"[^/?]+"}, regexp.QuoteMeta(seg)][0]
		},
	], "/") + "/?"][0]
}

// A route's pattern in one locale, WITHOUT the locale prefix — routeHref
// composes that from i18n.locales[tag].path. Parameters retain their names;
// literal segments resolve only where the screen names a catalogue key.
//
// The one place a catalogue's value is held to the URL-safe shape: the
// authored pattern constrains the default locale's address alone, and a
// translated value is an address in exactly the same way.
#localePattern: {
	let P = self
	screen:   _
	i18n:     _
	tag:      string
	_segment: [if P.screen.slug != _|_ {P.i18n._msg[P.tag][P.screen.slug] & =~"^[a-z0-9]+(-[a-z0-9]+)*$"}]
	_first:   [for seg in P._segment {seg}, strings.Split(P.screen.route, "/")[1]][0]
	out: "/" + strings.Join([
		for i, seg in strings.Split(P.screen.route, "/")[1:] {
			[if i == 0 {P._first}, if P.screen.segments != _|_ if P.screen.segments[seg] != _|_ {
				P.i18n._msg[P.tag][P.screen.segments[seg]] & =~"^[a-z0-9]+(-[a-z0-9]+)*$"
			}, seg][0]
		},
	], "/")
}

// A column's PostgreSQL type: its domain where the type keeps one (types.cue
// `column`), else the base type itself. decimal's domain is per field.
_sqlType: {
	text:        "TEXT"
	int:         "INTEGER"
	bigint:      "BIGINT"
	timestamptz: "TIMESTAMPTZ"
	tsvector:    "TSVECTOR"
	for k, c in #types if k != "decimal" {(k): [if c.column == "domain" {c.sql}, c.pg][0]}
}

#colSql: {
	let C = self
	f:         _
	table:     string
	_pk:       [if C.f.pk != _|_ {C.f.pk}, false][0]
	_required: [if C.f.required != _|_ {C.f.required}, true][0]
	_type:     [if C.f.type == "decimal" {"portable_decimal_\(C.f.precision)_\(C.f.scale)"}, _sqlType[C.f.type]][0]
	// The column's derived CHECK body; absent where the field states no cel.
	check?: string
	// What a checked type admits beyond its base type, named so a refusal
	// says which column's type it was.
	_typeCheck: [
		if #types[C.f.type] != _|_ if #types[C.f.type].column == "checked" {
			"CONSTRAINT \"\(C.table)_\(C.f.name)_type\" CHECK (\"\(C.f.name)\" IS NULL OR public.portable_\(C.f.type)_valid(\"\(C.f.name)\") IS TRUE)"
		},
	]
	_frags: list.Concat([
		["\"\(C.f.name)\"", C._type],
		[if C.f.generated != _|_ {"GENERATED ALWAYS AS (\(C.f.generated)) STORED"}],
		[if C._pk {"PRIMARY KEY"}],
		[if C.f.generated == _|_ if C.f.default != _|_ {"DEFAULT \(C.f.default)"}],
		[if C.f.generated == _|_ if !C._pk && C._required {"NOT NULL"}],
		[if C.f.unique != _|_ if C.f.unique {"UNIQUE"}],
		[if C.f.ref != _|_ {"REFERENCES \(C.f.ref)(id) ON DELETE CASCADE"}],
		C._typeCheck,
		[if C.check != _|_ {"CHECK (\(C.check))"}],
		// Its stash trigger empties it on every write; a write that passes
		// none (a replica-role session) is refused rather than stored.
		[if C.f.secret != _|_ {"CONSTRAINT \"\(C.table)_\(C.f.name)_secret\" CHECK (\"\(C.f.name)\" IS NULL)"}],
	])
	out: strings.Join(_frags, " ")
}

#indexSql: {
	let I = self
	e: _
	out: [for ix in I.e.indexes {
		"CREATE INDEX IF NOT EXISTS idx_\(I.e.table)_\(ix.on) ON \(I.e.table) USING \(ix.using) (\(ix.on));"
	}]
}

// A #PipelineDuration in seconds, and as the Go duration Redpanda Connect
// reads (PT1H30M is 1h30m).
#durationSeconds: {
	let D = self
	d:      string
	go:     strings.ToLower(strings.TrimPrefix(D.d, "PT"))
	_m:     regexp.FindNamedSubmatch(#"^PT(?:(?P<h>\d+)H)?(?:(?P<m>\d+)M)?(?:(?P<s>\d+)S)?$"#, D.d)
	_hours: [if D._m.h != "" {strconv.Atoi(D._m.h)}, 0][0]
	_mins:  [if D._m.m != "" {strconv.Atoi(D._m.m)}, 0][0]
	_secs:  [if D._m.s != "" {strconv.Atoi(D._m.s)}, 0][0]
	out:    D._hours*3600 + D._mins*60 + D._secs
}

// SQL expressions and payload casts stay with the store; the terminal receives canonical literals.
#literalDefault: {
	let D = self
	sql:     string
	type:    string
	_type:   [if #typeAlias[D.type] != _|_ {#typeAlias[D.type]}, D.type][0]
	_expr:   strings.TrimSpace(D.sql)
	_isFunc: strings.HasSuffix(D._expr, ")")
	if !_isFunc {
		if strings.HasPrefix(D._expr, "'") && strings.HasSuffix(D._expr, "'") && D._type != "bytes" && D._type != "json" && D._type != "geojson" {
			if D._expr == "''" {
				value: ""
			}
			if D._expr != "''" if D._expr =~ "^'(?:[^']|'')*'$" {
				value: strings.Replace(strings.TrimSuffix(strings.TrimPrefix(D._expr, "'"), "'"), "''", "'", -1)
			}
		}
		if D._expr == "true" {value: true}
		if D._expr == "false" {value: false}
		if D._expr == "null" {value: null}
		if D._expr != "true" && D._expr != "false" && D._expr != "null" && !strings.HasPrefix(D._expr, "'") {
			let _low = strings.ToLower(D._expr)
			if _low == "true" {value: true}
			if _low == "false" {value: false}
			if _low == "null" {value: null}
			if D._expr =~ #"^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$"# {
				if D._type == "int64" || D._type == "decimal" {
					value: (#exactNumericLiteral & {sql: D._expr}).out
				}
				if D._type == "int32" {
					let exact = (#exactNumericLiteral & {sql: D._expr}).out
					if exact =~ #types.int64.pattern {value: strconv.Atoi(exact)}
				}
				if D._type != "int64" && D._type != "decimal" && D._type != "int32" {value: strconv.ParseFloat(D._expr, 64)}
			}
		}
	}
	if D.value != _|_ {
		admitted: [
			if D.value == null {true},
			if D.value != null if D._type == "geojson" {(#GeoJSON & D.value) != _|_},
			if D.value != null if D._type != "geojson" {(#ScalarTypeValid[D._type] & D.value) != _|_},
		][0]
	}
}

// String carriers must keep every digit and expand exponents without float64.
#exactNumericLiteral: {
	let N = self
	sql:        string
	_parts:     strings.Split(strings.ToLower(N.sql), "e")
	_mantissa:  strings.TrimPrefix(strings.TrimPrefix(N._parts[0], "-"), "+")
	_decimal:   strings.Split(N._mantissa, ".")
	_digits:    strings.Join(N._decimal, "")
	_digitList: strings.Split(N._digits, "")
	_exponent:  [if len(N._parts) == 2 {strconv.Atoi(N._parts[1])}, 0][0]
	_point:     len(N._decimal[0]) + N._exponent
	_expanded: [
		if N._point <= 0 {"0." + strings.Repeat("0", -N._point) + N._digits},
		if N._point >= len(N._digits) {N._digits + strings.Repeat("0", N._point-len(N._digits))},
		if N._point > 0 && N._point < len(N._digits) {strings.Join(N._digitList[:N._point], "") + "." + strings.Join(N._digitList[N._point:], "")},
	][0]
	_fields:   strings.Split(N._expanded, ".")
	_integer:  [if strings.TrimLeft(N._fields[0], "0") != "" {strings.TrimLeft(N._fields[0], "0")}, "0"][0]
	_fraction: [if len(N._fields) == 2 {strings.TrimRight(N._fields[1], "0")}, ""][0]
	_sign:     [if strings.HasPrefix(N.sql, "-") if N._integer != "0" || N._fraction != "" {"-"}, ""][0]
	out:       N._sign + N._integer + [if N._fraction != "" {"." + N._fraction}, ""][0]
}

// The column contract owned by a cluster chart; reducers have no state field.
#machineColumn: {
	let C = self
	columns!:   _
	entityName: string
	fieldName:  string
	if C.columns[C.entityName][C.fieldName] != _|_ {C.columns[C.entityName][C.fieldName]}
}

// #App._machineColumns: entity name, then field, then the chart's column.
#machineColumns: [string]: [string]: {initial: string, states: [...string]}

#tableSql: {
	let T = self
	e:        _
	columns!: _
	// Parent lookup, for a composition under a row that names a group.
	entities: _
	rls:      *false | bool
	// Each field's column added where the table stands without it, so a replay
	// on a database built before the field brings it; never in a migration's
	// bytes, which the ledger holds to their digest. Asked of the catalog
	// first: pgroll records even a skipped ADD COLUMN IF NOT EXISTS as a
	// migration, one per field at every replay.
	added: *false | bool
	_columns: [for fld in T.e.fields {
		let _hasCol = T.columns[T.e.name] != _|_ && T.columns[T.e.name][fld.name] != _|_
		(#colSql & {
			f: fld
			if fld.default == _|_ if _hasCol {f: default: (#sqlLit & {v: T.columns[T.e.name][fld.name].initial}).out}
			table: T.e.table
			if T.e.cel.checks[fld.name] != _|_ {check: T.e.cel.checks[fld.name]}
			if fld.cel == _|_ if _hasCol {
				check: "\"\(fld.name)\" IN (" + strings.Join([for n in T.columns[T.e.name][fld.name].states {(#sqlLit & {v: n}).out}], ", ") + ")"
			}
		}).out
	}]
	_lines: list.Concat([
		[for c in T._columns {"  " + c}],
		// Platform column, never a #Field: the write's transaction id, returned
		// via Prefer: return=representation so clients can awaitTxId against
		// the shape stream (007_txid.sql restamps it on UPDATE).
		["  \"txid\" BIGINT DEFAULT pg_current_xact_id()::text::bigint"],
		// Platform column, never a #Field: the tenancy floor's scope. GENERATED
		// so Postgres refuses a client-supplied value — the derivation cannot be
		// made to lie without a trigger defending it. NOT NULL because a NULL
		// scope fails `= ANY()`, which would make the row invisible to every
		// role while the audit reported the table protected.
		//
		// Carrying a scope and being floored are separate. A per-object share
		// cannot be floored -- the floor is restrictive, so it ANDs, and a sharee
		// holds no scope the owner's row carries -- but the column is still what
		// a shape predicate names and what a child's trigger copies. So `shared`
		// gets the column and stays out of `rls_protect`; the exemption below
		// says so, and the permissive share policies keep governing CRUD.
		[if T.e.access != _|_ if T.e.access.scope == "private" if T.e.access.anyone == _|_ {
			"  \"scope_id\" TEXT GENERATED ALWAYS AS ('user:' || \"\(T.e.access.owner)\") STORED NOT NULL"
		}],
		// A row anyone reads is in the scope every subject holds, so the floor
		// and the sync path deliver it as they do a public row; who writes it
		// is its owner, by the permissive policies.
		[if T.e.access != _|_ if T.e.access.scope == "private" if T.e.access.anyone != _|_ {
			"  \"scope_id\" TEXT GENERATED ALWAYS AS ('public:') STORED NOT NULL"
		}],
		// A child of a composition takes its parent's scope. Not GENERATED: a
		// generated column cannot reach another table, so a trigger defends it
		// instead (emitted beside the policies). NOT NULL holds because Postgres
		// checks it after BEFORE triggers, so a child of no parent is refused.
		[if T.e.access != _|_ if T.e.access.scope == "folder" {
			"  \"scope_id\" TEXT NOT NULL"
		}],
		// A membership row is addressed to its member, whose scope it carries.
		[if T.e.access != _|_ if T.e.access.scope == "group" {
			"  \"scope_id\" TEXT GENERATED ALWAYS AS ('user:' || \"\(T.e.access.user)\") STORED NOT NULL"
		}],
		// A constant: every subject holds `public:` (subject_scopes in rls.sql
		// says what a public row reached by scope rather than by exemption buys).
		// Writes stay with the permissive policies below and the table grants.
		[if T.e.access != _|_ if T.e.access.scope == "public" {
			"  \"scope_id\" TEXT GENERATED ALWAYS AS ('public:') STORED NOT NULL"
		}],
		// The identity table under `internal`, which is the one place a
		// person reads their own row (the self-select policy below says why).
		// Its own id IS its scope, so `user:<me>` matches exactly that row --
		// the policy and the shape predicate come out as the same statement.
		[if T.e.access != _|_ if T.e.access.scope == "internal" if T.e.table == "app_user" {
			"  \"scope_id\" TEXT GENERATED ALWAYS AS ('user:' || \"id\") STORED NOT NULL"
		}],
		// Platform column, never a #Field: the group a row names by one of its
		// columns, which a shape over the table is keyed on.
		[if T.e.access != _|_ if T.e.access.scope == "private" if T.e.access.groups != _|_ for g in T.e.access.groups if g.of != _|_ {
			"  \"group_\(g.group)\" TEXT GENERATED ALWAYS AS (\"\(g.of)\"::text || ':\(g.group)') STORED"
		}],
		// A composition under such a row carries the same column, copied from
		// its parent by a trigger emitted beside the policies, so one shape
		// delivers the group its parent's rows and theirs.
		[if T.e.access != _|_ if T.e.access.scope == "folder" if T.entities[T.e.access.parent] != _|_ if T.entities[T.e.access.parent].access.scope == "private" if T.entities[T.e.access.parent].access.groups != _|_ for g in T.entities[T.e.access.parent].access.groups if g.of != _|_ {
			"  \"group_\(g.group)\" TEXT"
		}],
		// A grant names a user or a group, and which column it fills is the
		// grantee's type.
		[for _, x in T.entities if x.access != _|_ if x.access.scope == "private" if x.access.shared != _|_ if x.access.shared.via == T.e.table if x.access.shared.group != _|_ {
			"  CHECK (num_nonnulls(\"\(x.access.shared.user)\", \"\(x.access.shared.group)\") = 1)"
		}],
		// A grant holds one of Drive's two roles, or it would read as the lesser.
		[for _, x in T.entities if x.access != _|_ if x.access.scope == "private" if x.access.shared != _|_ if x.access.shared.via == T.e.table if x.access.shared.role != _|_ {
			"  CHECK (\"\(x.access.shared.role)\" IN ('reader', 'writer'))"
		}],
		[if T.e.invariant.check != _|_ {"  CHECK (\(T.e.invariant.check))"}],
	])
	_create: "CREATE TABLE IF NOT EXISTS \(T.e.table) (\n" + strings.Join(_lines, ",\n") + "\n);"
	// A generated column after the ordinary ones, whose values it reads.
	_added: [if T.added for generated in [false, true] for i, c in T._columns if (T.e.fields[i].generated != _|_) == generated {
		"IF NOT EXISTS (SELECT FROM pg_attribute WHERE attrelid = '\(T.e.table)'::regclass AND attname = '\(T.e.fields[i].name)' AND NOT attisdropped) THEN ALTER TABLE \(T.e.table) ADD COLUMN \(c); END IF;"
	}]
	// Initdb runners may commit each statement; the table must never commit
	// before its default-deny boundary, even when the later policy step fails.
	out: [
		if T.rls {"DO " + (#sqlLit & {v: "BEGIN\n" + strings.Join(list.Concat([[_create], _added, ["ALTER TABLE \(T.e.table) ENABLE ROW LEVEL SECURITY;"]]), "\n") + "\nEND;"}).out + ";"},
		if len(_added) > 0 {_create + "\nDO " + (#sqlLit & {v: "BEGIN\n" + strings.Join(_added, "\n") + "\nEND;"}).out + ";"},
		_create,
	][0]
}

#sqlLit: {
	let L = self
	v: _
	out: [
		if (L.v & null) != _|_ if (L.v & (string | bool | number | {...} | [...])) == _|_ {"NULL"},
		if (L.v & {raw: string}) != _|_ {(L.v & {raw: string}).raw},
		if (L.v & string) != _|_ {"'" + strings.Replace((L.v & string), "'", "''", -1) + "'"},
		if (L.v & bool) != _|_ {[if (L.v & bool) {"true"}, "false"][0]},
		if (L.v & {...}) != _|_ {"'" + strings.Replace(json.Marshal(L.v), "'", "''", -1) + "'"},
		if (L.v & [...]) != _|_ {"'" + strings.Replace(json.Marshal(L.v), "'", "''", -1) + "'"},
		"\(L.v)",
	][0]
}

// What the writer renders 900_seed.sql from (seed.ts): a seeded server entity's
// columns, each with its type and, for a domain type, the function that reads
// a JSON literal into it, the rows the program states, and the row machines
// over it (their state field, initial state, and the states a seed may not
// stand in); the rows state.seed holds the writer reads from `src` itself. Every server entity is listed
// where a seed file is declared, because which of them it holds rows for is
// the file's to say.
#seedData: {
	let S = self
	code!: _
	_held: S.code.state.seed != _|_
	out: {
		if S._held {src: S.code.state.seed.src}
		entities: [for _, e in S.code.state.entities if e.server if S._held || len(e.seed) > 0 {
			name:  e.name
			table: e.table
			columns: [for f in e.fields {
				name: f.name
				if #types[f.type] != _|_ {
					type: f.type
					if #types[f.type].column == "domain" {
						from: "public.\([if f.type == "decimal" {"portable_decimal_\(f.precision)_\(f.scale)"}, #types[f.type].sql][0])_from_json"
					}
				}
			}]
			rows: e.seed
			machines: [if S.code.state.mecha.rows != _|_ for mn, m in S.code.state.mecha.rows if m.states != _|_ if m.field != _|_ if m.initial != _|_ if m.entity == e.name || m.entity == e.table {
				name:    mn
				field:   m.field
				initial: m.initial
				starts:  [for sn, st in m.states if sn != m.initial if st.after != _|_ || st.invoke != _|_ {sn}]
			}]
		}]
	}
}

// A SECURITY DEFINER read under FORCE ROW LEVEL SECURITY is still scoped by
// the caller's app.scopes unless the definer itself bypasses RLS, so the role
// that owns these functions decides whether the server seat judges against the
// truth or against one caller's slice.
#validationPrecondition: """
	CREATE EXTENSION IF NOT EXISTS plv8;

	DO $$ BEGIN
	  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
	    RAISE EXCEPTION 'validation triggers require a migration role that bypasses RLS (superuser or BYPASSRLS): %', current_user;
	  END IF;
	END $$;
	"""

// Predicate function identities survive the move into the lifecycle
// interpreter. Its AFTER trigger receives generated columns and runs only
// after RLS accepted the write, before making privileged related-row reads.
#validationSql: {
	let V = self
	e:   _
	_fn: {for n, _ in V.e.validations {(n): "\(V.e.table)_validation_\(strings.Replace(n, "-", "_", -1))"}}
	// The statements carry their own line break, so a module that is a bare
	// arrow function leaves no blank line above the completion.
	_statements: {for n, v in V.e.validations {
		(n): [if v.module.statements != "" {v.module.statements + "\n"}, ""][0]
	}}
	// text, not boolean: a predicate that answers neither is the app's program
	// error, and only a value the wrapper can tell apart from a verdict lets it
	// raise a different ERRCODE for it. REVOKE, because PostgREST publishes
	// every function the anon role may execute as an /rpc/ endpoint.
	_functions: [for n, v in V.e.validations {
		"""
			CREATE OR REPLACE FUNCTION \(V._fn[n])(state jsonb, event jsonb) RETURNS text
			LANGUAGE plv8 IMMUTABLE AS $validation$
			\(V._statements[n])const verdict = (\(v.module.completion))({context: state, event});
			return verdict === true ? "true" : verdict === false ? "false" : "answered " + typeof verdict;
			$validation$;

			REVOKE EXECUTE ON FUNCTION \(V._fn[n])(jsonb, jsonb) FROM PUBLIC;
			"""
	}]
	out: strings.Join(list.Concat([V._functions, [
		"DROP TRIGGER IF EXISTS \(V.e.table)_validate ON \(V.e.table);",
		"DROP FUNCTION IF EXISTS \(V.e.table)_validate();",
	]]), "\n\n")
}

#lifecycleGuardSql: {
	let G = self
	e:      _
	guards: [...string]
	row:    "NEW" | "OLD"
	out: strings.Join([for n in G.guards {
		let v = G.e.validations[n]
		let reads = strings.Join([for ed in v.edges {
			// An edge from the origin reads the rows addressed to whoever sent
			// the write, which no column of the row names.
			"'\(ed.table)', (SELECT coalesce(jsonb_agg(to_jsonb(r)), '[]'::jsonb) FROM \(ed.table) r WHERE r.\"\(ed.key)\" = \([if ed.from == "$origin" {"sender"}, "\(G.row).\"\(ed.from)\""][0]))"
		}], ", ")
		"""
			  v := \(G.e.table)_validation_\(strings.Replace(n, "-", "_", -1))(jsonb_build_object('items', items, 'rows', jsonb_build_object(\(reads))), event);
			  IF v = 'false' THEN
			    RAISE EXCEPTION USING ERRCODE = 'check_violation', MESSAGE = 'validation \(G.e.table).\(n)';
			  ELSIF v IS DISTINCT FROM 'true' THEN
			    RAISE EXCEPTION USING ERRCODE = 'raise_exception', MESSAGE = 'predicate \(G.e.table).\(n) ' || coalesce(v, 'answered nothing');
			  END IF;
			"""
	}], "\n")
}

#mechaEffectSql: {
	let EF = self
	effect: #RelationalEffect
	op:     *"INSERT" | "UPDATE" | "DELETE"

	_rel:           EF.effect
	_table:         [if _rel.schema != _|_ {"\"\(_rel.schema)\".\"\(_rel.table)\""}, "\"\(_rel.table)\""][0]
	_cols:          [if _rel["values"] != _|_ {[for c, _ in _rel.values {"\"\(c)\""}]}, []][0]
	_rawKeys:       [{[if _rel["key"] != _|_ {_rel.key}, ["id"]][0]}, []][0]
	_rawKeySet:     {for k in _rawKeys {(k): true}}
	_accSet:        {if _rel["accumulate"] != _|_ for c in _rel.accumulate {(c): true}}
	_keys:          [{[for k in _rawKeys {"\"\(k)\""}]}, []][0]
	_vals:          [if _rel["values"] != _|_ {[for _, val in _rel.values {(#sqlLit & {v: val}).out}]}, []][0]
	_updates:       [if _rel["values"] != _|_ {[for c, _ in _rel.values if _rawKeySet[c] == _|_ {"\"\(c)\" = EXCLUDED.\"\(c)\""}]}, []][0]
	_setClauses:    [if _rel["values"] != _|_ {[for c, _ in _rel.values if (_rel["where"] != _|_ || _rawKeySet[c] == _|_) {"\"\(c)\" = \((#sqlLit & {v: _rel.values[c]}).out)"}]}, []][0]
	_customUpdates: [if _rel["updateValues"] != _|_ {[for c, val in _rel.updateValues {"\"\(c)\" = \((#sqlLit & {v: val}).out)"}]}, []][0]
	_accUpdates: [if _rel["values"] != _|_ {[for c, _ in _rel.values if _rawKeySet[c] == _|_ {
		if _rel["accumulate"] != _|_ {
			if _accSet[c] != _|_ {
				"\"\(c)\" = \"\(_rel.table)\".\"\(c)\" + EXCLUDED.\"\(c)\""
			}
			if _accSet[c] == _|_ {
				"\"\(c)\" = EXCLUDED.\"\(c)\""
			}
		}
		if _rel["accumulate"] == _|_ {
			"\"\(c)\" = \"\(_rel.table)\".\"\(c)\" + EXCLUDED.\"\(c)\""
		}
	}]}, []][0]

	_wherePreds:    [if _rel["where"] != _|_ {[for c, val in _rel.where {"\"\(c)\" = \((#sqlLit & {v: val}).out)"}]}, []][0]
	_rawWherePred:  [if _rel["rawWhere"] != _|_ {[_rel.rawWhere]}, []][0]
	_keyPreds:      [if _rel["values"] != _|_ {[for k in _rawKeys if _rel.values[k] != _|_ {"\"\(k)\" = \((#sqlLit & {v: _rel.values[k]}).out)"}]}, []][0]
	_explicitPreds: list.Concat([_wherePreds, _rawWherePred])
	_preds:         [{[if len(_explicitPreds) > 0 {_explicitPreds}, _keyPreds][0]}, []][0]

	// The rawWhere of an op that inserts decides whether the row is proposed at
	// all, so before a conflict is looked for.
	_row:      [if len(_rawWherePred) > 0 {"SELECT \(strings.Join(_vals, ", ")) WHERE \(_rawWherePred[0])"}, "VALUES (\(strings.Join(_vals, ", ")))"][0]
	_insert:   "        INSERT INTO \(_table) (\(strings.Join(_cols, ", "))) \(_row)"
	_conflict: "ON CONFLICT (\(strings.Join(_keys, ", ")))"

	_relBranches: [
		if _rel["op"] != _|_ if _rel.op == "create" {"\(_insert);"},
		if _rel["op"] != _|_ if _rel.op == "ensure" {
			// The lock, taken first, is released at the commit.
			strings.Join([
				if _rel["lock"] != _|_ {"        PERFORM pg_advisory_xact_lock(hashtextextended(\(_rel.lock.key), 0)) WHERE \(_rel.lock.when);"},
				"\(_insert) \(_conflict) DO NOTHING;",
			], "\n")
		},
		if _rel["op"] != _|_ if _rel.op == "upsert" {
			"\(_insert) \(_conflict) DO UPDATE SET \(strings.Join([if len(_customUpdates) > 0 {_customUpdates}, _updates][0], ", "));"
		},
		if _rel["op"] != _|_ if _rel.op == "accumulate" {
			"\(_insert) \(_conflict) DO UPDATE SET \(strings.Join([if len(_customUpdates) > 0 {_customUpdates}, _accUpdates][0], ", "));"
		},
		if _rel["op"] != _|_ if _rel.op == "update" {
			if len(_preds) > 0 {
				"        UPDATE \(_table) SET \(strings.Join(_setClauses, ", ")) WHERE \(strings.Join(_preds, " AND "));"
			}
			if len(_preds) == 0 {
				"        UPDATE \(_table) SET \(strings.Join(_setClauses, ", "));"
			}
		},
		if _rel["op"] != _|_ if _rel.op == "delete" {"        DELETE FROM \(_table) WHERE \(strings.Join(_preds, " AND "));"},
	]
	// Every #RelationalOp has a branch; an op with none is a spelling the
	// schema admits and this file does not.
	_relSql: [if _rel["op"] != _|_ {[if len(_relBranches) > 0 {_relBranches[0]}, error("effect on \(_rel.table): no SQL for op \(_rel.op)")][0]}, ""][0]

	out: _relSql
}

#mechaHatchSql: {
	let H = self
	hatch: #SqlHatchCall
	_args: [if H.hatch.args != _|_ {[for _, a in H.hatch.args {(#sqlLit & {v: a}).out}]}, []][0]
	out:   "        PERFORM \(H.hatch.call)(\(strings.Join(_args, ", ")));"
}

#mechaRaiseSql: {
	let R = self
	value:     #MechaRaise
	op:        *"INSERT" | "UPDATE" | "DELETE"
	_isNotify: (R.value & #NotifyRaise) != _|_
	_isStream: (R.value & #StreamRaise) != _|_

	_notifySql: [if _isNotify if R.value["notify"] != _|_ {"        PERFORM pg_notify(\((#sqlLit & {v: R.value.notify}).out), \((#sqlLit & {v: R.value.payload}).out));"}, ""][0]

	_defaultKey: [if R.op == "DELETE" {"OLD.id::text"}, "NEW.id::text"][0]

	_streamSignal: [if _isStream if R.value["signal"] != _|_ {R.value.signal}, "refresh"][0]
	_rawStreamKey: [
		if _isStream if R.value["key"] != _|_ {
			[
				if (R.value.key & {raw: string}) != _|_ {
					(R.value.key & {raw: string}).raw + "::text"
				},
				if (R.value.key & string) != _|_ {
					[
						if strings.HasPrefix((R.value.key & string), "NEW.") || strings.HasPrefix((R.value.key & string), "OLD.") {
							(R.value.key & string) + "::text"
						},
						"'" + strings.Replace((R.value.key & string), "'", "''", -1) + "'",
					][0]
				},
				_defaultKey,
			][0]
		},
		_defaultKey,
	][0]
	_streamSql: [if _isStream {
		"""
			        PERFORM pg_notify('duckstream_\(R.value.stream)', jsonb_build_object('signal', '\(_streamSignal)', 'table', TG_TABLE_NAME, 'id', \(_rawStreamKey))::text);
			"""
	}, ""][0]

	out: [if _isNotify {_notifySql}, _streamSql][0]
}

#mechaLockSql: {
	let L = self
	lock:       #MechaReadLock
	_table:     [if L.lock.schema != _|_ {"\"\(L.lock.schema)\".\"\(L.lock.table)\""}, "\"\(L.lock.table)\""][0]
	_statement: "PERFORM 1 FROM \(_table) WHERE \"\(L.lock.key)\" IN (\(strings.Join([for value in L.lock.values {(#sqlLit & {v: value}).out}], ", "))) ORDER BY \"\(L.lock.key)\" FOR UPDATE;"
	out:        [if L.lock.when != _|_ {"IF (\(L.lock.when)) THEN\n\(_statement)\nEND IF;"}, _statement][0]
}

#mechaActionSql: {
	let AC = self
	action: _
	op:     *"INSERT" | "UPDATE" | "DELETE"
	track:  *false | bool
	// The time a machine's step runs at, which the machines it spawns or
	// sends to run at too; outside a step, each reads its own clock().
	at: *"NULL" | string

	_spawns: [if AC.action.spawn != _|_ {
		let call = AC.action.spawn
		"PERFORM hybrid_\(call.machine).spawn(\((#sqlLit & {v: call.id}).out), \((#MechaJsonSql & {fields: call.input}).out), \((#MechaJsonSql & {fields: call.members}).out), \(AC.at));"
	}]
	_sends: [if AC.action.send != _|_ {
		let call = AC.action.send
		"PERFORM hybrid_\(call.machine).deliver(\((#sqlLit & {v: call.id}).out), jsonb_build_object('kind', \((#sqlLit & {v: call.event}).out), 'payload', \((#MechaJsonSql & {fields: call.payload}).out)), \(AC.at));"
	}]
	_locks: [if AC.action.lock != _|_ {(#mechaLockSql & {lock: AC.action.lock}).out}]
	_effList: AC.action._effectChecked

	_assigns: [if AC.action["assign"] != _|_ {[
		for col, val in AC.action.assign {
			"        NEW.\"\(col)\" := \((#sqlLit & {v: val}).out);"
		},
	]}, []][0]

	_effects: [
		for eff in _effList {
			(#mechaEffectSql & {effect: eff, op: AC.op}).out + [if AC.track {"\n        GET DIAGNOSTICS cortex_rows = ROW_COUNT;\n        cortex_changed := cortex_changed + cortex_rows;"}, ""][0]
		},
	]

	_hatches: [for h in AC.action._hatchChecked {
		(#mechaHatchSql & {hatch: h}).out
	}]
	_raises: [for r in AC.action._raiseChecked {
		(#mechaRaiseSql & {value: r, op: AC.op}).out
	}]
	_reject: [if AC.action.reject != _|_ {
		"        RAISE EXCEPTION USING MESSAGE = \((#sqlLit & {v: AC.action.reject}).out), ERRCODE = 'check_violation';"
	}]

	out: strings.Join(list.Concat([_locks, _assigns, _effects, _spawns, _sends, _hatches, _raises, _reject]), "\n")
}

#mechaStateSql: {
	let ST = self
	table:  string
	field:  string
	name:   string
	states: _
	timed:  *false | bool
	// The effect each invoking state of the machine claims on entry, and the
	// states a signal's event enters.
	invokes:      _
	signalled:    _
	pk:           [...string]
	cortex:       *false | bool
	cortexStates: _
	sourceEvents: *[] | [...string]

	_type:    [if ST.states[ST.name]["type"] != _|_ {ST.states[ST.name]["type"]}, "normal"][0]
	_isFinal: _type == "final"

	_finalBlock: """
		    IF OLD."\(ST.field)" = '\(ST.name)' THEN
		      RAISE EXCEPTION 'cannot transition from final state % on %', OLD."\(ST.field)", '\(ST.table)' USING ERRCODE = 'check_violation';
		    END IF;
		"""

	_onTransitions: [
		for ev, ts in ST.states[ST.name]._onChecked
		for idx, t in ts {
			if t["target"] != _|_ {target: t.target}
			event: ev
			key:   ev
			index: idx
			if t["guard"] != _|_ {guard: t.guard}
			actions: t._actionsChecked
		},
	]

	_afterTransitions: [
		for d, ts in ST.states[ST.name]._afterChecked
		for idx, t in ts {
			if t["target"] != _|_ {target: t.target}
			event:   "after"
			key:     "after:\(d)"
			index:   idx
			delayMs: d
			branch:  idx
			if t["guard"] != _|_ {guard: t.guard}
			actions: t._actionsChecked
		},
	]

	_invoking: ST.states[ST.name]["invoke"] != _|_
	_invokeTransitions: list.Concat([if _invoking for kind, choices in ST.states[ST.name]._outcomeChecked {
		[for idx, t in choices {
			target:      t.target
			delivery:    choices[len(choices)-1].target
			outcomeKind: kind
			key:         "invoke:" + [if kind == "done" {"done"}, "error"][0]
			index:       idx
			if t.guard != _|_ {guard: t.guard}
			actions: t._actionsChecked
		}]
	}])

	_sourceEventSet: {for ev in ST.sourceEvents {(ev): true}}

	_allTransitions: list.Concat([_onTransitions, _afterTransitions])

	_transitionBranches: [if !ST.cortex for t in _allTransitions if t.target != _|_ if t.event == _|_ || _sourceEventSet[t.event] == _|_ {
		_guardLine: [if t["guard"] != _|_ if t.delayMs == _|_ {
			"""
				        IF (\(t.guard)) IS NOT TRUE THEN
				          RAISE EXCEPTION 'guard failed on % transition from % to %', '\(ST.table)', '\(ST.name)', '\(t.target)' USING ERRCODE = 'check_violation';
				        END IF;
				"""
		}, ""][0]
		_timerGate: [if ST.timed {
			[if t.delayMs != _|_ {" AND timer_delay = '\(t.delayMs)' AND timer_branch = \(t.branch)"}, " AND timer_delay IS NULL"][0]
		}, ""][0]
		_actionLines: [for a in t.actions {(#mechaActionSql & {action: a, op: "UPDATE"}).out}]
		_exitActions: [for a in ST.states[ST.name]._exitChecked {
			(#mechaActionSql & {action: a, op: "UPDATE"}).out
		}]
		_entryActions: [for a in ST.states[t.target]._entryChecked {
			(#mechaActionSql & {action: a, op: "UPDATE"}).out
		}]
		_enterLines: [if ST.invokes[t.target] != _|_ {(#invokeEnterSql & {effect: ST.invokes[t.target], state: t.target, pk: ST.pk, field: ST.field, signalled: ST.signalled[t.target] != _|_}).out}]
		"""
			      IF NEW."\(ST.field)" = '\(t.target)'\(_timerGate) THEN
			\(_guardLine)\(strings.Join(list.Concat([_exitActions, _actionLines, _entryActions, _enterLines]), "\n"))
			        RETURN NEW;
			      END IF;
			"""
	}]

	_cortexRecipe: {
		state:  ST.name
		field:  ST.field
		states: ST.cortexStates
	}
	_dispatchRecipe: _cortexRecipe & {
		mode: "dispatch"
		transitions: [if !_invoking for t in _onTransitions {
			event: t.event
			key:   t.key
			index: t.index
			if t.target != _|_ {target: t.target}
			if t.guard != _|_ {guard: t.guard}
			unchanged: strings.Join(list.Concat([["NEW.\"\(ST.field)\" IS NOT DISTINCT FROM OLD.\"\(ST.field)\""], [for col, _ in {for a in t.actions if a.assign != _|_ for c, _ in a.assign {(c): true}} {"NEW.\"\(col)\" IS NOT DISTINCT FROM OLD.\"\(col)\""}]]), " AND ")
			actions:   [for a in t.actions {(#mechaActionSql & {action: a, op: "UPDATE", track: true}).out}]
		}]
	}
	_dispatchBlock: [if ST.cortex {
		"""
			    IF OLD."\(ST.field)" = '\(ST.name)' THEN
			@PRONTO_XSTATE'\(base64.Encode(null, json.Marshal(_dispatchRecipe)))'
			    END IF;
			"""
	}, ""][0]
	_directRecipe: _cortexRecipe & {
		mode: "direct"
		transitions: list.Concat([
			[for t in _allTransitions if t.target != _|_ if t.event == _|_ || _sourceEventSet[t.event] == _|_ {
				event:  "direct:\(t.target)" + [if t.delayMs != _|_ {":\(t.delayMs):\(t.branch)"}, ""][0]
				key:    t.key
				index:  t.index
				when:   "NEW.\"\(ST.field)\" = '\(t.target)'" + [if ST.timed {[if t.delayMs != _|_ {" AND timer_delay = '\(t.delayMs)' AND timer_branch = \(t.branch)"}, " AND timer_delay IS NULL"][0]}, ""][0]
				target: t.target
				if t.guard != _|_ if t.delayMs == _|_ {guard: t.guard}
				actions: [for a in t.actions {(#mechaActionSql & {action: a, op: "UPDATE", track: true}).out}]
			}],
			[for t in _invokeTransitions {
				event:  "outcome:\(t.outcomeKind):\(t.delivery)"
				key:    t.key
				index:  t.index
				when:   "NEW.\"\(ST.field)\" = '\(t.delivery)' AND " + [if t.outcomeKind == "done" {"outcome->>'kind' = 'done'"}, "outcome->>'kind' <> 'done'"][0]
				target: t.target
				if t.guard != _|_ {guard: t.guard}
				actions: [for a in t.actions {(#mechaActionSql & {action: a, op: "UPDATE", track: true}).out}]
			}],
		])
	}

	_outcomeBranches: [if !ST.cortex for t in _invokeTransitions {
		_kind:    [if t.outcomeKind == "done" {"outcome->>'kind' = 'done'"}, "outcome->>'kind' <> 'done'"][0]
		_guard:   [if t.guard != _|_ {" AND (\(t.guard)) IS TRUE"}, ""][0]
		_actions: [for a in t.actions {(#mechaActionSql & {action: a, op: "UPDATE"}).out}]
		_exit:    [for a in ST.states[ST.name]._exitChecked {(#mechaActionSql & {action: a, op: "UPDATE"}).out}]
		_entry:   [for a in ST.states[t.target]._entryChecked {(#mechaActionSql & {action: a, op: "UPDATE"}).out}]
		_enter:   [if ST.invokes[t.target] != _|_ {(#invokeEnterSql & {effect: ST.invokes[t.target], state: t.target, pk: ST.pk, field: ST.field, signalled: ST.signalled[t.target] != _|_}).out}]
		"""
			      IF NEW."\(ST.field)" = '\(t.delivery)' AND \(_kind)\(_guard) THEN
			\(strings.Join(_exit, "\n"))
			        NEW."\(ST.field)" := '\(t.target)';
			\(strings.Join(list.Concat([_actions, _entry, _enter]), "\n"))
			        RETURN NEW;
			      END IF;
			"""
	}]

	// Only the outcome the airlock recorded leaves an invoking state, so no other
	// writer can forge one. A read's answer is set for the airlock's own
	// transaction (mecha's airlock.ts deliverRead), believed only from the
	// session that owns the airlock's schema, and only for this row and the
	// entry it still waits on, which its incarnation and count name; an answer
	// to an earlier entry, or to an earlier row under its key, is skipped.
	_outcomeCheck: [
		if _invoking if ST.invokes[ST.name].request == _|_ {
			_key:       (#ledgerKeySql & {effect: ST.invokes[ST.name], rec: "OLD"}).out
			_stateLits: strings.Join([for s in list.SortStrings([for k, _ in ST.states if ST.invokes[k] == _|_ {k}]) {(#sqlLit & {v: s}).out}], ", ")
			"""
				      IF coalesce(current_setting('airlock.ending', true), '') <> ''
				        AND pg_has_role(session_user, (SELECT nspowner FROM pg_namespace WHERE nspname = 'airlock'), 'MEMBER') THEN
				        IF current_setting('airlock.ending', true) IS DISTINCT FROM jsonb_build_object('key', \(_key), 'target', NEW."\(ST.field)")::text THEN
				          RAISE EXCEPTION '% leaves \(ST.name) only by the recorded outcome of %', '\(ST.table)', \(_key) USING ERRCODE = 'check_violation';
				        END IF;
				        IF NEW."\(ST.field)" IS NULL OR NEW."\(ST.field)" NOT IN (\(_stateLits)) THEN
				          RAISE EXCEPTION 'invalid transition on % from % to %', '\(ST.table)', OLD."\(ST.field)", NEW."\(ST.field)" USING ERRCODE = 'check_violation';
				        END IF;
				        EXECUTE 'SELECT EXISTS (SELECT 1 FROM "airlock"."external_effect_ledger" WHERE "key" = $1 AND "ended"->>''target'' = $2)'
				          INTO ending_ok USING \(_key), NEW."\(ST.field)";
				        IF NOT ending_ok THEN
				          RAISE EXCEPTION '% leaves \(ST.name) only by the recorded outcome of %', '\(ST.table)', \(_key) USING ERRCODE = 'check_violation';
				        END IF;
				        PERFORM set_config('airlock.ending', 'ended', true);
				        RETURN NEW;
				      END IF;
				      SELECT l."outcome" INTO outcome FROM "airlock"."external_effect_ledger" l WHERE l."key" = \(_key);
				      IF outcome IS NULL OR outcome->>'target' IS DISTINCT FROM NEW."\(ST.field)" THEN
				        RAISE EXCEPTION '% leaves \(ST.name) only by the recorded outcome of %', '\(ST.table)', \(_key) USING ERRCODE = 'check_violation';
				      END IF;
				"""
		},
		if _invoking if ST.invokes[ST.name].request != _|_ {
			_x:   ST.invokes[ST.name]
			_row: "jsonb_build_object(" + strings.Join([for f in ST.pk {"'\(f)', OLD.\"\(f)\""}], ", ") + ")"
			"""
				      IF session_user = (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'airlock') THEN
				        outcome := nullif(current_setting('airlock.read', true), '')::jsonb;
				      END IF;
				      IF outcome IS NULL OR outcome->>'effect' IS DISTINCT FROM '\(_x.name)' OR outcome->'row' IS DISTINCT FROM \(_row) OR outcome->>'target' IS DISTINCT FROM NEW."\(ST.field)" THEN
				        RAISE EXCEPTION '% leaves \(ST.name) only by the answer of the read %', '\(ST.table)', '\(_x.name)' USING ERRCODE = 'check_violation';
				      END IF;
				      IF outcome->>'n' IS DISTINCT FROM OLD."\(_x.count)"::text OR outcome->>'incarnation' IS DISTINCT FROM OLD."\(_x.incarnation)"::text THEN
				        RETURN NULL;
				      END IF;
				"""
		},
		"",
	][0]

	_normalBlock: """
		    IF OLD."\(ST.field)" = '\(ST.name)' THEN
		\(_outcomeCheck)
		\([if ST.cortex {"@PRONTO_XSTATE'" + base64.Encode(null, json.Marshal(_directRecipe)) + "'"}, ""][0])
		\(strings.Join(_outcomeBranches, "\n"))
		\(strings.Join(_transitionBranches, "\n"))
		      RAISE EXCEPTION 'invalid transition on % from % to %', '\(ST.table)', OLD."\(ST.field)", NEW."\(ST.field)" USING ERRCODE = 'check_violation';
		    END IF;
		"""

	out:      [if _isFinal {_finalBlock}, _normalBlock][0]
	dispatch: _dispatchBlock
}

#cortexRuntimeSql: """
	CREATE SCHEMA IF NOT EXISTS cortex_runtime;
	REVOKE ALL ON SCHEMA cortex_runtime FROM PUBLIC;
	CREATE TABLE IF NOT EXISTS cortex_runtime.dispatch_frame (
	  backend integer NOT NULL, xid bigint NOT NULL, relation oid NOT NULL, depth integer NOT NULL,
	  machine text NOT NULL, row_key text NOT NULL, event text NOT NULL, payload jsonb NOT NULL,
	  PRIMARY KEY (backend, xid, relation, depth, machine, row_key)
	);
	CREATE TABLE IF NOT EXISTS cortex_runtime.draining (
	  backend integer NOT NULL, xid bigint NOT NULL, name text NOT NULL,
	  dirty boolean NOT NULL DEFAULT false,
	  depth integer NOT NULL DEFAULT 0, flushing boolean NOT NULL DEFAULT false,
	  pending text[] NOT NULL DEFAULT '{}',
	  PRIMARY KEY (backend, xid, name)
	);
	ALTER TABLE cortex_runtime.draining ADD COLUMN IF NOT EXISTS dirty boolean NOT NULL DEFAULT false;
	ALTER TABLE cortex_runtime.draining ADD COLUMN IF NOT EXISTS depth integer NOT NULL DEFAULT 0;
	ALTER TABLE cortex_runtime.draining ADD COLUMN IF NOT EXISTS flushing boolean NOT NULL DEFAULT false;
	ALTER TABLE cortex_runtime.draining ADD COLUMN IF NOT EXISTS pending text[] NOT NULL DEFAULT '{}';
	ALTER TABLE cortex_runtime.dispatch_frame ENABLE ROW LEVEL SECURITY;
	ALTER TABLE cortex_runtime.draining ENABLE ROW LEVEL SECURITY;
	DO $$
	DECLARE g record;
	BEGIN
	  FOR g IN
	    SELECT DISTINCT 'SCHEMA' AS kind, quote_ident(n.nspname) AS name, a.grantee
	      FROM pg_namespace n, aclexplode(n.nspacl) a
	      WHERE n.nspname = 'cortex_runtime' AND a.grantee <> n.nspowner
	    UNION
	    SELECT DISTINCT 'TABLE', 'cortex_runtime.' || quote_ident(c.relname), a.grantee
	      FROM pg_class c, aclexplode(c.relacl) a
	      WHERE c.oid IN ('cortex_runtime.dispatch_frame'::regclass, 'cortex_runtime.draining'::regclass) AND a.grantee <> c.relowner
	  LOOP
	    EXECUTE format('REVOKE ALL ON %s %s FROM %s', g.kind, g.name,
	      CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(g.grantee)) END);
	  END LOOP;
	END $$;
	"""

#cortexRuntimeExemptSql: """
	INSERT INTO mecha.rls_exempt VALUES
	  ('cortex_runtime.dispatch_frame', 'private owner-only dispatch state; app roles have no access'),
	  ('cortex_runtime.draining', 'private owner-only drain state; app roles have no access')
	ON CONFLICT (table_name) DO UPDATE SET reason = EXCLUDED.reason;
	"""

#mechaMachineSql: {
	let S = self
	machine:  #MechaMachine
	entities: {[string]: _}
	effects: [string]: #ExternalEffect
	// The app's signals: a read's state one's event enters admits its move.
	signals: {[string]: _} | *{}
	runtime: *true | bool
	// The step that installs it, which a changed interpreter names.
	step: *"010_machines.sql" | string

	_table: [if S.entities[S.machine.entity] != _|_ {S.entities[S.machine.entity].table}, S.machine.entity][0]

	_stateMachineSql: [if S.machine["states"] != _|_ {
		_field:  S.machine.field
		_fnName: "trg_\(_table)_\(_field)_machine"

		_stateNames:   [for s, _ in S.machine.states {s}]
		_stateLitList: [for s in _stateNames {"'\(s)'"}]
		_checkConstraint: """
			ALTER TABLE "\(_table)" DROP CONSTRAINT IF EXISTS "\(_table)_\(_field)_check";
			ALTER TABLE "\(_table)" ADD CONSTRAINT "\(_table)_\(_field)_check" CHECK ("\(_field)" IN (\(strings.Join(_stateLitList, ", ")))) NOT VALID;
			"""

		_invokes:       {for sName, sBody in S.machine.states if sBody["invoke"] != _|_ {(sName): S.effects[sBody.invoke.src]}}
		_signalled:     {for _, sg in S.signals if sg.machine == S.machine.name for _, sBody in S.machine.states if sBody.on != _|_ if sBody.on[sg.event] != _|_ if (sBody.on[sg.event] & string) != _|_ {(sBody.on[sg.event]): true}}
		_hasInvoke:     len([for _, _ in _invokes {true}]) > 0
		_hasClaims:     len([for _, x in _invokes if x.request == _|_ {x}]) > 0
		_hasTimers:     S.machine._timed
		_cortex:        S.machine.cortex != _|_
		_declare:       [if _hasInvoke || _hasTimers || _cortex {"DECLARE\n" + strings.Join([if _hasInvoke {"  outcome jsonb;\n"}, if _hasClaims {"  ending_ok boolean;\n"}, if len([for _, x in _invokes if x.request != _|_ {x}]) > 0 {"  read_input jsonb;\n"}, if _hasTimers {"  timer_delay text;\n  timer_branch integer;\n"}, if _cortex {"  cortex_event text;\n  cortex_payload jsonb;\n  cortex_rows integer;\n  cortex_changed integer := 0;\n"}], "")}, ""][0]
		_timerContext:  [if _hasTimers {"  IF TG_OP = 'UPDATE' THEN\n" + (#TimerContextSql & {machine: S.machine.name, field: _field, pk: _pk, rec: "OLD"}).out + "\n  END IF;\n"}, ""][0]
		_sameStateGate: [if _hasTimers {" AND timer_delay IS NULL"}, ""][0]
		_entityName:    [if S.entities[S.machine.entity] != _|_ {S.machine.entity}, for en, e in S.entities if e.table == S.machine.entity {en}][0]
		_pk:            [for f in S.entities[_entityName].fields if f.pk != _|_ if f.pk {f.name}]
		_initialEnter:  [if _invokes[S.machine.initial] != _|_ {(#invokeEnterSql & {effect: _invokes[S.machine.initial], state: S.machine.initial, pk: _pk, field: _field, signalled: _signalled[S.machine.initial] != _|_}).out + "\n"}, ""][0]
		_initialActions: [for a in S.machine.states[S.machine.initial]._entryChecked {
			(#mechaActionSql & {action: a, op: "INSERT"}).out + "\n"
		}]
		// A row in an invoking state is the ledger's instance until its outcome
		// lands: its key fields and primary key stay as the ledger holds them,
		// and it is not deleted, or the outcome could never be delivered. A
		// read's row keeps what its request read until the answer lands, the
		// columns a raw input names among them, and is not deleted either, so
		// no row made again under its key meets an answer still on its way.
		// Its count and incarnation are the interpreter's: a row starts at
		// zero under a new incarnation, and no write sets either.
		_claims: {for sName, x in _invokes if x.request == _|_ {(sName): x}}
		_held: list.Concat([[for sName, x in _claims {
			_cols: list.SortStrings([for c, _ in {for f in list.Concat([x.key, _pk]) {(f): true}} {c}])
			_key:  (#ledgerKeySql & {effect: x, rec: "OLD"}).out
			"""
				  IF TG_OP = 'UPDATE' AND OLD."\(_field)" = '\(sName)' AND (\(strings.Join([for c in _cols {"OLD.\"\(c)\" IS DISTINCT FROM NEW.\"\(c)\""}], " OR "))) THEN
				    RAISE EXCEPTION '% in \(sName) keeps its key until the outcome of %', '\(_table)', \(_key) USING ERRCODE = 'check_violation';
				  END IF;
				"""
		}], [for sName, x in _invokes if x.request != _|_ {
			_named: list.Concat([
				[for _, v in x.input if (v & string) != _|_ if strings.HasPrefix(v, "NEW.") {strings.TrimPrefix(v, "NEW.")}],
				// A raw input's row references, as PostgreSQL reads them: NEW in any
				// case, a quoted name kept, an unquoted one folded; one that reads
				// the whole row holds every field.
				for _, v in x.input if (v & {raw: string}) != _|_
				let refs = [if regexp.Match("(?i)\\bnew\\s*\\.", v.raw) for m in regexp.FindAll("(?i)\\bnew\\s*\\.\\s*(\"[^\"]+\"|[A-Za-z_][A-Za-z0-9_$]*)", v.raw, -1) {m}]
				let whole = len([if regexp.Match("(?i)\\bnew\\b", v.raw) for m in regexp.FindAll("(?i)\\bnew\\b", v.raw, -1) {m}]) > len(refs) {
					list.Concat([
						[if whole for f in _entity.fields {f.name}],
						[for m in refs let name = regexp.ReplaceAll("(?i)^new\\s*\\.\\s*", m, "") {
							[if strings.HasPrefix(name, "\"") {strings.Trim(name, "\"")}, strings.ToLower(name)][0]
						}],
					])
				},
			])
			// The entity's own fields alone, a name inside a string literal being
			// none; the state and count fields are the machine's, which the
			// answer moves.
			_fieldSet: {for f in _entity.fields {(f.name): true}}
			_cols:     list.SortStrings([for c, _ in {for f in list.Concat([_pk, list.FlattenN(_named, 1)]) if _fieldSet[f] != _|_ if f != _field if f != x.count if f != x.incarnation {(f): true}} {c}])
			"""
				  IF TG_OP = 'UPDATE' AND OLD."\(_field)" = '\(sName)' AND (\(strings.Join([for c in _cols {"OLD.\"\(c)\" IS DISTINCT FROM NEW.\"\(c)\""}], " OR "))) THEN
				    RAISE EXCEPTION '% in \(sName) keeps what its read asked until the answer of %', '\(_table)', '\(x.name)' USING ERRCODE = 'check_violation';
				  END IF;
				"""
		}], [for c, _ in {for _, x in _invokes if x.request != _|_ {(x.incarnation): true}} {
			"""
				  IF TG_OP = 'INSERT' THEN
				    NEW."\(c)" := machine_uuid();
				  ELSIF NEW."\(c)" IS DISTINCT FROM OLD."\(c)" THEN
				    RAISE EXCEPTION '% names its incarnation in \(c), which only its machine writes', '\(_table)' USING ERRCODE = 'check_violation';
				  END IF;
				"""
		}], [for c, _ in {for _, x in _invokes if x.request != _|_ {(x.count): true}} {
			"""
				  IF TG_OP = 'INSERT' THEN
				    NEW."\(c)" := 0;
				  ELSIF NEW."\(c)" IS DISTINCT FROM OLD."\(c)" THEN
				    RAISE EXCEPTION '% counts its entries in \(c), which only its machine writes', '\(_table)' USING ERRCODE = 'check_violation';
				  END IF;
				"""
		}]])
		_deleteBlock: [if _hasInvoke {
			"""
				  IF TG_OP = 'DELETE' THEN
				    IF OLD."\(_field)" IN (\(strings.Join([for sName, _ in _invokes {"'\(sName)'"}], ", "))) THEN
				      RAISE EXCEPTION '% in % awaits an outcome and is not deleted', '\(_table)', OLD."\(_field)" USING ERRCODE = 'check_violation';
				    END IF;
				    RETURN OLD;
				  END IF;

				"""
		}, ""][0]
		_ops:    [if _hasInvoke {"INSERT OR UPDATE OR DELETE"}, "INSERT OR UPDATE"][0]
		_entity: S.entities[_entityName]
		_stashes: [for name, _ in {for _, x in _invokes for f in x._fieldSecrets {(f): true}} for f in _entity.fields if f.name == name {
			(#secretStashSql & {table: _table, pk: _pk, field: f}).out
		}]
		// A ledger key is a field's text, which for a date or time is the
		// session's to spell; pinned, so the claim's key and the outcome
		// check's are one.
		_locale: [if _hasInvoke || _hasTimers {"\nSET TimeZone = 'UTC'\nSET DateStyle = 'ISO, YMD'"}, ""][0]

		_cortexStates: {if _cortex for name, state in S.machine.states {
			(name): {
				if state.type != _|_ {type: state.type}
				entry: list.Concat([
					[for a in state._entryChecked {(#mechaActionSql & {action: a, op: "UPDATE", track: true}).out}],
					[if _invokes[name] != _|_ {(#invokeEnterSql & {effect: _invokes[name], state: name, pk: _pk, field: _field, signalled: _signalled[name] != _|_}).out}],
				])
				exit: [for a in state._exitChecked {(#mechaActionSql & {action: a, op: "UPDATE", track: true}).out}]
			}
		}}
		_statesSql: [for sName, _ in S.machine.states {
			#mechaStateSql & {
				table:        _table
				field:        _field
				name:         sName
				states:       S.machine.states
				timed:        _hasTimers
				invokes:      _invokes
				signalled:    _signalled
				pk:           _pk
				cortex:       _cortex
				cortexStates: _cortexStates
				sourceEvents: [if _cortex {S.machine.cortex.sourceEvents}, []][0]
			}
		}]
		_stateBlocks:    [for s in _statesSql {s.out}]
		_dispatchBlocks: [if _cortex for s in _statesSql {s.dispatch}]
		_frameRead: [if _cortex {
			"""
				  IF TG_OP = 'UPDATE' THEN
				    DELETE FROM cortex_runtime.dispatch_frame WHERE backend = pg_backend_pid() AND xid = txid_current() AND relation = TG_RELID AND depth = pg_trigger_depth() AND machine = '\(S.machine.cortex.id)' AND row_key = OLD."\(_pk[0])"::text
				      RETURNING event, payload INTO cortex_event, cortex_payload;
				    IF FOUND THEN
				\(strings.Join(_dispatchBlocks, "\n"))
				      RETURN NULL;
				    END IF;
				  END IF;
				"""
		}, ""][0]

		_triggerBody: """
			CREATE OR REPLACE FUNCTION "\(_fnName)"() RETURNS trigger
			LANGUAGE plpgsql
			SECURITY DEFINER
			SET search_path = public, pg_catalog\(_locale) AS $$
			\(_declare)BEGIN
			\(_deleteBlock)\(_timerContext)\(strings.Join([for h in _held {h + "\n"}], ""))\(_frameRead)  IF TG_OP = 'UPDATE' AND OLD."\(_field)" = NEW."\(_field)"\(_sameStateGate) THEN
			    RETURN NEW;
			  END IF;

			  IF TG_OP = 'INSERT' THEN
			    IF NEW."\(_field)" <> '\(S.machine.initial)' THEN
			      -- A seed restores its row in the state it names, entering
			      -- nothing (900_seed.sql marks its session as seeding). Any
			      -- session may set the mark, so it counts only where the session
			      -- logged in as the table's owner, as the seed's runner does; a
			      -- client logs in as authenticator.
			      IF coalesce(current_setting('pronto.seed', true), '') = 'on'
			        AND pg_has_role(session_user, (SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID), 'MEMBER') THEN
			        RETURN NEW;
			      END IF;
			      RAISE EXCEPTION 'new % must start in initial state % (got %)', '\(_table)', '\(S.machine.initial)', NEW."\(_field)" USING ERRCODE = 'check_violation';
			    END IF;
			\(strings.Join(_initialActions, ""))\(_initialEnter)    RETURN NEW;
			  END IF;

			  IF TG_OP = 'UPDATE' THEN
			\(strings.Join(_stateBlocks, "\n"))
			  END IF;

			  RETURN NEW;
			END $$;

			DROP TRIGGER IF EXISTS "\(_fnName)" ON "\(_table)";
			CREATE TRIGGER "\(_fnName)"
			  BEFORE \(_ops) ON "\(_table)"
			  FOR EACH ROW
			  EXECUTE FUNCTION "\(_fnName)"();
			"""

		[if _cortex && S.runtime {#cortexRuntimeSql + "\n\n"}, ""][0] + _checkConstraint + "\n\n" + strings.Join([for x in _stashes {x + "\n\n"}], "") + _triggerBody + [if _hasTimers {"\n\n" + (#MachineTimerSql & {machine: S.machine, table: _table, pk: _pk}).out}, ""][0]
	}, ""][0]

	_lifecycleMachineSql: [if S.machine["on"] != _|_ {
		_fnName: "trg_\(_table)_\(S.machine.name)_reducer"
		_entity: [for en, e in S.entities if en == S.machine.entity || e.table == S.machine.entity {e}][0]
		_branches: [for op, tr in S.machine._on {
			let row = [if op == "delete" {"OLD"}, "NEW"][0]
			"""
				  IF TG_OP = '\(strings.ToUpper(op))' THEN
				\((#lifecycleGuardSql & {e: _entity, guards: tr.guard, "row": row}).out)
				\(strings.Join([for a in tr.actions {(#mechaActionSql & {action: a, "op": strings.ToUpper(op)}).out}], "\n"))
				    RETURN \(row);
				  END IF;
				"""
		}]
		_timing: [if S.machine["timing"] != _|_ {S.machine.timing}, "AFTER"][0]
		// The columns a composition copies from its parent. An update that
		// changes nothing else is the parent's handover or regrouping reaching
		// the row, and no write of the row's to judge.
		_copied: [if _entity.access != _|_ if _entity.access.scope == "folder" for c in list.Concat([["scope_id"], [
			if S.entities[_entity.access.parent].access.groups != _|_ for g in S.entities[_entity.access.parent].access.groups if g.of != _|_ {"group_\(g.group)"},
		]]) {"'\(c)'"}]
		_copy: [if len(_copied) > 0 {
			"""
				  IF TG_OP = 'UPDATE' AND to_jsonb(NEW) - 'txid' IS DISTINCT FROM to_jsonb(OLD) - 'txid'
				     AND to_jsonb(NEW) - ARRAY['txid', \(strings.Join(_copied, ", "))] = to_jsonb(OLD) - ARRAY['txid', \(strings.Join(_copied, ", "))] THEN
				    RETURN NEW;
				  END IF;

				"""
		}, ""][0]
		"""
			CREATE OR REPLACE FUNCTION "\(_fnName)"() RETURNS trigger
			LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
			DECLARE
			  items jsonb;
			  event jsonb;
			  v text;
			  sender uuid;
			BEGIN
			\(_copy)  items := CASE WHEN TG_OP IN ('UPDATE', 'DELETE') THEN jsonb_build_array(to_jsonb(OLD)) ELSE '[]'::jsonb END;
			  -- The origin is who sent the write, as a mecha rule's event names its
			  -- sender; a write the service makes has none, nor one another trigger
			  -- makes, as a handover's grant. Asked of the token's role, since the
			  -- function runs as its owner, and before its subject is read: a
			  -- service token's need not be a person's id. A setting a request set
			  -- LOCAL reads back as '' once its transaction ends, not NULL.
			  IF pg_trigger_depth() = 1 AND nullif(current_setting('request.jwt.claims', true), '')::json->>'role' = 'app_user' THEN
			    sender := auth_uid();
			  END IF;
			  event := jsonb_build_object('type', lower(TG_OP), 'row', CASE WHEN TG_OP = 'DELETE' THEN to_jsonb(OLD) ELSE to_jsonb(NEW) END)
			    || CASE WHEN sender IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('_origin', 'user:' || sender) END;
			\(strings.Join(_branches, "\n"))
			  RETURN COALESCE(NEW, OLD);
			END $$;

			REVOKE EXECUTE ON FUNCTION "\(_fnName)"() FROM PUBLIC;
			DROP TRIGGER IF EXISTS "\(_fnName)" ON "\(_table)";
			CREATE TRIGGER "\(_fnName)"
			  \(_timing) INSERT OR UPDATE OR DELETE ON "\(_table)"
			  FOR EACH ROW EXECUTE FUNCTION "\(_fnName)"();
			"""
	}, ""][0]

	_compiledSql:   [if S.machine["states"] != _|_ {_stateMachineSql}, _lifecycleMachineSql][0]
	_signature:     hex.Encode(sha256.Sum256(_compiledSql))
	_timerFunction: [if S.machine._timed {"trg_\(_table)_\(S.machine.field)_timer_arm"}, ""][0]
	_timerCheck: [if S.machine._timed {
		"""
			DO $$ BEGIN
			  IF obj_description(to_regprocedure('"\(_timerFunction)"()'), 'pg_proc') IS DISTINCT FROM '\(_signature)' THEN
			    RAISE EXCEPTION 'machine \(S.machine.name) timer interpreter differs from the program: migrate \(S.step) and existing state-entry deadlines before starting';
			  END IF;
			END $$;
			"""
	}, ""][0]
	out: _compiledSql + [if S.machine._timed {"\nCOMMENT ON FUNCTION \"\(_timerFunction)\"() IS '\(_signature)';"}, ""][0]
}

// A jsonb_build_object over a map of input values: "NEW.<col>"/"OLD.<col>"
// read the row, {raw: sql} is an expression, anything else a literal.
#jsonbObjectSql: {
	let J = self
	values: {[string]: _}
	out: [if len(J.values) > 0 {
		"jsonb_build_object(" + strings.Join([for k, v in J.values {
			_valSql: [
				if (v & {raw: string}) != _|_ {(v & {raw: string}).raw},
				if (v & string) != _|_ if strings.HasPrefix((v & string), "NEW.") || strings.HasPrefix((v & string), "OLD.") {strings.SplitN((v & string), ".", 2)[0] + ".\"" + strings.SplitN((v & string), ".", 2)[1] + "\""},
				if (v & string) != _|_ if !strings.HasPrefix((v & string), "NEW.") && !strings.HasPrefix((v & string), "OLD.") {"'" + strings.Replace((v & string), "'", "''", -1) + "'"},
				if (v & bool) != _|_ {[if (v & bool) {"true"}, "false"][0]},
				if (v & number) != _|_ {"\(v)"},
				if (v & {...}) != _|_ {"'" + strings.Replace(json.Marshal(v), "'", "''", -1) + "'::jsonb"},
				if (v & [...]) != _|_ {"'" + strings.Replace(json.Marshal(v), "'", "''", -1) + "'::jsonb"},
				"null",
			][0]
			"'" + strings.Replace(k, "'", "''", -1) + "', " + _valSql
		}], ", ") + ")"
	}, "'{}'::jsonb"][0]
}

// A secret field's write (#Field.secret): the sealed value moves to the
// airlock's secret table under the row's primary key, as the ledger names the
// row, and the row keeps NULL. The first trigger, which fires before any other
// since a table's triggers fire in the order of their names and a digit sorts
// before every name the program gives one, refuses what is not sealed (mecha's
// seal.ts SEALED) without repeating it, so a client that sends a PIN in the
// clear has it in no table and no error; it then holds the sealed value for the
// transaction alone and empties the column, so no other trigger, nor an error
// one raises, sees even the ciphertext. The second, after the write, keeps it
// only for a row the write did write: an insert that ON CONFLICT DO NOTHING
// turned away, onto another reader's row, keeps nothing. The table is mecha's
// (services/airlock/seal-tables.ts), in a schema only its owner may use. The
// airlock deletes the value in the commit that settles the effect and reads
// nothing past five minutes (seal.ts SEAL_TTL_SECONDS); what expired unread is
// swept by the airlock and by every write here, so a scaled-to-zero airlock is
// not all that clears it.
#secretStashSql: {
	let X = self
	table: string
	pk:    [...string]
	field: _
	_f:    X.field.name
	_fn:   "trg_\(X.table)_\(_f)_secret"
	_kept: "trg_\(X.table)_\(_f)_secret_kept"
	// The transaction's own setting, by the row: a value set LOCAL is gone at
	// its end, written or not.
	_held: "'pronto_secret.k' || md5('\(X.table)' || chr(10) || '\(_f)' || chr(10) || NEW.\"\(X.pk[0])\"::text)"
	out: """
		CREATE OR REPLACE FUNCTION "\(_fn)"() RETURNS trigger
		LANGUAGE plpgsql
		SECURITY DEFINER
		SET search_path = public, pg_catalog AS $$
		BEGIN
		  IF NEW."\(_f)" IS NOT NULL AND (NEW."\(_f)" !~ '^(?:seal1\\.[A-Za-z0-9_-]{16}\\.(?:[A-Za-z0-9_-]{128}){4}|seal2\\.[A-Za-z0-9_-]{16}\\.(?:[A-Za-z0-9_-]{128}){4}\\.[A-Za-z0-9_-]{16}\\.[A-Za-z0-9_-]{22,}|seal3\\.[A-Za-z0-9_-]{16}\\.(?:[A-Za-z0-9_-]{166}){9}\\.[A-Za-z0-9_-]{22,})$' OR length(NEW."\(_f)") > CASE WHEN left(NEW."\(_f)", 6) = 'seal3.' THEN \(#SecretMaxLength) ELSE 22420 END) THEN
		    RAISE EXCEPTION '\(X.table).\(_f) takes a value sealed to the airlock''s key, and this one is not' USING ERRCODE = 'invalid_parameter_value';
		  END IF;
		  -- Every row an insert offers is marked, sealed value or not: one write
		  -- offering a row twice, a conflict turning one away, would hand one
		  -- offer's value to the other's row.
		  IF TG_OP = 'INSERT' THEN
		    IF coalesce(current_setting(\(_held), true), '') <> '' THEN
		      RAISE EXCEPTION '\(X.table) is offered one row twice in one transaction, which a secret field cannot tell apart' USING ERRCODE = 'cardinality_violation';
		    END IF;
		    PERFORM set_config(\(_held), coalesce(NEW."\(_f)", '-'), true);
		  ELSIF NEW."\(_f)" IS NOT NULL THEN
		    PERFORM set_config(\(_held), NEW."\(_f)", true);
		  END IF;
		  NEW."\(_f)" := NULL;
		  RETURN NEW;
		END $$;

		CREATE OR REPLACE FUNCTION "\(_kept)"() RETURNS trigger
		LANGUAGE plpgsql
		SECURITY DEFINER
		SET search_path = public, pg_catalog AS $$
		DECLARE
		  sealed text := current_setting(\(_held), true);
		BEGIN
		  PERFORM set_config(\(_held), '', true);
		  IF sealed ~ '^seal[123]\\.' THEN
		    DELETE FROM "airlock"."secret" WHERE "expires_at" <= clock_timestamp();
		    INSERT INTO "airlock"."secret" ("tbl", "row", "field", "value", "expires_at")
		    VALUES ('\(X.table)', \((#ledgerRowSql & {pk: X.pk}).out), '\(_f)', sealed, clock_timestamp() + interval '\(#SecretTtlSeconds) seconds')
		    ON CONFLICT ("tbl", "row", "field") DO UPDATE SET "value" = EXCLUDED."value", "expires_at" = EXCLUDED."expires_at";
		  END IF;
		  RETURN NULL;
		END $$;

		REVOKE EXECUTE ON FUNCTION "\(_fn)"() FROM PUBLIC;
		REVOKE EXECUTE ON FUNCTION "\(_kept)"() FROM PUBLIC;
		DROP TRIGGER IF EXISTS "0_\(X.table)_\(_f)_secret" ON "\(X.table)";
		CREATE TRIGGER "0_\(X.table)_\(_f)_secret"
		  BEFORE INSERT OR UPDATE ON "\(X.table)"
		  FOR EACH ROW
		  EXECUTE FUNCTION "\(_fn)"();
		DROP TRIGGER IF EXISTS "0_\(X.table)_\(_f)_secret_kept" ON "\(X.table)";
		CREATE TRIGGER "0_\(X.table)_\(_f)_secret_kept"
		  AFTER INSERT OR UPDATE ON "\(X.table)"
		  FOR EACH ROW
		  EXECUTE FUNCTION "\(_kept)"();
		"""
}

// The longest sealed value (mecha's seal.ts SEALED), a seal3 envelope of
// SEAL_MAX_BYTES: past the 255 a regular expression's bound may say.
#SecretMaxLength: 23385

// How long a sealed value waits for its effect (mecha's seal.ts SEAL_TTL_SECONDS).
#SecretTtlSeconds: 300

// The instance's primary key, which the airlock's outcome UPDATE names.
#ledgerRowSql: {
	let R = self
	pk:  [...string]
	out: "jsonb_build_object(" + strings.Join([for f in R.pk {"'\(f)', NEW.\"\(f)\""}], ", ") + ")"
}

// The ledger key of an effect for the row `rec` (NEW or OLD) names.
#ledgerKeySql: {
	let K = self
	effect: _
	rec:    "NEW" | "OLD"
	// One field is the key as it is; several are JSON-encoded, so a ':' in a
	// value cannot make two instances read as one.
	_fields: [for f in K.effect.key {"\(K.rec).\"\(f)\"::text"}]
	out: [
		if len(K.effect.key) == 1 {"'\(K.effect.name):' || \(_fields[0])"},
		"'\(K.effect.name):' || jsonb_build_array(" + strings.Join(_fields, ", ") + ")::text",
	][0]
}

// Entering an invoking state: claim the ledger and enqueue the airlock's job in the
// transition's own commit, and re-arm the ticker's one-shot `airlock` row, so a
// cluster scaled to zero is woken for the job rather than owing it to a later
// schedule (mecha's airlock.sql seeds the row). The re-arm writes only a row not
// yet armed and never waits on one another transaction holds, so claims do not
// queue on the one row; a claim that skips the row while the ticker is ticking
// it is woken by that tick. A key already claimed was performed, so entering
// again under it is an error, never a second performance. The job's key is the
// ledger key's digest, airlock.job_key (mecha's services/airlock/job_key.sql):
// Graphile caps a key at 512 bytes, and a key field may carry a deck's every
// card.
// What Graphile may retry beyond an effect's attempts: the ledger's `entered`
// decides when an effect runs out (mecha's airlock.ts), and a run that fails
// before it counts, or a crash Graphile counted, must not exhaust the queue
// first. Graphile's own default.
#QueueHeadroom: 25

// A read is no claim: entering its state adds one to the row's count, and its
// job carries the row, that count, the row's incarnation, the journal key
// `<effect>:<row's key>:<incarnation>:<count>`, the input, evaluated once,
// and its digest. Graphile alone
// retries it, #ReadAttempts times. It spends its sink's credential, so a
// request's anonymous role enters its state no more than a write from no one
// would claim a charge. A signal's move is the door's own, of the one row and
// event it declares: `airlock.signal` names the table, the machine's state
// field, the row and the state entered for its update alone (#signalsSql), and a state a signal's event
// enters admits that move.
#ReadAttempts: 5

#recoveryDelaySeconds: {
	delay: =~"^[1-9][0-9]*(s|m|h|d)$"
	_mult: [
		if strings.HasSuffix(delay, "d") {86400},
		if strings.HasSuffix(delay, "h") {3600},
		if strings.HasSuffix(delay, "m") {60},
		1,
	][0]
	out: strconv.Atoi(strings.TrimRight(delay, "smhd")) * _mult
}

#stepUpSql: {
	trusted: *"false" | string
	policy: omnishell.#StepUp
	_seconds: strconv.Atoi(strings.TrimRight(policy.maxAge, "sm")) * [if strings.HasSuffix(policy.maxAge, "m") {60}, 1][0]
	_claims: "nullif(current_setting('request.jwt.claims', true), '')::jsonb"
	out: """
		        IF NOT (\(trusted)) AND current_setting('role', true) IS DISTINCT FROM 'service'
		           AND NOT (current_setting('role', true) = 'none' AND session_user = (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'airlock')) THEN
		          IF NOT coalesce(
		            (\(_claims)->>'sub') <> '' AND (\(_claims)->>'acr') IS DISTINCT FROM '0'
		            AND (\(_claims)->'amr') @> '["mfa"]'::jsonb
		            \([if policy.level == "strong" {"AND (" + _claims + "->>'acr') = 'phr'"}, ""][0])
		            AND CASE WHEN jsonb_typeof(\(_claims)->'auth_time') = 'number'
		              THEN (\(_claims)->>'auth_time')::numeric BETWEEN floor(extract(epoch FROM statement_timestamp())) - \(_seconds) AND floor(extract(epoch FROM statement_timestamp())) + 30
		              ELSE false END, false) THEN
		            RAISE EXCEPTION 'insufficient_user_authentication' USING ERRCODE = 'PT401',
		              DETAIL = '{"level":"\(policy.level)","maxAge":"\(policy.maxAge)"}';
		          END IF;
		        END IF;
		"""
}

#invokeEnterSql: {
	let I = self
	effect: _
	state:  string
	pk:     [...string]

	// A signal's event enters the state (#mechaMachineSql's _signalled), of
	// the machine whose state field this is.
	signalled: *false | bool
	field:     *"" | string

	_wake: """
		        UPDATE "public"."schedule" SET "due_at" = date_trunc('milliseconds', clock_timestamp()), "last_tick_at" = NULL
		         WHERE "name" = 'airlock' AND "last_tick_at" IS NOT NULL
		           AND "name" IN (SELECT "name" FROM "public"."schedule" WHERE "name" = 'airlock' FOR UPDATE SKIP LOCKED);
		"""
	_input:  (#jsonbObjectSql & {values: I.effect.input}).out
	out:     [if I.effect._stepUp != _|_ {(#stepUpSql & {
		policy: I.effect._stepUp
		if I.signalled {
			trusted: "coalesce(current_setting('airlock.signal', true) = jsonb_build_array(TG_TABLE_NAME, '\(I.field)', \(_rowKey), '\(I.state)')::text, false)"
		}
	}).out + "\n"}, ""][0] + [if I.effect.request != _|_ {_read}, _claim][0]
	_n:      [if I.effect.request != _|_ {"NEW.\"\(I.effect.count)\""}, ""][0]
	_inc:    [if I.effect.request != _|_ {"NEW.\"\(I.effect.incarnation)\""}, ""][0]
	_rowKey: [if len(I.pk) == 1 {"NEW.\"\(I.pk[0])\"::text"}, "jsonb_build_array(" + strings.Join([for f in I.pk {"NEW.\"\(f)\"::text"}], ", ") + ")::text"][0]
	_read: """
		        IF current_setting('role', true) = 'anon'\([if I.signalled {" AND current_setting('airlock.signal', true) IS DISTINCT FROM jsonb_build_array(TG_TABLE_NAME, '\(I.field)', \(_rowKey), '\(I.state)')::text"}, ""][0]) THEN
		          RAISE EXCEPTION 'read % is asked by a signed-in writer, and the request names none', '\(I.effect.name)' USING ERRCODE = 'insufficient_privilege';
		        END IF;
		        \(_n) := coalesce(\(_n), 0) + 1;
		        read_input := \(_input);
		        PERFORM graphile_worker.add_job('external_read', json_build_object('effect', '\(I.effect.name)', 'row', \((#ledgerRowSql & {pk: I.pk}).out), 'n', \(_n), 'incarnation', \(_inc), 'key', '\(I.effect.name):' || \(_rowKey) || ':' || \(_inc) || ':' || \(_n), 'input', read_input, 'digest', md5(read_input::text)), max_attempts => \(#ReadAttempts));
		\(_wake)
		"""
	_key: [if I.effect.request == _|_ {(#ledgerKeySql & {effect: I.effect, rec: "NEW"}).out}, ""][0]
	_claim: """
		        INSERT INTO "airlock"."external_effect_ledger" ("key", "effect", "row", "input")
		        VALUES (\(_key), '\(I.effect.name)', \((#ledgerRowSql & {pk: I.pk}).out), \((#jsonbObjectSql & {values: I.effect.input}).out))
		        ON CONFLICT ("key") DO NOTHING;
		        IF NOT FOUND THEN
		          RAISE EXCEPTION 'external effect % was already performed: entering \(I.state) again needs a new key', \(_key) USING ERRCODE = 'unique_violation';
		        END IF;
		        PERFORM graphile_worker.add_job('external_effect', json_build_object('key', \(_key)), job_key => airlock.job_key(\(_key)), max_attempts => \([if I.effect.request == _|_ {I.effect.attempts + #QueueHeadroom}, 0][0]));
		\(_wake)
		"""
}

// The one function both doors call for a signal (#Signal): the edge's object
// directly, the container's through PostgREST by `signal_in`, whose path the door
// states in a header since PostgREST's own is /rpc. The row is locked first, so a
// signal and an outcome cannot pass in the read. PT503 is PostgREST's way to a 503,
// and the edge's object reads the same code.
#signalsSql: {
	signals: {...}
	state:   {...}
	_branches: [for name, sg in signals {
		let m = state.mecha.rows[sg.machine]
		let ent = [for en, e in state.entities if en == m.entity || e.table == m.entity {e}][0]
		let pk = [for f in ent.fields if f.pk != _|_ if f.pk {f.name}][0]
		let idSql = [if sg.id.path != _|_ {"path_id"}, "body #>> '{\(strings.Join(sg.id.body, ","))}'"][0]
		let invoking = [for sn, st in m.states if st.invoke != _|_ {"'\(sn)'"}]

		// The signal authorizes this exact transition, including its external
		// effect, without granting other rows or machines the same authority.
		let targets = {for sn, st in m.states if st.invoke != _|_ {(sn): true}}
		let moves = [for sn, st in m.states if st.on != _|_ if st.on[sg.event] != _|_ {
			let update = "UPDATE \"\(ent.table)\" SET \"\(m.field)\" = '\(st.on[sg.event])', \"\(sg.count)\" = \"\(sg.count)\" + 1 WHERE \"\(pk)\" = row_key;"
			"""
				      IF state_now = '\(sn)' THEN
				        \([if targets[st.on[sg.event]] != _|_ {"PERFORM set_config('airlock.signal', jsonb_build_array('\(ent.table)', '\(m.field)', row_key::text, '\(st.on[sg.event])')::text, true);\n        \(update)\n        PERFORM set_config('airlock.signal', '', true);"}, update][0])
				        RETURN 'moved';
				      END IF;
				"""
		}]
		"""
			  IF name = '\(name)' THEN
			    DECLARE
			      row_key "\(ent.table)"."\(pk)"%TYPE;
			      state_now text;
			    BEGIN
			      BEGIN
			        row_key := \(idSql);
			      EXCEPTION WHEN data_exception THEN
			        RETURN 'ignored';
			      END;
			      IF row_key IS NULL THEN RETURN 'ignored'; END IF;
			      SELECT "\(m.field)"::text INTO state_now FROM "\(ent.table)" WHERE "\(pk)" = row_key FOR UPDATE;
			      IF NOT FOUND THEN RETURN 'ignored'; END IF;
			      \([if len(invoking) > 0 {"IF state_now IN (\(strings.Join(invoking, ", "))) THEN RAISE EXCEPTION 'a check of % is in flight', row_key USING ERRCODE = 'PT503'; END IF;"}, ""][0])
			\(strings.Join(moves, "\n"))
			      RETURN 'ignored';
			    END;
			  END IF;
			"""
	}]
	// A signal may move an entity whose table a later migration creates
	// (#laterEntityMigrations), after this script on a fresh database: the
	// body's types resolve when it first runs, not here.
	out: """
		SET LOCAL check_function_bodies = off;
		CREATE OR REPLACE FUNCTION airlock.signal(name text, path_id text, body json) RETURNS text
		LANGUAGE plpgsql
		SECURITY DEFINER
		SET search_path = public, pg_catalog AS $$
		BEGIN
		\(strings.Join(_branches, "\n"))
		  RAISE EXCEPTION 'no signal %', name USING ERRCODE = 'PT404';
		END $$;
		REVOKE ALL ON FUNCTION airlock.signal(text, text, json) FROM PUBLIC;
		CREATE OR REPLACE FUNCTION public.signal_in(json) RETURNS json
		LANGUAGE plpgsql
		SECURITY DEFINER
		SET search_path = public, pg_catalog AS $$
		DECLARE
		  parts text[] := string_to_array(current_setting('request.headers', true)::json ->> 'x-signal-path', '/');
		BEGIN
		  RETURN json_build_object('signal', airlock.signal(parts[3], parts[4], $1));
		END $$;
		REVOKE ALL ON FUNCTION public.signal_in(json) FROM PUBLIC;
		GRANT EXECUTE ON FUNCTION public.signal_in(json) TO anon;
		"""
}

// A write to the blob plane is a row first (mecha's authorized blob plane): whoever
// holds a session, a guest included, claims a key, and only the claimant may write it.
// Guests' ids are free, so what bounds them is the plane's whole budget of recent claims.
#blobClaimsSql: """
	CREATE SCHEMA IF NOT EXISTS blob_plane;
	REVOKE ALL ON SCHEMA blob_plane FROM PUBLIC;
	CREATE TABLE IF NOT EXISTS blob_plane.claim (
	  key text PRIMARY KEY,
	  owner uuid NOT NULL,
	  claimed_at timestamptz NOT NULL DEFAULT now(),
	  attached_at timestamptz
	);
	ALTER TABLE blob_plane.claim ADD COLUMN IF NOT EXISTS attached_at timestamptz;
	CREATE INDEX IF NOT EXISTS blob_claim_recent ON blob_plane.claim (claimed_at);
	CREATE INDEX IF NOT EXISTS blob_claim_owner ON blob_plane.claim (owner, claimed_at);
	CREATE OR REPLACE FUNCTION blob_plane.claim_key(who uuid, wanted text) RETURNS void
	LANGUAGE plpgsql
	SECURITY DEFINER
	SET search_path = public, pg_catalog AS $$
	DECLARE
	  holder uuid;
	  attached timestamptz;
	BEGIN
	  IF who IS NULL THEN RAISE EXCEPTION 'a claim needs a session' USING ERRCODE = 'PT401'; END IF;
	  IF wanted IS NULL OR wanted !~ '^[A-Za-z0-9-]{1,128}\\.[a-z0-9]{1,12}$' THEN
	    RAISE EXCEPTION 'not a blob key' USING ERRCODE = 'PT400';
	  END IF;
	  PERFORM pg_advisory_xact_lock(hashtext('blob_plane.claim'));
	  SELECT owner, attached_at INTO holder, attached FROM blob_plane.claim WHERE key = wanted;
	  IF holder = who AND attached IS NOT NULL THEN
	    RAISE EXCEPTION 'claim % is already attached', wanted USING ERRCODE = 'PT409';
	  END IF;
	  IF holder = who THEN RETURN; END IF;
	  IF FOUND THEN RAISE EXCEPTION 'another claim holds %', wanted USING ERRCODE = 'PT409'; END IF;
	  IF (SELECT count(*) FROM blob_plane.claim WHERE claimed_at > now() - interval '1 day') >= 100000
	    OR (SELECT count(*) FROM blob_plane.claim WHERE owner = who AND claimed_at > now() - interval '1 day') >= 1000 THEN
	    RAISE EXCEPTION 'too many recent claims' USING ERRCODE = 'PT429';
	  END IF;
	  INSERT INTO blob_plane.claim (key, owner) VALUES (wanted, who);
	END $$;
	CREATE OR REPLACE FUNCTION blob_plane.may_write(who uuid, wanted text) RETURNS boolean
	LANGUAGE sql STABLE
	SECURITY DEFINER
	SET search_path = public, pg_catalog AS $$
	  SELECT who IS NOT NULL AND EXISTS (SELECT 1 FROM blob_plane.claim WHERE key = wanted AND owner = who AND attached_at IS NULL)
	$$;
	CREATE OR REPLACE FUNCTION blob_plane.is_my_pending(who uuid, wanted text) RETURNS boolean
	LANGUAGE sql STABLE
	SECURITY DEFINER
	SET search_path = public, pg_catalog AS $$
	  SELECT who IS NOT NULL AND EXISTS (SELECT 1 FROM blob_plane.claim WHERE key = wanted AND owner = who AND attached_at IS NULL)
	$$;
	-- rclone serve s3 ignores If-None-Match; overlapping in-flight PUTs wait on Rule 6 (immutable versioned attach).
	CREATE OR REPLACE FUNCTION blob_plane.attach_key(who uuid, wanted text) RETURNS void
	LANGUAGE plpgsql
	SECURITY DEFINER
	SET search_path = public, pg_catalog AS $$
	BEGIN
	  IF who IS NULL THEN RAISE EXCEPTION 'an attach needs a session' USING ERRCODE = 'PT401'; END IF;
	  UPDATE blob_plane.claim
	     SET attached_at = now()
	   WHERE key = wanted AND owner = who AND attached_at IS NULL;
	  IF NOT FOUND THEN
	    RAISE EXCEPTION 'blob % is not your pending upload', wanted USING ERRCODE = 'PT403';
	  END IF;
	END $$;
	REVOKE ALL ON FUNCTION blob_plane.claim_key(uuid, text), blob_plane.may_write(uuid, text), blob_plane.is_my_pending(uuid, text), blob_plane.attach_key(uuid, text) FROM PUBLIC;
	CREATE OR REPLACE FUNCTION public.claim_upload() RETURNS void
	LANGUAGE plpgsql
	SECURITY DEFINER
	SET search_path = public, pg_catalog AS $$
	BEGIN
	  PERFORM blob_plane.claim_key(auth_uid(), (string_to_array(current_setting('request.headers', true)::json ->> 'x-blob-path', '/'))[3]);
	END $$;
	CREATE OR REPLACE FUNCTION public.upload_allowed(key text) RETURNS void
	LANGUAGE plpgsql STABLE
	SECURITY DEFINER
	SET search_path = public, pg_catalog AS $$
	BEGIN
	  IF NOT blob_plane.may_write(auth_uid(), key) THEN
	    RAISE EXCEPTION 'not this session''s claim' USING ERRCODE = 'PT403';
	  END IF;
	END $$;
	CREATE OR REPLACE FUNCTION public.is_my_pending_blob(key text) RETURNS boolean
	LANGUAGE sql STABLE
	SECURITY DEFINER
	SET search_path = public, pg_catalog AS $$
	  SELECT blob_plane.is_my_pending(auth_uid(), key)
	$$;
	CREATE OR REPLACE FUNCTION public.attach_blob(key text) RETURNS void
	LANGUAGE plpgsql
	SECURITY DEFINER
	SET search_path = public, pg_catalog AS $$
	BEGIN
	  PERFORM blob_plane.attach_key(auth_uid(), key);
	END $$;
	REVOKE ALL ON FUNCTION public.claim_upload(), public.upload_allowed(text), public.is_my_pending_blob(text), public.attach_blob(text) FROM PUBLIC;
	GRANT EXECUTE ON FUNCTION public.claim_upload(), public.upload_allowed(text), public.is_my_pending_blob(text), public.attach_blob(text) TO anon, app_user;
	"""

// The reader's consent and the ad click that brought them are rows, written by the
// terminal through the door under the session's own subject, guests included. The
// owner is the token's `sub`, never an argument; the tables are insert-only and no role
// but their owner holds a grant on them, so only the RPCs and the effects' inputs touch them.
// A consent row also keeps the browser's user agent and page, a website
// conversion's context where no ad click gives one, and when the reader chose
// (`chosen_at`, the terminal's clock as sent, the server's when absent). All
// three are optional, so an older terminal's call still records; an answer
// that repeats the owner's latest row is not a second one. The latest choice is
// the last the server received (`at`, stamped under the owner's lock), and a
// click is taken only while it grants advertising. app_user exists only for a
// program with sign-in, so the grants name the roles there are. Guests' ids
// are free, so each value's length and each owner's recent rows are bounded,
// though never so as to refuse a withdrawal of a standing grant: oversized
// context is dropped, not the choice. Both RPCs take one lock per owner, so a
// click reads the choice after any in flight. The DO block after each CREATE
// brings a live database's earlier shape to this one, and takes no lock where
// it already is.
#telemetrySql: """
	CREATE TABLE IF NOT EXISTS public.pronto_consent (
	  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	  owner text NOT NULL,
	  advertising text NOT NULL CHECK (advertising IN ('granted', 'denied')),
	  version text NOT NULL,
	  source text NOT NULL CHECK (source IN ('bar', 'gpc', 'none', 'renewal')),
	  at timestamptz NOT NULL DEFAULT now(),
	  user_agent text,
	  page text,
	  chosen_at timestamptz NOT NULL DEFAULT now()
	);
	DO $shape$
	BEGIN
	  IF NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = 'public.pronto_consent'::regclass AND attname = 'chosen_at' AND attnotnull) THEN
	    ALTER TABLE public.pronto_consent
	      ADD COLUMN IF NOT EXISTS user_agent text,
	      ADD COLUMN IF NOT EXISTS page text,
	      ADD COLUMN IF NOT EXISTS chosen_at timestamptz;
	    UPDATE public.pronto_consent SET chosen_at = at WHERE chosen_at IS NULL;
	    ALTER TABLE public.pronto_consent ALTER COLUMN chosen_at SET DEFAULT now(), ALTER COLUMN chosen_at SET NOT NULL;
	  END IF;
	  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'public.pronto_consent'::regclass AND conname = 'pronto_consent_source_check' AND pg_get_constraintdef(oid) LIKE '%''renewal''%') THEN
	    ALTER TABLE public.pronto_consent
	      DROP CONSTRAINT IF EXISTS pronto_consent_source_check,
	      ADD CONSTRAINT pronto_consent_source_check CHECK (source IN ('bar', 'gpc', 'none', 'renewal'));
	  END IF;
	END $shape$;
	CREATE INDEX IF NOT EXISTS pronto_consent_owner ON public.pronto_consent (owner, at);
	CREATE TABLE IF NOT EXISTS public.pronto_attribution (
	  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	  owner text NOT NULL,
	  network text NOT NULL CHECK (network IN ('google', 'meta')),
	  click_id text NOT NULL,
	  kind text NOT NULL CHECK (kind IN ('gclid', 'gbraid', 'wbraid', 'fbclid')),
	  landing text NOT NULL,
	  clicked_at timestamptz NOT NULL,
	  UNIQUE (owner, kind, click_id)
	);
	ALTER TABLE public.pronto_consent ENABLE ROW LEVEL SECURITY;
	ALTER TABLE public.pronto_attribution ENABLE ROW LEVEL SECURITY;
	DO $revoke$
	DECLARE g record;
	BEGIN
	  FOR g IN
	    SELECT DISTINCT c.oid::regclass AS name, a.grantee
	      FROM pg_class c, aclexplode(c.relacl) a
	      WHERE c.oid IN ('public.pronto_consent'::regclass, 'public.pronto_attribution'::regclass) AND a.grantee <> c.relowner
	  LOOP
	    EXECUTE format('REVOKE ALL ON %s FROM %s', g.name,
	      CASE WHEN g.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(g.grantee)) END);
	  END LOOP;
	END $revoke$;
	INSERT INTO mecha.rls_exempt VALUES
	  ('public.pronto_consent', 'consent evidence written only by record_consent as its owner; no other role holds a grant'),
	  ('public.pronto_attribution', 'ad clicks written only by record_attribution as its owner; no other role holds a grant')
	ON CONFLICT (table_name) DO UPDATE SET reason = EXCLUDED.reason;
	DROP FUNCTION IF EXISTS public.record_consent(text, text, text);
	DROP FUNCTION IF EXISTS public.record_consent(text, text, text, text, text);
	CREATE OR REPLACE FUNCTION public.record_consent(advertising text, version text, source text, user_agent text DEFAULT NULL, page text DEFAULT NULL, chosen_at timestamptz DEFAULT NULL) RETURNS void
	LANGUAGE plpgsql
	SECURITY DEFINER
	SET search_path = public, pg_catalog AS $$
	DECLARE
	  who text := nullif(current_setting('request.jwt.claims', true), '')::json ->> 'sub';
	BEGIN
	  IF who IS NULL OR who = '' THEN RAISE EXCEPTION 'consent needs a session' USING ERRCODE = 'PT401'; END IF;
	  IF version IS NULL OR char_length(version) NOT BETWEEN 1 AND 64 THEN
	    RAISE EXCEPTION 'consent value out of bounds' USING ERRCODE = 'PT400';
	  END IF;
	  PERFORM pg_advisory_xact_lock(hashtext('public.pronto_consent'), hashtext(who));
	  IF source = 'bar' AND EXISTS (SELECT 1 FROM (SELECT * FROM public.pronto_consent c WHERE c.owner = who ORDER BY c.at DESC LIMIT 1) l
	      WHERE l.source = 'bar' AND l.advertising = record_consent.advertising
	        AND l.version = record_consent.version AND l.chosen_at = record_consent.chosen_at) THEN
	    RETURN;
	  END IF;
	  IF (SELECT count(*) FROM public.pronto_consent c WHERE c.owner = who AND c.at > now() - interval '1 day') >= 100
	    AND NOT (advertising = 'denied'
	      AND (SELECT c.advertising FROM public.pronto_consent c WHERE c.owner = who ORDER BY c.at DESC LIMIT 1) = 'granted') THEN
	    RAISE EXCEPTION 'too many recent choices' USING ERRCODE = 'PT429';
	  END IF;
	  INSERT INTO public.pronto_consent (owner, at, advertising, version, source, user_agent, page, chosen_at)
	  VALUES (who, clock_timestamp(), advertising, version, source,
	    CASE WHEN char_length(user_agent) <= 1024 THEN user_agent END,
	    CASE WHEN char_length(page) <= 2048 THEN page END,
	    coalesce(chosen_at, now()));
	END $$;
	CREATE OR REPLACE FUNCTION public.record_attribution(kind text, click_id text, landing text, clicked_at timestamptz) RETURNS void
	LANGUAGE plpgsql
	SECURITY DEFINER
	SET search_path = public, pg_catalog AS $$
	DECLARE
	  who text := nullif(current_setting('request.jwt.claims', true), '')::json ->> 'sub';
	BEGIN
	  IF who IS NULL OR who = '' THEN RAISE EXCEPTION 'attribution needs a session' USING ERRCODE = 'PT401'; END IF;
	  IF click_id IS NULL OR char_length(click_id) NOT BETWEEN 1 AND 512 OR landing IS NULL OR char_length(landing) NOT BETWEEN 1 AND 2048 OR clicked_at IS NULL THEN
	    RAISE EXCEPTION 'click value out of bounds' USING ERRCODE = 'PT400';
	  END IF;
	  PERFORM pg_advisory_xact_lock(hashtext('public.pronto_consent'), hashtext(who));
	  IF coalesce((SELECT c.advertising FROM public.pronto_consent c WHERE c.owner = who ORDER BY c.at DESC LIMIT 1), 'denied') <> 'granted' THEN
	    RAISE EXCEPTION 'advertising is not granted' USING ERRCODE = 'PT403';
	  END IF;
	  IF EXISTS (SELECT 1 FROM public.pronto_attribution a WHERE a.owner = who AND a.kind = record_attribution.kind AND a.click_id = record_attribution.click_id) THEN
	    RETURN;
	  END IF;
	  IF (SELECT count(*) FROM public.pronto_attribution a WHERE a.owner = who) >= 1000 THEN
	    RAISE EXCEPTION 'too many clicks' USING ERRCODE = 'PT429';
	  END IF;
	  INSERT INTO public.pronto_attribution (owner, network, click_id, kind, landing, clicked_at)
	  VALUES (who, CASE WHEN kind = 'fbclid' THEN 'meta' ELSE 'google' END, click_id, kind, landing, least(clicked_at, now()))
	  ON CONFLICT DO NOTHING;
	END $$;
	REVOKE ALL ON FUNCTION public.record_consent(text, text, text, text, text, timestamptz), public.record_attribution(text, text, text, timestamptz) FROM PUBLIC;
	DO $grant$
	DECLARE r name;
	BEGIN
	  FOR r IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'app_user') LOOP
	    EXECUTE format('GRANT EXECUTE ON FUNCTION public.record_consent(text, text, text, text, text, timestamptz), public.record_attribution(text, text, text, timestamptz) TO %I', r);
	  END LOOP;
	END $grant$;
	"""

// Whether a private entity is shared: a grant table, a group, or both.
#isShared: {
	a:   #Access
	out: bool
	if a.scope == "private" {out: a.shared != _|_ || a.groups != _|_}
	if a.scope != "private" {out: false}
}

// Whether an entity reads through a reach table: a shared private entity,
// or a folder composition under one.
#isReadReach: {
	e!:      {access: #Access, ...}
	parent?: #Access
	out:     bool
	if e.access.scope == "private" {out: (#isShared & {a: e.access}).out}
	if e.access.scope == "folder" {out: (#isShared & {a: parent}).out}
	if e.access.scope != "private" && e.access.scope != "folder" {out: false}
}

// The app_user USING clause of a private entity. `qual` prefixes the row's
// own columns: the table name in the entity's policies, the parent alias
// when a folder-scope child inlines this clause. `table` is the private
// entity's table regardless of qual — it names the role helper.
#ownedUsing: {
	let U = self
	a:     #Access
	qual:  string
	table: string
	// The grant test is a SECURITY DEFINER helper (emitted with the owned
	// entity's policies), not an inline EXISTS: the via table's own policy
	// references this table back, and inlining would recurse (Postgres aborts
	// with "infinite recursion detected in policy").
	out: (#drivePredicate & {
		entry: [if (#isShared & {a: U.a}).out {"shared_target"}, "private_target"][0]
		facts: {owner: "\(U.qual).\(U.a.owner)", subject: "auth_uid()", has_role: "\(U.table)_role(\(U.qual).id) IS NOT NULL"}
	}).sql
}

// One policy, restated rather than created. Postgres has no CREATE POLICY IF
// NOT EXISTS, so the drop is how a migration carrying a corrected rule reaches
// a database that already holds the old one — the same restatement rls_protect
// does for the tenancy policy it owns. Inside the migration's transaction the
// drop and the create are one step, so no window exists in which the table is
// enabled for RLS with this policy missing.
#policy: {
	name:  string
	table: string
	rest:  string
	out:   "DROP POLICY IF EXISTS \(name) ON \(table);\nCREATE POLICY \(name) ON \(table) \(rest);"
}

#grantPolicy: {
	table:   string
	role:    *"app_user" | "anon" | "service"
	command: "SELECT" | "INSERT" | "UPDATE" | "DELETE" | "ALL"
	name:    *"\(table)_\(role)_\(strings.ToLower(command))" | string
	using?:  string
	check?:  string
	_clauses: [
		"FOR \(command) TO \(role)",
		if using != _|_ {"USING (\(using))"},
		if check != _|_ {"WITH CHECK (\(check))"},
	]
	let policyName = name
	let policyTable = table
	out: (#policy & {name: policyName, table: policyTable, rest: strings.Join(_clauses, " ")}).out
}

// One entity's RLS block. Policy names are deterministic:
// <table>_<role>_<action>. Every mode grants service ALL; the floor binds
// PUBLIC and 001 exempts service from it by role attribute.
#policySql: {
	let P = self
	let grant = #grantPolicy & {table: P._t}

	// These reasons are read by a person out of rls_exempt, so each says why
	// rather than naming a code. Empty means floored. The one that is not
	// self-evident from the string: a per-object share is unfloorable because
	// there is no scope both parties hold that does not also grant everything
	// else the owner has.
	_exempt: string
	if P.e.access.scope == "private" if P._isShared {
		_exempt: "private with per-object grants: finer than tenancy, guarded by its own policies"
	}
	if P.e.access.scope == "private" if !P._isShared {_exempt: ""}

	// A membership row's scope is its member's, so the floor delivers each
	// subject their own and the list syncs as any scoped table does.
	if P.e.access.scope == "group" {_exempt: ""}
	if P.e.access.scope == "public" {_exempt: ""}
	if P.e.access.scope == "internal" if P._t != "app_user" {
		_exempt: "internal: no app_user reaches it"
	}
	if P.e.access.scope == "internal" if P._t == "app_user" {
		_exempt: "internal except a person reading their own row, which the self-select policy alone allows"
	}
	if P.e.access.scope == "folder" {
		// A child is exactly as floorable as its parent: floored under a floored
		// one, exempt under a shared one, whose share it inherits. A parent
		// that carries no scope -- internal, unless it is app_user -- has
		// none to hand down, and the composition is a schema error.
		_p:        P.entities[P.e.access.parent]
		_pFloored: bool
		if P._p.access.scope == "private" {_pFloored: !(#isShared & {a: P._p.access}).out}
		if P._p.access.scope == "public" {_pFloored: true}
		if P._p.access.scope == "folder" {_pFloored: false}
		if P._p.access.scope == "internal" {_pFloored: false}
		if P._p.access.scope == "group" {_pFloored: false}
		_pScoped: bool & (P._p.access.scope != "folder" && P._p.access.scope != "group" && (P._p.access.scope != "internal" || P._p.table == "app_user")) & true
		if P._pFloored {_exempt: ""}
		if !P._pFloored {
			_exempt: "folder \(P.e.access.parent), which is itself exempt: the child inherits its visibility"
		}
	}

	// A composition's scope is its parent's, written by mecha.scope_from_parent
	// (rls.sql says why a trigger and not a generated column). Called, never
	// restated, like the floor.
	_scopeTrigger: [...string]
	if P.e.access.scope != "folder" {_scopeTrigger: []}
	if P.e.access.scope == "folder" {
		_parentTable: P.entities[P.e.access.parent].table
		_scopeTrigger: [
			"""
				DROP TRIGGER IF EXISTS \(P._t)_scope ON \(P._t);
				CREATE TRIGGER \(P._t)_scope BEFORE INSERT OR UPDATE ON \(P._t)
				  FOR EACH ROW EXECUTE FUNCTION mecha.scope_from_parent('\(P._parentTable)', 'id', '\(P.e.access.on)');
				""",
			// A row handed to another owner takes what is under it along: the
			// copy is the parent's fact, and a child left with the previous
			// owner's scope would still sync to them.
			if P._p.access.scope == "private" {
				"""
					CREATE OR REPLACE FUNCTION \(P._t)_rescope() RETURNS trigger
					LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
					BEGIN
					  UPDATE \(P._t) SET scope_id = NEW.scope_id WHERE \(P.e.access.on)\(P._onCast) = NEW.id;
					  RETURN NULL;
					END $$;
					DROP TRIGGER IF EXISTS \(P._t)_rescope ON \(P._parentTable);
					CREATE TRIGGER \(P._t)_rescope AFTER UPDATE ON \(P._parentTable)
					  FOR EACH ROW WHEN (OLD.\(P._p.access.owner) IS DISTINCT FROM NEW.\(P._p.access.owner)) EXECUTE FUNCTION \(P._t)_rescope();
					"""
			},
		]
	}

	e:            {access: #Access, ...}
	entities:     _ // parent lookup for folder scope
	authRequired: *false | bool
	reachExists:  *false | bool
	_anon: _driveCompiled["anon_\(P.authRequired)"]
	_r:    #reachRead & {"e": P.e, parent: [if P.e.access.scope == "folder" {table: P._p.table, pkType: [for f in P._p.fields if f.pk != _|_ if f.pk {f.type}][0]}, null][0], "entities": P.entities, "reachExists": P.reachExists}
	_t:    P.e.table
	_isShared:    (#isShared & {a: P.e.access}).out
	_underShared: bool
	if P.e.access.scope == "folder" {_underShared: (#isShared & {a: P._p.access}).out}
	if P.e.access.scope != "folder" {_underShared: false}

	// The membership list a group grant is read against: the program's one
	// scope "group" entity.
	_members: [for _, x in P.entities if x.access != _|_ if x.access.scope == "group" {x}]
	_grouped: bool
	if P.e.access.scope == "private" {_grouped: P.e.access.groups != _|_}
	if P.e.access.scope != "private" {_grouped: false}

	// Whether the entity's grant table names groups beside users.
	_granted: bool
	if P.e.access.scope == "private" {_granted: P.e.access.shared != _|_ && P.e.access.shared.group != _|_}
	if P.e.access.scope != "private" {_granted: false}
	_ok: true
	if P._grouped || P._granted {_ok: (len(P._members) == 1) & true}

	// The groups a composition's parent names by a column of its own: the
	// child carries each as the same column, so a shape over it is keyed alike.
	_above: [if P._underShared if P._p.access.groups != _|_ for g in P._p.access.groups if g.of != _|_ {g.group}]
	if P.e.access.scope == "private" {
		_using:  (#ownedUsing & {a: P.e.access, qual: P._t, table: P._t}).out
		_pkType: [for f in P.e.fields if f.pk {f.type}][0]
		_pkOf:   P._r.pkOf
		_owner:  P.e.access.owner
		// A grant table's rows, each the role its column holds, or "writer"
		// where it has none; a group's members, each the role its grant states.
		// A grant row is the caller's by its user, or by its group where the
		// membership list has the caller's row for it.
		if P.e.access.shared != _|_ {
			_grantFacts: {
				member: "s.\(P.e.access.shared.user)"
				subject: "auth_uid()"
				if P.e.access.shared.group != _|_ {
					in_group: "EXISTS (SELECT 1 FROM \(P._members[0].table) m WHERE m.\(P._members[0].access.group) = s.\(P.e.access.shared.group) AND m.\(P._members[0].access.user) = auth_uid())"
				}
			}
			_grantee: [if P.e.access.shared.group != _|_ {"(\((#drivePredicate & {entry: "group_grantee", facts: P._grantFacts}).sql))"}, (#drivePredicate & {entry: "grantee", facts: P._grantFacts}).sql][0]
		}
		_viaTest: [if P.e.access.shared != _|_ {
			"EXISTS (SELECT 1 FROM \(P.e.access.shared.via) s WHERE s.\(P.e.access.shared.on) = r.\(P._pkOf) AND \(P._grantee)"
		}, ""][0]
		_groupTests: [if P._grouped for g in P.e.access.groups {
			role: g.role
			test: "EXISTS (SELECT 1 FROM \(P._members[0].table) m WHERE m.\(P._members[0].access.group) = r.\([if g.of != _|_ {g.of}, P._pkOf][0])::text || ':\(g.group)' AND m.\(P._members[0].access.user) = auth_uid())"
		}]
		_writers: list.Concat([
			[if P.e.access.shared != _|_ if P.e.access.shared.role == _|_ {P._viaTest + ")"}],
			[if P.e.access.shared != _|_ if P.e.access.shared.role != _|_ {P._viaTest + " AND s.\(P.e.access.shared.role) = 'writer')"}],
			[for g in P._groupTests if g.role == "writer" {g.test}],
		])
		_readers: list.Concat([
			[if P.e.access.shared != _|_ if P.e.access.shared.role != _|_ {P._viaTest + " AND s.\(P.e.access.shared.role) = 'reader')"}],
			[for g in P._groupTests if g.role == "reader" {g.test}],
		])
		_within: P._r.within
		_facts:  P._r.facts
		_read:   P._r.read
		_create: (#drivePredicate & {entry: [if P._within != "" {"create_within"}, "create"][0], facts: P._facts}).sql
		_edit: (#drivePredicate & {entry: [if P._within != "" {"edit_within"}, "edit"][0], facts: P._facts}).sql
		_rowOwner: (#drivePredicate & {entry: "owner", facts: {owner: "r.\(P._owner)", subject: "auth_uid()"}}).sql
		_ownerGuard: (#drivePredicate & {entry: "owner_guard", facts: different_owner: "OLD.\(P._owner) IS DISTINCT FROM auth_uid()"}).sql
		_held: {
			owner: P._rowOwner
			writer: [if len(P._writers) > 0 {strings.Join(P._writers, " OR ")}, "false"][0]
			reader: [if len(P._readers) > 0 {strings.Join(P._readers, " OR ")}, "false"][0]
		}
		_rank: strings.Join([for role in _driveRoles {"WHEN \(P._held[role]) THEN '\(role)'"}], "\n    ")

		// Moving a row to another group is the owner's, as handing it over is:
		// the role a writer holds is read from the row as it stood.
		// A whole's key is filing too: moved, the row is read by another key's
		// whole.
		_filedBy: list.Concat([
			[if P._grouped for g in P.e.access.groups if g.of != _|_ {{column: g.of, under: g.group}}],
			[for k, _ in P._wholes if len([if P._grouped for g in P.e.access.groups if g.of == k {g}]) == 0 {{column: k, under: k}}],
		])
		_refile: strings.Join([for f in P._filedBy {
			"""
				    IF NEW.\(f.column) IS DISTINCT FROM OLD.\(f.column) THEN
				      RAISE insufficient_privilege USING MESSAGE = '\(P._t): only the owner files a row under another \(f.under)';
				    END IF;

				"""
		}], "")
		// The grant row a handover writes: the grant table's key where it has
		// no default, the row, the previous owner, and the role where it has one.
		if P.e.access.shared != _|_ {
			_s:         P.e.access.shared
			_viaFields: [for _, x in P.entities if x.table == P._s.via {x.fields}][0]
			_viaCast:   [for f in P._viaFields if f.name == P._s.on if f.type != P._pkType {"::\(_sqlType[f.type])"}, ""][0]
			_handed: list.Concat([
				[for f in P._viaFields if f.pk if f.default == _|_ if f.name != P._s.on if f.name != P._s.user {column: f.name, value: "gen_random_uuid()"}],
				[{column: P._s.on, value: "NEW.\(P._pkOf)\(P._viaCast)"}, {column: P._s.user, value: "OLD.\(P._owner)"}],
				[if P._s.role != _|_ {column: P._s.role, value: "'writer'"}],
			])
		}

		// Who a row is shared with, one edge per audience, a subject's own id a
		// group of one (`user:<id>`): its owner, each group it names, each
		// grant. The sync path and the row's readers ask one question of it
		// (docs/access.md, "Reach"), where the owner, the group columns and
		// the grant table would each be a clause. Kept by triggers as the facts
		// it restates change, and refilled whole by the migration that states it.
		_reachFacts: list.Concat([
			["SELECT 'user:' || r.\(P._owner)::text FROM \(P._t) r WHERE r.\(P._pkOf) = rid AND r.\(P._owner) IS NOT NULL"],
			[if P._grouped for g in P.e.access.groups {
				"SELECT r.\([if g.of != _|_ {g.of}, P._pkOf][0])::text || ':\(g.group)' FROM \(P._t) r WHERE r.\(P._pkOf) = rid AND r.\([if g.of != _|_ {g.of}, P._pkOf][0]) IS NOT NULL"
			}],
			[if P.e.access.shared != _|_ {
				"SELECT 'user:' || s.\(P.e.access.shared.user)::text FROM \(P.e.access.shared.via) s WHERE s.\(P.e.access.shared.on) = rid\(P._viaCast) AND s.\(P.e.access.shared.user) IS NOT NULL"
			}],
			[if P._granted {
				"SELECT s.\(P.e.access.shared.group) FROM \(P.e.access.shared.via) s WHERE s.\(P.e.access.shared.on) = rid\(P._viaCast) AND s.\(P.e.access.shared.group) IS NOT NULL"
			}],
		])
		// The columns a row's edges are read from, each once: several groups
		// may be named by one.
		_reachColumns: {
			(P._owner): true
			if P._grouped for g in P.e.access.groups if g.of != _|_ {(g.of): true}
		}
		_reach: [
			// The catalog a reach is stated in comes with the policies that
			// state one (mecha's rls/reach.sql says why not with the floor).
			if P._isShared {strings.TrimSuffix(mecha.#ReachSql, "\n")},
			if P._isShared {
				"""
					CREATE TABLE IF NOT EXISTS \(P._t)_reach (
					  row_id \(_sqlType[P._pkType]) NOT NULL REFERENCES \(P._t) (\(P._pkOf)) ON DELETE CASCADE,
					  group_id text NOT NULL,
					  PRIMARY KEY (row_id, group_id)
					);
					CREATE INDEX IF NOT EXISTS \(P._t)_reach_group ON \(P._t)_reach (group_id);
					ALTER TABLE \(P._t)_reach ENABLE ROW LEVEL SECURITY;
					CREATE OR REPLACE FUNCTION \(P._t)_reach_mine() RETURNS text[]
					LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
					  SELECT ARRAY['user:' || auth_uid()::text]\([if len(P._members) == 1 {" || ARRAY(SELECT m.\(P._members[0].access.group)::text FROM \(P._members[0].table) m WHERE m.\(P._members[0].access.user) = auth_uid())"}, ""][0])
					$$;
					REVOKE ALL ON FUNCTION \(P._t)_reach_mine() FROM PUBLIC;
					GRANT EXECUTE ON FUNCTION \(P._t)_reach_mine() TO app_user, service;
					GRANT SELECT ON \(P._t)_reach TO app_user;
					\((#grantPolicy & {table: "\(P._t)_reach", command: "SELECT", using: "group_id = ANY ((SELECT \(P._t)_reach_mine())::text[])"}).out)
					\((#grantPolicy & {table: "\(P._t)_reach", command: "ALL", role: "service", using: "true", check: "true"}).out)
					INSERT INTO mecha.rls_exempt VALUES ('public.\(P._t)_reach', 'who a row of \(P._t) is shared with: read by the sync path and its policies, written by triggers alone') ON CONFLICT DO NOTHING;
					CREATE OR REPLACE FUNCTION \(P._t)_reach_refresh(rid \(_sqlType[P._pkType])) RETURNS void
					LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
					  -- One refresh of a row at a time: two that each withdrew a grant
					  -- would each read the other's as standing, and keep its edge.
					  -- The lock a write of the row's own columns takes, and no stronger:
					  -- a grant's foreign key holds the row's key shared meanwhile.
					  SELECT 1 FROM \(P._t) r WHERE r.\(P._pkOf) = rid FOR NO KEY UPDATE;
					  WITH held(group_id) AS (
					    \(strings.Join(P._reachFacts, "\n    UNION "))
					  ), gone AS (
					    DELETE FROM \(P._t)_reach x WHERE x.row_id = rid AND x.group_id NOT IN (SELECT group_id FROM held)
					  )
					  INSERT INTO \(P._t)_reach SELECT rid, group_id FROM held ON CONFLICT DO NOTHING
					$$;
					REVOKE ALL ON FUNCTION \(P._t)_reach_refresh(\(_sqlType[P._pkType])) FROM PUBLIC;
					CREATE OR REPLACE FUNCTION \(P._t)_reach_row() RETURNS trigger
					LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
					BEGIN
					  PERFORM \(P._t)_reach_refresh(NEW.\(P._pkOf));
					  RETURN NULL;
					END $$;
					-- Always: a row written with triggers set aside, as a bulk load
					-- writes one, is read by its edges like any other.
					DROP TRIGGER IF EXISTS \(P._t)_reach_row ON \(P._t);
					CREATE TRIGGER \(P._t)_reach_row AFTER INSERT OR UPDATE OF \(strings.Join([for c, _ in P._reachColumns {c}], ", ")) ON \(P._t)
					  FOR EACH ROW EXECUTE FUNCTION \(P._t)_reach_row();
					ALTER TABLE \(P._t) ENABLE ALWAYS TRIGGER \(P._t)_reach_row;
					"""
			},
			if P.e.access.shared != _|_ {
				"""
					CREATE OR REPLACE FUNCTION \(P._t)_reach_grant() RETURNS trigger
					LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
					BEGIN
					  IF TG_OP <> 'INSERT' THEN PERFORM \(P._t)_reach_refresh(OLD.\(P.e.access.shared.on)::\(_sqlType[P._pkType])); END IF;
					  IF TG_OP <> 'DELETE' THEN PERFORM \(P._t)_reach_refresh(NEW.\(P.e.access.shared.on)::\(_sqlType[P._pkType])); END IF;
					  RETURN NULL;
					END $$;
					DROP TRIGGER IF EXISTS \(P._t)_reach_grant ON \(P.e.access.shared.via);
					CREATE TRIGGER \(P._t)_reach_grant AFTER INSERT OR UPDATE OR DELETE ON \(P.e.access.shared.via)
					  FOR EACH ROW EXECUTE FUNCTION \(P._t)_reach_grant();
					-- A truncate fires no row's trigger, and takes every grant.
					CREATE OR REPLACE FUNCTION \(P._t)_reach_regrant() RETURNS trigger
					LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
					BEGIN
					  PERFORM \(P._t)_reach_refresh(r.\(P._pkOf)) FROM \(P._t) r;
					  RETURN NULL;
					END $$;
					DROP TRIGGER IF EXISTS \(P._t)_reach_regrant ON \(P.e.access.shared.via);
					CREATE TRIGGER \(P._t)_reach_regrant AFTER TRUNCATE ON \(P.e.access.shared.via)
					  FOR EACH STATEMENT EXECUTE FUNCTION \(P._t)_reach_regrant();
					ALTER TABLE \(P.e.access.shared.via) ENABLE ALWAYS TRIGGER \(P._t)_reach_grant;
					ALTER TABLE \(P.e.access.shared.via) ENABLE ALWAYS TRIGGER \(P._t)_reach_regrant;
					"""
			},
			// The rows a database already held when its program first stated
			// their reach, before the policy that reads it stands, and every row
			// again when a release states it otherwise: an edge of a group the
			// program no longer names would go on admitting its members. What the
			// edges were last filled from is kept on their table, so an apply
			// that changes nothing reads no row and locks none. One that does
			// waits out the writes begun under the statement before it.
			if P._isShared {
				let stated = hex.Encode(sha256.Sum256(strings.Join(P._reachFacts, "\n")))
				"""
					DO $$ BEGIN
					  IF obj_description('\(P._t)_reach'::regclass, 'pg_class') IS DISTINCT FROM '\(stated)' THEN
					    LOCK TABLE \(P._t) IN SHARE ROW EXCLUSIVE MODE;
					    PERFORM \(P._t)_reach_refresh(r.\(P._pkOf)) FROM \(P._t) r;
					    COMMENT ON TABLE \(P._t)_reach IS '\(stated)';
					  END IF;
					END $$;
					"""
			},
			// `user:<id>` is a subject's own audience among the edges, so no
			// group is named as one: its members would read what is that
			// subject's alone.
			if P._granted {
				"""
					DO $$ BEGIN
					  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '\(P.e.access.shared.via)_group_is_no_subject' AND conrelid = '\(P.e.access.shared.via)'::regclass) THEN
					    ALTER TABLE \(P.e.access.shared.via) ADD CONSTRAINT \(P.e.access.shared.via)_group_is_no_subject CHECK (\(P.e.access.shared.group) NOT LIKE 'user:%');
					  END IF;
					END $$;
					"""
			},
			if P._isShared if len(P._members) == 1 {
				"""
					DO $$ BEGIN
					  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = '\(P._members[0].table)_group_is_no_subject' AND conrelid = '\(P._members[0].table)'::regclass) THEN
					    ALTER TABLE \(P._members[0].table) ADD CONSTRAINT \(P._members[0].table)_group_is_no_subject CHECK (\(P._members[0].access.group) NOT LIKE 'user:%');
					  END IF;
					END $$;
					"""
			},
			// Electric follows the edges as it follows the rows they reach.
			if P._isShared {
				"-- tier: container\n" + (#publication & {name: "electric_publication_default", tables: ["\(P._t)_reach"]}).out + "\nALTER TABLE \(P._t)_reach REPLICA IDENTITY FULL;\n-- tier: any"
			},
		]

		// The helpers run as the migration superuser, so their read of the
		// grant and membership tables bypasses RLS — the cycle-break
		// #ownedUsing relies on. auth_uid() still reads the caller's session
		// GUC (set_config is role-independent). The guard is the caller's: a
		// delete by a reader would otherwise answer no rows and no refusal,
		// and an UPDATE policy cannot compare the owner before and after.
		_pre: [
			if P._isShared {
				"""
					CREATE OR REPLACE FUNCTION \(P._t)_role(row_id \(_sqlType[P._pkType])) RETURNS text
					LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
					  SELECT CASE
					    \(P._rank)
					  END FROM \(P._t) r WHERE r.\(P._pkOf) = row_id
					$$;
					REVOKE ALL ON FUNCTION \(P._t)_role(\(_sqlType[P._pkType])) FROM PUBLIC;
					GRANT EXECUTE ON FUNCTION \(P._t)_role(\(_sqlType[P._pkType])) TO app_user, service;
					CREATE OR REPLACE FUNCTION \(P._t)_owner_guard() RETURNS trigger
					LANGUAGE plpgsql SET search_path = public, pg_catalog AS $$
					BEGIN
					  IF current_user = 'app_user' AND \(P._ownerGuard) THEN
					    IF TG_OP = 'DELETE' THEN
					      RAISE insufficient_privilege USING MESSAGE = '\(P._t): only the owner deletes a row';
					    END IF;
					    IF NEW.\(P._owner) IS DISTINCT FROM OLD.\(P._owner) THEN
					      RAISE insufficient_privilege USING MESSAGE = '\(P._t): only the owner hands a row to another';
					    END IF;
					\(P._refile)					  END IF;
					  RETURN COALESCE(NEW, OLD);
					END $$;
					DROP TRIGGER IF EXISTS \(P._t)_owner_guard ON \(P._t);
					CREATE TRIGGER \(P._t)_owner_guard BEFORE UPDATE OR DELETE ON \(P._t)
					  FOR EACH ROW EXECUTE FUNCTION \(P._t)_owner_guard();
					"""
			},
			// Drive leaves whoever hands a row over as its writer, and the new
			// owner's grant is spent: the cluster writes both, as the previous
			// owner no longer may.
			if P.e.access.shared != _|_ {
				"""
					CREATE OR REPLACE FUNCTION \(P._t)_handover() RETURNS trigger
					LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
					BEGIN
					  DELETE FROM \(P._s.via) WHERE \(P._s.on) = NEW.\(P._pkOf)\(P._viaCast) AND \(P._s.user) IN (OLD.\(P._owner), NEW.\(P._owner));
					  INSERT INTO \(P._s.via) (\(strings.Join([for c in P._handed {c.column}], ", "))) VALUES (\(strings.Join([for c in P._handed {c.value}], ", ")));
					  RETURN NULL;
					END $$;
					DROP TRIGGER IF EXISTS \(P._t)_handover ON \(P._t);
					CREATE TRIGGER \(P._t)_handover AFTER UPDATE ON \(P._t)
					  FOR EACH ROW WHEN (OLD.\(P._owner) IS DISTINCT FROM NEW.\(P._owner)) EXECUTE FUNCTION \(P._t)_handover();
					"""
			},
		]
		_appUser: [
			// A reader is whoever the row's edges name, asked once a query and
			// not once a row: the edges' own policy shows a subject theirs, the
			// groups they are in read before the scan, and the rows they name
			// are gathered once (over 50,000 rows a count took 2.3 s by the
			// role asked per row, 0.25 s by an EXISTS per row and 0.04 s so).
			// The owner by the row itself too: an insert answers its row
			// before its edges are written.
			(grant & {command: "SELECT", using: P._read}).out,
			if P.e.access.anyone != _|_ if P._anon != "false" {
				(grant & {command: "SELECT", role: "anon", using: P._anon}).out
			},
			(grant & {command: "INSERT", check: P._create}).out,
			if !P._isShared {
				(grant & {command: "UPDATE", using: P._using}).out
			},
			// A reader's update finds the row and fails its check, so it is a
			// refusal and not zero rows.
			if P._isShared {
				(grant & {command: "UPDATE", using: P._using, check: P._edit}).out
			},
			(grant & {command: "DELETE", using: P._using}).out,
		]
	}
	if P.e.access.scope == "folder" {
		// The parent's private USING is inlined one level, its row columns
		// re-qualified by the alias p; a folder parent is a schema error.
		_parent: P.entities[P.e.access.parent]
		// The join casts the child's on-column when it differs in type from
		// the parent pk (a live-path child keys the parent's uuid as text);
		// Postgres has no cross-type = operator for uuid. The child's side, so
		// the parent's key index serves the lookup.
		_onCast:  P._r.onCast
		if !P._underShared {
			_pre:  []
			_expr: (#drivePredicate & {entry: "inherit", facts: parent_visible: "EXISTS (SELECT 1 FROM \(P._parent.table) p WHERE p.id = \(P._t).\(P.e.access.on)\(P._onCast) AND (\((#ownedUsing & {a: P._parent.access, qual: "p", table: P._parent.table}).out)))"}).sql
			_appUser: [
				(grant & {command: "ALL", using: P._expr, check: P._expr}).out,
			]
		}

		// Under a shared parent the child has the parent's role: a reader reads
		// it and a writer changes it, the parent's own grant table included
		// unless the parent keeps its grants to its owner.
		if P._underShared {
			_role: "\(P._parent.table)_role(\(P._t).\(P.e.access.on)\(P._onCast))"
			_entry: [if P._parent.access.shared != _|_ if P._parent.access.shared.via == P._t if P._parent.access.shared.writersCanShare != _|_ if !P._parent.access.shared.writersCanShare {"share_owner"}, "writer"][0]
			_may: (#drivePredicate & {entry: P._entry, facts: role: P._role}).sql
			_mayOld: (#drivePredicate & {entry: P._entry, facts: role: "\(P._parent.table)_role(OLD.\(P.e.access.on)\(P._onCast))"}).sql
			_read:          P._r.read
			_target: (#drivePredicate & {entry: "child_target", facts: has_role: "\(P._role) IS NOT NULL"}).sql
			_childKeyIndex: P._r.childKeyIndex
			_pre: [
				if P.reachExists && P._childKeyIndex != "" {P._childKeyIndex},
				"""
					CREATE OR REPLACE FUNCTION \(P._t)_write_guard() RETURNS trigger
					LANGUAGE plpgsql SET search_path = public, pg_catalog AS $$
					BEGIN
					  IF current_user = 'app_user' AND (TG_OP = 'DELETE' OR NEW.\(P.e.access.on) IS DISTINCT FROM OLD.\(P.e.access.on))
					     AND \(P._mayOld) IS NOT TRUE THEN
					    IF TG_OP = 'DELETE' THEN
					      RAISE insufficient_privilege USING MESSAGE = '\(P._t): the role held on its \(P._parent.table) deletes no row';
					    END IF;
					    RAISE insufficient_privilege USING MESSAGE = '\(P._t): the role held on its \(P._parent.table) moves no row out of it';
					  END IF;
					  RETURN COALESCE(NEW, OLD);
					END $$;
					DROP TRIGGER IF EXISTS \(P._t)_write_guard ON \(P._t);
					CREATE TRIGGER \(P._t)_write_guard BEFORE UPDATE OR DELETE ON \(P._t)
					  FOR EACH ROW EXECUTE FUNCTION \(P._t)_write_guard();
					DROP POLICY IF EXISTS \(P._t)_app_user_all ON \(P._t);
					""",
				if len(P._above) > 0 {
					"""
						CREATE OR REPLACE FUNCTION \(P._t)_groups() RETURNS trigger
						LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
						BEGIN
						  SELECT \(strings.Join([for g in P._above {"p.group_\(g)"}], ", ")) INTO \(strings.Join([for g in P._above {"NEW.group_\(g)"}], ", "))
						    FROM \(P._parent.table) p WHERE p.id = NEW.\(P.e.access.on)\(P._onCast);
						  RETURN NEW;
						END $$;
						DROP TRIGGER IF EXISTS \(P._t)_groups ON \(P._t);
						CREATE TRIGGER \(P._t)_groups BEFORE INSERT OR UPDATE ON \(P._t)
						  FOR EACH ROW EXECUTE FUNCTION \(P._t)_groups();
						-- A parent that changes groups takes what is under it along,
						-- whoever moved it: the copy is the parent's fact, not a write
						-- of the mover's.
						CREATE OR REPLACE FUNCTION \(P._t)_regroup() RETURNS trigger
						LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_catalog AS $$
						BEGIN
						  UPDATE \(P._t) SET \(strings.Join([for g in P._above {"group_\(g) = NEW.group_\(g)"}], ", ")) WHERE \(P.e.access.on)\(P._onCast) = NEW.id;
						  RETURN NULL;
						END $$;
						DROP TRIGGER IF EXISTS \(P._t)_regroup ON \(P._parent.table);
						CREATE TRIGGER \(P._t)_regroup AFTER UPDATE ON \(P._parent.table)
						  FOR EACH ROW WHEN (\(strings.Join([for g in P._above {"OLD.group_\(g) IS DISTINCT FROM NEW.group_\(g)"}], " OR "))) EXECUTE FUNCTION \(P._t)_regroup();
						"""
				},
			]
			_appUser: [
				(grant & {command: "SELECT", using: P._read}).out,
				(grant & {command: "INSERT", check: P._may}).out,
				(grant & {command: "UPDATE", using: P._target, check: P._may}).out,
				(grant & {command: "DELETE", using: P._target}).out,
			]
		}
	}

	// A member reads the rows addressed to them, which is how their terminal
	// learns its groups; nobody but the service writes one, or a subject
	// could grant themself whatever a group reads.
	if P.e.access.scope == "group" {
		_member: (#drivePredicate & {entry: "member", facts: {member: "\(P._t).\(P.e.access.user)", subject: "auth_uid()"}}).sql
		_pre: []
		_appUser: [
			(grant & {command: "SELECT", using: P._member}).out,
		]
	}
	if P.e.access.scope == "public" {
		_pre:   []
		_write: ({write: *false | bool | "update", ...} & P.e.access).write
		_writeGrant: _driveCompiled["public_write_\(P._write)"]
		_appUser: list.Concat([
			[(grant & {command: "SELECT", using: _driveCompiled.app_read}).out],
			[if P._anon != "false" {
				(grant & {command: "SELECT", role: "anon", using: P._anon}).out
			}],
			[if P._writeGrant != "false" {
				(grant & {command: "ALL", name: "\(P._t)_app_user_write", using: P._writeGrant, check: P._writeGrant}).out
			}],
		])
	}
	if P.e.access.scope == "internal" {
		_pre: []
		// The one exception, and it is the terminal's: at boot the shell reads
		// the signed-in row back out of app_user to tell a live account from a
		// token naming one that is gone (interpreter/shell.js accountLives).
		// It reads with the person's own token, so an internal app_user
		// answers zero rows, the shell concludes the account is gone, drops
		// the session and shows the door — on every reload, to everybody. A
		// person reading their own row discloses nobody; resolving anyone
		// else's still needs the SECURITY DEFINER path.
		if P._t == "app_user" {
			_self: (#drivePredicate & {entry: "owner", facts: {owner: "id", subject: "auth_uid()"}}).sql
			_appUser: [
				(grant & {command: "SELECT", name: "app_user_self_select", using: P._self}).out,
			]
		}
		if P._t != "app_user" {
			_appUser: []
		}
	}

	_pkName: [for f in P.e.fields if f.pk {f.name}][0]
	// The one question a shape over the table asks (mecha.reach, rls.sql): a
	// shared entity by its own key, what is under it by the parent's.
	_reachMembers: [if len(P._members) == 1 {", 'public.\(P._members[0].table)', '\(P._members[0].access.group)', '\(P._members[0].access.user)'"}, ", NULL, NULL, NULL"][0]
	_reachOf: list.Concat([
		[if P._isShared {
			"INSERT INTO mecha.reach VALUES ('public.\(P._t)', '\(P._pkName)', 'public.\(P._t)_reach'\(P._reachMembers)) ON CONFLICT (table_name) DO UPDATE SET key_column = EXCLUDED.key_column, reach_table = EXCLUDED.reach_table, members = EXCLUDED.members, members_group = EXCLUDED.members_group, members_user = EXCLUDED.members_user;"
		}],
		[if P._underShared {
			"INSERT INTO mecha.reach VALUES ('public.\(P._t)', '\(P.e.access.on)', 'public.\(P._p.table)_reach'\(P._reachMembers)) ON CONFLICT (table_name) DO UPDATE SET key_column = EXCLUDED.key_column, reach_table = EXCLUDED.reach_table, members = EXCLUDED.members, members_group = EXCLUDED.members_group, members_user = EXCLUDED.members_user;"
		}],
	])

	if P.e.access.scope != "private" {_reach: []}
	_wholes: P._r.wholes
	// The keys the subject may read whole, asked as the subject by the read
	// policy and by the gate before it serves a key's shape.
	_wholeSql: [for k, w in P._wholes {
		"""
			CREATE INDEX IF NOT EXISTS \(P._t)_whole_\(k) ON \(P._t) (\(k));
			CREATE OR REPLACE FUNCTION \(P._t)_whole_\(k)() RETURNS SETOF \(P._t).\(k)%TYPE
			LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_catalog AS $whole$
			  SELECT DISTINCT \(w.from).\(w.column) FROM \(w.from), (SELECT public.auth_uid() AS id) AS pronto_actor WHERE \(w.admit)
			$whole$;
			COMMENT ON FUNCTION \(P._t)_whole_\(k)() IS 'public.\(P._t).\(k)';
			REVOKE ALL ON FUNCTION \(P._t)_whole_\(k)() FROM PUBLIC;
			GRANT EXECUTE ON FUNCTION \(P._t)_whole_\(k)() TO app_user;
			"""
	}]
	out: strings.Join(list.Concat([
		[if !P._ok {""}],
		P._pre,
		P._reach,
		P._wholeSql,
		P._scopeTrigger,
		// The floor's text lives in mecha's rls.sql and is called, never
		// restated, so a generator cannot emit a subtly wrong one.
		// Floored is what `_exempt` empty means, and this is the one place it
		// is read for that.
		[if P._exempt == "" {"CALL rls_protect('\(P._t)');"}],
		P._reachOf,
		// Everything the floor does not cover says so, because an audit that is
		// permanently non-empty is one nobody reads. Two kinds of reason live
		// here: a permanent one, where the visibility is genuinely not tenancy,
		// and a `pending:` one, where the derivation is simply not built.
		[if P._exempt != "" {
			"INSERT INTO mecha.rls_exempt VALUES ('public.\(P._t)', '\(P._exempt)') ON CONFLICT DO NOTHING;"
		}],
		["ALTER TABLE \(P._t) ENABLE ROW LEVEL SECURITY;"],
		P._appUser,
		[(grant & {command: "ALL", role: "service", using: "true", check: "true"}).out],
	]), "\n")
}

// Prefix 799 is reserved for write permissions, before schedules and seeds.
// A separate migration preserves 006's digest when narrowing an existing public
// writer. The migration ledger can apply the restriction without resetting data.
// A role a token may name beside the cluster's own (#TokenRole), which
// nothing logs in as. One that already stands is taken only if it holds no
// more than that: a name the database already gave a login, a superuser, a
// bypass of row-level security or the database itself would hand a token
// their power. Quoted, since a name
// may be a keyword.
#tokenRole: {
	role: string
	out: """
		  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '\(role)') THEN
		    CREATE ROLE "\(role)" NOLOGIN;
		  ELSIF EXISTS (SELECT 1 FROM pg_roles r WHERE r.rolname = '\(role)' AND (r.rolsuper OR r.rolbypassrls OR r.rolcanlogin OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.oid = (SELECT datdba FROM pg_database WHERE datname = current_database()))) THEN
		    RAISE EXCEPTION 'role \(role) stands with more than a token role holds, which a token naming it would act with';
		  END IF;

		"""
}

// The innermost timeouts of a request (plugins/pronto/resilience) for a role
// of one tier: the client's, or the service's.
#roleSettings: {
	tier: "client" | "service"
	let bounds = resilience.resilience.timeouts
	out: {
		statement_timeout:                   "\(bounds.statement[tier])s"
		lock_timeout:                        "\(bounds.lock[tier])s"
		idle_in_transaction_session_timeout: "\(bounds.idleInTransaction[tier])s"
	}
}

// A role's name as SQL prints it: quoted where the program declared it, since
// the name may be a keyword.
#roleName: {
	role:     string
	declared: *false | bool
	out:      [if declared {"\"\(role)\""}, role][0]
}

#settingKeys: ["statement_timeout", "lock_timeout", "idle_in_transaction_session_timeout"]

#alterSettings: {
	role:   string
	quoted: *false | bool
	settings: [string]: string
	let name = (#roleName & {"role": role, declared: quoted}).out
	out: strings.Join([for k in #settingKeys if settings[k] != _|_ {"ALTER ROLE \(name) SET \(k) = '\(settings[k])';\n"}], "")
}

// A declared token role's bounds, the client tier's.
#tokenRoleBounds: {
	role: string
	out:  (#alterSettings & {"role": role, quoted: true, settings: (#roleSettings & {tier: "client"}).out}).out
}

// The GRANT statements of the access model in two parts: the grants to roles
// no token names, which 001_roles.sql states with their attributes, and the
// rest, 002_grants.sql's.
#grantsSql: {
	access: #access
	// False where the schema's grants are the instance owner's, which the
	// check holds (#accessCheckSql).
	schemas: *true | bool
	let S = access.schema
	let names = {for r, x in access.roles {(r): (#roleName & {role: r, declared: x.declared}).out}}
	let gs = {for k, g in {schema: access.schemaGrants, table: access.tableGrants, default: access.defaultPrivileges, published: access.publishedGrants} {
		(k): [for x in g {
			owned: len([for t in x.to if access.roles[t].token {t}]) == 0
			privs: strings.Join(x.privileges, ", ")
			to:    strings.Join([for t in x.to {names[t]}], ", ")
		}]
	}}
	let stmts = list.Concat([
		[for g in gs.schema if schemas {owned: g.owned, text: "GRANT \(g.privs) ON SCHEMA \(S) TO \(g.to);\n"}],
		[for g in gs.table {owned: g.owned, text: "GRANT \(g.privs) ON ALL TABLES IN SCHEMA \(S) TO \(g.to);\n"}],
		[for g in gs.default {owned: g.owned, text: "ALTER DEFAULT PRIVILEGES IN SCHEMA \(S) GRANT \(g.privs) ON TABLES TO \(g.to);\n"}],
	])
	owned:     strings.Join([for x in stmts if x.owned {x.text}], "")
	requested: strings.Join([for x in stmts if !x.owned {x.text}], "")
	published: strings.Join([for g in gs.published {"GRANT \(g.privs) ON ALL TABLES IN SCHEMA \(S) TO \(g.to);\n"}], "")
}

// A role of the app's database as the emitted access model states it.
#accessRole: {
	// authenticator logs in and switches into a request role; a sync role
	// (electric) is read by a service outside the app's requests.
	kind:        "request" | "sync" | "authenticator"
	login:       bool
	inherit:     bool
	superuser:   bool
	createrole:  bool
	createdb:    bool
	bypassrls:   bool
	replication: bool
	// A request role authenticator may switch into.
	token: bool
	// Created only where it stands with no more than a token role holds
	// (#tokenRole); quoted, its name being the program's.
	declared: bool
	memberOf: [...string]
	settings: [string]: string
}

// One grant: to roles, on the schema's tables, the schema itself, or the
// tables created later.
#accessGrant: {
	to:         [...string]
	privileges: [...string]
}

// The database access model a program resolves to (E._access), which
// 001_roles.sql and 002_grants.sql render.
#access: {
	schema: string
	order:  [...string]
	roles: [string]: #accessRole
	schemaGrants:      [...#accessGrant]
	tableGrants:       [...#accessGrant]
	defaultPrivileges: [...#accessGrant]
	// Rights 008_publication.sql gives the tables it publishes, once there are
	// any: the sync of an entity reaches them as a request does.
	publishedGrants: [...#accessGrant]
	// Whether a role that replicates may get rds_replication in place of
	// REPLICATION (state.database, #rdsReplication).
	managed: bool
}

// The access model of a program, computed from its code alone so that the
// emit (E._access) and the cluster (#DefaultCluster's `roles` reconcile) read
// one value; the flags it follows are computed here, once.
#accessModel: {
	let M = self
	code!:              _
	_appMigrations:     #appMigrations & {"code": M.code}
	_timedMachineNames: [if M.code.state.mecha.rows != _|_ for mn, m in M.code.state.mecha.rows if m._timed {mn}]
	// The auth plane switches on as one: declaring #App.auth, any entity
	// access or any server entity implies the auth service, the roles and
	// the service-token plumbing. A server entity syncs through a gate the
	// auth service answers, with the guest session the terminal mints from it
	// (omnishell's mintGuest), so the data plane never stands without it.
	_authOn: M._serverOn || len(M._appMigrations.accessed) > 0
	// The `service` role alone also stands where a schedule or an effect is
	// declared: the ticker writes its ticks as it.
	_serviceOn: len(M._timedMachineNames) > 0 || M._authOn || len(M.code.state.schedules) > 0 || [if M.code.state.effects != _|_ {len(M.code.state.effects) > 0}, false][0]
	_serverOn:  (#serverOn & {servers: [for _, e in M.code.state.entities {e.server}, if M.code.flagDefinitions != _|_ {true}], auth: M.code.capabilities.auth != _|_}).out
	// The roles a token may name beside the cluster's own, in one order
	// (#TokenRole).
	_declaredRoles: list.SortStrings([if M.code.state.tokenRoles != _|_ for n, _ in M.code.state.tokenRoles {n}])
	_baseTables:    [for _, e in M.code.state.entities if e.server if M._appMigrations.held[e.name] != _|_ {e.table}]
	// Whether the database's owner provisions it (state.provisioning).
	_checked: [if M.code.state.provisioning != _|_ if M.code.state.provisioning == "checked" {true}, false][0]
	out: #access & {
		schema:  "public"
		managed: [if M.code.state.database != _|_ {M.code.state.database == "managed"}, false][0]
		let base = list.Concat([["anon"], [if M._authOn {"app_user"}, if M._serviceOn {"service"}], [if M._serverOn {"electric"}]])
		order: list.Concat([base, M._declaredRoles, ["authenticator"]])
		for r in base if r != "electric" {
			roles: (r): {
				kind:        "request"
				login:       false
				inherit:     true
				superuser:   false
				createrole:  false
				createdb:    false
				bypassrls:   r == "service"
				replication: false
				token:       true
				declared:    false
				memberOf:    []
				settings:    (#roleSettings & {tier: [if r == "service" {"service"}, "client"][0]}).out
			}
		}
		for r in M._declaredRoles {
			roles: (r): {
				kind:        "request"
				login:       false
				inherit:     true
				superuser:   false
				createrole:  false
				createdb:    false
				bypassrls:   false
				replication: false
				token:       true
				declared:    true
				memberOf:    []
				settings:    (#roleSettings & {tier: "client"}).out
			}
		}
		if M._serverOn {
			roles: electric: {kind: "sync", login: true, inherit: true, superuser: false, createrole: false, createdb: false, bypassrls: true, replication: true, token: false, declared: false, memberOf: [], settings: {}}
		}
		roles: authenticator: {
			kind:        "authenticator"
			login:       true
			inherit:     false
			superuser:   false
			createrole:  false
			createdb:    false
			bypassrls:   false
			replication: false
			token:       false
			declared:    false
			settings:    {}
			memberOf:    [for r in order if roles[r].token {r}]
		}
		let dml = ["SELECT", "INSERT", "UPDATE", "DELETE"]
		let granted = [if M._authOn {["app_user", "service"]}, if M._serviceOn {["anon", "service"]}, ["anon"]][0]
		let visible = [if M._authOn {["anon", "app_user", "service"]}, granted][0]
		schemaGrants:      [{to: visible, privileges: ["USAGE"]}, if M._serverOn {to: ["electric"], privileges: ["USAGE"]}]
		tableGrants:       [{to: granted, privileges: dml}, if M._serverOn {to: ["electric"], privileges: ["SELECT"]}]
		defaultPrivileges: [{to: granted, privileges: dml}, if M._serverOn {to: ["electric"], privileges: ["SELECT"]}]
		publishedGrants:   [if len(M._baseTables) > 0 {to: ["anon"], privileges: [if M._authOn {["SELECT"]}, dml][0]}]
	}
}

// REPLICATION takes a superuser or a role that holds it, and a managed
// Postgres gives neither (Amazon RDS and Aurora: "Only roles with the
// REPLICATION attribute may change the REPLICATION attribute"); there the
// provider's role, rds_replication, grants what logical replication needs.
// The statements for each, chosen where they run.
#rdsReplication: {
	managed: [...string]
	otherwise: string
	out:       """
		DO $$ BEGIN
		  IF NOT (SELECT rolsuper OR rolreplication FROM pg_roles WHERE rolname = current_user)
		    AND EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rds_replication') THEN
		\(strings.Join([for m in managed {"    \(m)\n"}], ""))  ELSE
		    \(otherwise)
		  END IF;
		END $$;

		"""
}

// A role's seven attributes as CREATE ROLE spells them, always all of them: a
// role created is the model's whole.
#roleAttrs: {
	role: #accessRole
	out: strings.Join([
		[if role.login {"LOGIN"}, "NOLOGIN"][0],
		[if role.inherit {"INHERIT"}, "NOINHERIT"][0],
		[if role.superuser {"SUPERUSER"}, "NOSUPERUSER"][0],
		[if role.createrole {"CREATEROLE"}, "NOCREATEROLE"][0],
		[if role.createdb {"CREATEDB"}, "NOCREATEDB"][0],
		[if role.bypassrls {"BYPASSRLS"}, "NOBYPASSRLS"][0],
		[if role.replication {"REPLICATION"}, "NOREPLICATION"][0],
	], " ")
}

// One row of an inline table, its values as SQL literals.
#sqlRow: {
	vs:  [...]
	out: "(" + strings.Join([for x in vs {(#sqlLit & {v: x}).out}], ", ") + ")"
}

// An inline table `e` of expected rows for the check to join the catalog to.
// An empty VALUES list is a syntax error, so a table with no row is a select
// of none.
#valuesOr: {
	let V = self
	cols:   [...{name: string, type: string}]
	rows:   [...string]
	_names: strings.Join([for c in V.cols {c.name}], ", ")
	out: [
		if len(V.rows) > 0 {"(VALUES \(strings.Join(V.rows, ", "))) AS e(\(V._names))"},
		"(SELECT \(strings.Join([for c in V.cols {"NULL::\(c.type)"}], ", ")) WHERE false) AS e(\(V._names))",
	][0]
}

// What a database must hold for an access model: the rows the check compares
// the catalogs with, and the statement that fixes a difference where it is
// static. One value, so the check and the owner's script cannot disagree.
#accessRows: {
	let R = self
	access: #access
	let S = access.schema
	roles: [for i, r in access.order {
		ord:    i + 1
		name:   r
		a:      access.roles[r]
		sql:    (#roleName & {role: r, declared: a.declared}).out
		attrs:  (#roleAttrs & {role: a}).out
		// A role that replicates, on a managed Postgres, is created as the owner
		// who runs it can (#rdsReplication).
		let plain = "CREATE ROLE \(sql) WITH \(attrs);"
		alter: "ALTER ROLE \(sql) WITH \(attrs);"
		create: [if a.replication if access.managed {strings.TrimSuffix((#rdsReplication & {
			managed: [
				"CREATE ROLE \(sql) WITH \((#roleAttrs & {role: {for k, v in a if k != "replication" {(k): v}, replication: false}}).out);",
				"GRANT rds_replication TO \(sql);",
			]
			otherwise: plain
		}).out, "\n")}, plain][0]
	}]
	_edges: [for r in access.order for m in access.roles[r].memberOf {member: r, role: m}]
	edges: [for i, x in R._edges {
		ord:    i + 1
		member: x.member
		role:   x.role
		// What GRANT gives a member that does not inherit (authenticator) is
		// SET alone; an admin option is never the model's.
		inherit: access.roles[x.member].inherit
		fix:     "GRANT \((#roleName & {role: x.role, declared: access.roles[x.role].declared}).out) TO \((#roleName & {role: x.member, declared: access.roles[x.member].declared}).out);"
	}]
	_settings: [for r in access.order for k in #settingKeys if access.roles[r].settings[k] != _|_ {
		role:  r
		sql:   (#roleName & {role: r, declared: access.roles[r].declared}).out
		key:   k
		value: access.roles[r].settings[k]
	}]
	settings: [for i, x in R._settings {
		ord:   i + 1
		role:  x.role
		sql:   x.sql
		key:   x.key
		value: x.value
		fix:   "ALTER ROLE \(x.sql) SET \(x.key) = \((#sqlLit & {v: x.value}).out);"
	}]
	_grants: [for g in access.schemaGrants for p in g.privileges for t in g.to {
		role:      t
		privilege: p
		fix:       "GRANT \(p) ON SCHEMA \(S) TO \((#roleName & {role: t, declared: access.roles[t].declared}).out);"
	}]
	schema: [for i, x in R._grants {ord: i + 1, role: x.role, privilege: x.privilege, fix: x.fix}]
}

// The database against its access model, as the SQL a release runs before its
// migrations (state.provisioning: "checked"): a DO block that compares
// pg_roles, pg_auth_members, pg_db_role_setting and the schema's ACL with the
// model, and on any difference raises with every statement that fixes it in
// DETAIL, in an order an owner can run top to bottom. Every catalog it reads is
// readable by any login, so the unprivileged login that migrates can run it.
// Passwords are not compared: pg_roles hides them, and they are the
// deployment's secrets.
#accessCheckSql: {
	access: #access
	let rows = #accessRows & {"access": access}
	let sname = (#sqlLit & {v: access.schema}).out
	let names = "ARRAY[\(strings.Join([for r in access.order {(#sqlLit & {v: r}).out}], ", "))]::text[]"

	// A replicating role's rds_replication, which a managed Postgres gives in
	// place of REPLICATION (state.database).
	let rdsMember = [if access.managed {"\n        AND NOT (pg_get_userbyid(m.roleid)::text = 'rds_replication' AND pg_get_userbyid(m.member)::text = ANY (\(replicating)))"}, ""][0]
	let replicating = "ARRAY[\(strings.Join([for r in access.order if access.roles[r].replication {(#sqlLit & {v: r}).out}], ", "))]::text[]"
	// Membership in authenticator also reaches the roles that it can SET.
	let privileged = "ARRAY[\(strings.Join([for r in access.order if access.roles[r].bypassrls || access.roles[r].replication || access.roles[r].kind == "authenticator" {(#sqlLit & {v: r}).out}], ", "))]::text[]"
	let roleTable = (#valuesOr & {
		cols: list.Concat([[{name: "ord", type: "int"}, {name: "name", type: "text"}], [for b in ["login", "inherit", "superuser", "createrole", "createdb", "bypassrls", "replication"] {name: b, type: "boolean"}], [
			if access.managed {{name: "role_sql", type: "text"}},
			{name: "create_fix", type: "text"},
			if !access.managed {{name: "alter_fix", type: "text"}},
		]])
		"rows": [for r in rows.roles {(#sqlRow & {vs: list.Concat([[r.ord, r.name, r.a.login, r.a.inherit, r.a.superuser, r.a.createrole, r.a.createdb, r.a.bypassrls, r.a.replication], [if access.managed {r.sql}, r.create, if !access.managed {r.alter}]])}).out}]
	}).out
	let edgeTable = (#valuesOr & {
		cols:   [{name: "ord", type: "int"}, {name: "member", type: "text"}, {name: "role", type: "text"}, {name: "inherit", type: "boolean"}, {name: "fix", type: "text"}]
		"rows": [for x in rows.edges {(#sqlRow & {vs: [x.ord, x.member, x.role, x.inherit, x.fix]}).out}]
	}).out
	let pairTable = (#valuesOr & {
		cols:   [{name: "member", type: "text"}, {name: "role", type: "text"}]
		"rows": [for x in rows.edges {(#sqlRow & {vs: [x.member, x.role]}).out}]
	}).out
	let settingTable = (#valuesOr & {
		cols:   [{name: "ord", type: "int"}, {name: "role", type: "text"}, {name: "role_sql", type: "text"}, {name: "key", type: "text"}, {name: "value", type: "text"}, {name: "fix", type: "text"}]
		"rows": [for x in rows.settings {(#sqlRow & {vs: [x.ord, x.role, x.sql, x.key, x.value, x.fix]}).out}]
	}).out
	let grantTable = (#valuesOr & {
		cols:   [{name: "ord", type: "int"}, {name: "role", type: "text"}, {name: "privilege", type: "text"}, {name: "fix", type: "text"}]
		"rows": [for x in rows.schema {(#sqlRow & {vs: [x.ord, x.role, x.privilege, x.fix]}).out}]
	}).out
	let phases = [
		// On a managed Postgres (state.database), a fix alters only what differs:
		// ALTER ROLE refuses an owner who lacks an attribute it names, even
		// unchanged (its owner lacks SUPERUSER, CREATEDB and REPLICATION), and
		// rds_replication, where it exists, stands for REPLICATION. Elsewhere the
		// check is the one databases have applied, byte for byte.
		[if access.managed {
			"""
				SELECT 1 AS phase, e.ord, CASE
				        WHEN r.oid IS NULL THEN e.create_fix
				        ELSE concat_ws(' ',
				          CASE WHEN d.attrs <> '' THEN format('ALTER ROLE %s WITH %s;', e.role_sql, d.attrs) END,
				          CASE WHEN e.replication AND NOT x.replicates AND rds.oid IS NOT NULL THEN format('GRANT rds_replication TO %s;', e.role_sql) END)
				      END AS fix
				      FROM \(roleTable) LEFT JOIN pg_roles r ON r.rolname = e.name
				      LEFT JOIN pg_roles rds ON rds.rolname = 'rds_replication'
				      CROSS JOIN LATERAL (SELECT r.rolreplication OR (e.replication AND EXISTS (SELECT FROM pg_auth_members m WHERE m.member = r.oid AND m.roleid = rds.oid)) AS replicates) x
				      CROSS JOIN LATERAL (SELECT concat_ws(' ',
				        CASE WHEN r.rolcanlogin <> e.login THEN CASE WHEN e.login THEN 'LOGIN' ELSE 'NOLOGIN' END END,
				        CASE WHEN r.rolinherit <> e.inherit THEN CASE WHEN e.inherit THEN 'INHERIT' ELSE 'NOINHERIT' END END,
				        CASE WHEN r.rolsuper <> e.superuser THEN CASE WHEN e.superuser THEN 'SUPERUSER' ELSE 'NOSUPERUSER' END END,
				        CASE WHEN r.rolcreaterole <> e.createrole THEN CASE WHEN e.createrole THEN 'CREATEROLE' ELSE 'NOCREATEROLE' END END,
				        CASE WHEN r.rolcreatedb <> e.createdb THEN CASE WHEN e.createdb THEN 'CREATEDB' ELSE 'NOCREATEDB' END END,
				        CASE WHEN r.rolbypassrls <> e.bypassrls THEN CASE WHEN e.bypassrls THEN 'BYPASSRLS' ELSE 'NOBYPASSRLS' END END,
				        CASE WHEN x.replicates <> e.replication AND NOT (e.replication AND rds.oid IS NOT NULL) THEN CASE WHEN e.replication THEN 'REPLICATION' ELSE 'NOREPLICATION' END END) AS attrs) d
				      WHERE r.oid IS NULL OR ROW(r.rolcanlogin, r.rolinherit, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolbypassrls, x.replicates)
				        IS DISTINCT FROM ROW(e.login, e.inherit, e.superuser, e.createrole, e.createdb, e.bypassrls, e.replication)
				"""
		}, """
			SELECT 1 AS phase, e.ord, CASE WHEN r.oid IS NULL THEN e.create_fix ELSE e.alter_fix END AS fix
			      FROM \(roleTable) LEFT JOIN pg_roles r ON r.rolname = e.name
			      WHERE r.oid IS NULL OR ROW(r.rolcanlogin, r.rolinherit, r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolbypassrls, r.rolreplication)
			        IS DISTINCT FROM ROW(e.login, e.inherit, e.superuser, e.createrole, e.createdb, e.bypassrls, e.replication)
			"""][0],
		"""
			SELECT 2, 0, format('ALTER DATABASE %I OWNER TO %I;', current_database(), current_user)
			      FROM pg_database WHERE datname = current_database() AND pg_get_userbyid(datdba)::text = ANY (\(names))
			""",
		"""
			SELECT 2, 1, format('ALTER SCHEMA %I OWNER TO pg_database_owner;', nspname)
			      FROM pg_namespace WHERE nspname = \(sname) AND pg_get_userbyid(nspowner)::text = ANY (\(names))
			""",
		"""
			SELECT 3, e.ord, e.fix FROM \(edgeTable)
			      WHERE NOT EXISTS (SELECT FROM pg_auth_members m WHERE m.member = to_regrole(quote_ident(e.member)) AND m.roleid = to_regrole(quote_ident(e.role)))
			""",
		"""
			SELECT 3, 1000 + e.ord, format('REVOKE ADMIN OPTION FOR %I FROM %I GRANTED BY %I;', e.role, e.member, pg_get_userbyid(m.grantor))
			      FROM \(edgeTable) JOIN pg_auth_members m ON m.member = to_regrole(quote_ident(e.member)) AND m.roleid = to_regrole(quote_ident(e.role))
			      WHERE m.admin_option
			""",
		"""
			SELECT 3, 2000 + e.ord, format('GRANT %I TO %I WITH INHERIT %s, SET TRUE GRANTED BY %I;', e.role, e.member, CASE WHEN e.inherit THEN 'TRUE' ELSE 'FALSE' END, pg_get_userbyid(m.grantor))
			      FROM \(edgeTable) JOIN pg_auth_members m ON m.member = to_regrole(quote_ident(e.member)) AND m.roleid = to_regrole(quote_ident(e.role))
			      WHERE NOT (m.set_option AND m.inherit_option = e.inherit)
			""",
		"""
			SELECT 4, 0, format('REVOKE %I FROM %I GRANTED BY %I;', pg_get_userbyid(m.roleid), pg_get_userbyid(m.member), pg_get_userbyid(m.grantor))
			      FROM pg_auth_members m
			      WHERE (pg_get_userbyid(m.member)::text = ANY (\(names)) OR pg_get_userbyid(m.roleid)::text = ANY (\(privileged)))
			        AND NOT (
			          m.admin_option AND NOT m.inherit_option AND NOT m.set_option
			          AND pg_get_userbyid(m.member)::text <> ALL (\(names))
			          AND EXISTS (SELECT FROM pg_database d JOIN pg_roles owner ON owner.oid = d.datdba
			                      WHERE d.datname = current_database() AND owner.oid = m.member AND owner.rolcreaterole)
			          AND EXISTS (SELECT FROM pg_roles grantor WHERE grantor.oid = m.grantor AND grantor.rolsuper)
			        )
			        AND NOT EXISTS (SELECT FROM \(pairTable) WHERE e.member = pg_get_userbyid(m.member)::text AND e.role = pg_get_userbyid(m.roleid)::text)\(rdsMember)
			""",
		// A replicating role's rds_replication carries no admin option; revoking
		// that alone keeps its replication.
		if access.managed {"""
			SELECT 4, 1, format('REVOKE ADMIN OPTION FOR rds_replication FROM %I GRANTED BY %I;', pg_get_userbyid(m.member), pg_get_userbyid(m.grantor))
			      FROM pg_auth_members m
			      WHERE pg_get_userbyid(m.roleid)::text = 'rds_replication' AND pg_get_userbyid(m.member)::text = ANY (\(replicating)) AND m.admin_option
			"""},
		"""
			SELECT 5, e.ord, e.fix FROM \(settingTable)
			      WHERE (SELECT substr(c, length(e.key) + 2) FROM pg_db_role_setting s, unnest(s.setconfig) c
			             WHERE s.setdatabase = 0 AND s.setrole = to_regrole(quote_ident(e.role)) AND starts_with(c, e.key || '=')) IS DISTINCT FROM e.value
			""",
		"""
			SELECT 6, e.ord, format('ALTER ROLE %s IN DATABASE %I RESET %s;', e.role_sql, current_database(), e.key) FROM \(settingTable)
			      WHERE EXISTS (SELECT FROM pg_db_role_setting s, unnest(s.setconfig) c
			                    WHERE s.setrole = to_regrole(quote_ident(e.role)) AND s.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database())
			                      AND starts_with(c, e.key || '='))
			""",
		"""
			SELECT 7, e.ord, e.fix FROM \(grantTable)
			      WHERE COALESCE(NOT has_schema_privilege(to_regrole(quote_ident(e.role)), \(sname), e.privilege), true)
			""",
		"""
			SELECT DISTINCT 7, 1000, CASE WHEN a.grantor = n.nspowner THEN '' ELSE format('SET ROLE %I; ', pg_get_userbyid(a.grantor)) END
			        || format('REVOKE CREATE ON SCHEMA %I FROM %s;', n.nspname, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_get_userbyid(a.grantee)::text) END)
			        || CASE WHEN a.grantor = n.nspowner THEN '' ELSE ' RESET ROLE;' END
			      FROM pg_namespace n CROSS JOIN LATERAL aclexplode(n.nspacl) a
			      WHERE n.nspname = \(sname) AND a.privilege_type = 'CREATE'
			        AND (a.grantee = 0 OR pg_get_userbyid(a.grantee)::text = ANY (\(names)))
			""",
		"""
			SELECT 8, 1, format('ALTER ROLE %I IN DATABASE %I SET search_path = %I;', current_user, current_database(), \(sname))
			      WHERE migration_schema IS DISTINCT FROM \(sname)
			""",
		"""
			SELECT 8, 2, format('GRANT USAGE, CREATE ON SCHEMA %I TO %I;', \(sname), current_user)
			      WHERE NOT (has_schema_privilege(current_user, \(sname), 'USAGE') AND has_schema_privilege(current_user, \(sname), 'CREATE'))
			""",
		"""
			SELECT 8, 3, format('ALTER ROLE %I BYPASSRLS;', current_user)
			      FROM pg_roles WHERE rolname = current_user AND NOT (rolbypassrls OR rolsuper)
			""",
		"""
			SELECT 8, 4, format('GRANT CREATE ON DATABASE %I TO %I;', current_database(), current_user)
			      WHERE NOT has_database_privilege(current_user, current_database(), 'CREATE')
			""",
	]
	out: """
		-- The database against its access model (state.provisioning: "checked"). Its owner
		-- provisioned it; a difference refuses the release with the statements that fix it.
		DO $access$
		DECLARE
		  fixes text;
		  migration_schema pg_catalog.name := (pg_catalog.current_schemas(false))[1];
		  migration_path pg_catalog.text := pg_catalog.current_setting('search_path');
		BEGIN
		  PERFORM pg_catalog.set_config('search_path', 'pg_catalog, pg_temp', true);
		  IF current_setting('server_version_num')::int < 160000 THEN
		    RAISE EXCEPTION 'checked provisioning requires PostgreSQL 16 or later';
		  END IF;
		  IF current_user::text = ANY (\(names)) THEN
		    RAISE EXCEPTION 'checked provisioning requires a migration login separate from the runtime roles';
		  END IF;
		  SELECT string_agg(fix, E'\\n' ORDER BY phase, ord, fix) INTO fixes FROM (
		    \(strings.Join(phases, "\n    UNION ALL\n    "))
		  ) d;
		  IF fixes IS NOT NULL THEN
		    RAISE EXCEPTION 'the database differs from the access model this release declares'
		      USING DETAIL = fixes,
		            HINT = 'The database''s owner runs the statements in DETAIL, then the release runs again (docs/access.md#generated-or-checked).';
		  END IF;
		  PERFORM pg_catalog.set_config('search_path', migration_path, true);
		END $access$;

		"""
}

// The owner's script for a database with none of the model's roles: every
// static statement the check names, in the order it names them.
#accessProvisionSql: {
	access: #access
	let rows = #accessRows & {"access": access}
	out: strings.Join(list.Concat([
		[for r in rows.roles {r.create + "\n"}],
		[for x in rows.edges {x.fix + "\n"}],
		[for x in rows.settings {x.fix + "\n"}],
		[for x in rows.schema {x.fix + "\n"}],
	]), "")
}

// The declared token roles as 001_roles.sql leaves them, restated on every
// release ahead of its migrations (the cluster's `roles` reconcile): initdb
// runs 001 once, and a role may be declared after it did, with a migration
// granting it something. Each is listed in `mecha.token_role`, which lets an
// outside issuer's token act as it and as no other; the tenancy floor that
// holds the list and reads it goes first, restated, since a database built
// before it has neither.
#tokenRolesSql: {
	roles: [...string]
	// Where the instance's owner provisions the roles (#accessCheckSql), which
	// are then not created, granted or bounded here: the check refuses their
	// absence, and the list, the floor and the prune are all this restates.
	checked: *false | bool
	out: mecha.#TenancySql + "\n" +
		[if !checked {"DO $$ BEGIN\n" + strings.Join([for r in roles {(#tokenRole & {role: r}).out}], "\n") + "END $$;\n" +
			"GRANT \(strings.Join([for r in roles {(#roleName & {role: r, declared: true}).out}], ", ")) TO authenticator;\n" +
			strings.Join([for r in roles {(#tokenRoleBounds & {role: r}).out}], "")}, ""][0] +
		"INSERT INTO mecha.token_role VALUES \(strings.Join([for r in roles {"('\(r)')"}], ", ")) ON CONFLICT DO NOTHING;\n" +
		(#tokenRolesPrune & {"roles": roles, "checked": checked}).out
}

// A role the program no longer declares: out of `mecha.token_role`, so the
// floor stops admitting another issuer's token as it, and out of
// authenticator's reach, so crud can no longer switch to it. Emitted where no
// role is declared too, since the release that removes the last one is the
// one that must prune it; a database that never held one is left as it was.
// One that did keeps the row '', which no role is named: the floor goes on
// reading a token naming no issuer as anon, since a crud not yet restarted, or
// an operator's key set, may still hold the issuer's keys, and the stack's own
// tokens have named its issuer since the app first trusted another.
//
// Every direct grant to authenticator is revoked by its grantor, since
// PostgreSQL revokes only that grantor's grants. An indirect membership
// refuses the release until authenticator can no longer reach the role.
// With `restate`, where no role is declared, the floor the marker is read by
// is restated first, for a database that held a role under an older floor.
#tokenRolesPrune: {
	checked: *false | bool
	roles:   *[] | [...string]
	restate: *false | bool
	_keep:   strings.Join(list.Concat([[for r in roles {"'\(r)'"}], ["''"]]), ", ")
	_floor: [if restate {"""
		DO $mecha_floor$ BEGIN
		  IF to_regclass('mecha.token_role') IS NULL THEN RETURN; END IF;
		  IF EXISTS (SELECT FROM mecha.token_role) THEN
		    EXECUTE $mecha_tenancy$\(mecha.#TenancySql)$mecha_tenancy$;
		  END IF;
		END $mecha_floor$;

		"""}, ""][0]
	_revokes: [if !checked {"""
		    FOR m IN SELECT DISTINCT grantor FROM pg_auth_members WHERE roleid = to_regrole(quote_ident(r)) AND member = to_regrole('authenticator') LOOP
		      EXECUTE format('REVOKE %I FROM authenticator GRANTED BY %I', r, pg_get_userbyid(m.grantor));
		    END LOOP;

		"""}, ""][0]
	out: _floor + """
		DO $$ DECLARE
		  r text;
		  m record;
		  held boolean;
		BEGIN
		  IF to_regclass('mecha.token_role') IS NULL THEN RETURN; END IF;
		  FOR r IN SELECT role_name FROM mecha.token_role WHERE role_name <> ALL (ARRAY[\(_keep)]::text[]) LOOP
		    IF to_regrole(quote_ident(r)) IS NULL OR to_regrole('authenticator') IS NULL THEN CONTINUE; END IF;
		\(_revokes)    -- Through any role it belongs to, not its own grants alone: a role
		    -- authenticator reaches by way of another is one crud can switch to.
		    held := pg_has_role('authenticator', to_regrole(quote_ident(r)), 'SET');
		    IF held THEN
		      RAISE EXCEPTION 'authenticator still holds %, a token role the program no longer declares, and this release could not revoke it', quote_ident(r);
		    END IF;
		  END LOOP;
		  DELETE FROM mecha.token_role WHERE role_name <> ALL (ARRAY[\(_keep)]::text[]);
		  IF FOUND THEN INSERT INTO mecha.token_role VALUES ('') ON CONFLICT DO NOTHING; END IF;
		END $$;

		"""
}

#publicUpdateSql: {
	let P = self
	e:        #Entity
	_t:       P.e.table
	_columns: strings.Join([for f in P.e.fields if !f.pk {f.name}], ", ")
	out: strings.Join([
		"DROP POLICY IF EXISTS \(P._t)_app_user_write ON \(P._t);",
		"REVOKE INSERT, UPDATE, DELETE ON \(P._t) FROM app_user;",
		"REVOKE UPDATE (\(strings.Join([for f in P.e.fields {f.name}], ", "))) ON \(P._t) FROM app_user;",
		if P._columns != "" {"GRANT UPDATE (\(P._columns)) ON \(P._t) TO app_user;"},
		(#grantPolicy & {table: P._t, command: "UPDATE", using: "true", check: "true"}).out,
	], "\n")
}

// What an entity's SELECT policy reads through a reach table: the owner, the
// groups and grants a private row names, or a folder child's parent. Its own
// definition so 806_read_reach.sql builds the predicate without the rest of
// #policySql.
#reachRead: {
	let R = self
	e!: {access: #Access, ...}
	// A folder child's parent, by the scalars its join reads (an entity
	// would be copied whole), and the entities a private row's fields name.
	parent!:      null | {table: string, pkType: string}
	entities!:    _
	reachExists!: bool
	_t:           R.e.table
	// Distinct from the outer table so the EXISTS correlation never shadows it.
	_alias: [if R._t == "pronto_reach" {"pronto_reach_row"}, "pronto_reach"][0]
	wholes: [if R.e.access.scope == "private" if R.e.access.wholes != _|_ {R.e.access.wholes}, {}][0]
	wholeReads: [for k, _ in R.wholes {"\(R._t).\(k) IN (SELECT \(R._t)_whole_\(k)())"}]
	if R.e.access.scope == "private" {
		pkOf: [for f in R.e.fields if f.pk != _|_ if f.pk {f.name}][0]
		_grouped: R.e.access.groups != _|_
		// A row that names its group by a reference to a shared row is written
		// only by someone who reads that row, or anyone could file a row into
		// a group they are no part of.
		within: strings.Join([if R._grouped for g in R.e.access.groups if g.of != _|_ for f in R.e.fields if f.name == g.of if f.ref != _|_ for _, x in R.entities if x.table == f.ref if x.access != _|_ if x.access.scope == "private" {
			[
				if (#isShared & {a: x.access}).out {" AND (\(R._t).\(g.of) IS NULL OR \(x.table)_role(\(R._t).\(g.of)) IS NOT NULL)"},
				if x.access.anyone != _|_ {""},
				// An unshared row is read by its owner alone.
				" AND (\(R._t).\(g.of) IS NULL OR EXISTS (SELECT 1 FROM \(x.table) x WHERE x.id = \(R._t).\(g.of) AND x.\(x.access.owner) = auth_uid()))",
			][0]
		}], "")
		facts: {
			owner: "\(R._t).\(R.e.access.owner)"
			subject: "auth_uid()"
			reached: [
				if R.reachExists {"EXISTS (SELECT 1 FROM \(R._t)_reach \(R._alias) WHERE \(R._alias).row_id = \(R._t).\(R.pkOf))"},
				"\(R._t).\(R.pkOf) IN (SELECT x.row_id FROM \(R._t)_reach x)",
			][0]
			role: "\(R._t)_role(\(R._t).\(R.pkOf))"
			fileable: strings.TrimPrefix(R.within, " AND ")
		}
		_driveRead: (#drivePredicate & {entry: [if (#isShared & {a: R.e.access}).out {"shared_read"}, if R.e.access.anyone != _|_ {"public_read"}, "private_read"][0], facts: R.facts}).sql
		// An admitted key reads first: OR keeps its order, so a subject the
		// key admits never gathers the per-row reach (docs/access.md, "Wholes").
		read: [if len(R.wholeReads) > 0 {"(\(strings.Join(R.wholeReads, " OR ")) OR \(R._driveRead))"}, R._driveRead][0]
		childKeyIndex: ""
	}
	if R.e.access.scope == "folder" {
		// The join casts the child's on-column when it differs in type from
		// the parent pk (a live-path child keys the parent's uuid as text);
		// Postgres has no cross-type = operator for uuid. The child's side, so
		// the parent's key index serves the lookup.
		_onType: [for f in R.e.fields if f.name == R.e.access.on {f.type}][0]
		onCast: [if R._onType == R.parent.pkType {""}, "::\(_sqlType[R.parent.pkType])"][0]
		_key: "\(R._t).\(R.e.access.on)\(R.onCast)"
		read: (#drivePredicate & {entry: "child_read", facts: reached: [
			if R.reachExists {"EXISTS (SELECT 1 FROM \(R.parent.table)_reach \(R._alias) WHERE \(R._alias).row_id = \(R._key))"},
			"\(R._key) IN (SELECT x.row_id FROM \(R.parent.table)_reach x)",
		][0]}).sql
		// The read probes the parent's reach once per row its key selects;
		// unindexed, every read of one parent scans the whole table.
		_keyIndexed: len([if R.e.indexes != _|_ for ix in R.e.indexes if ix.on == R.e.access.on if ix.using == "btree" {true}]) +
			len([for f in R.e.fields if f.name == R.e.access.on if f.pk != _|_ if f.pk {true}]) +
			len([for f in R.e.fields if f.name == R.e.access.on if f["unique"] != _|_ if f.unique {true}]) +
			len([if R.e.uniques != _|_ for u in R.e.uniques if len(u.cols) > 0 if u.cols[0] == R.e.access.on {true}])
		childKeyIndex: [if R._keyIndexed == 0 {"CREATE INDEX IF NOT EXISTS \(R._t)_\(R.e.access.on) ON \(R._t) (\(R.e.access.on));"}, ""][0]
	}
}

// Each entity of a program read through a reach table, by name: its table, the
// reach table and EXISTS predicate its read policy asks, and the folder child's
// column to index ("" where one serves), for 806_read_reach.sql and (its server
// entities') the native reconcile. Each is handed only what its predicate reads,
// the folder parent's table and key type and the entities its fields name, since
// an instance handed every entity copies them all. A program the group or grant
// refusals name is refused by them, not here.
#readReach: {
	let C = self
	code!: _
	out: {if len(C.code._groupViolations)+len(C.code._grantViolations) == 0
		for n, e in C.code.state.entities if e.access != _|_
		if (#isReadReach & {"e": e, if e.access.scope == "folder" {parent: C.code.state.entities[e.access.parent].access}}).out {
			let read = #reachRead & {
				"e": e
				parent: [if e.access.scope == "folder" {
					table: C.code.state.entities[e.access.parent].table
					pkType: [for f in C.code.state.entities[e.access.parent].fields if f.pk != _|_ if f.pk {f.type}][0]
				}, null][0]
				entities: {for f in e.fields if f.ref != _|_ for rn, r in C.code.state.entities if r.table == f.ref {(rn): r}}
				reachExists: true
			}
			(n): {
				table:  e.table
				reach:  "\([if read.parent != null {read.parent.table}, e.table][0])_reach"
				index:  [if read.childKeyIndex != "" {e.access.on}, ""][0]
				policy: "FOR SELECT TO app_user USING (\(read.read))"
			}
		}
	}
}

// Replaces 006_policies.sql's IN reach predicate with correlated EXISTS in
// 806_read_reach.sql, preserving whole-key order and indexing an unindexed
// folder child's parent key. An applied step: a kept edge directory refuses it
// changed.
#readReachSql: {
	read: {table: string, index: string, policy: string, ...}
	out: strings.Join(list.Concat([
		[if read.index != "" {"CREATE INDEX IF NOT EXISTS \(read.table)_\(read.index) ON \(read.table) (\(read.index));"}],
		// Stated whole, not through #grantPolicy: its USING is optional, and a
		// read policy without one reads every row.
		[(#policy & {name: "\(read.table)_app_user_select", table: read.table, rest: read.policy}).out],
	]), "\n")
}

// The same policies and indexes for native migrate's read_reach.sql, which runs
// on every release of a serving database: a table that stands as stated is left
// alone. Each policy is compared, whole, with the same policy made on an empty
// temporary copy of its table, which PostgreSQL prints the same way; the copies
// and every lock they took are rolled back with the block that made them. The
// tables that differ, and the reach tables their policies name, are locked
// together or not at all: a DROP POLICY per table would hold the first ones
// against every reader while it waits for a reader of the next.
#readReachReconcileSql: {
	reads: [...{table: string, reach: string, index: string, policy: string}]
	out: """
		DO $$
		DECLARE
		  -- table, its reach table, column to index, read policy
		  wants text[] := ARRAY[
		\(strings.Join([for r in reads {"    ARRAY[\(strings.Join([for v in [r.table, r.reach, r.index, r.policy] {(#sqlLit & {"v": v}).out}], ", "))]"}], ",\n"))
		  ];
		  want text[];
		  stale text[] := '{}';
		  reaches text[] := '{}';
		  indexed regclass;
		BEGIN
		  IF NOT has_database_privilege(current_database(), 'TEMPORARY') THEN
		    RAISE EXCEPTION 'read_reach: % may not create temporary tables, which the comparison needs', current_user
		      USING ERRCODE = 'insufficient_privilege', HINT = format('GRANT TEMPORARY ON DATABASE %I TO %I;', current_database(), current_user);
		  END IF;
		  BEGIN
		    FOREACH want SLICE 1 IN ARRAY wants LOOP
		      EXECUTE format('CREATE TEMP TABLE %1$I (LIKE public.%1$I)', want[1]);
		      EXECUTE format('CREATE POLICY %I ON pg_temp.%I %s', want[1] || '_app_user_select', want[1], want[4]);
		      IF NOT EXISTS (
		        SELECT FROM pg_policy p
		        JOIN pg_policy w ON w.polname = p.polname AND w.polrelid = to_regclass(format('pg_temp.%I', want[1]))
		        JOIN pg_class c ON c.oid = p.polrelid
		        WHERE p.polrelid = to_regclass(format('public.%I', want[1])) AND c.relrowsecurity
		          AND (p.polcmd, p.polpermissive, p.polroles) = (w.polcmd, w.polpermissive, w.polroles)
		          AND pg_get_expr(p.polqual, p.polrelid) = pg_get_expr(w.polqual, w.polrelid)
		      ) OR want[3] <> '' AND NOT EXISTS (
		        SELECT FROM pg_index
		        WHERE indexrelid = to_regclass(format('public.%I', want[1] || '_' || want[3])) AND indisvalid
		      ) THEN
		        stale := stale || want[1];
		        reaches := reaches || want[2];
		      END IF;
		      -- The next predicate must not find this copy.
		      EXECUTE format('DROP TABLE pg_temp.%I', want[1]);
		    END LOOP;
		    RAISE EXCEPTION USING ERRCODE = 'PR001';
		  EXCEPTION WHEN SQLSTATE 'PR001' THEN
		    NULL;
		  END;
		  IF stale = '{}' THEN
		    RETURN;
		  END IF;
		  FOR attempt IN 1..10 LOOP
		    BEGIN
		      EXECUTE 'LOCK TABLE ' || (SELECT string_agg(format('public.%I', t), ', ') FROM unnest(stale) t) || ' IN ACCESS EXCLUSIVE MODE NOWAIT';
		      EXECUTE 'LOCK TABLE ' || (SELECT string_agg(DISTINCT format('public.%I', t), ', ') FROM unnest(reaches) t) || ' IN ACCESS SHARE MODE NOWAIT';
		      EXIT;
		    EXCEPTION WHEN lock_not_available THEN
		      IF attempt = 10 THEN
		        RAISE EXCEPTION 'read_reach: % in 10 tries a second apart; nothing was changed on %', SQLERRM, array_to_string(stale, ', ')
		          USING ERRCODE = 'lock_not_available', HINT = 'End the transaction that holds it, then release again.';
		      END IF;
		    END;
		    PERFORM pg_sleep(1);
		  END LOOP;
		  FOREACH want SLICE 1 IN ARRAY wants LOOP
		    CONTINUE WHEN want[1] <> ALL (stale);
		    IF want[3] <> '' THEN
		      SELECT indexrelid INTO indexed FROM pg_index
		        WHERE indexrelid = to_regclass(format('public.%I', want[1] || '_' || want[3])) AND NOT indisvalid;
		      IF FOUND THEN
		        EXECUTE format('DROP INDEX %s', indexed);
		      END IF;
		      EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON public.%I (%I)', want[1] || '_' || want[3], want[1], want[3]);
		    END IF;
		    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', want[1]);
		    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', want[1] || '_app_user_select', want[1]);
		    EXECUTE format('CREATE POLICY %I ON public.%I %s', want[1] || '_app_user_select', want[1], want[4]);
		  END LOOP;
		END $$;
		"""
}

// An entity's field behaviour (#Field.outputOnly, #Field.immutable), as
// AIP-203 states it, held for the clients: a write PostgREST makes as
// a role a token names, which is any role authenticator may switch to
// (001_roles.sql) but the service, whose token is the server's own. Asked of
// the membership rather than of a list, so a token role declared later is held
// by a trigger emitted before it. The function is the invoker's, so
// `current_user` is the role the statement runs as; a write a SECURITY
// DEFINER machine or lifecycle trigger makes runs as its owner, which no
// token names, and a computation, a seed and a migration are no client either.
// Where there is no authenticator, no write comes through PostgREST. Named
// to fire first, as a table's triggers fire in the order of their names and
// a digit sorts before every name the program gives one: a machine's
// interpreter reads NEW after it.
// An output-only value a client sends is replaced, never refused: an insert
// takes the column's default, an update keeps the column's value. An
// immutable change is refused as an invalid argument, which PostgREST
// answers 400; the same value passes. A json value has no equality operator,
// and is compared as the value it states, as jsonb: an object restated with
// its keys in another order or other whitespace is the same object.
// An edge database refuses an applied step whose text changed, so what holds
// an immutable field for every other role is a step of its own (#immutableSql).
#fieldBehaviorSql: {
	let F = self
	e:        _
	columns!: _
	_t:       F.e.table
	_fn:      "trg_\(F._t)_field_behavior"
	_outputOnly: [for f in F.e.fields if f.outputOnly != _|_ if f.outputOnly {
		let column = #machineColumn & {columns: F.columns, entityName: F.e.name, fieldName: f.name}
		name: f.name
		default: [
			if f.default != _|_ {f.default},
			if column.initial != _|_ {(#sqlLit & {v: column.initial}).out},
			"NULL",
		][0]
	}]
	_immutable: [for f in F.e.fields if f.immutable != _|_ if f.immutable {
		name: f.name
		cast: [if f.type == "json" || f.type == "geojson" {"::jsonb"}, ""][0]
	}]
	out: """
		CREATE OR REPLACE FUNCTION "\(_fn)"() RETURNS trigger
		LANGUAGE plpgsql SET search_path = public, pg_catalog AS $$
		BEGIN
		  IF current_user = 'service' OR to_regrole('authenticator') IS NULL THEN
		    RETURN NEW;
		  END IF;
		  IF NOT pg_has_role('authenticator', current_user, 'SET') THEN
		    RETURN NEW;
		  END IF;
		  IF TG_OP = 'INSERT' THEN
		\(strings.Join([for f in _outputOnly {"    NEW.\"\(f.name)\" := \(f.default);\n"}], ""))    RETURN NEW;
		  END IF;
		\(strings.Join([for f in _outputOnly {"  NEW.\"\(f.name)\" := OLD.\"\(f.name)\";\n"}], ""))\(strings.Join([for f in _immutable {
			"  IF NEW.\"\(f.name)\"\(f.cast) IS DISTINCT FROM OLD.\"\(f.name)\"\(f.cast) THEN\n" +
				"    RAISE EXCEPTION '\(F._t).\(f.name) is immutable: it is set when the row is created and never changed' USING ERRCODE = 'invalid_parameter_value';\n" +
				"  END IF;\n"
		}], ""))  RETURN NEW;
		END $$;

		DROP TRIGGER IF EXISTS "0_\(F._t)_field_behavior" ON "\(F._t)";
		CREATE TRIGGER "0_\(F._t)_field_behavior"
		  BEFORE INSERT OR UPDATE ON "\(F._t)"
		  FOR EACH ROW
		  EXECUTE FUNCTION "\(_fn)"();
		"""
}

// An entity's immutable fields, held for every role and a replica's apply
// (ENABLE ALWAYS). After the row's BEFORE triggers, so it judges what they
// leave: a field that is outputOnly too keeps its value through a client's
// update. Named to fire before any trigger acting on the change it refuses,
// the word first so that a long table's name truncates apart from
// #fieldBehaviorSql's.
#immutableSql: {
	let I = self
	e:  _
	_t: I.e.table
	_fields: [for f in I.e.fields if f.immutable != _|_ if f.immutable {
		name: f.name
		cast: [if f.type == "json" || f.type == "geojson" {"::jsonb"}, ""][0]
	}]
	out: [if len(_fields) > 0 {"""
		CREATE OR REPLACE FUNCTION "trg_immutable_\(I._t)"() RETURNS trigger
		LANGUAGE plpgsql SET search_path = public, pg_catalog AS $$
		BEGIN
		\(strings.Join([for f in _fields {
		"  IF NEW.\"\(f.name)\"\(f.cast) IS DISTINCT FROM OLD.\"\(f.name)\"\(f.cast) THEN\n" +
			"    RAISE EXCEPTION '\(I._t).\(f.name) is immutable: it is set when the row is created and never changed' USING ERRCODE = 'invalid_parameter_value';\n" +
			"  END IF;\n"
	}], ""))  RETURN NULL;
		END $$;

		-- Replacing a healthy trigger would block writers on every release.
		-- pg_trigger.tgtype: AFTER, UPDATE (16), ROW (1).
		DO $$ BEGIN
		  IF NOT EXISTS (
		    SELECT FROM pg_trigger WHERE tgrelid = '"\(I._t)"'::regclass AND tgname = '0_immutable_\(I._t)'
		    AND tgfoid = '"trg_immutable_\(I._t)"()'::regprocedure AND tgtype = 17
		    AND tgenabled = 'A' AND tgqual IS NULL AND tgattr = ''::int2vector
		  ) THEN
		    CREATE OR REPLACE TRIGGER "0_immutable_\(I._t)"
		      AFTER UPDATE ON "\(I._t)"
		      FOR EACH ROW
		      EXECUTE FUNCTION "trg_immutable_\(I._t)"();
		    ALTER TABLE "\(I._t)" ENABLE ALWAYS TRIGGER "0_immutable_\(I._t)";
		  END IF;
		END $$;
		"""}, ""][0]
}

// The field behaviour of tables that state none, taken off a database that
// held it. A table's lock is taken only where its trigger stands, so a release
// pays nothing for a table that never had one; a table not yet created has
// none.
#fieldBehaviorDropSql: {
	kind: *"field_behavior" | "immutable"
	tables: [...string]
	_name: [if kind == "immutable" {"'immutable_' || t"}, "t || '_field_behavior'"][0]
	out: """
		DO $$
		DECLARE
		  t text;
		BEGIN
		  FOREACH t IN ARRAY ARRAY[\(strings.Join([for t in tables {(#sqlLit & {v: t}).out}], ", "))]::text[] LOOP
		    IF EXISTS (SELECT FROM pg_trigger WHERE tgrelid = to_regclass(format('public.%I', t)) AND tgname = ('0_' || \(_name))::name) THEN
		      EXECUTE format('DROP TRIGGER %I ON public.%I', '0_' || \(_name), t);
		    END IF;
		    EXECUTE format('DROP FUNCTION IF EXISTS public.%I()', 'trg_' || \(_name));
		  END LOOP;
		END $$;
		"""
}

// The server entities that state a field behaviour.
#behaved: {
	e!:  _
	out: len([for f in e.fields for b in ["outputOnly", "immutable"] if f[b] != _|_ if f[b] {f}]) > 0
}

// A publication over a table list, brought up to the list and its options
// whoever made it: a database outliving its volume would publish every table
// but the newest, and a WAL reader that arrives first makes it without the
// generated columns. The options sit outside the DO block, where squawk sees them.
#publication: {
	let P = self
	name:   string
	tables: [...string]
	out: """
		DO $$ DECLARE t text; BEGIN
		  IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = '\(P.name)') THEN
		    CREATE PUBLICATION \(P.name) FOR TABLE \(strings.Join(P.tables, ","));
		  END IF;
		  FOREACH t IN ARRAY ARRAY[\(strings.Join([for t in P.tables {"'\(t)'"}], ","))] LOOP
		    IF NOT EXISTS (SELECT 1 FROM pg_publication_tables
		                   WHERE pubname = '\(P.name)' AND schemaname = 'public' AND tablename = t) THEN
		      EXECUTE format('ALTER PUBLICATION \(P.name) ADD TABLE %I', t);
		    END IF;
		  END LOOP;
		END $$;
		ALTER PUBLICATION \(P.name) SET (publish_generated_columns = stored);
		"""
}

// The feed's transaction markers (mecha.txn_trace, mecha's rls.sql): the
// table joins the feed's publication and not Electric's, which would sync it
// to no reader, and every published table marks the transaction writing it.
// Not in conduit's `tables`, which does not filter logrepl and resolves each
// entry's key as one quoted identifier, so a schema-qualified name fails it.
// Conduit names a collection without its schema, so the marker reaches the
// bus as `__table: txn_trace`, which an app table must not also be.
#txnMarker: {
	let M = self
	pub:         string
	tables:      [...string]
	_unshadowed: true & !list.Contains(M.tables, "txn_trace")
	out: strings.Join(list.Concat([[
		"""
			DO $$ BEGIN
			  IF NOT EXISTS (SELECT 1 FROM pg_publication_tables
			                 WHERE pubname = '\(M.pub)' AND schemaname = 'mecha' AND tablename = 'txn_trace') THEN
			    ALTER PUBLICATION \(M.pub) ADD TABLE mecha.txn_trace;
			  END IF;
			END $$;
			""",
	], [for t in M.tables {
		"""
			CREATE OR REPLACE TRIGGER mark_txn BEFORE INSERT OR UPDATE OR DELETE ON \(t)
			  FOR EACH STATEMENT EXECUTE FUNCTION mecha.mark_txn();
			"""
	}]]), "\n")
}

// The server tables the change feed leaves out. The Conversion outbox
// (#conversionState) is the airlock's alone and its rows hold buyers' emails,
// so no pipeline reads it from the bus. Every other server table rides the
// feed, an internal one too: a schedule's tick table is internal, and drains
// read it.
#offFeed: {
	code!: _
	out: [if code.meta.ads.buy.conversions != _|_ {#conversionTable}]
}

// Column conduit stamps onto every bus row naming the table it came from. Not
// a database column: it exists only on the wire, so it must not collide with
// one, hence the reserved prefix.
_cdcTableField:  "__table"
_cdcBeforeField: "__before"

// A cdc-events stream's input processors: mecha's cdc_trace_join (the
// transform's -r cdc-trace.yaml) consumes the transaction markers and stamps
// each row's @traceparent, keyed by a name unique to the stream.
#cdcTraceJoin: {
	let J = self
	consumer: string
	out:      [{mutation: "meta cdc_consumer = \(json.Marshal(J.consumer))"}, {resource: "cdc_stream_trim"}, {resource: "cdc_trace_join"}]
}

// Sent with each call a stream makes for a row, so the call joins the row's
// transaction's trace and, through mecha.mark_txn, the write it makes is
// marked with that trace too. Unset metadata sends no header.
_traceHeader: include_patterns: ["^traceparent$"]

// Durable retry (mecha's change-capture): which input a record came by, and
// the record as it came, so a failure hands the record itself to its group's
// retry stream and Dapr's redelivery reaches the same stream at /replay.
#retryInput: [{mutation: """
	meta cdc_via = if @redis_stream.or("") != "" { "stream" } else if @http_server_request_path.or("") != "" { "replay" } else { "wake" }
	meta cdc_original = content().string()
	"""}]
#replayInput: http_server: {path: "/replay", timeout: "5m"}

// A release turns durable retry on by naming the group in CDC_RETRY_GROUPS;
// elsewhere a failed record is replayed in memory, as without it.
#retryOutput: {
	let O = self
	group: string
	main:  _
	on:    "env(\"CDC_RETRY_GROUPS\").or(\"[]\").parse_json().contains(\(json.Marshal(O.group)))"
	_handoff: {
		redis_streams: {
			url:      "${REDIS_URL}"
			stream:   "\(O.group)-retry"
			body_key: "data"
			metadata: exclude_prefixes: [""]
		}
		processors: [{mapping: "root = @cdc_original"}]
	}
	out: switch: cases: [
		// A redelivery that fails answers Dapr an error, so it counts the attempt.
		{check: "@cdc_via == \"replay\" && @cdc_failed != null", output: reject: "${! @cdc_failed }"},
		{check: "@cdc_via == \"replay\"", output: O.main},
		{check: "@cdc_via == \"wake\"", output: fallback: [O.main, {drop: {}, processors: [{crash: "\(O.group): startup sweep output failed: ${! @fallback_error }"}]}]},
		{check: "@cdc_via == \"stream\" && @cdc_failed != null && \(O.on)", output: O._handoff},
		{check: "@cdc_via == \"stream\" && \(O.on)", output: fallback: [O.main, O._handoff]},
		{output: O.main},
	]
}

#rpkPipeline: {
	let R = self
	p:           #Pipeline
	sourceTable: string
	sinkTable:   string
	sinkPk:      string
	// {table: {column: carrier}} over the publication; see cdc-carriers.blobl.
	carriers: [string]: [string]: string
	// Auth'd clusters put every table behind RLS, so the transform's reads
	// and writes carry the service token; ${SERVICE_JWT} is benthos env
	// interpolation, resolved from the transform service's environment.
	authOn: *false | bool
	// A keyed transform posts an array of sink rows, one per key, so the
	// upsert must conflict on the sink pk; the singleton path conflicts on id.
	_onConflict: [if R.p.key != _|_ {R.sinkPk}, "id"][0]
	// The read is absolute, which is what makes the sink idempotent under
	// at-least-once delivery. The branch grafts the fetched aggregate rows onto
	// the event as root.rows, keeping the opencdc event (payload.before/after
	// as JSON-encoded row strings) beside the rows so a delete's key stays
	// reachable for delete-to-zero emissions.
	_fetch: branch: {
		processors: [{
			http: {
				url:      "${CRUD_URL}/\(R.sourceTable)?\(R.p.transform.aggregate)"
				verb:     "GET"
				metadata: _traceHeader
				if R.authOn {
					headers: Authorization: "Bearer ${SERVICE_JWT}"
				}
			}
		}]
		result_map: "root.rows = this"
	}
	// The start's sweep: every source row as the bus would carry its insert,
	// already in carrier form, which is what PostgREST serves. Each row's
	// transform reads the aggregate once per sweep, from cdc-trace.yaml's
	// cache. A key whose source rows are all gone is not swept.
	_sweep: [
		{
			"try": [
				{
					http: {
						url:      "${CRUD_URL}/\(R.sourceTable)"
						verb:     "GET"
						metadata: _traceHeader
						if R.authOn {
							headers: Authorization: "Bearer ${SERVICE_JWT}"
						}
					}
				}
				if R.p.key != _|_ {
					{mapping: """
						let key = \(json.Marshal(R.p.key))
						let rows = this.enumerated().fold({}, item -> item.tally.assign({
							(if item.value.value.exists($key) && item.value.value.get($key) != null { "k:" + item.value.value.get($key).string() } else { "i:" + item.value.index.string() }): item.value.value
						})).values()
						root = $rows.map_each(r -> {"data": r.assign({"__table": \(json.Marshal(R.sourceTable))}).format_json(no_indent: true, escape_html: false).string()})
						"""}
				}
				if R.p.key == _|_ {
					{mapping: "root = this.map_each(r -> {\"data\": r.assign({\"__table\": \(json.Marshal(R.sourceTable))}).format_json(no_indent: true, escape_html: false).string()})"}
				}
				{unarchive: format: "json_array"}
			]
		},
		{catch: [{crash: "\(R.p.name): startup sweep failed: ${! error() }"}]},
	]
	out: {
		input: sequence: inputs: [
			// Finish the startup sweep before opening live stream or replay
			// inputs so slower initial writes never overwrite newer live events.
			{generate: {count: 1, interval: "", mapping: "root = {\"wake\": \"start\"}"}},
			{
				broker: inputs: [{
					redis_streams: {
						url:            "${REDIS_URL}"
						streams:        ["cdc-events"]
						body_key:       "data"
						consumer_group: R.p.group
					}
				}, #replayInput]
			},
		]
		input: processors: list.Concat([#retryInput, (#cdcTraceJoin & {consumer: R.p.group}).out])
		pipeline: processors: [
			{switch: [{check: "@cdc_via == \"wake\"", processors: R._sweep}]},
			// Ahead of the fetch on purpose: cdc-events carries every table and
			// each stream reads all of it, so a message the mapping will discard
			// otherwise costs a PostgREST GET first. Which messages are its own
			// is the mapping's decision — this only spares the malformed.
			{mapping: "root = if this.exists(\"data\") && this.data.type() == \"string\" && this.data.length() > 0 { this } else { deleted() }"},
			// The bus row in carrier form, so a mapping reads the values
			// PostgREST and the client hold rather than conduit's text
			// spellings. Inside a `try` with the fetch and the transform: a
			// failed processor does not stop the ones after it, so without this
			// a refused row still pays a PostgREST GET, still runs the app's
			// mapping over unconverted values, and reaches the catch with the
			// transform's output in hand instead of the row that refused.
			{
				"try": [
					{
						switch: [
							{check: "@cdc_via == \"wake\"", processors: [{branch: {processors: [{cached: {cache: "cdc_sweep", key: "${! @cdc_consumer }", processors: R._fetch.branch.processors}}], result_map: R._fetch.branch.result_map}}]},
							{processors: [{bloblang: "let carriers = \(json.Marshal(R.carriers))\n" + _cdcTypesAsset}, R._fetch]},
						]
					},
					{bloblang: R.p.transform.bloblang},
				]
			},
			// A failed processor leaves the message untouched and carries on, so
			// without this a throwing mapping silently POSTs the CloudEvent
			// envelope and the only trace is PostgREST rejecting a column named
			// `data`. Name the pipeline and the input; durable retry keeps the
			// record for its retry stream, and otherwise it drops: the read is
			// absolute, so the next event for that key repairs the sink.
			{
				catch: [
					{
						log: {
							level:   "ERROR"
							message: "\(R.p.name): transform failed (${! error() }) on ${! content() }"
						}
					},
					{
						switch: [
							{check: "@cdc_via == \"wake\"", processors: [{crash: "\(R.p.name): startup sweep failed: ${! error() }"}]},
						]
					},
					{mapping: """
						meta cdc_failed = error()
						root = if (@cdc_via == "stream" && \((#retryOutput & {group: R.p.group, main: null}).on)) || @cdc_via == "replay" { this } else { deleted() }
						"""},
				]
			},
			// Collapse swept rows to one deduplicated bulk upsert so startup
			// never sends redundant or quadratic per-key writes.
			{
				switch: [
					{
						check: "@cdc_via == \"wake\""
						processors: [
							{archive: format: "json_array"},
							{mapping: """
								meta cdc_via = "wake"
								let pk = \(json.Marshal(R._onConflict))
								let flat = this.map_each(m -> if m.type() == "array" { m } else { [m] }).flatten()
								let deduped = $flat.fold({}, item -> item.tally.assign({
									item.value.get($pk).string(): item.value
								})).values()
								root = if $deduped.length() > 0 { $deduped } else { deleted() }
								"""},
						]
					},
				]
			},
		]
		let _main = {
			retry: {
				max_retries: 3
				backoff:     {initial_interval: "2s", max_interval: "30s", max_elapsed_time: "3m"}
				output: http_client: {
					// CRUD_URL is PostgREST direct, never the gateway: Caddy's
					// client-facing Prefer injection would clobber the
					// merge-duplicates upsert below.
					url:      "${CRUD_URL}/\(R.sinkTable)?on_conflict=\(R._onConflict)"
					verb:     "POST"
					metadata: _traceHeader
					headers: {
						"Content-Type": "application/json"
						Prefer:         "resolution=merge-duplicates"
						if R.authOn {
							Authorization: "Bearer ${SERVICE_JWT}"
						}
					}
					successful_on: [200, 201]
				}
			}
		}
		output: (#retryOutput & {group: R.p.group, main: _main}).out
	}
}

// Scheduled pipeline: a generate input ticks, one bloblang processor stamps
// the filter's time tokens as metadata (and the PATCH body as root), and the
// http_client mutates the sink rows the filter matches. Derived entirely —
// no .blobl assembly, no browser shim.
#rpkScheduled: {
	let R = self
	p:          #Pipeline
	sinkTable:  string
	authOn:     *false | bool // same service-token contract as #rpkPipeline
	_hasCutoff: strings.Contains(R.p.filter, "{cutoff}")
	_hasNowts:  strings.Contains(R.p.filter, "{nowts}")
	if R._hasCutoff {
		_windowSeconds: (#durationSeconds & {d: R.p.window}).out
	}
	_metaLines: list.Concat([
		[if R._hasCutoff {"meta cutoff = (timestamp_unix() - \(R._windowSeconds)).ts_format(\"2006-01-02T15:04:05.000000Z\", \"UTC\")"}],
		[if R._hasNowts {"meta nowts = now().ts_format(\"2006-01-02T15:04:05.000000Z\", \"UTC\")"}],
	])
	_rootLine: [if R.p.set != _|_ {"root = " + json.Marshal(R.p.set)}, "root = {}"][0]
	_url: "${CRUD_URL}/\(R.sinkTable)?" + strings.Replace(
		strings.Replace(R.p.filter, "{cutoff}", "${! meta(\"cutoff\") }", -1),
		"{nowts}", "${! meta(\"nowts\") }", -1,
	)
	out: {
		input: generate:      {interval: (#durationSeconds & {d: R.p.interval}).go, mapping: "root = {}"}
		pipeline: processors: [{bloblang: strings.Join(list.Concat([R._metaLines, [R._rootLine]]), "\n")}]
		output: retry: {
			max_retries: 3
			backoff:     {initial_interval: "2s", max_interval: "30s", max_elapsed_time: "3m"}
			output: http_client: {
				url:  R._url
				verb: [if R.p.action == "delete" {"DELETE"}, "PATCH"][0]
				if R.p.action == "update" || R.authOn {
					headers: {
						if R.p.action == "update" {
							"Content-Type": "application/json"
						}
						if R.authOn {
							Authorization: "Bearer ${SERVICE_JWT}"
						}
					}
				}
				successful_on: [200, 204]
			}
		}
	}
}

// A drain's stream: a change to one of its tables and the stream's start
// become the same call, and anything else is dropped, a message that is not
// JSON included. Whatever arrives within a second of
// the first is one batch and one call, so a burst of queue rows, and the
// deletes the call itself makes of them, cost a call per batch rather than per
// row. Those deletes are what wake it again while work remains, and the call
// that finds none changes nothing, so an idle stack calls nothing.
#rpkDrain: {
	let R = self
	d:      #Drain
	app:    string
	authOn: *false | bool // same service-token contract as #rpkPipeline
	out: {
		input: broker: inputs: [
			{
				redis_streams: {
					url:            "${REDIS_URL}"
					streams:        ["cdc-events"]
					body_key:       "data"
					consumer_group: "\(R.app)-\(R.d.name)"
				}
			},
			// Rows queued before change capture began, or while the stream was
			// down past the bus's retention, were never heard.
			{generate: {count: 1, interval: "", mapping: "root = {\"wake\": \"start\"}"}},
			#replayInput,
		]
		input: processors: list.Concat([#retryInput, (#cdcTraceJoin & {consumer: "\(R.app)-\(R.d.name)"}).out])
		pipeline: {
			threads: 1
			processors: [{mapping: """
				let row = this.catch({})
				let table = $row.data.or("").parse_json().catch({}).\(_cdcTableField).or("")
				root = if $row.exists("wake") || \(json.Marshal(R.d.on)).contains($table) { {"body": \(json.Marshal(R.d.body)), "trace": @traceparent.or("")} } else { deleted() }
				"""}]
		}
		let _main = {
			http_client: {
				// PostgREST direct, as every stream reaches it.
				url:           "${CRUD_URL}/rpc/\(R.d.call)"
				verb:          "POST"
				timeout:       R.d.timeout
				max_in_flight: 1
				headers: {
					"Content-Type": "application/json"
					if R.authOn {
						Authorization: "Bearer ${SERVICE_JWT}"
					}
				}
				metadata:      _traceHeader
				successful_on: [200, 204]
				batching: {
					period: "1s"
					// The bodies are equal, so the batch's is one of them.
					processors: [{archive: format: "json_array"}, {resource: "cdc_trace_batch"}, {mapping: "root = this.index(0).body"}]
				}
			}
		}
		output: (#retryOutput & {group: "\(R.app)-\(R.d.name)", main: _main}).out
	}
}

// Every stream the transform runs, by name. A pipeline and a drain share the
// file docker/<app>-<name>.yaml, so one name for both is a conflict here.
#streams: {
	let S = self
	code: _
	out: {
		for n, _ in S.code.state.pipelines {(n): "pipeline"}
		for n, d in S.code.state.drains if d.stream {(n): "drain"}
	}
}

// The shell config is a file map, not a DSL: screen semantics live in the
// generated HTML/CSS/Jessie themselves; this only wires routes, data files,
// and pipeline topology to the filesystem. All paths are app-relative — the
// same path language as the manifest.
#shellConfig: {
	let S = self
	code!:             _
	development:       *false | bool
	adapters:          *[] | [...string]
	includeRoutes:     *true | bool
	includeSchema:     *true | bool
	includeSeed:       *true | bool
	includeRouteOrder: *false | bool
	includeSeedTables: *false | bool
	seedFiles?:        [string]: string
	_appAdapters: {for _, screen in S.code.surface.screens for p in screen.files.adapters if !strings.HasPrefix(p, "/") {
		(pathpkg.Base(p)): {(p): true}
	}}
	_composedHandlers: [if S.code.state.cortex != _|_ for _, chart in S.code.state.cortex if chart.setup != _|_ for name, actor in chart.setup.actors if (actor.via == "session" || actor.via == "sync" || actor.via == "local") if actor.handler != _|_ {"shell/handlers/\(name).js"}]
	migrations:        [...string]
	// The terminal's measured floors, carried into the file visual lint
	// reads. #scale publishes the same struct as --min-*, so the rung an author
	// is sent to and the threshold a tap target is held to are one declaration.
	floors: [string]: int
	// The terminal's hatch seats, for the detail grammar an answer crosses in.
	hatch: [string]: {detail: {keys: int, ...}, ...}
	// The terminal's presenter offer: the pinned scripts' integrity, the
	// policy both doors send with the presenter's worker script, and the
	// fetch destinations they answer from static files only.
	presenter: {policy: string, scripted: [...string], scripts: [string]: string}
	// Whether the cluster runs an auth and a crud service: #serverOn, the
	// predicate that emits them, carried into the file visual lint reads.
	server: bool
	// The native hosts the app ships beside the web one, carried into
	// shell.yaml so project-native.ts projects its screens to DivKit and winio
	// and a host's bundle is built only for a host the program names.
	native: [...("android" | "ios" | "macos" | "windows" | "linux")]
	// The tables the terminal registers, each with the durability it builds
	// the collection from (#App.#collections says which).
	// Development admits declared capabilities before markup first uses them.
	_collections: {
		if !S.development {for t, n in S.code.#collections {(t): n}}
		for _, p in S.code.surface.preferences {(p.table): S.code._entityByTable[p.table]}
		if S.development {for n, e in S.code.state.entities {(e.table): n}}
	}
	_tables:    {for t, _ in S._collections {(t): true}}
	_tablePath: {for t, n in S._collections {(t): S.code.state.entities[n].durability}}

	// Browser-only durabilities. They are collections like any other — read by a
	// data-live region, mutated by a form — but the terminal builds them from
	// a local factory instead of an Electric shape, so they cannot be listed
	// among the tables it subscribes.
	_localTables: {for _, e in S.code.state.entities if !e.server {(e.table): true}}
	_local:       {for t, p in S._tablePath if S._localTables[t] != _|_ {(t): p}}
	_tableKeys:   {for t, n in S._collections {(t): S.code._readKey[n]}}
	_nonIdKeys:   {for t, k in S._tableKeys if k != "id" {(t): k}}
	// Natural keys only: a partial unique (`where:`) witnesses a slot's
	// cardinality but cannot resolve an upsert, so it stays out of `uniques:`.
	_naturalKeys:  {for _, e in S.code.state.entities {(e.table): [for u in e.uniques if u.where == _|_ {u.cols}]}}
	_uniqueTables: [for t, ks in S._naturalKeys if len(ks) > 0 {t}]
	// Partial uniques travel apart, as the whole invariant: the terminal
	// reconciles surviving browser-durability rows against them at first load.
	_partialUniques: {for _, e in S.code.state.entities {(e.table): [for u in e.uniques if u.where != _|_ {cols: u.cols, where: u.where}]}}
	_partialTables:  [for t, ps in S._partialUniques if len(ps) > 0 {t}]
	// A local table's `required: false` columns and their types, which the
	// terminal fills on stored rows that predate them (data-sync.js fill).
	// Server tables are left out: Postgres answers a missing value as null.
	_optional:       {for _, e in S.code.state.entities if S._local[e.table] != _|_ {(e.table): [for f in e.fields if !f.required && !f.retired {name: f.name, type: f.type}]}}
	_optionalTables: [for t, cs in S._optional if len(cs) > 0 {t}]
	// What the terminal's own checks judge an app against: the columns a filter
	// may name, the pk, unique field or declared unique that witnesses a slot's
	// cardinality, the durability and type a machine region's writes are held to, the
	// values a data-when may state (check-markup.ts), and the domain a generated row's
	// column is drawn from and the field a mecha machine moves (check-battery.ts). Scoped to the
	// tables the terminal registers, and to the field attributes those checks
	// read — shell.yaml carries one projection of the program per reader, and
	// this is the terminal's.
	//
	// `enum` and `bounds` are the two halves of one answer, apart because they
	// are read apart: the closed set a markup rule holds a data-when to, and
	// everything an open constraint still says about a value — which only the
	// battery asks for, and which it takes as one object.
	_schema: {for _, e in S.code.state.entities if S._tables[e.table] != _|_ {
		(e.table): {
			durability: e.durability
			// A retired field is a column the database keeps and an ordinal the
			// program remembers; the bundle is told of neither.
			fields: [for f in e.fields if !f.retired {
				name:     f.name
				type:     f.type
				required: f.required
				if f.type == "decimal" {precision: f.precision, scale: f.scale}
				if f.pk {pk: true}
				if f.ref != _|_ {ref: f.ref}
				if f.unique != _|_ {unique: f.unique}

				// Sealed to the airlock's key at the form (omnishell's
				// screen.js), never written in the clear.
				if f.secret != _|_ {secret: true}

				// AIP-203's field behaviour, which the store applies to a
				// client's write before its optimistic row stands (omnishell's
				// data-sync.js) and the markup check holds a chart's writes to.
				if f.outputOnly != _|_ if f.outputOnly {outputOnly: true}
				if f.immutable != _|_ if f.immutable {immutable: true}
				if f.default != _|_ {
					defaulted: true
					// The session's subject, which the store states on a row
					// the session inserts (omnishell's data-sync.js).
					if strings.TrimSpace(f.default) == "auth_uid()" {subject: true}
					let literal = #literalDefault & {sql: f.default, type: f.type}
					if literal.admitted != _|_ if literal.admitted {default: literal.value}
				}
				if S.code._machineColumns[e.name] != _|_ if S.code._machineColumns[e.name][f.name] != _|_ {
					let column = S.code._machineColumns[e.name][f.name]
					machine: true
					if f.default == _|_ {defaulted: true, default: column.initial}
					if f.cel == _|_ {enum: column.states}
				}
				if e.cel.enums[f.name] != _|_ {enum: e.cel.enums[f.name]}
				if e.cel.bounds[f.name] != _|_ {bounds: e.cel.bounds[f.name]}
			}]
			if len(e.uniques) > 0 {
				uniques: [for u in e.uniques {
					name: u.name
					cols: u.cols
					if u.where != _|_ {where: u.where}
				}]
			}
		}
	}}
	_validatedTables: [for _, e in S.code.state.entities if S._tables[e.table] != _|_ if len([for n, _ in e.validations {n}]) > 0 {e.table}]
	// A browser tier has no read mode to compare.
	_lazy: {for n, e in S.code.state.entities if S._tables[e.table] != _|_ if e.server {
		if !S.development if e.read == "lazy" {(e.table): "lazy"}
		if S.development if S.code.#developmentRead[n] == "lazy" {(e.table): "lazy"}
	}}
	// The seeds #appMigrations.seeded leaves out: a browser durability has no
	// migration to render into, so the terminal is told the rows instead.
	_localSeeds:   {for _, e in S.code.state.entities if S._local[e.table] != _|_ if len(e.seed) > 0 {(e.table): e.seed}}
	_seededLocal:  [for t, _ in S._localSeeds {t}]
	_unitNames:    [for n, _ in S.code.capabilities.vendored {n}]
	_groupMembers: [for _, m in S.code.state.entities if m.access != _|_ if m.access.scope == "group" {table: m.table, group: m.access.group, user: m.access.user}]
	_access: {for _, e in S.code.state.entities if S._tables[e.table] != _|_ if e.access != _|_ {
		(e.table): {
			// What anyone reads is public to the terminal, which still states
			// its owner on a row it inserts.
			scope: [if (#readByAnyone & {a: e.access}).out {"public"}, e.access.scope][0]
			if e.access.scope == "private" {
				owner: e.access.owner
				if e.access.shared != _|_ {
					shared: {
						e.access.shared

						// The membership list a group's grant is read against.
						if e.access.shared.group != _|_ for m in S._groupMembers {
							members: m
						}
					}
				}

				// Each group grant with what the terminal reads it against:
				// the row's column naming the group's owner, the column a
				// shape is keyed on where that is not the row's key, and the
				// membership list.
				if e.access.groups != _|_ {
					groups: [for g in e.access.groups for m in S._groupMembers {
						group: g.group
						role:  g.role
						of:    [if g.of != _|_ {g.of}, for f in e.fields if f.pk {f.name}][0]
						if g.of != _|_ {column: "group_\(g.group)"}

						// The key's type, where the group is named over it: the
						// terminal tells a row's group from another that ends alike.
						if g.of == _|_ for f in e.fields if f.pk {key: f.type}
						members: m
					}]
				}
			}
			if e.access.scope == "group" {
				group: e.access.group
				user:  e.access.user
			}
			if e.access.scope == "folder" {
				parent: S.code.state.entities[e.access.parent].table
				on:     e.access.on
			}
		}
	}}
	if S.code.meta.i18n != _|_ {
		// Every route's pattern in every declared locale, WITHOUT the locale
		// prefix — routeHref composes that from i18n.locales[tag].path.
		_pattern: {for n, s in S.code.surface.screens {
			(n): {for tag, _ in S.code.meta.i18n.locales {
				(tag): (#localePattern & {screen: s, i18n: S.code.meta.i18n, "tag": tag}).out
			}}
		}}
		// The routes of one locale, keyed by the pattern they resolve to, which
		// is what makes two decidable constraints cue errors at emission rather
		// than live 404s: within a locale no two routes may share a pattern,
		// and no default-locale pattern may be a declared locale's own prefix —
		// or /es is both the Spanish home and the route whose Portuguese slug
		// is `es`. Both hold over ALL routes, slugged and not, because after
		// the prefix is stripped they are matched from one table.
		//
		// `routes` reads each address back out of here rather than off
		// `_pattern`, so emitting a route is what runs the checks.
		_seen: {for tag, _ in S.code.meta.i18n.locales {
			(tag): {
				for n, _ in S.code.surface.screens {(S._pattern[n][tag]): n}
				if tag == S.code.meta.i18n.default {
					for t, l in S.code.meta.i18n.locales {("/" + l.path): "\(t) prefix"}
				}
			}
		}}
		_addressOf: {for n, _ in S.code.surface.screens {
			(n): {for tag, t in S._seen {(tag): [for p, sn in t if sn == n {p}][0]}}
		}}
	}
	out: {
		app: S.code.meta.name
		// The development door's files as a shape (source-shape.ts), and the one
		// of them that holds what lint finds in the others (watch-lint.ts).
		if S.development {
			sources:  "/pronto/source"
			findings: "/shell/findings.json"
		}
		if S.code.meta.title != S.code.meta.name {title: S.code.meta.title}
		if S.code.surface.design.shell.nav == "none" {
			nav: "none"
		}
		if S.code.surface.design.shell.title != _|_ {
			brand: {
				label: S.code.surface.design.shell.title
				if S.code.surface.design.shell.titleKey != _|_ {
					key: S.code.surface.design.shell.titleKey
				}
			}
		}
		if S.code.state.cortex != _|_ {
			for _, c in S.code.state.cortex if c.config.meta != _|_ if c.config.meta.host != _|_ if c.config.meta.host == "omnishell" {
				cortex: {config: c.config, actors: {for name, actor in c.setup.actors if actor.via == "navigation" || actor.via == "rows" {(name): actor}}}
			}
			actors: {for _, c in S.code.state.cortex for name, actor in c.setup.actors if actor.via == "observe" {(name): actor}}
		}
		floors: S.floors
		server: S.server
		// Docker, Deno, Pages, and Cloudflare clusters all serve `/electric/v1/live`.
		if S.server if len(S.code.meta.targets) > 0 if len([for t in S.code.meta.targets if t != "docker" && t != "deno" && t != "pages" && t != "cloudflare" {t}]) == 0 {
			batchLive: true
		}
		if len(S.native) > 0 {
			native: S.native
		}
		if S.code.capabilities.auth != _|_ {
			// A provider's settings are the cluster's (#signIn).
			auth: {for k, v in S.code.capabilities.auth if k != "provider" {(k): v}}
		}
		if S.code.meta.privacy != _|_ {
			consent: (#consentPlan & {
				raw: S.code.meta.privacy
				if S.code.meta.ads != _|_ if S.code.meta.ads.buy != _|_ {
					if S.code.meta.ads.buy.google != _|_ {ads: google: true}
					if S.code.meta.ads.buy.meta != _|_ {ads: meta: true}
				}
			}).terminal
		}
		if S.code.meta.events != _|_ {
			events: actions: [if S.code.meta.events.actions != _|_ {S.code.meta.events.actions}, true][0]
		}
		if S.code.meta.ads != _|_ if S.code.meta.ads.buy != _|_ if S.code.meta.ads.buy.google != _|_ if S.code.meta.ads.buy.google.conversions != _|_ {
			let T = S.code.meta.ads.buy.google
			conversions: {
				if T.conversions.signup != _|_ {signup: "\(T.id)/\(T.conversions.signup)"}
				if T.conversions.links != _|_ {links: {for name, label in T.conversions.links {(name): "\(T.id)/\(label)"}}}
			}
		}

		// Projected, not copied: the catalogues are the emitter's input and the
		// resolved patterns on each route are what survives them.
		if S.code.meta.i18n != _|_ {
			i18n: {default: S.code.meta.i18n.default, locales: S.code.meta.i18n.locales}
		}

		if S.includeRoutes {
			// Optional keys are emitted only where they differ from the default,
			// so the emitted shell config stays stable for the ordinary screen.
			routes: [for n, s in S.code.surface.screens {
				path:   s.route
				screen: s.name
				offlineReads: S.code.#offlineReads[n]
				// `path` IS the default locale's pattern, not a second spelling
				// beside it: unifying the two makes a slugged route whose authored
				// first segment disagrees with the default catalogue's value a cue
				// error rather than a live 404. An unslugged route resolves to what
				// it authored, so the unification is an identity.
				if S.code.meta.i18n != _|_ {
					path: S._addressOf[n][S.code.meta.i18n.default]
				}

				// Translated patterns omit the locale prefix and include the default.
				if s.slug != _|_ || s.segments != _|_ {
					if s.slug != _|_ {slug: s.slug}
					paths: S._addressOf[n]
				}
				if !S.development if s.ssr == "ssg" {
					prerender: true
				}
				if [if S.code.capabilities.auth != _|_ if S.code.capabilities.auth.required {false}, true][0] if s.access == "private" {
					access: "private"
				}
				if s.ssr != _|_ {
					ssr: [if S.development if s.ssr == "ssg" {"spa"}, s.ssr][0]
				}

				if s.streamMutationPrefix != _|_ {streamMutationPrefix: s.streamMutationPrefix}

				// `label` is the default-language spelling and the whole of what an
				// app with no catalogues carries; `key` names the word in each
				// catalogue, which the strip reads as a screen reads one.
				nav: {
					label: s.title
					if s.label != _|_ {key: s.label}
					if s.icon != _|_ {icon: s.icon}
					if s.iconOnly != _|_ if s.iconOnly {display: "icon-only"}
					if !s.strip {strip: false}
					if len(s.entries) > 0 {
						entries: [for entry in s.entries {
							label: entry.label
							if entry.key != _|_ {key: entry.key}
							if entry.icon != _|_ {icon: entry.icon}
							if entry.iconOnly != _|_ if entry.iconOnly {display: "icon-only"}
							params: entry.params
						}]
					}
				}
				if len(S.code._screenHatches[n]) > 0 {hatches: S.code._screenHatches[n]}
				if s.commands != _|_ {commands: s.commands}
				files: {
					for k, v in s.files if k != "handlers" && k != "adapters" && k != "shared" {
						(k): [if k == "html" if list.Contains(S.code._screenHatches[n], "native_components") {"shell/hatches/native/\(n).html"}, v][0]
					}
					shared: S.code._screenShared[n]
					if !S.development {adapters: s.files.adapters, handlers: s.files.handlers}
					if S.development {
						let routeAdapters = {for p in s.files.adapters {(pathpkg.Base(p)): true}}
						adapters: list.Concat([s.files.adapters, list.SortStrings([
							for appAdapterName, candidates in S._appAdapters if routeAdapters[appAdapterName] == _|_ if len(candidates) == 1 for p, _ in candidates {p},
							for p in S.adapters let builtinAdapterName = pathpkg.Base(p) if routeAdapters[builtinAdapterName] == _|_ if S._appAdapters[builtinAdapterName] == _|_ {p},
						])])
						let routeHandlers = {for p in s.files.handlers {(p): true}}
						handlers: list.Concat([s.files.handlers, list.SortStrings([for p, _ in {
							for _, h in S.code.surface.handlers {(h.src): true}
							for p in S._composedHandlers {(p): true}
						} if routeHandlers[p] == _|_ {p}])])
					}
				}
				states: s.states // storybook frame list; semantics stay in the ir storyboard
				if s.keep != 1 {
					keep: s.keep
				}
			}]
		}
		if S.includeRouteOrder {
			routeOrder: [for _, s in S.code.surface.screens {s.name}]
		}
		tables: list.SortStrings([for t, _ in S._tables if S._local[t] == _|_ {t}, if S.code.flagDefinitions != _|_ {"pronto_client_flags"}])
		if S.code.flagDefinitions != _|_ {
			flags: [for k, f in S.code.flagDefinitions.flags if f.metadata.flagSetId != _|_ if f.metadata.flagSetId == "client" {k}]
			if !(#serverOn & {servers: [for _, e in S.code.state.entities {e.server}], auth: S.code.capabilities.auth != _|_}).out {
				flagsOnlyDatabase: true
			}
			access: pronto_client_flags: scope: "public"
		}
		if len(S._local) > 0 {
			local: S._local
		}

		// Unguarded, unlike the optional keys below: a markup rule's schema is
		// what makes its findings true, and a checker reading an absent key
		// would grade every screen against an app that declares nothing.
		if S.includeSchema {
			schema: S._schema
		}
		if len(S.code.surface.preferences) > 0 {preferences: S.code.surface.preferences}
		if len(S.code.surface.interactions) > 0 {interactions: {for name, component in S.code.surface.interactions if component.kind != "basecoat-control" && component.kind != "token-editor" && component.kind != "sdk-combobox" && component.kind != "sdk-calendar" && component.kind != "sdk-control" {(name): component}}}

		// The type table (types.cue), served rather than restated. The
		// client canonicalizes a value with code — Electric hands it an
		// interval as `PT30M` — and judges the result by the entry here, so
		// what canonical IS has one statement and the transformations have no
		// say in it. A holder meeting a `beyond` name it does not implement
		// refuses the table.
		types: {
			types:   #types
			aliases: #typeAlias
		}
		carriers: types

		// Primary key per table, only where it is not "id": the terminal's
		// synced collections key rows by it (a pipeline sink like note_progress
		// keys on its subject column, and keying such a table on the missing
		// "id" collapses every row onto one key).
		if len(S._nonIdKeys) > 0 {
			keys: S._nonIdKeys
		}

		// The tables the terminal reads lazily (#Entity.read): it opens their
		// shapes from now and loads each view's rows as a subset. Every other
		// table is read whole, so only these are named.
		if len(S._lazy) > 0 {
			read: S._lazy
		}

		// RLS mirror for the terminal, in table-name space (through-parents
		// resolved). The Electric sync plane is unscoped in the dev cluster,
		// so the terminal must re-apply row visibility on every collection
		// read — without this map, every browser renders every user's rows.
		if len(S._access) > 0 {
			access: S._access
		}

		// Natural keys, so the terminal can resolve a row the way the database
		// would: an upsert writes "the row for this key", which is a local
		// question the collection already answers. Guarded on a list so len()
		// stays concrete across comprehension-built structs.
		if len(S._uniqueTables) > 0 {
			uniques: {
				for t, ks in S._naturalKeys if len(ks) > 0 {
					(t): ks
				}
			}
		}
		if len(S._partialTables) > 0 {
			partialUniques: {
				for t, ps in S._partialUniques if len(ps) > 0 {
					(t): ps
				}
			}
		}
		if len(S._optionalTables) > 0 {
			optional: {
				for t, cs in S._optional if len(cs) > 0 {
					(t): cs
				}
			}
		}
		if len(S._validatedTables) > 0 {
			validations: {
				for _, e in S.code.state.entities if S._tables[e.table] != _|_ for n, v in e.validations {
					(e.table): {(n): {src: v.src, edges: v.edges, on: v.on, order: v.order, machine: v.machine}}
				}
			}
		}
		if S.includeSeed if len(S._seededLocal) > 0 {
			seed: S._localSeeds
		}
		if S.includeSeedTables if len(S._seededLocal) > 0 {
			seedTables: list.SortStrings(S._seededLocal)
		}
		if S.seedFiles != _|_ if len(S.seedFiles) > 0 {
			seedFiles: S.seedFiles
		}

		// What a page's bundle inlines.
		if S.code.capabilities.seedBlobs != _|_ {seedBlobs: S.code.capabilities.seedBlobs}
		if len([for h in S.code.capabilities.hatches if h.kind == "host-dom" {h}]) > 0 {
			hostDom: {for hn, h in S.code.capabilities.hatches if h.kind == "host-dom" {(hn): {src: h.src, note: h.note, if h.dom != _|_ {dom: h.dom}}}}
		}

		// The units a data-hatch may name, and what the terminal is allowed to
		// do for each: the boundary to mount it behind, its ports as the
		// terminal speaks them — the tables whose row it may be fed, the events
		// it may raise — and the entry point to load. The rest of `files` is
		// served, not declared — a unit fetches its own siblings by name.
		if len(S._unitNames) > 0 {
			units: {
				for n, v in S.code.capabilities.vendored {
					(n): {
						isolation: v.isolation
						// A memo's answer is shaped by what it lands in: the key and every
						// active column, each text no longer than the column's declared
						// size bound, or #Shape's own ceiling where it states none.
						let _memo = {if v.memo != _|_ {
							let _me = S.code.state.entities[v.memo.entity]
							let _columns = [for f in _me.fields if !f.pk if !f.retired {f.name}]
							table:   _me.table
							key:     v.memo.key
							columns: _columns
							shape: {type: "object", fields: {for c in _columns {
								(c): {type: "string", maxLength: [if _me.cel.bounds[c].sizeMax != _|_ {_me.cel.bounds[c].sizeMax}, 65536][0]}
							}}}
						}}
						ports: {
							reads:  [for r in v.ports.reads {S.code.state.entities[r].table}]
							raises: [if v.memo != _|_ {{for r, _ in v.ports.raises {(r): _memo.shape}}}, v.ports.raises][0]
						}
						// The memo as the terminal performs it: the table, the key and
						// every column an answer fills.
						if v.memo != _|_ {
							memo: {table: _memo.table, key: _memo.key, columns: _memo.columns}
						}
						if len(v.grants) > 0 {grants: v.grants}
						if v.subdomain != _|_ {subdomain: v.subdomain}

						// What a single-file page inlines for the unit.
						files: v.files
						if v.role == "presenter" && v.isolation == "agent" {
							role:    "presenter"
							scripts: [for u in v.scripts {url: u, integrity: S.presenter.scripts[u]}]
							// The app's content-addressed assets are read through the seat beside
							// its own files.
							seed: S.code.capabilities.seedAssets != _|_
						}
						src: v.src
					}
				}
			}
		}

		// Each kinetic child the terminal mounts on a data-kinetic, as it
		// loads them: the linked graphs, the presenter unit, the mappers.
		let _kinetic = {if S.code.state.cortex != _|_ for _, c in S.code.state.cortex if c.setup != _|_ for n, a in c.setup.actors if a.via == "kinetic" {(n): a}}
		if len(_kinetic) > 0 {
			kinetic: {for n, a in _kinetic {
				(n): {
					engine: "shell/engines/\(a.engine).json"
					if a.sound != _|_ {sound: "shell/engines/\(a.sound).json"}
					presenter: a.presenter
					bindings:  a.bindings
					if a.seats != _|_ {seats: a.seats}
					menu:  a.menu
					pause: a.pause
				}
			}}
			// The ICE servers its online race gathers over: none in a dev or
			// CI stack, the release target's in a release (distribution's
			// #IceServers, written as the tree is addressed).
			iceServers: []
		}

		// The worker script's own policy, which an edge door sends as a
		// header the way the container door's Caddyfile does, and the
		// destinations its Worker refuses.
		if len([for _, v in S.code.capabilities.vendored if v.role == "presenter" && v.isolation == "agent" {v}]) > 0 {
			presenter: policy:   S.presenter.policy
			presenter: scripted: S.presenter.scripted
		}
		let _localStatecharts = {if S.code.state.cortex != _|_ for _, chart in S.code.state.cortex for name, actor in chart.setup.actors if actor.via == "local" if actor.handler != _|_ {"shell/handlers/\(name).js": true}}
		let _endowments = [if S.code.surface.endowments != _|_ {S.code.surface.endowments}, {}][0]
		if len(_localStatecharts)+len(_endowments) > 0 {
			endowments: {for path, _ in {for p, _ in _endowments {(p): true}, for p, _ in _localStatecharts {(p): true}} {
				let names = [if _endowments[path] != _|_ {_endowments[path]}, []][0]
				(path): list.Concat([names, [if _localStatecharts[path] != _|_ if !list.Contains(names, "Statechart") {"Statechart"}]])
			}}
		}
		if S.code.capabilities.ai != _|_ {
			ai: S.code.capabilities.ai
		}
		"migrations": S.migrations
		pipelines: [for _, p in S.code.state.pipelines {
			if p.trigger == "cdc" if p.raw == _|_ {
				name:      p.name
				from:      S.code.state.entities[p.from].table
				to:        S.code.state.entities[p.to].table
				aggregate: p.transform.aggregate
				if p.fold == _|_ {shim: p.shim}

				// A fold names its module rather than a shim. The terminal's
				// projection of the synced sink runs it over the reader's own row
				// (docs/pipelines-and-schedules.md#below-the-cluster).
				if p.fold != _|_ {
					fold:      p.fold.src
					projects:  p.fold.projects
					watermark: p.fold.watermark
					dedupe:    p.fold.dedupe
					retracted: p.fold.retracted
					pair:      p.fold.pair
					evidence:  p.fold.evidence
				}
				if p.key != _|_ {key: p.key}
			}
			if p.trigger == "schedule" {
				name:    p.name
				to:      S.code.state.entities[p.to].table
				trigger: "schedule"
			}

			// Raw pipelines have no shim: the terminal lists them and skips.
			if p.raw != _|_ {
				name: p.name
				to:   S.code.state.entities[p.to].table
				raw:  true
			}
		}]
	}
}

// The providers the cluster's auth service signs in through, each with the
// settings the app gives it as the deployment's defaults.
#signIn: {
	let S = self
	auth: _
	out: {for p in S.auth.providers {
		(p): {}
		if S.auth.provider != _|_ if S.auth.provider[p] != _|_ {
			let P = S.auth.provider[p]
			(p): {
				if P.issuer != _|_ {issuer: P.issuer}
				if P.internal != _|_ {internal: P.internal}
				if P.client != _|_ {client: P.client}
				if P.scope != _|_ {scope: P.scope}
				if P.params != _|_ {params: P.params}
				if P.credential != _|_ {credential: P.credential}
			}
		}
	}}
}

// Whether an app's cluster keeps server-side state: an entity of a cluster durability,
// or auth, which is identity the cluster keeps. The one predicate the cluster's
// services, its migrations and the emitted shell.yaml all follow.
#serverOn: {
	let S = self

	// Only what the answer reads, so a caller hands over no seed rows.
	servers: [...bool]
	auth:    bool
	out:     list.Contains(S.servers, true) || S.auth
}

// An entity whose generated column calls unaccent (immutable_unaccent, the one
// a column can call, mecha's #UnaccentSql) brings the extension in the step
// that creates its table: opted into by the schema that uses it, so no app
// without one changes the bytes of a step its databases applied.
#unaccented: {
	e!:  _
	out: len([for f in e.fields if f.generated != _|_ if strings.Contains(f.generated, "unaccent") {f}]) > 0
}

// Both initdb and the edge ledger use the destination filename as the migration key.
#orderedMigrations: {
	paths: [...string]
	out: list.Sort(paths, {x: string, y: string, less: pathpkg.Base(x) < pathpkg.Base(y)})
}

#appMigrations: {
	let M = self
	code!: _
	// A database that outlives a release has applied the baseline scripts
	// (005 through the machines step), and an applied script may never change. An app with one names
	// the entities that baseline holds (#App.state.baseline); each later server
	// entity is carried by a migration of its own (#laterEntityMigrations).
	held: {for n, e in M.code.state.entities if M.code.state.baseline == _|_ || !e.server {(n): true}}
	if M.code.state.baseline != _|_ for n in M.code.state.baseline.entities {held: (n): true}
	later:            [for n, e in M.code.state.entities if M.held[n] == _|_ {e}]
	_base:            {for n, e in M.code.state.entities if M.held[n] != _|_ {(n): e}}
	_validatedTables: [for _, e in M._base if e.server if len([for n, _ in e.validations {n}]) > 0 {e.table}]
	// A later entity's validations would rewrite the applied validations step.
	_laterUnvalidated: [] & [for e in M.later if len([for n, _ in e.validations {n}]) > 0 {e.name}]
	_validationsHeld:  len([for r in M.raw if r.name == M._steps.validations {r}]) > 0
	_functionsHeld:    len([for r in M.raw if r.name == M._steps.functions {r}]) > 0
	// Flags, database functions and validations all open at 009.
	_at009: [
		if M._steps.flags == "009_flags.sql" if M.code.flagDefinitions != _|_ {"flags"},
		if M._steps.functions == "009_functions.sql" if M.code.state.functions != _|_ || M._functionsHeld {"database functions"},
		if M._steps.validations == "009_validations.sql" if len(M._validatedTables) > 0 {"validations"},
	]
	_validationsPlaced: [if len(M._at009) > 1 {error("\(strings.Join(M._at009, " and ")) all default to step 009: place all but one with state.steps.flags, state.steps.functions or state.steps.validations")}, true][0]
	// A raw entry at a placed step's old digits would run beside the step's
	// regenerated script, which restates every function it held; flags are never
	// held in rawMigrations because retained edge and page directories reconcile
	// only the compiler's generated flag store outside the immutable ledger.
	_rawOffStep: [
		for r in M.raw for step in [M._steps.validations, M._steps.functions, if M.code.flagDefinitions != _|_ {M._steps.flags}] if r.name =~ "^[0-9]{3}\(strings.SliceRunes(step, 3, len(step)))$" if r.name != step {error("raw migration \(r.name) names a step at other digits than \(step)")},
		if M.code.flagDefinitions != _|_ for r in M.raw if r.name == M._steps.flags {error("raw migration \(r.name) cannot replace the generated flags step \(M._steps.flags)")},
	]
	seeded:            [for _, e in M.code.state.entities if len(e.seed) > 0 if e.server {e}]
	_seedFile:         len(M.seeded) > 0 || M.code.state.seed != _|_
	accessed:          [for _, e in M._base if e.access != _|_ {e}]
	appendTables:      [for _, e in M._base if e.server if e.appendOnly != _|_ if e.appendOnly {e}]
	updateOnly:        [for e in M.accessed if e.access.scope == "public" if e.access["write"] != _|_ if e.access.write == "update" {e}]
	readReach:         [for e in M.accessed if (#isReadReach & {"e": e, if e.access.scope == "folder" {parent: M.code.state.entities[e.access.parent].access}}).out {e}]
	behaved:           [for _, e in M._base if e.server if (#behaved & {"e": e}).out {e}]
	immutable:         [for e in M.behaved let sql = (#immutableSql & {"e": e}).out if sql != "" {sql}]
	machines:          [if M.code.state.mecha.rows != _|_ {[for _, m in M.code.state.mecha.rows for en, e in M._base if en == m.entity || e.table == m.entity if e.server {m}]}, []][0]
	raw:               [if M.code.state.rawMigrations != _|_ {M.code.state.rawMigrations}, []][0]
	_steps:            #steps & {code: M.code}
	// The cluster copies this list into its database image, so it follows the
	// predicate that emits the database: a migration named without one would be
	// a copy into a target that was never emitted.
	_server: (#serverOn & {servers: [for _, e in M.code.state.entities {e.server}, if M.code.flagDefinitions != _|_ {true}], auth: M.code.capabilities.auth != _|_}).out
	list:    (#orderedMigrations & {paths: [for f in M._all if M._server {f}]}).out
	_all: [
		// A live baseline keeps the extensions it applied; one an entity later
		// needs is a migration's.
		if len([for r in M.raw if r.name == "000_extensions.sql" {r}]) == 0 {".pronto/database/migrations/000_extensions.sql"},
		".pronto/database/migrations/001_roles.sql",
		".pronto/database/migrations/002_grants.sql",
		// A live baseline keeps the types it applied; later type helpers are a migration's.
		if len([for r in M.raw if r.name == "004_types.sql" {r}]) == 0 {".pronto/database/migrations/004_types.sql"},
		// A live baseline keeps the tables it applied; a later column is a migration's.
		if len([for r in M.raw if r.name == "005_create_tables.sql" {r}]) == 0 {".pronto/database/migrations/005_create_tables.sql"},
		if len(M.accessed) > 0 if len([for r in M.raw if r.name == "006_policies.sql" {r}]) == 0 {".pronto/database/migrations/006_policies.sql"},
		".pronto/database/migrations/007_txid.sql",
		if len([for _, p in M.code.state.pipelines if p.fold != _|_ if M._base[p.from] != _|_ {p}]) > 0 {".pronto/database/migrations/807_fold_evidence.sql"},
		if len([for r in M.raw if r.name == "008_publication.sql" {r}]) == 0 {".pronto/database/migrations/008_publication.sql"},
		if M.code.flagDefinitions != _|_ {".pronto/database/migrations/\(M._steps.flags)"},
		if M.code.state.functions != _|_ if !M._functionsHeld {".pronto/database/migrations/\(M._steps.functions)"},
		if len(M._validatedTables) > 0 if !M._validationsHeld {".pronto/database/migrations/\(M._steps.validations)"},
		if len(M.machines) > 0 if len([for r in M.raw if r.name == M._steps.machines {r}]) == 0 {".pronto/database/migrations/\(M._steps.machines)"},
		if M.code.state.signals != _|_ if len([for r in M.raw if r.name == "802_signals.sql" {r}]) == 0 {".pronto/database/migrations/802_signals.sql"},
		if M.code.capabilities.blobs if len([for r in M.raw if r.name == "803_blob_claims.sql" {r}]) == 0 {".pronto/database/migrations/803_blob_claims.sql"},
		if M.code.meta.privacy != _|_ if (#serverOn & {servers: [for _, e in M.code.state.entities {e.server}, if M.code.flagDefinitions != _|_ {true}], auth: M.code.capabilities.auth != _|_}).out {".pronto/database/migrations/804_telemetry.sql"},
		".pronto/database/migrations/805_type_aggregates.sql",
		if len(M.code.state.mecha.reducers) > 0 if len([for r in M.raw if r.name == M._steps.actors {r}]) == 0 {".pronto/database/migrations/\(M._steps.actors)"},
		for r in M.raw {r.src},
		if len(M.appendTables) > 0 {".pronto/database/migrations/898_append_only.sql"},
		if len(M.behaved) > 0 {".pronto/database/migrations/799_field_behavior.sql"},
		if len(M.immutable) > 0 {".pronto/database/migrations/808_immutable.sql"},
		if len(M.readReach) > 0 {".pronto/database/migrations/806_read_reach.sql"},
		if len(M.updateOnly) > 0 {".pronto/database/migrations/799_write_permissions.sql"},
		if M.code.state.cortex != _|_ for migration, _ in {
			for _, c in M.code.state.cortex if c.config.meta != _|_ if c.config.meta.host != _|_ if c.config.meta.host == "mecha" {(c.config.meta.migration): true}
		} if len([for r in M.raw if r.name == migration {r}]) == 0 {".pronto/database/migrations/\(migration)"},
		if len(M.code.state.schedules) > 0 {".pronto/database/migrations/801_schedule_seed.sql"},
		if M._seedFile {".pronto/database/migrations/900_seed.sql"},
	]
}

// The write's own read of the other readers, stamped on a fold's source row
// (#Pipeline.fold.evidence). One re-runnable step, so a database that holds
// the table without the column never holds the trigger without it either:
// the column where a held baseline lacks it, the trigger, and a stamp on
// every row still without one, which the trigger itself computes.
// SECURITY DEFINER because the source is private per reader: the writer's
// own role sees no other row of the group. The search path puts pg_temp
// last and names the schema, so a caller's temporary table cannot stand in
// for the source. The row excludes itself by the key it is stored under:
// OLD's on an update that changes it.
#foldEvidenceSql: {
	let F = self
	pipeline!: _
	entities!: _
	_from:  F.entities[F.pipeline.from]
	_pk:    [for f in F._from.fields if f.pk {f.name}][0]
	_field: [for f in F._from.fields if f.name == F.pipeline.fold.evidence.column {f}][0]
	_name:  "evidence_\(strings.Replace(F.pipeline.name, "-", "_", -1))"
	out: """
		ALTER TABLE public.\(F._from.table) ADD COLUMN IF NOT EXISTS \((#colSql & {f: F._field, table: F._from.table}).out);
		CREATE OR REPLACE FUNCTION "\(F._name)"() RETURNS trigger
		LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$
		BEGIN
		  SELECT coalesce(sum(\(F.pipeline.fold.evidence.worth)), 0) INTO NEW."\(F.pipeline.fold.evidence.column)"
		    FROM public.\(F._from.table) WHERE "\(F.pipeline.key)" = NEW."\(F.pipeline.key)"
		    AND "\(F._pk)" <> CASE WHEN TG_OP = 'UPDATE' THEN OLD."\(F._pk)" ELSE NEW."\(F._pk)" END;
		  RETURN NEW;
		END $$;
		DROP TRIGGER IF EXISTS "\(F._name)" ON \(F._from.table);
		CREATE TRIGGER "\(F._name)" BEFORE INSERT OR UPDATE ON \(F._from.table)
		  FOR EACH ROW EXECUTE FUNCTION "\(F._name)"();
		UPDATE public.\(F._from.table) SET "\(F.pipeline.fold.evidence.column)" = NULL WHERE "\(F.pipeline.fold.evidence.column)" IS NULL;
		"""
}

// Each server entity an app's applied baseline lacks, as one pgroll
// migration, <baseline.after>_<table> (or its baseline.arrived date): what the baseline scripts would hold for it, so the
// baseline's bytes never change. A live database applies it as a migration
// its ledger lacks; a fresh one runs it after the baseline.
#laterEntityMigrations: {
	let L = self
	code!: _
	capture!: bool
	_authOn:      (#serverOn & {servers: [for _, e in L.code.state.entities {e.server}, if L.code.flagDefinitions != _|_ {true}], auth: L.code.capabilities.auth != _|_}).out || len([for _, e in L.code.state.entities if e.access != _|_ {e}]) > 0
	_authRequired: [if L.code.capabilities.auth != _|_ {L.code.capabilities.auth.required}, false][0]
	_pub:         "\(strings.Replace(L.code.meta.name, "-", "_", -1))_cdc"
	_effects: [if L.code.state.effects != _|_ {L.code.state.effects}, {}][0]
	// A database that ran an entity's migration refuses changed text, so once
	// it is released the app declares it, its bytes kept, and the emitter
	// generates nothing under that name. An entity that moved on since must be
	// carried by a migration after it, and baseline.carried names the digest of
	// what the emitter would generate today, so every later change of the
	// entity or its machine is refused until a migration carries it too.
	_declared: [if L.code.state.migrations != _|_ {L.code.state.migrations}, {}][0]
	_declaredUp: {for x in L._all {(x.name): [if L._declared[x.name] != _|_ {L._declared[x.name].operations[0].sql.up}, ""][0]}}
	_carried:  [if L.code.state.baseline.carried != _|_ {L.code.state.baseline.carried}, {}][0]
	later!:    _ // (#appMigrations & {code: L.code}).later
	_arrived:  [if L.code.state.baseline.arrived != _|_ {L.code.state.baseline.arrived}, {}][0]
	_all:      [for e in L.later {name: "\([if L._arrived[e.name] != _|_ {L._arrived[e.name]}, L.code.state.baseline.after][0])_\(e.table)", entity: e}]
	_later:    [for x in L._all if L._declared[x.name] == _|_ {x}]
	_drifted: [for x in L._all if L._declared[x.name] != _|_
	let generated = L._up[x.entity.name]
	let digest = hex.Encode(sha256.Sum256(generated))
	let acknowledged = [if L._carried[x.name] != _|_ {L._carried[x.name]}, ""][0]
	if L._declared[x.name].operations[0].sql.up != generated
	if acknowledged != digest || len([for n, m in L._declared if n > x.name for op in m.operations if op.sql != _|_ if strings.Contains(op.sql.up, x.entity.table) {n}]) == 0 {
		"later entity \(x.entity.name) changed since its released migration \(x.name): carry the change in a migration after it, then set state.baseline.carried[\"\(x.name)\"] to \"\(digest)\""
	}]
	_machines: {for x in L._all {(x.entity.name): [if L.code.state.mecha.rows != _|_ for _, m in L.code.state.mecha.rows if m.entity == x.entity.name || m.entity == x.entity.table {m}]}}
	// A Cortex machine's SQL is compiled as write.ts writes it, which a
	// migration does not pass through.
	_uncompiled: [] & [for _, ms in L._machines for m in ms if m.cortex != _|_ {m.name}]
	_up: {for x in L._all {
		let e = x.entity
		let machines = L._machines[e.name]
		let marker = (#txnMarker & {pub: L._pub, tables: [e.table]}).out
		// A released migration keeps its transaction marker when its feed is retired.
		let marked = [if L.capture {true}, if L._declared[x.name] != _|_ {strings.Contains(L._declared[x.name].operations[0].sql.up, marker)}, false][0]
		let oldReachIn = [
			if e.access != _|_ if e.access.scope == "private" {"IN (SELECT x.row_id FROM \(e.table)_reach x)"},
			if e.access != _|_ if e.access.scope == "folder" {"IN (SELECT x.row_id FROM \(L.code.state.entities[e.access.parent].table)_reach x)"},
			"",
		][0]
		// Released post-baseline migrations generated with IN keep their policy bytes for drift comparison; native reconcile.read_reach still upgrades installed databases.
		let reachExists = [
			if L._declared[x.name] == _|_ {true},
			if oldReachIn == "" {true},
			if oldReachIn != "" if L._declared[x.name] != _|_ {!strings.Contains(L._declared[x.name].operations[0].sql.up, oldReachIn)},
		][0]
		let machineSql = [for m in machines {(#mechaMachineSql & {machine: m, entities: L.code.state.entities, effects: L._effects, signals: [if L.code.state.signals != _|_ {L.code.state.signals}, {}][0], runtime: false}).out}]
		let defaults = len([for f in e.fields if f.default != _|_ if (#callsMachine & {sql: f.default}).out {f}]) > 0
		(e.name): strings.Join(list.Concat([
			["SET LOCAL lock_timeout = '5s';\nSET LOCAL statement_timeout = '30s';"],
			// A held baseline may predate a helper its default or machine
			// names, so the entity's own migration defines it, before its table.
			[if defaults || len([for t in machineSql if (#callsMachine & {sql: t}).out {t}]) > 0 {strings.TrimSuffix((#machineClockSql & {"defaults": defaults}).out, "\n")}],
			[if (#unaccented & {"e": e}).out {strings.TrimSuffix(mecha.#UnaccentSql, "\n")}],
			[(#tableSql & {"e": e, columns: L.code._machineColumns, entities: L.code.state.entities}).out],
			[if e.indexes != _|_ {strings.Join((#indexSql & {"e": e}).out, "\n")}],
			[for u in e.uniques {"CREATE UNIQUE INDEX IF NOT EXISTS \(u.name) ON \(e.table) (\(strings.Join(u.cols, ", ")));"}],
			[if e.access != _|_ {(#policySql & {"e": e, entities: L.code.state.entities, authRequired: L._authRequired, "reachExists": reachExists}).out}],
			["""
				DROP TRIGGER IF EXISTS restamp_txid ON \(e.table);
				CREATE TRIGGER restamp_txid BEFORE UPDATE ON \(e.table)
				  FOR EACH ROW EXECUTE FUNCTION restamp_txid();
				"""],
			[for _, pl in L.code.state.pipelines if pl.fold != _|_ if pl.from == e.name {(#foldEvidenceSql & {pipeline: pl, entities: L.code.state.entities}).out}],
			["-- tier: container\n" + [if !list.Contains((#offFeed & {code: L.code}).out, e.table) {(#publication & {name: L._pub, tables: [e.table]}).out + [if marked {"\n" + marker}, ""][0] + "\n"}, ""][0] +
				(#publication & {name: "electric_publication_default", tables: [e.table]}).out + "\nALTER TABLE \(e.table) REPLICA IDENTITY FULL;\n-- tier: any"],
			[[if L._authOn {"GRANT SELECT ON \(e.table) TO anon;"}, "GRANT SELECT, INSERT, UPDATE, DELETE ON \(e.table) TO anon;"][0]],
			[if e.server if (#behaved & {"e": e}).out {(#fieldBehaviorSql & {"e": e, columns: L.code._machineColumns}).out}],
			// A migration released without it keeps its bytes, and the native
			// reconcile installs it; an edge has none, so there it has drifted.
			[if e.server if L._declared[x.name] == _|_ || L.code._targetSet["cloudflare"] != _|_ || strings.Contains(L._declaredUp[x.name], "\"0_immutable_\(e.table)\"")
			let sql = (#immutableSql & {"e": e}).out if sql != "" {sql}],
			machineSql,
		]), "\n\n") + "\n"
	}}
	out: {
		for x in L._later {
			(x.name): operations: [{sql: {onComplete: true, up: L._up[x.entity.name]}}]
		}

		// Every reader of the migrations meets the refusal, which names itself.
		if len(L._drifted) > 0 {(L._drifted[0]): L._drifted[0] & true}
	}
}

#SqlBattery: {
	let B = self
	code!: _
	let rows = [if B.code.state.mecha.rows != _|_ for _, r in B.code.state.mecha.rows {true}]
	let guards = [if B.code.state.guardBoundaries != _|_ for g in B.code.state.guardBoundaries if g.screen == _|_ {true}]
	let synced = [for _, e in B.code.state.entities if e.durability == "live" || e.durability == "offline" if e.access != _|_ if e.access.scope != "internal" {true}]
	oracleFiles: [if B.code.state.oracles != _|_ for path, o in B.code.state.oracles if o.kind != "handler"
		for file in [path, strings.TrimSuffix(path, ".mzn") + ".json"] {file}]
	out: len(oracleFiles) + len(B.code.state.mecha.reducers) + len(rows) + len(guards) + len(synced) > 0
}

// Default runtime instances, parameterized by the code. program.cue wires
// them; overrides land in bayt.cue by unification.
//
// An input its caller built against its definition (code, cluster, loop,
// terminal, build) is taken as `_` here, in #emit and in the helpers above:
// restating the definition unifies the whole value again in each consumer.
// #emit keeps cluster and loop typed because it declares fields into them.
#DefaultLoop: {
	let D = self
	let sqlBattery = (#SqlBattery & {code: D.code}).out
	let handlerModels = {if D.code.state.oracles != _|_ for path, o in D.code.state.oracles if o.kind == "handler" {(path): o.src}}
	code!:     _
	cluster!:  _
	terminal!: _
	_streams:  (#streams & {code: D.code}).out
	let _targetSet = {for t in D.code.meta.targets {(t): true}}
	out: prontoloop.#Loop & {
		meta: app: D.code.meta.name
		launchCommand: {do: distribution.#Project.launch, use: "./tools.nu"}
		surface: {
			_distribution: distribution.#Project & {
				workerName: D.code.meta.name
				if D.code.meta.domain != _|_ {
					domain: "\(D.code.meta.domain)"
				}
				if D.code.meta.edgeClock != _|_ {
					edgeClock: D.code.meta.edgeClock
				}
				if D.code.meta.ssrOrigin != _|_ {
					ssrOrigin: D.code.meta.ssrOrigin
				}
				if len(D.code.state.mecha.reducers) > 0 {
					hasReducers: true
				}

				// Portable inputs and results share a snapshot; private and internal rows never ship in a release.
				if len(D.code.state.pipelines)+len(D.code.state.drains)+len(D.code.state.computations) > 0 {
					derived: {
						tables: list.SortStrings([for table, _ in {
							for _, e in D.code.state.entities if e.durability == "live" {(e.table): true}
							for _, c in D.code.state.computations for entity in c.to {(D.code.state.entities[entity].table): true}
							for _, c in D.code.state.computations if c.declaredReads != _|_ for table in c.declaredReads {(table): true}
						} if len([for _, e in D.code.state.entities if e.table == table if e.access != _|_ if e.access.scope == "private" || e.access.scope == "internal" if !(#readByAnyone & {a: e.access}).out {true}]) == 0 {table}])
						streams: list.SortStrings([for n, _ in D._streams {"\(D.code.meta.name)-\(n)"}])
					}
				}
			}
			buildCmd:      "./saytw build"
			testCmd:       "deno eval 0"
			pipelineFiles: [for n, _ in D._streams {".pronto/docker/\(D.code.meta.name)-\(n).yaml"}]
			// Both runtimes declare checks about their own surfaces; the loop
			// routes each to the verb it names. A name collision across the two
			// is a conflict here rather than a silent overwrite.
			verbs: {
				// Local TLS certificates are issued by the selected launch transport.
				for name, c in D.cluster.surface.verbs if name != "certs" && name != "certsLaunch" {(name): c}
				for name, c in D.terminal.surface.verbs {(name): c}

				// The pages target: the bundle is the artifact, and the tag pushed
				// is what makes the app's mirror bundle it again and deploy it.
				// The tags on HEAD under this app's prefix are release.nu's own
				// reading of what it just created.
				if _targetSet["pages"] != _|_ {
					pages: {
						verb:     "release"
						platform: "pages"
						cmds:     [if len(_distribution.derived.tables) > 0 {_distribution.derive}, _distribution.bundle]
						publish:  ["use semver.nu [tag-on-head]; let tag = (tag-on-head); if ($tag | is-empty) { error make {msg: \"no release tag on HEAD to push\"} }; git push origin $tag"]
						note:     "Pronto release@pages"
					}
				}

				// The browser tier outside the browser: the page's cluster served
				// by Deno, so another stack's processes reach the same door.
				if _targetSet["deno"] != _|_ {
					deno: {
						verb:     "release"
						platform: "deno"
						note:     "Pronto release@deno"
						cmds:     [if len(_distribution.derived.tables) > 0 {_distribution.derive}, _distribution.deno]
						publish:  [_distribution.publishDeno]
					}
				}

				// The edge target: mecha's edge cluster in one Durable Object,
				// where the app's machines step and their deadlines are its alarm.
				if _targetSet["cloudflare"] != _|_ {
					cloudflare: {
						verb:     "release"
						platform: "cloudflare"
						note:     "Pronto release@cloudflare"
						cmds:     [if len(_distribution.derived.tables) > 0 {_distribution.edgeDerive}, _distribution.edge]
						publish:  [_distribution.publishEdge]
					}
				}
				if _targetSet["docker"] != _|_ {
					docker: {
						verb:     "release"
						platform: "docker"
						note:     "Pronto release@docker"
						cmds:     [_distribution.docker]
						publish:  [_distribution.publishDocker]
					}
				}
			}
			let _cachedCheck = {
				name: string
				cmd:  string
				out:  #"if '\#(name)' in ($env.PRONTO_CACHED_CHECKS? | default '[]' | from json) { exit 0 }; \#(cmd)"#
			}
			let terminalInputs = D.terminal.surface
			let checkInputs = [".mise.toml", "mise.lock", "mise.local.toml", ".pronto/check-inputs.json"]
			let assets = list.Concat([
				checkInputs, [".pronto/verification/**"],
				(#ScreenBattery & {code: D.code}).srcs,
				terminalInputs.handlers, terminalInputs.validations, terminalInputs.folds, terminalInputs.hostDom,
			])
			let screenInputs = ["shell/**", for path in list.SortStrings([for f, _ in {for file in assets if !strings.HasPrefix(file, "shell/") {(file): true}} {f}]) {path}]
			checks: {
				for name, c in D.cluster.surface.checks {(name): c}
				for name, c in D.terminal.surface.checks {
					if name == "battery" {
						// check-battery reads the shipped routes, not the development shell.
						let sources = {for _, s in D.code.surface.screens {
							(s.files.html): true
							for path in s.files.handlers {(path): true}
						}}
						(name): unit: {deps: false, srcs: list.Concat([
							checkInputs, [".pronto/shell/**"],
							list.SortStrings([for path, _ in sources {path}]),
							terminalInputs.validations, terminalInputs.folds,
						])}
					}
					if list.Contains(["machines", "i18n"], name) {
						(name): unit: {deps: false, srcs: screenInputs}
					}
					(name): [if name == "visual" {
						verb: c.verb
						note: c.note
						if c.priority != _|_ {priority: c.priority}
						cmds: [(_cachedCheck & {name: "visual", cmd: c.cmds[0]}).out]
					}, c][0]
				}
				for name in ["derive", "types", "proto"] {
					(name): {verb: "lint", cmds: [_distribution.checks[name]], note: "Pronto compiler \(name)"}
				}
				facts: {verb: "lint", priority: 1, cmds: [_distribution.checks.facts], note: "Pronto compiler facts"}
				// Only where there is SQL to read: an app whose every entity is
				// a browser durability emits no migration and authors none, so the
				// pass would grade an empty set.
				if len([for _, e in D.code.state.entities if e.server {e}]) > 0 {
					sql: {verb: "lint", cmds: [_distribution.checks.sql], note: "Pronto compiler sql"}
					replay: {
						verb: "integrate"
						cmds: [(_cachedCheck & {name: "replay", cmd: (omnishell.#BkidCheck & {runner: "ci-replay"}).out}).out]
						note: "Pronto compiler replay"
					}
				}

				// Only where something was minted: an app with no identities has
				// none to lose, and the check would grade an empty snapshot.
				if len([for _, e in D.code.state.entities if e.id != _|_ {e}]) > 0 {
					identity: {verb: "lint", cmds: [_distribution.checks.identity], note: "Pronto compiler identity"}
				}

				outcomes: {verb: "lint", cmds: [_distribution.checks.outcomes], note: "declared presentation, source outcomes and workflow obligations"}

				if len(D.code.surface.screens) > 0 {
					screenGuardBoundaries: {verb: "test", unit: {deps: false, srcs: list.Concat([screenInputs, ["tests/mecha-corpus.json", "tests/machine-scenarios.json"]]), env: ["MECHA_GENERATED_FUEL", "NATIVE_Z3_VERSION"]}, cmds: [_distribution.checks.screenGuardBoundaries], note: "declared guards and budgeted events on mounted Omnishell screens"}
				}
				// What a Mecha machine can do, over its declarations.
				if len(D.code.state.mecha.reducers) > 0 {
					mecha: {verb: "lint", cmds: [_distribution.checks.mecha], note: "Pronto Mecha machines"}
					mechaCoverage: {verb: "test", let steps = cmds, unit: {if len(steps) == 1 {#CompiledUnit}, outputs: [".pronto/development/mecha-coverage.json"], env: ["MECHA_GENERATED_FUEL", "NATIVE_Z3_VERSION"]}, priority: -2, cmds: [_distribution.checks.mechaCoverage, ...string], note: *"chart-derived Mecha transition cases" | string}
				}

				if len(handlerModels) > 0 {
					"handler-contracts": {
						verb: "test"
						unit: {
							deps: false
							env: ["MECHA_GENERATED_FUEL"]
							files: [for path, _ in handlerModels for file in [path, strings.TrimSuffix(path, ".mzn") + ".json"] {file}]
							srcs: list.Concat([checkInputs, ["tests/deno.lock"], [for _, src in handlerModels {src}]])
						}
						cmds: ["\(#MachineBattery.rule); \(#DenoGate) test test \(#MachineBattery.flags) ($mecha | path join packages machine-test check-handlers.ts) -- $omnishell \(D.code.meta.name)"]
						note: "MiniZinc handler contracts on the Omnishell interpreter"
					}
				}
				if sqlBattery {
					mechaLocalCoverage: {verb: "test", let steps = cmds, unit: {if len(steps) == 1 {#CompiledUnit}, outputs: [".pronto/development/mecha-local-coverage.json"], env: ["MECHA_GENERATED_FUEL", "NATIVE_Z3_VERSION", "MECHA_SQL_SOURCE"]}, priority: -1, cmds: [_distribution.checks.mechaLocalCoverage, ...string], note: "chart edges on the in-process SQL host"}
				}

				// A computation's tests run it as mecha's compute service does.
				if len(D.code.state.computations) > 0 {
					computations: {verb: "test", unit: {files: [], seeded: false}, cmds: [_distribution.checks.computations], note: "Pronto computations"}
					admit: {
						verb: "lint"
						cmds: [strings.Join([_distribution.checks.admit, for _, c in D.code.state.computations {
							json.Marshal([if len(c.endowments) > 0 {"\(c.src)=\(strings.Join(c.endowments, ","))"}, c.src][0])
						}], " ")]
						note: "Pronto computations admitted"
					}
				}
				if D.code.state.effects != _|_ if len(D.code.state.effects) > 0 {
					admitEffects: {verb: "lint", cmds: [_distribution.checks.admitEffects], note: "Pronto effect handlers admitted"}
				}
				let _effectContracts = list.Concat([
					[if D.code.state.effects != _|_ for _, e in D.code.state.effects if e.request == _|_ if e.ensures != _|_ {true}],
					[if D.code.state.effects != _|_ for _, e in D.code.state.effects if e.request == _|_ if e.examples != _|_ if len(e.examples) > 0 {true}],
					[if D.code.state.effectScenarios != _|_ if len(D.code.state.effectScenarios) > 0 {true}],
				])
				if len(_effectContracts) > 0 {
					effects: {verb: "test", unit: {files: [], env: []}, cmds: [_distribution.checks.effects], note: "every declared Airlock effect contract and bridge simulator scenario holds under deterministic examples and fault fuzzing"}
				}
			}
			// A deploy, not a published version: its rule is the release
			// engine alone, so it carries none of release.nu's versioning
			// and its flags (--dry-run, --snapshot) reach that engine.
			if _targetSet["k8s"] != _|_ {
				sayYaml: {..., say: {..., release: {..., rulemap: {..., k8s: {..., platform: "k8s", cmds: [{..., do: _distribution.k8s}]}}}}}
			}

			// The same for the cloud tier on GCP: a deploy, not a version. The
			// release goes behind its integration tests, run against a preview of
			// what it deploys rather than a stack on this machine (release.nu):
			// the drivers integrate runs that read APP_URL, which verify@gcp runs
			// alone against the release or a named preview (verify.nu).
			if _targetSet["gcp"] != _|_ {
				sayYaml: {..., say: {..., release: {..., rulemap: {..., gcp: {..., platform: "gcp", cmds: [{..., do: _distribution.gcp}]}}}}}
			}

			// Rill over Basin's events, for an operator: compose's Rill reads
			// the writer's lake, the edge's lands in Parquet on R2.
			if _targetSet["cloudflare"] != _|_ if D.code.meta.events != _|_ {
				sayYaml: {..., say: {
					...
					self: {..., verbs: ["rill"]}
					rill: {..., rulemap: {..., cloudflare: {..., platform: "cloudflare", stop: true, cmds: [{..., do: _distribution.rillEdge}]}}}
				}}
			}

			// Post-release verification across live deployments.
			if _targetSet["pages"] != _|_ {
				sayYaml: {..., say: {..., verify: {..., rulemap: {..., pages: {..., platform: "pages", cmds: [{..., do: _distribution.verifyPages}]}}}}}
			}
			if _targetSet["cloudflare"] != _|_ {
				sayYaml: {..., say: {..., verify: {..., rulemap: {..., cloudflare: {..., platform: "cloudflare", cmds: [{..., do: _distribution.verifyEdge}]}}}}}
			}
			if _targetSet["docker"] != _|_ {
				sayYaml: {..., say: {..., verify: {..., rulemap: {..., docker: {..., platform: "docker", cmds: [{..., do: _distribution.verifyDocker}]}}}}}
			}
			if _targetSet["k8s"] != _|_ {
				sayYaml: {..., say: {..., verify: {..., rulemap: {..., k8s: {..., platform: "k8s", cmds: [{..., do: _distribution.verifyK8s}]}}}}}
			}
			if _targetSet["gcp"] != _|_ {
				sayYaml: {..., say: {..., verify: {..., rulemap: {..., gcp: {..., platform: "gcp", cmds: [{..., do: _distribution.verifyGcp}]}}}}}
			}
			// Each deployment's release and verify, its target's rules run as it.
			let _rules = (#DeploymentRules & {
				deployments: {for n, d in D.code._deployments.deployments if n != "dev" {(n): d}}
				withheld: list.SortStrings([for k, _ in {
					for _, ks in D.code._deployments.keys for k in ks.airlock {(k): true}
					for _, rs in D.code._deployments.references for k in rs {(k): true}
					for k in (#ProviderKeys & {code: D.code}).out {(k): true}
					if D.code.capabilities.ai != _|_ {
						for k in mecha.#AiProviderKeys {(k): true}
						for _, sec in D.code._deployments.config.deployments if sec.ai != _|_ if sec.ai.models != _|_ for _, m in sec.ai.models for _, o in m if o.secret != _|_ {(o.secret): true}
					}
					for _, h in D.code.capabilities.hatches if h.edge != _|_ for k in list.Concat([h.edge.environment, h.edge.secrets]) {(k): true}
					AIRLOCK_SEAL_KEY:          true
					AIRLOCK_SEAL_KEY_PREVIOUS: true
					JWT_SECRET:                true
				} {k}])
				rulemap: {release: sayYaml.say.release.rulemap, verify: sayYaml.say.verify.rulemap}
			}).out
			sayYaml: {..., say: {..., for verb, rules in _rules if len(rules) > 0 {(verb): {..., rulemap: {..., rules}}}}}
			sayYaml: {
				...
				say: {
					...
					lint:  {..., rulemap: {..., cue: {..., cmds: [{..., do: "mise exec -- cue vet -c ./..."}]}}}
					build: _distribution.say.say.build
					generate: {
						...
						rulemap: {
							...
							pronto:      _distribution.say.say.generate.rulemap.pronto
							"auto-bayt": prontobuild.#AutoBayt
						}
					}
				}
			}
			if len(D.code.surface.screens) > 0 || sqlBattery {
				// Sayt's default setup stops before the battery prerequisites.
				sayYaml: say: setup: rulemap: builtin: {
					priority: -1
					stop:     false
					cmds: [{do: "setup", use: "./setup.nu"}, ...]
				}
				sayYaml: say: setup: rulemap: "machine-test-dependencies": {priority: 2, cmds: [{do: _distribution.prepareMachineTests}]}
			}
			if sqlBattery {
				sayYaml: say: setup: rulemap: "mecha-pglite": cmds: [{do: _distribution.prepareMechaPglite}]
			}
			sayYaml: _distribution.say
		}
	}
}

#DefaultBuild: {
	let D = self
	code!:    _
	loop!:    _
	cluster!: _
	// The terminal, whose own statics the build serves from omnishell's image.
	terminal!: _
	_hatchDirSet: {for _, h in D.code.capabilities.hatches if h.edge != _|_ if h.edge.kind == "worker" {
		(strings.Split(h.edge.src, "/")[0]): true
	}}
	out: prontobuild.#Build & {
		"cluster":       D.cluster
		terminalStatics: [for s in D.terminal.surface.statics {file: s.file, target: s.target}]
		accountsOnly: [if D.code.capabilities.auth != _|_ if D.code.capabilities.auth.guests != _|_ if !D.code.capabilities.auth.guests {true}, false][0]
		screenSources:   [for _, s in D.code.surface.screens for path in [s.files.html, s.files.css] {path}]
		project: files: "checks.yaml": D.loop.surface.sayYaml
		// Native SQL replays the local PGlite histories (ensured fresh by integrate) unless MECHA_GENERATED_FUEL=max asks for full discovery.
		let _mechaNative = {
			warm: [
				{tree: "mecha", treeEntrypoints: true, config: "packages/machine-test/deno.json", lock: "packages/machine-test/deno.lock", entrypoints: ["packages/machine-test/check-sql.ts"]},
				#ScreenBattery.warm & {treeEntrypoints: true, entrypoints: ["check-machines.ts", "test/mecha-local.ts"]},
				{tree: "pronto", treeEntrypoints: true, config: "deno.json", lock: "deno.lock", entrypoints: ["bundle/edge-scripts.ts", "cortex-coverage.ts", "app-guard-generator.ts"]},
			]
			database: true
			env: {
				BATTERY_SEED:         "${BATTERY_SEED:-}"
				MECHA_GENERATED_FUEL: "${MECHA_GENERATED_FUEL:-}"
			}
			// What the proof reads: the manifests, the local coverage report for
			// replay, and each migration the shell index names. Globs, so an app
			// that emits no effects or skips replay still builds.
			srcs: list.Concat([
				(#ScreenBattery & {code: D.code}).srcs,
				[".pronto/check-inputs.json", ".pronto/verification/**", ".pronto/airlock/*.json", ".pronto/database/**", ".pronto/development/[m]echa-local-coverage.json"],
				["tests/[m]echa-seed.sql", "tests/[m]echa-roots.json", "tests/[m]echa-corpus.json", "tests/[m]achine-scenarios.json"],
				(#SqlBattery & {code: D.code}).oracleFiles,
				D.cluster.state.migrations,
			])
			cmds: ["\(#Platforms.check); let z3 = (^mise which z3 --tool github:Z3Prover/z3@z3-4.15.4 | str trim); let replay = (if ($env.MECHA_GENERATED_FUEL? | default '') == 'max' { [] } else { ['--replay', '.pronto/development/mecha-local-coverage.json'] }); with-env {MECHA_Z3_EXECUTABLE: $z3} { \(#DenoGate) integrate run --config ($mecha | path join packages machine-test deno.json) --lock ($mecha | path join packages machine-test deno.lock) $'--allow-run=cue,($z3)' ($mecha | path join packages machine-test check-sql.ts) . $pronto $omnishell @report/mecha-native-coverage.json --native ...$replay }"]
			note: "Mecha cases through generated SQL on the cluster's PostgreSQL, under the migrations' own engines"
		}
		if (#SqlBattery & {code: D.code}).out {
			checks: "mecha-native": _mechaNative
		}
		meta: {
			app: D.code.meta.name
			if D.code.meta.domain != _|_ {
				domain: "\(D.code.meta.domain)"
			}
			native:      D.code.capabilities.native
			generateCmd: distribution.#Project.compiler
			testCmd:     D.loop.surface.testCmd
			targets:     D.code.meta.targets
			hatchDirs:   list.SortStrings([for d, _ in _hatchDirSet {d}])
			releaseRefusals: D.code._envelope.conversions.releaseRefusals
			dockerDeployments: [for n, d in D.code._deployments.deployments if d.target == "docker" {n}]
			// The keys each of them requires: those of the effects it reaches.
			dockerSecrets: {for n, d in D.code._deployments.deployments if d.target == "docker" {(n): D.code._deployments.keys[n].airlock}}
			deploymentTargets: {for n, d in D.code._deployments.deployments if n != "dev" if n != d.target {(n): d.target}}
			appliedMigrations: [if D.code.state.rawMigrations != _|_ for r in D.code.state.rawMigrations {r.name}]
			// The key the airlock signs Google's token with against the ads
			// simulator, compose's default in containers (#conversionState).
			if D.code.meta.ads != _|_ if D.code.meta.ads.buy != _|_ if D.code.meta.ads.buy.conversions != _|_ if D.code.meta.ads.buy.google != _|_ if D.code.meta.ads.buy.google.customer != _|_ {
				localEnv: GOOGLE_DATA_MANAGER_KEY: _adsFixtureKey
			}
		}
	}
}

#DefaultTerminal: {
	let D = self
	code!: _
	boot?: string
	// An adapter the terminal serves is the terminal's file and not the app's,
	// so only an app's own module joins the set. A declared handler is served
	// whether or not markup binds it: an app module may fetch one itself.
	_handlerSet: {
		for _, h in D.code.surface.handlers {(h.src): true}
		for _, s in D.code.surface.screens for i in s.files.handlers {(i): true}
		for _, s in D.code.surface.screens for i in s.files.adapters if !strings.HasPrefix(i, "/") {(i): true}
	}
	_sharedSet: {
		for _, paths in D.code._screenShared for i in paths {(i): true}
		if D.code.surface.vercelAssets != _|_ if len(D.code.surface.vercelAssets) > 0 {"shell/shared/ui-sdk.css": true}
	}
	_rendererSet:   {for _, s in D.code.surface.screens if s.files.renderers != _|_ for i in s.files.renderers {(i): true}}
	_unitSet:       {for _, v in D.code.capabilities.vendored for f in v.files {(f): true}}
	_validationSet: {for _, e in D.code.state.entities for _, v in e.validations {(v.src): true}}
	_prerendered: [
		for n, s in D.code.surface.screens if s.ssr == "ssg" {
			[
				if !D._walled && s.access == "private" {error("screen \(n) is private and declares ssg without required sign-in")},
				s,
			][0]
		},
	]
	out: omnishell.#Terminal & {
		app:         D.code.meta.name
		description: D.code.meta.description
		if D.code.meta.i18n != _|_ {
			language: D.code.meta.i18n.default
			// The base language decides, because a tag's region never does.
			if list.Contains(omnishell.#RtlLanguages, strings.Split(D.code.meta.i18n.default, "-")[0]) {
				direction: "rtl"
			}
		}
		surface: {
			if len([for _, e in D.code.state.entities for f in e.fields if f.secret != _|_ {true}]) > 0 {secretFields: true}
			if D.code.surface.splash != _|_ {
				splash: D.code.surface.splash
			}
			if D.boot != _|_ {
				assets: boot: D.boot
			}
			screens:   [for n, s in D.code.surface.screens {name: s.name, html: s.files.html, css: s.files.css, shared: D.code._screenShared[n]}]
			handlers:  list.SortStrings([for i, _ in D._handlerSet {i}])
			renderers: list.SortStrings([for i, _ in D._rendererSet {i}])
			// The union of what screens import, so the served set is exactly what
			// something references — an unreferenced file under shell/shared/ is
			// never built and cannot pretend to be part of the app.
			shared: list.SortStrings([for i, _ in D._sharedSet {i}])
			folds: list.SortStrings([
				for _, pl in D.code.state.pipelines if pl.fold != _|_ {pl.fold.src},
			])
			validations: list.SortStrings([for s, _ in D._validationSet {s}])
			hostDom: list.SortStrings([for f, _ in {
				for _, h in D.code.capabilities.hatches if h.kind == "host-dom" for f in h.files {(f): true}
				if D.code.surface.vercelAssets != _|_ for c in D.code.surface.vercelAssets for f in #SDKControlProfiles[c].files if strings.HasPrefix(f, "shell/hatches/ui-sdk/") {(f): true}
			} {f}])
			engines:           list.SortStrings([for n, _ in D.code.surface.engines {"shell/engines/\(n).json"}])
			shellSchemaTables: list.SortStrings([for t, _ in D.code.#collections {t}])
			shellRouteScreens: [for _, s in D.code.surface.screens {s.name}]
			shellSeedTables:   list.SortStrings([for t, n in D.code.#collections let e = D.code.state.entities[n] if !e.server if len(e.seed) > 0 {t}])
			// A unit's whole directory, not just its src: the wrapper's own
			// imports are files the browser fetches by name.
			units: list.SortStrings([for f, _ in D._unitSet {f}])
			messages: [
				if D.code.meta.i18n != _|_ for tag, _ in D.code.meta.i18n.locales {
					"messages/\(tag).json"
				},
			]
			// Every address a prerendered route answers at, in every locale.
			documents: list.SortStrings([
				for s in D._prerendered if D.code.meta.i18n == _|_ {s.route},
				for s in D._prerendered if D.code.meta.i18n != _|_
				for tag, _ in D.code.meta.i18n.locales {
					(#address & {route: path: (#localePattern & {screen: s, i18n: D.code.meta.i18n, "tag": tag}).out, i18n: D.code.meta.i18n, "tag": tag}).out
				},
			])
		}
	}
	_walled: [if D.code.capabilities.auth != _|_ if D.code.capabilities.auth.required {true}, false][0]
}

_pgrollDir: ".pronto/database/pgroll"

#DocumentTemplate: {
	origin:  "{{$o}}"
	declare: "{{- $o := placeholder \"http.vars.origin\" -}}"
}

#DefaultCluster: {
	let D = self
	code!:           _
	_readReach:      (#readReach & {code: D.code}).out
	statics:         [...mecha.#Static]
	conduitTemplate?: string
	let _model = #accessModel & {code: D.code}

	// The review ladder's artifacts, served beside the app by caddy's catch-all
	// /srv root. One directory is load-bearing, not tidiness: journal.html and
	// brief.html link `ir.html`, wikilinks render as `ir.html#Id`, brief.html
	// `fetch`es brief.md and the ir its transclusions, each by bare relative
	// path — all of it resolves only if the files are siblings. Served, the
	// transclusion inlines instead of degrading to the boxed link it shows on
	// file://.
	//
	// These are caddy statics, so they sit outside the terminal's auth gate by
	// construction. Intended: reviewing a design doc is not using the app, and
	// requiring a sign-in to read one would put the ladder behind the thing it
	// exists to review.
	_ladderExtra: [if D.code.meta.ladder != _|_ for f in D.code.meta.ladder {f}]
	_ladder: [for f in list.Concat([["brief.md", "brief.html", "journal.html", "ir.html", ".pronto/ir/card.css", ".pronto/ir/cards.js", ".pronto/ir/cards.json", "acceptance.md", "DESIGN.md"], _ladderExtra]) {
		file:   f
		target: "/srv/docs/\(f)"
		watch:  true
	}]

	// What a crawler asks for by name. Served from the root, not under the
	// terminal's shell/ prefix: neither file is read anywhere else.
	_crawl: [
		for f in [
			"robots.txt",
			if _envelope.sitemap.enabled {"sitemap.xml"},
		] {
			file:   f
			target: "/srv/\(f)"
			watch:  true
		},
	]

	_envelope: D.code._envelope

	out: mecha.#Cluster & {
		meta: {
			app: D.code.meta.name
			// The app is its build's root, and its runtime sits where mise put
			// it, outside the app: every static the cluster serves is then the
			// app's own file, fingerprinted and copied from the build context.
			root:            ""
			runtime:         "../"
			airlock:         ".pronto/airlock/effects.json"
			caddyfile:       ".pronto/docker/Caddyfile"
			rill:            ".pronto/rill"
			conduitTemplate: [if D.conduitTemplate != _|_ {D.conduitTemplate}, ".pronto/docker/conduit-pipeline.yaml"][0]
			// The caddy takes omnishell's own statics from its image, which the
			// build adds (builders/bayt.cue); the cluster serves the app's.
			statics: list.Concat([[for s in D.statics if !strings.HasPrefix(s.target, "/omnishell/") {s}], D._ladder, D._crawl, _envelope.statics])
			// mecha's images by name, which the build resolves to the pinned
			// release or, in the monorepo, to mecha's sources.
			images: {
				for s in ["database", "extensions", "mesh", "conduit", "auth", "ticker", "clock", "compute", "airlock"] {
					(s): {name: "libraries_mecha-\(s)-image"}
				}
				if D.code.meta.events != _|_ {lake: name: "libraries_mecha-lake-image"}
			}
			bounds: {
				authStatementMs: resilience.resilience.timeouts.statement.client * 1000
				tickerCallMs:    resilience.resilience.timeouts.tickerCall * 1000
			}
			configEnv: D.code._deployments.references.dev
			aiEnv:     D.code._deployments.aiReferences.dev
			identityEnv: D.code._deployments.identityReferences.dev
			// The deployments' config.json, whose running section gives the
			// airlock its effects and auth its providers.
			config: "config.json"
		}
		// The cluster's auth service and JWT envs follow the auth plane
		// (#accessModel._authOn); the blob plane follows the program's flag;
		// the data plane follows #serverOn, so an app with no server-side
		// state is served by caddy alone. Set here, where the instance is
		// built, because the same instance reaches the build seat and the
		// emitter; #emit restates them as constraints.
		capabilities: {
			if D.code.capabilities.auth != _|_ if D.code.capabilities.auth.guests != _|_ if !D.code.capabilities.auth.guests {accountsOnly: true}
			if D.code.capabilities.auth != _|_ if D.code.capabilities.auth.admission != _|_ {admission: true}
			if D.code.capabilities.auth != _|_ if (D.code.capabilities.auth.admission & {guests: true}) != _|_ {admissionGuests: true}
			if D.code.capabilities.admin != _|_ {admin: (#adminPolicy & {code: D.code}).out}
			if D.code.capabilities.auth != _|_ if D.code.capabilities.auth.recovery != _|_ {
				recovery: {
					delaySeconds: (#recoveryDelaySeconds & {delay: D.code.capabilities.auth.recovery.delay}).out
					codes:        D.code.capabilities.auth.recovery.codes
				}
			}
			auth: _model._authOn
			if D.code.capabilities.auth != _|_ if D.code.capabilities.auth.providers != _|_ {
				signIn: (#signIn & {auth: D.code.capabilities.auth}).out
			}
			blobs:      D.code.capabilities.blobs
			issuers:    len([if D.code.state.tokenRoles != _|_ for n, _ in D.code.state.tokenRoles {n}]) > 0
			tokenRoles: list.SortStrings([if D.code.state.tokenRoles != _|_ for n, _ in D.code.state.tokenRoles {n}])
			if D.code.capabilities.ai != _|_ {
				ai: {for m in ["text", "image"] if D.code.capabilities.ai[m] != _|_ {(m): D.code.capabilities.ai[m]}}
			}
			server: _model._serverOn
		}
		state: {
			let _appMigrations = _model._appMigrations
			migrations: _appMigrations.list
			if D.code.state.migrations != _|_ || D.code.state.baseline != _|_ {
				pgroll: {
					if D.code.state.migrations != _|_ {D.code.state.migrations}
					(#laterEntityMigrations & {code: D.code, capture: D.out.capabilities.capture, later: _appMigrations.later}).out
				}
				if len([if D.code.state.migrations != _|_ for _, m in D.code.state.migrations {m}])+len(_appMigrations.later) > 0 {pgrollDir: _pgrollDir}
			}
			// The engines the program compiles to, installed after the set on every
			// migrate (the emission below the pgroll set).
			if len(D.code.state.mecha.reducers) > 0 {engines: "\(_pgrollDir)/engines.sql"}
			if _model._serverOn if D.code.flagDefinitions != _|_ || D.code.flagsRetired != _|_ {
				reconcileFiles: "flags.release": ".pronto/flags-release"
				if D.code.flagDefinitions != _|_ {
					reconcileFiles: {
						"flags.config": "config.json"
						"flags.document": "flags.flagd.json"
						"flags.schema": ".pronto/flags.schema.sql"
					}
					reconcile: flags: _flagReconcile
				}
				if D.code.flagDefinitions == _|_ {reconcile: flags: _flagRetire}
			}
			reconcile: {
				// Revoke last, after public_access and after pgroll creates later entities.
				let appendTables = [for _, e in D.code.state.entities if e.server if e.appendOnly != _|_ if e.appendOnly {e}]
				if len(appendTables) > 0 {zz_append_only: (#appendOnlySql & {tables: appendTables}).out}
				let updateOnlyNames = [for n, e in D.code.state.entities if e.access != _|_ if e.access.scope == "public" if e.access["write"] != _|_ if e.access.write == "update" {n}]
				if len(updateOnlyNames) > 0 {
					public_access: strings.Join([for n in updateOnlyNames {(#publicUpdateSql & {"e": D.code.state.entities[n]}).out}], "\n\n")
				}

				// Correlated EXISTS reach policies, compared on every native
				// release so an existing database drops its IN (SELECT ...) sublink
				// policy without rewriting 006_policies.sql.
				let reachReads = [for n, r in D._readReach if D.code.state.entities[n].server {r}]
				if len(reachReads) > 0 {read_reach: (#readReachReconcileSql & {reads: reachReads}).out}

				// Field behaviour, reapplied on every release as the update-only
				// restrictions are, so a database whose initdb ran before a field
				// stated it holds it too. Every server entity's, a later one's included:
				// the runner reconciles after the pending migrations. A table that
				// states none has its trigger dropped, so a database that held one
				// agrees with a fresh one; that rides a step the release runs anyway,
				// as the roles' prune below does.
				let _behavedMap = {for n, e in D.code.state.entities if e.server {(n): (#behaved & {"e": e}).out}}
				let behavedNames = [for n, e in D.code.state.entities if e.server if _behavedMap[n] {n}]
				let plain = [for n, e in D.code.state.entities if e.server if !_behavedMap[n] {e.table}]

				// Embedded as a struct, as the roles' are below, for the same reason.
				let fieldBehaviorReconcile = {
					field_behavior: strings.Join(list.Concat([
						[for n in behavedNames {(#fieldBehaviorSql & {"e": D.code.state.entities[n], columns: D.code._machineColumns}).out}],
						[if len(plain) > 0 {(#fieldBehaviorDropSql & {tables: plain}).out}],
					]), "\n\n")
				}
				if migrating if len(behavedNames)+len(plain) > 0 {fieldBehaviorReconcile}
				let immutables = {for _, e in D.code.state.entities if e.server {(e.table): (#immutableSql & {"e": e}).out}}
				let mutable = [for t, sql in immutables if sql == "" {t}]
				let immutableReconcile = {
					immutable: strings.Join(list.Concat([
						[for _, sql in immutables if sql != "" {sql}],
						[if len(mutable) > 0 {(#fieldBehaviorDropSql & {kind: "immutable", tables: mutable}).out}],
					]), "\n\n")
				}
				if migrating if len(immutables) > 0 {immutableReconcile}
				let declared = list.SortStrings([if D.code.state.tokenRoles != _|_ for n, _ in D.code.state.tokenRoles {n}])

				// Where none is declared, the prune rides a migrate step the
				// release runs anyway, or the one `tokenRoles: {}` asks for, which
				// is how a program with no other takes its last role back: a step
				// of its own for every server app would start one for each. The
				// field comes as a struct the comprehension embeds: one it spelled
				// with a reference read as incomplete in a cluster an app extends.
				let isChecked = _model._checked
				let tokenSql = [if len(declared) > 0 {(#tokenRolesSql & {roles: declared, "checked": isChecked}).out}, (#tokenRolesPrune & {restate: true, "checked": isChecked}).out][0]
				let rolesReconcile = {roles: [if isChecked {(#accessCheckSql & {access: _model.out}).out}, ""][0] + tokenSql}
				let migrating = len(declared) > 0 || (_model._serverOn && (isChecked || D.code.state.tokenRoles != _|_ || len(appendTables) > 0 || len(updateOnlyNames) > 0 || len(reachReads) > 0 || len(behavedNames) > 0 || len([if D.code.state.migrations != _|_ for _, m in D.code.state.migrations {m}])+len(_appMigrations.later) > 0))
				if migrating {rolesReconcile}
				// The telemetry tables and RPCs, restated on every release: a live
				// database's initdb ran before the program declared privacy.
				// Embedded as a struct, as the roles' are above, for the same reason.
				let telemetryReconcile = {telemetry: #telemetrySql}
				if D.code.meta.privacy != _|_ if _model._serverOn {telemetryReconcile}
			}
			pipelines: [for n, kind in (#streams & {code: D.code}).out {
				if kind == "drain" {group: "\(D.code.meta.name)-\(n)", replay: true}
				if kind == "pipeline" if D.code.state.pipelines[n].trigger == "cdc" {group: D.code.state.pipelines[n].group}
				if kind == "pipeline" if D.code.state.pipelines[n].trigger == "cdc" if D.code.state.pipelines[n].raw == _|_ {replay: true}
				name: "\(D.code.meta.name)-\(n)"
				file: ".pronto/docker/\(D.code.meta.name)-\(n).yaml"
			}]
			schedules: [for _, sc in D.code.state.schedules {sc.name}]
			(#MachineTimerState & {code: D.code}).out
			if D.code.meta.events != _|_ {events: vrl: _eventsVrl}

			// The emitted manifest and handlers sit where the cluster looks for
			// them by default.
			effects: [if D.code.state.effects != _|_ for n, x in D.code.state.effects {
				name: n
				// The compose stack runs the dev deployment, whose bridge simulators
				// take fake keys.
				let at = D.code._deployments._resolved.dev.effects[n].at
				if at != null {at}
				if x.request != _|_ {read: true}
				if at != null if at.bridge != _|_ if D.code._deployments._runs.dev[at.bridge] {simulator: true}
				if at != null if at.bridge != _|_ if D.code._deployments._runs.dev[at.bridge] != _|_ if !D.code._deployments._runs.dev[at.bridge] {deployed: false}

				// The credential's variable is required of the environment with
				// the handler's secrets, and handed to the airlock alone.
				_secrets: [for s, _ in {for s in list.Concat([x._envSecrets, [if x.sink.credential != _|_ {[x.sink.credential.secret]}, []][0]]) {(s): true}} {s}]
				if len(_secrets) > 0 {secrets: _secrets}
				if len(x._fieldSecrets) > 0 {secretFields: true}
			}]
			// An isolate bridge's appliance form: its hatch's host serving the
			// build the hatch's image made, and any WebAssembly beside it, as a
			// process of the airlock's own Deno. Ports go to the hatches, which
			// several bridges may share, from 9100 past the appliance's own
			// (mecha.#AppliancePorts) and any a container bridge's form takes.
			let _bridges = [if D.code.state.bridges != _|_ {D.code.state.bridges}, {}][0]
			let _taken = [for _, b in _bridges if b.isolate == _|_ if b.appliance != _|_ {b.appliance.port}]
			let _hatches = list.SortStrings([for hn, _ in {for _, b in _bridges if b.isolate != _|_ if list.Contains(b.targets, "docker") {(b.isolate): true}} {hn}])
			let _free = [for p in list.Range(9100, 9100+len(_taken)+len(_hatches), 1) if !list.Contains(_taken, p) {p}]
			bridges: [for _, b in _bridges {
				b
				if b.isolate != _|_ if list.Contains(b.targets, "docker") if D.code.capabilities.hatches[b.isolate] != _|_ if D.code.capabilities.hatches[b.isolate].kind == "isolate" {
					let h = D.code.capabilities.hatches[b.isolate]
					let c = mecha.#IsolateContainer & {name: b.isolate, files: h.files, entrypoint: h.entrypoint, memory: h.memory}
					let port = _free[[for i, x in _hatches if x == b.isolate {i}][0]]
					appliance: {
						srcs:    [for f in c.built {"\(c.workdir)/\(f)"}]
						command: list.Concat([["airlock-deno"], c.serve, ["\(c.workdir)/\(c.host)", "\(c.workdir)/\(c.entry)", "\(port)", "\(mecha.#IsolateDeadlineMs)", "\(c.memory)"]])
						"port":  port
					}
				}
			}]
			if D.code.state.steps != _|_ {
				let placed = #steps & {code: D.code}
				steps: {graphile: placed.graphile, airlock: placed.airlock, jobKey: placed.jobKey}
			}
			computations: [for _, c in D.code.state.computations {
				name: "\(D.code.meta.name)-\(c.name)"
				file: c.src
				if c.risingwave != _|_ {risingwave: c.risingwave}
				if c.steps != _|_ {steps: c.steps}
				to: [for t in c.to {D.code.state.entities[t].table}]
				if c.sinkWrites != _|_ {sinkWrites: {for entity, mode in c.sinkWrites {(D.code.state.entities[entity].table): mode}}}
				wasm:       c.wasm
				endowments: c.endowments
				if c.onComplete != _|_ {onComplete: c.onComplete}
				if c.declaredReads != _|_ {declaredReads: c.declaredReads}
				if c.queryTypes != _|_ || c.typedSinks {
					types: {types: #types, aliases: #typeAlias}
				}
				if c.queryTypes != _|_ {
					queryTypes: {for n, fields in c.queryTypes {
						(n): [for f in fields {
							name:     f.name
							type:     [if #typeAlias[f.type] != _|_ {#typeAlias[f.type]}, f.type][0]
							required: f.required
							if f.precision != _|_ {precision: f.precision}
							if f.scale != _|_ {scale: f.scale}
						}]
					}}
				}
				if c.typedSinks {
					sinkTypes: {for n in c.to
					let colSet = [if c.sinkColumns != _|_ if c.sinkColumns[n] != _|_ {{for col in c.sinkColumns[n] {(col): true}}}, null][0] {
						(D.code.state.entities[n].table): [
							for f in D.code.state.entities[n].fields if !f.retired if f.generated == _|_ if colSet == null || colSet[f.name] != _|_ {
								name:     f.name
								type:     [if #typeAlias[f.type] != _|_ {#typeAlias[f.type]}, f.type][0]
								required: f.required
								if f.precision != _|_ {precision: f.precision}
								if f.scale != _|_ {scale: f.scale}
							},
						]
					}}
				}

				// A sink in the publication would feed the change it answers.
				_live: [for t in c.to {D.code.state.entities[t].durability & ("live" | "offline")}]
			}]
		}
		// A door hatch's service is part of every launch: the door's route
		// answers nothing without it.
		for hn, h in D.code.capabilities.hatches if h.door != _|_ {
			surface: targets: (hn): expose: http: port: *h.door.port | int
			surface: targets: launch: compose: depends_on: (hn): condition: "service_healthy"
			surface: targets: caddy: entrypoint: env: ("PRONTO_UPSTREAM_\(strings.ToUpper(strings.Replace(hn, "-", "_", -1)))"): {peer: hn, port: "http"}
		}

		// The door dials Vector for /e like any upstream.
		if D.code.meta.events != _|_ {
			surface: targets: caddy: entrypoint: env: PRONTO_UPSTREAM_EVENTS: {peer: "vector", port: "http"}
		}

		// An isolate hatch's container: its module bundled and served by Deno,
		// which its bridge reaches like any container's.
		for hn, h in D.code.capabilities.hatches if h.kind == "isolate" {
			surface: targets: (hn): (mecha.#IsolateContainer & {name: hn, files: h.files, entrypoint: h.entrypoint, memory: h.memory}).target
		}
		for hn, h in D.code.capabilities.hatches if h.activepieces != _|_ {
			surface: targets: (hn): (mecha.#ActivepiecesContainer & {
				image:   {ref: "libraries_mecha:activepieces-image"}
				source:  "activepieces/\(hn)"
				secrets: list.SortStrings([for secret, _ in {for _, a in h.activepieces.actions if a.auth != _|_ {(a.auth.jsonSecret): true}} {secret}])
			}).target
		}

		// The ads simulator conversions reach in the local stack, served from
		// pronto's source (#conversionState), and the fixture key the airlock
		// signs its Google token with there. A bridge naming no target, it runs
		// in no release: cloudflare and k8s send to the platforms' origins, and
		// release@docker, whose sink is this bridge, settles conversions failed
		// as not deployed.
		if D.code.meta.ads.buy.conversions != _|_ {
			surface: targets: "ads-simulator": bayt.healthcheck.http & {
				cmd: "builtin": null
				activate: ""
				"process-compose": activate: "mise x --"
				expose: http: {port: 8080, env: "PORT"}
				entrypoint: {
					shell: "nu"
					do:    "exec deno run --no-config --allow-env --allow-net .pronto/simulators/ads.ts"
					env: ADS_SIMULATOR_PUBLIC_KEY: _adsFixturePublicKey
				}
				healthcheck: {port: 8080, path: "/_simulator/health"}
				srcs: globs: [".pronto/simulators/ads.ts"]
				dockerfile: {
					from: name: _denoImage
					workdir: "/app"
					copy: [{srcs: [".pronto/simulators/ads.ts"], dst: "/app/"}]
					cmd: ["run", "--no-config", "--allow-env", "--allow-net=0.0.0.0:8080", "ads.ts"]
				}
				compose: {
					environment: ADS_SIMULATOR_PUBLIC_KEY: _adsFixturePublicKey
					restart: "on-failure"
				}
			}
			// A default, as a stand-in's every secret is: a release reads
			// the key from its own environment, never compose's.
			if D.code.meta.ads.buy.google.customer != _|_ {
				surface: targets: airlock: compose: environment: GOOGLE_DATA_MANAGER_KEY: "${GOOGLE_DATA_MANAGER_KEY:-\(_adsFixtureKey)}"
			}
		}

		// Placement is shared; each consumer binds and addresses its own copy.
		if D._terminal {
			// Materialization reads the seed beside its split index and publishes it at /shell/seed/.
			let own = [for s in meta.statics if !strings.HasPrefix(s.target, "/omnishell/") {
				for k, v in s if k != "target" {(k): v}
				target: [if strings.HasPrefix(s.file, ".pronto/shell/seed/") if s.target == "/srv/" + strings.TrimPrefix(s.file, ".pronto/") {"/srv/\(s.file)"}, s.target][0]
			}]
			let runtime = [for s in D.statics if strings.HasPrefix(s.target, "/omnishell/") {s}]
			surface: targets: "served-source": {
				cmd: "builtin": null
				activate: ""
				srcs: globs: [for s in own {s.file}]
				dockerfile: {
					from: name: omnishell.#Address.image
					if D.code.capabilities.hatches.native_components == _|_ {workdir: "/app"}
					finalCopy: [omnishell.#Address.tree, omnishell.#Address.home]
					copy:      [{from: {name: omnishell.#RuntimeImage}, srcs: ["/"], dst: omnishell.#Address.home}]
					let place = [for s in list.Concat([runtime, own]) {
						let source = [
							if strings.HasPrefix(s.target, "/omnishell/") {"\(omnishell.#Address.home)/\(strings.TrimPrefix(s.target, "/omnishell/"))"},
							if D.code.capabilities.hatches.native_components != _|_ {s.file},
							"/app/\(s.file)",
						][0]
						let url = [
							if strings.HasPrefix(s.target, "/srv/") {strings.TrimPrefix(s.target, "/srv")},
							s.target,
						][0]
						"install -D -m 644 '\(source)' '\(omnishell.#Address.tree)\(url)'"
					}]
					let separator = [if len(strings.Join(place, "; ")) > 60000 {"; \\\n  "}, "; "][0]
					epilogue: ["RUN set -e; \(strings.Join(place, separator))"]
				}
				compose: manual: true
			}
			let _served = {
				_iceServers: *null | [...]
				cmd: "builtin": null
				activate: ""
				deps:     [":served-source:outs"]
				dockerfile: {
					from: name: omnishell.#Address.image
					workdir:   "/app"
					finalCopy: [omnishell.#Address.tree, omnishell.#Address.scripts]
					copy:      [for dir in [omnishell.#Address.tree, omnishell.#Address.home] {{from: {ref: ":served-source"}, srcs: ["\(dir)/"], dst: "\(dir)/"}}]
					let request = omnishell.#PreparationRequest & {
						operation: "finalize"
						tree:      omnishell.#Address.tree
						scripts:   omnishell.#Address.scripts
						binding: {
							frames: (#doorFrames & {vendored: D.code.capabilities.vendored, app: D.code.meta.name}).out
							precompress: true
							if _iceServers != null {
								iceServers: _iceServers
								if len([for _, s in D.code.surface.screens if s.ssr == "ssg" {true}]) > 0 {
									documents: #DocumentTemplate
								}
							}
						}
					}
					let quoted = strings.Replace(json.Marshal(request), "'", "'\\''", -1)
					let doors = [for hn, h in D.code.capabilities.hatches if h.door != _|_ for k, v in h.door.publicAttributes {
						"find '\(omnishell.#Address.tree)' -name '*.html' -exec sed -i -E 's/([[:space:]])\(k)=\"[^\"]*\"/\\1\(k)=\"\(v)\"/g' {} +; grep -rqE '[[:space:]]\(k)=\"\(v)\"' '\(omnishell.#Address.tree)' --include='*.html' || { echo 'no document carries \(k) for door hatch \(hn)' >&2; exit 1; }; "
					}]
					epilogue: ["RUN set -e; \(strings.Join(doors, ""))printf '%s' '\(quoted)' > \(omnishell.#Address.request); \(omnishell.#Address.cache) && \(omnishell.#Address.run)"]
				}
				compose: {}
			}
			surface: targets: served: _served
			// The seed's objects, into the blob storage a row names them in.
			if D.code.capabilities.seedBlobs != _|_ {
				let dir = D.code.capabilities.seedBlobs.dir
				let load = "for f in /seed/*; do case \"$f\" in *.webp) t=image/webp;; *.png) t=image/png;; *.jpg) t=image/jpeg;; *) echo \"no type for $f\"; exit 1;; esac; curl -fsS -o /dev/null -X PUT -H \"content-type: $t\" --data-binary \"@$f\" \"http://rclone-s3:3900/mecha-objects/seed/${f##*/}\" || exit 1; done"
				surface: targets: {
					"seed-blobs": {
						visibility: "internal"
						activate:   ""
						"process-compose": activate: "mise x --"
						cmd: "builtin":              null
						srcs: globs:                 ["\(dir)/*"]
						entrypoint: {
							shell: "nu"
							do:    "for f in (do { cd \(json.Marshal(dir)); glob '*' }) { let ext = ($f | path parse | get extension); let t = (match $ext { 'webp' => 'image/webp', 'png' => 'image/png', 'jpg' => 'image/jpeg', _ => { print -e $'no type for ($f)'; exit 1 } }); let name = ($f | path basename); http put --content-type $t $'($env.SEED_BLOBS_URL)/mecha-objects/seed/($name)' (open --raw $f | into binary) | ignore }"
							env: SEED_BLOBS_URL: {peer: "rclone-s3", port: "http", prefix: "http://"}
							after: "rclone-s3":  "healthy"
						}
						dockerfile: {
							from: name: "alpine/curl@sha256:5bd4985f3daa6d1ca87619802190afc24c0ccd410b1f123de5afc8e891b5fc71"
							copy:       [{srcs: ["\(dir)/"], dst: "/seed/"}]
							entrypoint: ["/bin/sh", "-c", load]
						}
						compose: {
							depends_on: "rclone-s3": {condition: "service_healthy"}
							restart: "no"
						}
					}
					launch: compose: depends_on: "seed-blobs": {condition: "service_completed_successfully"}
				}
			}
			meta: served: {
				frames: (#doorFrames & {vendored: D.code.capabilities.vendored, app: D.code.meta.name}).out
				ref: ":served", tree: omnishell.#Address.tree, scripts: omnishell.#Address.scripts
				inputs: list.Concat([runtime, own])
				attributes: [for hn, h in D.code.capabilities.hatches if h.door != _|_ for k, v in h.door.publicAttributes {{name: k, value: v, hatch: hn}}]
			}
			// The tree a container target's door serves: the door's, with the
			// target's ICE servers. release@docker's image copies it
			// (builders/bayt.cue); gcp and k8s bake the door over it
			// (k8s/release.nu release-tree).
			if len([for t in D.code.meta.targets if t == "docker" || t == "gcp" || t == "k8s" {t}]) > 0 {
				surface: targets: "served-release": _served & {
					_iceServers: distribution.#IceServers.container
					compose: manual: true
				}
			}
		}

		// The terminal's server rasterizer (omnishell.#Raster): single-seat frame
		// capture in Playwright Chromium without egress.
		if D.code.capabilities.raster {
			surface: targets: {
				raster: bayt.healthcheck.http200 & {
					cmd: "builtin": null
					activate: ""
					"process-compose": activate: "mise x --"
					healthcheck: {
						port:         omnishell.#Raster.port
						path:         "/health"
						start_period: "30s"
					}
					expose: http: {port: omnishell.#Raster.port, env: "PORT"}
					entrypoint: {
						shell: "nu"
						do:    "let omni = (if (($env.OMNISHELL_DIR? | default '') != '') { $env.OMNISHELL_DIR } else { (^mise where github:bonisoft3/omnishell | str trim) }); ^deno run --frozen --cached-only --config ($omni | path join 'server/deno.json') --lock ($omni | path join 'server/deno.lock') --allow-all ($omni | path join 'server/raster.ts')"
						env: {}
					}
					dockerfile: {
						from: name: omnishell.#Raster.playwright
						workdir: omnishell.#Raster.workdir
						copy: [
							{from: {name: omnishell.#Raster.deno}, srcs: ["/usr/bin/deno"], dst: "/usr/local/bin/deno"},
							{from: {name: omnishell.#RuntimeImage}, srcs: ["/server"], dst: "\(omnishell.#Raster.workdir)/server"},
						]
						preamble: ["ENV DENO_DIR=/raster/.deno PORT=\(omnishell.#Raster.port)"]
						epilogue: ["RUN \(omnishell.#Raster.cache)"]
						user:     "pwuser"
						cmd:      omnishell.#Raster.command
					}
					compose: {
						environment: PORT: *"\(omnishell.#Raster.port)" | string
						restart: "on-failure"
					}
				}
				launch: compose: depends_on: raster: {condition: "service_healthy"}
			}
		}

		// Releases package the renderer. Local launch serves the SPA and
		// must not wait for the renderer to sync its tables.
		if D._rendersOnRequest {
			surface: targets: {
				render: bayt.healthcheck.http200 & {
					cmd: "builtin": null
					activate: ""
					"process-compose": activate: "mise x --"
					// The release it takes its entry from (a `from.ref` copy).
					deps: [":served:outs"]
					healthcheck: omnishell.#RenderHealth
					expose: http: {port: omnishell.#Render.port, env: "PORT"}
					entrypoint: {
						shell: "nu"
						do:    "let omni = (if (($env.OMNISHELL_DIR? | default '') != '') { $env.OMNISHELL_DIR } else { (^mise where github:bonisoft3/omnishell | str trim) }); let served = ($env.BAYT_LOCAL_SERVED_DIR? | default ''); let cfg = ($env.BAYT_LOCAL_RENDER_ENTRY? | default (if $served != '' { ($served | path join 'srv/shell/index.html') } else { 'shell/index.html' })); let entry = (if ($cfg | path exists) { $cfg } else { 'shell/index.html' }); with-env { ENTRY: $entry } { ^deno run --frozen --config ($omni | path join 'server/deno.json') --allow-net --allow-env --allow-read ($omni | path join 'server/render.ts') }"
						env: {
							DOOR:            {peer: "caddy", port: "http", prefix: "http://"}
							DOOR_TIMEOUT_MS: "\(resilience.resilience.timeouts.renderDoor*1000)"
							DOOR_START_MS:   "\(resilience.resilience.timeouts.renderStart*1000)"
							ORIGIN:          D.out.surface.origin
						}
						after: {
							caddy:    "healthy"
							crud:     "healthy"
							electric: "healthy"
							auth:     "started"
						}
					}
					// It reads the app once, as it starts: its routes, screens and
					// catalogues through the door, its entry off this image. The door
					// restarting restarts it (bayt's depends_on), and holding what it
					// reads rebuilds it with them, so a deploy rolling the door's
					// files rolls it too.
					srcs: globs: list.Concat([
						[omnishell.#Render.entry.source],
						[for s in meta.statics if s.file != omnishell.#Render.entry.source if strings.HasPrefix(s.target, "/srv/shell/") || strings.HasPrefix(s.target, "/srv/messages/") || strings.HasPrefix(s.target, "/srv/.pronto/shell/") {s.file}],
					])
					dockerfile: {
						from: name: omnishell.#Render.image
						workdir: omnishell.#Render.workdir
						// The renderer's tree, from omnishell's runtime image, whose
						// root is omnishell's.
						copy: list.Concat([
							[for d in omnishell.#Render.dirs {
								from: {name: omnishell.#RuntimeImage}
								srcs: ["/\(strings.TrimPrefix(d, omnishell.#Render.home+"/"))"]
								dst:  "\(omnishell.#Render.workdir)/\(d)"
							}],
							// The entry as the release wrote it, carrying its map.
							[{from: ref: ":served", srcs: ["\(omnishell.#Address.tree)/\(omnishell.#Render.entry.source)"], dst: omnishell.#Render.entry.target}],
						])
						epilogue: ["RUN \(omnishell.#Render.cache)"]
						cmd:      omnishell.#Render.command
					}
					compose: {
						// The door, and what answers behind it: a guest is minted
						// and every table synced before the renderer is ready.
						depends_on: {
							caddy:    *{condition: "service_healthy"} | {...}
							crud:     *{condition: "service_healthy"} | {...}
							electric: *{condition: "service_healthy"} | {...}
							auth:     *{condition: "service_started"} | {...}
						}
						environment: {
							DOOR:            *"http://caddy:8080" | string
							DOOR_TIMEOUT_MS: *"\(resilience.resilience.timeouts.renderDoor*1000)" | string
							DOOR_START_MS:   *"\(resilience.resilience.timeouts.renderStart*1000)" | string
							ENTRY:           omnishell.#Render.entry.target
							ORIGIN:          *D.out.surface.origin | string
							PORT:            *"\(omnishell.#Render.port)" | string
						}
						restart: "on-failure"
						// An edit to the entry reaches the door, which the renderer
						// restarts with, and this copy of it.
						develop: watch: [{action: "sync+restart", path: "../\(omnishell.#Render.entry.source)", target: omnishell.#Render.entry.target}]
					}
				}
			}
		}
	}
	_rendersOnRequest: list.Contains([for _, s in D.code.surface.screens {s.ssr}], "ssr")
	_terminal:         list.Contains([for s in D.statics {s.target}], "/srv/shell/index.html")
}

// The events every Rill model reads: one row per message_id, as first
// received, since the lake keeps each delivery of an at-least-once batch.
#eventsDedupSql: """
	SELECT * FROM lake.events
	QUALIFY row_number() OVER (PARTITION BY message_id ORDER BY received_at) = 1

	"""

// Rill's DuckDB, the one the project's models run in, with the lake attached
// read-only. Rill's own extensions ship in its image and mecha's rill service
// bakes the rest (mecha.#RillExtensions), so with autoinstall and autoload
// off each is loaded by name and a missing one fails rather than fetching.
// An attach connector (`attach:`) would make the lake Rill's database and
// refuse every model. LAKE_CATALOG is DuckLake's metadata path: compose's
// Postgres (`postgres:<conninfo>`), or rill@cloudflare's local catalog file.
#rillLake: {
	type:   "connector"
	driver: "duckdb"
	init_sql: strings.Join(list.Concat([
		["SET autoinstall_known_extensions = false;", "SET autoload_known_extensions = false;"],
		[for n, _ in mecha.#RillExtensions {"LOAD \(n);"}],
		["ATTACH 'ducklake:{{ .env.LAKE_CATALOG }}' AS lake (DATA_PATH '{{ .env.LAKE_DATA }}', READ_ONLY);", ""],
	]), "\n")
}

#rillEvents: {
	version:      1
	type:         "metrics_view"
	display_name: "Events"
	model:        "events_dedup"
	timeseries:   "at"
	dimensions: [
		{name: "name", column: "name"},
		{name: "type", column: "type"},
		// A page's path, which its name also is; null on a track.
		{name: "path", expression: "properties->>'path'"},
	]
	measures: [
		{name: "events", expression: "count(*)"},
		{name: "actors", expression: "count(DISTINCT anonymous_id)"},
	]
}

// A funnel model as the metrics view its canvas widget reads.
#rillFunnel: {
	name: string
	out: {
		version:      1
		type:         "metrics_view"
		display_name: "Funnel \(name)"
		model:        "funnel_\(name)"
		dimensions: [{name: "stage", column: "stage"}, {name: "event", column: "event"}]
		measures: [{name: "entrants", expression: "sum(entrants)"}]
	}
}

// A funnel step's stage, its ordinal before its event: two steps on one
// event are two stages, which the chart and the metrics view group apart.
#funnelStage: {ordinal: int, event: string, out: "\(ordinal). \(event)"}

// A #Funnel as a Rill model over events_dedup. Every step-one event is an
// attempt (`start`); reached<k> holds, per attempt, the earliest step-k event
// after the attempt's step k-1 and within the window of `start`. The earliest
// leaves every later step the most room, so an attempt is in reached<k>
// exactly when some in-order run of steps 1..k fits, and an actor is counted
// at step k once, when any of its attempts is.
#funnelSql: {
	funnel: #Funnel
	let F = funnel
	let A = F.by
	let quote = {in: string, out: "'\(strings.Replace(in, "'", "''", -1))'"}
	let match = [for st in F.steps {
		[if strings.HasPrefix(st.event, "page:") {"type = 'page' AND name = \((quote & {in: strings.TrimPrefix(st.event, "page:")}).out)"}, "type = 'track' AND name = \((quote & {in: st.event}).out)"][0] +
		[if st.where != _|_ {" AND (\(st.where))"}, ""][0]
	}]
	let n = len(F.steps)
	out: strings.Join(list.Concat([
		["WITH"],
		[strings.Join(list.Concat([
			[for i, m in match {"  step\(i+1) AS (SELECT \(A) AS actor, \"at\" FROM events_dedup WHERE \(A) IS NOT NULL AND \(m))"}],
			["  reached1 AS (SELECT actor, \"at\" AS start, \"at\" FROM step1)"],
			[for k in list.Range(2, n+1, 1) {"  reached\(k) AS (SELECT r.actor, r.start, min(s.\"at\") AS \"at\" FROM reached\(k-1) r JOIN step\(k) s ON s.actor = r.actor AND s.\"at\" > r.\"at\" AND s.\"at\" <= r.start + INTERVAL '\(F.window)' GROUP BY r.actor, r.start)"}],
		]), ",\n")],
		["SELECT 1 AS step, \((quote & {in: (#funnelStage & {ordinal: 1, event: F.steps[0].event}).out}).out) AS stage, \((quote & {in: F.steps[0].event}).out) AS event, count(DISTINCT actor) AS entrants FROM reached1"],
		[for k in list.Range(2, n+1, 1) {"UNION ALL SELECT \(k), \((quote & {in: (#funnelStage & {ordinal: k, event: F.steps[k-1].event}).out}).out), \((quote & {in: F.steps[k-1].event}).out), count(DISTINCT actor) FROM reached\(k)"}],
		["ORDER BY step", ""],
	]), "\n")
}

// The components of an app package — code, cluster, terminal, loop, build —
// are inputs; program.cue wires the defaults (#DefaultCluster and the rest)
// and bayt.cue redeclares cluster, terminal and loop as the escape-hatch seams.
#emit: {
	let E = self
	_targetSet: {for t in E.code.meta.targets {(t): true}}
	_uniqueLines: [
		for ent in E._baseServer for u in ent.uniques {
			"CREATE UNIQUE INDEX IF NOT EXISTS \(u.name) ON \(ent.table) (\(strings.Join(u.cols, ", ")));"
		},
	]
	code!:     _
	cluster:   mecha.#Cluster
	terminal!: _
	// The vocabulary this bundle was emitted against, restated so the literal
	// lint reads both sides of its join out of ONE export: a rule whose step set
	// can arrive empty reports zero findings, which reads as green. Concrete and
	// closed, so this is not an app seam — an app naming a step differently
	// conflicts rather than overrides.
	scale: #scale
	// Terminal fields read during derivation (derive.ts) without forcing
	// evaluation of unrelated build/migration keys in `files`.
	designCss:  E._designCss
	shellCss:   E.terminal.surface.assets.css
	// The IR's drawing names each screen's hatches, the packaged ones included.
	screenHatches: E.code._screenHatches
	endowments: [if E._shell.endowments != _|_ {E._shell.endowments}, {}][0]
	// Every vocabulary REGISTERED under scales/. An imported package's
	// unreferenced fields are never evaluated, so scales/vocabulary.cue would
	// grade a tree only on the day #scale drew a bucket from it; dereferencing
	// them here puts a registration under every app's own `cue export` on the day
	// build.ts writes it. Non-hidden for the reason #Scale's prefixes and sourced
	// are: a guard nothing evaluates is a guard nothing has.
	registered: {for n, v in scales {(n): v}}

	// DDL emits parents first (a `ref` REFERENCES needs its target); the
	// order comes from #App.entityOrder or declaration order.
	_entities: [...]
	if E.code.state.entityOrder != _|_ {
		_entities: [for n in E.code.state.entityOrder {E.code.state.entities[n]}]
	}
	if E.code.state.entityOrder == _|_ {
		_entities: [for _, e in E.code.state.entities {e}]
	}

	// The target terminal's published doctrine is a compile-time constraint:
	// an app cannot demand an auth mode or a provider its terminal does not
	// offer.
	if E.code.capabilities.auth != _|_ {
		_authModeOffered: true & list.Contains(E.terminal.capabilities.auth.modes, E.code.capabilities.auth.mode)
		if E.code.capabilities.auth.providers != _|_ for p in E.code.capabilities.auth.providers {
			_authProviderOffered: (p): true & list.Contains(E.terminal.capabilities.auth.providers, p)
		}
	}

	for _, v in E.code.capabilities.vendored {
		_vendoredIsolationBuildable: true & list.Contains(E.terminal.capabilities.isolation, v.isolation)
		// The unit's own entry point has to be one of the files the terminal
		// serves, or the mount fetches a path nothing published.
		_vendoredSrcServed: true & list.Contains(v.files, v.src)
	}

	// The cluster stores these. tab and device live only in the browser, so
	// nothing server-side is derived for them at all: no table, no restamp
	// trigger, no publication entry, no policy, no seed — which is the whole
	// point of separating durability from visibility.
	_serverEntities: [for e in E._entities if e.server {e}]
	// What the baseline scripts hold: every server entity, or those an app's
	// applied baseline already has (#appMigrations.held).
	_baseServer: [for e in E._serverEntities if E._appMigrations.held[e.name] != _|_ {e}]
	_evidenceFolds: [for _, p in E.code.state.pipelines if p.fold != _|_ if E._appMigrations.held[p.from] != _|_ {p}]
	// Whether a baseline entity's default reads the machine's clock or mints
	// its id, which the roles inserting then run. A later entity's migration
	// grants its own.
	_machineDefaults: len([for e in E._baseServer for f in e.fields if f.default != _|_ if (#callsMachine & {sql: f.default}).out {f}]) > 0
	_baseTables: [for e in E._baseServer {e.table}]
	// Server entities with validations, projected to a list for concrete len()
	// (see #shellConfig's guard note).
	_validated:     [for e in E._serverEntities if len([for n, _ in e.validations {n}]) > 0 {e}]
	_localEntities: [for e in E._entities if !e.server {e}]
	// Derived rows can be another computation's inputs. Consumers select their
	// dependencies; publication membership does not decide execution cycles.
	_cdcEntities:   [for e in E._serverEntities if !list.Contains((#offFeed & {code: E.code}).out, e.table) {e}]
	_cdcBaseTables: [for e in E._baseServer if !list.Contains((#offFeed & {code: E.code}).out, e.table) {e.table}]
	_cdcTables:   strings.Join([for e in E._cdcEntities {e.table}], ",")
	// Every table the publication carries, column by column, as the carrier
	// cdc-carriers.blobl converts a bus row into before a pipeline reads it.
	_cdcCarriers: {for e in E._cdcEntities {
		(e.table): {for f in e.fields if _busCarrier[f.type] != _|_ {(f.name): _busCarrier[f.type] & _busConvertible}}
	}}
	_syncTables: [for e in E._serverEntities {e.table}]

	// The refusal that would have caught the original bug: a target whose
	// schedules nothing wakes. At compose the cluster emits its own clock and
	// the cloudflare release its Cron Trigger (edge.ts); at a cloud target the
	// clock lives in a deploy tree this emitter does not write, and the
	// failure is silent — the pipelines simply never run. Declaring the clock
	// is what makes the absence loud, and `meta.clocks` is where the app says
	// so. The page runs its own clock while it is open (mecha-browser's
	// clock.ts), so only an effect asks it for one; `edgeClock: "disabled"` is
	// a frozen archive saying in as many words that its schedules do not run
	// there.
	_timedMachines: E._model._timedMachineNames
	_clockDeclared: {
		for t in E.code.meta.targets {
			if (t != "pages" && t != "deno" && t != "cloudflare" && len([for _, s in E.code.state.schedules if !s.suspend {s}]) > 0) || [if E.code.state.effects != _|_ {len(E.code.state.effects) > 0}, false][0] {
				(t): true & list.Contains(E.code.meta.clocks, t)
			}
		}
	}

	// A presenter reads its pinned scripts and files through its own seat, past
	// the bundled document's shim, so a program with one cannot be bundled yet;
	// one user shares with nobody, and no test holds a shared entity's reach
	// in the page's cluster to what the policies show. Validation deployment
	// also needs end-to-end coverage of the writing session and its reads.
	// The pages target, and deno serving the same cluster, are refused rather
	// than released broken.
	_pagesBundle: {
		for t in ["pages", "deno"] if E._targetSet[t] != _|_ {
			(t): {
				units:       true & (len([for _, v in E.code.capabilities.vendored if v.isolation == "agent" if v.role == "presenter" {v}]) == 0)
				shared:      true & (len([for _, e in E.code.state.entities if e.access != _|_ if (#isShared & {a: e.access}).out {e}]) == 0)
				validations: true & (len(E._validated) == 0)
			}
		}
	}

	// The deno server boots the cluster alone (bundle/serve.ts): a program
	// with no server entity has none to serve, and no airlock runs an effect
	// nor coordinator a computation, so each is refused rather than served
	// without.
	_denoServer: {
		if E._targetSet["deno"] != _|_ {
			if len([for _, e in E.code.state.entities if e.server {e}]) == 0 {
				cluster: "deno: a deno release serves a cluster, and this program has no server entity" & true
			}
			if E.code.state.effects != _|_ if len(E.code.state.effects) > 0 {
				effects: "deno: effects need the airlock, which a deno release does not run" & true
			}
			if len(E.code.state.computations) > 0 {
				computations: "deno: computations need their coordinator, which a deno release does not run" & true
			}
		}
	}

	// A rewrite is the container door's; the page and the edge do not apply one
	// yet, so those targets are refused rather than released without it.
	// The edge serves a shared entity's reach (mecha-edge's cluster.ts) and no
	// test holds it there to what the policies show, so the target is refused
	// until one does. The same restriction applies to privileged validation reads.
	_sharedTargets:    cloudflare: true & [if E._targetSet["cloudflare"] != _|_ {len([for _, e in E.code.state.entities if e.access != _|_ if (#isShared & {a: e.access}).out {e}]) == 0}, true][0]
	_validatedTargets: cloudflare: true & [if E._targetSet["cloudflare"] != _|_ {len(E._validated) == 0}, true][0]

	_rewriteTargets: {
		if E.code.state.rewrites != _|_ if len(E.code.state.rewrites) > 0 {
			pages:      true & (E._targetSet["pages"] == _|_)
			deno:       true & (E._targetSet["deno"] == _|_)
			cloudflare: true & (E._targetSet["cloudflare"] == _|_)
		}
	}

	// A declared token role is a role of the container's PostgreSQL, which the
	// page's and the edge's databases have no counterpart of.
	_tokenRoleTargets: {
		if len(E._declaredRoles) > 0 for t in ["pages", "deno", "cloudflare"] if E._targetSet[t] != _|_ {
			(t): "tokenRoles: the \(t) target has no role a token may switch to" & true
		}
	}

	// A schedule's two entities, checked here because #Schedule cannot see them.
	// A tick is a request-only authoritative input. Its outcome is a live
	// derived output, excluded from the additional CDC input set.
	// Unifying against the enum is not vacuous — `durability` carries no default.
	_scheduleShape: {
		for _, sc in E.code.state.schedules {
			(sc.name): {
				emits: E.code.state.entities[sc.emits.entity].durability & "server"
				if sc.done != _|_ {
					done:     E.code.state.entities[sc.done.entity].durability & "live"
					distinct: true & (sc.emits.entity != sc.done.entity)
				}
			}
		}
	}
	_pkg: strings.Replace(E.code.meta.name, "-", "_", -1)
	_pub: "\(_pkg)_cdc"
	// The loop is the fourth component (see #DefaultLoop); it owns the verb
	// surface and the argv doctrine.
	loop: prontoloop.#Loop

	// The build graph is the fifth (see #DefaultBuild); its resolved value
	// is emitted as bayt.json for bayt generate to read directly.
	build!: _
	_integrationPriorities: {for _, c in E.build.checks {
		let p = [if c.priority != _|_ {c.priority}, 0][0]
		("pronto-integrate-\(p)"): p
	}}
	// These commands implement the stack in Compose. On the host the
	// same suites run directly against process-compose.
	composeRules: [
		if E.loop.surface.checks.replay != _|_ {"replay"},
		if E.terminal.surface.checks.visual != _|_ {"visual"},
		for batch, _ in _integrationPriorities {batch},
	]
	// Share orchestration within a priority; each runner still owns its stack.
	loop: surface: checks: {for batch, p in _integrationPriorities {
		let names = list.SortStrings([for name, c in E.build.checks
		if [if c.priority != _|_ {c.priority}, 0][0] == p {name}])
		(batch): {
			verb:     "integrate"
			priority: p
			let runners = strings.Join([for name in names {"'check-\(name)'"}], " ")
			let bake = (omnishell.#BkidCheck & {runner: "$targets"}).out
			cmds: [#"let hits = ($env.PRONTO_CACHED_CHECKS? | default '[]' | from json); let targets = ([\#(runners)] | where {|s| $s not-in $hits } | each {|s| $s | str replace 'check-' 'ci-' } | str join ','); if ($targets | is-empty) { exit 0 }; \#(bake)"#]
			note: strings.Join([for name in names {E.build.checks[name].note}], "; ")
		}
	}}

	_hatchSeam: [
		if len(E.code.capabilities.hatches) > 0 {
			"""
				// Compiled escape hatches (ir.html: \(strings.Join(list.SortStrings([for hn, _ in E.code.capabilities.hatches {hn}]), ", ")))
				// live in program.cue's cluster unification; this redeclaration
				// is the out-of-band human override seam (add a cluster target,
				// modify one, null to drop one; extend the terminal).
				"""
		},
		"""
			// Escape hatches: none (ir.html) — the default runtime,
			// redeclared unchanged. A program whose ir declares a hatch
			// unifies its overrides right here (add a cluster target,
			// modify one, null to drop one; extend the terminal).
			""",
	][0]

	// The design block becomes CSS here and only here.
	_design: E.code.surface.design
	// The scale block, read straight off #scale — platform data with no app
	// seam, so this text is the same in every app. :where(html) is specificity
	// (0,0,0) against :root's (0,1,0), which is what makes a role beat a rung
	// by construction: an app naming --sp-md wins over --size-3 without an
	// ordering argument, and a screen may shadow a step from its own :root
	// without a specificity war. It is also the selector Open Props ships with.
	//
	// One comprehension over the buckets, so a bucket added to the vocabulary is
	// emitted with no edit here and the emitted name is prefix + key by
	// construction. The order is #scale.buckets' declaration order, which is
	// where that decision is stated.
	_scaleCss: """
		/* The value vocabulary, composed from several sources, each bucket under
		   its own source's upstream names. #scale says which sources those are;
		   naming them here too would make this sentence false at the next
		   registration. A rung, unlike a role, means only
		   "the Nth one": it is what an author reaches for when no role fits,
		   which is exactly the case that otherwise produces a number. Nothing
		   here has an appearance, so nothing here has a dark twin — what
		   changes with the appearance is which rung a role points at, one
		   namespace up, where the twin is closed. */
		:where(html) {
		\(strings.Join(list.Concat([
			for _, b in #scale.buckets {[for k, v in b.steps {"  \(b.prefix)\(k): \(v);"}]},
		]), "\n"))
		}
		"""
	// The navigation chrome's posture (`#Design.shell.nav`). Every selector is
	// wrapped in `:where(...)` so the chosen posture has specificity (0,0,0),
	// letting an app's own `chrome.css` or `nav.css` override any property at
	// ordinary selector weight without `!important`.
	_navCss: [
		if E._design.shell.nav == "topbar" {
			"""
				/* Topbar posture (`shell.nav: "topbar"`): fluid full-width sticky horizontal
				   toolbar with optional inline-start brand title, pill-shaped route controls
				   (text, icon+label, or icon-only), subtle surface hover, inset-ring active
				   indicator, and inline-end session cluster. Tints and borders derive from
				   `currentColor` and active text defaults to `inherit` so apps that paint an
				   inverted bar (`body > nav { background: ...; color: ... }`) keep full
				   foreground contrast across viewports without artificial max-width clamping. */
				:where(body > nav) { position: sticky; inset-block-start: 0; z-index: 10;
				  background: var(--shell-nav-bg, var(--shell-bg));
				  display: flex; gap: var(--shell-nav-gap, 6px);
				  flex-wrap: nowrap; align-items: center;
				  min-height: var(--shell-nav-height, 52px); box-sizing: border-box;
				  overflow-x: auto; scrollbar-width: none;
				  padding: var(--shell-nav-pad, 8px clamp(16px, 3vw, 32px));
				  font-size: var(--shell-nav-size, var(--type-caption, 0.875rem));
				  font-weight: var(--shell-nav-weight, 500);
				  border-block-end: 1px solid var(--shell-rule); }
				:where(body > nav)::-webkit-scrollbar { display: none; }
				:where(body > nav > .shell-brand) { flex: none; white-space: nowrap;
				  font-size: var(--shell-brand-size, var(--type-body, 1rem));
				  font-weight: var(--shell-brand-weight, 700);
				  letter-spacing: -0.015em;
				  margin-inline-end: var(--shell-brand-gap, auto);
				  padding-inline-end: var(--sp-sm, 8px); }
				/* Route pills and the session cluster hold their own width (`flex: none`) so
				   neither breaks mid-word nor collapses below its controls when the bar
				   scrolls horizontally on narrow viewports (preserving `nav`'s inline-end
				   padding past the chip), while `.shell-chip-who` caps at `--shell-who-max`
				   and ellipsises long handles. `--control-h-sm` (32px) clears check-visual's
				   24px touch floor. */
				:where(body > nav > a) { white-space: nowrap; flex: none;
				  display: inline-flex; align-items: center; gap: var(--sp-sm, 8px);
				  min-height: var(--control-h-sm, 32px); box-sizing: border-box;
				  padding-block: var(--shell-nav-link-pad-y, 6px); padding-inline: var(--shell-nav-link-pad-x, 12px);
				  border-radius: var(--shell-nav-radius, var(--r-md, 8px));
				  transition: background-color var(--motion-fast, 110ms) var(--motion-ease, ease), color var(--motion-fast, 110ms) var(--motion-ease, ease), box-shadow var(--motion-fast, 110ms) var(--motion-ease, ease); }
				:where(body > nav > a:hover) {
				  background: var(--shell-nav-hover-bg, color-mix(in srgb, currentColor 7%, transparent));
				  text-decoration: var(--shell-nav-hover, none); }
				:where(body > nav > a[aria-current="page"]) {
				  background: var(--shell-nav-active-bg, color-mix(in srgb, currentColor 9%, transparent));
				  color: var(--shell-nav-active-fg, inherit);
				  font-weight: var(--shell-nav-active-weight, 600);
				  box-shadow: var(--shell-nav-active-shadow, inset 0 0 0 1px color-mix(in srgb, currentColor 18%, transparent)); }
				/* The signed-in person at the bar's inline end, separated by a rule only
				   when route links precede it (`> a ~ .shell-me`). */
				:where(body > nav .shell-me) { margin-inline-start: auto; flex: none; display: flex; align-items: center; gap: var(--sp-sm, 8px); }
				:where(body > nav .shell-chip-who) { max-width: var(--shell-who-max, 24ch); }
				:where(body > nav > a ~ .shell-me) {
				  padding-inline-start: var(--shell-nav-me-pad, var(--sp-md, 16px));
				  border-inline-start: var(--shell-nav-me-rule, 1px solid color-mix(in srgb, currentColor 16%, transparent)); }
				:where(body > nav .shell-me :is(.shell-signout, .shell-signin, .shell-person, .shell-passkey, .shell-auth-choice, .shell-provider)) {
				  flex: none; display: inline-flex; align-items: center; justify-content: center;
				  min-height: var(--control-h-xs, 28px); box-sizing: border-box;
				  padding-block: var(--shell-nav-btn-pad-y, 4px); padding-inline: var(--shell-nav-btn-pad-x, 10px); white-space: nowrap;
				  border: var(--shell-nav-btn-border, 1px solid color-mix(in srgb, currentColor 20%, transparent)); border-radius: var(--r-sm, 4px);
				  font-weight: 500;
				  transition: background-color var(--motion-fast, 110ms) var(--motion-ease, ease), border-color var(--motion-fast, 110ms) var(--motion-ease, ease); }
				:where(body > nav .shell-me :is(.shell-signout, .shell-signin, .shell-person, .shell-passkey, .shell-auth-choice, .shell-provider):hover) {
				  background: var(--shell-nav-hover-bg, color-mix(in srgb, currentColor 7%, transparent));
				  text-decoration: none; }
				@media print { :where(body > nav) { display: none; } }
				"""
		},
		if E._design.shell.nav == "tabbar" {
			"""
				/* Tabbar posture (`shell.nav: "tabbar"`): Apple iPadOS / visionOS floating
				   top pill capsule on tablet and desktop (`>= 640px`) that adapts into a
				   pinned bottom tab bar with safe-area clearance on compact phone screens
				   (`not all and (min-width: 640px)`). */
				:where(body > nav > a) {
				  transition: background-color var(--motion-fast, 110ms) var(--motion-ease, ease), color var(--motion-fast, 110ms) var(--motion-ease, ease), box-shadow var(--motion-fast, 110ms) var(--motion-ease, ease); }
				:where(body > nav > a:hover) {
				  background: var(--shell-nav-hover-bg, color-mix(in srgb, currentColor 7%, transparent));
				  text-decoration: var(--shell-nav-hover, none); }
				:where(body > nav > a[aria-current="page"]) {
				  background: var(--shell-nav-active-bg, color-mix(in srgb, currentColor 10%, transparent));
				  color: var(--shell-nav-active-fg, inherit);
				  font-weight: var(--shell-nav-active-weight, 600);
				  box-shadow: var(--shell-nav-active-shadow, inset 0 0 0 1px color-mix(in srgb, currentColor 18%, transparent)); }
				:where(body > nav .shell-chip-who) { max-width: var(--shell-who-max, 24ch); }
				:where(body > nav .shell-me :is(.shell-signout, .shell-signin, .shell-person, .shell-passkey, .shell-auth-choice, .shell-provider)) {
				  flex: none; display: inline-flex; align-items: center; justify-content: center;
				  min-height: var(--control-h-xs, 28px); box-sizing: border-box;
				  padding-block: var(--shell-nav-btn-pad-y, 4px); padding-inline: var(--shell-nav-btn-pad-x, 10px); white-space: nowrap;
				  border: var(--shell-nav-btn-border, 1px solid color-mix(in srgb, currentColor 20%, transparent)); border-radius: var(--r-full, 999px);
				  font-weight: 500;
				  transition: background-color var(--motion-fast, 110ms) var(--motion-ease, ease), border-color var(--motion-fast, 110ms) var(--motion-ease, ease); }
				:where(body > nav .shell-me :is(.shell-signout, .shell-signin, .shell-person, .shell-passkey, .shell-auth-choice, .shell-provider):hover) {
				  background: var(--shell-nav-hover-bg, color-mix(in srgb, currentColor 7%, transparent));
				  text-decoration: none; }
				@media (min-width: 640px) {
				  :where(body > nav) { position: sticky; inset-block-start: var(--shell-nav-offset, 12px); z-index: 10;
				    width: fit-content; max-width: calc(100% - var(--sp-lg, 24px));
				    margin-block-start: var(--shell-nav-offset, 12px); margin-inline: auto;
				    background: var(--shell-nav-bg, var(--shell-bg));
				    display: flex; gap: var(--shell-nav-gap, 4px);
				    flex-wrap: nowrap; align-items: center;
				    min-height: var(--shell-nav-height, 44px); box-sizing: border-box;
				    overflow-x: auto; scrollbar-width: none;
				    padding: var(--shell-nav-pad, 5px 8px);
				    font-size: var(--shell-nav-size, var(--type-caption, 0.875rem));
				    font-weight: var(--shell-nav-weight, 500);
				    border: 1px solid var(--shell-rule);
				    border-radius: var(--shell-nav-radius, var(--r-full, 999px));
				    box-shadow: var(--shell-nav-shadow, var(--shadow-2)); }
				  :where(body > nav)::-webkit-scrollbar { display: none; }
				  :where(body > nav > .shell-brand) { flex: none; white-space: nowrap;
				    font-weight: var(--shell-brand-weight, 700); letter-spacing: -0.015em;
				    padding-inline: var(--sp-sm, 10px);
				    border-inline-end: 1px solid color-mix(in srgb, currentColor 14%, transparent);
				    margin-inline-end: 2px; }
				  :where(body > nav > a) { white-space: nowrap; flex: none;
				    display: inline-flex; align-items: center; gap: var(--sp-sm, 6px);
				    min-height: var(--control-h-sm, 32px); box-sizing: border-box;
				    padding-block: var(--shell-nav-link-pad-y, 6px); padding-inline: var(--shell-nav-link-pad-x, 14px);
				    border-radius: var(--shell-nav-link-radius, var(--r-full, 999px)); }
				  :where(body > nav .shell-me) { flex: none; display: flex; align-items: center; gap: var(--sp-sm, 8px); padding-inline-end: 4px; }
				  :where(body > nav > a ~ .shell-me) {
				    padding-inline-start: var(--shell-nav-me-pad, var(--sp-sm, 10px));
				    border-inline-start: var(--shell-nav-me-rule, 1px solid color-mix(in srgb, currentColor 16%, transparent)); }
				}
				@media not all and (min-width: 640px) {
				  :where(body > nav) { position: fixed; inset-block-end: 0; inset-inline: 0; z-index: 10;
				    background: var(--shell-nav-bg, var(--shell-bg));
				    display: flex; gap: var(--shell-nav-gap, 6px);
				    flex-wrap: nowrap; align-items: center; justify-content: safe center;
				    min-height: var(--shell-nav-height, 56px); box-sizing: border-box;
				    overflow-x: auto; scrollbar-width: none;
				    padding-block-start: 6px; padding-block-end: calc(6px + env(safe-area-inset-bottom, 0px));
				    padding-inline: 12px;
				    font-size: var(--shell-nav-size, var(--type-caption, 0.875rem));
				    font-weight: var(--shell-nav-weight, 500);
				    border-block-start: 1px solid var(--shell-rule); }
				  :where(body > nav)::-webkit-scrollbar { display: none; }
				  :where(body > nav:has(> a + a) > .shell-brand) { display: none; }
				  :where(body > nav > .shell-brand) { flex: none; white-space: nowrap; font-weight: var(--shell-brand-weight, 700); padding-inline-end: var(--sp-sm, 8px); }
				  :where(body > nav > a) { white-space: nowrap; flex: none;
				    display: inline-flex; align-items: center; gap: var(--sp-sm, 6px);
				    min-height: var(--control-h-sm, 36px); box-sizing: border-box;
				    padding-block: var(--shell-nav-link-pad-y, 6px); padding-inline: var(--shell-nav-link-pad-x, 12px);
				    border-radius: var(--shell-nav-link-radius, var(--r-full, 999px)); }
				  :where(body > nav .shell-me) { flex: none; display: flex; align-items: center; gap: var(--sp-sm, 8px); }
				  :where(body > nav > a ~ .shell-me) {
				    padding-inline-start: var(--shell-nav-me-pad, var(--sp-sm, 10px));
				    border-inline-start: var(--shell-nav-me-rule, 1px solid color-mix(in srgb, currentColor 16%, transparent)); }
				  :where(body:has(> nav:not([hidden])) > #app) {
				    padding-block-end: calc(var(--shell-nav-clearance, 76px) + env(safe-area-inset-bottom, 0px)); box-sizing: border-box; }
				}
				@media print {
				  :where(body > nav) { display: none; }
				  :where(body:has(> nav:not([hidden])) > #app) { padding-block-end: 0; }
				}
				"""
		},
		if E._design.shell.nav == "sidebar" {
			"""
				/* Sidebar posture (`shell.nav: "sidebar"`): a vertical inline-start rail
				   on wide viewports and a sticky top bar on narrow ones (`not all and (min-width: 860px)`
				   so fractional DPR widths around 859.5px have no dead zone), sharing the same
				   `currentColor` pill geometry, active indicator, and session controls at `:where(...)`
				   specificity so app stylesheets can refine without `!important`. */
				:where(body > nav > a) {
				  transition: background-color var(--motion-fast, 110ms) var(--motion-ease, ease), color var(--motion-fast, 110ms) var(--motion-ease, ease), box-shadow var(--motion-fast, 110ms) var(--motion-ease, ease); }
				:where(body > nav > a:hover) {
				  background: var(--shell-nav-hover-bg, color-mix(in srgb, currentColor 7%, transparent));
				  text-decoration: var(--shell-nav-hover, none); }
				:where(body > nav > a[aria-current="page"]) {
				  background: var(--shell-nav-active-bg, color-mix(in srgb, currentColor 9%, transparent));
				  color: var(--shell-nav-active-fg, inherit);
				  font-weight: var(--shell-nav-active-weight, 600);
				  box-shadow: var(--shell-nav-active-shadow, inset 0 0 0 1px color-mix(in srgb, currentColor 18%, transparent)); }
				:where(body > nav .shell-me :is(.shell-signout, .shell-signin, .shell-person, .shell-passkey, .shell-auth-choice, .shell-provider)) {
				  flex: none; display: inline-flex; align-items: center; justify-content: center;
				  min-height: var(--control-h-xs, 28px); box-sizing: border-box;
				  padding-block: var(--shell-nav-btn-pad-y, 4px); padding-inline: var(--shell-nav-btn-pad-x, 10px); white-space: nowrap;
				  border: var(--shell-nav-btn-border, 1px solid color-mix(in srgb, currentColor 20%, transparent)); border-radius: var(--r-sm, 4px);
				  font-weight: 500;
				  transition: background-color var(--motion-fast, 110ms) var(--motion-ease, ease), border-color var(--motion-fast, 110ms) var(--motion-ease, ease); }
				:where(body > nav .shell-me :is(.shell-signout, .shell-signin, .shell-person, .shell-passkey, .shell-auth-choice, .shell-provider):hover) {
				  background: var(--shell-nav-hover-bg, color-mix(in srgb, currentColor 7%, transparent));
				  text-decoration: none; }
				@media (min-width: 860px) {
				  :where(body > nav) { position: fixed; inset-block: 0; inset-inline-start: 0; z-index: 10;
				    width: var(--shell-nav-width, var(--size-13)); height: 100dvh;
				    box-sizing: border-box; background: var(--shell-nav-bg, var(--shell-bg));
				    display: flex; flex-direction: column; gap: var(--shell-nav-gap, 4px);
				    overflow-y: auto; scrollbar-width: none;
				    padding: var(--shell-nav-pad, 16px 12px);
				    font-size: var(--shell-nav-size, var(--type-caption, 0.875rem));
				    font-weight: var(--shell-nav-weight, 500);
				    border-inline-end: 1px solid var(--shell-rule); }
				  :where(body > nav)::-webkit-scrollbar { display: none; }
				  :where(body > nav > .shell-brand) { flex: none;
				    font-size: var(--shell-brand-size, var(--type-body, 1rem));
				    font-weight: var(--shell-brand-weight, 700); letter-spacing: -0.015em;
				    padding-block: var(--sp-sm, 8px); padding-inline: var(--shell-nav-link-pad-x, 12px);
				    margin-block-end: var(--sp-sm, 4px);
				    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
				  :where(body > nav > a) { white-space: nowrap; flex: none;
				    display: flex; align-items: center; gap: var(--sp-sm, 8px);
				    width: 100%; box-sizing: border-box; min-height: var(--control-h-lg, 40px);
				    padding-block: var(--shell-nav-link-pad-y, 8px); padding-inline: var(--shell-nav-link-pad-x, 12px);
				    border-radius: var(--shell-nav-radius, var(--r-md, 8px)); }
				  :where(body > nav > a[data-display="icon-only"]) {
				    width: var(--control-h-lg, 40px); }
				  :where(body > nav .shell-me) { margin-block-start: auto; width: 100%; box-sizing: border-box;
				    display: flex; flex-direction: column; gap: var(--sp-sm, 8px); min-width: 0; }
				  :where(body > nav > a ~ .shell-me) {
				    padding-block-start: var(--shell-nav-me-pad, var(--sp-md, 16px));
				    border-block-start: var(--shell-nav-me-rule, 1px solid color-mix(in srgb, currentColor 16%, transparent)); }
				  :where(body > nav .shell-me :is(.shell-signout, .shell-signin, .shell-person, .shell-passkey, .shell-auth-choice, .shell-provider)) {
				    width: 100%; min-height: var(--control-h-sm, 32px); }
				  :where(body:has(> nav:not([hidden])) > #app) {
				    margin-inline-start: var(--shell-nav-width, var(--size-13));
				    box-sizing: border-box; min-width: 0; }
				}
				@media not all and (min-width: 860px) {
				  :where(body > nav) { position: sticky; inset-block-start: 0; z-index: 10;
				    background: var(--shell-nav-bg, var(--shell-bg));
				    display: flex; gap: var(--shell-nav-gap, 6px);
				    flex-wrap: nowrap; align-items: center;
				    min-height: var(--shell-nav-height, 52px); box-sizing: border-box;
				    overflow-x: auto; scrollbar-width: none;
				    padding: var(--shell-nav-pad, 8px 16px);
				    font-size: var(--shell-nav-size, var(--type-caption, 0.875rem));
				    font-weight: var(--shell-nav-weight, 500);
				    border-block-end: 1px solid var(--shell-rule); }
				  :where(body > nav)::-webkit-scrollbar { display: none; }
				  :where(body > nav > .shell-brand) { flex: none; white-space: nowrap;
				    font-size: var(--shell-brand-size, var(--type-body, 1rem));
				    font-weight: var(--shell-brand-weight, 700); letter-spacing: -0.015em;
				    margin-inline-end: var(--shell-brand-gap, auto);
				    padding-inline-end: var(--sp-sm, 8px); }
				  :where(body > nav > a) { white-space: nowrap; flex: none;
				    display: inline-flex; align-items: center; gap: var(--sp-sm, 8px);
				    min-height: var(--control-h-sm, 32px); box-sizing: border-box;
				    padding-block: var(--shell-nav-link-pad-y, 6px); padding-inline: var(--shell-nav-link-pad-x, 12px);
				    border-radius: var(--shell-nav-radius, var(--r-md, 8px)); }
				  :where(body > nav .shell-me) { margin-inline-start: auto; flex: none; display: flex; align-items: center; gap: var(--sp-sm, 8px); }
				  :where(body > nav .shell-chip-who) { max-width: var(--shell-who-max, 24ch); }
				  :where(body > nav > a ~ .shell-me) {
				    padding-inline-start: var(--shell-nav-me-pad, var(--sp-md, 16px));
				    border-inline-start: var(--shell-nav-me-rule, 1px solid color-mix(in srgb, currentColor 16%, transparent)); }
				}
				@media print {
				  :where(body > nav) { display: none; }
				  :where(body:has(> nav:not([hidden])) > #app) { margin-inline-start: 0; }
				}
				"""
		},
		if E._design.shell.nav == "dock" {
			"""
				/* Dock posture (`shell.nav: "dock"`): centered floating pill capsule anchored
				   at the bottom edge across viewports (`env(safe-area-inset-bottom)` aware),
				   leaving the top edge completely chrome-free while reserving bottom clearance
				   on `#app`. */
				:where(body > nav) {
				  position: fixed;
				  inset-block-end: max(var(--sp-md, 16px), env(safe-area-inset-bottom, 0px));
				  inset-inline: 0; z-index: 10;
				  width: fit-content; max-width: calc(100% - var(--sp-lg, 24px));
				  margin-inline: auto;
				  background: var(--shell-nav-bg, var(--shell-bg));
				  display: flex; gap: var(--shell-nav-gap, 4px);
				  flex-wrap: nowrap; align-items: center;
				  min-height: var(--shell-nav-height, 48px); box-sizing: border-box;
				  overflow-x: auto; scrollbar-width: none;
				  padding: var(--shell-nav-pad, 6px 8px);
				  font-size: var(--shell-nav-size, var(--type-caption, 0.875rem));
				  font-weight: var(--shell-nav-weight, 500);
				  border: 1px solid var(--shell-rule);
				  border-radius: var(--shell-nav-radius, var(--r-full, 999px));
				  box-shadow: var(--shell-nav-shadow, var(--shadow-3)); }
				:where(body > nav)::-webkit-scrollbar { display: none; }
				:where(body > nav > .shell-brand) { flex: none; white-space: nowrap;
				  font-weight: var(--shell-brand-weight, 700); letter-spacing: -0.015em;
				  padding-inline: var(--sp-sm, 10px);
				  border-inline-end: 1px solid color-mix(in srgb, currentColor 14%, transparent);
				  margin-inline-end: 2px; }
				:where(body > nav > a) { white-space: nowrap; flex: none;
				  display: inline-flex; align-items: center; gap: var(--sp-sm, 6px);
				  min-height: var(--control-h-sm, 36px); box-sizing: border-box;
				  padding-block: var(--shell-nav-link-pad-y, 6px); padding-inline: var(--shell-nav-link-pad-x, 14px);
				  border-radius: var(--shell-nav-link-radius, var(--r-full, 999px));
				  transition: background-color var(--motion-fast, 110ms) var(--motion-ease, ease), color var(--motion-fast, 110ms) var(--motion-ease, ease), box-shadow var(--motion-fast, 110ms) var(--motion-ease, ease); }
				:where(body > nav > a:hover) {
				  background: var(--shell-nav-hover-bg, color-mix(in srgb, currentColor 7%, transparent));
				  text-decoration: var(--shell-nav-hover, none); }
				:where(body > nav > a[aria-current="page"]) {
				  background: var(--shell-nav-active-bg, color-mix(in srgb, currentColor 10%, transparent));
				  color: var(--shell-nav-active-fg, inherit);
				  font-weight: var(--shell-nav-active-weight, 600);
				  box-shadow: var(--shell-nav-active-shadow, inset 0 0 0 1px color-mix(in srgb, currentColor 18%, transparent)); }
				:where(body > nav .shell-me) { flex: none; display: flex; align-items: center; gap: var(--sp-sm, 8px); padding-inline-end: 4px; }
				:where(body > nav .shell-chip-who) { max-width: var(--shell-who-max, 24ch); }
				:where(body > nav > a ~ .shell-me) {
				  padding-inline-start: var(--shell-nav-me-pad, var(--sp-sm, 10px));
				  border-inline-start: var(--shell-nav-me-rule, 1px solid color-mix(in srgb, currentColor 16%, transparent)); }
				:where(body > nav .shell-me :is(.shell-signout, .shell-signin, .shell-person, .shell-passkey, .shell-auth-choice, .shell-provider)) {
				  flex: none; display: inline-flex; align-items: center; justify-content: center;
				  min-height: var(--control-h-xs, 28px); box-sizing: border-box;
				  padding-block: var(--shell-nav-btn-pad-y, 4px); padding-inline: var(--shell-nav-btn-pad-x, 10px); white-space: nowrap;
				  border: var(--shell-nav-btn-border, 1px solid color-mix(in srgb, currentColor 20%, transparent)); border-radius: var(--r-full, 999px);
				  font-weight: 500;
				  transition: background-color var(--motion-fast, 110ms) var(--motion-ease, ease), border-color var(--motion-fast, 110ms) var(--motion-ease, ease); }
				:where(body > nav .shell-me :is(.shell-signout, .shell-signin, .shell-person, .shell-passkey, .shell-auth-choice, .shell-provider):hover) {
				  background: var(--shell-nav-hover-bg, color-mix(in srgb, currentColor 7%, transparent));
				  text-decoration: none; }
				:where(body:has(> nav:not([hidden])) > #app) {
				  padding-block-end: calc(var(--shell-nav-clearance, 84px) + env(safe-area-inset-bottom, 0px)); box-sizing: border-box; }
				@media print {
				  :where(body > nav) { display: none; }
				  :where(body:has(> nav:not([hidden])) > #app) { padding-block-end: 0; }
				}
				"""
		},
		if E._design.shell.nav == "none" {
			"""
				/* None posture (`shell.nav: "none"`): no shell navigation strip is mounted,
				   but one holding Privacy choices alone where the consent bar asks. */
				"""
		},
		"""
			/* Custom posture (`shell.nav: "custom"`): the app's own stylesheet owns
			   the container geometry; only the link, icon, and control resets apply. */
			""",
	][0]
	// The nav's Sign in, or a kept guest's chip, opens one panel in place
	// (omnishell's signinBox): a card anchored to it, never over the page, that
	// opens downward from a bar at the top and upward from one at the bottom or
	// from a rail's foot. A phone's bar scrolls sideways, which would carry a
	// card anchored to its end out of sight, so there the open bar wraps and
	// the card is a row of its own, pushing the page rather than covering it —
	// above the chip on a bar at the bottom. Every posture, `custom` included, keeps `[hidden]`
	// hidden, which a posture's `display` would otherwise undo.
	_signinAbove: [
		if E._design.shell.nav == "dock" {"all"},
		if E._design.shell.nav == "sidebar" {"(min-width: 860px)"},
		if E._design.shell.nav == "tabbar" {"not all and (min-width: 640px)"},
		"",
	][0]
	_signinPhoneOrder: [
		if E._design.shell.nav == "dock" || E._design.shell.nav == "tabbar" {"-1"},
		"1",
	][0]
	// The consent card (omnishell consent.js): a floating bottom-end card that
	// leaves the page usable. Accept and Reject wear one style: a refusal no
	// harder to see or reach than consent. It is reopened from the nav's
	// Privacy choices, a control in the strip's flow like its links, so it
	// never lies over the page; an app with no nav of its own gets a strip
	// holding that control alone.
	// Joined to the sign-in rules, so an app without consent emits no line.
	_consentCss: [if E.code.meta.privacy != _|_ if E.code.meta.privacy.consent == "bar" {
		"\n" + """
			.shell-consent[hidden] { display: none; }
			:where(.shell-consent) { position: fixed; z-index: 2147483000;
			  inset-inline-end: var(--sp-md, 16px); inset-block-end: var(--sp-md, 16px);
			  width: min(22rem, calc(100vw - 2 * var(--sp-md, 16px))); box-sizing: border-box;
			  padding: var(--sp-md, 16px); display: flex; flex-direction: column; gap: 12px;
			  background: var(--shell-panel-bg, var(--surface, Canvas)); color: var(--primary, CanvasText);
			  border: 1px solid var(--shell-rule, currentColor); border-radius: var(--r-lg, 16px);
			  box-shadow: var(--shadow-2, 0 8px 24px color-mix(in srgb, currentColor 14%, transparent));
			  font-size: .875rem; line-height: 1.45; text-align: start; }
			:where(.shell-consent-head) { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-sm, 8px); }
			:where(.shell-consent-title) { font-size: .95rem; font-weight: 700; }
			:where(.shell-consent p) { margin: 0; }
			:where(.shell-consent a) { color: inherit; text-decoration: underline; text-underline-offset: .15em; }
			:where(.shell-consent-actions) { display: grid; grid-template-columns: 1fr 1fr; gap: var(--sp-sm, 8px); }
			:where(.shell-consent-actions button) { font: inherit; font-weight: 600; min-height: 38px; padding: 6px 12px; cursor: pointer;
			  border: 1px solid transparent; border-radius: var(--r-md, 8px);
			  background: var(--primary, CanvasText); color: var(--surface, Canvas); }
			:where(.shell-consent-actions button[aria-pressed="true"])::before { content: "✓ " / ""; }
			:where(.shell-consent-close) { flex: none; width: 32px; height: 32px; margin: -6px; padding: 0;
			  display: grid; place-items: center; cursor: pointer;
			  border: 0; border-radius: var(--r-md, 8px); background: transparent; color: inherit; }
			:where(.shell-consent-close:hover) { background: color-mix(in srgb, currentColor 7%, transparent); }
			:where(.shell-consent-close svg) { width: 16px; height: 16px; }
			:where(body > nav > .shell-privacy) { flex: none; display: inline-flex; align-items: center; justify-content: center;
			  min-width: var(--control-h-sm, 32px); min-height: var(--control-h-sm, 32px); padding: 0; cursor: pointer;
			  font: inherit; color: inherit; background: transparent; border: 0;
			  border-radius: var(--shell-nav-radius, var(--r-md, 8px)); }
			:where(body > nav > .shell-privacy:hover) { background: var(--shell-nav-hover-bg, color-mix(in srgb, currentColor 7%, transparent)); }
			:where(.shell-consent :is(a, button), body > nav > .shell-privacy):focus-visible { outline: 3px solid var(--accent, currentColor); outline-offset: 3px; }
			""" + [if E._design.shell.nav == "none" {"""
			:where(body > nav) { display: flex; justify-content: flex-end; padding: var(--sp-sm, 8px) var(--sp-md, 16px); }
			"""}, ""][0]
	}, ""][0]
	_signinCss: """
		body > nav .shell-me [hidden] { display: none; }
		:where(body > nav .shell-me) { position: relative; }
		@media (min-width: 640px) {
		  :where(body > nav:has(.shell-signin-panel:not([hidden]))) { overflow: visible; }
		}
		:where(body > nav :is(.shell-signin, .shell-person)[aria-expanded="true"]) {
		  background: var(--shell-nav-active-bg, color-mix(in srgb, currentColor 9%, transparent)); }
		/* The chip is the one this device is: a guest's in the guest's colour, a
		   person's in the bar's. */
		:where(body > nav .shell-signin.shell-guest) { border-color: var(--shell-guest, light-dark(#b45309, #f59e0b)); }
		:where(body > nav .shell-signin.shell-guest :is(.shell-avatar, .shell-lock)) { color: var(--shell-guest, light-dark(#b45309, #f59e0b)); }
		:where(body > nav .shell-person) { border-color: var(--shell-fg); }
		:where(body > nav .shell-person :is(.shell-avatar, .shell-lock)) { color: var(--shell-fg); }
		:where(body > nav :is(.shell-signin.shell-guest, .shell-person)) { gap: var(--sp-sm, 8px); padding-inline-start: 4px; border-radius: 999px;
		  max-width: 100%; min-width: 0; justify-content: flex-start; }
		:where(body > nav :is(.shell-signin.shell-guest, .shell-person) .shell-lock) { margin-inline-start: auto; }
		:where(body > nav .shell-avatar) { flex: none; width: 24px; height: 24px; border-radius: 50%; display: grid; place-items: center;
		  font-weight: 700; font-size: 0.8em;
		  background: color-mix(in srgb, currentColor 7%, transparent); }
		:where(body > nav .shell-chip-who) { display: flex; flex-direction: column; align-items: flex-start; min-width: 0; line-height: 1.2; }
		:where(body > nav .shell-chip-who .handle) { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
		:where(body > nav .suffix) { font-weight: 400; opacity: 0.7; }
		:where(body > nav .shell-chip-label) { font-size: 0.85em; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
		:where(body > nav .shell-chip-label:empty) { display: none; }
		:where(body > nav .shell-lock) { flex: none; width: 14px; height: 14px; }
		/* The account's popover: each entry one height, a mark and a word. */
		:where(body > nav .shell-signin-panel :is(.shell-account-page, .shell-rename, .shell-account-security, .shell-signout, .shell-guest-signout)) { font: inherit; color: inherit; background: none;
		  border: 0; border-radius: var(--r-md, 8px); cursor: pointer; text-align: start; text-decoration: none;
		  display: flex; flex-direction: row; align-items: center; justify-content: flex-start; gap: 12px; width: 100%;
		  min-height: 44px; padding: 0 10px; box-sizing: border-box; font-weight: 400; white-space: normal; }
		:where(body > nav .shell-signin-panel .shell-menu-icon) { flex: none; width: 18px; height: 18px; stroke-width: 1.8; }
		:where(body > nav .shell-signin-panel .shell-menu-label) { flex: 1; }
		:where(body > nav .shell-signin-panel .shell-account-security[hidden], body > nav .shell-account-badge[hidden]) { display: none; }
		:where(body > nav .shell-account-badge) { width: 8px; height: 8px; border-radius: 50%; background: var(--accent, currentColor); flex: none; }
		:where(body > nav .shell-signin-panel :is(.shell-account-page, .shell-rename, .shell-account-security, .shell-signout, .shell-guest-signout):hover) {
		  background: var(--surface-muted, color-mix(in srgb, currentColor 7%, transparent)); text-decoration: none; }
		:where(body > nav .shell-signin-panel .shell-signout) { margin-block-start: 6px; border-block-start: 1px solid var(--shell-rule); border-radius: 0 0 var(--r-md, 8px) var(--r-md, 8px); }
		/* Account & security: a modal over the page, a sheet from the bottom on a phone. */
		:where(dialog.shell-account-dialog) { box-sizing: border-box; width: min(30rem, calc(100vw - 2 * var(--sp-md, 16px)));
		  max-width: calc(100vw - 2 * var(--sp-md, 16px)); max-height: min(90svh, 48rem); overflow: auto;
		  padding: var(--sp-lg, 24px); margin: auto; border: 1px solid var(--shell-rule); border-radius: var(--r-lg, 16px);
		  background: var(--shell-panel-bg, var(--surface, var(--shell-bg))); color: var(--primary, var(--shell-fg));
		  box-shadow: 0 24px 64px color-mix(in srgb, var(--shell-fg) 22%, transparent), 0 2px 6px color-mix(in srgb, var(--shell-fg) 8%, transparent); font: inherit; }
		:where(dialog.shell-account-dialog[open]) { display: flex; flex-direction: column; gap: var(--sp-lg, 24px); }
		:where(dialog.shell-account-dialog::backdrop) { background: color-mix(in srgb, var(--shell-fg, CanvasText) 42%, transparent); }
		:where(dialog.shell-account-dialog .shell-sr) { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
		:where(dialog.shell-account-dialog svg) { flex: none; fill: none; stroke: currentColor; }
		:where(dialog.shell-account-dialog .shell-dialog-head) { display: flex; align-items: flex-start; gap: 14px; }
		:where(dialog.shell-account-dialog .shell-dialog-badge) { flex: none; width: 44px; height: 44px; border-radius: 12px; display: grid; place-items: center;
		  color: var(--accent, currentColor); background: color-mix(in srgb, var(--accent, currentColor) 12%, transparent); }
		:where(dialog.shell-account-dialog .shell-dialog-badge svg) { width: 22px; height: 22px; stroke-width: 1.8; }
		:where(dialog.shell-account-dialog .shell-dialog-titles) { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 2px; }
		:where(dialog.shell-account-dialog :is(.shell-dialog-title, .shell-delete-title)) { margin: 0; font-family: var(--shell-heading-font, ui-serif, Georgia, serif);
		  font-size: 1.375rem; font-weight: 600; line-height: 1.2; }
		:where(dialog.shell-account-dialog .shell-dialog-who) { margin: 0; font-size: 0.875rem; color: var(--secondary, inherit); overflow-wrap: anywhere; }
		:where(dialog.shell-account-dialog .shell-dialog-who strong) { color: var(--primary, inherit); font-weight: 600; }
		:where(dialog.shell-account-dialog :is(.shell-signin-close, .shell-delete-back)) { flex: none; width: 44px; height: 44px; padding: 0; display: grid; place-items: center;
		  font: inherit; color: var(--secondary, inherit); background: none; border: 0; border-radius: 10px; cursor: pointer; }
		:where(dialog.shell-account-dialog .shell-signin-close) { margin-block-start: -6px; margin-inline-end: -8px; }
		:where(dialog.shell-account-dialog .shell-delete-back) { margin-block-start: -6px; margin-inline-start: -8px; }
		:where(dialog.shell-account-dialog :is(.shell-signin-close, .shell-delete-back) svg) { width: 20px; height: 20px; stroke-width: 2; }
		:where(dialog.shell-account-dialog :is(.shell-signin-close, .shell-delete-back):hover) { color: var(--primary, inherit); background: var(--surface-muted, color-mix(in srgb, currentColor 7%, transparent)); }
		/* Ways to sign in: one bordered list, the ways to add beneath it, then the recovery codes. */
		:where(dialog.shell-account-dialog .shell-ways) { display: flex; flex-direction: column; gap: 10px; }
		:where(dialog.shell-account-dialog :is(.shell-ways-title, .shell-recovery-codes-title)) { margin: 0; font-size: 0.75rem; font-weight: 600;
		  letter-spacing: 0.06em; text-transform: uppercase; color: var(--secondary, inherit); }
		:where(dialog.shell-account-dialog .shell-recovery) { display: grid; grid-template-columns: 20px minmax(0, 1fr); gap: 12px; padding: var(--sp-md, 16px); margin-block-end: 14px;
		  border-radius: 12px; border: 1px solid color-mix(in srgb, var(--accent, currentColor) 35%, transparent);
		  background: color-mix(in srgb, var(--accent, currentColor) 8%, var(--surface, transparent));
		  color: color-mix(in srgb, var(--accent, currentColor) 72%, var(--primary, currentColor)); }
		:where(dialog.shell-account-dialog .shell-recovery-icon) { width: 20px; height: 20px; margin-block-start: 2px; stroke-width: 2; color: var(--accent, currentColor); }
		:where(dialog.shell-account-dialog .shell-recovery-text) { display: flex; flex-direction: column; gap: 4px; font-size: 0.875rem; line-height: 1.5; }
		:where(dialog.shell-account-dialog .shell-recovery-text strong) { font-size: 0.9375rem; font-weight: 600; line-height: 1.3; }
		:where(dialog.shell-account-dialog .shell-recovery-actions) { grid-column: 2; display: flex; flex-wrap: wrap; gap: 8px; }
		:where(dialog.shell-account-dialog :is(.shell-recovery-add, .shell-later)) { font: inherit; font-size: 0.875rem; min-height: 40px; padding: 0 16px;
		  border: 0; border-radius: 10px; cursor: pointer; box-sizing: border-box; }
		:where(dialog.shell-account-dialog .shell-recovery-add) { font-weight: 600; color: var(--surface, Canvas); background: var(--primary, CanvasText); }
		:where(dialog.shell-account-dialog .shell-later) { font-weight: 500; color: inherit; background: none; }
		:where(dialog.shell-account-dialog .shell-later:hover) { background: color-mix(in srgb, currentColor 8%, transparent); }
		:where(dialog.shell-account-dialog .shell-pending-recovery) { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 12px;
		  padding: 12px 14px; border-radius: 12px; background: var(--surface-muted, color-mix(in srgb, currentColor 6%, transparent)); font-size: 0.875rem; }
		:where(dialog.shell-account-dialog .shell-way-list) { list-style: none; margin: 0; padding: 0; border: 1px solid var(--shell-rule); border-radius: 12px; overflow: hidden; }
		:where(dialog.shell-account-dialog .shell-way-list:empty) { display: none; }
		:where(dialog.shell-account-dialog .shell-way) { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 12px 14px; min-height: 44px; }
		:where(dialog.shell-account-dialog .shell-way + .shell-way) { border-block-start: 1px solid var(--shell-rule); }
		:where(dialog.shell-account-dialog .shell-way-icon) { flex: none; width: 36px; height: 36px; border-radius: 10px; display: grid; place-items: center;
		  background: var(--surface-muted, color-mix(in srgb, currentColor 6%, transparent)); font-weight: 700; }
		:where(dialog.shell-account-dialog .shell-way-icon svg) { width: 18px; height: 18px; stroke-width: 1.8; }
		:where(dialog.shell-account-dialog .shell-way-text) { flex: 1 1 9rem; min-width: 0; display: flex; flex-direction: column; }
		/* Too narrow for the way and its pill and actions on one line, those wrap under it, kept to the end. */
		:where(dialog.shell-account-dialog .shell-way-text + *) { margin-inline-start: auto; }
		:where(dialog.shell-account-dialog .shell-way-name) { font-size: 0.9375rem; font-weight: 600; }
		:where(dialog.shell-account-dialog .shell-way-detail) { font-size: 0.8125rem; color: var(--secondary, inherit); white-space: normal; overflow-wrap: anywhere; }
		:where(dialog.shell-account-dialog .shell-way-detail:empty) { display: none; }
		:where(dialog.shell-account-dialog .shell-way-current) { flex: none; font-size: 0.75rem; font-weight: 600; padding: 4px 10px; border-radius: 999px;
		  color: var(--secondary, inherit); background: var(--surface-muted, color-mix(in srgb, currentColor 6%, transparent)); }
		:where(dialog.shell-account-dialog .shell-way-add) { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
		:where(dialog.shell-account-dialog .shell-way-add-title) { font-size: 0.8125rem; color: var(--secondary, inherit); margin-inline-end: 4px; }
		:where(dialog.shell-account-dialog :is(.shell-way-manage, .shell-way-remove, .shell-way-reauth, .shell-way-passkey, .shell-way-provider, .shell-recovery-start, .shell-recovery-cancel, .shell-recovery-codes-generate, .shell-recovery-codes-revoke, .shell-recovery-codes-copy, .shell-recovery-codes-download)) {
		  font: inherit; font-size: 0.875rem; font-weight: 500; color: var(--primary, inherit); text-decoration: none; cursor: pointer;
		  display: inline-flex; align-items: center; justify-content: center; gap: 6px; flex: none;
		  min-height: 36px; padding: 0 14px; border: 1px solid var(--shell-rule); border-radius: 10px; background: var(--surface, transparent); box-sizing: border-box; }
		:where(dialog.shell-account-dialog :is(.shell-way-passkey, .shell-way-provider)) { padding-inline-start: 10px; border-style: dashed;
		  border-color: color-mix(in srgb, var(--secondary, currentColor) 40%, var(--shell-rule)); }
		:where(dialog.shell-account-dialog :is(.shell-way-passkey, .shell-way-provider) svg) { width: 16px; height: 16px; stroke-width: 2; }
		:where(dialog.shell-account-dialog :is(.shell-way-manage, .shell-way-remove, .shell-way-reauth, .shell-way-passkey, .shell-way-provider, .shell-recovery-start, .shell-recovery-cancel, .shell-recovery-codes-generate, .shell-recovery-codes-revoke, .shell-recovery-codes-copy, .shell-recovery-codes-download):hover) {
		  background: var(--surface-muted, color-mix(in srgb, currentColor 7%, transparent)); text-decoration: none; }
		:where(dialog.shell-account-dialog :is(.shell-way-reauth, .shell-recovery-start)) { align-self: flex-start; }
		:where(dialog.shell-account-dialog .shell-ways-note) { margin: 0; font-size: 0.875rem; color: var(--secondary, inherit); }
		:where(dialog.shell-account-dialog .shell-recovery-codes) { display: flex; flex-direction: column; gap: 10px; margin-block-start: 14px; }
		:where(dialog.shell-account-dialog .shell-recovery-codes-row) { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 12px 14px; border-radius: 12px;
		  background: var(--surface-muted, color-mix(in srgb, currentColor 6%, transparent)); }
		:where(dialog.shell-account-dialog .shell-recovery-codes-text) { flex: 1 1 14rem; min-width: 0; display: flex; flex-direction: column; }
		:where(dialog.shell-account-dialog .shell-recovery-codes-status) { margin: 0; font-size: 0.9375rem; font-weight: 600; }
		:where(dialog.shell-account-dialog .shell-recovery-codes-about) { font-size: 0.8125rem; color: var(--secondary, inherit); }
		:where(dialog.shell-account-dialog .shell-recovery-codes-actions) { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
		:where(dialog.shell-account-dialog .shell-recovery-codes-revealed) { display: flex; flex-direction: column; align-items: flex-start; gap: var(--sp-sm, 8px); }
		:where(dialog.shell-account-dialog .shell-recovery-codes-hint) { margin: 0; font-size: 0.875rem; }
		:where(dialog.shell-account-dialog .shell-recovery-codes-list) { list-style: none; margin: 0; padding: 0; width: 100%;
		  display: grid; grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr)); gap: 6px; }
		:where(dialog.shell-account-dialog .shell-recovery-codes-list code) { display: block; padding: 6px 10px; border-radius: var(--r-sm, 6px);
		  background: var(--surface-muted, color-mix(in srgb, currentColor 6%, transparent)); font-size: 0.9em; text-align: center; }
		/* Deleting: one quiet row, whose first press asks in the dialog's place. */
		:where(dialog.shell-account-dialog .shell-danger-zone) { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
		  padding-block-start: var(--sp-md, 16px); border-block-start: 1px solid var(--shell-rule); }
		:where(dialog.shell-account-dialog .shell-danger-about) { flex: 1; min-width: 12rem; display: flex; flex-direction: column; }
		:where(dialog.shell-account-dialog .shell-danger-about strong) { font-size: 0.875rem; font-weight: 600; }
		:where(dialog.shell-account-dialog .shell-danger-about span) { font-size: 0.8125rem; color: var(--secondary, inherit); }
		:where(dialog.shell-account-dialog .shell-delete-step) { display: none; }
		:where(dialog.shell-account-dialog .shell-danger-actions) { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 10px; }
		:where(dialog.shell-account-dialog :is(.shell-delete, .shell-delete-cancel)) { font: inherit; font-size: 0.875rem; cursor: pointer; box-sizing: border-box;
		  min-height: 36px; padding: 0 14px; border-radius: 10px; background: var(--surface, transparent); }
		:where(dialog.shell-account-dialog .shell-delete) { font-weight: 600; color: var(--danger, currentColor); border: 1px solid color-mix(in srgb, var(--danger, currentColor) 35%, transparent); }
		:where(dialog.shell-account-dialog .shell-delete:hover) { background: color-mix(in srgb, var(--danger, currentColor) 8%, var(--surface, transparent)); }
		:where(dialog.shell-account-dialog .shell-delete-cancel) { font-weight: 500; color: var(--primary, inherit); border: 1px solid var(--shell-rule); }
		:where(dialog.shell-account-dialog .shell-delete-cancel:hover) { background: var(--surface-muted, color-mix(in srgb, currentColor 7%, transparent)); }
		:where(dialog.shell-account-dialog .shell-delete:not([data-confirm]) .shell-delete-confirm, dialog.shell-account-dialog .shell-delete[data-confirm] .shell-delete-ask) { display: none; }
		:where(dialog.shell-account-dialog:has(.shell-delete[data-confirm]) :is(.shell-dialog-head, .shell-ways, .shell-danger-about)) { display: none; }
		:where(dialog.shell-account-dialog:has(.shell-delete[data-confirm]) .shell-danger-zone) { flex-direction: column; align-items: stretch; gap: 20px; padding: 0; border: 0; }
		:where(dialog.shell-account-dialog:has(.shell-delete[data-confirm]) .shell-delete-step) { display: flex; align-items: flex-start; gap: 14px; }
		:where(dialog.shell-account-dialog .shell-delete-question) { display: flex; flex-direction: column; gap: 6px; }
		:where(dialog.shell-account-dialog .shell-delete-body) { margin: 0; font-size: 0.9375rem; line-height: 1.5; color: var(--secondary, inherit); }
		:where(dialog.shell-account-dialog .shell-delete[data-confirm]) { order: 2; color: var(--surface, Canvas); background: var(--danger, CanvasText); border-color: transparent; }
		:where(dialog.shell-account-dialog .shell-delete[data-confirm]:hover) { background: color-mix(in srgb, var(--danger, CanvasText) 88%, var(--primary, CanvasText)); }
		:where(dialog.shell-account-dialog .shell-delete-cancel) { order: 1; }
		:where(dialog.shell-account-dialog:has(.shell-delete[data-confirm]) :is(.shell-delete, .shell-delete-cancel)) { min-height: 44px; padding: 0 18px; font-size: 0.9375rem; }
		:where(dialog.shell-account-dialog :is(button, a):focus-visible) { outline: 3px solid var(--accent, currentColor); outline-offset: 2px; }
		@media (max-width: 639.98px) {
		  :where(dialog.shell-account-dialog) { width: 100%; max-width: 100%; max-height: 92svh; margin: auto 0 0;
		    padding: 10px 20px calc(28px + env(safe-area-inset-bottom, 0px)); border-width: 1px 0 0; border-radius: 20px 20px 0 0;
		    box-shadow: 0 -12px 40px color-mix(in srgb, var(--shell-fg) 18%, transparent); }
		  :where(dialog.shell-account-dialog[open]) { gap: 22px; }
		  :where(dialog.shell-account-dialog[open])::before { content: ""; flex: none; align-self: center; width: 40px; height: 4px; border-radius: 2px;
		    background: var(--shell-rule); margin-block-end: -12px; }
		  :where(dialog.shell-account-dialog .shell-dialog-head) { align-items: center; gap: 12px; }
		  :where(dialog.shell-account-dialog .shell-dialog-badge) { width: 40px; height: 40px; }
		  :where(dialog.shell-account-dialog .shell-dialog-badge svg) { width: 20px; height: 20px; }
		  :where(dialog.shell-account-dialog :is(.shell-dialog-title, .shell-delete-title)) { font-size: 1.25rem; }
		  :where(dialog.shell-account-dialog .shell-signin-close) { margin-block-start: 0; }
		  :where(dialog.shell-account-dialog :is(.shell-way-manage, .shell-way-remove, .shell-way-reauth, .shell-way-passkey, .shell-way-provider, .shell-recovery-start, .shell-recovery-cancel, .shell-recovery-codes-generate, .shell-recovery-codes-revoke, .shell-recovery-codes-copy, .shell-recovery-codes-download, .shell-recovery-add, .shell-later, .shell-delete, .shell-delete-cancel)) { min-height: 44px; }
		  :where(dialog.shell-account-dialog .shell-way-add) { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
		  :where(dialog.shell-account-dialog .shell-way-add-title) { grid-column: 1 / -1; }
		  :where(dialog.shell-account-dialog .shell-recovery-codes-row) { flex-direction: column; align-items: stretch; }
		  :where(dialog.shell-account-dialog .shell-recovery-codes-text) { flex: none; }
		  :where(dialog.shell-account-dialog .shell-recovery-codes-actions > *) { flex: 1; }
		  :where(dialog.shell-account-dialog .shell-danger-zone) { flex-direction: column; align-items: stretch; }
		  :where(dialog.shell-account-dialog .shell-danger-actions > *) { flex: 1; }
		}
		:where(:is(body > nav, dialog.shell-account-dialog) [hidden]) { display: none; }
		/* Asking a name in place of the ways in, and renaming in place of the chip. */
		:where(body > nav .shell-name-form) { display: flex; flex-direction: column; gap: var(--sp-sm, 10px); }
		:where(body > nav .shell-name-back) { font: inherit; color: inherit; background: none; border: 0; cursor: pointer;
		  width: 32px; height: 32px; margin-block: -6px; padding: 0; display: grid; place-items: center; border-radius: var(--r-md, 8px); }
		:where(body > nav .shell-back-icon) { width: 16px; height: 16px; }
		:where(body > nav .shell-name-label) { font-size: 1.05em; font-weight: 700; }
		:where(body > nav :is(.shell-name-form, .shell-rename-form) input) { font: inherit; color: inherit; min-width: 0; box-sizing: border-box; }
		:where(body > nav .shell-name-form input) { min-height: 44px; padding: 8px 12px; border: 2px solid var(--shell-fg);
		  border-radius: var(--r-md, 10px); background: var(--shell-bg); }
		:where(body > nav .shell-name-continue) { display: flex; align-items: center; justify-content: center; gap: 10px;
		  min-height: 48px; border: 0; border-radius: var(--r-md, 12px); font: inherit; font-weight: 700; cursor: pointer;
		  background: var(--shell-fg); color: var(--shell-bg); }
		:where(body > nav .shell-rename-form) { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; max-width: 100%;
		  min-height: 44px; padding: 4px 4px 4px 12px; box-sizing: border-box; border: 2px solid var(--shell-fg); border-radius: 999px; }
		:where(body > nav .shell-rename-form input) { flex: 0 1 12ch; width: 12ch; border: 0; padding: 0; background: transparent; font-weight: 700; }
		:where(body > nav .shell-rename-label) { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
		:where(body > nav .shell-rename-save) { flex: none; width: 32px; height: 32px; border: 0; border-radius: 50%; cursor: pointer;
		  display: grid; place-items: center; background: var(--shell-fg); color: var(--shell-bg); }
		:where(body > nav .shell-rename-save svg) { width: 16px; height: 16px; }
		:where(body > nav .shell-rename-form .shell-auth-error) { flex: 1 0 100%; font-size: var(--type-caption, 0.875rem); }
		:where(body > nav .shell-signin-panel) { position: absolute; z-index: 20;
		  inset-block-start: calc(100% + var(--sp-sm, 8px)); inset-inline-end: 0;
		  width: min(22rem, calc(100vw - 2 * var(--sp-md, 16px))); box-sizing: border-box;
		  display: flex; flex-direction: column; gap: 10px; padding: var(--sp-md, 16px);
		  background: var(--shell-panel-bg, var(--shell-bg)); color: var(--shell-fg);
		  border: 1px solid var(--shell-rule); border-radius: var(--r-lg, 16px);
		  box-shadow: 0 8px 24px color-mix(in srgb, var(--shell-fg) 12%, transparent);
		  font-size: var(--type-body, 1rem); font-weight: 400; white-space: normal; text-align: start; }
		\([if E._signinAbove != "" {"""
			@media \(E._signinAbove) {
			  :where(body > nav .shell-signin-panel) { inset-block: auto calc(100% + var(--sp-sm, 8px)); }
			}
			"""}, ""][0])
		\([if E._design.shell.nav == "sidebar" {"""
			@media (min-width: 860px) {
			  :where(body > nav .shell-signin-panel) { inset-inline: 0; width: auto; }
			}
			"""}, ""][0])
		@media not all and (min-width: 640px) {
		  :where(body > nav:has(.shell-signin-panel:not([hidden]))) { flex-wrap: wrap; overflow-x: visible; }
		  :where(body > nav .shell-me:has(> .shell-signin-panel:not([hidden]))) { flex: 1 0 100%; flex-wrap: wrap; justify-content: flex-end;
		    margin-inline-start: 0; padding-inline-start: 0; border-inline-start: 0; }
		  :where(body > nav .shell-signin-panel) { position: static; flex: 1 0 100%; width: 100%; order: \(E._signinPhoneOrder); box-shadow: none; }
		}
		/* A person's popover is a menu, its entries carrying their own padding;
		   on a phone it opens in the strip, whose keyline keeps the panel's. */
		:where(body > nav .shell-signin-panel.shell-account) { gap: 2px; }
		@media (min-width: 640px) {
		  :where(body > nav .shell-signin-panel.shell-account) { padding: 6px; }
		}
		:where(body > nav .shell-signin-head) { display: flex; align-items: center; justify-content: space-between; gap: var(--sp-sm, 8px); }
		:where(body > nav .shell-signin-title) { font-size: 1.05em; font-weight: 700; }
		:where(body > nav .shell-signin.shell-guest ~ .shell-signin-panel .shell-signin-title) { font-size: var(--type-caption, 0.875rem);
		  font-weight: 600; color: var(--shell-guest, light-dark(#b45309, #f59e0b)); }
		:where(body > nav .shell-signin-close) { font: inherit; color: inherit; background: none; border: 0; cursor: pointer;
		  width: 32px; height: 32px; margin: -6px; display: grid; place-items: center; border-radius: var(--r-md, 8px); }
		:where(body > nav .shell-signin-close:hover) { background: color-mix(in srgb, currentColor 7%, transparent); }
		:where(body > nav .shell-close-icon) { width: 16px; height: 16px; }
		:where(body > nav .shell-signin-with) { margin: 0; font-size: var(--type-caption, 0.875rem); font-weight: 600; opacity: 0.8; }
		:where(body > nav .shell-signin-ways) { display: flex; flex-direction: column; gap: var(--sp-sm, 8px); }
		:where(body > nav .shell-signin-ways :is(.shell-provider, .shell-passkey)) { display: flex; align-items: center; justify-content: flex-start; gap: 10px;
		  width: 100%; min-height: 48px; box-sizing: border-box; padding: 0 var(--sp-md, 16px);
		  border-radius: var(--r-md, 12px); font: inherit; font-weight: 700; white-space: nowrap; cursor: pointer; text-decoration: none; }
		:where(body > nav .shell-signin-ways .shell-provider) { background: transparent; color: inherit; border: 1px solid var(--shell-rule); }
		/* A credential provider overlays its invisible FedCM frame over the styled link/button
		   so the UI never flips while keeping FedCM user activation inside the auth service's frame. */
		:where(.shell-provider-wrap) { position: relative; display: block; width: 100%; }
		:where(.shell-way-add .shell-provider-wrap) { width: auto; }
		:where(.shell-provider-active) { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; opacity: 0; }
		:where(.shell-provider-active[data-pending]) { pointer-events: none; }
		:where(body > nav .shell-signin-ways .shell-provider-wrap:hover .shell-provider) { background: color-mix(in srgb, currentColor 6%, transparent); }
		:where(body > nav .shell-signin-ways .shell-provider-wrap:focus-within .shell-provider) { outline: 2px solid var(--accent, currentColor); outline-offset: 2px; }
		/* Its prompt the browser draws (FedCM): the page asking takes no room. */
		:where(body > .shell-provider-prompt) { position: fixed; width: 0; height: 0; border: 0; }
		:where(body > nav .shell-signin-ways .shell-provider:hover) { background: color-mix(in srgb, currentColor 6%, transparent); text-decoration: none; }
		:where(body > nav .shell-more-icon) { flex: none; width: 20px; height: 20px; }
		:where(body > nav .shell-provider-mark) { width: 20px; height: 20px; box-sizing: border-box; border-radius: 50%; display: grid; place-items: center;
		  border: 1.8px solid currentColor; font-size: 0.7em; font-weight: 800; line-height: 1; }
		:where(body > nav .shell-signin-ways .shell-passkey) { background: transparent; color: inherit; border: 1px solid var(--shell-rule); }
		:where(body > nav .shell-signin-ways .shell-passkey:hover) { background: color-mix(in srgb, currentColor 6%, transparent); }
		:where(body > nav .shell-device-icon) { width: 20px; height: 20px; }
		:where(body > nav .shell-signin-panel .shell-guest-signout) { border-block-start: 1px solid var(--shell-rule); border-radius: 0;
		  margin-block-start: 4px; opacity: 0.8; }
		:where(body > nav .shell-auth-feedback) { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-sm, 8px);
		  font-size: var(--type-caption, 0.875rem); }
		:where(body > nav .shell-auth-error) { margin: 0; }
		:where(.shell-auth-open-tab) { color: inherit; font-weight: 600; text-decoration: underline; text-underline-offset: 2px; }
		:where(body > nav .shell-signin-panel .shell-auth-error) { flex: 1 0 100%; }
		:where(body > nav .shell-auth-taken) { margin: 0; flex: 1 0 100%; font-size: var(--type-body, 1rem); font-weight: 700; overflow-wrap: anywhere; }
		:where(body > nav .shell-signin-panel .shell-auth-choice) { flex: 1 0 100%; min-height: 44px; padding: 0 var(--sp-sm, 8px);
		  border-radius: var(--r-md, 12px); font: inherit; font-weight: 700; cursor: pointer;
		  background: transparent; color: inherit; border: 1px solid var(--shell-rule); }
		:where(body > nav .shell-signin-panel .shell-auth-choice[data-auth-choice="switch"]) { background: var(--shell-fg); color: var(--shell-bg); border: 0; }
		/* Passkey: a row of faces, the most recent first and as many as fit,
		   then one field holding the browser's passkey autofill, with → to
		   make a passkey under the name typed in it. */
		:where(body > nav .shell-accounts) { display: flex; flex-direction: column; gap: var(--sp-sm, 8px); }
		:where(body > nav .shell-accounts-head) { display: flex; align-items: center; gap: 4px; }
		:where(body > nav .shell-accounts-back) { font: inherit; color: inherit; background: none; border: 0; cursor: pointer;
		  width: 32px; height: 32px; margin-block: -6px; padding: 0; display: grid; place-items: center; border-radius: var(--r-md, 8px); }
		:where(body > nav .shell-accounts-title) { font-size: var(--type-caption, 0.875rem); font-weight: 600; opacity: 0.8; }
		:where(body > nav .shell-faces) { display: flex; gap: 6px; overflow: hidden; padding: 10px 4px 4px; margin: -4px; }
		:where(body > nav .shell-face) { position: relative; flex: none; width: 48px; }
		:where(body > nav .shell-face[hidden]) { display: none; }
		:where(body > nav .shell-face-pick) { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer;
		  width: 48px; display: flex; flex-direction: column; align-items: center; gap: 4px; border-radius: var(--r-md, 10px); }
		:where(body > nav .shell-face-pick:focus-visible) { outline-offset: 2px; }
		:where(body > nav .shell-face-mark) { width: 40px; height: 40px; box-sizing: border-box;
		  border-radius: 50%; display: grid; place-items: center; font-weight: 800;
		  background: color-mix(in srgb, hsl(var(--shell-face-hue, 30) 62% 48%) 22%, transparent); border: 1px solid color-mix(in srgb, hsl(var(--shell-face-hue, 30) 62% 48%) 45%, transparent);
		  color: light-dark(hsl(var(--shell-face-hue, 30) 60% 32%), hsl(var(--shell-face-hue, 30) 75% 74%)); }
		:where(body > nav .shell-face-pick:hover .shell-face-mark) { background: color-mix(in srgb, hsl(var(--shell-face-hue, 30) 62% 48%) 34%, transparent); }
		:where(body > nav .shell-face-name) { max-width: 48px; font-size: 0.75em; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
		:where(body > nav .shell-face-forget) { position: absolute; inset-block-start: -3px; inset-inline-end: 2px; width: 18px; height: 18px; padding: 0;
		  display: grid; place-items: center; border-radius: 50%; border: 1px solid var(--shell-rule); background: var(--shell-bg);
		  color: color-mix(in srgb, currentColor 60%, transparent); cursor: pointer; }
		:where(body > nav .shell-face-forget:hover) { color: inherit; }
		:where(body > nav .shell-face-forget svg) { width: 7px; height: 7px; }
		:where(body > nav .shell-passkey-form) { display: flex; flex-wrap: wrap; gap: 6px; }
		:where(body > nav .shell-passkey-form input) { flex: 1 1 0; min-width: 0; min-height: 48px; box-sizing: border-box; padding: 0 12px;
		  font: inherit; color: inherit; border: 1px solid var(--shell-rule); border-radius: var(--r-md, 10px); background: var(--shell-bg); }
		:where(body > nav .shell-passkey-go) { flex: none; width: 48px; min-height: 48px; border: 0; border-radius: var(--r-md, 10px); cursor: pointer;
		  display: grid; place-items: center; background: var(--shell-fg); color: var(--shell-bg); }
		:where(body > nav .shell-passkey-go svg) { width: 18px; height: 18px; }
		:where(body > nav .shell-passkey-form .shell-auth-error) { flex: 1 0 100%; font-size: var(--type-caption, 0.875rem); }
		:where(body > nav :is(.shell-passkey-icon, .shell-guest-icon)) { width: 20px; height: 20px; }
		:where(body > nav .shell-avatar .shell-guest-icon) { width: 14px; height: 14px; }
		"""
	_designCss: """

		\(E._scaleCss)

		/* Design system values, from DESIGN.md's frontmatter, which the program
		   reads as its design block: the roles #Design publishes and the palette
		   the app authors, each colour carrying both appearances. A screen that
		   redeclares one of these has forked the system — the shared layer is the
		   only declaration. */
		:root {
		\(strings.Join(list.Concat([
			// One declaration per colour, both appearances inside it. The dark
			// palette is not a second :root to keep in step — it is the other
			// half of this value, resolved against whatever colour-scheme is in
			// force at the point of use.
			[for k, v in E._design.colors {"  --\(k): light-dark(\(v), \(E._design.dark[k]));"}],
			[for k, v in E._design.rounded {"  --r-\(k): \(v);"}],
			[for k, v in E._design.spacing {"  --sp-\(k): \(v);"}],
			[for k, v in E._design.motion {"  --motion-\(k): \(v);"}],
			[for k, v in E._design.control {"  --control-\(k): \(v);"}],
			[for k, v in E._design.measures {"  --measure-\(k): \(v);"}],
			[for k, v in E._design.type {"  --type-\(k): \(v);"}],
			[for k, v in E._design.component {"  --c-\(k): \(v);"}],
			[
				"  --shell-bg: var(--\(E._design.shell.bg));",
				"  --shell-fg: var(--\(E._design.shell.fg));",
				"  --shell-rule: var(--\(E._design.shell.rule));",
				"  color-scheme: light dark;",
			],
		]), "\n"))
		}
		/* The storybook stamps -dark frames as data-state values. colour-scheme
		   is inherited and light-dark() reads it at the point of use, so
		   flipping it on the frame resolves every token inside to its twin —
		   both appearances reviewable on one device, with no second palette to
		   drift from this one. */
		.screen[data-state$="-dark"] {
		  color-scheme: dark;
		}

		/* The terminal's chrome, styled here because the terminal ships no
		   style: its markup carries stable classes and attributes, and this
		   emission — program-owned, design-derived, app-overridable — is the
		   only stylesheet they have. Aesthetic values stay behind --shell-*
		   variables so an app can retheme without repeating structure. */
		/* The scrollbar's room is kept whether or not the page overflows: a
		   screen swapping in is as short as its loading state until its data
		   lands, and with a classic scrollbar the whole page would jump
		   sideways and back on every navigation. */
		html { scrollbar-gutter: stable; }
		body { margin: 0; font: var(--shell-font, 1rem/1.5 system-ui, sans-serif);
		  background: var(--shell-bg); color: var(--shell-fg); }
		:where(body > nav a) { color: inherit; text-decoration: none; }
		:where(body > nav a:hover) { text-decoration: var(--shell-nav-hover, underline); }
		:where(body > nav .shell-nav-icon) { flex: none; width: var(--shell-nav-icon-size, 1.125em); height: var(--shell-nav-icon-size, 1.125em); display: block; }
		:where(body > nav > a[data-display="icon-only"]) { min-width: var(--control-h-sm, 32px); min-height: var(--control-h-sm, 32px); }
		:where(body > nav > a[data-display="icon-only"] > .shell-nav-label) {
		  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
		  overflow: hidden; clip-path: inset(50%); white-space: nowrap; border: 0; }
		/* De-emphasis comes from weight alone: layered opacity on --shell-fg
		   lands below 4.5:1 contrast on both themes' nav ground. */
		/* A short word is still a target: "sair" sets 23px of text, under the
		   24px minimum a finger needs, so the box keeps the floor the label
		   does not. */
		:where(body > nav :is(.shell-signout, .shell-signin, .shell-person, .shell-passkey, .shell-auth-choice, .shell-provider)) { font: inherit; font-weight: 400;
		  color: inherit; background: none; border: 0; padding: 0; cursor: pointer;
		  flex: none; white-space: nowrap;
		  display: inline-flex; align-items: center; justify-content: center;
		  min-height: 24px; min-width: 24px; }
		\(E._navCss)
		\(E._signinCss)\(E._consentCss)
		:where(body > nav > a[data-display="icon-only"]) { padding-inline: var(--shell-nav-icon-pad-x, 6px); justify-content: center; gap: 0; }
		:where(body > nav[hidden]) { display: none; }

		/* Not a preference to weigh against the design: durations collapse
		   and the interpreter's exit path, which waits on running animations,
		   finds none and removes immediately. */
		@media (prefers-reduced-motion: reduce) {
		  :root { --motion-fast: 0s; --motion-base: 0s; --motion-shift: 0px; }
		}

		/* Lifecycle slots the interpreter stamps at moments no screen can
		   observe. Keyframes, not transitions: screens style rows with
		   transition, and the cascade would hand them the whole shorthand.
		   These bindings are deliberately rebindable — a screen may point
		   them at its own keyframes; the interpreter waits on whatever
		   animations actually run. */
		@keyframes shell-item-enter {
		  from { opacity: 0; transform: translateY(var(--motion-shift)); }
		}
		@keyframes shell-item-exit {
		  to { opacity: 0; transform: scale(.98); }
		}
		[data-id][data-enter] { animation: shell-item-enter var(--motion-base) var(--motion-ease); }
		/* forwards holds the departed row invisible for the frames between
		   the animation ending and the interpreter removing the node. */
		[data-id][data-exit] { animation: shell-item-exit var(--motion-base) var(--motion-ease) forwards; }
		@keyframes shell-reveal {
		  from { opacity: 0; transform: translateY(calc(var(--motion-shift) * -1)); }
		}
		.empty, .invalid, .store-error {
		  animation: shell-reveal var(--motion-base) var(--motion-ease);
		}
		/* A screen arriving on the navigation stack; the one it replaces is
		   hidden at once — overlapping two live screens would need a stacking
		   layout the terminal does not own. */
		.shell-screen[data-entering] { opacity: 0; }

		/* The login ceremony — the one full surface the terminal renders,
		   on the same tokens as everything else. */
		body:has(.shell-login) { background: var(--login-surface, var(--surface)); }
		.shell-login {
		  box-sizing: border-box; min-height: 100svh; display: grid;
		  grid-template-columns: minmax(0, 1.2fr) minmax(280px, .8fr);
		  align-items: center; gap: clamp(48px, 8vw, 128px);
		  max-width: 1160px; margin: auto; padding: clamp(32px, 7vw, 96px);
		  color: var(--primary, var(--shell-fg));
		}
		.shell-login .login-intro { padding-block: 32px; }
		.shell-login .login-mark {
		  display: grid; place-items: center; width: 56px; height: 56px;
		  margin-block-end: 48px; color: var(--accent, var(--shell-fg));
		  border: 1px solid var(--shell-rule); border-radius: var(--r-md, 8px);
		  font: 400 32px/1 var(--shell-heading-font, ui-serif, Georgia, serif);
		}
		.shell-login h1 {
		  margin: 0; font-family: var(--shell-heading-font, ui-serif, Georgia, serif);
		  font-size: clamp(48px, 6.5vw, 88px); font-weight: 400; line-height: 1.05;
		  letter-spacing: -.055em; overflow-wrap: anywhere;
		}
		.shell-login .login-hint {
		  margin: 28px 0 0; max-width: 32ch; font-size: 1.125rem; line-height: 1.65;
		  color: var(--secondary, var(--shell-fg));
		}
		.shell-login form {
		  box-sizing: border-box; width: 100%; margin: 0; padding-block: 40px;
		  border-block: 1px solid var(--shell-rule);
		}
		.shell-login .shell-name-form { display: grid; gap: 12px; }
		.shell-login .shell-name-form svg { width: 20px; height: 20px; flex: none; }
		.shell-login .shell-name-form .shell-name-back { width: 44px; min-height: 44px; padding: 0; }
		.shell-login .shell-name-form input { box-sizing: border-box; width: 100%; min-height: 48px; padding: 8px 12px;
		  color: inherit; background: var(--surface); border: 1px solid var(--shell-rule); border-radius: var(--r-sm, 6px); font: inherit; }
		.shell-login .shell-name-continue { gap: 10px; background: var(--primary, var(--shell-fg)); color: var(--surface); }
		.shell-login form[hidden] { display: none; }
		.shell-login .login-actions { display: grid; gap: 12px; }
		.shell-login button, .shell-login .login-provider {
		  box-sizing: border-box; display: flex; align-items: center; justify-content: center;
		  width: 100%; min-height: 56px; padding: 14px 20px; font: inherit;
		  font-size: .9375rem; font-weight: 600; text-align: center; text-decoration: none;
		  line-height: 1.5; border: 1px solid var(--shell-rule); border-radius: var(--r-sm, 6px);
		  background: var(--surface); color: var(--primary, var(--shell-fg)); cursor: pointer;
		  transition: background 150ms ease, border-color 150ms ease, transform 150ms ease;
		}
		.shell-login .login-provider { background: var(--primary, var(--shell-fg)); color: var(--surface); border-color: transparent; }
		.shell-login :is(.login-provider, .shell-provider-wrap) ~ .login-passkey { background: var(--surface); color: var(--primary, var(--shell-fg)); border-color: var(--shell-rule); }
		.shell-login .login-passkey { background: var(--primary, var(--shell-fg)); color: var(--surface); border-color: transparent; }
		.shell-login .login-guest { margin-block-start: 12px; border-color: transparent; background: transparent; color: var(--secondary, var(--shell-fg)); font-weight: 400; }
		.shell-login button:hover, .shell-login .login-provider:hover { transform: translateY(-1px); }
		.shell-login .login-provider:hover { filter: brightness(1.15); }
		.shell-login .login-guest:hover { color: var(--primary, var(--shell-fg)); background: var(--surface-muted, var(--surface)); }
		.shell-login :is(button, a):focus-visible { outline: 3px solid var(--accent, var(--shell-fg)); outline-offset: 4px; }
		.shell-login .login-error { color: var(--danger); margin: 0 0 20px; font-size: .9375rem; }
		.shell-login .login-error .shell-auth-open-tab { display: inline-block; margin-block-start: 8px; }
		@media (max-width: 700px) {
		  .shell-login { grid-template-columns: minmax(0, 1fr); align-content: center; gap: 40px; padding: 48px 28px; }
		  .shell-login .login-intro { padding: 0; }
		  .shell-login .login-mark { margin-block-end: 32px; }
		  .shell-login h1 { font-size: clamp(48px, 13vw, 72px); }
		  .shell-login .login-hint { margin-block-start: 20px; font-size: 1rem; }
		  .shell-login form { padding-block: 28px; }
		}
		@media (prefers-reduced-motion: reduce) {
		  .shell-login button, .shell-login .login-provider { transition: none; }
		  .shell-login button:hover, .shell-login .login-provider:hover { transform: none; }
		}

		"""

	_appMigrations: E._model._appMigrations
	_readReach:     (#readReach & {code: E.code}).out
	_seedFile:      _appMigrations._seedFile

	_migrations: _appMigrations.list

	_accessed: _appMigrations.accessed
	_raw:      _appMigrations.raw
	_steps:    _appMigrations._steps
	// The auth plane switches on as one (#accessModel._authOn) — policies
	// without tokens (or vice versa) is not a supported state. The auth_uid() the
	// policies call is the database image's (mecha's tenancy floor).
	_authOn: E._model._authOn
	// The `service` role alone also stands where a schedule or an effect is
	// declared: the ticker writes its ticks as it, through crud, which mecha's
	// cluster has verify the token wherever something wakes (its _serviceToken).
	_serviceOn: E._model._serviceOn
	// The roles a token may name beside the cluster's own, in one order
	// (#TokenRole). They are crud's to switch to, so crud takes the keys of
	// the issuers a release trusts.
	_declaredRoles: E._model._declaredRoles
	_model:         #accessModel & {code: E.code}
	// The database access model (#access). A role no token names (electric) is
	// granted with its attributes, in 001; the request roles' grants are 002's.
	// `access` exposes it, only where there is a database, to tools outside
	// this package, which cannot see hidden fields.
	if E._serverOn {access: E._access}
	_access:              _model.out
	_checked:             E._model._checked
	_checkedServed:       [if E._checked if !E._serverOn {"provisioning: checked needs the app's database, and the app has no server tier"}, true][0] & true
	_declaredRolesServed: [if len(E._declaredRoles) > 0 if !E._serverOn {"tokenRoles: a token role is a role of the app's database, and the app has no server tier"}, true][0] & true

	// The cluster handed in must be the program's: #DefaultCluster derives
	// these from the code, and a cluster that disagrees conflicts here. They
	// are held beside the cluster: unified into it, mecha derives all of the
	// cluster a second time.
	_programCluster: {
		capabilities: E.cluster.capabilities & {
			issuers: len(E._declaredRoles) > 0
			auth:    E._authOn
			blobs:   E.code.capabilities.blobs
			server:  E._serverOn
			if E.code.capabilities.auth != _|_ if E.code.capabilities.auth.guests != _|_ if !E.code.capabilities.auth.guests {accountsOnly: true}
			if E.code.capabilities.auth != _|_ if E.code.capabilities.auth.admission != _|_ {admission: true}
			if E.code.capabilities.auth != _|_ if (E.code.capabilities.auth.admission & {guests: true}) != _|_ {admissionGuests: true}
			if E.code.capabilities.admin != _|_ {admin: (#adminPolicy & {code: E.code}).out}
			if E.code.capabilities.auth != _|_ if E.code.capabilities.auth.recovery != _|_ {
				recovery: {
					delaySeconds: (#recoveryDelaySeconds & {delay: E.code.capabilities.auth.recovery.delay}).out
					codes:        E.code.capabilities.auth.recovery.codes
				}
			}
			if E.code.capabilities.auth != _|_ if E.code.capabilities.auth.providers != _|_ {
				signIn: (#signIn & {auth: E.code.capabilities.auth}).out
			}
			if E.code.capabilities.ai != _|_ {
				ai: {for m in ["text", "image"] if E.code.capabilities.ai[m] != _|_ {(m): E.code.capabilities.ai[m]}}
			}
		}
		timers: E.cluster.state.timers & (#MachineTimers & {code: E.code}).out
	}
	_serverOn: E._model._serverOn
	// The derived effects whose handler is pronto's own (_frameworkHandlers).
	_frameworkEffects: {if E.code.meta.ads.buy.conversions != _|_ for n, t in _frameworkHandlers if E.code.state.effects[n] != _|_ {(n): t}}
	// The served route table, resolved once: .pronto/shell/ carries this, and the
	// Caddyfile's own matcher list is read out of the same addresses, so the
	// door and the router cannot disagree about what a route is.
	_shell:            (#shellConfig & {"code": E.code, migrations: E._migrations, floors: E.terminal.capabilities.floors, hatch: E.terminal.capabilities.hatch, presenter: E.terminal.capabilities.presenter, server: E._serverOn, native: E.code.capabilities.native}).out
	_shellIndex:       (#shellConfig & {"code": E.code, migrations: E._migrations, floors: E.terminal.capabilities.floors, hatch: E.terminal.capabilities.hatch, presenter: E.terminal.capabilities.presenter, server: E._serverOn, native: E.code.capabilities.native, includeRoutes: false, includeSchema: false, includeSeed: false, includeRouteOrder: true, includeSeedTables: true}).out
	_developmentShell: (#shellConfig & {"code": E.code, migrations: E._migrations, floors: E.terminal.capabilities.floors, hatch: E.terminal.capabilities.hatch, presenter: E.terminal.capabilities.presenter, server: E._serverOn, native: E.code.capabilities.native, development: true, adapters: [for p in E.terminal.surface.adapters {"/omnishell/components/\(p)"}], includeSeed: false, seedFiles: {if E._shell.seed != _|_ for t, _ in E._shell.seed {(t): "/shell/seed/\(t).jsonl"}}}).out
	// The locales in one order, so every artifact that lists them lists them the
	// same way and a regenerated file has no spurious diff.
	_locales: list.SortStrings([if E._shell.i18n != _|_ for tag, _ in E._shell.i18n.locales {tag}])
	// Every address a route answers at, flattened for the door's matcher list.
	_addressed: list.FlattenN([for r in E._shell.routes {E._spellings[r.screen]}], 1)
	// The locales a reader can be sent TO. The default is where they already
	// are, so it names no redirect — only the captures that mean "stay".
	_others: [for tag in E._locales if E._shell.i18n != _|_ if tag != E._shell.i18n.default {tag}]
	// Every declared tag, plus the bare language of each, which is the whole of
	// what negotiateLocale will look at: it tries the exact tag, then the first
	// declared tag sharing its language. Longest first, because Go's alternation
	// is leftmost-FIRST and `pt` would otherwise swallow `pt-BR`.
	_alternatives: list.Concat([(E._byLength & {of: E._localeOrder}).out, (E._byLength & {of: E._baseOrder}).out])
	// Down from the longest actually declared, rather than from a guessed
	// ceiling: a tag is a BCP 47 subtag chain with no length a compiler may
	// assume, and one left out of the alternation is a language the door
	// cannot see at all.
	_byLength: {
		let B = self
		of: [...string]
		out: [
			for n in list.Range(list.Max(list.Concat([[0], [for s in B.of {len(s)}]])), 0, -1)
			for s in B.of if len(s) == n {s},
		]
	}
	// Declaration order, not sorted: negotiateLocale resolves a bare language to
	// the FIRST declared tag carrying it, and shell.yaml's order is that one.
	_localeOrder: [if E._shell.i18n != _|_ for tag, _ in E._shell.i18n.locales {tag}]
	_baseOf:      {for tag in E._localeOrder {(tag): strings.Split(tag, "-")[0]}}
	// A language already spelled as a tag needs no second alternative.
	_baseOrder: [
		for i, tag in E._localeOrder
		let b = E._baseOf[tag]
		if b != tag
		if len([for j, o in E._localeOrder if j < i if E._baseOf[o] == b {o}]) == 0 {b},
	]
	// What a capture means. A bare language means the first declared tag that
	// carries it, which is what makes `pt-PT` read as `pt-BR`.
	_meansLocale: {
		for tag in E._localeOrder {(tag): tag}
		for b in E._baseOrder {(b): [for tag in E._localeOrder if E._baseOf[tag] == b {tag}][0]}
	}
	// An app whose every route is behind a session has nothing to offer a
	// crawler but its login wall, so it offers nothing and says so in robots.
	// A comprehension rather than `==`, which errors on a field an app without
	// an auth block never declares instead of reading as false.
	_public: [
		if E.code.capabilities.auth != _|_ if E.code.capabilities.auth.required {false},
		true,
	][0]
	// Whether a crawler is invited: an app can be open to people and still
	// hold nothing worth indexing (meta.crawlers).
	_crawled: E._public && E.code.meta.crawlers
	// The routes rendered on request (#Screen.ssr), each refused where a
	// document rendered for no one in particular could not show what the
	// route shows: an app behind a sign-in, a private route, or a route whose
	// top-level regions are all restricted. A mixed route with public access
	// renders its public regions and leaves restricted regions to their empty
	// slot until a session arrives.
	_onRequest: [
		for r in E._shell.routes if r.ssr == "ssr"
		let n = r.screen
		let s = E.code.surface.screens[n]
		let restricted = s._topRestricted
		let purelyRestricted = len(s._topLive) > 0 && len(restricted) == len(s._topLive) {
			[
				if !E._public {error("screen \(n) declares ssr: \"ssr\" in an app behind a sign-in; a document rendered per session is not built (plugins/pronto/PENDING.md#screens)")},
				if purelyRestricted {error("screen \(n) declares ssr: \"ssr\" over \(strings.Join(restricted, ", ")); a document rendered on request is rendered for no one in particular, and one rendered per session is not built (plugins/pronto/PENDING.md#screens)")},
				if s.access == "private" {error("screen \(n) is private and declares ssr: \"ssr\"; a document rendered on request is rendered for no one in particular")},
				n,
			][0]
		},
	]
	// A presenter's pinned scripts are fetched by the terminal against their
	// integrity, so the page connects to each file and to nothing else there.
	_resources: list.Concat([
		[if E.code.capabilities.resources != _|_ for _, r in E.code.capabilities.resources {kind: r.kind, source: r.source}],
		[for _, v in E.code.capabilities.vendored for u in v.scripts {kind: "connect", source: u}],
		[for k, sources in E._envelope.googleTag.sources for s in sources {kind: k, source: s}],
	])
	_resourceSources: {for r in _resources {(r.kind): (r.source): true}}
	// The entry document, the policy it carries as its meta.
	_entry: {
		_policy: string
		let _parts = strings.Split(E.terminal.surface.assets.html, "<link rel=\"icon\" href=\"data:,\">")
		_markerCheck: [if len(_parts) == 2 {true}, "omnishell html asset must contain exactly one <link rel=\"icon\" href=\"data:,\"> marker, found \(len(_parts)-1)"][0] & true
		format:       "text"
		_html:        _parts[0] + E._envelope.headLinks + _parts[1]
		// The meta travels in the release's hashed bytes, including offline
		// navigation, so changing resource authority changes its identity.
		_escaped: strings.Replace(strings.Replace(_policy, "&", "&amp;", -1), "\"", "&quot;", -1)
		_header: "<!-- @generated by pronto from plugins/omnishell/shell.html + program.cue — do not edit -->\n"
		text: _header + [if _policy != "" {
			strings.Replace(_html, "<head>", "<head>\n<meta http-equiv=\"Content-Security-Policy\" content=\"\(_escaped)\">", 1)
		}, _html][0]
	}
	// A door's: the terminal's with its realm frames under the door's own hosts.
	_doorFrames: (#doorFrames & {vendored: E.code.capabilities.vendored, app: E.code.meta.name}).out
	_doorPolicy: [if E._browserPolicy != "" {(#admitFrames & {policy: E._browserPolicy, frames: E._doorFrames}).out}, ""][0]
	_browserPolicy: [if E.terminal.surface.contentSecurityPolicy != _|_ {
		[if len(_resources) == 0 {E.terminal.surface.contentSecurityPolicy},
			if len(_resources) > 0 {strings.Join([for part in strings.Split(E.terminal.surface.contentSecurityPolicy, "; ") {
				let kind = strings.TrimSuffix(strings.Split(part, " ")[0], "-src")
				let sources = list.SortStrings([if _resourceSources[kind] != _|_ for src, _ in _resourceSources[kind] {src}])
				strings.Join(list.Concat([[part], sources]), " ")
			}], "; ")}][0]
	}, ""][0]
	// The ladder's pages run no app code and sit outside the terminal as they
	// sit outside the auth gate, so they answer with a policy of their own:
	// no Trusted Types, no eval, 'self' plus the pinned libraries below and
	// the one inline script brief.html carries, admitted by its hash.
	// brief.html is a fixed page: it fetches brief.md and renders it in the
	// browser with marked, pinned by Subresource Integrity against the file
	// the lock holds (deno.lock's marked@16.4.2) — the admission SPEC gives
	// ir.html's mermaid — so no app carries the library and a brief edited
	// by hand is current on reload.
	_ladderScripts: {
		"https://cdn.jsdelivr.net/npm/marked@16.4.2/lib/marked.umd.js": "sha384-SIgPzdreGEWG7eadwygSU+kb05fTwy7pw+JvOJ2VwHUqxs9fwzuRzHol8lzPDkRl"
	}
	_ladderPolicy: strings.Join([
		"default-src 'self'",
		"base-uri 'self'",
		"object-src 'none'",
		"script-src 'self' \(strings.Join(list.SortStrings([for u, _ in _ladderScripts {u}]), " ")) 'sha256-\(base64.Encode(null, sha256.Sum256(_briefScript)))'",
		"script-src-attr 'none'",
		"style-src 'self' 'unsafe-inline'",
		"img-src 'self' data: blob:",
		"font-src 'self' data:",
		"connect-src 'self'",
		"form-action 'self'",
		"frame-ancestors 'self'",
	], "; ")
	// SPEC's brief.md: the frontmatter is the harness and is dropped,
	// `![[path.md]]` inlines the fragment it names (served beside the brief,
	// or declared in meta.ladder), `[[Id]]` is the link to ir.html#Id, and the
	// first heading titles the page. A fetch that fails is shown, not hidden.
	_briefScript: #"""
		const article = document.getElementById("brief");
		const fail = (message) => { article.textContent = message; throw new Error(message); };
		const read = async (rel) => {
		  const r = await fetch(rel, { cache: "no-cache" });
		  if (!r.ok) fail(`${rel}: ${r.status} ${r.statusText}`);
		  return r.text();
		};
		const FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
		const TRANSCLUSION = /^!\[\[([^\]\n]+)\]\][ \t]*$/gm;
		const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
		async function transclude(source, stack) {
		  const parts = [];
		  let last = 0;
		  for (const m of source.matchAll(TRANSCLUSION)) {
		    const rel = m[1];
		    if (stack.includes(rel)) fail(`${rel}: transcludes itself through ${stack.join(" → ")}`);
		    parts.push(source.slice(last, m.index), await transclude((await read(rel)).replace(FRONTMATTER, ""), [...stack, rel]));
		    last = m.index + m[0].length;
		  }
		  parts.push(source.slice(last));
		  return parts.join("");
		}
		const parser = new marked.Marked({
		  extensions: [{
		    name: "wikilink",
		    level: "inline",
		    start: (src) => src.indexOf("[["),
		    tokenizer(src) {
		      const m = /^\[\[([^\]\n|]+)\]\]/.exec(src);
		      return m === null ? undefined : { type: "wikilink", raw: m[0], id: m[1] };
		    },
		    renderer: (token) => `<a href="ir.html#${escape(token.id)}">${escape(token.id)}</a>`,
		  }],
		});
		const prose = await transclude((await read("brief.md")).replace(FRONTMATTER, ""), ["brief.md"]);
		article.innerHTML = parser.parse(prose);
		const heading = article.querySelector("h1");
		if (heading !== null) document.title = heading.textContent;
		"""#
	_briefHtml: """
		<!-- @generated by pronto from brief.md — do not edit -->
		<!doctype html>
		<html>
		<head>
		<meta charset="utf-8">
		<meta name="viewport" content="width=device-width,initial-scale=1">
		<title>Brief</title>
		<style>
		  :root { color-scheme: light dark; --bg: #faf9f6; --ink: #202422; --muted: #565e59; --accent: #1d6a50; --line: #dedbd2; }
		  @media (prefers-color-scheme: dark) { :root { --bg: #16181a; --ink: #e6e4df; --muted: #a3a8a4; --accent: #7fd1b0; --line: #2d3134; } }
		  body { margin: 0; background: var(--bg); color: var(--ink); font: 17px/1.6 system-ui, sans-serif; }
		  main { max-width: 760px; margin: auto; padding: 48px 24px; }
		  nav { display: flex; gap: 16px; font-size: 12px; text-transform: uppercase; letter-spacing: .14em; font-weight: 700; margin-bottom: 32px; }
		  nav span { color: var(--accent); }
		  nav a { color: var(--muted); margin-left: auto; }
		  nav a + a { margin-left: 0; }
		  h1, h2, h3 { font-family: Georgia, serif; line-height: 1.15; margin: 1.2em 0 .4em; }
		  h1 { font-size: 40px; margin-top: 0; }
		  h2 { font-size: 26px; }
		  h3 { font-size: 19px; }
		  a { color: var(--accent); }
		  code { font-size: .92em; }
		  pre { overflow-x: auto; padding: 12px 16px; border: 1px solid var(--line); border-radius: 8px; }
		  img { max-width: 100%; height: auto; }
		  table { border-collapse: collapse; }
		  th, td { border-bottom: 1px solid var(--line); padding: 6px 12px; text-align: left; vertical-align: top; }
		  blockquote { margin: 0; padding-left: 16px; border-left: 3px solid var(--line); color: var(--muted); }
		  @media (max-width: 700px) { h1 { font-size: 30px; } }
		</style>
		\(strings.Join([for u, sri in _ladderScripts {"<script src=\"\(u)\" integrity=\"\(sri)\" crossorigin=\"anonymous\" defer></script>"}], "\n"))
		</head>
		<body>
		<main>
		<nav><span>Brief</span><a href="journal.html">Journal</a><a href="ir.html">IR</a></nav>
		<article id="brief"></article>
		</main>
		<script type="module">\(_briefScript)</script>
		</body>
		</html>

		"""
	_envelope: E.code._envelope
	_isScreenExcluded: {
		for r in E._shell.routes {
			let scr = E.code.surface.screens[r.screen]
			let route = [if scr != _|_ if scr.route != _|_ {scr.route}, (r.screen)][0]
			(r.screen): len([
				for ex in _envelope.sitemap.exclude
				if route == ex || (ex != "/" && strings.HasPrefix(route, strings.TrimSuffix(ex, "/")+"/")) {ex},
			]) > 0
		}
	}
	_sitemapRoutes: {
		for r in E._shell.routes {
			let scr = E.code.surface.screens[r.screen]
			let isRoot = (#address & {route: r}).out == "/"
			let hasReads = [if scr != _|_ if scr.reads != _|_ {len(scr.reads) > 0}, false][0]
			let isPrerender = [if scr != _|_ {scr.ssr == "ssg"}, false][0]
			let authoredPriority = [
				if scr != _|_ if scr.priority != _|_ {
					[
						if "\(scr.priority)" == "1" {"1.0"},
						if "\(scr.priority)" == "0" {"0.0"},
						"\(scr.priority)",
					][0]
				},
				"",
			][0]
			let inferredPriority = [if isRoot {"1.0"}, if hasReads {"0.8"}, "0.6"][0]
			let priority = [if authoredPriority != "" {authoredPriority}, inferredPriority][0]
			let authoredFreq = [if scr != _|_ if scr.changefreq != _|_ {scr.changefreq}, ""][0]
			let inferredFreq = [if isPrerender && !hasReads {"monthly"}, if isRoot || hasReads {"daily"}, "weekly"][0]
			let freq = [if authoredFreq != "" {authoredFreq}, inferredFreq][0]

			(r.screen): {
				"priority": priority
				"freq":     freq
			}
		}
	}
	// A crawler is offered the routes it can actually reach: a `:param` segment
	// holds a row id, and an address invented for one is a 404 or, worse,
	// somebody's row. Naming only the static routes is not a hedge — it is the
	// whole of what the app can promise exists without reading the database.
	// Every locale's spelling is asked, not only the default's: nothing makes a
	// route's params the same in each, which is why the prerender check walks
	// them one by one too.
	_crawlable: [
		if E._crawled && _envelope.sitemap.enabled for r in E._shell.routes
		if E.code.surface.screens[r.screen].access == "public"
		if !_isScreenExcluded[r.screen]
		if len([for a in E._spellings[r.screen] if strings.Contains(a, ":") {a}]) == 0 {r},
	]
	// Every address one route answers at, per route, so both the flat list the
	// door reads and the per-route grouping the sitemap needs come from one
	// composition.
	_spellings: {
		for r in E._shell.routes {
			(r.screen): list.FlattenN([
				if E._shell.i18n == _|_ {(#addresses & {pattern: (#address & {route: r}).out, entries: (#entriesOf & {route: r}).out}).out},
				if E._shell.i18n != _|_ for tag in E._locales {
					(#addresses & {pattern: (#address & {route: r, i18n: E._shell.i18n, "tag": tag}).out, entries: (#entriesOf & {route: r}).out}).out
				},
			], 1)
		}
	}

	// The handlers Pronto composes rather than copies: a Cortex state's child,
	// the app's module over the Mecha machine it reaches — run by the terminal
	// for a local child — and the declarations of every machine it may write to.
	_composedHandlers: {
		if E.code.state.cortex != _|_ for _, cortexMachine in E.code.state.cortex if cortexMachine.setup != _|_ for name, actor in cortexMachine.setup.actors if (actor.via == "session" || actor.via == "sync" || actor.via == "local") if actor.handler != _|_ {
			"shell/handlers/\(name).js": {
				machine:  {machine: E.code.state.mecha.reducers[actor.machine].reducer, rules: E.code.state.mecha.reducers[actor.machine].rules}
				local:    actor.via == "local"
				machines: {for n, h in E.code.state.mecha.reducers {(n): h.reducer}}
				src:      actor.handler
			}
		}
	}
	development: statics: [for path, _ in E._composedHandlers {file: path, target: "/srv/\(path)"}]
	// Boot code runs before any screen with the page's whole authority, and no
	// check reads what it does. The terminal's text is compared, not the `boot`
	// argument, so unifying the asset directly is held to the same declaration.
	_bootHatches: list.SortStrings([for hn, h in E.code.capabilities.hatches if h.kind == "boot" {hn}])
	_customBoot:  E.terminal.surface.assets.boot != omnishell.#Terminal.surface.assets.boot
	_bootRefusal: [
		if _customBoot if len(_bootHatches) == 0 {"the terminal boots the app's own code, which no hatch declares: remove it, or declare capabilities.hatches.<name>: {kind: \"boot\", note: \"<why no screen, handler or host-DOM hatch can do it>\"}"},
		if !_customBoot if len(_bootHatches) > 0 {"boot hatch \(_bootHatches[0]) is declared, but the terminal boots its own code"},
		if len(_bootHatches) > 1 {"one boot hatch declares the app's boot code, not \(len(_bootHatches)): \(strings.Join(_bootHatches, ", "))"},
		true,
	][0] & true
	files: [string]:      #File
	checkout: [string]:   #File
	files: {
		for _, h in E.code.capabilities.hatches if h.activepieces != _|_ {if h.activepieces._refusal {}}
		if E.code._timerRefusal {}
		if E.code._hostDomRefusal {}
		if E.code._lifecycleRefusal {}
		if E.code._screenAccessRefusal {}
		for _, h in E.code.capabilities.hatches if h.kind == "host-dom" {if E.terminal.capabilities.hostDom != true {_unsupportedHostDom: error("terminal does not offer host-dom")}}
		if E._bootRefusal {}
		if E._targetSet["cloudflare"] != _|_ if len(E._validated) > 0 {_unsupportedEdgeValidations: error("cloudflare: server lifecycle validations are not supported on this target")}
	}
	// The compose file every closure includes, one per MONOREPO_COMPOSE_MODE
	// (builders/bayt.cue): `service` declares the monorepo's targets the
	// switch names, at the paths the checkout and its images keep them;
	// unset, the pinned images need none. `service` is the checkout's own,
	// as mise.local.toml is: the writer writes it only there, and records
	// it nowhere a mirror reads.
	let up = strings.Repeat("../", len(strings.Split(E.build.meta.dir, "/"))+1)
	checkout: "monorepo/service.yaml": {
		format: "yaml"
		data: include: list.Concat([
			[for s, _ in mecha.published if mecha.#PackageImages[s] == _|_ if !list.Contains(mecha.#EventsImages, s) {"\(up)libraries/mecha/.bayt/compose.\(s)-image.yaml"}],
			[for s in mecha.#Sourced if mecha.published[s] == _|_ {"\(up)libraries/mecha/.bayt/compose.\(s)-image.yaml"}],
			[for s in mecha.#Sourced for b in *mecha.#Builds[s] | [] {"\(up)libraries/mecha/.bayt/compose.\(b).yaml"}],
			[if E.code.meta.events != _|_ for s in mecha.#EventsImages {"\(up)libraries/mecha/.bayt/compose.\(s)-image.yaml"}],
			["\(up)plugins/omnishell/.bayt/compose.runtime-image.yaml", "\(up).bayt/compose.pronto-sources.yaml"],
		])
	}
	files: "monorepo/docker-image.yaml": {
		format: "yaml"
		data:   {}
	}
	// The app's Rill project over the lake, which mecha's rill service runs:
	// its events, and each funnel as a model, a metrics view and a widget.
	if E.code.meta.events != _|_ {
		files: {
			".pronto/rill/rill.yaml": {format: "yaml", data: {
				compiler:       "rillv1"
				olap_connector: "lake"
				// A metrics view over a model caches until the model refreshes,
				// and the models are views of a lake the writer keeps growing:
				// each refreshes every minute, under `rill start` too, so a
				// dashboard is a minute behind the lake at most.
				models: refresh: {cron: "* * * * *", run_in_dev: true}
			}}
			".pronto/rill/connectors/lake.yaml":    {format: "yaml", data: #rillLake}
			".pronto/rill/models/events_dedup.sql": {format: "sql", text: #eventsDedupSql}
			".pronto/rill/metrics/events.yaml":     {format: "yaml", data: #rillEvents}
			".pronto/rill/dashboards/events.yaml":  {format: "yaml", data: {type: "explore", display_name: "Events", metrics_view: "events", dimensions: "*", measures: "*"}}
		}
	}
	if E.code.meta.funnels != _|_ {
		for fn, f in E.code.meta.funnels {
			files: ".pronto/rill/models/funnel_\(fn).sql":   {format: "sql", text: (#funnelSql & {funnel: f}).out}
			files: ".pronto/rill/metrics/funnel_\(fn).yaml": {format: "yaml", data: (#rillFunnel & {name: fn}).out}
		}
		files: ".pronto/rill/dashboards/funnels.yaml": {format: "yaml", data: {
			type:         "canvas"
			display_name: "Funnels"
			rows: [for fn, f in E.code.meta.funnels {
				items: [{
					width: 12
					funnel_chart: {
						title:        fn
						metrics_view: "funnel_\(fn)"
						stage:        {field: "stage", sort: [for i, st in f.steps {(#funnelStage & {ordinal: i + 1, event: st.event}).out}]}
						measure: field: "entrants"
					}
				}]
			}]
		}}
	}
	files: {
		for hn, h in E.code.capabilities.hatches if h.activepieces != _|_ {
			"activepieces/\(hn)/declaration.json": {
				format: "json"
				data:   {version: 1, lock: h.activepieces.lock, pieces: h.activepieces.pieces, actions: h.activepieces.actions, limits: h.activepieces.limits}
			}
		}

		// What tools outside CUE read of the cluster, evaluated here once:
		// evaluating a program takes gigabytes, too much to repeat in
		// ci-replay, in a release or in a test. The
		// token roles are those 001_roles.sql grants authenticator, which a
		// Kubernetes release's operator would otherwise revoke, the program's
		// own among them, whose issuers' keys a release gives crud. The drains are
		// what the page's and the edge's clusters call (mecha-browser's
		// drains.ts), where no stream runs them. The database image is the
		// one a test runs the app's migrations in; the actors migration is
		// the machines' SQL, which the replay holds to recorded time, as it
		// holds the row machines' guards and expressions.
		".pronto/cluster.json": {
			format: "json"
			data: {
				server: E.cluster.capabilities.server
				if E.cluster.capabilities.server {
					schema:     E.cluster.surface.schema
					database:   mecha.published.database
					migrations: E.cluster.state.migrations
					if len(E.code.state.mecha.reducers) > 0 {actors: E._steps.actors}

					// The row machines, whose authored SQL the replay holds to
					// machine_clock() as it holds the actors to clock().
					if E.code.state.mecha.rows != _|_ if len(E.code.state.mecha.rows) > 0 {rowMachines: E.code.state.mecha.rows}
					tokenRoles: E._access.roles.authenticator.memberOf
					if len(E._declaredRoles) > 0 {declaredRoles: E._declaredRoles}

					// Whether this release takes back a role an earlier one declared
					// (write.ts refuses to drop the last one where it does not).
					if E.cluster.state.reconcile.roles != _|_ {prunesTokenRoles: true}
					computations: E.cluster.state.computations
					// Bayt's by-name Compose aliases re-arm manual services at scale one.
					if len(E.cluster.surface.hostOnlyServices) > 0 {hostOnlyServices: E.cluster.surface.hostOnlyServices}
					drains: list.Concat([
						[for _, d in E.code.state.drains {name: d.name, on: d.on, call: d.call, body: d.body}],
						[for _, p in E.code.state.pipelines if p.portableDrain != _|_ {let d = p.portableDrain
							name: d.name
							on:   d.on
							call: d.call
							body: d.body}],
					])
					let replays = [for p in E.cluster.state.pipelines if p.replay != _|_ if p.group != _|_ {name: p.name, group: p.group}]
					if len(replays) > 0 {"replays": replays}
				}

				// What every release refuses and the local stack accepts
				// (#conversionPlan): a release reads it before it deploys.
				if len(E._envelope.conversions.releaseRefusals) > 0 {releaseRefusals: E._envelope.conversions.releaseRefusals}

				// The container hatches the door routes to, by app id: a release
				// dials and bounds each as it does the cluster's own services.
				let doors = list.SortStrings([for hn, h in E.code.capabilities.hatches if h.door != _|_ {hn}])
				if len(doors) > 0 {"doors": doors}

				if E.code.capabilities.raster {
					raster: {
						port:       omnishell.#Raster.port
						playwright: omnishell.#Raster.playwright
						deno:       omnishell.#Raster.deno
					}
				}

				// The realm subdomains the door answers (`payments`), each a host
				// a k8s release's gateway serves beside the app's.
				let realms = (#doorFrames & {vendored: E.code.capabilities.vendored, app: E.code.meta.name}).labels
				if len(realms) > 0 {"realms": realms}

				// The effect and flag steps a page or edge release places among the
				// migrations, where the program places them, and why it may.
				if E.code.state.steps != _|_ {steps: {graphile: E._steps.graphile, airlock: E._steps.airlock, jobKey: E._steps.jobKey, if E.code.state.steps.flags != _|_ {flags: E._steps.flags}, note: E.code.state.steps.note}}

				// What each k8s and gcp deployment requires of the release's
				// environment (#Deployments keys): its airlock's keys, and the
				// references its daprd expands. Its sinks are config.json's
				// section, which the release reads by the deployment's name.
				if E.code.state.effects != _|_ if len(E.code.state.effects) > 0 {
					deploymentKeys: {for n, d in E.code._deployments.deployments if d.target == "k8s" || d.target == "gcp" {(n): E.code._deployments.keys[n]}}
				}

				// The name each k8s and gcp deployment runs as: what its release is
				// told to deploy, and a gcp release keeps apart from another's
				// resources and its previews'.
				let releasedNames = {for n, d in E.code._deployments.deployments if d.target == "k8s" || d.target == "gcp" {(n): d.name}}
				if len(releasedNames) > 0 {deploymentNames: releasedNames}

				// The bridges a release lowers past the cluster: each container's
				// port, release targets and the cluster target building its image,
				// whose bayt files hold the Dockerfile and the resolved environment
				// the edge release's dispatcher ships as a Cloudflare Container
				// (bundle/edge-bridges.ts).
				if E.code.state.bridges != _|_ {
					bridges: [for _, b in E.code.state.bridges {
						name:      b.name
						container: b.container
						port:      b.port
						targets:   b.targets
						if b.instance_type != _|_ {instance_type: b.instance_type}
						if b.instances != _|_ {instances: b.instances}
						build: "\(b.container)-appliance"
						// An isolate ships as a Worker of its own: the bundle the edge
						// makes from its entrypoint, the WebAssembly beside it.
						if b.isolate != _|_ if E.code.capabilities.hatches[b.isolate] != _|_ if E.code.capabilities.hatches[b.isolate].kind == "isolate" {
							let h = E.code.capabilities.hatches[b.isolate]
							isolate: {entrypoint: h.entrypoint, files: h.files, memory: h.memory, build: mecha.#IsolateBuild}
						}
					}]
				}
			}
		}
		".pronto/edge-hatches.json": {
			format: "json"
			data:   [for hn, h in E.code.capabilities.hatches if h.edge != _|_ {name: hn, edge: h.edge}]
		}
		".pronto/mail.json": {
			format: "json"
			data: {
				version: 1
				bridges: {if E.code.state.bridges != _|_ for bn, b in E.code.state.bridges
				let h = E.code.capabilities.hatches[b.container]
				if h.activepieces != _|_ if b.action != _|_
				let a = h.activepieces.actions[b.action]
				if a.mail != _|_ {
					(bn): {
						action:          b.action
						messageIdDomain: a.fixedProps.messageIdDomain
						if a.mail.pages != _|_ {pages: a.mail.pages}
						cloudflare: {
							workersPaid: E.code.meta.cloudflare.workersPaid
							if a.mail.cloudflare != _|_ {recipients: a.mail.cloudflare.recipients}
						}
					}
				}}
				effects: {if E.code.state.effects != _|_ for en, _ in E.code.state.effects let at = E.code._deployments._resolved.dev.effects[en].at if at != null if at.bridge != _|_ {(en): at.bridge}}
			}
		}
		".pronto/check-inputs.json": {
			format: "json"
			data: {
				let _handlerContracts = {
					for _, h in E.code.surface.handlers
					if h.reads != _|_ || h.writes != _|_ || h.requires != _|_ || h.ensures != _|_ || h.examples != _|_ {
						(h.src): {
							if h.reads != _|_ {reads: h.reads}
							if h.writes != _|_ {writes: h.writes}
							if h.requires != _|_ {requires: h.requires}
							if h.ensures != _|_ {ensures: h.ensures}
							if h.examples != _|_ {examples: h.examples}
						}
					}
					if E.code.state.cortex != _|_ for _, cm in E.code.state.cortex if cm.setup != _|_ for name, actor in cm.setup.actors
					if (actor.via == "session" || actor.via == "sync" || actor.via == "local") && actor.handler != _|_
					if actor.reads != _|_ || actor.writes != _|_ || actor.requires != _|_ || actor.ensures != _|_ || actor.examples != _|_ {
						("shell/handlers/\(name).js"): {
							if actor.reads != _|_ {reads: actor.reads}
							if actor.writes != _|_ {writes: actor.writes}
							if actor.requires != _|_ {requires: actor.requires}
							if actor.ensures != _|_ {ensures: actor.ensures}
							if actor.examples != _|_ {examples: actor.examples}
						}
					}
				}
				let _simBridges = {
					if E.code.state.bridges != _|_ for bn, b in E.code.state.bridges if b.simulatorSrc != _|_ {
						(bn): {simulatorSrc: b.simulatorSrc, port: b.port}
					}
				}
				let _effectBridges = {
					if E.code.state.effects != _|_ for en, _ in E.code.state.effects
					let at = E.code._deployments._resolved.dev.effects[en].at
					if at != null if at.bridge != _|_ if _simBridges[at.bridge] != _|_ {
						(en): at.bridge
					}
				}
				version:       1
				terminal:      true
				if E.code.flagDefinitions != _|_ {flags: [for k, _ in E.code.flagDefinitions.flags {k}]}
				types:         {types: #types, aliases: #typeAlias}
				entities:      E.code.state.entities
				reducers:      {if len(E.code.state.mecha.reducers) > 0 for n, h in E.code.state.mecha.reducers {(n): h.reducer}}
				let _reducerCases = {for n, h in E.code.state.mecha.reducers if h.cases != _|_ {(n): h.cases}}
				if len(_reducerCases) > 0 {reducerCases: _reducerCases}
				machines:      {if E.code.state.mecha.rows != _|_ for n, m in E.code.state.mecha.rows {(n): m}}
				hatches:       E.code.capabilities.hatches
				rawMigrations: [if E.code.state.rawMigrations != _|_ {E.code.state.rawMigrations}, []][0]
				duckstreams:   [if E.code.state.duckstreams != _|_ {E.code.state.duckstreams}, {}][0]
				effects:       [if E.code.state.effects != _|_ {E.code.state.effects}, {}][0]
				if len(_simBridges) > 0 {bridges: _simBridges}
				if len(_effectBridges) > 0 {effectBridges: _effectBridges}
				if E.code.state.signals != _|_ if len(E.code.state.signals) > 0 {signals: E.code.state.signals}
				if E.code.state.effectScenarios != _|_ if len(E.code.state.effectScenarios) > 0 {effectScenarios: E.code.state.effectScenarios}
				if E.code.state.guardBoundaries != _|_ {guardBoundaries: E.code.state.guardBoundaries}
				if E.code.state.oracles != _|_ {
					oracles: {for path, binding in E.code.state.oracles {
						(binding.kind): {
							(strings.TrimSuffix(strings.TrimPrefix(path, "tests/"), ".mzn")): binding
						}
					}}
				}
				if E.code.state.invariants != _|_ if len(E.code.state.invariants) > 0 {invariants: E.code.state.invariants}
				if len(_handlerContracts) > 0 {handlers: _handlerContracts}
				if E.code.state.cortex != _|_ {
					cortex:                {for n, c in E.code.state.cortex if c.config != _|_ {(n): c.config}}
					cortexImplementations: {for n, c in E.code.state.cortex if c.config != _|_ {(n): c.setup}}
				}
			}
		}
		if E.code.state.cortex != _|_ for _, owner in E.code.state.cortex if owner.config.meta != _|_ if owner.config.meta.host != _|_ if owner.config.meta.host == "mecha" if len([for r in E._raw if r.name == owner.config.meta.migration {r}]) == 0 {
			".pronto/database/migrations/\(owner.config.meta.migration)": {
				format: "cortex-sql"
				data: {
					entities: E.code.state.entities
					charts: [for _, c in E.code.state.cortex if c.config.meta != _|_ if c.config.meta.host != _|_ if c.config.meta.host == "mecha" if c.config.meta.migration == owner.config.meta.migration {
						config: c.config
						setup: {
							actors:  c.setup.actors
							guards:  c.setup.guards
							actions: c.setup.actions
						}
					}]
				}
			}
		}
		"schema/entities.proto": {
			format: "proto"
			data:   E.code.state.entities
		}
		// The app's own buf module, so `buf breaking` runs inside the app and
		// reaches for nothing above it: an app copybara'd into a repo of its
		// own carries this file and compares the same way there, where the
		// path from the repo root to the app is no longer the one it is here.
		//
		// `path: .` and not the schema directory, because the set is meant to
		// be discovered: every proto the app holds is read — the emitted one
		// and any a hatch brought with it — so adding a proto cannot quietly
		// escape the comparison. A hatch withholds its own by path on the
		// command line (check-proto.ts), which leaves this file the same
		// whatever an app declares.
		//
		// WIRE_JSON rather than WIRE: the emitter writes json_name on every
		// field, so the JSON a holder reads is keyed by name, and a rename
		// that binary decoding would survive breaks it.
		"buf.yaml": {
			format: "yaml"
			data: {
				version: "v2"
				modules: [{path: "."}]
				breaking: use: ["WIRE_JSON"]
			}
		}
		// The server-side surface, emitted only where there is a server to run
		// it: an app whose every entity is a browser durability has no schema, no
		// publication, no bus wiring and no pipeline file, and the cluster it
		// targets instantiates none of the services these configure.
		if E._serverOn {
			if E.code.state.migrations != _|_ for n, m in E.code.state.migrations {
				"\(_pgrollDir)/\(n).json": {format: "json", data: m}
			}
			if E.code.state.baseline != _|_ for n, m in (#laterEntityMigrations & {code: E.code, capture: E.cluster.capabilities.capture, later: E._appMigrations.later}).out {
				"\(_pgrollDir)/\(n).json": {format: "json", data: m}
			}
			if len([for r in E._raw if r.name == "004_types.sql" {r}]) == 0 {
				".pronto/database/migrations/004_types.sql": {
					format: "type-sql"
					data:   [for _, e in E.code.state.entities if e.server for f in e.fields if f.type == "decimal" {precision: f.precision, scale: f.scale}]
				}
			}
			if len([for r in E._raw if r.name == "000_extensions.sql" {r}]) == 0 {
				".pronto/database/migrations/000_extensions.sql": {
					format: "sql"
					// Each generated plv8 step creates plv8 itself, so adding a first
					// validation never rewrites an applied 000_extensions.sql. unaccent
					// stands here when a baseline entity's generated column calls it
					// (mecha.#UnaccentSql); a later entity's migration carries its own.
					_lines: [
						if len([for e in E._baseServer if (#unaccented & {"e": e}).out {e}]) > 0 {mecha.#UnaccentSql},
					]
					text: [
						if len(_lines) > 0 {strings.Join(_lines, "")},
						"-- no extensions required\n",
					][0]
				}
			}
			".pronto/database/migrations/001_roles.sql": {
				format: "sql"
				_a:     E._access
				// Login is set below, once the role stands, so one that already
				// stood gets it as well.
				_create: [for r in _a.order if !_a.roles[r].declared if _a.roles[r].kind != "authenticator" {
					"""
						  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '\(r)') THEN
						    CREATE ROLE \((#roleName & {role: r}).out) NOLOGIN;
						  END IF;
						"""
				}]
				_declared: [for r in _a.order if _a.roles[r].declared {(#tokenRole & {role: r}).out + "\n"}]
				_authenticator: strings.Join([for r in _a.order if _a.roles[r].kind == "authenticator" {
					"""
						  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '\(r)') THEN
						    CREATE ROLE \(r)\([if !_a.roles[r].inherit {" NOINHERIT"}, ""][0]);
						  END IF;

						"""
				}], "")
				_attrs: {for r in _a.order {
					(r): strings.Join([
						if _a.roles[r].bypassrls {"BYPASSRLS"},
						if _a.roles[r].replication {"REPLICATION"},
						if _a.roles[r].login {"LOGIN"},
					], " ")
				}}
				// PostgREST's login, which switches to the role a request's token
				// names; it applies that role's settings (the bounds below) only
				// when the role is granted to it. No password, as electric's: the
				// deployment's secret sets it (mecha's #RolePasswordsStep).
				_login: [for r in _a.order if _a.roles[r].kind == "authenticator" {
					"\nALTER ROLE \(r) \(_attrs[r]);\nGRANT \(strings.Join([for m in _a.roles[r].memberOf {(#roleName & {role: m, declared: _a.roles[m].declared}).out}], ", ")) TO \(r);\n"
				}]

				// The tenancy floor binds PUBLIC, which includes service. A pipeline
				// and the auth service read every tenant's rows by definition, so
				// their exemption is a role attribute — visible in pg_roles, and so
				// auditable — rather than an absence from a TO list.
				//
				// Electric is the same case and the dangerous one: it reads the WAL
				// for every tenant, and a role without BYPASSRLS gets `{}` from
				// current_scopes(), so every shape yields an empty snapshot with no
				// error.
				//
				// No password: the deployment's secret sets it (mecha's
				// #RolePasswordsStep), and a schema that set one would
				// overwrite it whenever it ran.
				_bypass: [for r in _a.order if _a.roles[r].kind != "authenticator" if _attrs[r] != "" {
					let n = (#roleName & {role: r, declared: _a.roles[r].declared}).out
					let rest = strings.Join([if _a.roles[r].bypassrls {"BYPASSRLS"}, if _a.roles[r].login {"LOGIN"}], " ")
					[if _a.roles[r].replication if _a.managed {
						"\n" + (#rdsReplication & {managed: [if rest != "" {"ALTER ROLE \(n) \(rest);"}, "GRANT rds_replication TO \(n);"], otherwise: "ALTER ROLE \(n) \(_attrs[r]);"}).out
					}, "\nALTER ROLE \(n) \(_attrs[r]);\n"][0]
				}]

				// The innermost timeouts of a request (plugins/pronto/resilience), per token role.
				_timeouts: [for r in _a.order if len(_a.roles[r].settings) > 0 {
					(#alterSettings & {role: r, quoted: _a.roles[r].declared, settings: _a.roles[r].settings}).out
				}]
				// Where the owner provisions the roles, they are checked, not created,
				// and only the objects this schema's own login owns are granted here.
				text: [if E._checked {(#accessCheckSql & {access: _a}).out + (#grantsSql & {access: _a, schemas: false}).owned}, "DO $$ BEGIN\n" + strings.Join(_create, "\n") + "\n" + strings.Join(_declared, "") + _authenticator + "END $$;\n" + strings.Join(_login, "") + strings.Join(_bypass, "") + (#grantsSql & {access: _a}).owned + "\n-- Finite machine bounds: statement, lock, and idle timeouts.\n" + strings.Join(_timeouts, "")][0]
			}
			if E._checked {
				".pronto/database/provision.sql": {
					format: "sql"
					text:   (#accessProvisionSql & {access: E._access}).out
				}
			}
			".pronto/database/migrations/002_grants.sql": {
				format: "sql"
				// With auth, anon is granted USAGE and no table here: rows go
				// through app_user or service, where 006's policies decide (008
				// gives anon a table right once something is synced). Without auth,
				// the service role stands beside anon where only a wake brings it:
				// the schedule tables, which anon never reaches, are its.
				text: (#grantsSql & {access: E._access, schemas: !E._checked}).requested
			}
			if len([for r in E._raw if r.name == "008_publication.sql" {r}]) == 0 {
				".pronto/database/migrations/008_publication.sql": {
					format: "sql"
					// Runs after 005_create_tables: FOR TABLE fails on missing tables
					// and initdb aborts on the first error. The explicit list limits CDC
					// to application entities; Conduit's tables setting does not filter
					// logrepl events.
					// publish_generated_columns = stored: Electric sets REPLICA IDENTITY
					// FULL, and a publication excluding generated columns from a FULL
					// identity refuses UPDATE/DELETE (42P10). Slots belong to consumers,
					// created on first connect.
					// REPLICA IDENTITY FULL is declared here, not inherited. Under the
					// DEFAULT identity a DELETE replicates only the primary key, so a
					// pipeline keyed on any other column reads its own key as empty and
					// cannot recount the group the row left — the count freezes at its
					// last value and a junk sink row keyed on "" accumulates beside it.
					// Electric sets FULL on the tables it syncs, which made this work by
					// accident on any cluster it had already reached and fail on a fresh
					// one until it did; delete-to-zero must not depend on that.
					// An app whose entities all live in the browser (tab, device) has no
					// crud table at all, and `FOR TABLE` with an empty list is a syntax
					// error that aborts initdb — so the publication is emitted only when
					// there is something to publish.
					// The publications and the replica identity need a WAL reader, so
					// they go inside the fence (libraries/mecha/docs/browser.md#the-fence).
					_wal: #Tier & "container"
					// Marked only where the feed runs: with nothing reading the WAL,
					// a marker is a write per statement for nobody.
					_marker: [if E.cluster.capabilities.capture {"\n" + (#txnMarker & {pub: E._pub, tables: E._cdcBaseTables}).out}, ""][0]
					text: [
						if len(E._baseTables) > 0 {
							"""
								\([if len(E._cdcBaseTables) > 0 {"-- tier: \(_wal)\n" + (#publication & {name: E._pub, tables: E._cdcBaseTables}).out + _marker + "\n-- tier: any"}, "-- No authoritative source entity: nothing for the bus to read."][0])

								-- Electric's own publication, declared rather than left to it.
								-- ELECTRIC_MANUAL_TABLE_PUBLISHING makes it validate this instead of
								-- building one, which is what lets its role hold only REPLICATION and
								-- SELECT: creating a publication needs CREATE on the database, and
								-- adding a table to one needs ownership of that table. A sync service
								-- that owns the app's tables can drop them.
								-- tier: \(_wal)
								\((#publication & {name: "electric_publication_default", tables: E._baseTables}).out)

								\(strings.Join([for t in E._baseTables {"ALTER TABLE \(t) REPLICA IDENTITY FULL;"}], "\n"))
								-- tier: any
								\(strings.TrimSuffix((#grantsSql & {access: E._access}).published, "\n"))

								"""
						},
						"""
							-- No synced entity: nothing to publish, nothing to grant.

							""",
					][0]
				}
			}
			// Tables, their indexes and their composite uniques in one step. A
			// unique index belongs to the transaction that creates its table:
			// the constraint is then never briefly absent, and an index built
			// over a table the same transaction created blocks no writer, which
			// is what makes plain CREATE INDEX — rather than CONCURRENTLY, which
			// cannot run in a transaction — the right statement here.
			//
			// Composite unique names are uq_<table>_<cols>, and a violation is
			// what the app's duplicate refusal reads: the Caddyfile injects
			// resolution=ignore-duplicates, which PostgREST targets at the
			// PRIMARY KEY — a client-minted uuid that never collides — so a
			// repeated pair reaches this index and comes back 23505 rather than
			// merging silently.
			if len([for r in E._raw if r.name == "005_create_tables.sql" {r}]) == 0 {
				".pronto/database/migrations/005_create_tables.sql": {
					format:      "sql"
					_indexLines: list.Concat([for ent in E._baseServer if ent.indexes != _|_ {(#indexSql & {e: ent}).out}])
                    // Generated membership references the app's identity table.
                    _tables: [if E.code.capabilities.admin != _|_ if E.code.capabilities.admin.membership == "AdminMember" {
                        list.Concat([[for ent in E._baseServer if ent.name != "AdminMember" {ent}], [for ent in E._baseServer if ent.name == "AdminMember" {ent}]])
                    }, E._baseServer][0]
					// A default that reads the machine's clock or mints its id
					// needs the functions before the table names them.
					_tableDefaults: len([for ent in _tables for f in ent.fields if f.default != _|_ if (#callsMachine & {sql: f.default}).out {f}]) > 0
					text: strings.Join(list.Concat([
						[if _tableDefaults {(#machineClockSql & {defaults: true}).out}],
						[for ent in _tables {(#tableSql & {e: ent, columns: E.code._machineColumns, entities: E.code.state.entities, added: true, if ent.access != _|_ {rls: true}}).out}],
						[if len(_indexLines) > 0 {strings.Join(_indexLines, "\n")}],
						[if len(E._uniqueLines) > 0 {strings.Join(E._uniqueLines, "\n")}],
					]), "\n\n") + "\n"
				}
			}
			if len(E._accessed) > 0 if len([for r in E._raw if r.name == "006_policies.sql" {r}]) == 0 {
				".pronto/database/migrations/006_policies.sql": {
					format: "sql"
					text: strings.Join([for ent in E._entities if ent.access != _|_ if E._appMigrations.held[ent.name] != _|_ {
						(#policySql & {e: ent, entities: E.code.state.entities, authRequired: [if E.code.capabilities.auth != _|_ {E.code.capabilities.auth.required}, false][0]}).out
					}], "\n\n") + "\n"
				}
			}

			if len(E._appMigrations.appendTables) > 0 {
				".pronto/database/migrations/898_append_only.sql": {
					format: "sql"
					text: (#appendOnlySql & {tables: E._appMigrations.appendTables}).out + "\n"
				}
			}
			// Field behaviour shares the write permissions' prefix: after the
			// authored schema migrations, before schedules and seeds, and a step
			// of its own, so no database's applied 799_write_permissions.sql changes.
			if len(E._appMigrations.behaved) > 0 {
				".pronto/database/migrations/799_field_behavior.sql": {
					format: "sql"
					text: strings.Join([for ent in E._appMigrations.behaved {
						(#fieldBehaviorSql & {e: ent, columns: E.code._machineColumns}).out
					}], "\n\n") + "\n"
				}
			}
			if len(E._appMigrations.immutable) > 0 {
				".pronto/database/migrations/808_immutable.sql": {
					format: "sql"
					text:   strings.Join(E._appMigrations.immutable, "\n\n") + "\n"
				}
			}
			if len(E._appMigrations.readReach) > 0 {
				".pronto/database/migrations/806_read_reach.sql": {
					format: "sql"
					text: strings.Join([for ent in E._appMigrations.readReach {
						(#readReachSql & {read: E._readReach[ent.name]}).out
					}], "\n\n") + "\n"
				}
			}
			if len(E._appMigrations.updateOnly) > 0 {
				".pronto/database/migrations/799_write_permissions.sql": {
					format: "sql"
					text: strings.Join([for ent in E._appMigrations.updateOnly {
						(#publicUpdateSql & {e: ent}).out
					}], "\n\n") + "\n"
				}
			}

			if len(E._validated) > 0 if !E._appMigrations._validationsHeld {
				".pronto/database/migrations/\(E._steps.validations)": {
					format: "sql"
					text: strings.Join(list.Concat([
						[#validationPrecondition],
						[for ent in E._validated {(#validationSql & {e: ent}).out}],
					]), "\n\n") + "\n"
				}
			}

			_machines: E._appMigrations.machines
			// A Mecha machine a Cortex state runs locally is the terminal's: a
			// handler composing the app's module over the machine's own rules.
			for path, local in E._composedHandlers {
				"\(path)": {format: "local-handler", data: local}
			}
			if E.code.flagDefinitions != _|_ {
				let schema = "-- tier: any\n" + _flagStore + "\n-- tier: container\nALTER TABLE public.pronto_client_flags REPLICA IDENTITY FULL;\n" + mecha.#FlagdPostgres + "\n" + (#publication & {name: "electric_publication_default", tables: ["pronto_client_flags"]}).out + "\n-- tier: any\n"
				".pronto/flags.schema.sql":                          {format: "sql", text: schema}
				".pronto/database/migrations/\(E._steps.flags)": {format: "sql", text: schema}
			}
			if E._serverOn {".pronto/flags-release": {format: "flag-release"}}
			if E.code.state.functions != _|_ if !E._appMigrations._functionsHeld {
				".pronto/database/migrations/\(E._steps.functions)": {format: "function-sql", data: functions: E.code.state.functions}
			}
			if E.code.state.functions != _|_ {
				// Each function's module as the engine evaluates it, with its fuel,
				// for the app's tests to run in omnishell's executor
				// (test/function-local.ts).
				".pronto/functions.json": {format: "function-local", data: functions: E.code.state.functions}
			}
			if len(E.code.state.mecha.reducers) > 0 {
				// Each machine's engine as the program compiles it now, which the
				// cluster's migrate step installs after the pgroll set and its
				// reconciliations on every run (mecha's migrate runners): the engine
				// is the program's code, never one of its migrations.
				"\(_pgrollDir)/engines.sql": {format: "mecha-engine-sql", data: reducers: {for n, h in E.code.state.mecha.reducers {(n): {machine: h.reducer, rules: h.rules}}}}
			}
			if len(E.code.state.mecha.reducers) > 0 if len([for r in E._raw if r.name == E._steps.actors {r}]) == 0 {
				// Each machine's surface is entities the app declares; the writer
				// checks them against the machine before compiling.
				".pronto/database/migrations/\(E._steps.actors)": {format: "mecha-reducer-sql", data: {
					reducers: {for n, h in E.code.state.mecha.reducers {(n): {machine: h.reducer, rules: h.rules}}}
					entities: E.code.state.entities
					timers:   [if len((#TimedReducers & {code: E.code}).out) > 0 {mecha.#MachineTimersSql}, ""][0]
				}}
			}
			if len(_machines) > 0 if len([for r in E._raw if r.name == E._steps.machines {r}]) == 0 {
				".pronto/database/migrations/\(E._steps.machines)": {
					format: "sql"
					text:   (#machineClockSql & {defaults: E._machineDefaults}).out + "\n\n" + [if len(E._timedMachines) > 0 {mecha.#MachineTimersSql + "\n\n"}, ""][0] + [if len([for m in _machines if m.cortex != _|_ {m}]) > 0 {#cortexRuntimeSql + "\n\n" + #cortexRuntimeExemptSql + "\n\n"}, ""][0] + strings.Join([for m in _machines {(#mechaMachineSql & {machine: m, entities: E.code.state.entities, effects: [if E.code.state.effects != _|_ {E.code.state.effects}, {}][0], signals: [if E.code.state.signals != _|_ {E.code.state.signals}, {}][0], runtime: false, step: E._steps.machines}).out}], "\n\n") + "\n"
				}
			}

			if E.code.state.signals != _|_ if len([for r in E._raw if r.name == "802_signals.sql" {r}]) == 0 {
				".pronto/database/migrations/802_signals.sql": {
					format: "sql"
					text:   (#signalsSql & {signals: E.code.state.signals, state: E.code.state}).out
				}
			}

			if E.code.capabilities.blobs if len([for r in E._raw if r.name == "803_blob_claims.sql" {r}]) == 0 {
				".pronto/database/migrations/803_blob_claims.sql": {
					format: "sql"
					text:   #blobClaimsSql
				}
			}

			if E.code.meta.ads.buy.conversions != _|_ {
				".pronto/simulators/ads.ts": {format: "js", text: _adsSimulator}
			}

			if E.code.meta.privacy != _|_ if E._serverOn {
				".pronto/database/migrations/804_telemetry.sql": {
					format: "sql"
					text:   #telemetrySql
				}
			}

			".pronto/database/migrations/805_type_aggregates.sql": {
				format: "type-aggregates-sql"
				data:   {}
			}

			// What the airlock runs (libraries/mecha/services/airlock): one entry
			// per effect, naming the state that invokes it and where its outcome
			// lands; the sink as a Dapr output binding; and the handler the program
			// authors in place.
			_invoking: [
				if E.code.state.mecha.rows != _|_
				for _, m in E.code.state.mecha.rows if m.states != _|_
				for sName, st in m.states if st.invoke != _|_
				let x = E.code.state.effects[st.invoke.src]
				let ent = [for en, e in E.code.state.entities if en == m.entity || e.table == m.entity {e}][0] {
					effect:  x
					table:   ent.table
					field:   m.field
					state:   sName
					onDone:  st._outcomeChecked.done[len(st._outcomeChecked.done)-1].target
					onError: st._outcomeChecked.failed[len(st._outcomeChecked.failed)-1].target
					row:     [for f in ent.fields if f.pk != _|_ if f.pk {f.name}]
				},
			]
			if len(_invoking) > 0 {
				".pronto/airlock/effects.json": {
					format: "json"
					data: effects: {for i in _invoking if i.effect.request == _|_ {
						(i.effect.name): {
							table:      i.table
							field:      i.field
							state:      i.state
							onDone:     i.onDone
							onError:    i.onError
							row:        i.row
							key:        i.effect.key
							idempotent: i.effect.sink.idempotent
							if !i.effect.sink.idempotent {reentry: i.effect.reentry}
							attempts: i.effect.attempts
							if i.effect.moves != 10 {moves: i.effect.moves}
							handler:  "effects/\(i.effect.name).js"
							if len(i.effect._envSecrets) > 0 {secrets: i.effect._envSecrets}

							// Read from the airlock's secret table at each call,
							// the row the ledger names and these columns of it.
							if len(i.effect._fieldSecrets) > 0 {secretFields: i.effect._fieldSecrets}
							if i.effect.sink.credential != _|_ {credential: i.effect.sink.credential}
							if i.effect.sink.contentType != _|_ {contentType: i.effect.sink.contentType}

							if i.effect.endowments != _|_ {endowments: i.effect.endowments}
							if i.effect.precondition != _|_ {precondition: i.effect.precondition}
						}
					}}
					// The reads (mecha's services/airlock/read.ts): the request, and
					// where its answer lands.
					if len([for i in _invoking if i.effect.request != _|_ {i}]) > 0 {
						data: reads: {
							for i in _invoking if i.effect.request != _|_ {
								(i.effect.name): {
									request: {method: i.effect.request.method, path: i.effect.request.path}
									invoke:  {table: i.table, field: i.field, state: i.state, onDone: i.onDone, onError: i.onError, row: i.row, count: i.effect.count, incarnation: i.effect.incarnation}
									if i.effect.cacheControl != _|_ {cacheControl: i.effect.cacheControl}
									if i.effect.got != _|_ {got: i.effect.got}
									if i.effect.sink.credential != _|_ {credential: i.effect.sink.credential}
								}
							}
						}
					}
				}
			}
			for i in _invoking {
				if i.effect.request == _|_ if E._frameworkEffects[i.effect.name] == _|_ {
					"effects/\(i.effect.name).js": {format: "jessie", src: "effects/\(i.effect.name).js"}
				}
				if E._frameworkEffects[i.effect.name] != _|_ {
					"effects/\(i.effect.name).js": {format: "js", text: E._frameworkEffects[i.effect.name]}
				}
			}

			if len(E.code.state.schedules) > 0 {
				// The table is mecha's: the cluster, handed the schedules' names,
				// places it in the database as 800_schedule.sql, and this seeds it
				// after, one row per declaration. An upsert on the name, which keeps
				// a watermark a schedule has earned, so a k8s, gcp or external-database
				// release replays it on a database it already built and a changed
				// schedule takes; an embedded volume and an edge directory seed once. The page's
				// and the edge's builds place the table before it (bundle/edge-scripts.ts).
				".pronto/database/migrations/801_schedule_seed.sql": {
					format: "sql"
					text: strings.Join([for _, sc in E.code.state.schedules {
						"""
							INSERT INTO schedule (name, cron, time_zone, suspended, max_lateness_seconds,
							                      concurrency_policy, done_entity, done_filter,
							                      emits_entity, emits_values)
							VALUES (\((#sqlLit & {v: sc.name}).out), \((#sqlLit & {v: sc.cron}).out), \((#sqlLit & {v: sc.timeZone}).out), \(sc.suspend), \(sc.maxLatenessSeconds),
							        \((#sqlLit & {v: sc.concurrency}).out), \([if sc.done != _|_ {(#sqlLit & {v: E.code.state.entities[sc.done.entity].table}).out}, "NULL"][0]), \([if sc.done != _|_ {(#sqlLit & {v: sc.done.filter}).out}, "NULL"][0]),
							        \((#sqlLit & {v: E.code.state.entities[sc.emits.entity].table}).out), \((#sqlLit & {v: json.Marshal(sc.emits.values)}).out))
							ON CONFLICT (name) DO UPDATE SET
							  cron = EXCLUDED.cron, time_zone = EXCLUDED.time_zone,
							  suspended = EXCLUDED.suspended,
							  max_lateness_seconds = EXCLUDED.max_lateness_seconds,
							  concurrency_policy = EXCLUDED.concurrency_policy,
							  done_entity = EXCLUDED.done_entity, done_filter = EXCLUDED.done_filter,
							  emits_entity = EXCLUDED.emits_entity, emits_values = EXCLUDED.emits_values;
							"""
					}], "\n") + "\n"
				}
			}
			// Baseline sources take their fold's evidence trigger here; a later
			// source carries it in its own migration (#laterEntityMigrations).
			if len(E._evidenceFolds) > 0 {
				".pronto/database/migrations/807_fold_evidence.sql": {
					format: "sql"
					text:   strings.Join([for p in E._evidenceFolds {(#foldEvidenceSql & {pipeline: p, entities: E.code.state.entities}).out}], "\n") + "\n"
				}
			}
			".pronto/database/migrations/007_txid.sql": {
				format: "sql"
				// A column DEFAULT only fires on INSERT; updates restamp here so
				// every write's response row carries the txid that committed it.
				text: """
					CREATE OR REPLACE FUNCTION restamp_txid() RETURNS trigger
					LANGUAGE plpgsql AS $$
					BEGIN
					  NEW.txid := pg_current_xact_id()::text::bigint;
					  RETURN NEW;
					END $$;

					""" + strings.Join([for ent in E._baseServer {
					"""
						DROP TRIGGER IF EXISTS restamp_txid ON \(ent.table);
						CREATE TRIGGER restamp_txid BEFORE UPDATE ON \(ent.table)
						  FOR EACH ROW EXECUTE FUNCTION restamp_txid();
						"""
				}], "\n") + "\n"
			}
			if E._seedFile {
				".pronto/database/migrations/900_seed.sql": {
					format: "seed-sql"
					data:   (#seedData & {code: E.code}).out
				}
			}

			// Only a cluster whose change feed runs has a conduit to configure.
			if E.cluster.capabilities.capture {
				".pronto/docker/conduit-pipeline.yaml": {
					format: "yaml"
					data: {
						version: "2.2"
						pipelines: [{
							id:     "cdc-to-bus"
							status: "running"
							connectors: [{
								id:     "postgres-source"
								type:   "source"
								plugin: "builtin:postgres"
								settings: {
									url:                       "${DATABASE_URL}"
									tables:                    E._cdcTables
									cdcMode:                   "logrepl"
									snapshotMode:              "never"
									"logrepl.publicationName": E._pub
									"logrepl.slotName":        (mecha.#ConduitSlot & {app: E.code.meta.name}).name
									// Without this the http connector re-decodes the payload
									// against the captured Avro schema and chokes post-encode.
									"logrepl.withAvroSchema": "false"
								}
							}, {
								id:     "bus-destination"
								type:   "destination"
								plugin: "standalone:http"
								settings: {
									url: "${MESH_EVENTS_URL}/v1.0/publish/redis-streams/cdc-events"
									// The probe is a HEAD, which dapr's publish endpoint 404s.
									validateConnection: "false"
								}
							}]
							processors: [{
								// A delete from a table of default replica identity carries
								// no before-image, only its key: the key becomes the image,
								// or restore-deleted-row would put `%!s(<nil>)` on the bus.
								id:        "key-as-before"
								plugin:    "builtin:field.set"
								condition: "{{ if or .Payload.After .Payload.Before }}false{{ else }}true{{ end }}"
								settings: {
									field: ".Payload.Before"
									value: "{{ toJson .Key }}"
								}
							}, {
								// field.set writes a string; only the key it wrote is one.
								id:        "decode-key-before"
								plugin:    "builtin:json.decode"
								condition: "{{ if eq (printf \"%T\" .Payload.Before) \"opencdc.RawData\" }}true{{ else }}false{{ end }}"
								settings: field: ".Payload.Before"
							}, {
								// Which table changed, carried in the row itself. The bus
								// is one topic for every table and each pipeline reads all
								// of it, so a consumer has to tell its own source's events
								// apart; column shape cannot do it (favorite and bookmark
								// are column-identical, and inferring from a witness column
								// silently mis-fires the moment a sibling table grows one).
								// Both sides are stamped because a delete's After is empty
								// and restore-deleted-row back-fills it from Before.
								id:     "stamp-collection-after"
								plugin: "builtin:field.set"
								// Guarded, and the guard is the whole point: a delete carries an
								// EMPTY After, and setting a field on it CREATES one — which makes
								// restore-deleted-row believe there is a row worth keeping, so it
								// skips the back-fill and the delete reaches the bus as {__table}
								// and nothing else. Every un-favourite then fails to recount and
								// the sink only ratchets up.
								condition: "{{ if .Payload.After }}true{{ else }}false{{ end }}"
								settings: {
									field: ".Payload.After.\(_cdcTableField)"
									value: "{{ index .Metadata \"opencdc.collection\" }}"
								}
							}, {
								id:        "stamp-collection-before"
								plugin:    "builtin:field.set"
								condition: "{{ if .Payload.Before }}true{{ else }}false{{ end }}"
								settings: {
									field: ".Payload.Before.\(_cdcTableField)"
									value: "{{ index .Metadata \"opencdc.collection\" }}"
								}
							}, {
								id:     "stringify-before"
								plugin: "builtin:json.encode"
								settings: field: ".Payload.Before"
							}, {
								id:        "retain-before"
								plugin:    "builtin:field.set"
								condition: "{{ if and .Payload.After .Payload.Before }}true{{ else }}false{{ end }}"
								settings: {
									field: ".Payload.After.\(_cdcBeforeField)"
									value: "{{ printf \"%s\" .Payload.Before }}"
								}
							}, {
								id:     "stringify-after"
								plugin: "builtin:json.encode"
								settings: field: ".Payload.After"
							}, {
								// The http destination posts only Payload.After, and a
								// delete's After is empty — back-fill from Before so every
								// bus message carries the changed row.
								id:     "restore-deleted-row"
								plugin: "builtin:field.set"
								settings: {
									field: ".Payload.After"
									value: "{{ if .Payload.After }}{{ printf \"%s\" .Payload.After }}{{ else }}{{ printf \"%s\" .Payload.Before }}{{ end }}"
								}
							}]
						}]
					}
				}
			}
			for _, pl in E.code.state.pipelines if pl.trigger == "cdc" if pl.raw == _|_ {
				".pronto/docker/\(E.code.meta.name)-\(pl.name).yaml": {
					format: "yaml"
					data: (#rpkPipeline & {
						p:           pl
						sourceTable: E.code.state.entities[pl.from].table
						sinkTable:   E.code.state.entities[pl.to].table
						sinkPk:      [for fld in E.code.state.entities[pl.to].fields if fld.pk {fld.name}][0]
						carriers:    E._cdcCarriers
						authOn:      E._authOn
					}).out
				}
			}
			for _, pl in E.code.state.pipelines if pl.trigger == "schedule" {
				".pronto/docker/\(E.code.meta.name)-\(pl.name).yaml": {
					format: "yaml"
					data: (#rpkScheduled & {
						p:         pl
						sinkTable: E.code.state.entities[pl.to].table
						authOn:    E._authOn
					}).out
				}
			}

			for _, dr in E.code.state.drains if dr.stream {
				".pronto/docker/\(E.code.meta.name)-\(dr.name).yaml": {
					format: "yaml"
					data:   (#rpkDrain & {d: dr, app: E.code.meta.name, authOn: E._authOn}).out
				}
			}

			// Raw pipelines: the assembly rpk stream is copied verbatim beside the
			// derived ones, so the transform image and the rpk lint list treat all
			// pipelines alike.
			for _, pl in E.code.state.pipelines if pl.raw != _|_ {
				".pronto/docker/\(E.code.meta.name)-\(pl.name).yaml": {format: "yaml", src: pl.src}
				"\(pl.src)":                                         {format: "yaml", src: pl.src}
			}

			_duckstreams: [if E.code.state.duckstreams != _|_ {[for _, d in E.code.state.duckstreams {d}]}, []][0]
			for _, ds in _duckstreams if ds.backend == _|_ {
				"pipelines/duckstream/\(ds.name).sql": {
					format: "sql"
					text:   ds.sql + "\n"
				}
			}
		}
		".pronto/docker/Caddyfile": {
			format: "caddyfile"
			// The asset's last block, recomposed here because both halves are
			// per-app. A route is a real path now — the router reads
			// location.pathname — so this is what lets a deep link reach a document
			// at all: the prerendered one where the build wrote it, the terminal's
			// entry otherwise, and a 404 for a path that is neither.
			_anchor: """
				  handle {
				    root * {$PRONTO_SRV_ROOT:/srv}
				    header Cache-Control "no-cache"
				    import files
				  }
				"""
			// The default locale is served unprefixed, so its prefixed spelling is an
			// alias and answers 301 rather than a second copy of the document.
			// handle_path strips the matched prefix, leaving {uri} as path AND query —
			// /pt-br/regras?lang=es becomes /regras?lang=es, and `lang` is a wire
			// parameter the redirect has no business dropping. The bare prefix matches
			// no wildcard, so it is rewritten into one rather than redirected on its
			// own: a second `redir` could only name a literal target and would lose
			// the query there (measured, caddy 2.10.0).
			// The entry document lives under shell/ and answers at every route,
			// so its own directory is a location rather than an address: a
			// reader who lands there is served the document and told by the
			// router that /shell/ is no route of this app. It is the app's root
			// they meant.
			_entry: """
				    @entry path /\(E.terminal.surface.entry) /\(strings.TrimSuffix(E.terminal.surface.entry, "index.html"))
				    redir @entry / permanent

				"""
			_alias: [
				if E._shell.i18n != _|_ {"""
					    @unprefixed path /\(E._shell.i18n.locales[E._shell.i18n.default].path)
					    rewrite @unprefixed /\(E._shell.i18n.locales[E._shell.i18n.default].path)/
					    handle_path /\(E._shell.i18n.locales[E._shell.i18n.default].path)/* {
					      redir {uri} permanent
					    }

					"""},
				"",
			][0]
			// The reader's language decided at the door, so a reader whose
			// language is not the address's is answered with the document of
			// their own address rather than one that boots and throws itself
			// away. Answered, not redirected: a 302 is a round trip ahead of
			// every byte of the page, and the terminal restates the address it
			// was answered for (shell.js show) without one. Vary says the
			// unprefixed address is one document per language.
			//
			// This is not a second implementation of negotiateLocale. That
			// function reads navigator.languages — an ordered list with no
			// q-values — and takes the first declared tag, exact before bare
			// language. The capture below is that same rule compiled: one
			// alternation of the declared tags and their languages, longest
			// first, matched leftmost against the header the browser builds from
			// the same ordered list. negotiation_test.ts runs a corpus
			// through both and refuses a disagreement.
			//
			// `?lang=` is excluded: it is the wire's own parameter and the
			// terminal answers it, on the terms a plain route's language gets.
			_defaultAddress: {for r in E._shell.routes {(r.screen): (#address & {route: r, i18n: E._shell.i18n, tag: E._shell.i18n.default}).out}}
			// Caddy path matchers are exact, so a :param segment widens to `*`
			// the way the served matcher list does; an optional one is spelled
			// out, address by address (#addresses).
			_widened: list.FlattenN([for r in E._shell.routes {[
				for a in (#addresses & {pattern: _defaultAddress[r.screen], entries: (#entriesOf & {route: r}).out}).out {
					"/" + strings.Join([
						for seg in strings.Split(strings.TrimPrefix(a, "/"), "/") {
							[if strings.HasPrefix(seg, ":") {"*"}, seg][0]
						},
					], "/")
				},
			]}], 1)
			_branches: [
				for r in E._shell.routes for tag in E._others
				let listed = (#entriesOf & {route: r}).out
				// An optional segment is one matcher per concrete address, each
				// rewritten to the same address in the other spelling.
				let heres = (#addresses & {pattern: _defaultAddress[r.screen], entries: listed}).out
				let theres = (#addresses & {pattern: (#address & {route: r, i18n: E._shell.i18n, "tag": tag}).out, entries: listed}).out
				for i, here in heres
				let there = theres[i]
				let names = (#params & {pattern: here}).out
				let suffix = [if i == 0 {""}, "_\(i)"][0]
				// Segment by segment, because a :param is a whole segment and
				// replacing the "/:" that introduces it would leave its name
				// behind in the pattern.
				let at = [
					if len(names) == 0 {"          path \(here)"},
					"          path_regexp \(r.screen) ^/" + strings.Join([
						for seg in strings.Split(strings.TrimPrefix(here, "/"), "/") {
							[if strings.HasPrefix(seg, ":") {"([^/]+)"}, seg][0]
						},
					], "/") + "$",
				][0]
				// Read back by name: a translated spelling is free to put the
				// same :params in another order.
				let target = [
					if len(names) == 0 {there},
					strings.Join([
						for seg in strings.Split(there, "/") {
							[
								if strings.HasPrefix(seg, ":") {"{re.\(r.screen).\([for i, n in names if n == strings.TrimPrefix(seg, ":") {i + 1}][0])}"},
								seg,
							][0]
						},
					], "/"),
				][0]
				let captures = [for c, l in E._meansLocale if l == tag {c}] {"""
					        @\(r.screen)_\(E._shell.i18n.locales[tag].path)\(suffix) {
					\(at)
					          not query lang=*
					          vars_regexp {re.lang.1} (?i)^(\(strings.Join(captures, "|")))$
					        }
					        rewrite @\(r.screen)_\(E._shell.i18n.locales[tag].path)\(suffix) \(target)
					"""},
			]
			// Caddy refuses an empty path matcher at provision, so a program with
			// no route emits neither this block nor `_rewrite` below.
			_routeless: len(E._shell.routes) == 0
			_negotiate: [
				if E._shell.i18n == _|_ {""},
				if len(E._others) == 0 {""},
				if _routeless {""},
				"""
					    route {
					      @negotiable path \(strings.Join(list.SortStrings([for _, w in _widened {w}]), " "))
					      header @negotiable Vary Accept-Language
					      @lang header_regexp lang Accept-Language (?i)(?:^|,)\\s*(\(strings.Join(E._alternatives, "|")))\\b
					      handle @lang {
					\(strings.Join(_branches, "\n"))
					      }
					    }

					""",
			][0]
			_addressed:   E._addressed
			_routeRegexp: "^(?:" + strings.Join([for a in list.SortStrings(_addressed) {(#routeRegexp & {path: a}).out}], "|") + ")(?:\\?.*)?$"
			// `route`, because caddy orders directives by its own table and the
			// catch-all `handle` sorts ahead of both `handle_path` and `route`:
			// written outside one, the alias is answered 200 by the file server
			// before its redirect is ever reached (measured, caddy 2.10.0). Inside,
			// these run as written, and the path-scoped `handle` blocks above still
			// take their requests first.
			//
			// `@file` ahead of `@route`, and not one `try_files` over both: try_files
			// rewrites to its LAST candidate when none exist, so a single directive
			// naming the entry answers every missing asset with the entry document at
			// 200 instead of 404 (measured, caddy 2.10.0). Here a request that names
			// no file and no route reaches file_server unrewritten, which is the 404
			// a crawler is owed.
			_rewrite: [
				if _routeless {""},
				"""
					      @route expression `{http.request.uri}.matches(\(json.Marshal(_routeRegexp)))`
					      rewrite @route /\(E.terminal.surface.entry)

					""",
			][0]
			_renderedRegexp: "^(?:" + strings.Join([for n in E._onRequest for a in E._spellings[n] {(#routeRegexp & {path: a}).out}], "|") + ")(?:\\?.*)?$"
			_render: [
				if len(E._onRequest) == 0 {""},
				"""
					    @rendered {
					      expression `("{$PRONTO_SSR:0}" == "1" || ("{$PRONTO_SSR:0}" == "probe" && {http.request.header.Pronto-Render} in ["streamed", "buffered"])) && {http.request.uri}.matches(\(json.Marshal(_renderedRegexp)))`
					      not file {
					        root {$PRONTO_SRV_ROOT:/srv}
					        try_files {path} {path}/index.html
					      }
					    }
					    handle @rendered {
					      reverse_proxy {$PRONTO_UPSTREAM_RENDER:render:\(omnishell.#Render.port)} {
					        header_up dapr-app-id render
					        import bounded-render
					      }
					    }

					""",
			][0]
			// The documents rendered before any request, in both slash spellings
			// as `@route` below. Each is a template naming the deployment's
			// origin (`_origin` below), which is what its canonical and
			// alternates are absolute against, answered with its file's
			// validator as the crawler files are (the asset's `templated`).
			// Development enters the browser shell so authored HTML syncs without
			// regenerating these release documents.
			_documentAt: list.SortStrings([
				for a in E.terminal.surface.documents
				let bare = strings.TrimSuffix(a, "/")
				for w in [if bare == "" {"/"}, if bare != "" {bare}, if bare != "" {bare + "/"}] {w},
			])
			_document: [
				if len(_documentAt) == 0 {""},
				"""
					    @developmentDocument {
					      path \(strings.Join(_documentAt, " "))
					      expression `"{$PRONTO_FILE_MODE:release}" == "development"`
					    }
					    rewrite @developmentDocument /\(E.terminal.surface.entry)
					    @document {
					      path \(strings.Join(_documentAt, " "))
					      file {
					        root {$PRONTO_SRV_ROOT:/srv}
					        try_files {path}/index.html
					      }
					    }
					    handle @document {
					      root * {$PRONTO_SRV_ROOT:/srv}
					      header Cache-Control "no-cache"
					      try_files {path}/index.html
					      import templated text/html
					    }

					""",
			][0]
			_served: """
				  route {
				\(_entry)\(_alias)\(_negotiate)\(_render)\(_document)    handle {
				      root * {$PRONTO_SRV_ROOT:/srv}
				      header Cache-Control "no-cache"
				      @file file {path} {path}/index.html
				      rewrite @file {http.matchers.file.relative}
				\(_rewrite)      import files
				    }
				  }
				"""
			// An asset the anchor is absent from indexes out of range here, rather
			// than emitting a proxy that silently 404s every deep link.
			// An app's seed assets are its own server's, in a cluster: not the blob plane's.
			if E.code.capabilities.seedAssets != _|_ {_doorAnchored: true & strings.Contains(_caddyfileAsset, "  handle /blobs/* {")}
			_assetsDoor: [
				if E.code.capabilities.seedAssets != _|_ {strings.Replace(_caddyfileAsset, "  handle /blobs/* {", "  handle /seed-assets/* {\n    reverse_proxy {$PRONTO_UPSTREAM_ASSETS:assets:8787}\n  }\n  handle /blobs/* {", 1)},
				_caddyfileAsset,
			][0]
			_accountsOnly: [if E.code.capabilities.auth != _|_ if E.code.capabilities.auth.guests != _|_ if !E.code.capabilities.auth.guests {true}, false][0]
			_accountCheck: "\n    forward_auth {$PRONTO_UPSTREAM_AUTH:auth:9999} {\n      uri /auth/account/verify\n      header_up dapr-app-id auth\n      import bounded-auth\n    }"
			_privateBlobs: _accountsOnly || E.code.capabilities.privateBlobs
			_door: string
			if !_privateBlobs {_door: _assetsDoor}
			if _privateBlobs {
				_blobPrefix: strings.SplitN(_assetsDoor, "  handle /blobs/* {", 2)[0]
				_blobSuffix: strings.SplitN(_assetsDoor, "  handle /health {", 2)[1]
				// Under admission {guests: true} the auth service mints a guest
				// only unadmitted, for a client that is no browser (a paired
				// device); admit_session decides what it reaches, so the door
				// lets /auth/guest through.
				_admittedGuests: [if E.code.capabilities.auth.admission != _|_ if (E.code.capabilities.auth.admission & {guests: true}) != _|_ {true}, false][0]
				_personDoor: [
					if _admittedGuests {_blobPrefix},
					strings.Replace(_blobPrefix, "  handle /auth/* {", "  handle /auth/* {\n    @guestRegistration path /auth/guest\n    respond @guestRegistration 403", 1),
				][0]
				_crudDoor: strings.Replace(_personDoor, "  handle /crud/* {", "  handle /crud/* {" + _accountCheck, 1)
				_claimDoor: strings.Replace(_crudDoor, "  handle /blob-claim/* {\n    route {", "  handle /blob-claim/* {\n    route {" + _accountCheck, 1)
				// With guests, only reads change: /crud, /auth and uploads stay open.
				_gated: [if _accountsOnly {_claimDoor}, _blobPrefix][0]
				_uploadAccount: "        forward_auth {$PRONTO_UPSTREAM_AUTH:auth:9999} {\n          uri /auth/account/verify\n          header_up dapr-app-id auth\n          import bounded-auth\n        }\n"
				_uploadAnchored: true & strings.Contains(_privateBlobDoor, _uploadAccount)
				_readDoor: [if _accountsOnly {_privateBlobDoor}, strings.Replace(_privateBlobDoor, _uploadAccount, "", 1)][0]
				_door: strings.Replace(_gated, "@withoutAuthCookies not path /auth/*", "@withoutAuthCookies not path /auth/* /blobs/*", 1) + _readDoor + "  handle /health {" + _blobSuffix
			}
			_split: strings.SplitN(_door, _anchor, 2)
			// A realm's document is its own protection domain behind an opaque
			// origin (or a dedicated subdomain origin), under whatever policy it
			// states; the terminal's policy is the app's. An agent shares this
			// origin, so it runs under the app's policy, started from a blob: of
			// its bytes.
			_unitPaths: list.SortStrings([for f, _ in {
				for _, v in E.code.capabilities.vendored if v.isolation == "realm"
				for f in v.files {(f): true}
			} {"/\(f)"}])
			_subdomains: (#doorFrames & {vendored: E.code.capabilities.vendored, app: E.code.meta.name}).labels
			// A presenter's worker script answers with the presenter's own
			// policy, which governs the worker it starts.
			_presenterAt: [if E._shell.presenter != _|_ {"/omnishell/interpreter/presenter.js"}]
			// A provider's own button is the auth service's page, under the
			// policy it states: Google's script needs markup sinks the
			// terminal's Trusted Types withhold.
			_buttonsAt: [if E.code.capabilities.auth != _|_ if E.code.capabilities.auth.provider != _|_ for p, v in E.code.capabilities.auth.provider if v.credential != _|_ {"/auth/oidc/\(p)/button"}]
			// The tag frame carries its own policy as its meta.
			_tagFrameAt: [if E._envelope.googleTag.enabled {"/\(E._envelope.googleTag.frame)"}]
			// Door hatches serve upstream responses that carry their own CSP (such as
			// OAuth /start and /consent pages), so @terminal excludes their routes.
			_doorPaths: [for _, h in E.code.capabilities.hatches if h.door != _|_ for r in h.door._allRoutes for p in [r, "\(r)/*"] {p}]
			_fenced:    list.Concat([_unitPaths, _presenterAt, _buttonsAt, _tagFrameAt, _doorPaths])
			_security: [if E.terminal.surface.contentSecurityPolicy != _|_ {
				// The ladder's pages answer with their own policy (E._ladderPolicy),
				// so the terminal's names every path but theirs.
				let matcher = "  @terminal not path \(strings.Join(list.Concat([["/docs/*"], _fenced]), " "))\n  header @terminal"
				let ladder = "  @ladder path /docs/*\n  header @ladder Content-Security-Policy \(json.Marshal(E._ladderPolicy))\n"
				let presenter = [for p in _presenterAt {"  @presenter path \(p)\n  header @presenter Content-Security-Policy \(json.Marshal(E._shell.presenter.policy))\n"}]

				// What the presenter's script-src 'self' admits is answered
				// from a file the door holds, never by an upstream.
				let scripted = [for p in _presenterAt {"  @scripted {\n    header_regexp Sec-Fetch-Dest ^(\(strings.Join(E._shell.presenter.scripted, "|")))$\n    not file {\n      root {$PRONTO_SRV_ROOT:/srv}\n    }\n  }\n  handle @scripted {\n    respond \"\" 403\n  }\n"}]

				// A door built as a release names the inline scripts its documents
				// run; an addressed file never changes, so it is never revalidated.
				let policy = [if E.cluster.meta.served != _|_ {strings.Replace(E._doorPolicy, "script-src 'self'", "script-src 'self' {$PRONTO_RELEASE_SCRIPTS}", 1)}, E._doorPolicy][0]
				let doorHeaderPolicy = "\(policy); frame-ancestors 'none'"

				// A realm's document is isolated by the seat's sandbox; loaded any
				// other way it would run at this origin under no policy. So it
				// carries the same sandbox itself (omnishell hatch.js SANDBOX), and
				// only this app may frame it. A subdomain realm relaxes to
				// allow-same-origin only when requested on its dedicated host.
				let realms = [if len(_unitPaths) > 0 {"  @realm path \(strings.Join(_unitPaths, " "))\n  header @realm Content-Security-Policy \"sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'\"\n"}, ""][0]
				let subdomainRealms = strings.Join([for s in _subdomains {
					let m = "subdomain_realm_\(strings.Replace(s, "-", "_", -1))"
					let paths = list.SortStrings([for f, _ in {
						for _, v in E.code.capabilities.vendored if v.isolation == "realm" if v.subdomain != _|_ if v.subdomain == s
						for f in v.files {(f): true}
					} {"/\(f)"}])
					"  @\(m) {\n    header_regexp Host ^\(s)\\.\n    path \(strings.Join(paths, " "))\n  }\n  header @\(m) Content-Security-Policy \"sandbox allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self' {$ORIGIN}\"\n"
				}], "")
				let immutable = [if E.cluster.meta.served != _|_ {"  @immutable path_regexp /_immutable-[0-9a-f]{64}-[^/]*$\n  header @immutable >Cache-Control \"public, max-age=31536000, immutable\"\n"}, ""][0]
				"\(matcher) Content-Security-Policy \(json.Marshal(doorHeaderPolicy))\n  header @terminal X-Frame-Options \"DENY\"\n\(ladder)\(realms)\(subdomainRealms)\(strings.Join(presenter, ""))\(strings.Join(scripted, ""))\(immutable)"
			}, ""][0]
			// A container hatch's door route, ahead of the platform's own
			// routes' tail: dialed like every upstream, at its
			// PRONTO_UPSTREAM_<HATCH> when set, under the `hatch` hop's bound.
			_doorAnchor: "  handle /health {\n"
			// The terminal's events, held to the batch's bound in bytes here and
			// to its shape and count by Vector's decoder. A refused body is left
			// unread, so a 413 closes the connection: kept alive, the rest of the
			// body would be read as the next request. handle_errors is the
			// site's, so this closes on any 413 the door answers; /e's is the one
			// the door is sure to answer.
			// X-Forwarded-For is the one client address Vector's throttle keys on.
			// A body with a Content-Encoding is refused 415: Vector would inflate
			// it past the bound, which holds on the bytes the door reads.
			_eventsDoor: [if E.code.meta.events != _|_ {
				"""
					  handle_errors 413 {
					    respond 413 {
					      close
					    }
					  }
					  handle /e {
					    @encoded header Content-Encoding *
					    respond @encoded 415 {
					      close
					    }
					    request_body {
					      max_size \(_eventsShape.maxBytes)
					    }
					    reverse_proxy {$PRONTO_UPSTREAM_EVENTS:vector:\(mecha.#EventsPort)} {
					      header_up dapr-app-id vector
					      header_up X-Forwarded-For {client_ip}
					      import bounded-events
					    }
					  }

					"""
			}, ""][0]
			_doors: strings.Join([for hn, h in E.code.capabilities.hatches if h.door != _|_ {
				let matcher = "door_\(strings.Replace(hn, "-", "_", -1))"
				let upstream = "PRONTO_UPSTREAM_\(strings.ToUpper(strings.Replace(hn, "-", "_", -1)))"
				"""
					  @\(matcher) path \(strings.Join([for r in h.door._allRoutes {"\(r) \(r)/*"}], " "))
					  handle @\(matcher) {
					    reverse_proxy {$\(upstream):\(hn):\(h.door.port)} {
					      header_up dapr-app-id \(hn)
					      import bounded-hatch
					    }
					  }

					"""
			}], "")
			// How a value PostgREST reads as a filter opens (its pOpExpr, in
			// src/library/PostgREST/ApiRequest/QueryParams.hs at the version
			// cluster.cue pins): `not.`, an operator, a quantifier or a
			// language where it takes one, and the dot. Asked of a function
			// by GET, such a value is no argument: the function is called
			// without it, by its default where it has one, and what it returns
			// is filtered. So no rewrite answers a request whose value, placed
			// by a function's destination, opens so.
			// rewrites.integration.test.ts holds this to PostgREST.
			_rewriteOperand: "^(?:not\\.|in\\.|is\\.|isdistinct\\.|(?:fts|plfts|phfts|wfts)(?:\\([\\pL0-9_ $]+\\))?\\.|(?:neq|cs|cd|ov|sl|sr|nxr|nxl|adj)\\.|(?:eq|gte|gt|lte|lt|like|ilike|match|imatch)(?:\\((?:any|all)\\))?\\.)"
			// An app's rewrite (#Rewrite), beside the hatches' doors: the source's
			// parameters captured, and the destination asked of crud as /crud
			// itself asks it. What the client asked is stated in the headers
			// forward_auth states it in, set on the upstream request as
			// forward_auth sets them: never the client's own, and past the
			// hop-by-hop headers its Connection names for removal. The URI
			// is the request target as sent, not the cleaned and decoded path
			// that matched. A function is called by GET or POST alone, so a
			// PUT, PATCH or DELETE reaches one as a POST; and its arguments
			// are not a query's, so the client's query reaches it in
			// X-Forwarded-Uri alone.
			_rewriteDoors: strings.Join([if E.code.state.rewrites != _|_ for rn, r in E.code.state.rewrites {
				let matcher = "rewrite_\(strings.Replace(rn, "-", "_", -1))"
				let params = [if strings.Contains(r.source, ":") for m in regexp.FindAll(":[a-z][A-Za-z0-9_]*", r.source, -1) {m}]

				// A `has` item (#RewriteHas) is a regular expression over
				// the key's decoded value, whose groups are parameters as
				// the source's are, a key with no expression naming its own
				// by its letters. Every item is one condition of the
				// matcher's expression, since two `vars_regexp` matchers in
				// one set are either, not both. A key sent twice, however
				// it is escaped, meets none: the door would read its values
				// as one, joined. Nor does a value a function's destination
				// places that PostgREST would read as a filter (_rewriteOperand).
				let has = [if r.has != _|_ for i, h in r.has {
					name:    "\(matcher)_has\(i)"
					value:   "{http.request.uri.query.\(h.key)}"
					pattern: [if h.value != _|_ {"^(?:\(h.value))$"}, "(?s)^(.+)$"][0]
					key:     strings.Join([for j, c in strings.Runes(h.key) {"(?:\(regexp.QuoteMeta(strings.SliceRunes(h.key, j, j+1)))|%(?i:\(strconv.FormatInt(c, 16))))"}], "")
					groups:  [if h.value == _|_ if h.key =~ "[A-Za-z]" {name: ":\(regexp.ReplaceAll("[^A-Za-z]", h.key, ""))", group: "1"}, if h.value != _|_ for g, _ in regexp.FindNamedSubmatch("(?:\(h.value))?", "") {name: ":\(g)", group: g}]
				}]
				let tokens = regexp.FindAll("::|[A-Za-z0-9_]+::?[A-Za-z0-9_]*|:[A-Za-z][A-Za-z0-9_]*|[A-Za-z0-9_]+|[^:A-Za-z0-9_]+|:", strings.TrimPrefix(r.destination, "/crud"), -1)
				let _tokenSet = {for tk in tokens {(tk): true}}

				// A source's parameter a function's destination places is held
				// to the same, read from the path as the matcher reads it: the
				// expression matches the path itself, since one condition does
				// not see what another matcher of the set captured.
				let guarded = [if strings.HasPrefix(r.destination, "/crud/rpc/") for i, p in params if _tokenSet[p] != _|_ {"!{http.regexp.\(matcher)_path.\(i+1)}.matches(r\"\(_rewriteOperand)\")"}]
				let terms = [if len(guarded) > 0 {"path_regexp('\(matcher)_path', r\"^\(regexp.ReplaceAll(":[^/]+", r.source, "([A-Za-z0-9._~-]+)"))$\")"}, for g in guarded {g}, for h in has {"vars_regexp('\(h.name)', '\\x7b\(strings.TrimPrefix(h.value, "{"))', r\"\(h.pattern)\") && \(h.value) != \"\" && !{http.request.uri.query}.matches(r\"(?:^|&)\(h.key)(?:=[^&]*)?&(?:.*&)?\(h.key)(?:[=&]|$)\")" + strings.Join([if strings.HasPrefix(r.destination, "/crud/rpc/") for g in h.groups if _tokenSet[g.name] != _|_ {" && !{http.regexp.\(h.name).\(g.group)}.matches(r\"\(_rewriteOperand)\")"}], "")}]

				// `vars_regexp` is told the placeholder to read as a string,
				// which the expression must hold as written, where a
				// placeholder anywhere else in it is replaced by its value.
				// So its opening brace is spelled \x7b, CEL's own escape: the
				// backslash before a brace that Caddy's expression takes for
				// one is taken first by the import of the snippet this is
				// written in, and the placeholder would be replaced after all.
				// The terms are read in the order written, each match setting
				// its captures before the next term reads them: what the
				// door's Caddy does (cluster.cue pins it), not what CEL
				// promises of `&&`. Read otherwise, a capture would be empty
				// where it is tested and an operand would pass, which
				// rewrites.integration.test.ts refuses.
				let conditions = [if len(terms) > 0 {"    expression `\(strings.Join(terms, " && "))`\n"}, ""][0]
				let placed = strings.Join([for t in tokens {
					[for i, p in params if p == t {"{re.\(matcher).\(i+1)}"}, for h in has for g in h.groups if g.name == t {"{re.\(h.name).\(g.group)}"}, t][0]
				}], "")
				let rpc = strings.HasPrefix(placed, "/rpc/")

				// A rewrite to a path alone keeps the request's query, so a
				// function's ends in the `?` that leaves it none.
				let query = [if rpc if strings.Contains(placed, "?") {""}, if rpc {"?"}, if strings.Contains(placed, "?") {"&{query}"}, "?{query}"][0]
				let gate = [if _accountsOnly {strings.Replace(_accountCheck, "\n", "\n  ", -1)}, ""][0]
				let called = [if rpc {"      @\(matcher)_call method PUT PATCH DELETE\n      method @\(matcher)_call POST\n"}, ""][0]
				let methods = [if r.methods != _|_ {"    method \(strings.Join(r.methods, " "))\n"}, ""][0]
				"""
					  @\(matcher) {
					\(methods)    path_regexp \(matcher) ^\(regexp.ReplaceAll(":[^/]+", r.source, "([A-Za-z0-9._~-]+)"))$
					\(conditions)  }
					  handle @\(matcher) {
					    route {\(gate)
					      request_header -X-Signal-Path
					      request_header -X-Blob-Path
					\(called)      @\(matcher)_post method POST
					      request_header @\(matcher)_post Prefer "return=representation,resolution=ignore-duplicates"
					      rewrite * \(placed)\(query)
					      reverse_proxy {$PRONTO_UPSTREAM_CRUD:crud:3000} {
					        header_up dapr-app-id crud
					        header_up X-Forwarded-Method {http.request.orig_method}
					        header_up X-Forwarded-Uri {http.request.orig_uri}
					        import bounded-crud
					      }
					    }
					  }

					"""
			}], "")
			_subdomainBlocks: strings.Join([for s in _subdomains {
				"\n\(strings.Join([for h in _doorHosts {"https://\(s).\(h):{$CADDY_DOOR_PORT:8443}"}], ", ")) {\n  tls {$CADDY_TLS:internal}\n  import app\n}\n"
			}], "")
			_doorAnchored: true & strings.Contains(_caddyfileAsset, _doorAnchor)
			text:          resilience.caddySnippets + [if E.code.meta.events != _|_ {resilience.eventsSnippet}, ""][0] + strings.Replace(strings.Replace(_split[0]+_served+_split[1], "(app) {\n", "(app) {\n"+_security, 1), _doorAnchor, _eventsDoor+_doors+_rewriteDoors+_doorAnchor, 1) + _subdomainBlocks
		}
		// The crawler files and the documents are caddy templates. `$o` is the
		// deployment's origin, which the door holds — see the Caddyfile for why
		// the build cannot write one instead — and `_o` is how a file names it.
		// Only a file that names an address declares it, so a refusal carries no
		// unread variable.
		_origin: #DocumentTemplate.declare
		_o:      #DocumentTemplate.origin
		// The brief's page (E._briefHtml): a constant, so it rides as an
		// emission rather than an authored file and the sweep owns it.
		"brief.html": {format: "text", text: E._briefHtml}
		"robots.txt": {
			format: "text"
			// An app behind a session is not a site: every address answers with
			// the same login wall, and inviting a crawler in only puts that wall
			// in search results under the app's own name. It names no origin
			// either — the whole of what it has to say is the refusal.
			text: [
				if E._crawled {"""
					\(_origin)
					# @generated by pronto from program.cue — do not edit
					User-agent: *
					Allow: /
					""" + [if E._envelope.sitemap.enabled {"\n\nSitemap: {{$o}}/sitemap.xml\n"}, "\n"][0]},
				"""
					# @generated by pronto from program.cue — do not edit
					User-agent: *
					Disallow: /

					""",
			][0]
		}
		if E._envelope.sitemap.enabled {
			"sitemap.xml": {
				format:      "text"
				_isAdvanced: E._envelope.sitemap.declared
				// One <url> per crawlable route per locale, each carrying the whole
				// alternate set including itself — which is what the protocol asks
				// for: a crawler reaching any one address learns every other, and
				// the three spellings of a page are read as one page rather than as
				// near-duplicates competing with each other.
				_urls: [
					// A route with an optional segment is one page to a crawler, its bare
					// address; its shelves are the same page under other addresses.
					// A shelf is the same page under another address — a crawler is
					// offered the bare one (#addresses's first).
					if !_isAdvanced && E._shell.i18n == _|_ for r in E._crawlable
					let addr = (#addresses & {pattern: (#address & {route: r}).out, entries: (#entriesOf & {route: r}).out}).out[0] {
						"  <url><loc>\(_o)\(addr)</loc></url>"
					},
					if _isAdvanced && E._shell.i18n == _|_ for r in E._crawlable
					let meta = _sitemapRoutes[r.screen]
					let addr = (#addresses & {pattern: (#address & {route: r}).out, entries: (#entriesOf & {route: r}).out}).out[0] {
						strings.Join([
							"  <url>",
							"    <loc>\(_o)\(addr)</loc>",
							"    <changefreq>\(meta.freq)</changefreq>",
							"    <priority>\(meta.priority)</priority>",
							"  </url>",
						], "\n")
					},
					if E._shell.i18n != _|_ for r in E._crawlable for tag in E._locales
					let meta = _sitemapRoutes[r.screen]
					let listed = (#entriesOf & {route: r}).out
					let spelled = {for loc in E._locales {(loc): (#addresses & {pattern: (#address & {route: r, i18n: E._shell.i18n, "tag": loc}).out, entries: listed}).out}}
					let i = 0
					let locAddr = spelled[tag][0] {
						strings.Join(list.Concat([
							[
								"  <url>",
								"    <loc>\(_o)\(locAddr)</loc>",
							],
							[
								if _isAdvanced {"    <changefreq>\(meta.freq)</changefreq>"},
								if _isAdvanced {"    <priority>\(meta.priority)</priority>"},
							],
							[for other in E._locales {
								"    <xhtml:link rel=\"alternate\" hreflang=\"\(other)\" href=\"\(_o)\(spelled[other][i])\"/>"
							}],
							[
								"    <xhtml:link rel=\"alternate\" hreflang=\"x-default\" href=\"\(_o)\(spelled[E._shell.i18n.default][i])\"/>",
								"  </url>",
							],
						]), "\n")
					},
					if _isAdvanced for ext in E._envelope.sitemap.extra {
						let loc = [
							if strings.HasPrefix(ext, "http://") || strings.HasPrefix(ext, "https://") {ext},
							"\(_o)\(ext)",
						][0]
						let locEsc = strings.Replace(
							strings.Replace(
								strings.Replace(
									strings.Replace(
										strings.Replace(loc, "&", "&amp;", -1),
										"<", "&lt;", -1,
									),
									">", "&gt;", -1,
								),
								"\"", "&quot;", -1,
							),
							"'", "&apos;", -1,
						)
						strings.Join([
							"  <url>",
							"    <loc>\(locEsc)</loc>",
							"    <changefreq>monthly</changefreq>",
							"    <priority>0.5</priority>",
							"  </url>",
						], "\n")
					},
				]
				text: strings.Join(list.Concat([
					[
						if len(_urls) > 0 {_origin},
						"<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
						"<!-- @generated by pronto from program.cue — do not edit -->",
						// The xhtml namespace is what the alternates are spelled in,
						// so a single-locale app declares no namespace it never uses.
						[
							if E._shell.i18n != _|_ {"<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\" xmlns:xhtml=\"http://www.w3.org/1999/xhtml\">"},
							"<urlset xmlns=\"http://www.sitemaps.org/schemas/sitemap/0.9\">",
						][0],
					],
					_urls,
					["</urlset>", ""],
				]), "\n")
			}
		}
		".pronto/development/.gitignore": {format: "text", text: "*\n!.gitignore\n"}
		// What an isolate hatch's build writes beside the sources on the local
		// stack, never a source.
		if len([for _, h in E.code.capabilities.hatches if h.kind == "isolate" {h}]) > 0 {
			".isolate/.gitignore": {format: "text", text: "*\n"}
		}
		for _, h in E.code.capabilities.hatches if h.kind == "isolate" if h.uses != _|_
		let N = strings.TrimPrefix(h.uses, "pronto/")
		for f, file in _publishedIsolates[N] {
			".pronto/isolates/\(N)/\(f)": file
		}
		".pronto/development/shell.json": {
			format: "json"
			data:   E._developmentShell
		}
		".pronto/shell/index.json": {
			format: "json"
			data: E._shellIndex & {
				if len(E.terminal.surface.documents) > 0 {documentAddresses: E.terminal.surface.documents}
			}
		}
		for t, s in E._shell.schema {
			".pronto/shell/schema/\(t).json": {
				format: "json"
				data:   s
			}
		}
		for r in E._shell.routes {
			".pronto/shell/routes/\(r.screen).json": {
				format: "json"
				data:   r
			}
		}
		if E._shell.seed != _|_ {
			for t, rows in E._shell.seed {
				".pronto/shell/seed/\(t).jsonl": {
					format: "jsonl"
					data:   rows
				}
			}
		}
		"\(E.terminal.surface.entry)": E._entry & {_policy: E._browserPolicy}
		// What the development door serves for the entry: its policy carries
		// the door's realm frames, which no release's entry does.
		".pronto/development/index.html": E._entry & {_policy: E._doorPolicy}
		"\(E.terminal.surface.css)": {
			format: "css"
			text:   E.terminal.surface.assets.css
		}
		if E.code.surface.splash != _|_ {
			"shell/splash.css": {format: "css", text: E.code.surface.splash.css}
		}
		"\(E.terminal.surface.boot)": {
			format: "js"
			text:   E.terminal.surface.assets.boot
		}
		"\(E.terminal.surface.sw)": {
			format: "js"
			text:   E.terminal.surface.assets.sw
		}
		"shell/design.css": {
			format: "css"
			text:   E._designCss
		}
		for k, f in E._envelope.files {
			(k): f
		}
		for _, s in E.code.surface.screens {
			// A CUE-authored screen (markup) emits its html; an assembly screen
			// is authored at the served path itself.
			if s.markup != _|_ {
				"\(s.files.html)": {format: "html", text: s.markup}
			}
			if s.markup == _|_ {
				"\(s.files.html)": {format: "html", src: s.files.html}
			}
			"\(s.files.css)": {format: "css", src: s.files.css}
			for i in s.files.handlers if E._composedHandlers[i] == _|_ {"\(i)": {format: "jessie", src: i}}
			for i in s.files.adapters if !strings.HasPrefix(i, "/") {"\(i)": {format: "jessie", src: i}}
			if s.files.renderers != _|_ {
				for i in s.files.renderers {"\(i)": {format: "jessie", src: i}}
			}
		}
		for _, pl in E.code.state.pipelines if pl.trigger == "cdc" if pl.raw == _|_ {
			if pl.fold == _|_ {
				"\(pl.transform.src)": {format: "bloblang", src: pl.transform.src}
				"\(pl.shim)":          {format: "js", src: pl.shim}
			}
			if pl.fold != _|_ {
				"\(pl.fold.src)": {format: "js", src: pl.fold.src}
			}
		}
		for _, h in E.code.surface.handlers {
			"\(h.src)": {format: "jessie", src: h.src}
		}
		for _, e in E.code.state.entities for _, v in e.validations {
			"\(v.src)": {format: "jessie", src: v.src}
		}
		// The runtime is fixed by default, and its pieces are owned by their
		// implementations: mecha publishes the virtual cluster as bayt targets,
		// omnishell the virtual terminal, and the build seat is their fixed
		// composition — so the runtime compose is bayt's, under .bayt/. This
		// root exists for what resolves a project by its nearest compose file:
		// sayt's project-dir walk, and every `docker compose up launch` run
		// from the app directory with no -f.
		"compose.yaml": {
			format: "yaml"
			// bayt's aggregate holds no closure, so the project's own includes,
			// mecha's mode file among them, are restated here.
			data: include: [{path: "./.bayt/compose.yaml"}, for i in E.build.project.compose.includes {path: i}]
		}
		// The networks the cluster's targets join, which bayt declares nowhere:
		// the project includes this in every closure, and the root above
		// includes it beside bayt's tree.
		if E.cluster.surface.networks != _|_ {
			"compose.networks.yaml": {
				format: "yaml"
				data: networks: E.cluster.surface.networks
			}
		}
		".pronto/bayt/project.json": {
			format: "json"
			data:   {for k, v in E.build.project if k != "targets" {(k): v}}
		}
		for name, target in E.build.project.targets {
			".pronto/bayt/targets/\(name).json": {
				format: "json"
				data:   target
			}
		}
		// Every deployment's runtime configuration (#Deployments), a whole
		// section each, of which a runtime takes the one PRONTO_DEPLOYMENT names.
		"config.json": {
			format: "json"
			data:   E.code._deployments.config
		}
		"bayt.cue": {
			format: "cue"
			text: """
				// The build graph is authored in program.cue (the build seat) and
				// emitted under .pronto/bayt/, which bayt generate reads and validates
				// through bayt.#render. This file redeclares only the escape-hatch
				// seams.
				package \(E._pkg)

				import (
					mecha "github.com/bonisoft3/pronto/clusters:mecha"
					omnishell "github.com/bonisoft3/pronto/terminals:omnishell"
					prontoloop "github.com/bonisoft3/pronto/loops:sayt"
				)

				_baytProject: ".pronto/bayt"

				\(E._hatchSeam)
				cluster:  mecha.#Cluster
				terminal: omnishell.#Terminal
				loop:     prontoloop.#Loop

				"""
		}
		// Only lint carries rules: the other verbs use their builtins against
		// the files they expect — build/test read .vscode/tasks.json, launch
		// drives compose.yaml's `launch` service convention.
		".say.json": {
			format: "json"
			data:   E.loop.surface.sayYaml
		}
		".vscode/tasks.json": {
			format: "json"
			data:   E.loop.surface.tasksJson
		}

		// The pages, deno, cloudflare and docker ceremonies run release.nu (the
		// loop's release rule), which refuses to run without a goreleaser
		// file: this one is the shim iris uses, builds skipped and the GitHub
		// release disabled, so there is a file to run and nothing to publish.
		// Inert here. k8s releases by its own engine and carries none of it.
		if len([for t in E.code.meta.targets if t == "pages" || t == "deno" || t == "cloudflare" || t == "docker" {t}]) > 0 {
			".goreleaser.yaml": {
				format: "yaml"
				data:   {version: 2, project_name: E.code.meta.name, dist: "dist/goreleaser", builds: [{builder: "zig", skip: true}], release: {disable: true}, changelog: {disable: true}}
			}
		}

		let hasPages = E._targetSet["pages"] != _|_
		let hasCloudflare = E._targetSet["cloudflare"] != _|_
		let hasNative = len(E.code.capabilities.native) > 0
		let hasAndroid = list.Contains(E.code.capabilities.native, "android")
		let hasIos = list.Contains(E.code.capabilities.native, "ios")
		let hasMacos = list.Contains(E.code.capabilities.native, "macos")
		let hasWindows = list.Contains(E.code.capabilities.native, "windows")
		let hasLinux = list.Contains(E.code.capabilities.native, "linux")
		let appDomain = [if E.code.meta.domain != "" {"https://\(E.code.meta.domain)"}, "https://github.com/bonisoft3/\(E.code.meta.name)"][0]
		let appDescription = [if E.code.meta.description != _|_ && E.code.meta.description != "" {E.code.meta.description}, E.code.meta.name][0]

		let hasDesktopArchive = hasLinux || hasWindows
		let desktopArchiveIds = [
			if hasLinux {"\(E.code.meta.name)-linux"},
			if hasWindows {"\(E.code.meta.name)-windows"},
		]

		// Dedicated GoReleaser v2 config for native installers and dev-mode mobile
		// assets. Kept separate from .goreleaser.yaml so sayt release.nu's web
		// deployments never trip over missing native build artifacts.
		if hasNative {
			".goreleaser.native.yaml": {
				format: "yaml"
				data: {
					version:      2
					project_name: E.code.meta.name
					dist:         "dist/goreleaser"
					if hasDesktopArchive {
						builds: [
							if hasLinux {
								id:            "\(E.code.meta.name)-linux"
								goos: ["linux"]
								goarch: ["amd64"]
								binary:        E.code.meta.name
								no_main_check: true
								tool:          "sh"
								command:       "-c"
								flags: [
									"for a in \"$@\"; do if [ \"${prev:-}\" = \"-o\" ]; then mkdir -p \"$(dirname \"$a\")\" && cp dist/linux/\(E.code.meta.name) \"$a\" && chmod +x \"$a\"; exit $?; fi; prev=\"$a\"; done; exit 1",
								]
							},
							if hasWindows {
								id:            "\(E.code.meta.name)-windows"
								goos: ["windows"]
								goarch: ["amd64"]
								binary:        E.code.meta.name
								no_main_check: true
								tool:          "sh"
								command:       "-c"
								flags: [
									"for a in \"$@\"; do if [ \"${prev:-}\" = \"-o\" ]; then mkdir -p \"$(dirname \"$a\")\" && cp dist/windows/\(E.code.meta.name).exe \"$a\"; exit $?; fi; prev=\"$a\"; done; exit 1",
								]
							},
						]
						archives: [{
							id:            "desktop-archives"
							ids:           desktopArchiveIds
							name_template: "{{ .ProjectName }}-{{ .Version }}-{{ .Os }}-{{ .Arch }}"
							formats: ["tar.gz"]
							format_overrides: [{
								goos: "windows"
								formats: ["zip"]
							}]
							files: [{
								src: "share/**"
							}]
						}]
						nfpms: [
							if hasLinux {
								id:                 "\(E.code.meta.name)-linux"
								ids:                ["\(E.code.meta.name)-linux"]
								package_name:       E.code.meta.name
								file_name_template: "{{ .ProjectName }}-{{ .Version }}-linux-{{ .Arch }}"
								homepage:           appDomain
								maintainer:         "bonisoft3"
								description:        appDescription
								license:            "MIT"
								bindir:             "/usr/bin"
								formats: ["deb", "rpm"]
								contents: [
									{src: "scripts/\(E.code.meta.name).desktop", dst: "/usr/share/applications/\(E.code.meta.name).desktop"},
									{src: "share/**", dst: "/usr/share/\(E.code.meta.name)"},
								]
							},
							if hasWindows {
								id:                 "\(E.code.meta.name)-windows"
								ids:                ["\(E.code.meta.name)-windows"]
								package_name:       E.code.meta.name
								file_name_template: "{{ .ProjectName }}-{{ .Version }}-windows-{{ .Arch }}"
								homepage:           appDomain
								maintainer:         "bonisoft3"
								description:        appDescription
								license:            "MIT"
								bindir:             "/"
								formats: ["msix"]
								contents: [
									{src: "share/**", dst: "share"},
									{src: "scripts/\(E.code.meta.name)-logo.png", dst: "Assets/logo.png"},
								]
								msix: {
									publisher: "CN=bonisoft3"
									properties: {
										display_name:           E.code.meta.name
										publisher_display_name: "bonisoft3"
										logo:                   "Assets/logo.png"
									}
									applications: [{
										id:          E.code.meta.name
										executable:  "\(E.code.meta.name).exe"
										entry_point: "Windows.FullTrustApplication"
										visual_elements: {
											display_name:       E.code.meta.name
											description:        appDescription
											square150x150_logo: "Assets/logo.png"
											square44x44_logo:   "Assets/logo.png"
										}
									}]
									capabilities: restricted: ["runFullTrust"]
								}
							},
						]
					}
					if !hasDesktopArchive {
						builds: [{skip: true}]
					}
					checksum: {
						name_template: "checksums.txt"
						algorithm:     "sha256"
					}
					changelog: {
						use: "git"
					}
					release: {
						disable:    false
						draft:      false
						prerelease: "auto"
						mode:       "replace"
						extra_files: [
							{glob: "dist/release/*"},
						]
					}
				}
			}
		}

		// The mirror release: the workflow bundles and deploys the app on its
		// mirror, where copybara moves it to the root GitHub reads.
		if hasPages || hasCloudflare || hasNative {
			// An app at the mirror's root releases from there.
			let pagesDir = [if E.build.project.dir != "" {"\n        working-directory: \(E.build.project.dir)"}, ""][0]
			let pagesPrefix = [if E.build.project.dir != "" {"\(E.build.project.dir)/"}, ""][0]
			let releaseWorkdir = [if E.build.project.dir != "" {E.build.project.dir}, "."][0]

			// The app's tools, the runtime among them, are its pinned releases,
			// which setup installs.
			let pagesSetup = "\n      - run: sayt setup\(pagesDir)"

			let pagesJob = """
				  pages-build:
				    runs-on: ubuntu-24.04
				    steps:
				      - uses: actions/checkout@v7
				      # The released sayt at the version the toolchain pins, its mise cached.
				      - uses: bonisoft3/sayt/.github/actions/sayt/install@v\(distribution.#SaytVersion)
				        with:
				          version: v\(distribution.#SaytVersion)\(pagesSetup)
				      - run: sayt release@pages --snapshot --base="/${GITHUB_REPOSITORY##*/}"\(pagesDir)
				      - uses: actions/configure-pages@v6
				      - uses: actions/upload-pages-artifact@v5
				        with:
				          path: \(pagesPrefix)dist/browser
				  pages:
				    needs: pages-build
				    runs-on: ubuntu-24.04
				    environment:
				      name: github-pages
				      url: ${{ steps.deploy.outputs.page_url }}
				    steps:
				      - id: deploy
				        uses: actions/deploy-pages@v5
				      - uses: actions/checkout@v7
				      - uses: actions/download-artifact@v8
				        with:
				          name: github-pages
				          path: ${{ runner.temp }}/pages-artifact
				      - run: |
				          mkdir -p dist/browser
				          tar -xf "${{ runner.temp }}/pages-artifact/artifact.tar" -C dist/browser
				          rm -rf "${{ runner.temp }}/pages-artifact"\(pagesDir)
				      - uses: bonisoft3/sayt/.github/actions/sayt/install@v\(distribution.#SaytVersion)
				        with:
				          version: v\(distribution.#SaytVersion)\(pagesSetup)
				      - run: sayt verify@pages --target="${{ steps.deploy.outputs.page_url }}"\(pagesDir)
				"""

			let accountKeys = {CLOUDFLARE_API_TOKEN: true, CLOUDFLARE_ACCOUNT_ID: true}
			let releaseKeys = {
				accountKeys
				JWT_SECRET: true
				for _, h in E.code.capabilities.hatches if h.edge != _|_ for binding in h.edge.environment {(binding): true}
				for k in (#ProviderKeys & {code: E.code}).out {(k): true}
				if E.code._deployments.deployments.cloudflare.secrets != _|_ {SOPS_AGE_KEY: true}
			}
			let stepEnv = {keys: {[string]: true}, out: "\n        env:" + strings.Join([for k, _ in keys {
				if k == "SOPS_AGE_KEY" {"\n          SOPS_AGE_KEY: |-\n            ${{ secrets.SOPS_AGE_KEY }}\n            ${{ secrets.SOPS_AGE_KEY_PQ }}"}
				if k != "SOPS_AGE_KEY" {"\n          \(k): ${{ secrets.\(k) }}"}
			}], "")}
			let accountEnv = (stepEnv & {keys: accountKeys}).out
			let releaseEnv = (stepEnv & {keys: releaseKeys}).out
			// Verification lists the dispatcher's secret names through Wrangler.
			let verifyEnv = [if E.files[".pronto/airlock/effects.json"] != _|_ {accountEnv}, ""][0]
			let cloudflareJob = """
				  cloudflare:
				    runs-on: ubuntu-24.04
				    steps:
				      - uses: actions/checkout@v7
				      # The released sayt at the version the toolchain pins, its mise cached.
				      - uses: bonisoft3/sayt/.github/actions/sayt/install@v\(distribution.#SaytVersion)
				        with:
				          version: v\(distribution.#SaytVersion)\(pagesSetup)
				      - name: Check deployment credentials\(accountEnv)
				        run: |
				          : "${CLOUDFLARE_API_TOKEN:?Set CLOUDFLARE_API_TOKEN}"
				          : "${CLOUDFLARE_ACCOUNT_ID:?Set CLOUDFLARE_ACCOUNT_ID}"
				      - run: sayt release@cloudflare\(pagesDir)\(releaseEnv)
				      - run: sayt verify@cloudflare --target="$(cat dist/cloudflare/origin.txt)"\(pagesDir)\(verifyEnv)
				"""

			let nativeBuildIf = "(startsWith(github.ref, 'refs/tags/v') && endsWith(github.ref, '.0.0') && github.ref != 'refs/tags/v0.0.0') || (github.event_name == 'workflow_dispatch' && inputs.native == true)"
			let nativeReleaseIf = "startsWith(github.ref, 'refs/tags/v') && ((endsWith(github.ref, '.0.0') && github.ref != 'refs/tags/v0.0.0') || (github.event_name == 'workflow_dispatch' && inputs.native == true))"

			let macosJob = """
				  build-macos:
				    if: \(nativeBuildIf)
				    runs-on: macos-15
				    steps:
				      - uses: actions/checkout@v7
				      - uses: bonisoft3/sayt/.github/actions/sayt/install@v\(distribution.#SaytVersion)
				        with:
				          version: v\(distribution.#SaytVersion)\(pagesSetup)
				      - uses: dtolnay/rust-toolchain@stable
				      - name: Build macOS installer and archive
				        run: |
				          VER="${GITHUB_REF_NAME:-0.0.0-dev}"
				          VER="${VER#v}"
				          mkdir -p dist/release
				          APEXRUN_VERSION="${VER}" ./build-mac-app.sh --version "${VER}" --dmg "dist/release/\(E.code.meta.name)-${VER}-macos-arm64.dmg" --zip "dist/release/\(E.code.meta.name)-${VER}-macos-arm64.zip"\(pagesDir)
				      - uses: actions/upload-artifact@v7
				        with:
				          name: release-macos
				          path: \(pagesPrefix)dist/release/*
				"""

			let iosJob = """
				  build-ios:
				    if: \(nativeBuildIf)
				    runs-on: macos-15
				    steps:
				      - uses: actions/checkout@v7
				      - uses: bonisoft3/sayt/.github/actions/sayt/install@v\(distribution.#SaytVersion)
				        with:
				          version: v\(distribution.#SaytVersion)\(pagesSetup)
				      - uses: dtolnay/rust-toolchain@stable
				        with:
				          targets: aarch64-apple-ios,aarch64-apple-ios-sim
				      - name: Build iOS dev-mode assets
				        run: |
				          VER="${GITHUB_REF_NAME:-0.0.0-dev}"
				          VER="${VER#v}"
				          mkdir -p dist/release
				          if [ -x scripts/build-ios-dev.sh ]; then
				            APEXRUN_VERSION="${VER}" ./scripts/build-ios-dev.sh dist/release
				          else
				            sayt build@ios
				            (cd dist/ios && swift build)
				            (cd dist/ios && zip -qr "../release/\(E.code.meta.name)-${VER}-ios-dev-project.zip" . -x '.build/*' '*/.build/*' '.swiftpm/*')
				          fi\(pagesDir)
				      - uses: actions/upload-artifact@v7
				        with:
				          name: release-ios
				          path: \(pagesPrefix)dist/release/*
				"""

			let windowsShareBlock = [
				if !hasLinux {
					"""
					          $pronto = if ($env:PRONTO_DIR -and (Test-Path $env:PRONTO_DIR)) { $env:PRONTO_DIR } else { (mise where github:bonisoft3/pronto).Trim() }
					          deno run -A --config "$pronto/bundle/deno.json" "$pronto/bundle/native.ts" . --platform desktop-share --omnishell $omnishell --out dist/share
					"""
				},
				"",
			][0]
			let windowsShareSection = [if windowsShareBlock != "" {"\n\(windowsShareBlock)"}, ""][0]
			let windowsShareUpload = [
				if !hasLinux {
					"""
					      - uses: actions/upload-artifact@v7
					        with:
					          name: release-desktop-share
					          path: \(pagesPrefix)dist/share
					"""
				},
				"",
			][0]
			let windowsShareUploadSection = [if windowsShareUpload != "" {"\n\(windowsShareUpload)"}, ""][0]

			let windowsJob = """
				  build-windows:
				    if: \(nativeBuildIf)
				    runs-on: windows-latest
				    steps:
				      - uses: actions/checkout@v7
				      - name: Setup sayt and toolchain (Windows)
				        shell: pwsh
				        env:
				          SAYT_VERSION: v\(distribution.#SaytVersion)
				          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
				        run: |
				          $wsDrive = [IO.Path]::GetPathRoot($env:GITHUB_WORKSPACE)
				          $miseRoot = if ($env:RUNNER_TEMP -and ([IO.Path]::GetPathRoot($env:RUNNER_TEMP) -eq $wsDrive)) {
				            Join-Path $env:RUNNER_TEMP "mise"
				          } else {
				            Join-Path $wsDrive "mise-ci"
				          }
				          $env:MISE_DATA_DIR = Join-Path $miseRoot "data"
				          $env:MISE_CACHE_DIR = Join-Path $miseRoot "cache"
				          $env:MISE_STATE_DIR = Join-Path $miseRoot "state"
				          "MISE_DATA_DIR=$($env:MISE_DATA_DIR)" | Out-File -FilePath $env:GITHUB_ENV -Append -Encoding utf8
				          "MISE_CACHE_DIR=$($env:MISE_CACHE_DIR)" | Out-File -FilePath $env:GITHUB_ENV -Append -Encoding utf8
				          "MISE_STATE_DIR=$($env:MISE_STATE_DIR)" | Out-File -FilePath $env:GITHUB_ENV -Append -Encoding utf8
				          $env:MISE_TRUSTED_CONFIG_PATHS = $env:GITHUB_WORKSPACE
				          $env:MISE_WINDOWS_SHIM_MODE = "file"
				          "MISE_TRUSTED_CONFIG_PATHS=$($env:GITHUB_WORKSPACE)" | Out-File -FilePath $env:GITHUB_ENV -Append -Encoding utf8
				          "MISE_WINDOWS_SHIM_MODE=file" | Out-File -FilePath $env:GITHUB_ENV -Append -Encoding utf8
				          if (Test-Path ./saytw.ps1) {
				            ./saytw.ps1 setup
				          } else {
				            $tmp = Join-Path $env:RUNNER_TEMP "saytw.ps1"
				            Invoke-WebRequest -Uri "https://raw.githubusercontent.com/bonisoft3/sayt/v\(distribution.#SaytVersion)/saytw.ps1" -OutFile $tmp
				            & $tmp setup
				          }
				          if ($LASTEXITCODE) { exit $LASTEXITCODE }
				          $paths = @(
				            (Join-Path $env:LOCALAPPDATA "sayt"),
				            (Join-Path $env:MISE_DATA_DIR "shims"),
				            ([IO.Path]::Combine($env:LOCALAPPDATA, "mise", "shims")),
				            ([IO.Path]::Combine($env:USERPROFILE, ".local", "share", "mise", "shims"))
				          ) + (Get-ChildItem -Path (Join-Path $env:LOCALAPPDATA "sayt") -Filter "mise-*" -Directory -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
				          foreach ($d in $paths) {
				            if (Test-Path $d) { $d | Out-File -FilePath $env:GITHUB_PATH -Append -Encoding utf8 }
				          }\(pagesDir)
				      - uses: dtolnay/rust-toolchain@stable
				      - name: Build Windows binary
				        shell: pwsh
				        run: |
				          if (Test-Path scripts/prepare-native.ts) {
				            mise exec -- deno run -A scripts/prepare-native.ts
				            if ($LASTEXITCODE) { exit $LASTEXITCODE }
				          }
				          $omnishell = if ($env:OMNISHELL_DIR -and (Test-Path $env:OMNISHELL_DIR)) { $env:OMNISHELL_DIR } elseif (Test-Path ../../plugins/omnishell/desktop) { (Resolve-Path ../../plugins/omnishell).Path } else { (mise where github:bonisoft3/omnishell).Trim() }
				          $buildDir = (Resolve-Path desktop).Path
				          $tmpStage = $null
				          if (-not (Test-Path ../../plugins/omnishell/desktop)) {
				            $tmpStage = Join-Path ([System.IO.Path]::GetTempPath()) ("desktop-" + [System.Guid]::NewGuid().ToString("N"))
				            New-Item -ItemType Directory -Force -Path $tmpStage | Out-Null
				            Copy-Item -Recurse -Force desktop/* $tmpStage
				            Remove-Item -Recurse -Force (Join-Path $tmpStage "target") -ErrorAction SilentlyContinue
				            $cargoToml = Join-Path $tmpStage "Cargo.toml"
				            $omSlash = $omnishell.Replace([string][char]92, "/")
				            (Get-Content $cargoToml -Raw).Replace("../../../plugins/omnishell/desktop/", "$omSlash/desktop/") | Set-Content $cargoToml -Encoding UTF8
				            $buildDir = $tmpStage
				          }
				          try {
				            Push-Location $buildDir
				            cargo build --release --bin \(E.code.meta.name)
				            if ($LASTEXITCODE) { exit $LASTEXITCODE }
				          } finally {
				            Pop-Location
				          }
				          New-Item -ItemType Directory -Force -Path dist/windows | Out-Null
				          Copy-Item -Force (Join-Path $buildDir "target/release/\(E.code.meta.name).exe") "dist/windows/\(E.code.meta.name).exe"
				          if ($tmpStage) { Remove-Item -Recurse -Force $tmpStage }\(windowsShareSection)\(pagesDir)
				      - uses: actions/upload-artifact@v7
				        with:
				          name: release-windows-bin
				          path: \(pagesPrefix)dist/windows\(windowsShareUploadSection)
				"""

			let linuxJob = """
				  build-linux:
				    if: \(nativeBuildIf)
				    runs-on: ubuntu-24.04
				    steps:
				      - uses: actions/checkout@v7
				      - uses: bonisoft3/sayt/.github/actions/sayt/install@v\(distribution.#SaytVersion)
				        with:
				          version: v\(distribution.#SaytVersion)\(pagesSetup)
				      - uses: dtolnay/rust-toolchain@stable
				      - name: Build Linux binary and desktop share bundle
				        run: |
				          if [ -f scripts/prepare-native.ts ]; then deno run -A scripts/prepare-native.ts; fi
				          OMNISHELL_DIR="${OMNISHELL_DIR:-$( [ -d ../../plugins/omnishell/desktop ] && (cd ../../plugins/omnishell && pwd) || mise where github:bonisoft3/omnishell )}"
				          PRONTO_DIR="${PRONTO_DIR:-$( [ -d ../../plugins/pronto/bundle ] && (cd ../../plugins/pronto && pwd) || mise where github:bonisoft3/pronto )}"
				          BUILD_DIR="desktop"
				          TMP_STAGE=""
				          if [ ! -d ../../plugins/omnishell/desktop ]; then
				            TMP_STAGE="$(mktemp -d)"
				            trap 'rm -rf "${TMP_STAGE}"' EXIT
				            cp -R desktop/. "${TMP_STAGE}/"
				            rm -rf "${TMP_STAGE}/target"
				            python3 -c 'import pathlib, sys; p = pathlib.Path(sys.argv[1]) / "Cargo.toml"; p.write_text(p.read_text().replace("../../../plugins/omnishell/desktop/", sys.argv[2] + "/desktop/"))' "${TMP_STAGE}" "${OMNISHELL_DIR}"
				            BUILD_DIR="${TMP_STAGE}"
				          fi
				          (cd "${BUILD_DIR}" && cargo build --release --bin \(E.code.meta.name))
				          rm -rf dist/linux dist/share
				          mkdir -p dist/linux
				          cp "${BUILD_DIR}/target/release/\(E.code.meta.name)" "dist/linux/\(E.code.meta.name)"
				          chmod +x "dist/linux/\(E.code.meta.name)"
				          deno run -A --config "${PRONTO_DIR}/bundle/deno.json" "${PRONTO_DIR}/bundle/native.ts" . --platform desktop-share --omnishell "${OMNISHELL_DIR}" --out dist/share\(pagesDir)
				      - uses: actions/upload-artifact@v7
				        with:
				          name: release-linux-bin
				          path: \(pagesPrefix)dist/linux
				      - uses: actions/upload-artifact@v7
				        with:
				          name: release-desktop-share
				          path: \(pagesPrefix)dist/share
				"""

			let androidJob = """
				  build-android:
				    if: \(nativeBuildIf)
				    runs-on: ubuntu-24.04
				    steps:
				      - uses: actions/checkout@v7
				      - uses: actions/setup-java@v5
				        with:
				          distribution: temurin
				          java-version: '21'
				      - uses: bonisoft3/sayt/.github/actions/sayt/install@v\(distribution.#SaytVersion)
				        with:
				          version: v\(distribution.#SaytVersion)\(pagesSetup)
				      - name: Build Android dev-mode APK
				        run: |
				          VER="${GITHUB_REF_NAME:-0.0.0-dev}"
				          VER="${VER#v}"
				          mkdir -p dist/release
				          if [ -f scripts/prepare-native.ts ]; then deno run -A scripts/prepare-native.ts; fi
				          sayt build@android
				          mkdir -p "${HOME}/.gradle"
				          grep -qxF 'android.useAndroidX=true' "${HOME}/.gradle/gradle.properties" 2>/dev/null || echo 'android.useAndroidX=true' >> "${HOME}/.gradle/gradle.properties"
				          (cd dist/android && ANDROID_VERSION_NAME="${VER}" ./gradlew :app:assembleDebug --no-daemon --stacktrace -Pandroid.useAndroidX=true)
				          cp dist/android/app/build/outputs/apk/debug/app-debug.apk "dist/release/\(E.code.meta.name)-${VER}-android-dev.apk"\(pagesDir)
				      - uses: actions/upload-artifact@v7
				        with:
				          name: release-android
				          path: \(pagesPrefix)dist/release/*
				"""

			let nativeNeeds = [
				if hasMacos {"build-macos"},
				if hasIos {"build-ios"},
				if hasWindows {"build-windows"},
				if hasLinux {"build-linux"},
				if hasAndroid {"build-android"},
			]
			let nativeDownloads = strings.Join([
				for pair in [
					if hasMacos {{art: "release-macos", dst: "\(pagesPrefix)dist/release"}},
					if hasIos {{art: "release-ios", dst: "\(pagesPrefix)dist/release"}},
					if hasAndroid {{art: "release-android", dst: "\(pagesPrefix)dist/release"}},
					if hasLinux {{art: "release-linux-bin", dst: "\(pagesPrefix)dist/linux"}},
					if hasWindows {{art: "release-windows-bin", dst: "\(pagesPrefix)dist/windows"}},
					if hasDesktopArchive {{art: "release-desktop-share", dst: "\(pagesPrefix)share"}},
				] {
					"""
					      - uses: actions/download-artifact@v8
					        with:
					          name: \(pair.art)
					          path: \(pair.dst)
					"""
				},
			], "\n")
			let linuxChmodStep = [
				if hasLinux {
					"""
					      - run: chmod +x "\(pagesPrefix)dist/linux/\(E.code.meta.name)"
					"""
				},
				"",
			][0]
			let linuxChmodSection = [if linuxChmodStep != "" {"\n\(linuxChmodStep)"}, ""][0]
			let releaseJob = """
				  github-release:
				    needs: [\(strings.Join(nativeNeeds, ", "))]
				    if: \(nativeReleaseIf)
				    runs-on: ubuntu-24.04
				    steps:
				      - uses: actions/checkout@v7
				        with:
				          fetch-depth: 0
				\(nativeDownloads)\(linuxChmodSection)
				      - uses: goreleaser/goreleaser-action@v6
				        with:
				          distribution: goreleaser
				          version: v2.18.3
				          workdir: \(releaseWorkdir)
				          args: release --config .goreleaser.native.yaml --clean --skip=validate
				        env:
				          GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}
				"""

			let jobsList = [
				if hasPages {pagesJob},
				if hasCloudflare {cloudflareJob},
				if hasMacos {macosJob},
				if hasIos {iosJob},
				if hasWindows {windowsJob},
				if hasLinux {linuxJob},
				if hasAndroid {androidJob},
				if hasNative {releaseJob},
			]
			let jobsBody = strings.Join(jobsList, "\n")
			let contentsPerm = [if hasNative {"write"}, "read"][0]
			let dispatchBlock = [
				if hasNative {
					"""
					  workflow_dispatch:
					    inputs:
					      native:
					        description: "Build native installers and mobile assets"
					        type: boolean
					        default: false
					"""
				},
				"  workflow_dispatch:",
			][0]

			".github/workflows/cd.yml": {
				format: "yaml"
				text: """
					# Release the app to its declared hosting targets.
					#
					# GitHub reads workflows only from a repository's root .github/, so this
					# file is inert in the monorepo and active in the mirror, where copybara
					# moves it to the root. The trigger is the plain `v*` tag the monorepo's
					# cd.yml creates here once the mirror holds the tagged commit; nothing
					# publishes from a branch, and a dispatch redeploys what main holds.
					#
					# Pages bundles use the repository's path prefix and a 404 document
					# for deep links. Cloudflare publishes its Worker and verifies the
					# deployed origin. Native builds and GitHub releases run on major
					# version tags (`v*.0.0`) or workflow_dispatch with `native=true`.

					name: cd

					on:
					  push:
					    tags:
					      - 'v*'
					\(dispatchBlock)

					permissions:
					  contents: \(contentsPerm)
					  pages: write
					  id-token: write

					concurrency:
					  group: cd
					  cancel-in-progress: false

					jobs:
					\(jobsBody)
					"""
			}
		}

		// The terminal's own toolchain stanza, in the drop-in directory mise
		// merges beside the hand-owned config rather than in it: a contributor
		// that writes its own file can be withdrawn by deleting one, and the
		// config a person authors stays a thing a person authored.
		if E.terminal.surface.miseConf != "" {
			".config/mise/conf.d/omnishell.toml": {
				format: "toml"
				text:   E.terminal.surface.miseConf
			}
		}
	}

	manifest: list.SortStrings([for p, _ in files {p}])
}
