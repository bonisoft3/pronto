---
type: decision
title: "Generated evidence: tours, laws and solver witnesses for every app"
description: Proposed — every pronto app gets the planner, generated tours over lifecycle handlers as well as charts, history-independence laws held by differential testing, invariants generated from declarations, an authoring surface made of XState event cases, JSON Schema and CEL with a gate on leaving all of them empty, and an SMT reading of CEL guards for z3.
status: proposed
---

# Generated evidence

A bench agent built an expense app whose page kept a stored total beside the
rows it summed, and the total went stale on edit and delete. Nothing caught
it: the total lived in a tab entity the server's checks never see, the handler
that maintained it has no statechart, so `row-session.ts` reported "lifecycle
handlers have no statechart to tour", and no invariant named the total. An
agent writes what a gate demands and little else, so evidence that waits for
an author arrives late. This record makes the platform generate most of it and
demand the rest.

It builds on [[2026-11-21-proven-cortex|the proven Cortex]], whose hypotheses
differential testing answers for, and on
[machine testing](https://github.com/bonisoft3/mecha/blob/v0.58.0/docs/machine-testing.md), which
holds the tours, the invariants and the planner as they stand.

## What is there

[[../automatic-verification|Automatic verification]] sets the order this
record follows: reusable checks first, obligations derived from declarations
second, authored contracts last.

| Piece                           | Where                                                    |
| ------------------------------- | -------------------------------------------------------- |
| Seeded draws from a handler's schema, shrunk on failure | `omnishell check battery`, holding confinement, termination and purity |
| A handler's `requires`, `ensures` and `examples` in CEL | `surface.handlers` and Cortex actors, held by the same battery |
| Boundary payloads, seeded draws, a pinned corpus, shrinking | `machine-test/cases.ts`, over a Mecha event's shape |
| Authored payloads per Mecha event | a reducer's `cases`, built with this record            |
| Cross-table invariants at every commit | `state.invariants`                                |
| A pipeline fold's laws, and the fold as the browser's projection | `fold-laws.ts`, built with this record |
| A declared mutation fold held to being a view over write sequences | `mutation-laws.ts`, built with this record |

The battery otherwise calls a handler once per draw. A mutation reduce's
writes to other tables are held to being a view of its region's rows; a table
it also reads is held only to the rows it writes from the region at once; one
that states no writes
is run over the tables it is seen writing and advised to state them.

## Decisions

1. **The planner is every app's default.** `solver-execution-planner.ts` and
   the pinned native Z3 stop being Snapcards' own wiring: the glue that turns
   an app's cases into a plan request moves from `apps/snapcards/tests` into
   `machine-test`, and pronto emits it. Apps have few tours because they have
   few machines and no generated cases; the items below supply the cases, and
   a fuel budget is what keeps them affordable.

2. **Lifecycle handlers are toured.** An entity with insert, update and delete
   handlers gets seeded sequences of those three, with `state.invariants`
   checked at each commit, on the same footing as a chart's arrows.

3. **History independence is a differential test, not an app invariant.** A
   derived value depends on the rows that exist and not on how they came to
   exist. That is the model's view hypothesis, "a view equals its
   recomputation at one ledger position", applied to the one view engine the
   model holds opaque: a handler. The test builds two histories that end on
   the same rows and compares the derived values:

   | Law                          | Two histories                         |
   | ---------------------------- | ------------------------------------- |
   | Insert then delete           | the pair, and neither                 |
   | Edit and back                | a → b → a, and a                      |
   | Edit is delete plus insert   | one edit, and the two writes          |
   | Order                        | one set of inserts, two orders        |
   | Replay                       | an event once, and twice              |
   | Snapshot                     | restored midway, and straight through |

   An app states one fact per stored field a handler writes: derived, which
   the laws hold, or state, which may depend on history, as a counter or an
   audit trail does. The comparison runs wherever the handler runs, so it
   reaches tab entities through the Linkedom host.

4. **Invariants are generated from what a program declares.** From a chart: a
   row's state is a declared one, a final state does not change, a timer
   exists only in a state that has one, an effect a state enters with is
   queued. From a declared derivation: the materialized rows equal the query
   at quiescence. From a relation: the cardinality and uniqueness the schema
   implies and the database does not enforce. From both: no row rests in a
   non-final state no arrow leaves.

5. **Authored evidence uses three formats a model already writes.**

   | Part        | Format                                                  |
   | ----------- | ------------------------------------------------------- |
   | Cases       | `xstate/graph`'s `events` map: an event type to payloads |
   | Generators  | JSON Schema on the payload: bounds, `enum`, `pattern`, `examples` |
   | Properties  | SQL for cross-row rules, CEL for one row                 |

   The platform adds generated payloads to the same `events` map: boundary
   values from the schema, seeded draws, and z3's witnesses under item 6. Our
   postman plans the tours and XState's `transition()` stays the reference
   the run is compared with; `xstate/graph` supplies the vocabulary and
   generates nothing.

   A site that needs evidence is a machine, a derived field, an effect or an
   acceptance obligation. One that carries none of the above gets what the
   platform can generate, recorded as generated, and fails lint where the
   platform can generate nothing.

6. **Guards are CEL, and z3 reads them.** A column's CEL already has an IR in
   `derive-cel.ts` with three renderers in `cel-emit.ts`; SMT-LIB is a fourth,
   held to the SQL renderer by a differential test over generated rows. Mecha
   guards move from Jessie rules to CEL, as omnishell's are data already.
   That gives, per arrow: a payload that fires it, one that fails each guard
   after passing those before it, values either side of each comparison, a
   proof that an arrow is dead or shadowed, and for a state and event the
   payload no arrow accepts.

   An action stays a Jessie box behind its signature. To z3 it returns some
   row its columns' constraints admit, which is sound and proves whatever
   those constraints imply alone.

## Order

1. Event cases on Mecha reducers, then payload schemas and the lint gate.
2. Lifecycle tours and the laws of item 3.
3. The planner as default.
4. The SMT renderer, CEL guards in Mecha, and the solver's witnesses.

## Held for later

- **Promises z3 reads.** A handler's `ensures` already relates the rows before
  and after, `after.total == before.total + event.amount`, and the battery
  holds the handler to it. What is held is z3 proving that the promises
  preserve an invariant and naming the event that carries none, and the same
  field on a Mecha action. This is the proven Cortex's "handlers by
  contract".
- **The store diffs a reduce's whole result.** "Recompute absolutely, write
  differentially" is a rule each handler follows by hand, reading its own
  output to say what changed. Held is a result form in which a mutation reduce
  returns the rows it wants and the store writes the difference, deleting
  within a scope the seat states. A view then has no reason to read what it
  writes, a reduce that does is an accumulator by construction, and a total
  that adds to itself cannot be written as a view. Until then the battery
  holds a table a reduce both reads and writes only to the rows it writes from
  the region at once, which passes a total kept after its last source row is
  gone.
- **SQL to SMT.** A transition's `requires` and a cross-table invariant are
  SQL over tables, which z3 reads only under a bound on rows. Research tools
  exist (Qex, Cosette, VeriEQL); none was found fit to pin.
- **Mined candidates and surviving mutants.** Relations that held in every
  toured state, offered for declaration; handler mutations no check noticed,
  reported as what is unguarded.

## Alternatives

- **Planner opt-in above a case count.** Fewer moving parts for a small app,
  and a second configuration to keep working. Rejected: the cases this record
  generates put every app above any sensible threshold.
- **The laws as `state.invariants`.** One mechanism fewer. Rejected: an
  invariant is SQL over the server's database and a tab entity is never
  there, and a law compares two histories where an invariant reads one state.
- **A property-testing library's own API as the surface.** fast-check stays
  the generator underneath. As a surface it is code, and no format for
  properties as data is in wide use; Schemathesis over OpenAPI is the nearest
  and its state model is weaker than a chart.
- **A restricted JavaScript in guards, translated to SMT.** It keeps XState's
  native guard syntax. Rejected: the subset's edge is invisible to an author,
  where CEL's edge is the language.
- **TLA+ with Apalache, or Quint.** Apalache translates TLA+ to z3 or CVC5 and
  checks bounded executions and inductive invariants; it is maintained under
  the TLA+ Foundation, runs on a JVM, and since 0.62.1 loads a JSON IR. Quint
  is a C-like language over the same logic, on npm, that verifies through
  Apalache and emits ITF traces for replay against an implementation.
  Rejected as dependencies: either is a second model of the app to keep in
  step with the chart, a JVM beside the pinned z3, and a bounded search where
  the per-arrow obligations here are not bounded. Kept as references: an
  inductive invariant is the obligation the held promises discharge, and
  trace replay is the differential test of item 3. If exhaustive search over
  interleavings is ever wanted, emitting Apalache's JSON IR from a chart is
  the way in.
