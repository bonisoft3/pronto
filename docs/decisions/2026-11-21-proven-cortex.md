---
type: decision
title: "A proven Cortex: one framework theorem, local obligations per app"
description: Proposed, not scheduled — prove once, in Lean, that pronto's composition of ledger, sequencer, charts and effects settles each effect at most once and shows every failed check, at the commit that failed it, over a model that assumes maintained views and names what pronto must build for the assumptions to hold; reduce every app to local obligations z3 discharges; and start from the durable Mecha step.
status: proposed, not scheduled
---

# A proven Cortex

Pure code is rarely where pronto's bugs live; they live between tiers — a
refused write under a chart that believed it fired, a drain racing the clock,
two seats diverging. Proving a handler correct does not reach them. Proving a
Cortex machine correct does, and pronto is unusually provable: behavior is
data (charts, constraints, declared reads), so the verifier reads what
executes; every nondeterminism is a recorded event, so a machine is a function
of its ledger and "correct" means correct for every ledger; and row machines
are symmetric, so properties over k rows are checked with k rows.

The coverage walk and deterministic simulation stay: they test the runtime the
theorem assumes. [[2026-11-21-time-machine|The time machine]] supplies the
ledgers both consume.

## What the model contains

The model is of pronto, never of an app: apps compile into it from the
declarations they already have, so it is not the second handwritten
application model [[../automatic-verification|automatic verification]] rules
out.

| Component                                          | In the model                                                                                   |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Ledger and sequencer                               | Modelled: a serial log of atomic commits, each admitted on its effect key                      |
| Checks: invariants, chart arrows, deadlines        | Modelled as violation views indexed by ledger position: detected, not enforced                 |
| Chart semantics                                    | Outside: XState enumerates a chart into arrow rows; the query over them is modelled            |
| Rows and authoritative configuration               | Modelled: a configuration is a column committed with its write                                 |
| Effects (Durex, Airlock)                           | Modelled as a keyed request row and a recorded outcome; the sink is assumed to honor the key   |
| Ticker                                             | Assumed fair                                                                                   |
| Views (pg_ivm, RisingWave, Electric, TanStack DB)  | Assumed: a view equals its recomputation at one ledger position, per commit                    |
| Jessie handlers                                    | Opaque behind their contracts; purity and fuel are assumed from SES and the reducer compiler   |
| CUE and the compiler                               | Trusted; differential testing covers the path from declarations to the model                   |
| Postgres locks, RLS, triggers, plv8                | Trusted base under the sequencer                                                               |
| HTML, CSS and the DOM                              | Outside: the last maintained view, checked by the visual battery                               |
| Migrations, the kinetic plane                      | Outside: the theorem is stated for one schema and for relational durability                    |

## What pronto must make true

The theorem is stated over a pronto in which these hold. Some are built, the
rest are work the proof depends on, and each removes a bug class on its own:

1. **A sequencer.** Every authoritative write is a serializable transition
   over its declared reads, ordered by one log, and a client tier's proposal is
   re-validated at commit. Composition then needs no stability analysis and
   reasoning is sequential. Today the order is the Postgres commit under the
   locks [[2026-10-15-machine-contracts|a step takes on its players]]; the
   sequencer names that as one contract.
2. **A screen reads one ledger position.** Every read behind a screen is of
   the same prefix, the consistency RisingWave gives across its materialized
   views. Electric's shapes are each current on their own today; the proof
   proceeds as if they were aligned, and a screen that mixes positions is a bug
   in the sync tier, not a case the theorem covers.
3. **One chart semantics.** A chart means what XState's `transition()` says
   over the data subset. The terminal's interpreter for row charts is pronto's
   own, and [the walk](https://github.com/bonisoft3/omnishell/blob/v0.48.0/docs/machines.md#machine-harnesses)
   already replays its traces through XState; where its targeting and
   shadowing differ from XState, the interpreter is wrong.
4. **Authority only in rows.** An authoritative configuration is a column
   committed with its write, as Mecha and [[../cortex#Durable work|durable
   Cortex]] do; client charts render optimistic state but transition only on
   confirmed reads.
5. **Invariants as views that must stay empty**, maintained incrementally —
   the `CREATE ASSERTION` Postgres never implemented, affordable under
   incremental maintenance, covering cross-row, cross-table and historical
   properties. Maintenance is eventually consistent, so a violation is
   detected after its commit, not refused by it. Each violation row carries
   the ledger position that produced it: the state at a position never
   changes once the ledger has passed it, so the relation only grows, a
   violation repaired by a later commit stays visible, and the position is the
   attribution. The engine computes the relation per commit; that it does not
   fold commits together is for differential testing to hold.
6. **Guards and invariants in CEL or SQL** only; handlers stay opaque behind
   their contracts.
7. **One ledger.** Every authoritative write, clock reading and effect outcome
   is a position in one total order, the WAL's. Per-table outboxes, Durex
   receipts and the Airlock's effect ledger are views of it, not peers.
8. **Views per commit.** The view hypothesis is what DBSP proves of an
   incremental query, `Q^Δ = D ∘ Q ∘ I`, and what
   [Feldera's transactional mode](https://docs.feldera.com/pipelines/transactions/)
   documents of an engine: after a commit, every view matches every input so
   far. Engines that step by epoch or by chunk give a consistent position, not
   every commit, and one fed a coalesced change cannot tell a debit then a
   credit from a credit then a debit, of which only the first went negative.
   So a check's input is the ledger's events, each with its position, never
   a table's net change, and differential testing holds each engine to it.
9. **Views in a subset every engine agrees on**, for the quality of a
   prediction and nothing more. Postgres, PGlite and TanStack DB differ on
   nulls, collation and ordering, but only the database is the authority: a
   client that evaluates a view differently shows a guess the confirmed
   prefix then corrects.
10. **A declared level at every sink.** The world is not pronto's to
    guarantee. A sink declares its effect level, and the theorem holds as far
    as the sink keeps it; where one turns out not to, the author relaxes the
    declaration and the claim with it. Delivery is at least once and every
    retry carries the request's key, so a sink declared idempotent by key
    makes the dispatches a set. A unique constraint on the outcome row is
    what "settled once" means in the database. That a recorded outcome is
    true to what happened outside is beyond any proof.
11. **Charts and deadlines as rows under one query.** A chart is a table of
    arrows, each from a configuration, on an event, under a guard, to a
    configuration, enumerated at generate time by XState's own `transition()` over
    its reachable configurations, so hierarchy and parallel regions are
    flattened by the definition itself. The violation view is one query for
    every app, the moves no row fires for on that event from that state, proved once to be the chart's
    check; no compiler stands between a chart and its check. A deadline is a
    row and an overdue query over the recorded clock in the same way. Mecha's
    rollback of an illegal transition stays, as the faster path.
12. **Optimistic state is a recomputation.** A tier's state is its confirmed
    prefix with its pending events replayed on top, re-derived whenever the
    prefix moves, never patched; a refused event is dropped from pending.
    Pending writes are events with an id the ledger echoes, and pending is
    what was proposed less what was echoed or refused, so a confirmed event
    is not replayed.
13. **One writer per field, by lint.** A machine's state field changes only on
    that machine's events.

14. **Propagation that ends, by fuel.** Between two recorded events a commit
    runs `always` arrows and the signals one machine raises to another until
    none is enabled. Every machine declares fuel and every internal step
    spends one, so propagation ends by construction, and ending with a step
    still enabled is a violation like any other. A commit that runs out
    keeps what ran: rolling back is not something every machine can do, and
    asking it of each would be the author's work. Later commits build on that
    state, with the guarantee a first violation leaves. As with invariants, the
    guarantee is at run time and the rest is finding the error earlier: a
    rank every internal step lowers, within the fuel, shows at generate time
    that the fuel check never fires. An app may find one three ways:
    - **CUE computes it.** With the internal arrows as rows and a node's rank
      one more than the largest among the nodes that trigger it, `cue export`
      returns the rank of a graph with no cycle and fails on one with a
      structural cycle. CUE has no recursion: a loop carries a literal cap and
      is unrolled to it, a cascade through rows of one kind a declared depth.
    - **The grammar gives it.** No cycle of eventless arrows but a counted
      one, through an arrow guarded by `n > 0` on an unsigned field it alone
      decrements; signals only to machines below in a declared order, and
      between rows of one kind only along a relation acyclic by schema.
      Stricter on the author than most apps need.
    - **z3 proves it**, for a cycle neither of the above covers.

    The loop that never ends is the outer one, driven by people, sinks and
    the ticker, and is outside the model.

## Detected and enforced

The honest guarantee is detection: the theorem does not say an app is correct,
it says no incorrectness stays hidden or unattributed. Enforcement is the case
where a violation view is known empty in advance, and the per-app obligations
below, the walk and Mecha's rollback are that optimization: they shorten the
time between a bad commit and knowing of it, to zero where they apply.

Three things are enforced because detecting them is too late or impossible:
external effects, which cannot be recalled; disclosure, which access rules
must refuse; and the substrate detection stands on — the ledger's order, key
uniqueness and the views themselves. After a first violation, later states
carry no guarantee until the app repairs from the origin.

## The framework theorem

Stated once, about the model, for every ledger the sequencer admits:

- **Detection.** A check is a predicate over one commit: the state before,
  the event, the state after. Given an engine that maintains a check's
  violation view per commit, an engine at a tier's position or any later one
  shows a violation at exactly the commits where the check failed, and a
  longer ledger changes nothing. An empty view certifies the whole history.
  The view hypothesis carries the weight; the theorem is that it composes
  across positions and tiers.
- **Eventual consistency.** In DBSP's synchronous model nothing is eventual:
  the output at a step is a function of the inputs up to it. So the theorem
  speaks of positions. If an engine whose view of the ledger only grows ever
  covers a position, it agrees with every check there from then on. That it
  arrives is assumed; an engine that stalls shows nothing.
- **Origin.** A broken invariant has a first commit, every position before
  it good, and the view is non-empty there. For an invariant over one field
  with one writer, that commit is the writer's.
- **Charts.** A ledger with no chart violation only ever followed arrows, each
  on its own event and under its own guard. Staying put is always allowed:
  that an event must move a chart is a check of its own.
- **Effects, on the ledger.** An outcome settles only an effect an earlier
  commit requested, and no effect has two outcomes. Requested and settled are
  read off the ledger, never off app state
  ([Durex](https://github.com/bonisoft3/mecha/blob/v0.47.0/services/durex/docs/index.md),
  [Airlock](https://github.com/bonisoft3/mecha/blob/v0.47.0/services/airlock/README.md)).
- **Effects, in the world.** Given an Airlock that dispatches only what the
  prefix it has seen requested, nothing happens in the world before the
  ledger asks for it;
  and under a sink declared idempotent by key, each effect happens at most
  once however many times it is dispatched.
- **Convergence.** A tier shows what the ledger will be if its pending events
  are admitted next, replays a distinct proposal at most once while pending,
  skips what is confirmed, and once every proposal is
  echoed or refused is exactly its position, so such tiers at one position
  agree.
- **Quiescence.** A commit's propagation spends declared fuel and so ends.
  If every internal step lowers a rank the fuel covers, it ends with no
  internal step enabled and the fuel check never fires.
- **Progress, as detection.** An overdue configuration, a request unsettled
  past its deadline and an event pending too long are checks like any other,
  over the recorded clock; a stall is shown by an engine that is itself not
  stalled, and not ruled out.

## The proof so far

[[evidence/proven-cortex/Pronto.lean]] states the model and proves the
theorem's core in core Lean 4, without Mathlib, with no `sorry` and no axiom
beyond Lean's three standard ones. `lean Pronto.lean` checks it under the
toolchain pinned beside it; no gate runs that yet.

An app is a seed and a pure `update`. The ledger is a list of events and the
state is `fold update seed ledger`. Events are classified as requests and
outcomes of effects, by key. The sequencer admits an outcome for a key some
earlier commit requested and none has settled, and checks nothing else. With
every assumption above taken as true:

| Theorem                 | Statement                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------- |
| `detects`               | At a commit a tier has seen, an engine there or later shows no violation exactly when the check held |
| `eventually_detected`   | An engine whose view only grows agrees with a check at every commit of a position from the moment it covers it |
| `clean_means_good`      | An empty violation view puts a state invariant at every position                            |
| `first_violation`       | A broken state invariant has a first commit, with every position before it good             |
| `traced`                | That commit's position is non-empty in the view                                             |
| `origin_is_writer`      | For an invariant over one field with one writer, that first commit is the writer's          |
| `clean_chart`           | With no chart violation, the configuration is reachable from the seed's                     |
| `chartViolations_spec`  | The one query over arrow rows is empty exactly when a commit left the configuration alone or an arrow fired on its event under its guard |
| `one_outcome`           | No effect has two outcomes in the ledger                                                    |
| `outcome_was_requested` | An outcome settles an effect an earlier commit requested                                    |
| `once_in_world`         | Under a sink idempotent by key, an effect happens at most once however often dispatched     |
| `world_was_asked`       | Given an Airlock that dispatches only what its prefix requested, every effect in the world was dispatched after its request was committed |
| `pending_not_confirmed`, `pending_ids_distinct` | Nothing pending at a tier is already confirmed, and distinct proposal ids stay distinct while pending |
| `tier_predicts`, `tier_quiet` | A tier's state is the fold of its confirmed and pending events, and of its position alone once every proposal is echoed or refused |
| `settles`               | If every internal step lowers a rank the fuel covers, the fuel check never fires             |
| `admitted_prefix`       | Every prefix of an admitted ledger is admitted                                              |
| `integ_diff`, `diff_integ`, `integ_causal` | With one stream step per commit, integration and differentiation are inverse, and later changes do not alter earlier totals |
| `inc_correct`           | Integrating the changes an incremental engine emits gives the view on the state after every commit |
| `linear_view`           | For an additive query over a state that is the sum of its events, the change at a commit is the query of its event alone |
| `incremental_maintains` | A check that reads a view of the state after a commit, kept from its changes, meets the view hypothesis |
| `recompute_maintains`   | The view hypothesis is met, for every app and check, by the engine that recomputes from the ledger |

The file ends with an instance, a balance overdrawn at its second commit and
repaired at its third: the final state is good, the violation is shown at
that commit and stays shown under a longer ledger, and `traced` and
`pronto_sound` apply with no hypothesis left open.

`pronto_sound` bundles the ledger's side for one check: a tier at any position
of an admitted ledger has no effect with two outcomes, reads views of one
state, and sees a violation at exactly the commits where the check failed.

The proofs are short because the model is. Its hypotheses are where the
weight sits: that an engine maintains a view per commit, that XState's
enumeration is the chart, that the runtime's sequencer admits what the model's
does, that the Airlock dispatches only what it has seen requested, that an
engine arrives, and that a sink keeps what it declares. Differential testing answers for each. That a state the app
reads as "done" came from an outcome event is itself a check, not a law of
the model. Not modelled: the Airlock's claim, breaker and reconciliation
beyond the dispatches they produce. Attribution below the commit, to the rows
a violation derives from, is an engineering property the engines and
provenance tools give in part and no part of the theorem.

## Closing the gap to the runtime

Cedar's verification-guided development
([Disselkoen et al., 2024](https://arxiv.org/abs/2407.01688)) is the template:
the Lean model is executable, proofs are about it, and differential random
testing compares it with the production implementation nightly. Pronto's test
inputs are ledgers — generated by the time machine and deterministic
simulation, or recorded in production — and the runtime's folds must equal the
model's. Writing the model finds bugs before any proof does, and the same
replay is what tests each assumption above against the component it stands
for.

## Local obligations per app

Event-B's discipline: each transition yields proof obligations, discharged
automatically, extending the SMT reading
[a chart already admits](https://github.com/bonisoft3/omnishell/blob/v0.48.0/docs/machines.md#what-stays-provable).

| Obligation                                                     | Class it removes                  | Discharged by        |
| -------------------------------------------------------------- | --------------------------------- | -------------------- |
| Every refusable commit has a refused path                      | Refused-write traps               | Structure            |
| Each transition preserves the invariants, handlers by contract | Violations left for the runtime   | z3 (Spacer)          |
| Every non-final configuration exits by event or deadline       | Stuck states                      | Structure and ticker |
| Every internal step lowers a rank the fuel covers              | Fuel running out at run time      | CUE, grammar or z3   |
| A writer's guarantee covers its readers' rely                  | Drains racing clocks, seat splits | z3 per interface     |

## Alternatives

- **Refusing a commit that breaks an invariant.** It makes every reachable
  state good, and puts the view engine inside the commit. Rejected: most
  violations are found at test time, the few that reach the runtime are shown
  with their origin, and the write path stays independent of the engine.
- **Porting DBSP's formalization whole.** It is
  [in Lean 3](https://github.com/tchajed/database-stream-processing-theory),
  on mathlib 3 and untouched since 2023, about 140 KB, and would bring Mathlib
  with it. The proof restates the slice it leans on in core Lean 4: the
  inverses, causality and the linear case. Joins, aggregates and recursion
  stay cited, and since pronto's four engines implement none of it verbatim,
  each is still tested by recomputation.
- **A chart language of pronto's own**, with XState as a compile target.
  A second semantics to maintain beside the one authors and tools already
  read.
- **Alloy 6**, for bounded counterexamples replayed as time machine tests.
  Relational and temporal, the nearest match to pronto's data, but a third
  tool beside Lean and z3; held as an idea.
- **A Dedalus core** (Alvaro et al., 2010), with views as deductive rules,
  transitions as next-step rules, invariants as denials, and CALM deciding
  which writes need the sequencer. One semantics small enough to formalize
  whole; held as an idea until the model shows it is needed.
- **TLA+.** Strong for the platform's protocol, awkward for relational apps,
  and its models do not execute against the runtime the way Lean's do.
- **Event-B with Rodin.** The obligation discipline is adopted; the tooling is
  not.
- **Coverage and SMT alone**, as today. They find what is reachable within
  their bounds; they cannot say nothing else is.

## First step

An executable Lean model of the durable Mecha step — reducer, row, ledger,
Durex outcome and Airlock claim — replaying recorded ledgers against the
runtime before any proof is written. It is where the model is closest to the
code: [[../cortex#Durable work|`compileCortexDurable`]] already checks guards,
invariants and fuel and is tested against real PostgreSQL. A disagreement is
the first finding; agreement on a known bug — the refused-write traps, a seat
desync — tells which check would have shown it. The client rungs follow.
