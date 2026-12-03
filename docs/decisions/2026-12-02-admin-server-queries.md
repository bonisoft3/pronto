---
type: decision
title: Admin queries on the server
description: Admin Analytics and Conversions run their SQL in the app's DuckDB query Worker and send the browser results, not files; operators are the app's signed-in, allowlisted, verified addresses, enrolled on first visit, with no passkey step-up. Replaces the browser DuckDB-WASM reads and the access ceremony of the Admin decision.
status: accepted
---

# Admin queries on the server

[[2026-11-30-admin-area|Admin inside the app]] read the event files in the
operator's browser with DuckDB-WASM, a hypothesis it said to measure, behind
an access ceremony of its own. This replaces both; its membership entity and
authorized event reader stand.

## What was measured

Snapcards' Admin, opened in production on 2026-12-02, stayed on "Reading
analytics…". Sign-in, step-up, the partition listings and the engine were
fine; the page never finished:

- Listing seven daily partitions, one after another, took about 30 seconds.
- `CREATE VIEW` over 235 files with `union_by_name` reads every footer before
  the first query. DuckDB-WASM reads by blocking range requests from its
  worker, one at a time, each through the authorized proxy at about 190 ms.
  The acceptance fixture needed about three reads per file: some 700 serial
  requests, over two minutes, for a few hundred kilobytes.

Basin's R2 sink rolls a file every 300 seconds while events arrive, about 80
a day for Snapcards, so the window grows to some 560 files and the wait with
it. The cost is latency times request count; the bytes are small.

## The decision

Queries run on the server, next to the files, and the browser draws results.

- **One DuckDB per app.** DuckDB is the lake and serves every read of it: the
  app's private query Worker running mecha's `duckdb-workerd`, which
  computations already deploy, also answers Admin. An app with Admin and no
  computations deploys the same Worker. It is bound to the app Worker by a
  service binding and to the events bucket, and takes a declared query name
  and a window, never SQL from the browser.
- **The window.** Seven days by default, at most 90.
- **Reads inside Cloudflare.** The query Worker lists the window's partitions
  in parallel, reads their objects through the R2 binding, many at once, and
  hands them to DuckDB as buffers. No per-file authorization and no
  synchronous request leaves the Worker. A paid Worker may make 10,000
  subrequests per invocation, R2 binding calls included; 90 days of
  Snapcards' files are some 7,200 at today's roll.
- **One authorization.** The app Worker checks the operator (below) once per
  query and forwards to the query Worker only then. Results are private and
  uncached.
- **Same SQL.** The query Worker builds `events_dedup` and runs the compiler's
  funnel SQL unchanged, so container analytics and Rill keep their meaning.
- **The browser draws.** Analytics fetches results as JSON and renders the
  existing tables and sandboxed charts. It loads no engine, no extension and
  no event file.

### Operators

An operator is the app's own signed-in account: the same session, the same
sign-in screen, no Admin ceremony.

- **Verified address on the allowlist.** The account has a linked address
  verified (`email_verified`) by the configured email broker or by whoever
  signs Google in, Google or the identity broker in its place,
  and the program declares it in `capabilities.admin.emails`. A display email
  or a request-supplied identity still confers nothing.
- **Enrolled on first visit.** Such an account becomes a `pronto/app/admin`
  member when it first opens `/admin`, with the sealed record enrollment
  keeps. Removing the address from the allowlist, unlinking it, or deleting
  the membership denies the next request, and a deleted membership is not
  restored by a later visit.
- **No step-up.** Reads need no fresh passkey: Admin shows counts, never a
  person's row, and the app's session already authenticates the account.

Given up: one address-verification authority the app controls. Google's
`email_verified` is trusted for whatever domain the address is in.

### What `duckdb-workerd` gains

Its runtime disables external access: SQL reads no file, registered buffers
included, and its static build links only JSON and ICU. Admin needs Parquet:

- `parquet` statically linked and registered as JSON and ICU are, in the
  reproducible build of #2723 (no loadable extensions);
- reads of buffers the caller registers under one directory
  (`allowed_directories`), still with no other local or remote file access.

The alternative, decoding Parquet in JavaScript and inserting rows, puts a
second Parquet reader beside DuckDB's.

The engine's 64 MB limit sits inside a 128 MB isolate. A query bounds its
window, and refuses one whose objects exceed a byte budget, rather than
failing mid-read. The package's native build must reproduce its manifest
hashes in CI before Admin depends on it; today pronto's Cloudflare tests stay
out of CI for that reason.

### Conversions

The Conversions section is the next query. The app Worker reads the
`Conversion` ledger through the cluster: per day, conversion name and
destination, counts by status (`sent`, skipped for consent, skipped for no
click and no email, `failed`), never a person's row. It answers whether
advertising consent, the click id or the delivery is where conversions stop.

### Files per day

The sink may be created with `--roll-interval 3600`: at most 24 files a day,
and events reach the lake within an hour. A sink's settings are fixed at
creation, so each app's pipeline and sink are recreated once, losing the
events in between, which no app needs kept. This is efficiency, not a
requirement of the query Worker.

## Other targets

A container target answers the same query names from DuckDB over its
DuckLake, the read adapter the Admin decision left unbuilt. Admin then behaves
the same everywhere; only the engine's location differs.

## Rejected

- **Faster browser reads**: parallel whole-file downloads into DuckDB-WASM
  would remove the serial requests but keep the engine, the extensions and the
  files in every operator's browser, and the window's growth with them.
- **R2 Data Catalog and R2 SQL**: Cloudflare's compaction and query engine,
  for a long-lived `--catalog-token` at sink creation, the cost
  [[2026-11-22-telemetry-tags-and-consent|telemetry]] declined; the
  operator's login token expires hourly and cannot be the sink's.
- **A DuckDB container on Cloudflare**: a running service for a few operator
  charts, which the Admin decision declined for Rill.
- **Summary tables written on a schedule**: a second writer and a second
  representation of the funnels, before the query Worker is shown slow.

## Acceptance

- A production-sized fixture, at least 600 small Parquet objects over seven
  days, answers each Analytics query within a stated time, recorded with the
  objects read and bytes scanned.
- A guest, a signed-in account whose address is unverified or not allowlisted,
  and a revoked member get no result, and no query reaches the query Worker
  for them; an allowlisted account verified by the broker or by Google reaches
  Analytics on its first visit with no further step.
- Funnel rows match native DuckDB on the same fixture, including repeated
  deliveries, late arrivals and window boundaries.
- The Analytics page downloads no DuckDB asset.
- Conversions shows per-status counts and no person's row.
