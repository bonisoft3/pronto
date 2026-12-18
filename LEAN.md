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

For the Docker sync path, run `deno task test:lean-diff:docker` from
`plugins/pronto` with the pinned Lean on `PATH` (or set `LEAN_BIN`). The test
compares PostgreSQL logical decoding with Electric deliveries by transaction,
operation and primary key. It checks order across commits and within a commit,
including a rolled-back write, and exercises the verifier with a dropped delivery.
The full `test:lean-diff:appliance` task builds the Yogurt release fixture and
compares an inserted row's PostgreSQL transaction ID with the live shape the
appliance serves. The [[docs/decisions/2026-11-21-proven-cortex|decision record]]
lists the proof's assumptions.

The proof has already paid for itself in the design. Violations indexed by
position, the chart as rows under one query, effects read from the ledger and
never from app state, fuel as the guarantee that things end: each came from
trying to state the theorem and finding that the simpler system was also the
provable one.
