---
type: investigation
title: Session replay
description: Committed backend replay in Docker Ping and Deno releases, and the proposed manager for replaying reader sessions.
status: open
---

# Session replay — investigation

Status: **open** for reader sessions. The Docker Ping fixture and the Deno release implement
committed backend replay. The session manager and the upload of terminal
recordings remain proposals.

## Replaying committed backend steps

The Ping fixture answers a narrower question than terminal replay. Starting from
the same appliance image and seed, can a sequence of successful inputs produce
the same committed changes? One step can change several rows. A recorded effect
answer is a separate input, so a replay can stop with work outstanding.

Ping starts in a fresh database with an empty Ping table and a count of zero.
One transaction creates the row and moves it to `sending`. The machine claims
an Airlock request. The recording keeps the row ID, request key, effect name,
instance, frozen payload and settled outcome. A separate logical decoding slot
observes the ordered changes to `ping` and `ping_count`, grouped by transaction.
The comparison omits the per-run transaction IDs and keeps row values and commit
boundaries. Worker metadata and the rest of the appliance database are outside
this fixture's comparison.

Replay starts the recorded image by digest in a fresh container. It holds the
Airlock worker, executes the initiating write, and compares the pending request
and first commit. At the next step it supplies the recorded outcome to the
pending ledger entry. Airlock's normal redelivery path advances the row; the
drain computes its count. The fixture compares both resulting commits and
checks the embedded bridge observed zero calls. A terminal gesture, a clock
input or a second concurrent request would need its own recording boundary.

From `plugins/pronto`, with the locally built Ping appliance image and its
database name, run:

```sh
deno run -A ping-replay.ts record "$image" "$database" ping.json
deno run -A ping-replay.ts replay ping.json --through=request
deno run -A ping-replay.ts replay ping.json
```

Each replay prints its reached state and removes its scratch container. The
recording and local image can be reused. The `test:lean-diff:appliance` task
builds the fixture, exercises both replay positions and checks that changing
the recorded reply makes the commit comparison fail.
[[decisions/2026-11-21-time-machine|The time machine]] covers the larger design.

## Replaying a Deno release

A release can run a local test plan against its own PGlite snapshot. Each
`post` submits one row to the cluster's CRUD handler as the session guest.
Each `advanceTo` runs due cluster timers in deadline order. The same guest
and starting instant are restored on replay. A plan for the tally fixture in
`bundle/deno_test.ts` looks like this:

```json
{
  "start": "2030-01-01T00:00:00.000Z",
  "observe": ["tally", "schedule", "fired"],
  "steps": [
    {"post": "tally", "body": {"id": "timed", "n": 9}},
    {"advanceTo": "2030-01-01T00:00:04.000Z"},
    {"advanceTo": "2030-01-01T00:00:05.000Z"}
  ]
}
```

From the built release directory, with the same deployment selected each time:

```sh
deno run -A server.js --record plan.json trace.json
deno run -A server.js --replay trace.json --through=2
deno run -A server.js --replay trace.json
```

Each invocation opens a fresh in-memory database. Recording writes a new trace
file after every step succeeds. Replay checks the release files and deployment,
then prints the verified receipts through the requested step. In this example
the POST and its trigger commit the tally and schedule together. At four seconds
there are no further changes. At five seconds the ticker inserts the tick and
updates the schedule watermark in separate transactions.

Transactional row triggers observe inserts, updates and deletes on the named
public tables after cluster boot. The receipts keep operation order, before and
after images as PostgreSQL JSON text (preserving numeric precision), and
transaction boundaries. The held clock drives cluster timers and
`machine_clock()`. App code that reads wall time directly or generates random
values can still diverge. This driver covers scripted backend tests. Capturing
live traffic, replaying Airlock outcomes on Deno, and driving Cloudflare or
Pages remain separate work.

The [[../LEAN|differential stream suite]] runs portable SQL traces on both Deno
and Docker with the same step comparison and prefix debugging. Its fixture
records shape deliveries and verifies them against each database’s commits.

## Constraints set by the owner

- **Consent.** A session uploads automatically on a program error, under a
  privacy tier. That tier is unbuilt and undefined:
  [[decisions/2026-11-22-telemetry-tags-and-consent|telemetry, tags and consent]]
  defines only `advertising` (asked through the bar) and `measurement` (the app's
  first-party events, never asked), and its replicated consent row and fan-out
  enforcement are unbuilt. Consent is declared only with `meta.googleTag`, so an
  app without Google Ads has no consent declaration at all. A recording carries
  user content (rows, form values, server answers), so the tier needs its own
  category, disclosure and opt-in or opt-out rule, and one enforcement point
  before upload. Continuous recording of healthy sessions is an app's opt-in.
- **One link replays faithfully.** Following the link boots the right app at the
  right version and replays the session. The manager therefore lives outside the
  app, and every app gets a default one without declaring it.
- **No retained versions.** Pronto builds deterministically, so a session's
  version is rebuilt from source rather than kept. A layer above may later cache
  rebuilt versions; nothing depends on it.

## What a recording is

Omnishell's design already defines it ([omnishell's
Sessions](https://github.com/bonisoft3/omnishell/blob/v0.81.0/PENDING.md#sessions)): the initial rows, every input that crosses into the terminal
(gestures, form values, each dealt draw, each server answer), the seed and the
clock, and the program's sha. Everything else re-derives, so a recording is
kilobytes where a DOM capture is megabytes, and replay is exact rather than a
visual approximation.

Two consequences for the backend:

- **The backend is not copied into the recording, and not rebuilt for a replay.**
  Each server answer is kept as the terminal received it, so a replay needs no
  backend at all, and stays exact after the backend has moved on. Rebuilding
  backend state at a point in time from the WAL and the lake was the alternative;
  it is bounded by retention and far harder.
- **The backend is reached by correlation.** Each recorded answer keeps the
  `traceparent` its request carried. Built today: Caddy continues an incoming
  `traceparent` only where tracing is on, which is k8s alone (`PRONTO_TRACING`;
  off on the other container targets, and cloudflare runs no Caddy), and
  `mecha.txn_trace` maps a transaction to its trace only on the container and k8s
  tiers for tables in a CDC publication, so an app without capture has none. Unbuilt
  prerequisites for step N of a replay to lead to its Jaeger trace and the ledger
  rows it caused: the terminal starting a trace per action, and `traceparent` in
  the airlock's `external_effect_ledger`, in Graphile job payloads and on the
  airlock's outbound calls (none carry it today).

What "the right version" must name, with no retained bundles: the program's sha
alone does not say which source to rebuild. A recording also carries the
release's source commit and the app's path, so the replayer can check out and
build exactly that.

## Capture, as currently sketched

- On the device, an always-on bounded ring in a reserved local table no app read
  sees, as omnishell sketches.
- Recordings are blobs, not analytics rows, so they do not fit `/e` (itself
  unbuilt; a beacon body is small) and need object storage. Blob claims authorize
  writes only: the `mecha-objects` bucket and its `/blobs/*` routes are public on
  every target and documented as not for private uploads
  ([[release-targets]]), and edge caches them. Recordings therefore need a
  **private** store, a read that authorizes the viewer on every fetch including
  the replayer's, and server-side deletion for retention and account removal,
  which the public door rejects. A prefix inside `mecha-objects` is not private,
  and neither is another bucket on the same object service: the door's
  `/blobs/` read and imgproxy reach every bucket on `rclone-s3`, and the edge
  serves every prefix of its bucket publicly. The store is therefore a separate
  service or binding no public route reaches. Blob claims are no reuse either:
  `claim_key` takes flat keys in `mecha-objects` only. None of this exists;
  private blob storage is a prerequisite.
- An index row per session, a framework table (unbuilt, like the replicated
  consent row it would sit beside), written by an RPC that derives the owner from
  the token: a high-entropy id (the six-character omnishell id is a local
  screenshot handle, too short to be a secret), the owner (the same
  `anonymous_id`/`user_id` events carry), the source commit, the app, start and
  end, screens visited, the error, the trace ids, size, and expiry. The commit
  and app are stamped by the release or checked against the known releases, never
  taken from the client, since the replayer builds what they name.
- Authentication never enters a recording: the bearer token, the refresh token,
  shape tokens and WebAuthn responses in `/auth/*` answers, and the stored
  `pronto-token`, are replaced before the local ring, and the replay runs on a
  fixture session it mints. A recording that carried them would hand every
  authorized viewer the reader's live session.
- Fields declared secret are recorded as placeholders the replay substitutes,
  and so is every gesture aimed at a secret field before it is submitted (each
  keystroke into a PIN's input included): nothing a reader types into one enters
  the local ring or the upload. Retention is bounded and an owner's recordings go
  with their account.
- For Rill to list sessions, the index must also reach the lake: Rill reads the
  lake alone.

## The manager

The manager has two jobs that the candidates split differently: **browse**
(list, filter, see the error and the steps) and **replay** (boot the version and
drive it, with a scrub).

### Rill for browsing

Rill can be the browse half with no UI of our own. A metrics view over the lake's
session index gives the explore dashboard its filters (app, screen, error,
release, day), and a dimension's `uri` makes each session a link: either a column
that already holds the URL, or a SQL expression that builds it
([Rill: dimension uri](https://docs.rilldata.com/build/metrics-view/dimensions/dimension-uri)).
That would be the default for every app, but only after unbuilt work: Rill
project emission, lake ingestion of events and the hosting and auth around Rill
are proposed in the telemetry record, not built, and the link is one more
dimension on top of them.

What Rill cannot be is the player: it renders its own components, so the replay
half lives behind the link.

### The replayer behind the link

A link `/<replayer>/r/<id>` authenticates the viewer as an authorized reader of
that recording (the id is not a credential), then reads the index row, checks out the source commit,
builds the app (no retained version, per the constraint), and serves its terminal
with `?replay=<id>&to=N` in fixture mode under the manual clock, on an isolated
origin: a per-recording origin, or a sandboxed frame with an opaque origin, that holds none
of the viewer's replayer credentials and receives only that one recording, or a
token scoped to it. The replayed code is a historical commit, hatches included,
and on the replayer's own origin a bug or a hatch could use the viewer's session
to read every recording the viewer may. The terminal also routes on paths from
`/` or a build-time base, so it is served at its own root there rather than under
`/<replayer>/r/<id>`. The two are not interchangeable today: an opaque-origin
frame has no `localStorage` and no history the terminal can push, and omnishell
reads both unguarded, so that form needs in-memory storage and routing in
fixture mode; a frame allowed its own origin must be a per-recording origin, not
one shared frame host, or recordings share storage. The scrub is the step
counter. The first open of an unbuilt version waits on a build; that
wait is what the later caching layer removes.

### Reusing a player instead of drawing one

Every mature replay product records the DOM, not inputs, so none of them can take
our recording as it is:

| Candidate | What it is | Fit |
|---|---|---|
| [OpenReplay](https://www.openreplay.com/) | Self-hosted replay, devtools, analytics; MIT except its `ee` directory | Its own tracker protocol and ingest; a whole second stack beside the lake. |
| [Highlight](https://www.highlight.io/blog/joining-launchdarkly) | Open-source replay, errors, logs, traces | Acquired by LaunchDarkly in 2025; open-source development has slowed and the hosted product is folding into LaunchDarkly. |
| [PostHog](https://posthog.com/blog/best-open-source-session-replay-tools) | Analytics with replay | Rejected for the lake already: a second copy of every user, and a heavy self-hosted stack. |
| [Replay.io](https://docs.replay.io/basics/time-travel/how-does-time-travel-work) | A deterministic browser recording the runtime's non-determinism | The closest idea to ours, at the browser level and as a service; it records its own browser, not ours. |
| [rrweb player](https://unpkg.com/rrweb-player@2.0.1/README.md) | The open player most of the above build on: a JSON event array in, a timeline with controls out | Usable as a component, not a product. |

The option this raises: keep the recording as inputs, and **render it to rrweb
events on demand**. Replay the recording headless, record the resulting DOM with rrweb's
recorder, and hand the events to rrweb's player. The recording stays small and
exact; the player, its timeline and its custom-event markers (an error, a server
answer, a trace) come from a maintained project. The cost is that the scrub is
then a video of the DOM, while stepping the live terminal at `?replay=<id>&to=N`
keeps the app inspectable at each step; the two can coexist behind one link.

This reopens two items omnishell lists as not wanted: a production sink and DOM
capture ([omnishell's Sessions](https://github.com/bonisoft3/omnishell/blob/v0.81.0/PENDING.md#sessions)).

## Open questions

- Whether rrweb's recorder runs in linkedom, which has no layout engine or full
  CSSOM, or needs a headless browser, which changes the cost of the option.
- The consent tier, its disclosure and its enforcement point, including for apps
  without `meta.googleTag`.
- The private recording store and its authorized read.
- Whether the replayer is one service for every app or a verb each app's release
  carries (`replay@<target>`), given the build it runs on first open.
- Whether the rrweb rendering is worth its second path, or the live terminal at
  each step is the whole player.
- How long a first build may take before the link is unusable without the
  caching layer.
- Where the index row is written first (Postgres, then the lake) or only in the
  lake, given Rill reads the lake and the RPC writes Postgres.
