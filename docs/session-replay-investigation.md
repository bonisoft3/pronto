---
type: investigation
title: Session replay
description: How a reader's session reaches the backend, and how one link boots an app at its version and replays it, from a manager outside the app that every app gets by default.
status: open
---

# Session replay — investigation

Status: **open**. Nothing here is decided or built. It records what the owner has
set as constraints, what a recording already is in omnishell's design, and the
options found for the manager that browses and replays sessions.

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
Sessions](https://github.com/bonisoft3/omnishell/blob/v0.39.0/PENDING.md#sessions)): the initial rows, every input that crosses into the terminal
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
capture ([omnishell's Sessions](https://github.com/bonisoft3/omnishell/blob/v0.39.0/PENDING.md#sessions)).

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
