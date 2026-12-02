# Identity on the first owned write

Status: Slice A (subjectless public reads across CRUD, Electric, and SSR) and
lazy mint-on-first-write are built. Transactional guest provisioning inside the
first owned Postgres write (Option 2: pgroll/PostgREST boundary validated in a
spike) is deferred pending Slice B. The behavior in [[../identity]] describes
the implemented contract.

## Problem and boundary

The terminal currently mints a guest at the first visit to an app with tables,
then reveals that guest after it writes. These are different transitions: hiding
the chip does not avoid the account insertion. A fresh JavaScript-capable crawler
can mint an account without interaction. A plain HTTP fetch does not execute this
browser path; the Docker renderer separately mints a guest at worker startup.
Neither observation attributes every existing guest to a crawler.

Reading a public page, hydrating it, subscribing to public data, prefetching,
revalidating, and rendering it on the server must create no durable identity.
The requirement concerns identity and ownership records, not ordinary server
logs, caches or computation bookkeeping. Checking an existing session must not
provision another account when none exists.

A guest becomes durable when an admitted, owner-requiring mutation commits.
An explicit successful registration creates an account directly. Opening a
sign-in panel, attempting a cancelled ceremony, changing a filter, or writing
transient renderer state does neither. Being a POST request is not evidence of
a mutation: subset reads and read RPCs may use POST.

Bootstrap must also have a command origin: an explicit user command or replay of
its retained intent. An on-show or hydration effect that requires an owner waits
for identity establishment; it cannot turn passive rendering into provisioning.
This is a runtime/compiler causality rule, not a claim that the server can prove
a physical human click. Direct API callers remain subject to mutation admission.

## Responsibilities

| Component | Contract |
|---|---|
| Pronto | Derive public-read eligibility and identity requirements from declared operations, ownership, access rules and effect reach. Generate the admission facts and tests. An app having tables is not an identity requirement. |
| Mecha | Serve admitted public reads under a subjectless visitor context. Admit public Electric shapes with the same authorization as CRUD and SSR. Provision a guest and its first owned mutation transactionally and idempotently; enforce this on the server. |
| Omnishell | Coordinate visitor, pending ownership, guest and person through the existing session statechart. Render and subscribe as a visitor. Request ownership only when executing an effect that requires it, including queued offline work. |

Public reads must retain all declared policy restrictions: a `public:` scope is
not a blanket grant over arbitrary tables, joins or columns. Private subscriptions
must not begin anonymously. Public caches carry no user subject; switching to an
account changes private cache/subscription ownership through the existing fences.
A renderer receives read-only authority for the requested presentation, never a
shared mutable guest or a general service credential.

Use the existing PostgreSQL mutation transaction for provisioning, subject to a
spike of the PostgREST/admission boundary. Two independent HTTP calls—create guest,
then write—cannot guarantee that a rejected first write leaves no account. The
server must bind the prospective identity to device-held proof and an idempotent
request; a caller-supplied UUID is not ownership proof. A lost response and a
retry must recover the same account and mutation result. Cross-tab coordination
helps the UI, but database uniqueness and admission decide ownership.

A visitor has no authenticated `me` row. Ownership-dependent regions follow the
existing dependency/readiness contract; public reads must not wait for a pending
identity claim. Provisioning changes the identity relation and lets existing
queries maintain the dependent presentation.

The session chart projects committed outcomes. A refused first mutation returns
to visitor with its draft retained; a committed mutation establishes the guest.
Signing in during an outstanding operation must not let a late response replace
the selected account. A guest that later registers retains its id and work;
existing-account sign-in retains the documented switch-or-stay behavior.

Local drafts and device-owned state need no remote account merely to exist. An
offline owned write can retain a provisional local owner and durable intent; its
first server synchronization binds ownership before publishing. The exact mapping
belongs in the shared mutation protocol, not in application handlers. A remote
failure must not relabel or discard that local work.

## Public account directories

Identity lifecycle classification is server-owned infrastructure metadata. Record
import provenance explicitly and distinguish a current guest from an account:
promotion changes the current classification while preserving provenance. An
imported historical account is not a guest merely because it lacks a modern
credential. Expose an authorized account-directory relation that excludes guests;
leave content/activity ranking to the app. Do not infer production membership
from handle spelling, activity, or credential absence.

## Admission and tests

The compiler's existing effect declarations and the session chart should supply
most cases. Runtime integration proves the database and transport boundaries:

- Fresh HTML fetches, JavaScript visits, SSR worker starts, public subscriptions,
  cache revalidation and read POSTs create zero account/session identity rows.
- A first owned mutation creates one guest and its write; refusal creates neither.
- Concurrent tabs, retries and lost responses do not duplicate either result.
- Local-only interaction and offline drafts allocate no remote account.
- Sign-in, sign-out, account switches and late responses preserve ownership fences.
- Visitor access cannot acquire a private scope or reuse a private cache capture.
- Guest promotion preserves work; imported accounts remain directory members.

A crawler that deliberately submits a valid allowed mutation may still create an
account. This change removes read-triggered provisioning; it is not bot detection
or permission to weaken mutation admission and abuse controls.

## Sequence and status

Slice A (subjectless public reads across CRUD, Electric and SSR) and lazy
mint-on-first-write are implemented:

- Pronto emits `<table>_anon_select` policies on `public` entities when
  `capabilities.auth.required` is false and grants `anon` `SELECT` only (with
  application forward migrations carrying `anon` read policies and revoking
  `anon` DML on existing databases).
- Mecha serves public CRUD reads, public Electric shapes and SSR public snapshots
  under `anon` when unauthenticated while returning `401`/`403` for non-public
  tables, invalid tokens, and unauthenticated writes.
- Omnishell boots and renders on the server in visitor mode (`session === null`,
  zero `POST /auth/guest` calls at startup or page load) and mints a guest
  lazily via `ensureWriteSession()` on the first remote write, upload, mutating
  `/crud` fetch, or passkey registration; ad clicks persist in `sessionStorage`
  and consent/attribution RPCs flush before the triggering write proceeds.

Atomic provisioning inside the first owned mutation transaction (Slice B —
eliminating orphan guests when a first remote write is rejected by Postgres RLS
or constraints) and directory classification migration remain deferred.
Old clients calling `/auth/guest` still receive guest sessions during the lazy
mint-on-first-write stage. Rendering and planner work need no new invalidation
algorithm for this change.
