---
type: design
title: Automatic application verification
status: implemented bounded inventory, ARIA and workflow checks; opaque semantics and exploration limits remain explicit
---

# Automatic application verification

Pronto should derive useful application checks from the program it already
compiles, reducing dependence on LLM-authored scenarios. The target is an
application whose declarations are individually valid but collectively omit,
contradict or misconnect behavior. A correct framework can faithfully execute
such a broken application.

Prioritize unhappy paths: errors, refusals, cancellation, timeouts, exhausted
retries and stale completions. Their producers and consumers should be as
inspectable as the successful path. The author supplies the program and, when
needed, a domain invariant; the framework derives obligations, inputs and
execution traces. It must not require a second handwritten application model.

This is a proposed verification architecture. The inventory below distinguishes
existing checks from experiments and unimplemented capabilities. No current
check establishes whole-application correctness or race freedom.

## Oracle provenance

An oracle decides whether behavior is acceptable; an input generator or graph
walk decides which behavior to examine. Generating more traces cannot compensate
for an absent oracle. Moving an authored assertion from a test into CEL improves
its reuse and scope of checking, but does not make the author remember a missing
requirement.

Barr, Harman, McMinn, Shahbaz and Yoo's
[The Oracle Problem in Software Testing: A Survey](https://philmcminn.com/publications/barr2015.pdf)
(IEEE TSE, 2015) distinguishes specified, derived and implicit oracles, alongside
approaches to the absence of an automated oracle. Specified oracles use explicit
specifications; derived oracles draw expectations from other artifacts; implicit
oracles recognize broadly unacceptable behavior without a domain specification.
The survey explicitly notes that implicit oracles are contextual, not universal.

Pronto uses four working names to distinguish the authority behind a rule.
These refine our strategy; they are not Barr's taxonomy under new names.

| Oracle class | Authority | Example | Application-specific decision |
| --- | --- | --- | --- |
| Consistency checks | Logic and declared semantics | Required constraints cannot simultaneously hold | None beyond the declarations being checked |
| Completeness checks | A framework contract defining what must be specified | A published failure outcome has no disposition | Supply the missing disposition or explicitly declare intentional ignoring |
| Policy checks | An adopted quality policy | Contrast or obstruction of interactive controls | Normally none; scoped exceptions need a reason |
| Domain contracts | Application requirements | An account balance must remain nonnegative | Decide and express the requirement |

An impossible guard alone is not a contradiction: disabling that transition may
be intentional. It conflicts with a declaration requiring that transition to be
feasible. A state without a handler is not inherently incomplete: terminal states
and ignored events can be valid. Completeness requires an explicit definition of
what must be covered. Visual overlap is not universally wrong either; the visual
battery's policies define which obstruction is unacceptable and where they apply.

Oracle class, coverage route and verification layer are independent dimensions.
An exclusivity obligation derived from a single-selection contract can be checked
by graph analysis, Z3 or execution. Calling a test generated does not identify
where its expectation came from. Contradictions are relative to trusted semantics;
a contradiction in the specification does not identify which declaration is wrong.

## Three routes to coverage

Use these routes in order when adding a check. Route numbers do not identify the
four oracle classes above.

1. **Apply reusable default checks without additional application authoring.**
   Always first look for a consistency, completeness or quality rule that can
   apply to existing declarations across apps. The visual battery demonstrates
   this route: an author need not remember to write a contrast or obstruction
   assertion for every screen. Its power comes from reusable oracles, not merely
   from generating screenshots. Expand this route to unhappy paths as well.
2. **Derive obligations from semantic contracts needed to build the app.**
   This is the underdeveloped route. Selection cardinality, resource ownership,
   invocation lifetime, operation identity and source/sink guarantees should
   create obligations automatically. Declare the semantics once; do not require
   a separately authored test that repeats their consequences. A navigation
   binding may establish exclusivity and agreement with the authoritative
   destination, but latest-request-wins must come from a declared contract or an
   explicit navigation policy, not from the verifier's guess.
3. **Author domain contracts and acceptance examples for the remaining intent.**
   Prefer invariants adjacent to their machines or composition over bespoke
   procedural tests for properties that the supported checker can enforce.
   Preserve acceptance examples for concrete business outcomes and independent
   evidence that the contract itself captures the requirement. The framework
   supplies supported inputs and schedules; the author supplies domain meaning.

The aim is fewer independent correctness decisions for an LLM to remember.
Turning every existing test into an LLM-authored CEL expression achieves only
part of that aim. When a recurring domain contract can be expressed by a reusable
semantic role, promote it to route 2; promote broadly applicable checks to route 1.
Do not promote an application preference into an unqualified universal rule.

## Implemented checks

The existing type, CUE and DuckDB checks establish supported structural facts.
The new obligation inventory reuses these declarations; it does not inspect SQL
or Jessie implementations to manufacture application contracts.

| Surface | Checker | Claim |
| --- | --- | --- |
| ARIA declarations | [omnishell/check-aria.ts](https://github.com/bonisoft3/omnishell/blob/v0.74.0/check-aria.ts) | Supported cardinality, required roles and references; dynamic ownership, fragment boundaries and ARIA inside mounted item templates remain explicitly unchecked. |
| Presentation dependencies | [omnishell/check-presentation.ts](https://github.com/bonisoft3/omnishell/blob/v0.74.0/check-presentation.ts) | A supported reachable UI state has a declared presentation consumer or interaction. Declared CSS use does not prove computed visibility. |
| Source/outcome wiring | [[../check-outcomes.ts]] | Declared outcomes have dispositions, names/types agree, and attachment references match their declared hosts. |
| Finite workflows | [[../check-workflows.ts]] | Completion and reachability in the supported projected host graph. Opaque guards branch nondeterministically; this is not data feasibility or eventual delivery. |

[[../check-verification.ts]] combines declaration obligations without presenting
satisfied counts as a correctness percentage. Each diagnostic names its property,
status, evidence, assumptions and oracle authority. Supported violations fail the
gate; unchecked results identify work the checker cannot establish.

Workflow projection uses [[../workflow-control.ts|XState]] for ordinary charts and
[[../workflow-omnishell-control.ts|the actual terminal machine engine]] for row
charts. Those hosts differ in persisted-state restoration and event handling;
using one as an oracle for the other would confuse framework semantics with
application errors. Persistent services are not required to terminate. Finite
invocations inside them still carry completion and lifetime obligations.

Invocation metadata identifies which adapter can produce completion/error events
and who owns attachment cleanup. Source disposal does not cancel accepted durable
work. A query source publishes facts, while an effect's sink owns execution and
delivery guarantees. No checker silently imposes at-least-once delivery.

## Input and trace coverage

The existing mounted chart walker executes the terminal against a simulated seed
store. Its local transition checks do not establish database authorization,
defaults, triggers or delivery. A full-screen mount can execute unrelated backend
handlers before reaching a local chart. Treating their writes as successful would
be an assumption about the application, not proof of those effects.

Coherent persisted witnesses and execution against an isolated authorized backend
remain extensions. A stricter walker must report unsupported server effects as
coverage gaps; a captured startup snapshot alone cannot model later lease renewals
or other timed writes. These extensions are separate from the static inventory.

The typed handler battery supplies portable boundary inputs and checks actual
caged handlers. It does not know all cross-field invariants or producer
preconditions. CEL is the preferred existing language for domain constraints;
solver-guided correlated inputs remain a separate extension and cannot supply a
missing business oracle.

## Four layers and backend counterparts

| Layer | Frontend | Backend |
| --- | --- | --- |
| Structural inventory | Declared consumers, references, ownership and cardinality | Source/event/type linkage, effect outcomes and finite workflow obligations |
| Conditional analysis | Supported chart and input predicates | Supported control/effect contracts, with unsupported SQL/Jessie internals left opaque |
| Fast execution | Linkedom, actual terminal interpreter, held clocks and witness rows | Actual reducers and compatible embedded database replay |
| Real host | Browser layout, native properties, navigation and scheduling | Native PostgreSQL transactions, admission locks, workers and external delivery |

Reuse the same declared oracle as far as its meaning survives each host. Reduce
trace breadth as execution cost rises. Passing a symbolic or embedded model does
not establish native isolation, layout, delivery or race freedom. Differential
checks between hosts establish framework conformance; they are not independent
application oracles.

## Verification subject and execution selection

The subject being validated is independent of oracle provenance. A generated
oracle may validate the framework, the application's composition, or its domain
requirements. Passing framework conformance must not count as independent
application correctness evidence.

| Subject | Question | Default execution |
| --- | --- | --- |
| Framework conformance | Does the compiler/runtime honor declared semantics? | A selected framework battery covering feature combinations and host differences |
| Application composition | Do this app's declarations connect into a coherent system? | Structural checks on every app; bounded execution for properties needing concrete data |
| Application requirements | Does the coherent system implement the intended behavior? | The app's contracts and acceptance cases, across relevant histories |
| App/framework integration | Does this app's generated artifact work on its actual migrated schema and hosts? | A small per-app smoke battery; expand after relevant contract, migration, or host changes |

Quality policies apply across these subjects. Their reuse does not make their
evaluation on each app redundant: one app can have obstructed controls while
the framework correctly renders both apps.

### Recorded implementation candidates

These are proposed oracle implementations, not completed verification gates.
The [IVM/CDC spike](https://github.com/bonisoft3/mecha/blob/v0.74.0/docs/decisions/2026-11-23-ivm-oracles.md)
establishes a possible execution mechanism, not their application semantics.

| Candidate | Framework obligation | Application-composition obligation |
| --- | --- | --- |
| Canonical state, membership and published surfaces | Settlement preserves phase, revision, membership linkage and declared projections | Readers bind to the intended instance, seat and visibility scope |
| Timers and persisted schedules | Entry/reentry, firing and cancellation maintain outstanding timer identity and deadline | Required finite workflows have a disposition for silence; timeout paths release the resources they claim to release |
| Invocations, work and outcomes | Declared work is claimed atomically; only matching recorded outcomes authorize completion | Every declared outcome has a disposition; invocation keys and inputs are compatible with the intended lifetime and request identity |
| Query-driven machines and watched data | Reconciliation dispatches facts and reaches its supported fixed point before commit | Declared dependencies cover source reads; source selection reaches intended instances; guards and transitions cover required outcomes and avoid contradictory obligations |
| Declared database actions and lifecycle provisioning | Accepted actions produce their declared effects at the required transaction boundary | The composed producers establish prerequisites required by consumers; keys, runs, scopes and lifetimes agree |

Some composition checks require a semantic contract that the app does not yet
declare. Report that absence rather than guess intent. Opaque SQL/Jessie reads
cannot establish dependency completeness; a one-time `ensure` does not imply
permanent ownership; a correctly reconciled machine can still encode the wrong
business rule. Detecting a missing watcher declaration is application analysis;
detecting that a declared watcher was not installed is framework conformance.

Build the framework battery around semantic features, not a fixed list of app
names: guarded timer alternatives, compound states, duplicate outcomes, rollback,
reentry, retained migrations, memberships and cross-machine effects. Keep small
focused framework fixtures; Snapcards is the sole application host for this
framework-validation battery. Missing feature combinations need explicit
fixtures, not additional application-wide batteries. ApexRun retains its
application obligations and integration checks.

Do not repeat exhaustive framework exploration on every app. Cheap conformance
monitors may accompany already-generated app histories when their marginal cost
is measured and acceptable. Per-app smoke cases exercise actual declarations,
migrations and custom boundaries; native execution replays selected obligations
instead of repeating input discovery. Changes to a host, compiler contract or
migration expand the relevant selection. Framework and application findings
remain separately attributed in reports, even when one execution checks both.

## Gate permissions

Choose the gate by the resources a check needs. Generated traces, authored
scenarios and hatches follow the same rules. A fixed seed is an input.
Changing the seed does not grant a check more permissions.

| Gate | Work | Writable files | Network |
| --- | --- | --- | --- |
| `lint` | Deterministic checks of declared inputs, including compiler output and local baselines | None | None |
| `test` | Exercise behavior against fixtures, in-memory models or embedded databases | Private temporary directory per invocation | None, including loopback |
| `integrate` | Exercise the running local stack | Same private directory | Loopback and declared local services only |
| `verify` | Probe a deployed target | Explicit evidence outputs | Explicit external target and credentials |

For example, a reducer replay against embedded PGlite belongs in `test`.
Running the same proof against the stack's Postgres belongs in `integrate`.
A static check that needs scratch files moves to `test`. Keep wall time,
ambient randomness and mutable host state out of lint. Deno permissions
cannot enforce determinism.

Install tools and warm locked dependencies during setup. Supply the Git
comparison ref during checkout. Shared Deno checks run with `--no-prompt`,
`--cached-only` and frozen locks. Missing inputs fail the check. Compiler
lint denies writes, network and FFI. Native SQL integration admits
`localhost`, `127.0.0.1`, `[::1]` and `database:5432`.

For an app suite, bind the platform path and use the shared launcher
from [[../distribution/config.cue|the distribution configuration]].

```cue
cmds: ["\(pronto.#Platforms.rule); \(pronto.#DenoGate) test test --config tests/deno.json tests/example.test.ts"]
```

The first `test` selects the gate. The second selects the Deno subcommand
(`test` or `run`). The launcher passes selected environment inputs and sets
`TMPDIR`, `TEMP` and `TMP` to fresh scratch space. Use `BATTERY_REPORT_DIR`
for battery evidence or pass `@report/name.json` as a command argument.
The parent publishes JSON to `.pronto/development/batteries/` and
`.pronto/development/` respectively, even on a failing exit, then removes
scratch. Tests get no write permission to the checkout.

For both gates, the launcher enables V8 memory saver mode in the child
process. This trades CPU time for a smaller heap without setting a hard
limit. An explicit `--v8-flags=…` replaces this default for that suite.
The setting does not apply to browsers, forked tools or direct Deno commands.

These restrictions apply to the Deno code in shared checks and suites using
the launcher. Declare required executables explicitly. Forked tools such as
Z3 and native libraries such as DuckDB run with host privileges. FFI suites and suites
that specify `--node-config` immediately after the Deno subcommand get
broad reads for Node configuration discovery and cached WASM assets. Custom shell and
browser commands own their permissions. The launcher does not isolate the
process tree or implement deployment verification.

## Test paths

Use [the shared
machine battery](https://github.com/bonisoft3/mecha/blob/v0.74.0/docs/machine-testing.md#pronto-app-tests) first. Add authored scenarios when the business requirement
needs a separate oracle. Keep direct tests for behavior outside the model,
such as the planner's own failure handling.

`check-verification.ts` lists generated targets, authored scenarios and test
modules under `tests/`. Classification is optional. Unlisted modules appear
as `unclassified` and produce a single advisory warning. They run normally.
An optional `tests/test-paths.json` can list `battery` modules and map
explicit `hatches` to their reasons.

```json
{
  "battery": ["checkout.test.ts"],
  "hatches": {
    "planner.test.ts": "Exercises planner failures before any machine can run."
  }
}
```

Paths are relative to `tests/`. Lint checks declared entries for duplicates,
stale paths and empty reasons. Execution reports establish which cases passed.

See [[decisions/2026-12-19-machine-verification|generated machine files and shared verification]] for the separation of declarations, execution hosts and evidence.

### Follow-up on machine ownership

Explore requiring every state change to belong to a machine. Give the
planner a common hierarchy of machines, states and transitions. Each
transition owns its event, guards, actions and effects. Invariants judge
the resulting histories.

Start with the existing [[archive/2026-10-12-lifecycle-guards|one-state
lifecycle machines]]. Tour insert, update and delete with different actors
and related rows, covering both acceptance and refusal. Keep pure handlers
as functions. Derive obligations from their call sites and contracts,
using seeded draws to find witnesses. Count obligations separately from
draws. This design is future work and introduces no authoring requirement.

## Authoring and test retirement

Start with reusable consistency and quality policies, then derive obligations
from contracts already needed by the application. ARIA is useful because it
provides existing role and ownership semantics instead of a new assertion DSL.
Backend ownership, cardinality and workflow obligations likewise need explicit
scope; authorization and occupancy are different properties.

Guide application authors toward acceptance criteria and CEL invariants next to
the owning declarations. A contract is usually cheaper to reuse across traces
than a bespoke scenario, but the author still has to identify its requirement.
Do not pretend this removes the oracle problem. Mandatory declarations should
express capabilities the compiler genuinely needs, rather than force arbitrary
business semantics through unification.

Prioritize failure, timeout, refusal, cancellation and stale-completion paths.
Retain application tests for business meaning and unsupported boundaries. Retire
a scenario only when the same failure is demonstrably caught by a cheaper,
maintained gate. Historical before/after replay is useful evidence; passing
current apps alone is not evidence that a verifier detects their past defects.

The navigation lifetime implementation restores the committed machine attachment
when presentation recovers from failure. These are framework corrections; they
must not be counted as newly discovered application bugs.

The generated Mecha test and integration checks are described in
[automated machine coverage](https://github.com/bonisoft3/mecha/blob/v0.74.0/docs/machine-testing.md).
They retain uncovered obligations and concrete replay histories; graph coverage
alone is not an independent behavioral oracle.
