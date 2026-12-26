# Lean

*By Davi de Castro Reis and Claude Fable 5.2, who wrote this essay and worked
the proof together over one long conversation.*

Pronto makes two bets. The first is that real software, the kind with users,
payments and a phone in somebody's hand, can be written as a composition of a
few small algebras and nothing else. The second is that software written that
way is a much better fit for an LLM, and can be reasoned about with the tools
mathematicians use. The [README](README.md) and its showcase argue the first.
This document argues the second, and ends in a proof that Lean has checked:
[`Pronto.lean`](docs/decisions/evidence/proven-cortex/Pronto.lean).

## Three things, over a ledger

[PHILOSOPHY.md](PHILOSOPHY.md) says software is a loop of three things: move
data, transform data, update invariants. It gives each one a school to stand
on, incremental view maintenance for the first, pure functions for the second,
a lattice of constraints and statecharts for the third.

What the three share is the thing underneath them. Every change in a Pronto
app is recorded once, in the one order the database committed it, and
everything else is derived from that record. The views move its consequences
around. The functions transform it one entry at a time. The invariants are
statements about any prefix of it. Call it the ledger. Once you look at the
system from there, the three things stop being three subsystems and become
one sentence: the state of the program is a function of its ledger.

That sentence is why this document exists. A function is something you can
prove things about, and a composition of algebras is itself an algebra.

## What you already run

None of this is exotic. Open any production system built in the last fifteen
years and you will find the same blocks.

There is a relational database, and SQL in front of it. Codd's algebra is the
most successful piece of mathematics our industry ever shipped, and nobody
argues about it anymore. There is a presentation layer, HTML and CSS, which
at its best is a pure function from data to pixels. There is some kind of
bus: the enterprise service bus of the 2000s, which the last decade rebuilt
as the log, with Kafka, event sourcing and change data capture. There is a
streaming join somewhere, Flink for the ones who could afford to operate it,
Feldera and RisingWave for the ones starting today, keeping a query current as
its inputs change. And there are the transformations, the map, filter and
reduce the functional school gave us, living in lambdas and reducers.

Every one of those blocks is an algebra, with laws people have trusted for
decades. What is not an algebra is what sits between them. A REST call from
the page to a service, a cache with a TTL someone guessed, a cron job that
reconciles two tables, a queue consumer with hand-written idempotency, a
webhook, a retry loop. Every modern application is already these five blocks,
stitched together with ad-hoc network calls, and the bugs that wake people up
at night are almost never inside a block. They live in the stitching.

Pronto keeps the blocks and deletes the stitching. Postgres holds the rows,
and its write-ahead log is the bus. A streaming engine keeps the joins
current. The same mechanism carries rows into the browser, where the HTML is
one more view of them. Pure functions transform, statecharts coordinate, and
CUE types the whole thing. The only connector left is incremental view
maintenance, and it is itself an algebra, so what you get by connecting
algebras with it is one larger algebra, with no code in between for a bug to
hide in.

## Two claims

So here is the thesis, in two parts.

The first is that this system can express useful software. The evidence is
Pronto itself. The [showcase](README.md#showcase) has a flashcard product that
sells prints, a six-player card game with regional rules, and an arcade racer
with live duels, each written by an LLM from a page of prose, and none of them
needed a line of stitching.

The second is that a system made only of algebras is well suited to LLMs and
amenable to proof. The two go together. An LLM is good at small pieces with
crisp laws and bad at holding a distributed story in its head, and a proof
assistant is exactly the same. The evidence for this part is the Lean file,
and the rest of this document is about what it says.

## What the proof says

It says that in a Pronto app nothing goes wrong quietly. Take any property of
an app that someone has written down as a query: an invariant, a statechart
arrow, a deadline. If a commit breaks it, the violation is shown at that
commit, and it stays shown. A mistake is a row in a table with a position in
the ledger, instead of a story reconstructed across a fetch, a cache and a
cron.

The model is small. An app is a starting state and a pure function from a
state and an event to the next state. The ledger is the list of events. A
commit is one event with the state before it and the state after, and a check
is any predicate over a commit. That one shape covers what used to be
separate concerns. An invariant is a check on the state after. A statechart
is a check on the edge, which is how the Cortex machines that govern an app
enter the proof: as invariants on the edges. A deadline is a check against
the clock, and the clock is a recorded event like any other.

Each check is kept as a view of its violations, rows for each offending
commit, tagged with the commit's position. The ledger only grows and its order never
changes, so the state at a position is fixed once the ledger has passed it.
A later commit that repairs the damage does not erase the row. The file ends
with the smallest example we could think of, a balance that goes 5, −2, 8.
The final state is fine and an end-of-day check would pass. The view still
shows −2 at the second commit.

From there the theorems are what you would hope for. An engine that has
reached a position shows a violation at exactly the commits where a check
failed, and a longer ledger changes none of it. An empty view certifies the
history it covers. A broken invariant has a first commit. A ledger with no
statechart violation only ever moved along declared arrows. An effect on the
outside world is settled at most once, and only after a commit asked for it.
A browser shows what the ledger will be if its pending writes are accepted,
and once they are confirmed or refused it is exactly at its position in the
ledger. And
the cascade inside a commit always ends, because every machine declares fuel
and every step spends some.

Everything that finds a mistake sooner is the same guarantee, earlier. The
statechart walk, the handler battery, a solver, a rank computed by CUE at
generate time: each shows ahead of time that some violation view will stay
empty. Run time is only the far end of a line that starts at the
type checker.

## What it leans on

The proofs are short, and we like that. It means the model made the problem
simple, and that decades of work on databases, streams and statecharts are
doing the heavy lifting. The proof takes four things from that work.

Views are maintained per commit. DBSP promises a view at every step, Pronto
feeds it one step per commit, and the file restates the piece it needs: emitting a view's change at each commit and
adding the changes back up loses nothing, and for an additive view over a
state that is the sum of its events, the change is computed from the event
alone. A check that reads such a view is then proved to satisfy what the
detection theorems ask.

The database orders commits the way the model does, which is serializability
in commit order. A statechart is its rows, enumerated by XState and read by
one query that is proved once for every chart. And the Airlock dispatches
only what it has already seen requested.

The file shows these hold together. An engine that simply recomputes
everything from the ledger satisfies them for every app and every check, and
the bank example runs the main theorem with nothing left open. That reference
engine is also the test: replay a recorded ledger through it and through
production, and the two must agree.

## The world, and time

What comes in from the world is a recorded event, it answers a request, and
it is recorded at most once. What goes out is delivered at least once, so an
effect may be dispatched several times before its outcome lands. A sink that
declares itself idempotent by key turns those dispatches into a set, and
under that declaration the effect happens at most once. The sink states what
it promises and the theorem holds on those terms.

Time gets the same treatment PHILOSOPHY.md gives it. The database is
Newtonian: one clock, the commit order, and one truth at each tick. A browser
is Einstein's observer, sitting at some earlier tick with its own guesses on
top. Browsers do not really hold different realities, they hold different
delays on the same one, and a guess is a prediction the next tick confirms or
corrects. This is the choice Figma made over CRDTs, and it is why the proof
contains no merge. The same shape repeats at other scales, a warehouse
ingesting several databases, cores retiring in one order, rollback netcode
confirming a frame: wherever an observer becomes an authority in its own
right, it gets its own ledger and the same theorems.

## Where this stands

The file checks, with no `sorry` and no axiom beyond Lean's three standard
ones. Run `lean Pronto.lean` beside it, under the toolchain pinned there.

The CLI differential test replays chart traces and recorded effects against
the reference engine. The generic ledger verifier also accepts four recordings
from a driver: OTLP spans, committed row changes, transaction markers and
client observations. Its strict verdict requires all six checks to pass.

Run `deno task test:lean-diff` from `plugins/pronto` with the pinned Lean on
`PATH` (or set `LEAN_BIN`). Every JSON trace under `lean/traces` runs on fresh
Deno and Docker hosts. Both use the replay debugger's step comparison, the
same shape client and the same Lean verifier. The verifier compares each
delivery's transaction ID, operation and key against PostgreSQL logical
decoding on Docker and transactional row triggers on PGlite. Across hosts,
receipts number transactions by first appearance and compare the published
row values selected by the fixture. A step may submit several SQL commands
before reading the shape, so burst delivery and stepping between transactions
are both covered.

To inspect the commit-order case immediately after rollback, run
`deno task debug:lean-diff --replay lean/traces/commit-order.json --through=2`.
Both hosts print their verified receipts through that checkpoint. To capture
another case against the same fixture, put its `format` and `steps` in a plan
and run `deno task debug:lean-diff --record plan.json trace.json`. Deno
records the receipts and Docker independently reproduces them before the file
is written. See [[docs/session-replay-investigation|Session replay]] for release replay.

The machine debugger opens an existing Mecha SQL coverage report, including
its shared-prefix histories. From `plugins/pronto`, for an Apex Run report
generated with seed `replay-demo`:

```sh
deno task debug:machine ../../apps/apexrun /path/to/mecha-sql-coverage.json apexrun_presence 0 0 apexrun_presence_public --through=4
```

The two indices select the root and case, both starting at zero.
`--through` counts steps from that root. Omitting it replays the full case.
Mecha restores the selected root and checks code identity, the initial
observation, and each recorded outcome on both hosts. Each host runs on a
disposable database with real commits so a live shape can observe the changes.
The JSON result includes each stimulus, phase, committed before/after values
and shape deliveries for one public-scope table with a declared single-column primary key.
The Lean verifier compares local transaction IDs before the debugger numbers
transactions for cross-host comparison.

`deno task test:machine-replay` generates the Apex Run report, exercises a
prefix on both hosts, checks the public listing through expiry, and changes a
recorded outcome to exercise divergence detection. A recorded timer stimulus
tests timer delivery. The host scheduler and opaque authored callbacks keep
their own tests. Report generation is described in
[Machine testing](https://github.com/bonisoft3/mecha/blob/v0.81.0/docs/machine-testing.md).

From `plugins/pronto`, run the generated app battery through the same debugger:

```sh
deno task replay:battery ../../apps/realworld
```

An optional second argument supplies an existing SQL battery report. The runner
replays every recorded case for a row machine's public table and public pipeline
targets, or a reducer's declared public surface. A selected projection must produce
at least one delivery over the battery. RealWorld supplies a withdrawn favorite as
a root. Its chart supplies the commands, and the generated history exercises the
count and index on both Deno/PGlite and PostgreSQL/Electric.

At each checkpoint the debugger calls the app's declared SQL drains for the changed
source as the service role. Physical source transaction IDs in a projection watermark
are compared by their observed source write. For a comparison through the deployed write and projection paths, run
`deno task test:deployed-favorite` from `plugins/pronto`. It builds both releases
and starts an isolated Compose project. The SQL battery supplies the activation and
withdrawal commands. The runner records one plan from that report, marks the first
activation with `drop-committed-reply`, and replays the file on both hosts. They
exercise Omnishell's `upsertBy` over authenticated CRUD. The transport consumes
the successful POST response and raises a network error before the store sees it.
The store confirms the generated key with an uncached read. The trace then repeats
activation and withdraws the same favorite. A fixture supplies
a second reader's active favorite because the Deno release has one guest per boot.

Each accepted write must produce the expected public count and source watermark.
Lean folds the logical intents into a set of (reader, group) pairs and checks
the settled count and every delivered count through each checkpoint. A test-only
trigger independently records the public sink writes. Lean compares their transaction
IDs, operations, keys and order with the shape stream. Deno runs its normal drain.
Docker runs Conduit and the emitted Bloblang
worker. The gate repeats the first activation with only the recount stream removed
and requires the public-count assertion to fail.

### What a count proves about a reader

Run `deno task test:snapshot` with the deployed favorite prerequisites and
Python 3. It checks the [[lean/Snapshot.lean|snapshot model]] against real
PostgreSQL reads. Use `deno task hunt:favorite` separately to check the
deployed client and worker.

For a top-level transaction known to have committed eventually, the model
tests whether its full transaction ID lies below the snapshot's exclusive
upper bound and outside its in-progress set. The visibility theorem assumes
a unique commit time per ID and an upper bound above every committed ID
at the read. It covers other transactions observed by a reader. It does
not infer commit from an arbitrary ID or cover aborted writes, subtransaction
IDs, own writes or wrapped 32-bit IDs.

Visibility alone does not select a row. For a complete history of one key
in newest-first version order, the first visible version wins. A tombstone
suppresses the older active version. The [[lean/SnapshotReplay.lean|checker]]
compares both versions of the delayed reader with `pg_visible_in_snapshot`,
the version selected by SQL and its actual contribution. It checks four
reads, before either write, during the delay, after both commits and after
both withdrawals. The fixture captures the snapshot and aggregates together
in one SQL statement. These are diagnostic reads, independent of the worker's
own snapshots.

**A public count and maximum ID cannot decide inclusion.** Suppose three
readers each insert once. A read seeing IDs 102 and 103 and one seeing 101
and 103 both report two favorites and maximum 103. For reader 101, overlaying
an active intent must give three in the first case and two in the second.
`no_public_decider` and `no_public_overlay` rule out every function of these
public fields and the acknowledged ID, including a different comparator.

**A matching private contribution is sufficient.** For a unique reader/group
key, `overlay_correct` proves that subtracting the reader's contribution from
the total and adding the intent agrees with updating and recounting the same
snapshot. Use the private pair's own total with its own contribution. To use a
newer public total exactly, the producer needs evidence from that specific
read. A separately refreshed pair and an equal maximum ID cannot certify
that match. A consistent older answer can still be stale. This applies to
both RealWorld article and Snapcards deck counts. Only RealWorld is exercised
by this fixture. Snapshot metadata stays inside the test.

**The write's own read is such a receipt.** `CountFold.others` is the count of
the group's other rows, and `others_receipt` shows it equals the receipt of
that read with the reader's contribution taken out, so `others_correct` gives
the exact count under the reader's intent. The emitted
`evidence_<pipeline>` trigger stamps it on the source row inside the writing
transaction, and `othersFor` reads it off the acknowledged row until a pair
describes that version (`asOf` equals the row's txid). The deployed fold test
checks the stamped value against the model's other readers on both hosts, and
`hunt:favorite` checks the unpaired display against it.

### RealWorld failure reproduction

Run `deno task hunt:favorite` from `plugins/pronto` with the deployed favorite
prerequisites and Python 3. The [[cli/lean/hunt_favorite.py|diagnostic]] uses
fresh releases and reports disagreements with a nonzero exit after both probes.
It leaves the production pipelines intact. The following cases reproduce on
the release built from `5c8b76afd4`.

* **Move an active favorite.** The reducer replays candidates with fresh
  readers and articles. Its minimum is a POST of one favorite on A followed
  by a PATCH of the same row's `article_id` to B. Both releases accept the
  move. Deno and Lean give counts `[0, 1]`. Docker gives `[1, 1]`. An unrelated
  write advances the worker, yet A's public count, profile entry and private
  contribution still indicate an active favorite. The source has none on A.
  Each affected Bloblang mapping targets the new article from the event.
  The API must either keep the pair immutable or arrange to invalidate both
  the old and new pairs, including the case where a group becomes empty.
* **Commit a lower transaction ID last.** The probe holds a reader's parent
  row lock so a second reader can commit and be counted first. It pauses
  the worker, releases the lock and captures the acknowledged row with the
  earlier public count. After resuming, the count changes from one to two
  with the same maximum source transaction ID. The
  [[lean/favorite-observation.ts|client arithmetic replay]] feeds captured
  inputs to OmniShell's `othersFor` in both cross-table orders. With the
  watermark comparator, source first gave `[1, 2]` and sink first `[2, 2]`
  against Lean's two committed readers: a high transaction ID alone cannot
  establish which versions a snapshot included. With the row's evidence,
  both paired orders give `[2, 2]`, and unpaired the delayed reader shows
  `[1, 1]`: their write saw nobody, which the probe asserts of
  `others_at_write` directly. This tests projection arithmetic, without
  measuring browser delivery order.

The same run disconnects the transform worker from its Compose network,
withdraws both favorites concurrently, reconnects and kills the worker,
then restarts it. It checks the recorded sink writes against Lean, allowing
adjacent identical deliveries. Recovery to zero passed in the reproductions.

The full `test:lean-diff:appliance` task builds the Yogurt release fixture and
compares an inserted row's PostgreSQL transaction ID with the live shape the
appliance serves. The [[docs/decisions/2026-11-21-proven-cortex|decision record]]
lists the proof's assumptions.

The proof has already paid for itself in the design. Violations indexed by
position, the chart as rows under one query, effects read from the ledger and
never from app state, fuel as the guarantee that things end: each came from
trying to state the theorem and finding that the simpler system was also the
provable one.
