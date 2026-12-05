---
type: decision
title: "The time machine: state keyed by its history, and pronto running its own loop"
description: Proposed, not scheduled — every reached state is a forkable snapshot addressed by the code that ran and the ledger prefix that produced it, so tests share prefixes instead of replaying them, a test suite is a view maintained by what an edit invalidates, interleavings across omnishell, Cortex and Mecha are searched deterministically, bayt executes actions under the same verdict ledger, and the development loop itself becomes a pronto app whose pure actions can run on machines nobody has to trust.
status: proposed, not scheduled
---

# The time machine

Pronto already holds that a failing test is a replay with an input nobody
recorded. This record takes the converse seriously: if every state is a
deterministic function of its history, a state never has to be reached twice.
Address it by that history, fork it, and reuse it. Applied at every altitude —
data, tests, builds, releases — the same idea makes each step cost what its
change costs, which is the [[../../PHILOSOPHY|philosophy]]'s incremental view
maintenance turned on pronto's own lifecycle.

Oracles are argued in [[../automatic-verification|automatic verification]] and
are not repeated here. This record is about reaching, sharing and invalidating
the states those oracles judge.

## The primitive: a forkable snapshot

A snapshot holds everything a tier needs to continue: the database's data
directory (PGlite's, or a Postgres template database), the configuration of
every chart, the held clock, the ledger position and the entropy drawn so far.
Its address is the digest of the code that ran — the content addresses
[[2026-10-16-releases-by-content|releases by content]] already mints — and of
the ledger prefix. Two runs that reach the same address reached the same state;
neither has to prove it.

A fork is copy-on-write: a PGlite memory clone, `CREATE DATABASE … TEMPLATE`,
or a filesystem snapshot. A test runs in a fork and the fork is dropped.
[[2026-10-27-verify-at-target|verify@target]]'s rollback for write mutations is
the special case of this for a live deployment; in a fork there is nothing to
roll back.

## Tests are Cortex machines

Verify's acceptance tests are already statecharts driving a browser. Taken
literally, a test is a Cortex machine composing the app's machines, and its
scope is every tier those compose: omnishell regions, Cortex coordination,
Mecha's row machines, reducers, drains and deadlines. The time machine
snapshots all of them at once, because a Cortex child's state is rows and its
pauses are the terminal's clock ([[../cortex|Cortex]]); nothing lives outside
what a snapshot holds.

## The prefix trie

Most of an imperative test's time is spent reaching the state it tests: sign
up, create the deck, generate two cards, then assert. Under content addressing
the suite is a trie of event prefixes. A thousand tests that begin "signed in,
one deck" compute that prefix once and fork it a thousand times; each pays only
for its own suffix. State synthesis — starting a machine at the node under test
— remains for states no history in the suite reaches.

The trie's nodes are cache entries keyed by content, so they survive across
runs and machines exactly as build outputs do.

## The suite as a maintained view

Pronto knows what each arrow runs: the handler, its declared reads, the chart
and the templates, each with its digest. An edit changes some digests, and the
verdicts invalidated are the trie edges that ran them; every other verdict
stands. "Run the suite" stops being an operation. The suite is a view of
`code × history → verdict`, maintained like any other, and re-testing after an
edit costs what the edit touched.

Incremental maintenance is already a derivative: DBSP defines it as
differentiation over streams of Z-sets, and the chain rule is why views
compose. Evaluating the same queries over another semiring (Green,
Karvounarakis and Tannen, 2007) turns that derivative into provenance — which
rows produced which — and makes invalidation exact rather than conservative.
Postgres's ProvSQL extension evaluates provenance semirings; pg_ivm does not.

## Interleavings across tiers

The bugs that survive today's gates live between tiers: a refused write under
a chart that believed it fired, a drain racing the clock, two seats diverging
in a duel. Because pronto admits no randomness outside recorded input, it
already meets the precondition of deterministic simulation testing — the
discipline behind FoundationDB's simulator, TigerBeetle's VOPR and Antithesis:
search interleavings of browser events, commits, drains and clock jumps, and
replay any failure exactly. The commit LSN is the only order between tiers, so
the search permutes commit orders and holds the rest, which collapses the space
to what can actually differ.

## Production as the oracle

Before a release adopts traffic, fork production's state at a ledger position,
replay the ledger since then through the candidate, and diff its folds against
the current release's, as Twitter's Diffy diffed a candidate service against
production. Every difference must be one the change declared; any other is a
defect found before deploy. Adoption is then a choice between two forks, and
rollback is not adopting one.

## Bayt executes

Bayt generates the configuration of each ecosystem's tools and leaves execution
to them. The step that closes the distance to Bazel is executing too: an action
is addressed by its inputs, image and command; its verdict is a row in the same
kind of ledger the tests write; its lifecycle — queued, leased, running,
verified, cached — is a chart the walk covers; and what needs rebuilding is a
view over the action graph and the ledger, maintained rather than recomputed
per invocation, as Mokhov, Mitchell and Peyton Jones's
[Build Systems à la Carte](https://dl.acm.org/doi/10.1145/3236774) (ICFP 2018)
separates a scheduler from a rebuilder. Speaking Bazel's remote execution API
lets existing caches and workers serve it.

A build action and a test step are then the same thing — a pure action keyed by
content whose result is a verdict — and the action graph and the prefix trie are
one graph.

Bayt builds pronto, so a bayt hosted by pronto is a bootstrap cycle. It takes
pronto's engines and discipline (CUE, statecharts, Jessie, a verdict ledger)
without pronto the framework, or is built the way a compiler is: by the previous
pinned release.

## Pronto running its own loop

In the limit the development loop is a pronto app. Its entities are edits,
commits, actions, verdicts, feedback, forks, cohorts and deployments. Its charts
carry a change (proposed → probing → merged | refused), a release (rolling out →
verifying → adopted | rolled back) and a fork (one reader → a cohort → everyone |
retired). Its views answer what is deployable, who runs which version, which
verdicts are stale and which feedback has no fork. Agents are effects: their
outputs land as recorded rows, are checked at commit, and replay from the
ledger.

An edit is one event, and every stage downstream is incremental: bayt reruns
the actions it invalidated, the suite reruns the edges it invalidated, the
release ships the content addresses that changed, and an open page receives the
smallest change that reaches it. Edit to production costs what the edit costs.

Feedback closes the loop. A reader's complaint is a row; a triage chart invokes
an agent; the fork it produces reaches that reader alone; a view watches whether
the complaint stops; the fork is promoted or retired. Merging is a transition
guarded by verdicts. What stays human is the protected set the loop must not
optimize against: the gates and their scoring, the acceptance ledger, and the
library of found abstractions the forks grow above.

## Compute nobody has to trust

Pure, content-addressed, deterministic actions can be checked by recomputing
them, so the machines running them need no trust. An action runs on two
machines and is accepted when the digests agree, or a sample is reproduced on
trusted hardware and a node that ever disagrees is dropped; a cache entry is
trusted only after k-of-n agreement. A slow machine is a straggler, which
MapReduce's backup tasks already answer. The tool calls that dominate an agent's
cost — builds, suites, browser runs — are exactly these actions.

What stays home is already declared: an action reading a secret field or a
SOPS secret, and any replay of production's ledger. Fixtures drawn from a
schema carry no reader's data and may leave.

## Preconditions

- **Hermeticity.** Every action whose output varies with time, network or host
  is a hole in the cache, the trie and the trust model at once. Package
  installs and archive timestamps in images are today's holes.
- **Recorded is not re-derivable.** A model's output replays from its row; no
  machine can reproduce it to check it. Agent effects stay outside verification
  by recomputation.
- **One ledger.** Everything above trusts the ledger's integrity and its order.
- **Snapshot economics.** A trie pays when forking beats replaying; a fork of a
  large database or a long-running kinetic plane can cost more than the prefix
  it saves, and the trie must measure that per node.

## Alternatives

- **Fixtures and factories** seed rows directly. They are fast, but they
  bypass the handlers and the charts, so they can construct a state no history
  reaches and miss one that every history reaches. A prefix is reached the way
  a reader reaches it.
- **Database dumps** as fixtures are histories frozen under an old schema; they
  rot with every migration. A prefix is re-derived from its events under the
  current code, and its address changes when that code does.
- **Recording at the HTTP boundary** (VCR-style) records the seams rather than
  the truth behind them, and replays a conversation no current server would
  have. The ledger records inputs; everything else is recomputed.

## First step

The trie alone, on one app's verify suite: content-addressed snapshots of
PGlite and chart state, prefixes shared, wall-clock measured before and after.
If reaching testable state dominates the suite, as expected, the gain stands on
its own, and every later layer — maintained verdicts, bayt's execution, the
loop, untrusted compute — builds on that primitive.
