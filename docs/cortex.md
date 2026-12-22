# Cortex machines

`state.cortex` declares `#CortexMachine`s ([[../cortex.cue]]): the app's
screens over the Mecha machines in `state.mecha`, and over the races its
screens host. Each state names the screen that hosts it and the child it
invokes: a fold the terminal runs over a Mecha machine, or a kinetic child. Nothing runs in the browser that the terminal does not record:
a child's state is rows, its pauses are the terminal's clock, its entropy is
the terminal's draw, and everything it asks of a Mecha machine is a row it
writes.

Where this vocabulary is heading — Cortex spanning the tiers, each tier's own
`#Machine` — is §4 of [[decisions/2026-09-29-cortex-machines]]. Mecha retains
the invoked domain charts, authorization, locking, writes, private views,
receipts and deadlines. The browser composition introduces no transaction coordinator, worker,
pipeline or ledger. Server-side durable work is described below.

## Machine vocabulary

Mecha machines own domain transitions and transactional effects. Omnishell
machines own UI-region transitions. Cortex machines coordinate those hosts and
kinetic actors, whose engines run continuous simulations. Running a Mecha
reducer in the browser does not make it a different kind of machine.

`state.mecha.reducers` holds bounded reducers declared with `machine` and
`rules`; `state.mecha.rows` holds transactional row machines bound by `entity`.
These remain distinct execution bindings; Cortex composition uses their
existing sources and sinks. Persisted SQL naming is covered by
[libraries/mecha/docs/machines#Bounded reducer machines](https://github.com/bonisoft3/mecha/blob/v0.74.0/docs/machines.md#bounded-reducer-machines).

An app's tests step a compiled machine through omnishell's test harness
(`test/mecha-local.ts`) and walk it with `test/mecha-battery.ts`, from the
step pronto emitted in [[compiler#Machine verification files|the reducer file]]; neither introduces a
separate machine kind or authoring grammar.

## The parent

A `#CortexMachine` is XState's own `{config, setup}`: the single statechart
coordinating the application across tiers.

A top-level state is hosted by a screen, named in `meta.screen`. Navigating to
the screen enters the state; leaving unmounts its children and drops its active
regions. Within a screen-hosted state, `states` declares the protocol and
lifecycle phases of that screen (e.g. `presence: offline | online`,
`matchmaking: idle | challenging | dueling`). The parent's top-level state is
the terminal's navigation; nested states track multi-machine coordination.

`#App` refuses a state whose screen or machine is undeclared, a session over a
machine without a lease, a sync child over a machine without a join, and a sync
child whose screen's route does not carry its `instance`.

A signal names where a Mecha machine went: `signal:<table>.<state>` is a state
of the machine on that table's entity, and `#App` refuses one naming no such
state, an arrow nothing would ever fire. The [[compiler#Machine verification files|verification index]] locates
each chart and the machines, so a test can replay a machine's paths as the
signals they send and hold the chart to hearing each one.

## Affordances, Commands, and Intents

To prevent overlap with [Omnishell machines](https://github.com/bonisoft3/omnishell/blob/v0.74.0/docs/machines.md#machines),
Cortex does not listen to raw DOM gestures (`click@<id>`, keyboard events).
Local UI widget concerns — modal visibility, selected tab, input field values,
and hover states — remain strictly in **Omnishell `#Machine`** on `tab` rows (Level ≤ 2).

Instead, Cortex answers **Intents**, piggybacking on the WHATWG
`CommandEvent` standard (`commandfor` and `command`) and DOM `CustomEvent`
bubbling:

1. **Affordance (DOM):** A button declares its semantic command:
   `<button commandfor="lobby" command="--challenge" value="{{racer.id}}">`.
2. **Omnishell Machine (Level ≤ 2):** Responds to the `command` event, updates
   local presentation rows (spinners, form state), and raises a typed
   semantic Intent.
3. **Cortex Machine (Level 4):** Catches the Intent (`intent:challenge`),
   checks protocol preconditions (e.g. is the inviter online?), coordinates
   transitional states, and invokes the child Mecha machine.

Expected user input is therefore formally defined: in any active Cortex state,
the enabled `intent:*` transitions dictate which user actions are valid. An
affordance whose command raises an intent unhandled by the active Cortex state
is statically refused at generate time.

## Invoking a Mecha machine

A Cortex state invokes a Mecha machine (`invoke.src`) through its declared
ports, either declaratively with explicit `input` or through an actor fold
where custom aggregation is required:

| `via` | Child | Lifetime |
| --- | --- | --- |
| `session` | holds a lease row on the terminal's clock | while the screen is open; a lapsed lease is the ticker's to drop |
| `sync` | opens the instance its route names and commands it | attached: leaving detaches, and the instance plays on |
| `local` | plays the machine's own reducer in the terminal | owned; its state is the app's rows |
| `kinetic` | hosts a race on the screen's mount ([below](#kinetic)) | the screen's: leaving stops the host and drops its ring |

Declarative invocations allow the compiler to derive surface row writes
(`<m>_open`, `<m>_command`, `<m>_lease`) directly from the invocation input,
verifying Mecha's admission rules as precondition guards on the transition.
Where custom client entropy or multi-machine aggregation is needed, `handler`
supplies the fold: `write.ts` emits `shell/handlers/<actor>.js` from the app's
Jessie module `({context, event}, {machine, machines})`.

### Through rows

A Mecha machine's surface is the live entities the app declares beside it,
checked against it by [[../mecha-surface.ts]] as the migration is written:

| Entity | Written by | Says |
| --- | --- | --- |
| `<m>_seat` | the machine, at every accepted step | a reader's view, private to them |
| `<m>_command` | the reader | an event; the insert dispatches it and stamps the receipt on the row |
| `<m>_open` | the reader | a creation or a join; the insert runs the admission and stamps it |
| `<m>_public` | the machine | what anyone may read, where the machine publishes |
| `<m>_lease` | the reader | a tab's lease; writing admits and renews, deleting leaves |

A row's key is what it says. A command is keyed by its instance, the revision
it was made at, the seat and the gesture, so the same gesture twice is one row
and the store's outbox replays it under the same key; a gesture on a stale view
is a stale-revision receipt. A creation is keyed by its instance's id, drawn by
the terminal. A domain refusal is a receipt on the row; a protocol violation is
a 4xx and arrives at the fold as `refused`. Deadlines are armed on the ticker
as a state with an `after` is entered, so a timeout and a lapsed lease fire whether
anyone is reading.

A seat's columns past the protocol's are its view's fields of the same name,
and a public row's its projection's: the bar lists rooms by the seat's
`variant`. A view, a request and an input travel as JSON in a text column,
since a server table's columns ride the change feed, which has no `json`.

### Session

The fold draws a lease key once per tab and holds it; renewing is a `then` on
the terminal's clock. A fold's seat is held through its waits, so the renewal
sits on a seat of its own and the screen's other folds never wait a beat for
it. A tab that closes stops renewing, and the machine's timer drops it.

### Sync

The screen's route carries the instance. The fold reads the room's seat,
commands and admissions through named reads filtered by the route, and a slot
keyed by the route names the instance before any row of it exists. With no
seat, it asks to join under a drawn key; with one, it draws the seat's view
into the screen's rows and turns a gesture into a command row.

### Local

The invoke names a machine with an object initializer. The terminal plays the
machine's own reducer; a Mecha-tier event is executed with `tier: "mecha"`,
standing in for Mecha's ports and ticker. Because it is a handler, everything
the game is lives in rows and every step is the terminal's, so a local game
replays like any other screen:

- its state is a row the module writes, at the durability the app declares;
- a pause is a `then` delay on the terminal's clock;
- entropy is the terminal's draw (`then: {seed: true}` or `{uuid: true}`), recorded on a row and
  expanded purely — never ambient randomness or the wall clock, which the cage
  refuses anyway;
- a gesture writes an intent row, and the fold the app seats with
  `data-on-mutation` applies it, so no two steps race over the game. A seat
  wakes on writes to its region's own table, so the gesture also touches that
  table's row.

The module decides when a game starts and what a save from another machine
version means; Truco deals a new game rather than resume one.

## Kinetic

`via: "kinetic"` hosts a race rather than reaching a machine: the actor
names its `engine` and `sound` (`surface.engines`), its `presenter`
(`capabilities.vendored`), the car's `bindings` (and each hot seat's), and the
`menu` and `pause` presses a reduce hears between races
(`cortex.cue` `#KineticActor`). `#App` refuses one whose engine, sound role
or presenter is undeclared, and one whose screen carries no
`data-kinetic="<actor>"`. Its `handler` is no composed fold but the screen's
own reduce, named by the mount's region: it hears each lifted milestone and
menu press as an event and answers in rows, and the row's columns are the
mount's props, so the race is the row's to start, hold and hand to the menu
([the kinetic child](https://github.com/bonisoft3/omnishell/blob/v0.74.0/docs/kinetic.md#the-kinetic-child)). With
`mode: online` the row races one seat of a GGRS session whose two session
descriptions a Mecha machine's rows carry, and its milestones go back to that
machine as commands, which Apex Run's lobby fold sends to `apexrun_duel`. Why
the race reaches rows only so is
[[decisions/2026-10-23-kinetic-machine|the kinetic-machine record]]; Apex
Run's run machine (`shell/handlers/run.js`) is the instance.

## Evidence

Truco's root machine is its own `machines/root.cue`. `test:mecha` covers the
reducer's commands, races, receipts, timers and Airlock claim on the surface
rows, and the surface check's refusals. Truco's `tests/online.integration.test.ts`
runs its machines through their surface in PostgreSQL under the generated
policies — leases, challenges, admissions, seat races, team matches, the
ticker's timeouts — and two readers completing a match through PostgREST as
the store writes it.

The interactive graph is verified by walking the composition:
- **The walk** (`test/walker.ts`, extending Omnishell's Chinese Postman tour):
  exercises the composition from DOM affordances (`command=...`) through
  Omnishell's local state, raising intents (`intent:...`) into Cortex's statechart
  and driving Mecha invocations. An unhandled intent, dead arrow, or intent fired
  without satisfying protocol prerequisites (e.g. issuing a challenge while
  offline) fails coverage.
- **Surface checks**: Truco's mounted lobby and table screens check the folds'
  keys, draws and renewal on the harness's store and clock.

Mounting does not establish browser layout, Electric delivery or full-shell
acceptance; these are executable safety checks, not an unbounded proof of
liveness.

## Transactional sources

A chart with `config.meta.host: "mecha"` owns the state field of a server
entity. Its `meta` names the entity, field, source function, migration, and
watched entities. Root invocations name `via: "query"` actors whose SQL returns
`key`, `event`, and `payload`; `event` must match the actor's declared event.
The compiler rejects unsupported chart constructs and uninvoked sources.

Source reconciliation runs in the database transaction. It dispatches facts
through the row trigger and repeats when effects change watched data, with a
finite bound for cycles. The private `cortex_runtime` tables hold only
transaction-scoped dispatch and drain state. The request-entry gate acquires a
shared advisory lock before writes take row or incremental-view locks. Direct
SQL writers can receive a serialization failure and must retry the transaction.

Named guards contain SQL; named actions lower to Mecha actions. External-effect
outcomes may use ordered guarded branches with an unguarded fallback. The
ledger's recorded outcome determines which branches are eligible, including
when success and failure share a target.

## Hosted composition and observations

`#CortexComposition` projects one root definition into independently hosted
charts. A `via: "mecha", lifetime: "row"` actor contains a backend chart;
leaving its browser attachment does not destroy its durable instance. A
`via: "rows", lifetime: "attachment"` actor names a screen and its row-chart
families, mounted through `data-cortex-family`. A `via: "navigation"` actor
resolves and activates the destination. Failed activation restores the last
committed chart snapshot and its row attachments.

An `observe` actor subscribes to a table while its owning invocation is active.
`match` maps source keys to fields of the observing row; `require` lists other
row fields that must be present before attachment. A `machine` reference resolves
the observed backend chart's table and state field through composition. Pass only
the entity table mappings these references need, avoiding a dependency on the
whole derived entity graph.

With `field` and `event`, observations emit the event prefix followed by the
observed string, also available as `event.value`. `suffix: false` instead emits
that exact event name with the same value. This supports identifiers and other
open-ended values without requiring wildcard transitions:

```cue
{via: "observe", table: "job", field: "revision",
 match: id: "job_id", event: "revision-observed", suffix: false}
```

`missing` names the event for confirmed absence; an unconfirmed local cache miss
is not deletion. Delivery rechecks attachment identity, discards stale reads and
acknowledges accepted snapshots. Fixed event names retain those same guarantees.

An observer restarted by the turn of its own source's delivery — a state that
re-enters itself, leaves and returns through an `always` hop, or moves to
another state invoking the same source — begins having said that snapshot, so
what a source says cannot restart it without end. What that cannot settle, such
as two sources whose deliveries move each other's identity, ends in a named
error once one unchanged snapshot is delivered eight times with nothing else
happening to the chart.
These bindings are source configuration; the machine remains XState grammar.

## Durable work

`#CortexDurable` and `compileCortexDurable` compose server-only bounded Mecha
machines with [Durex durable execution](https://github.com/bonisoft3/mecha/blob/v0.74.0/services/durex/docs/index.md). The same reducer compiler checks shapes,
guards, invariants and fuel, and emits a private PostgreSQL dispatcher. No
browser admission or command ports are emitted. A stable invoking state names a
task, immutable key/input expressions, completion events, release time and retry
budget. Entering it claims a fresh Durex invocation key and enqueues Graphile work
in the machine transition's transaction. Self-state events may update state but
cannot change the active invocation identity.

Only an outcome recorded for that task, key and instance authorizes its
completion event. Durex records the outcome and delivers the event inside the
caller's transaction, so internal PostgreSQL publication, machine completion and
the receipt can commit together. Duplicate settlement returns the recorded
outcome; a different outcome, a forged event or reuse of an old invocation key
fails. Worker restart releases only pools registered to that worker owner;
committed receipts dispose of jobs left behind before Graphile acknowledgment.
Unsettled exhausted work fails visibly.

Durex owns the private `durex` invocation and worker schema. Airlock owns external
integration, with its separate effect ledger, restricted transport and
reconciliation contract. Graphile supplies delivery and retry; the machine
owns lifecycle decisions. Batch dependencies and retained input relations remain
explicit SQL operations, while DuckDB and numerical workers implement the task.

The first consumer is [[../compute/docs/index|the compute coordinator]]. Its
compiled SQL ships with Mecha; Pronto is a build-time dependency, not a runtime
import. Compiler and real-PostgreSQL tests cover atomic entry, outcome authority,
publication rollback, duplicate settlement and invocation identity.
