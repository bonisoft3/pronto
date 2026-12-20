// Who writes each entity's rows, read off every declaration that names it: a
// screen's forms and what its markup writes past them, the terminal charts it
// carries, a pipeline's sink and a fold's pair, a computation's outputs, a
// mecha machine's row and relational effects, a unit's memo. Nothing authors it. Two kinds
// of writer on one entity is a fact the card shows, not a refusal
// (PENDING.md, "Two kinds of writer on one entity").
package pronto

import "list"

#Writer: {
	by:   string
	kind: "form" | "screen" | "chart" | "pipeline" | "computation" | "machine" | "unit" | "hatch"
	// A navigate writes nothing.
	ops: [...#Write.op & !="navigate"]
}

// Every let in this file has a distinct name across sibling comprehensions.
#App: {
	let A = self
	_entityByTable: {for n, e in A.state.entities {(e.table): n}}
	// The distinct values of a list, first occurrence first.
	_distinct: {of: [...string], out: [for o, _ in {for x in of {(x): true}} {o}]}
	// Relational effects name the tables their operations write; hatches and
	// raises have no inferred write set.
	_machineEffects: {for x in A._machineActions {
		(x.machine): [
			for a in x.actions
			for e in a._effectChecked if e.op != _|_ {table: e.table, op: e.op},
		]
	}}
	// Every chart every screen carries, named as the bijection claims it
	// (objects.ts chartDeclarations): one `<entity ir>-<field>` however many
	// screens run it. It moves its own row's field and performs its effects.
	_charts: [for _, s in A.surface.screens for c in s.charts {
		name:   "\(A.state.entities[A._entityByTable[c.table]].ir)-\(c.field)"
		writes: list.Concat([[{table: c.table, op: "update"}], c.writes])
	}]
	_chartNames: _distinct & {of: [for c in A._charts {c.name}]}

	// Every write as one list per kind, writer by writer, read once: the
	// entities each filter it, where a comprehension per (entity, writer) pair
	// cost their product (an app of 154 entities spent 83 s and 9.5 GB here).
	_tableOf: {for n, e in A.state.entities {(n): e.table}}
	_chartWrites: [for cn in A._chartNames.out for c in A._charts if c.name == cn for w in c.writes {table: w.table, by: cn, op: w.op}]
	_machineWrites: [for mn, m in [if A.state.mecha.rows != _|_ {A.state.mecha.rows}, {}][0]
		for w in list.Concat([
			// `entity` names an entity or a table: its row is each entity it names.
			[if m.field != _|_ for t, _ in {
				if A._tableOf[m.entity] != _|_ {(A._tableOf[m.entity]): true}
				if A._entityByTable[m.entity] != _|_ {(m.entity): true}
			} {table: t, op: "update"}],
			A._machineEffects[mn],
		]) {table: w.table, by: mn, op: w.op}]
	// A writer's consecutive writes as one entry, its distinct ops in order.
	_byWriter: {
		of: [...{by: string, op: string, ...}]
		kind: string
		out: [for i, w in of if i == 0 || of[[if i > 0 {i - 1}, 0][0]].by != w.by {
			by: w.by, "kind": kind, ops: [for o, _ in {for x in of if x.by == w.by {(x.op): true}} {o}]
		}]
	}

	// One entry per declaration naming the entity, kinds in the order above.
	#writers: {for n, e in A.state.entities {
		(n): list.Concat([
			[for sn, s in A.surface.screens
			let formOps = _distinct & {of: [for f in s.forms if f.entity == n || f.entity == e.table {f.action}]}
			if len(formOps.out) > 0 {by: sn, kind: "form", ops: formOps.out}],
			// A reduce: the writes the markup states that no form and no chart of
			// the screen already said; a navigate writes nothing.
			[for sn, s in A.surface.screens
			let said = {
				for f in s.forms if f.entity == n || f.entity == e.table {(f.action): true}
				for c in s.charts for w in c.writes if w.table == e.table {(w.op): true}
			}
			let markupOps = _distinct & {of: [for w in s.writes if w.table == e.table if w.op != "navigate" if said[w.op] == _|_ {w.op}]}
			if len(markupOps.out) > 0 {by: sn, kind: "screen", ops: markupOps.out}],
			(_byWriter & {kind: "chart", of: [for w in A._chartWrites if w.table == e.table {w}]}).out,
			// A sink is upserted on its key; a scheduled pipeline's action is its own.
			[for pn, p in A.state.pipelines if p.to == n {
				by: pn
				if p.raw != _|_ {kind: "hatch", ops: []}
				if p.raw == _|_ {kind: "pipeline", ops: [[if p.action != _|_ {p.action}, "upsert"][0]]}
			}],
			[for pn, p in A.state.pipelines if p.fold != _|_ if _entityByTable[p.fold.pair.table] == n if p.to != n {by: pn, kind: "pipeline", ops: ["upsert"]}],
			[for cn, c in A.state.computations if list.Contains(c.to, n) {by: cn, kind: "computation", ops: ["upsert"]}],
			// Its own row's field, moved in the write, and every relational effect
			// landing on this table.
			(_byWriter & {kind: "machine", of: [for w in A._machineWrites if w.table == e.table {w}]}).out,
			// A memo: the terminal upserts the agent's answer on the key.
			[for un, u in A.capabilities.vendored if u.memo != _|_ if u.memo.entity == n {by: un, kind: "unit", ops: ["upsert"]}],
		])
	}}

	// A pattern, not a comprehension over the entities: the rule reads the
	// entities, so a field set it added to would be one it had already read.
	state: entities: [string]~(N,_): {writers: A.#writers[N]}
}
