---
type: decision
title: Generated machine files and shared verification
status: file layout implemented, evidence reuse proposed
---

# Generated machine files and shared verification

Give each resolved declaration an address that survives edits to unrelated
declarations. Keep CUE evaluation global. A shared definition can change
several machines, and moving a declaration between source files can change
none. Authors should never have to reproduce that dependency graph.

The [[../compiler#Machine verification files|file layout]] preserves the
existing battery. The next step would let each host establish which
previous observations still answer the planner's current obligations.
One test can depend on several files. One declaration can support several
independent tests.

## File boundaries

* A Mecha reducer has a complete compiled step, while its SQL deployment
  also depends on a database. Keep the compiled step independently readable.
* An Omnishell route can mount zero or many charts, including repeated
  instances selected by route parameters or stamped rows. A route file is the
  stable static boundary. The mounted chart and bound row are known later.
* Cortex describes behavior that can run on either host. Snapcards has six
  Cortex charts. Five also have Mecha row declarations and one targets
  Omnishell. Preserve both views. Generating two files does not create two
  coverage obligations. A compiler binding connects views, never a name
  coincidence.

The migration at base `1a35d20a57` covered 21 apps, 11 reducers, 23 row
machines and 10 Cortex declarations. The 21 indexes reference 174 existing
routes. Declarations, compiled steps and engine statements round-tripped
against the old aggregates. The working-tree size of the affected inputs
and manifests fell from 9,840,061 to 7,902,489 bytes. Most of the reduction
came from using the install script as the sole source of current engine SQL.

## Target model

Separate four identities. Each has a different reason to change.

| Identity | Question | Example |
| --- | --- | --- |
| Declaration | What did the compiler resolve? | Cortex `GenerationMachine` with its actors and guards |
| Binding | Where does it execute? | A specific Mecha row field on PGlite or native Postgres, or a mounted region with parameters and a bound row |
| Obligation | What must be demonstrated? | A generated refusal, an authored observation or a pinned reproducer under that binding |
| Evidence | What actually happened? | Inputs, ordered observations, traces, oracle results, provenance and dependencies for that execution |

A binding can combine several declarations. A scenario can span several
bindings. An obligation has a stable logical identity independent of whether
it was scheduled this run. Keep the oracle identity separate from the
execution inputs so a pure assertion may eventually be checked against
existing observations.

1. **Pronto resolves** declarations and host bindings, including shared inputs.
   A host may refine a binding during discovery. Unknown dependencies widen
   the required inputs to the whole fixture or force live execution.
2. **Mecha plans** the current mandatory and budgeted obligations using the
   existing seed resolution and fuel policy. Preserve joint selection where
   obligations compete for fuel. A hit cannot free fuel for another draw.
   Recompute selection before considering evidence. A cache miss and a hit
   must yield the same requested work.
3. **Hosts validate** evidence against the selected concrete inputs, initial
   state, code, runtime, fixture, oracle and gate. Include the resolved seed
   and relevant budgets. Check evidence integrity and completeness. Preserve
   the distinction between executed, reused, rechecked, failed, unsupported
   and unselected work. Never infer success from a missing report or use
   PGlite evidence to satisfy a native replay.
4. **Bayt owns persistent reuse** and its bypass. Pronto supplies generated
   input references through the stack. Sayt stays a generic dispatcher.
   A success stamp suffices only when no consumer needs the original output.
   A downstream replay requires the validated histories. Keep those outputs
   distinct from generated inputs and from disposable database snapshots.
5. **The battery assembles** the current report from current obligations,
   discarding removed work and retaining gaps. Failures remain available
   for reproduction and cannot satisfy a future obligation. A forced run
   executes everything selected without reading cached successes.

## Changes that need separate decisions

* **Retire v1 decoding.** After downstream migration, a coordinated release
  can remove aggregate readers and the in-memory compatibility views.
* **Reuse whole executions.** Begin with isolated reducer tours. For
  Omnishell include the actual route files, handlers, parameters, cluster,
  seed data, mounted identity and selected event pairs. Keep shared SQL
  fixtures conservative. Removing an unrelated screen can still change
  the global event allocation. Compare partial runs with clean runs after
  edits, including allocation changes, before enabling skips.
* **Refine dependencies.** Lift the proven parts of
  [Snapcards' in-process Cortex revisions](https://github.com/bonisoft3/mecha/blob/v0.75.0/docs/machine-testing.md#incremental-cortex-revisions)
  into the shared host contract. Track reads including absence. A changed
  CEL predicate may reuse sufficient observations. SQL assertions and opaque
  callbacks execute live. Require explicit invalidation for schema, migrations,
  effects, runtime and untracked reads. Persistence across processes and
  reuse across revisions each require differential tests.
* **Unify obligations.** Extend [[2026-12-11-generated-evidence|generated evidence]]
  to lifecycle actions and handlers when their ownership and effects can
  be expressed. Allow breaking changes to declarations, report formats
  and host APIs where they remove ambiguous ownership. Keep the three
  [[../automatic-verification#Test paths|test paths]] and gate permissions
  independent of those changes.
