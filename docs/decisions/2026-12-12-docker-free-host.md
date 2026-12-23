---
type: decision
title: "A host tier that needs no Docker"
description: Proposed — launch@host and integrate@host run without a Docker daemon; the PGlite build is fetched with crane, the native SQL proof runs on the host's own PostgreSQL, and the build-on-install PostgreSQL may become a published archive.
status: proposed
---

# A host tier that needs no Docker

`launch@host` and `integrate@host` exist so an app runs and is checked on a
machine with no container runtime. They did not hold to that: an app's GitLab
job, with Docker as a `tcp://` service, failed in the native SQL proof, which
started a database container of its own from the job's shell and looked for
it on loopback. That proof is now a build check beside the cluster; this
record says what else reaches for Docker, what each would take, and in which
order.

## What the host tier has

- **Its own PostgreSQL.** mise installs `theseus-rs/postgresql-binaries` and a
  postinstall builds the extensions into it: pljs under the name `plv8`, from
  the pin the database image uses, and `pg_ivm`
  ([[../../clusters/mecha.cue]], [[2026-11-05-database-jessie|Jessie in the
  database]]). macOS and Linux build with `make`; Windows cross-compiles with
  zig. The tool's name carries a hash of its recipe, so a changed recipe
  rebuilds on every host.
- **PGlite**, as the pinned `mecha-pglite` build, for the browser and edge
  tiers' machinery and for the SQL proof
  ([machine testing](https://github.com/bonisoft3/mecha/blob/v0.77.0/docs/machine-testing.md)).

## Where Docker still comes in

| Seat | Why | When |
| --- | --- | --- |
| The PGlite build (`mecha-pglite/fetch.ts`) | the pinned build is an image, exported with `docker buildx bake` | once per pin, then cached under `.pronto/development`; the host bundle, the deno target and the proof all fetch this way |

The native pass of `mechaSqlCoverage` was the other seat. It ran as a loop
check, a command on the host's shell outside the build graph, and started the
app's database image with `docker run`. It is the `mecha-native` build check
now ([[../../builders/bayt.cue]]): a container on the compose network or a
process beside the host stack, attached to the cluster's own PostgreSQL
through `DATABASE_URL`, in databases it makes and drops. Roles are the
server's, so its migrations meet the live stack's; they are written to rerun.
It explores the cases itself: replaying the PGlite pass's witnesses was
quicker and tied it to a report only the compose route writes.

Sharing the server has a cost where suites share one stack, the host's shared
cycle: the proof copies a database per case, and golaberto's acceptance suite,
run after it, timed out on ten tests waiting for derived rows. With the proof
last in the cycle it passes. The cause was not measured; the WAL those copies
write, which every CDC reader then reads past, is the suspect. An app's
`hostIntegration.suites` therefore ends with `check-mecha-native`.

Nothing else was audited. A sweep of the host verbs for other `docker`
invocations is owed before this is called done.

## The proposal

1. **Fetch the PGlite build with crane.** `crane export <image>@sha256:… - |
   tar -x` reads an image's files from the registry with no daemon, and the
   digest pin stays what it is. The tree did this once for the identity
   runtime (commit `4b9a90c820`, removed with that image in #2127), with crane
   pinned as `github:google/go-containerregistry[bin=crane]`; that is the
   pattern to restore. Not yet run against the PGlite image.
2. **Carry the PGlite pass into the build graph too.** It is a loop check,
   which sayt runs on the verb's default platform alone, so `integrate@host`
   never ran it. As a build check it needs the PGlite build where it runs:
   on the host once crane fetches it, and in a check's image by copying it
   from the pinned image.
3. **Decide whether the host PostgreSQL stays built on install.** Building
   pljs and `pg_ivm` on every developer machine needs a C toolchain there and
   repeats per recipe change. The alternative is the shape `mecha-pglite`
   has: build per platform in CI, publish one multi-platform image, fetch it
   with crane. It trades a toolchain on every host for a build matrix that
   must cover macOS, Linux and Windows on both architectures.

## What was weighed

- **A database of the proof's own.** What it had: no shared roles, and a
  container runtime wherever the proof ran. A compose service for the check
  alone would keep the isolation on one route and leave the host without it.
- **Reaching a remote daemon** (`DOCKER_HOST=tcp://…`) from the old command.
  It answered the job that failed and kept the proof outside the graph.
- **V8's plv8.** Not a constraint: the `plv8` language is pljs on every
  PostgreSQL seat, so nothing here builds V8.
- **pljs inside PGlite**, which would retire the `pgl_step` callback and with
  it the difference between the two passes. Work stands on
  `feat/pljs-in-pglite` (a statement deadline on PGlite, QuickJS held to
  64 MB); the owner recalls timeouts there as answered. Its state was not
  checked for this record, and it is a separate decision.

## Open

- Whether theseus's binaries and the built extensions relocate, which decides
  if step 3's archive can be unpacked anywhere or must be built in place.
- Vector publishes no Intel macOS or Windows build, so a host launch with
  events refuses there; a Docker-free host does not change that.
