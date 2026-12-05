---
type: decision
title: "The deno target: the browser tier outside the browser"
description: A release target that runs what pages runs — PGlite, postgrest-js and the one-user cluster — under Deno behind a real port, shipped as a layered image, so a program can stand in for a service in another stack's dev environment and tests.
status: accepted, partially built
---

# The deno target

A team building a fake of a service for its own dev stack and tests reaches
for Mockoon until the fake needs state and rules: an order that moves through
statuses, balances that must add up, a timer that expires a hold. A pronto
program has those, and [[../release-targets#pages|pages]] already runs the
whole cluster in one file. What pages lacks is a door: the page's fetch shim
answers `/crud`, `/auth` and `/electric` for the page itself, and no other
process can call it.

The `deno` target is that door. It runs the browser tier unchanged, with Deno
in place of the page.

## Decision

- **Target `deno`, tier `browser`.** `#Tier` decides what a program may
  assume: which statements the SQL fence admits, whether anything reads the
  WAL. This target is the browser tier's machinery hosted elsewhere, so it is a
  second target on `browser` as `gcp` and `aws` are two on `cloud`. It is named
  for its host, as `cloudflare` is.
- **The cluster is mecha's.** `Deno.serve` hands its requests to
  [mecha-browser](https://github.com/bonisoft3/mecha/blob/v0.46.0/docs/browser.md)'s `createCluster`,
  the fetch handler that answers `/auth/*`, `/crud/*` and `/electric/v1/shape`,
  over PGlite from `createDatabase`. The page is pages' bundle without a
  cluster, so its door is the server's: one database behind the page and every
  other caller.
- **The artifact is an image in three layers, not a compiled binary.** Ordered
  by how often each changes:

  | layer | changes when | compressed |
  |---|---|---|
  | `denoland/deno:distroless` at the pinned Deno | the Deno pin moves | 56 MB |
  | PGlite's wasm, data and initdb, its ICU archive and extensions, at mecha's pins | a mecha release | ~18 MB |
  | the server bundled under the cluster's frozen lock, its payload, the page | every app change | a few MB |

  Ten fakes in one stack pay the first two layers once. Nothing is fetched at
  boot, so a fake starts offline and is the same bytes every time.
- **Capabilities and limits are pages'.** One connection, as a superuser.
  postgrest-js's subset of PostgREST: GET, POST, PATCH and DELETE on a table,
  the common filters, `select`, `order`, `limit`/`offset`, `Prefer`, to-one
  embeds; no RPC and no to-many embeds. One guest per boot with unsigned
  tokens. Best-effort eventual consistency. A program that releases to pages
  releases here without changes, and one that pages refuses this refuses.

- **HTTP/2 given a certificate.** Built, Truco's page dealt no hand: one long
  poll per live table took the six HTTP/1.1 connections a browser allows an
  origin and queued its writes. The page in a tab has no network and the
  container's door is Caddy's HTTP/2, so neither met it. A mounted certificate
  makes `Deno.serve` speak HTTP/2; a caller that is not a browser needs none.

## Rejected

- **`deno compile`, a target named `binary`.** Compiling saves about 20% of
  the download and makes one file. Measured for linux-x64 with PGlite 0.5.8 and
  full ICU: 122 MB, 53 MB gzipped, about 62 MB as an image on
  `distroless/cc`, against about 74–82 MB for the layered image. The runtime is
  not tree-shaken: `deno compile` appends the program to the prebuilt `denort`,
  which is 88 MB for an empty script, most of it V8. Every fake becomes an
  opaque blob that shares no layer with another and is rebuilt whole by a
  schema change. Compiling also breaks PGlite's asset loading: the packages
  read their own files through a file handle the compiled filesystem does not
  support, so the database must be handed `pgliteWasmModule`,
  `initdbWasmModule`, `fsBundle` and `icuDataDir` explicitly. The name
  `binary` would also collide with mecha's CLI rung, native binaries at full
  consistency, when that is built.
- **Real PostgREST against PGlite.** PostgREST speaks the wire protocol with a
  connection pool and `LISTEN`; PGlite has one connection and no listener
  without a socket adapter. postgrest-js runs in the same process and is
  already what pages ships.
- **The docker target.** It is PostgreSQL 18, PostgREST, Caddy and
  process-compose at full consistency: the right appliance for a deployment,
  more than a fake needs, and a different tier.

## Open

The built contract is [[../release-targets#deno|the reference's]]. Open:

- **Boot memory.** Booting from initdb held Truco's fake at about 830 MB and
  3 s; the data directory the release dumps brought it to about 430–530 MB
  and 1.2–1.8 s. The rest is PGlite in V8: native PostgreSQL idles at about
  25 MB, and the docker appliance at about 555 MB, 306 MB of it Electric's
  BEAM. `initialMemory` at 128 MB leaves the peak where it was, and 64 MB fails
  to boot.
- **Persistence.** A fake is ephemeral; a data directory on a mounted volume
  is the opt-in it lacks.
- **Rewrites.** A fake of someone else's API needs their paths mapped onto
  `/crud`. mecha's `caddy-js` parses `caddy adapt` output into route
  descriptors, but nothing outside its tests imports it; deno refuses a
  program declaring rewrites, as pages does.
- **Effects and computations.** The server runs neither the airlock nor the
  computations' coordinator, so a program declaring either is refused.
- **Verification.** `verify@deno` would run the battery against the
  container's port; there is no rule yet.

Measurements behind this record: Mockoon's CLI image is 100 MB compressed and
492 MB on disk; PGlite's wasm and data are 16.8 MB and its ICU archive 12.8 MB.
