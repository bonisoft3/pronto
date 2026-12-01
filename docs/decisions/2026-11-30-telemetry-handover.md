---
type: handover
title: Telemetry — handover
description: Where telemetry stands on 2026-11-30 (events, lake, conversions, Rill, Basin, alerting) and the open direction for an operator admin area, for the agent picking it up; delete once its open items are done or moved.
status: live
---

# Telemetry — handover

The design and its reasons are [[2026-11-22-telemetry-tags-and-consent]]; the
investigations beside it are [[../session-replay-investigation|session
replay]] and [[2026-11-28-feature-flags|feature flags]]. This page is only where
the work stands and what is next.

## On main

- **Contract and code.** The contract record (#2594) and the whole code stack
  landed as one bundle (#2604): consent and attribution rows, declared
  conversions to Google Data Manager and Meta CAPI, page and action events at
  `/e` → Vector → DuckLake on containers, funnels compiled to SQL, Rill over the
  lake, Basin on Cloudflare.
- **Follow-ups:**
  - #2632: Snapcards' real conversion ids. Google Ads "Snapcards - print paid"
    is `7922433994` and "Snapcards - first deck" is `7922433997`. The Meta
    dataset is `1518972403470836`.
  - #2633: `--conversions on|off` per deployment, off for Snapcards' staging.
  - #2635: Basin writes plain Parquet into R2, `events/year=…/month=…/day=…`,
    so a release needs no catalog token.
  - #2650: an action is tracked once, not twice, plus the passkey-offer copy.
  - #2601: kind runs Snapcards with its simulators.
- **Pronto 1.21.1** is published, but predates #2650. The click fix is in
  Omnishell, whose latest published release is still 0.40.0; releasing Pronto
  alone cannot deliver it. This worktree pins Pronto 1.21.0 in Snapcards.

## Live on snapcards.fun

- **Events land.** Stream `snapcards_events` and pipeline
  `snapcards_events_to_lake` are running, and Parquet arrives under
  `snapcards-events/events/`. Action events before #2650 are doubled: same
  name and properties, about 2 ms apart, distinct ids.
- **Conversions are wired; none have fired yet.**
  - `GOOGLE_DATA_MANAGER_KEY` and `META_CAPI_TOKEN` are secrets of
    `snapcards-airlock`, the Worker the effects run in.
  - The service account `snapcards-data-manager@trash-362115` has Standard
    access on Google Ads 939-916-3358.
  - Stripe is already live.
  - A conversion needs an ad click id, a granted consent bar, then a paid print
    or a first deck.
- **Releases are the owner's to run.** The tooling refuses to let an agent
  release production.

## Owner rulings in force

Simplicity over consent corner cases:
- One consent lookup right before each send.
- Consent belongs to the browser; "latest" is the server's arrival order.
- Only per-destination email hashes are stored.
- Erasure deletes rows and never rewrites the ledger.
- `/e` stays open, with a per-IP limit.

Other rulings:
- SOPS holds staging secrets only, never production's.
- No release-time secret is passed in the call.
- Cloudflare is a demo and MVP target. Production-grade means k8s or gcp.
- On gcp, alerts are Cloud Monitoring; on k8s they are vmalert and
  Alertmanager. Neither is built.

## Open

- **#2652 (hosted Rill on Cloudflare Containers).** Open, green, not merged. The
  owner rejected its shape, and nothing should be built on it:
  - Cloudflare Access is costly at scale.
  - "insights" adds yet another name to telemetry's vocabulary (events, lake,
    Basin, Rill, funnels, conversions, consent, Perses, observability).
  - A subdomain should be optional, never required.

  Close it, or reduce it to whatever the direction below keeps.
- **The `docker build` wrapper.** On the owner's Mac, `docker build` goes
  through a Depot shim with no project. Any local release that builds a
  Container image fails until it is fixed, by `depot init` or by dropping the
  shim. Owner's choice.
- **Known flakes and drift:**
  - `render-server.test.ts` fails under parallel load.
  - kind does not seed deck images.
  - `mesh-events` restarts once before redis is up.
  - 12 apps' `cd.yml` differ from what `just generate-all` writes.

## The direction to pick up: one admin area, inside the app

The concrete proposal is [[2026-11-30-admin-area|Admin inside the app]],
status accepted. The identity foundation merged in #2654. Admin enrollment,
compiler wiring and the browser analytics surface are implemented on
`feat/telemetry-admin`; [[../admin|Admin]] is the current contract. The deployed
app walk with broker sign-in and a Basin object remains open.

## Next steps, in order

1. Release Omnishell with #2650 first, then propagate its pin through Pronto
   and Snapcards with regenerated locks and artifacts. Have the owner release
   Snapcards, so action counts are no longer doubled.
2. Land the [[../identity#Completion sequence|identity foundation]], then build
   the accepted [[2026-11-30-admin-area|Admin proposal]] and reshape #2652.
   Browser passkey step-up, guarded enrollment, declared external-effect
   policies and machine identity requests are implemented on this branch.
   Recovery and broker-method management follow separately and do not block Admin.
3. Watch for the first real conversions in Google Ads and Meta Events Manager.
4. Then: `capabilities.observability` (Perses, the vmalert and Alertmanager
   rules, trace ids on events), the erasure cascade, session replay, and
   feature flags.
