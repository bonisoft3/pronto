---
type: decision
title: "One incremental semantics: Z-sets in Lean, Feldera on servers, a core in the CLI"
description: Accepted — every relation pronto keeps current is a DBSP circuit over Z-sets whose semantics Pronto.lean states once, authored as the SQL it is today and lowered to the circuit at generation; from `tab` through `device` a no_std core of pronto's own runs it under a host that owns the disk, from `server` up Feldera's open engine does; Lean replaying the ledger is the oracle, DuckDB checks the lowering at generate and test time, Electric and CDC are transports; SQLite leaves the CLI binary; the PostgreSQL event store, the model factory, a per-utility Feldera binary, generated triggers and an algebra authored in CUE are closed, Turso waits.
status: accepted
---

# One incremental semantics

[[../../PHILOSOPHY|The philosophy]] names incremental view maintenance as the
way data moves. By 2026-12-26 the tree kept relations current six ways, two of
them live, one live but recomputing, three proposed, with no statement of what
they had to agree on:

| Where | How | State |
|---|---|---|
| Server | Conduit CDC into Redpanda Connect, Bloblang mappings ([[../pipelines-and-schedules#What the cluster runs|pipelines]]) | live in ten apps; named for retirement by [[2026-10-19-duckstream-runtime|the runtime record]] |
| Server | RisingWave views from authored duckstream SQL ([[../../duckstream/docs/index|the compiler]]) | live in golaberto and plausible |
| Server | Feldera SQL as the authored form ([[2026-10-20-duckstream-backend-contract|the backend contract]]) | proposed, never started |
| Page and edge | Electric shapes and TanStack live queries, the fold projection `others + intent` ([[../pipelines-and-schedules#Below the cluster|below the cluster]]) | live |
| CLI | SQLite recomputing a duckstream on every refresh ([[../cli|the CLI tier]]) | live; `operators` refused |
| Server | PostgreSQL A/B subscriber, DuckLake archive, Feldera worker | proposed on a branch, no gate |

The Lean side had the same shape: [[evidence/proven-cortex/Pronto.lean|Pronto.lean]]
proves integration and differentiation inverse and a linear operator its own
increment, and says in its own words that joins and aggregates are not ported;
prontobox's `DiffTest.lean`, [[../cli#Coverage|the CLI tier's oracle]], checks
`du` against `integ` over `Delta Int` alone; the fold work in
[[../../lean/CountFold.lean|CountFold]] and [[../../lean/Snapshot.lean|Snapshot]]
proves one count. Each engine was argued on its own, so a result one produced
could not be stated as right or wrong against another.

## First principles

The philosophy's loop, move, transform, update, rests on seven blocks, each
an algebra with instantiations, and this record is about the first:

| Block | Semantics | Instantiations | Standing |
|---|---|---|---|
| Relations kept current | Z-set algebra | storage: Postgres, PGlite, SQLite, DuckDB; maintenance: RisingWave live, Feldera chosen, the core here, TanStack DB in the page | this record |
| Pure functions | total functions over rows | Jessie under SES, Rust rules in the CLI | purity by construction |
| Sans-io | the core returns effects as values | omnishell's terminal, mecha machines in triggers, the CLI's import-free guest | the framework theorem in Pronto.lean |
| Lattice | CUE unification, order-free | `program.cue`, [[../lattice|the durability ladder]] | trusted in CUE |
| Statecharts | Harel | XState in omnishell, mecha triggers, Cortex | the postman walk; `DiffTest.lean` |
| Time and order | one ledger, the LSN as clock, replay | WAL by CDC, Electric, GGRS, seeded and manual clocks; pgroll, ordinals, content-addressed releases | `incremental_maintains` in Pronto.lean |
| Effect levels | where replay stops | levels 0 to 4, the airlock | declared per handler |

Storage and maintenance are one block, not two: a table is an integrated
Z-set with every weight at one, and an engine that recomputes a view and one
that maintains it compute one meaning. HTML is a materialized view of rows,
so it is the first row; verification is what algebras buy, not a block.

## Decision

**One semantics.** A relation pronto keeps current is a circuit over Z-sets
in the sense of Budiu et al. (VLDB 2023): rows with integer weights, linear
operators (map, filter), the bilinear join, distinct, the aggregates sum and
count, min and max over retained state, and a fixpoint for recursion. Its
meaning is stated once, in Pronto.lean, as what each operator's incremental
form must equal at every cut: the operator applied to the integrated input.
Any engine that runs a pronto view owes that equation, and nothing else about
its scheduling, state or numerical order.

**One authored form.** A view stays the SQL a duckstream declares today, one
declaration for every tier, because SQL is the language that holds data and
both server engines take it. The circuit is an intermediate form nobody
writes: `#cliEmit` emits it beside the flattened charts, lowered at
generation from DuckDB's parse of the SQL, the parser [[../../duckstream/docs/index|the
duckstream compiler]] already carries. SQL the operators cannot yet express
is refused at generate with the construct named, as a `cold` stream is.

**Two executions along the durability ladder.** The ladder has the words
([[../lattice|the lattice]]): `tab` is memory replayed from the ledger,
`device` an embedded store with a disk, `server` and above the cluster.

| Rung | Holds | Maintains | Runs today |
|---|---|---|---|
| `tab` | memory, replayed from the ledger | the core, Lean-proven | the CLI; the page runs TanStack DB's dataflow |
| `device` | the same core, a host that owns the disk | the core | PGlite stands in within a tab; nothing maintains yet |
| `server` and up | Postgres | Feldera, open edition | RisingWave until then |

From `tab` through `device` the core runs: alloc-only Rust of a few hundred
lines, `#![no_std]`, unsafe forbidden, implementing the operators above over
sorted weighted rows, with every table an integrated source Z-set and every
declared effect a delta. It is sans-io, so durability is the host's: the CLI
host appends a ledger and writes a snapshot in the working directory, a tab's
host writes OPFS, an isolate's host its Durable Object storage, and the core
never knows which. The same import-free module runs in all three, which is
what makes the device rung one thing on the terminal and the cluster. SQLite
leaves the CLI binary: it maintained nothing, and what it held, tables,
effects, indexes and `CHECK`s, the core holds as Z-sets, projections, sorted
keys and views that must stay empty. External sorting beyond memory goes
with it and stays a hatch. PGlite keeps its role, which is to be Postgres for
edge rendering, a replica of the server rung and not this one.

From `server` up Feldera runs the same algebra. Its engine is open: the repo
is MIT except code behind `feldera-enterprise`, a flag found in the pipeline
manager, the connectors' checkpoint sync and the static connectors, and
nowhere in `dbsp`, whose checkpoint, restore and bootstrap API ships in the
open crate (0.401.0, `MIT OR Apache-2.0`). What the enterprise edition sells,
fault tolerance, scale-out and S3-backed persistence, pronto does not buy:
its input is the WAL through CDC, replayable from any LSN, and its sinks are
keyed upserts, so resiliency is a checkpoint of the circuit with the LSN
beside it and a resume of CDC from there, the time block applied to the
circuit. The SQL compiler emits the program and mecha runs it as a utility;
the pipeline manager is not used. Its weight, 193,858 lines of Rust in `dbsp`
0.391.0, 461 crates, tokio, rkyv and jemalloc, is a server's, and is why it
stops at `server`.

**Oracle and transports.** The oracle is Pronto.lean replaying the ledger:
every operator recomputed from the model at every cut, the standard prontobox
holds for `du` today. DuckDB checks the lowering, SQL recomputed against the
circuit on the same ledger, at generate and test time and never in a binary;
its snapshots on Pages stay. Electric and CDC move rows and carry no view
semantics of their own, and a shape's inserts, updates and deletes with their
LSN are a Z-set delta the core integrates unchanged. RisingWave stays the
running server backend until Feldera execution exists, and no third server
engine is admitted. Bloblang pipelines take no new investment; their
retirement is the runtime record's and unchanged.

**Proof standard.** Pronto.lean proves the model. The Rust core is checked
against the compiled model on every recorded ledger, which is the standard
prontobox holds today for its charts and effects. Closing the last gap, the
Rust itself translated into Lean, is a step after the operators exist, with
Aeneas the candidate because the core is safe, alloc-only Rust; its fit with
the pinned Lean 4.36.0 is unverified and is not a precondition for anything
below.

## Closed

- **The PostgreSQL event store** (`feat/pronto-event-store`, 076fc540d2): the
  A/B subscriber, DuckLake archive and Feldera worker with Python fixtures
  against PostgreSQL 18.6 and DuckDB 1.5.5, and its two records. What it
  found and keeps: a logical prefix length, not an LSN comparison, is the
  coordinate two stores share (`Stream.lean`'s cuts and manifest), and one
  declaration can emit its Lean model, its Rust and its SQL together
  (`generate_join.py`). Both come back as parts of the staircase. The
  topology does not: it solved capture for a server tier the backend contract
  already covers with Feldera's own CDC connector.
- **The model factory**, [[../archive/2026-11-21-model-factory|archived]]:
  not scheduled, and nothing in this line depends on it.
- **A Feldera binary per utility** and **SQLite IVM triggers generated per
  view**, the CLI record's two paths: the first for the reasons above, the
  second because triggers are a third implementation of the operators with
  no shared statement of what they compute.
- **A relational algebra authored in CUE**, this record's first draft of
  step 2: a sixth language where the plugin allows five, and a view written
  twice across tiers. The circuit is emitted, never written.
- **SQLite in the CLI binary**, and with it the SQL printer for effects. An
  effect's values are projections of the step's `context` rows, and its
  `rawWhere`, where `du` deletes a subtree by path prefix or the children a
  listing no longer names, is a query over the table and those rows: both
  lower to circuits by the same lowering a view takes, run once, and come
  out as the delta the effect writes.
- **Turso now**, re-read 2026-12-29 at 0.9.0-pre.12: materialized views
  still experimental behind the `views` flag, hidden storage that may change,
  no recursive CTEs, window functions, `ORDER BY` or indexes on a view, and
  `SUM` parity across retraction orders "an active hardening area", the
  divergence [[2026-11-27-pronto-cli|the CLI record]] measured. None of
  prontobox's three streams fits it. It is the alternative that wins the
  device rung if the core's persistence proves too thin, datasets larger than
  memory being the first sign; the record re-measures it at a stable format.

## The staircase

Each step ships its theorem, its Rust and the differential between them in
one change, and no step changes an app until the one before it is a gate.

1. **Z-set operators.** Pronto.lean gains consolidated weighted rows and the
   operators above, each with its incremental form proven equal to
   recomputation at every cut in the shape `inc_correct` already has. A
   `cli/dbsp` crate, `#![no_std]`, `#![forbid(unsafe_code)]`, implements the
   same operators. DiffTest compares the crate against the compiled model on
   generated traces. No app changes.
2. **Lowering, and the core as the state.** A duckstream's SQL is lowered at
   generation to a circuit `#cliEmit` emits beside the charts; the core holds
   every entity as an integrated Z-set and runs each declared effect as a
   delta; the host keeps the ledger and a snapshot and nothing else, and
   SQLite leaves the binary. The differential is DuckDB recomputing the SQL
   against the circuit on every recorded ledger, beside the Lean replay.
   `ls` and `rm` run as lifted recomputation in memory, which the theorem
   covers; `du` waits for the next step.
3. **Recursion, on `du`.** The `totals` stream is `WITH RECURSIVE` over
   parent edges, DBSP's nested stream and fixpoint. The number to beat is in
   the CLI tier's doc: `du --watch` prints a change in 0.20 s where hand-kept
   totals took 0.07 s.
4. **Invariants as views that must stay empty.** Cross-row `CHECK`s as
   circuits whose output must be the empty Z-set at every cut, point 5 of
   [[2026-11-21-proven-cortex|the proven Cortex]], and the third thing the
   philosophy asks of a runtime.
5. **Feldera execution on servers**, under the same Pronto.lean statement,
   replacing RisingWave for the duckstream apps, as the backend contract
   describes, with the checkpoint-and-LSN resume above as its resiliency and
   the same ledger differential as its gate.

The CLI record keeps the tier's contract and measurements; its decision
section now points here. The proven-Cortex record keeps the framework theorem
these operators discharge an assumption of.
