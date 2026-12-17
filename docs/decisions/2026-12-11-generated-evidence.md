---
type: decision
title: "Generated evidence: tours, laws and solver witnesses for every app"
description: Shared test planning, generated tours over lifecycle handlers as well as charts, history-independence laws held by differential testing, invariants generated from declarations, an authoring surface made of XState event cases, JSON Schema and CEL with a gate on leaving all of them empty, and an SMT reading of CEL guards for z3.
status: partially implemented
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
[machine testing](https://github.com/bonisoft3/mecha/blob/v0.65.0/docs/machine-testing.md), which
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
   implies and the database does not enforce. Diagnose a stranded state when
   a declared progress obligation requires it to leave and the modeled events,
   timers and effect completions supply no such path.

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

## Automatic coverage under a budget

The target is a generated battery for every machine. Event shapes, row
constraints, charts and interpretable guards supply candidates without an
app enrolling each branch. Types provide independent expectations wherever
the host enforces them. For example, both 401 and 402 fit an HTTP status
field. Which one pauses a provider is a business rule. When the declarations
leave that rule opaque, an authored expectation can supply the missing
verdict. Today the guard runner requires an explicit boundary declaration.
Automatic discovery and budgeted selection of those pairs are pending.

The developer chooses how long to wait for feedback during an edit. CI buys
more exploration from the same candidate pool. Translate those time budgets
into fuel using measured setup, prefix, execution and replay costs. Preserve
mandatory regressions at zero generated fuel. Charge a boundary pair and its
required hosts together so a half-run pair cannot count as covered.

Start with a simple estimate of detection value per unit cost. Give weight
to changed behavior, lightly exercised branches and cases that have caught
a regression or killed a relevant mutant. Record selections as well as
failures so the estimate accounts for exposure. Reserve fuel for seeded
exploration of different cases, payloads and histories across CI runs. Save
the seed and concrete failing history for local replay. Report unfunded
cases separately from unreachable starts and executed verdicts.

Use a representative app to decide which free-form tests can be retired.
At both development and CI budgets, compare the generated battery and the
existing suite against historical regressions and targeted mutants. Measure
time to detection and record which defects each suite catches. Move a unique
authored assertion into a reusable declaration where possible. Keep the test
while it supplies independent evidence the battery still misses.

## Order

Case generation, scheduling and verdicts have independent acceptance criteria.

1. Share the existing scheduler first. Snapcards supplies its commands and
   assertions. Mecha owns case compilation and scheduling policy. Verify the
   same mandatory cases at zero generated fuel and run the result through the
   existing adapters. The contract lives in
   [machine testing](https://github.com/bonisoft3/mecha/blob/v0.65.0/docs/machine-testing.md).
2. Make the emitted SQL replay gate a second consumer. Keep PGlite discovery
   and its concrete histories. Require the native plan to retain observed
   arrows, rejection reasons, authored payloads and pinned regressions. Run the
   selected histories against PostgreSQL and report divergence. An app without
   machine witnesses has zero SQL replay cases. Its fold or HTTP checks retain
   their own verdicts.
3. Extend the supply of cases with lifecycle sequences, generated invariants,
   and the remaining payload-schema and lint work. Case IDs, recorded inputs
   and named assertions must survive replay on every supported host.
4. Add CEL-to-SMT guard witnesses as a separate semantic change. Differentially
   check the supported fragment against the runtime, including nulls and numeric
   boundaries. Keep an unsupported expression or a solver `unknown` visible.
   A satisfiable abstract action result still needs a concrete run to witness
   the transition. The app runner executes declared boundary cases on Mecha
   reducers, Cortex command rows and mounted Omnishell charts. The contract
   and worked examples live in
   [machine testing](https://github.com/bonisoft3/mecha/blob/v0.65.0/docs/machine-testing.md).
   Inferring contracts from opaque guards and symbolic nullable operands
   remain open.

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
