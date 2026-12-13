package pronto

import (
	"list"
	"strings"
)

// A CLI machine's declared actions, the subset of #MechaAction a run's
// SQLite holds: relational effects on its entities and refreshes of its
// duckstreams. Rules write the step's records (`context`), never tables, as a
// Mecha reducer writes its context and its effects write the tables.
#CliAction: close({
	effect?: #CliEffect | [...#CliEffect]
	raise?:  #CliRaise | [...#CliRaise]
})

// #RelationalEffect without what one process has no use for: a schema and
// an advisory lock. Values are literals or `{raw: "<SQL>"}`, the SQL in
// SQLite's dialect over the step's relations: `context`, the records the
// transition's reduction wrote, and `event`, the rows of the event it took.
#CliEffect: close({
	op:            #RelationalOp
	table:         string
	values?:       {[string]: _}
	key?:          [...string]
	where?:        {[string]: _}
	rawWhere?:     string
	accumulate?:   [...string]
	updateValues?: {[string]: _}
})

#CliRaise: close({
	stream:  string
	signal?: "refresh"
})

// A value as SQL: a literal, or a `{raw}` expression kept whole.
#cliValue: {
	v: _
	out: [
		if (v & {raw: string}) != _|_ {"(\(v.raw))"},
		if v == null {"NULL"},
		if (v & bool) != _|_ {[if v {"1"}, "0"][0]},
		if (v & string) != _|_ {"'" + strings.Replace(v, "'", "''", -1) + "'"},
		if (v & number) != _|_ {"\(v)"},
	][0]
}

_cliQuote: {n: string, out: "\"" + strings.Replace(n, "\"", "\"\"", -1) + "\""}

// An effect as the statement the host runs: set-oriented, once for each row
// of the relations its SQL names (`context`, `event`), or once when it names
// none. `pk` is the entity's primary key, an upsert's conflict target unless
// the effect names its own `key`.
#cliEffectSql: {
	let E = effect
	effect: #CliEffect
	pk: [...string]
	_t:     (_cliQuote & {n: E.table}).out
	_vals:  [if E.values != _|_ for k, v in E.values {{col: k, sql: (#cliValue & {"v": v}).out}}]
	_upd:   [if E.updateValues != _|_ for k, v in E.updateValues {{col: k, sql: (#cliValue & {"v": v}).out}}]
	_raws:  [
		for x in [if E.values != _|_ for _, v in E.values {v}, if E.where != _|_ for _, v in E.where {v}, if E.updateValues != _|_ for _, v in E.updateValues {v}] if (x & {raw: string}) != _|_ {x.raw},
		if E.rawWhere != _|_ {E.rawWhere},
	]
	_text: strings.Join(_raws, " ")
	_from: strings.Join([
		if strings.Contains(_text, "context.") {"temp.pronto_context AS context"},
		if strings.Contains(_text, "event.") {"temp.pronto_event AS event"},
	], ", ")
	_conds: list.Concat([
		[if E.where != _|_ for k, v in E.where {"\(_t).\((_cliQuote & {n: k}).out) = \((#cliValue & {"v": v}).out)"}],
		[if E.rawWhere != _|_ {"(\(E.rawWhere))"}],
	])
	_cond:  [if len(_conds) > 0 {strings.Join(_conds, " AND ")}, "1"][0]
	_key:   [if E.key != _|_ {E.key}, pk][0]
	_cols:  strings.Join([for c in _vals {(_cliQuote & {n: c.col}).out}], ", ")
	_exprs: strings.Join([for c in _vals {c.sql}], ", ")
	_fromClause: [if _from != "" {" FROM \(_from)"}, ""][0]
	_insert: "INSERT INTO \(_t)(\(_cols)) SELECT \(_exprs)\(_fromClause) WHERE \(_cond)"
	_keySet: {for k in _key {(k): true}}
	_accSet: {if E.accumulate != _|_ for k in E.accumulate {(k): true}}
	_sets: [
		if len(_upd) > 0 {[for c in _upd {"\((_cliQuote & {n: c.col}).out) = \(c.sql)"}]},
		[for c in _vals if _keySet[c.col] == _|_ {
			let q = (_cliQuote & {n: c.col}).out
			// As the server's: with no accumulate list, every column adds.
			[if E.op == "accumulate" && (E.accumulate == _|_ || _accSet[c.col] != _|_) {"\(q) = \(_t).\(q) + excluded.\(q)"}, "\(q) = excluded.\(q)"][0]
		}],
	][0]
	_conflict: "ON CONFLICT(\(strings.Join([for k in _key {(_cliQuote & {n: k}).out}], ", ")))"
	sql: [
		if E.op == "create" {_insert},
		if E.op == "ensure" {"\(_insert) ON CONFLICT DO NOTHING"},
		if (E.op == "upsert" || E.op == "accumulate") && len(_sets) == 0 {"\(_insert) \(_conflict) DO NOTHING"},
		if E.op == "upsert" || E.op == "accumulate" {"\(_insert) \(_conflict) DO UPDATE SET \(strings.Join(_sets, ", "))"},
		if E.op == "update" {"UPDATE \(_t) SET \(strings.Join([for c in _vals {"\((_cliQuote & {n: c.col}).out) = \(c.sql)"}], ", "))\(_fromClause) WHERE \(_cond)"},
		// Cross-joined, so the relations' few rows drive the search of the entity's keys
		// rather than SQLite scanning the entity for them.
		if E.op == "delete" && _from != "" {"DELETE FROM \(_t) WHERE rowid IN (SELECT \(_t).rowid FROM \(_from) CROSS JOIN \(_t) WHERE \(_cond))"},
		if E.op == "delete" {"DELETE FROM \(_t) WHERE \(_cond)"},
	][0]
}

// What one declared action item runs, in order: its effects, then its
// refreshes. `pks` maps an entity's table to its primary key.
#cliActionRows: {
	let A = action
	action: #CliAction
	pks: [string]: [...string]
	_effects: [if A.effect != _|_ for e in [if (A.effect & [...]) != _|_ {A.effect}, [A.effect]][0] {e}]
	_raises: [if A.raise != _|_ for r in [if (A.raise & [...]) != _|_ {A.raise}, [A.raise]][0] {r}]
	out: list.Concat([
		[for e in _effects {effect: (#cliEffectSql & {effect: e, pk: [if pks[e.table] != _|_ {pks[e.table]}, []][0]}).sql}],
		[for r in _raises {stream: r.stream}],
	])
}

// A machine as #Reducer flattens it, with each arrow's declared actions
// compiled to what the CLI's chart runs. Built from #ReducerArrows, not the
// #MechaReducerMachine #Reducer closes them into: that keeps actions off automatic arrows, which
// in the database have no automatic form, while a CLI step asks for its one
// request — a refresh among them — from an `always` arrow.
#cliChart: {
	let R = reducer
	reducer: _
	pks: [string]: [...string]
	// An arrow as it flattened, with each declared action it names compiled,
	// every item carrying the action's name.
	_arrow: {
		a: _
		out: {
			for k, v in a.out if k != "actions" {(k): v}
			if a.out.actions != _|_ {actions: [
				for n in a._actions if a._effect[n] != _|_ for x in a._effect[n] for r in (#cliActionRows & {action: x, "pks": pks}).out {r & {name: n}},
			]}
		}
	}
	out: {
		name:    R._c.id
		initial: [if R._c.states[R._c.initial].states != _|_ {"\(R._c.initial).\(R._c.states[R._c.initial].initial)"}, R._c.initial][0]
		fuel:    [if R._s.fuel != _|_ {R._s.fuel}, 10000][0]
		if R._s.delays != _|_ {delays: R._s.delays}
		states: {for sn, f in R._flat {
			let st = f.node
			let A = R._steps[sn]
			(sn): {
				final: [if st.type != _|_ {st.type == "final"}, false][0]
				if st.initial != _|_ {initial: "\(sn).\(st.initial)"}
				on: {for ev, a in A.on {(ev): (_arrow & {"a": a}).out}}
				if len(A.always) > 0 {always: [for a in A.always {(_arrow & {"a": a}).out}]}
				if len(A.after) > 0 {after: {for d, arr in A.after {(d): [for a in arr {(_arrow & {"a": a}).out}]}}}
			}
		}}
	}
}
