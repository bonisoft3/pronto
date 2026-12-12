---
type: decision
title: "Feature flags: flagd's format and evaluator over the app's database"
description: An app writes its flags in flagd's own format; the release seeds them into the app's database, where an operator's override per flag layers over them as flagd merges its sources; flagd-core, OpenFeature's evaluator of that format, answers in two places only, the database (on plv8) and the page, fed by the sync that already delivers rows; the admin area flips a handful of flags, and no flag server, bucket or git write runs.
status: built
---

# Feature flags

The built contract is in [[../feature-flags]].

Pronto has no flags. A variant shown to some readers, a percentage rollout, or a
switch that stops an effect in production each needs a release today. Flags are
also tangled with three things pronto is building: a replayed session must see
the flags its reader saw, an experiment is only readable if events carry the
variant, and assignment keys on the same `anonymous_id`/`user_id` as events.

## Constraints

- **Declared, never coded.** An app declares its flags in a documented format; no
  pronto dialect maps onto it, so an author or a model learns the format from its
  own reference.
- **No new infrastructure.** A flag change rides what every app already has: its
  database and the sync that delivers rows. No flag server, bucket, git remote or
  volume is added, so the store is as durable and as distributed as the app.
- **Seconds or less.** A flip, a kill switch included, reaches readers as fast as
  any other write.
- **No vendor to pay.** Pronto apps are GPLv3 or fully commercial, and under
  either the owner pays no vendor; moving to managed or paid services at scale is
  the owner's choice later.

## Threat model

A page can read every flag synced to it, with every variant and targeting rule.
So a flag's value is readable by its reader, and a value a reader must not see
is a [[../decisions/2026-11-16-secret-fields|secret field]], never a flag. Only flags whose
metadata puts them in the `client` flag set are synced to pages, and a client
flag's targeting names no personal data: a flag that targets accounts by id is
not `client`.

A page evaluates client flags itself, with a context it controls, so a client
flag opens a feature and never guards one. What an account may do is decided in
the database, where a gate reads the flag with the verified session's subject as
`targetingKey`.

## Decision

**flagd's file format is the declaration.** An app's flags are one
`flags.flagd.json` beside its program, written as
[flagd documents it](https://flagd.dev/reference/flag-definitions/), with
shared rules in its `$evaluators`:

```json
{
  "$schema": "https://flagd.dev/schema/v0/flags.json",
  "flags": {
    "premium": {
      "state": "ENABLED",
      "variants": {"on": true, "off": false},
      "defaultVariant": "off",
      "targeting": {"if": [{"$ref": "at_hand"}, "on", "off"]},
      "metadata": {"flagSetId": "client"}
    }
  },
  "$evaluators": {"at_hand": {"in": [{"var": "host"}, ["localhost", "127.0.0.1"]]}}
}
```

CUE embeds the file and unifies it with only what pronto relies on: every flag
`ENABLED` or `DISABLED` with a `defaultVariant` naming one of its variants;
`flagSetId` either `client` or absent; and every reference from a screen region,
a rule or an effect naming a declared flag, client flags only from screens.
flagd's schema checks the rest.

**The database is the store, one row per flag.** The release seeds each declared
flag's definition into `pronto_flags`, and an operator's override is a second
definition on the same row. The definition served is the override where there is
one and the file's otherwise, the rule flagd applies when it merges sources (the
later source wins per flag key). So a new flag works the moment it ships, a
default changed in a pull request reaches every flag nobody overrode, and
clearing an override returns the flag to the file. A flag the file drops is kept
for the release that still reads it and removed by the next.

**flagd-core evaluates in the database and the page.** [`@openfeature/flagd-core`](https://www.npmjs.com/package/@openfeature/flagd-core)
(Apache 2.0) is the evaluator of flagd's in-process providers, maintained by
OpenFeature. Pronto bundles it once and runs it in two places:

- **The database**, as a `plv8` function reading `pronto_flags` (`pgl_step` on
  the edge cluster). A Mecha rule, server machine, validation, function or gate
  reads a trusted flag inside its transaction. The airlock reads server flag
  values from the database before each attempt. The effect handler decides
  the outcome. Compute jobs and pipelines take flags as they take any row.
- **The page**, behind an OpenFeature provider over the synced rows; the standalone Pages
  target packages only the selected client values and variant names from its deployment defaults. The page and its local SQL read those constants. Changing them requires publishing another page.

The compiler stays data-only: it emits flag references, the page's runtime makes
the OpenFeature calls, and the database's are SQL calls to the function. Both
answer from the same code over the same rows, so the database and the page agree
on a reader's bucket.

**A deployment's defaults are a layer.** A flag can start on in sandbox and off
in production: `meta.tiers` and a deployment's `with` (see
[[../release-targets#Deployments]]) may name a flag's `defaultVariant`, and
nothing else of it, since variants and targeting are code and stay in the file.

```cue
meta: tiers: sandbox: flags: premium: "on"
meta: deployments: production: with: flags: premium: "off"
```

Unification refuses a layer naming a flag or variant the file lacks, and two
layers disagreeing. Each deployment's section of `config.json` carries its
defaults, and `migrate` seeds the rows from the file with those defaults applied;
an operator's override still wins at run time. If a release keeps a flag but
removes the variant selected by its active override, migration fails atomically.
The error names the flag and variant. The previous definitions and overrides
stay live, so the operator can clear the override and retry the same release.

The defaults are configuration, so
every deployment of one target keeps running one asset.

**A flag is read as a value, wherever code reads data.** One evaluator answers
every read, and what it answers is the flag's value (`true`, `"green"`, `42`), handed
to code that already binds or computes data. Nothing new is spelled in markup or SQL:

- **The page.** The terminal evaluates every client flag for the session and keeps
  the values in one read-only row it owns, as it owns the `tab` and `device` rows,
  re-evaluated whenever the synced flag rows change. A screen binds it like any row
  and CSS presents it:

  ```html
  <main data-live="flags">
    <section class="upsell" data-premium="{premium}">…</section>
  </main>
  ```
  ```css
  .upsell[data-premium="false"] { display: none }
  ```

  Handlers, machine guards and reducers receive the same values in their context,
  as they receive rows, and compute from them.
- **The database.** `pronto_flags.value('premium')` answers the value as `jsonb`,
  evaluated with the verified session's subject, for rules, validations and
  policies to read in their transaction.
- **An effect.** The airlock evaluates the server flags right before each run,
  retries included, on every target, and hands the handler their values as an
  argument read at the run, as it hands secrets: `issue(input, sink, secrets,
  flags)`. The handler decides, as it decides any answer: `{failed: …}` takes the
  machine's `onError`, `{done: …}` settles. The frozen `input` cannot carry them,
  since a retry must see a flip. Effects run with no session, so these values are
  the flags' defaults and overrides, with no targeting key; a kill switch is such
  a flag. An effect's `precondition` stays what it is, a condition the handler
  cannot compute because it reads the database.

**The page's provider buckets by the session's owner.** A small OpenFeature
provider runs flagd-core over the synced rows with the session owner's id as
`targetingKey`, the same `anonymous_id`/`user_id` events carry. Identity arrives
on the first write, so a reader with no session yet reads each flag's default,
which is flagd's own answer for a call with no key; a `fractional` cohort holds
readers from their first write on.

**The sync delivers the flags.** The `pronto_flags` rows reach pages as any table
does, as an Electric shape (served by the edge cluster too), filtered to the
client set. A flip is a row write: it reaches open pages live, at the latency of
any other write, and a gated region follows its flag without a reload.

**Failure is loud.** OpenFeature's value methods answer the call site's default
on any evaluation error, so the runtimes call only the details methods and treat
an error code, an `ERROR` reason or a provider that is not ready as a hard error.
Every declared flag has a row, so `FLAG_NOT_FOUND` is a bug, never a default.
Before the first sync a page has no value and shows nothing gated; after it, a
lost connection keeps the last rows and the provider reports `PROVIDER_STALE`.

**The admin area flips.** The [[../admin|admin]] area gains a flags section: a
handful of flags, most recently changed first, each with its file and live
variant and a control that sets or clears the override's `defaultVariant`. A
change of shape (variants, targeting, a new flag) is a pull request to the file.
Each flip is an action event (`flag`, `from`, `to`, the operator) into the lake,
which is the flag's history until change capture retains every row's
versions in DuckLake ([[../decisions/2026-10-19-duckstream-runtime|DuckStream runtime]]).

**Replay sees what the reader saw.** The runtime records each resolved value,
with its variant and its position among the session's inputs, at the evaluation
boundary, and a replay feeds them back through an in-memory provider in the same
order. The session recorder ([omnishell's
Sessions](https://github.com/bonisoft3/omnishell/blob/v0.57.0/PENDING.md#sessions)) is unbuilt, so this is a prerequisite and not an existing guarantee.

**Events carry the variant.** Page and track events gain a `flags` field, the
variant of each client flag the page resolved (`{"banner": "green"}`), and the
lake's events table a column for it, so an experiment is read in Rill by
splitting events on it, through the same lake the funnels read, without a join
against assignments. First-party events are never asked consent
([[../decisions/2026-11-22-telemetry-tags-and-consent|telemetry]]), and neither is the variant
they carry; a variant forwarded to a third party travels as a conversion does,
under the consent conversions follow.

## Implementation plan

Start implementation after owner approval. Stages 3 and 4 can proceed independently
after stage 2. Use one app fixture across the stages so the final walk exercises
the generated app. After each implemented stage, run its relevant gates and
`codex review --uncommitted` (or `codex review --base origin/main` for committed
changes). Reproduce findings before fixing them and record why any are rejected.

1. **Compile declarations and deployment defaults.** Extend `deployments.cue`
   and its generation tests. Validate the optional file against a pinned flagd
   schema and check Pronto's declaration and reference constraints. Generate
   two deployments of one target with distinct defaults and verify that one
   asset serves both via their sections of `config.json`. Reject unknown keys,
   unknown variants, conflicting layers and server-only screen references.
   Generate an existing app with no flags.
2. **Seed and evaluate in the database** (requires 1). Package one pinned
   flagd-core bundle with the QuickJS shims and browser build of object-hash.
   First run a shared `$ref` and a fractional assignment through the edge
   SQL entry point backed by `pgl_step`. Then run the spike's 209 cases on
   edge and pljs, comparing values, variant names and error details.
   Migrate definitions and their shared evaluators together.
   Test an initial seed, a repeated migration, a changed deployment default
   under an override, clearing the override and a removed flag across two
   successive releases. Repeating a migration of the same release must not
   advance retirement. Remove an actively overridden variant while changing a
   second flag in the same release. Check the error identifies the flag and
   variant and both rows retain their previous state. Clear the override and
   verify retrying that release applies both changes. Exercise
   `pronto_flags.value('key')` through a real verified session and reject an
   untrusted attempt to select another subject.
3. **Deliver the terminal flags row** (requires 2). Filter the Electric shape
   at the server. Inspect the public response, including shared evaluators, for
   server-only definitions and targeting data. Drive the page provider through
   first sync, first owned write, an operator flip, disconnect and reconnect.
   Verify gated content waits for first sync, a subjectless reader receives
   defaults, and the page and SQL agree for the same subject. Check that an open
   screen, handler, guard and reducer observe the updated values without reload.
   Exercise a stale provider and an evaluation error separately.
4. **Pass flags to every effect attempt** (requires 2). Use the database
   evaluator on the Node and edge airlock paths immediately before invoking
   `issue(input, sink, secrets, flags)`. Run a job on each path, flip a flag
   after the first attempt and retry the same frozen input. Verify the handler
   receives the new value without a targeting key, its failure reaches
   `onError` and its success settles. Exercise an existing three-argument
   handler and a database-dependent precondition on both paths.
5. **Carry variants into events** (requires 3). Capture resolved client
   variant names with each page and track event and carry them through ingestion
   to a queryable lake column. Use two variants with the same value to catch a
   value-to-name reconstruction. Query events emitted on opposite sides of a
   flip and read a historical event without the field. Check first-party
   collection with consent denied and third-party conversion forwarding with
   consent denied and granted.
6. **Set and clear overrides in admin** (requires 2 and the lake event path).
   Use the existing operator authorization for reads and writes. List flags by
   last change and show the declared, deployment and live defaults clearly
   where they differ. Exercise set and clear from an authorized session,
   invalid variants and a direct write by a non-operator. Verify clearing
   restores the current deployment default. Check the lake action's flag,
   previous variant, new variant and operator against the committed change.
   With stages 3–5 present, flip a client flag and observe the open page
   update and its next track event carry the new variant. Flip a server-only
   flag between effect attempts and verify the retry receives the new value
   while the flag stays absent from the public Electric response. Verify both
   operator actions in the lake.
7. **Publish the built contract** (requires 1–6). Walk the generated app on
   the affected runtimes, then move authoring, deployment and operator behavior
   into their reference sections. Archive this record, update the docs index
   and resolve its wikilinks. Keep session replay conditional on the recorder.
   Automated rollout checks and guardrail watches remain open.

## Evidence

A spike on 2026-12-01 bundled flagd-core 5.0.0 with esbuild (220 KB, the
`object-hash` browser build, `TextEncoder` and `TextDecoder` shimmed, which
QuickJS lacks) and ran it as a `plv8` function on mecha's pljs 1.0.5 database
image. Over 209 evaluations (200 `fractional` assignments, account allowlists,
`$ref` evaluators, `sem_ver`, `starts_with`/`ends_with`, a disabled flag, a
non-ASCII key) its answers matched flagd-core on Node and the flagd v0.19.0
daemon over OFREP exactly. A session's first call loads the bundle in about
36 ms; later calls take about 0.3 ms, 32 µs each in bulk; a changed document is
reparsed in about 13 ms. `FLAG_NOT_FOUND` and `TYPE_MISMATCH` come back as error
codes, not values.

## Rejected

- **Flipt v2.** A ready UI and segments edited in forms. But its store is git: a
  `local` backend is one node's disk, lost with it, and replicas share state only
  through a git remote polled on an interval (webhooks are paid). It needs a
  server, a volume and a credential per app, its server is under the Fair Core
  License, and its WASM engine cannot run in the database's QuickJS.
- **Flipt v1, Unleash, Flagsmith, GrowthBook.** Each a server with its own
  database (Postgres, or MongoDB for GrowthBook) and a UI, reaching apps by
  polling, with streaming paid or behind a proxy. Each is infrastructure beside
  the database pronto already delivers from.
- **LaunchDarkly and other SaaS.** The whole feature set, streaming under a
  second, guarded rollouts; a vendor to pay.
- **The flagd daemon.** It only reads a source (file, HTTP, blob store,
  Kubernetes, gRPC); the app's database fed to it through its gRPC sync would
  add a hop and a process for what flagd-core does in place.
- **A bucket and an operator's push** (bsoneca's
  [`pronto-flags`](https://github.com/bsoneca/pronto-plugins/tree/main/flags)).
  Its checks (one flag per push, production scenarios after a flip, fractional
  stages, guardrail watches) are the best change path seen, but over a store
  beside git that needs record-back pull requests and `drift`; its SQL port of
  flagd's evaluator is replaced by flagd-core itself.
- **GitOps for every flip.** A pull request through CI takes half a minute to
  minutes; seconds would need a webhook-driven sync service.
- **Pronto's own flag fields in CUE, generated into flagd's file** (as
  `pronto-flags` does). A second dialect to learn; `$evaluators` give the reuse.
- **The OpenFeature CLI's Manifest Management API.** The manifest holds keys,
  types and defaults with no targeting, `openfeature push` writes every flag a
  stale local copy differs on, and no backend implements its writes (GO Feature
  Flag and Kaiten serve its `GET` only).
- **Evaluating with a backend's own SDK, without OpenFeature.** Switching
  backends would change the runtimes' wiring.

## Open

- **Checks on a flip.** Whether a flip from the admin section runs the flag's
  `production` scenarios and restores the previous value on failure, and whether
  staged rollouts and guardrail watches (bsoneca's `pronto-flags`) follow. A
  staged rollout is a `fractional` edit to the file until then.
