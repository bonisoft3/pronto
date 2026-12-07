---
type: reference
title: Admin
---

# Admin

An app opts into `/admin` with:

```cue
capabilities: admin: emails: ["operator@example.com"]
meta: events: {}
```

Use the provider declaration in [[identity]]. Admin requires events and
email-code or Google sign-in whose scope asks for `email`; the compiler
refuses a program under which no operator's address could be verified.
Google's preset scope asks for it, and identity's `#Signin` asks for it
wherever it names an issuer. The Cloudflare bundle generates the Analytics page
and gives the app's DuckDB query Worker the events bucket and the declared
queries. Both static and SSR Cloudflare deployments are supported. Container
Analytics is not implemented. Visit `/admin` on the app's HTTPS origin.

## Authorization and enrollment

An operator is the app's own signed-in account. The declared emails are an
allowlist, matched case-insensitively against the account's links in the
sealed auth schema whose address was verified (`email_verified`) by the
configured email broker or, where the program signs in with Google, by the
issuer that signs Google in: Google (`https://accounts.google.com`) or the
identity broker in its place. Links from the same broker issuer qualify even
when first stored under another method label. Display
emails, request-supplied identities, unverified addresses and any other issuer
confer nothing. The [[decisions/2026-12-02-admin-server-queries#Operators|decision]]
argues the trust given to Google.

The first visit enrolls: an allowlisted, verified account becomes a
`pronto/app/admin` member in the same transaction that writes its sealed
enrollment record, serialized with the account's credential changes. No
passkey, step-up or explicit setup is asked. A `recovery_code` session reaches
no Admin, enrolled or not.

By default, the compiler creates the service-written `AdminMember` group
entity, table `pronto_admin_member`. An app with an existing group-membership
entity sets `capabilities.admin.membership` to its entity name. Fields other
than its group and user columns must be optional, generated, or have defaults.
An entity-scoped `admins` group grants no app-wide access. See [[access]].

Every request checks current membership, a verified link and the allowlist;
nothing is cached. Deleting membership denies the next request, and a later
visit does not restore it; an operator may restore it explicitly through the
service writer. Removing an email from the declaration or unlinking the
address denies accounts linked to it and prevents new enrollment. Revoking one
account's membership does not ban that email from enrolling a different
account: remove its declaration for that purpose. Already downloaded data
cannot be recalled.

Both endpoints use the HttpOnly device session and answer private,
uncacheable JSON; no session or a guest is 401, an account that is not an
operator 403, an app without Admin 404.

- `POST /auth/admin` enrolls on the first visit and answers
  `{user: {id}, asOf}`, `asOf` being the server's UTC time.
- `POST /auth/admin/conversions {from, to}` takes UTC calendar days
  (`YYYY-MM-DD`, inclusive, `from` first, at most 90 days; otherwise 400) and
  answers `{from, to, rows: [{day, name, destination, status, count}]}`:
  per UTC day of the conversion, name and destination (`google`, `meta`), how
  many reports stand in each status: `sending`, `sent`, `failed`, or
  `skipped:<reason>` for a send the airlock skipped (`consent`,
  `no match key`, `no website context`). It reads the `Conversion` table and
  the airlock's ledger read-only and returns no person's row, key, address or
  amount; an app declaring no conversions answers no rows. The Admin page
  draws it for the days Analytics shows: totals per conversion, destination
  and outcome, then each day.

## Feature flags

Apps with flag declarations expose the flags section to enrolled operators. See [[feature-flags#Operator overrides]] for selecting a variant, editing or restoring its value, and auditing a change.

## Analytics

The browser draws; the app's DuckDB query Worker reads and queries, next to
the files. The [[decisions/2026-12-02-admin-server-queries|decision]] argues
the alternatives and records the measurement that moved the reads there.

### The window

`POST /admin/analytics` takes `{days}`, an integer from 1 to 90, seven by
default; the page offers 1, 3, 7, 30 and 90, so an operator whose
week is over the read budget still has a window. The window starts at midnight UTC
`days − 1` days before the authorization's server time and ends at that time.
Both event time and received time must lie in it; every funnel step must
occur within it. Files are selected by the writer's UTC storage partition.
Late events received in the window are included when their event time also
lies in it. Delivery lag can delay visibility until a refresh. There is no
arbitrary date selector or all-time count.

The compiler's `events_dedup` SQL keeps the earliest received delivery for
each message ID within the window, materialized once per request; summaries
and funnels query that table. Distinct message IDs stay distinct, even if
older instrumentation emitted duplicate clicks. The compiler's funnel SQL runs
unchanged over it. Visitor counts are distinct anonymous identifiers, not
people.

### One authorization

The app Worker ([[../bundle/edge-admin-events.ts]]) checks the operator once
per request through the bound cluster's `POST /auth/admin`, forwarding only
the device cookie and origin; a guest's 401 and a non-operator's 403 come
back unchanged and nothing reaches the query Worker. The body must be JSON,
which no cross-site form sends without a preflight. Only then does the Worker
forward `{from, to}` over its `QUERIES` service binding. Responses are
private and `no-store`.

### The query Worker

One DuckDB per app: the private Worker under `compute/queries/`
([[../bundle/edge-compute.ts]]), running mecha's
[duckdb-workerd](https://github.com/bonisoft3/mecha/blob/v0.49.0/packages/duckdb-workerd/docs/index.md),
answers computations and Admin alike. An app with Admin and no computations
deploys it alone; `src/queries.json` names it for the publisher, which deploys
it before the Workers that bind it, and the app does not look like one with
computations. It binds the events bucket as `EVENTS` and holds the declared
`columns`, `dedup` and `funnels` from the build; it takes a window, never
SQL.

`POST /admin/analytics {from, to}` (a UTC midnight and an instant under 90
days later; [[../bundle/edge-admin-queries.ts]]) lists the window's daily
`events/year=…/month=…/day=…/` partitions through R2 and accepts only Parquet
keys directly under them. A window over 9,000 objects or 24 MiB is refused
with 413 before any object is read: the buffers are copied into the engine's
WASM memory beside its 64 MB limit, inside a 128 MB isolate. The objects are
read, registered under the engine's one readable directory, and read by
`read_parquet(…, union_by_name=true)` cast to the lake's columns. Once
`events_dedup` is materialized the files and view are dropped. Admin queries
run one at a time on their own Durable Object, apart from the computations'.

Listing and reading run six calls at a time, the
[connections](https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections)
an invocation may have waiting for headers, R2's and the Cache API's alike.
The sink never rewrites an object, so its bytes are kept in the data center's
cache (`caches.default`) under the bucket, key and etag; R2 is read only on a
miss, and only while the object's etag is the listing's (R2's
`onlyIf: {etagMatches}`), so a replaced object fails the request before its
body is read, as a vanished one does. A cache that fails, or answers other
bytes than listed, fails the request. Each listing page, cache match, R2 get
and cache put is a subrequest, and the query Worker's `limits.subrequests`
covers a whole budget of misses.

The Admin object reads the bucket from where it was created, so
[[../bundle/publish-edge.ts]] hints it to the bucket's location as
`wrangler r2 bucket info` reports it (`vars.EVENTS_LOCATION`, R2's and
Durable Objects' hints sharing names), and the query Worker refuses Admin
without it. Worker placement (`placement.region`, smart placement) would
move only the Worker's fetch handler, which forwards to the object; an object
never moves after its first `get()`, and each release is a new Worker, so a
new object.

The answer is `{window, totals, timeline, pages, pagesTotal, funnels:
{<name>: {columns, rows}}, scanned: {objects, cached, bytes,
listMilliseconds, fetchMilliseconds, queryMilliseconds}, heapBytes}`, with
`cached` the objects the cache answered, and a `Server-Timing` of `list`,
`fetch` and `query`. A deployed Worker's clock advances only at I/O, so
`queryMilliseconds` counts the engine's synchronous queries only under local
`workerd`. Every list in it is
bounded whatever the traffic: `timeline` by the window's days, `funnels` by
the declared funnels and their stages, and `pages` by its SQL's `LIMIT` to
the 20 most viewed (ties by path), with `pagesTotal` the window's distinct
pages. Over a fixture of 630 objects (1.0 MB) across seven days, local
`workerd` answered in 1.45 s cold (0.62 s fetching from R2) and 0.52 s warm
(0.12 s fetching from the cache), with a 35 MB engine heap, and its rows equal
native DuckDB's on the same files
([[../bundle/edge-admin-queries.integration.test.ts]]). Deployed, before the
cache and the hint, Snapcards' week of 364 objects (1.8 MiB) took 5.9 s from
Brazil, 5.1 s of it listing and reading.

### The page

`/admin` fetches the results as JSON and renders the tables and sandboxed
charts. It loads no engine, extension or event file; its CSP allows only
same-origin scripts, frames and requests. It shows the files, how many the
cache answered, the bytes the server read, its listing and fetching time, and
the rest of the elapsed time, which holds the query. Empty results, refusals, denied
access and query failures have distinct states; a failed refresh hides the
previous results.

No table grows with the data: pages show the answer's top 20, noting "Top 20
of N pages" when there are more; the timeline table shows the 14 most recent
days, noting "+N earlier days in the chart", whose chart keeps the whole
window; conversions by day show only days with conversions and the 30 most
recent rows, noting "+N more rows". Conversion totals are bounded by the
declared conversions, destinations and outcomes.


## Charts and customization

The generated page adds interactive daily pageviews, the top pages, and
declared funnel entrants using pinned Plotly.js 4.3.1 (MIT). Exact values
remain in the bounded tables. Each chart runs in an iframe with only
`allow-scripts`, enforced by an HTTP sandbox policy even when opened directly.
The bundled script is embedded with a CSP hash, so opaque-origin frames work
in Chromium and WebKit without granting same-origin access. Each chart
receives aggregate labels and counts, without session
credentials, database access or permission to fetch telemetry. Hover and zoom
stay inside the frame. The packaged distribution includes its license.

App authors control the operator declaration, membership entity, event
instrumentation and funnel declarations. The page layout and window choices
are currently framework-owned; a custom Admin entry point is not implemented.
An application can independently package Plotly in an isolated iframe without
a Plotly-specific framework capability. Custom UI does not itself grant data
access: telemetry reads retain the Admin checks, and other application data
requires the corresponding server-side permissions.

Existing deployments must migrate the membership table and its policies using
an append-only migration before enabling Admin. The generated default has a
unique group/user pair and cascades account deletion. Replacing already-applied
release SQL is refused by the deployment ledger.
