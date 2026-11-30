---
type: decision
title: Admin inside the app
description: One generated operator area using the app's identity and groups, with browser analytics over authorized event reads; proposed replacement for hosted Rill on Cloudflare.
status: proposed
---

# Admin inside the app

The [[2026-11-30-telemetry-handover|handover]] asks for one operator area at
`/admin`. This proposal replaces the hosted-Rill direction in PR #2652 once
accepted. It changes the read side of [[2026-11-22-telemetry-tags-and-consent|telemetry]];
collection and conversion delivery retain their contracts.

## One entrance and one identity

Pronto generates `/admin` inside the app. Operators use its existing sign-in.
A subdomain may be declared later but is not needed to operate the app.
The first section is Analytics; conversions, consent and erasure, sessions,
flags and operations join it when their tools exist. Unbuilt sections do not
appear as working controls.

Membership in the app's admin group authorizes access. A signed-in user is
not necessarily an admin, and hiding a screen is not authorization. Every
listing and object read checks the verified session and current membership
server-side, including range requests. Membership lookup errors deny the
request; revocation takes effect on the next request. Already downloaded
data cannot be recalled.

[[../access|Access]] currently defines one service-written group-membership
entity and supports groups scoped to entity keys. It does not define a
universal operator group. Implementation must give the app's operator group
an explicit, unambiguous identity and reuse that membership model; it must
not treat membership in any entity's `admins` group as app-wide authority.
The initial administrator is provisioned through a service-authorized
operation, never by making the first visitor an admin. An app without a
provisioned administrator grants nobody access.

## Analytics reads

For Cloudflare, propose DuckDB-WASM loaded only by Analytics. The app Worker
lists the selected date partitions and proxies Parquet reads from its bound
events bucket. A proxy keeps authorization on every request; signed bucket
URLs would keep granting access until their expiration after revocation.
The endpoint accepts event object keys in that app's event prefix, not
arbitrary URLs or bucket names. Responses must not enter a shared cache.

The browser supplies an `events_dedup` relation with the existing event
columns and the compiler's deduplication rule: one row per `message_id`,
earliest `received_at`. The generated funnel SQL consumes that relation;
the browser does not need the Rill connector or a DuckLake catalog. The
compatibility claim is for the funnel SQL, not Rill's project configuration.

Analytics begins with pageviews over time, by page and by anonymous visitor,
and declared funnels. A visitor count is a count of recorded identifiers,
not a count of people. The selected interval bounds event time as well as
the files scanned; partition selection must account for the writer's
partition clock and late arrivals. Funnel completion must not silently lose
steps at a selected interval's boundary: define whether the interval selects
attempt starts or all events before exposing the date control.

Use a bounded default interval and show the selected range. Empty data is
distinct from a denied request or failed query. Daily compaction or summary
tables are later decisions based on measured file counts, transferred bytes
and query time; the initial implementation does not introduce another writer.

## Why this shape

A container and Cloudflare Access add deployment and identity infrastructure
to a few operator charts. Browser queries reuse the existing event files
and funnel SQL without a permanently running analytics service. Their cost
is paid in downloads and browser memory; this is a hypothesis to measure,
not an unlimited-volume design.

Summary tables would make chart reads smaller but introduce a writer,
freshness semantics and a second representation of the funnels before the
required scan size is known. Rill remains useful for ad-hoc exploration and
internal container deployments. The generated Admin area does not depend on
embedding Rill.

## First implementation slice and evidence

After acceptance, build `/admin` with Analytics on Cloudflare, including
operator provisioning and the authorized event-read boundary. Before
choosing the browser package version, prove its same-origin authenticated
range reads, worker/WASM loading under the app's CSP, and compatibility with
the generated SQL against a real Basin Parquet fixture. Pin and ship its
runtime assets with Admin; ordinary reader bundles must not import them.

The acceptance evidence must show:

- Guests and signed-in non-admins cannot list or read objects; revocation
  denies the next request, and foreign prefixes and arbitrary URLs fail.
- A provisioned admin signs in through the app and opens Analytics at
  `/admin`, with no extra identity service or hostname.
- Page counts and declared funnels match the existing SQL on the same
  fixture, including repeated deliveries, empty partitions, boundary times
  and late arrivals. Distinct IDs from the old double-click defect remain
  distinct; deduplication must not invent a historical correction.
- Range responses, query failures and empty data behave correctly in the
  running app. Record downloaded bytes and query time for a stated fixture
  size, and verify that a reader never downloads the analytics runtime.

Container targets need an equivalent authorized read adapter before their
Analytics section is enabled. Conversion-ledger access, erasure mutations,
replay, flags and operations links are subsequent slices with their own
authorization and acceptance evidence.
