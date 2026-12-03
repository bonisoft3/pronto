---
type: decision
title: Admin inside the app
description: One generated operator area using the app's identity and groups, with analytics over authorized event reads; replacement for hosted Rill on Cloudflare. Its browser DuckDB-WASM reads and its enrollment and step-up ceremony are replaced by 2026-12-02-admin-server-queries.
status: accepted
---

# Admin inside the app

The [[2026-11-30-telemetry-handover|handover]] asks for one operator area at
`/admin`. This decision replaces the hosted-Rill direction in PR #2652. It changes the read side of [[2026-11-22-telemetry-tags-and-consent|telemetry]];
collection and conversion delivery retain their contracts.

## One entrance and one identity

The enrollment, issuer and passkey rules below are replaced by
[[2026-12-02-admin-server-queries#Operators|Admin queries on the server]].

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

[[../access|Access]] defines one service-written group-membership entity.
The operator group is `pronto/app/admin`, deliberately outside the
`<entity-key>:<group>` spelling of scoped groups. An entity's `admins`
membership grants no app-wide authority.

The program declares the operator emails. Email-code sign-in uses the
existing broker; only its verified address, stored in the auth service's
sealed identity link, may satisfy the declaration. A session's display email
or browser-supplied address cannot provision an operator. Initial entry uses
that verified identity to establish membership and offer the first passkey.
Telemetry reads require a fresh, user-verified passkey. Subsequent credential
changes use [[../identity#Recovery and step-up|step-up]]. Recovery and extra
sign-in methods do not block Admin.

Every data request requires both current membership and a verified linked
address still present in the configured allowlist. Deleting membership,
removing the address from the declaration or unlinking the verified address
revokes access on the next request. Provisioning must not silently recreate
a revoked membership during a read. An unconfigured app admits nobody.

## Analytics reads

Replaced by [[2026-12-02-admin-server-queries|Admin queries on the server]]:
the browser reads below measured minutes on Snapcards' first week.

For Cloudflare, use DuckDB-WASM loaded only by Analytics. The app Worker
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

Build `/admin` with Analytics on Cloudflare, including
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

## Implementation state

The shared auth service has an opt-in `POST /auth/admin` guard accepting an
`AdminPolicy` (emails and the existing membership table/columns). It checks
its HttpOnly device session, current membership, verified linked email and
fresh passkey proof on each call. PostgreSQL and edge PGlite tests cover the
same contract. No policy means no Admin access.

The Worker event-reader primitive supports one explicitly selected storage
partition per listing, bounded pages, Parquet-only object keys under the app's
prefix, HEAD and byte ranges. Authorization is repeated for every request;
responses are private and non-cacheable. An ETag condition prevents a file
replacement between metadata and body reads from mixing object versions.
The storage adapter follows the [R2 Workers API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/).

The compiler now accepts `capabilities.admin`, generates or selects the
service-written membership entity, and passes its resolved policy to auth.
Explicit enrollment records prevent sign-in from restoring revoked grants.
The Cloudflare bundle wires the guarded event reader and bucket binding,
and generates the separate Admin entry and Analytics modules. The live
contract is [[../admin|Admin]].

The browser acceptance test uses native DuckDB-generated Parquet with the
Basin column contract, the generated funnel SQL, and the production reader
adapter. It is not a capture from a deployed Basin sink. A deployed app walk
with an actual broker identity and Basin object remains required before
claiming the full release acceptance above. No container Analytics adapter
or additional Admin sections are implemented.

Local acceptance on 2026-11-30: 84 PostgreSQL auth tests, six edge auth tests,
37 edge reader/compiler regression tests, the Admin CUE declaration test,
and the Chromium acceptance test pass. The browser fixture contains eight
deliveries, including a repeated message, a distinct repeated page event,
a late arrival and an event just before the boundary. Its native and WASM
funnel rows agree. After materialization, one run stored 83,275 bytes and transferred 84,027 bytes
in 23 authorized range reads, with no full-object GET; the scan took 2.07 s.
The sign-in page downloads no analytics runtime. The browser test also checks
empty data, revocation, CSP and every packaged asset's 25 MiB size ceiling.

### Review and release boundary

Review remediation binds operator eligibility to the configured email issuer,
adds SSR routing in both database modes, exposes first-setup freshness and retry
controls, checks custom membership types and identifiers, and materializes the
bounded telemetry result. The browser now uses server time. Unexpected bucket
keys fail explicitly. Default membership has account-deletion cascade and
uniqueness. Admin avoids reader preloads and carries framing policy headers.

The HTTPS browser acceptance uses the shared auth core, PGlite, a virtual
passkey and the protected event reader. It covers stale email setup, explicit
enrollment, first passkey, step-up, reads, revocation and sign-out. The initial
provider session is a test fixture; a deployed broker and real Basin object
remain rollout verification, not evidence supplied by this test.

Plotly is packaged locally in sandboxed chart frames, with aggregate-only
messages and no frame network access. This avoids adding an application chart
DSL or a custom Admin extension API. See [[../admin|Admin]] for the supported
customization boundary. Snapcards still needs released dependency pins,
operator configuration, append-only database migration and deployment.

Eligibility trusts the configured email issuer, not the stored provider label.
Identity links deduplicate broker methods by `(issuer, sub)` and retain the
first label, so requiring `provider = email` would permanently exclude someone
who first used that broker’s Google method. Issuer binding excludes direct
Google and retired brokers while preserving the existing account model.

A second Agy review confirmed the authorization and analytics remediations,
then reproduced WebKit rejecting the frame’s self-only script policy and
identified the missing direct-navigation sandbox. The chart document now
embeds its bundled script under a CSP hash and carries an HTTP sandbox policy
on both URL forms. Chromium and WebKit tests apply the emitted headers and
verify rendering, interaction and direct-navigation storage isolation.
Screenshots are confined to each test’s temporary directory.
