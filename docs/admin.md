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

Use the provider declaration in [[identity]]. Admin requires email-code
sign-in and events. The Cloudflare bundle generates Analytics, binds the
app's events bucket and ships its query runtime separately from reader
assets. Both static and SSR Cloudflare deployments are supported. Container
Analytics is not implemented. Visit `/admin` on the app's HTTPS origin.

## Authorization and enrollment

The declared emails are an allowlist, checked against verified links in the
sealed auth schema for the currently configured email provider and issuer. Display emails and request-supplied identities confer no
authority. Provider labels are broker method aliases: links from the same
configured email issuer qualify even when first stored under another method.
A direct Google issuer or a retired email issuer does not qualify. The operator signs in, explicitly enrolls, creates a passkey if
needed, and confirms it. Event reads require a user-verified passkey proof
from the last ten minutes, current membership in `pronto/app/admin`, and a
verified linked email still on the allowlist.

By default, the compiler creates the service-written `AdminMember` group
entity, table `pronto_admin_member`. An app with an existing group-membership
entity sets `capabilities.admin.membership` to its entity name. Fields other
than its group and user columns must be optional, generated, or have defaults.
An entity-scoped `admins` group grants no app-wide access. See [[access]].

Enrollment is serialized with credential changes and leaves a sealed record.
Deleting membership denies the next request; later enrollment cannot restore
it. An operator may explicitly restore membership through the service writer.
Removing an email from the declaration denies accounts linked to that address
and prevents new enrollment. Revoking one account's membership does not ban
that email from enrolling a different account: remove its declaration for
that purpose. Already downloaded data cannot be recalled.

`POST /auth/admin/status` reports enrollment, passkey availability and proof
freshness, including whether email sign-in is recent enough for first setup. `POST /auth/admin/enter` performs the explicit enrollment.
`POST /auth/admin` checks access without writing membership. All use the
HttpOnly device session and reject guests. Credential changes use [[identity#Recovery and step-up|step-up]].

## Analytics window and cost

The initial window starts at midnight UTC six days before today and ends at
the authorization response’s server time. Both event time and received time must lie in it; every funnel
step must occur within it. Files are selected by the writer's UTC storage
partition. Late events received in the window are included when their event
time also lies in it. Delivery lag can delay visibility until a refresh.
There is no arbitrary date selector or all-time count.

The compiler's `events_dedup` SQL keeps the earliest received delivery for
each message ID within the selected event and received-time window.
The bounded result is materialized once per refresh; summaries and funnels
query that local table without rescanning remote objects. Distinct message IDs stay distinct,
even if older instrumentation emitted duplicate clicks. The compiler's funnel
SQL then runs unchanged over the bounded relation. Visitor counts are distinct
anonymous identifiers, not people.

Each scan refuses more than 2,000 files or 256 MiB of listed objects. The page
shows listed file count, total object size and elapsed query time. Listed
size is not measured network transfer. Empty results, denied access and query
failures have distinct states; failed refreshes hide the previous results.

Every listing, HEAD and range request checks authorization through the bound
app cluster. The Worker accepts only event Parquet keys under its bucket's
`events/year=…/month=…/day=…/` prefix and returns private, non-cacheable
responses. No signed URL outlives membership checks. Replacement during an
individual read fails its ETag condition.

The pinned DuckDB-WASM engine and verified JSON, ICU and Parquet extensions
ship with Admin. The engine is gzip-packed to fit the static-asset size limit,
then expanded into a local blob for instantiation. The page allows only
same-origin code and requests plus this local blob; ordinary readers do not
import the analytics module. See the [[decisions/2026-11-30-admin-area|decision]]
for the alternatives and outstanding release evidence.

## Charts and customization

The generated page adds interactive daily pageviews, the ten most-viewed
pages, and declared funnel entrants using pinned Plotly.js 4.3.1 (MIT).
Exact values remain in tables. Each chart runs in an iframe with only
`allow-scripts`, enforced by an HTTP sandbox policy even when opened directly.
The bundled script is embedded with a CSP hash, so opaque-origin frames work
in Chromium and WebKit without granting same-origin access. Each chart
receives aggregate labels and counts, without session
credentials, database access or permission to fetch telemetry. Hover and zoom
stay inside the frame. The packaged distribution includes its license.

App authors control the operator declaration, membership entity, event
instrumentation and funnel declarations. The page layout and query window
are currently framework-owned; a custom Admin entry point is not implemented.
An application can independently package Plotly in an isolated iframe without
a Plotly-specific framework capability. Custom UI does not itself grant data
access: telemetry reads retain the Admin checks, and other application data
requires the corresponding server-side permissions.

Existing deployments must migrate the membership table and its policies using
an append-only migration before enabling Admin. The generated default has a
unique group/user pair and cascades account deletion. Replacing already-applied
release SQL is refused by the deployment ledger.
