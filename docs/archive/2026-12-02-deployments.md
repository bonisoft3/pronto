---
type: decision
title: "Deployments: the program unified with its tier, target and own differences"
description: Every running instance of an app is a deployment, its configuration the program unified with its tier's layer and its own, each fact one layer's; the per-axis maps (sink.targets, secret-named origins, kind's simulated flag, hand-written staging rules) retired. Built; the contract is release-targets' Deployments.
status: built; contract in [[../release-targets#Deployments]]
---

# Deployments: the program unified with its tier, target and own differences

## The problem

What differs between two deployments of an app has no one place to be said:

- **Where it runs** is per-axis maps: `sink.targets`, `ai.targets`, bridges'
  `targets`, the cloudflare-only `origin: {secret: …}`.
- **What it may touch** has no word. The dev cycle reaches stand-ins through
  `sink.targets.docker`, which `release@docker` reads too, so the appliance cannot
  reach a vendor while launch reaches a simulator. kind is a k8s release that
  wants the stand-ins, flagged `simulated`.
- **Each deployment's own differences** are hand-wired. snapcards.bonisoft3.com is the
  sandbox deployment of snapcards.fun, told apart by a SOPS file of Stripe's test keys,
  a `PRODIGI_ORIGIN` secret naming Prodigi's sandbox, `CONVERSIONS: "off"`, and
  the broker for sign-in. snapcards, iris and pronto-site each hand-write the same
  `#OnDeployment` release and verify rules in `.say.cue`.

## Decision

A deployment is the program unified with the layers that tell it apart, its
tier's (what it may touch: dev, sandbox or production) and its own, CUE
refusing two layers stating one fact apart; `generate` checks every deployment
as a concrete program and writes its whole configuration as a section of one
`config.json`, which a running deployment takes by `PRONTO_DEPLOYMENT`. The
contract, `meta.targets` as the shorthand for one production deployment per
target, the tier policies as defaults of `meta.tiers`, the references, the
generated rules and the names, is [[../release-targets#Deployments]].

A target layer, which this record proposed beside the tier's, was not built:
what running somewhere requires stayed the program's (`ai.targets`, a
bridge's `targets`), and two layers proved enough to tell every deployment
apart.

## Rejected

- **`verb@platform` places for every target map** (`release@docker`,
  `launch@compose`, an exact-then-verb resolution). It separated the dev cycle
  from `release@docker`, but the question is what a deployment may touch, not where it
  runs: kind had to pose as `launch@compose`, sandbox stayed hand-wired, and an
  always-identical `release@` prefix landed on every list of release targets.
- **Per-axis maps with resolution rules** (`sink: {dev: …, sandbox: …}` beside
  `targets: …`). Each field that varies needs schema support and a precedence
  rule; layers let any field vary and leave precedence to unification.
- **Overrides through CUE defaults** (`*"snapcards.fun" | string`). Every value a
  deployment may change would have to be written as a default, and which default wins
  is invisible at the use site. pronto's tier policies are defaults all the same, as
  built: the value is pronto's, an app has one place to override it, the tier,
  and a deployment's layer stating it otherwise is refused as any conflict is.
- **Backends declared once, effects naming them** (12-factor's attached
  resources, Dapr's components per environment). A tier layer already says each
  vendor's sink once per tier; a top-level backend adds a concept without
  removing one.
- **Tier `live`.** Stripe's word; the Keys table and every staging deployment say
  production.

## Runtime configuration

CUE runs at `generate`, `build` and `release`, never inside a running deployment. What
a deployment reads at run time is JSON and its environment, so the layers reach it as
data bound at a verb:

| Verb | Binds | Carried by |
| --- | --- | --- |
| `generate` | every deployment's configuration, resolved by CUE | one committed JSON file per app |
| `build` | code, and the configuration of the commit it builds | the asset |
| `launch` | the asset, as the dev deployment | the asset |
| `release` | the asset, as a deployment below production | the asset, the deployment's name, the environment |
| `rollout` | the same asset, as production | the same |

`rollout` builds nothing ([rollout /
observe](https://github.com/bonisoft3/sayt/blob/v0.52.0/docs/2026-11-12-rollout-observe.md): "a rollout that has to build is a release that was skipped"), so
moving an asset from a sandbox deployment to production changes only its
configuration and environment. A deployment whose layers change code (dev's stand-in
containers, a different target's bundle) is a different asset, never a
promotion. Values that change while a deployment runs, such as feature flags, are rows
the app holds, outside the ladder.

**One file per app, a whole section per deployment.** As sayt keeps every
platform's rules in one `.say.yaml` and picks by `SAYT_PLATFORM`, the
configuration holds one section per deployment, each its whole resolved
configuration: there is nothing to join, so nothing for a runtime to
reconcile, and promoting an asset is naming another deployment. The name is
always given, never inferred, so which deployment a verb reaches never
changes when one is added.

**Built in, never mounted.** The asset carries the configuration of the
commit it was built from, and a change of configuration alone is a new
build: a mounted file would make what a release ran a pair to record.

**The daprd renders its endpoints at its start**, in its own container, the
airlock's image with daprd copied in: daprd's image has no runtime to expand a
reference, and an init container writing to a shared volume would add a
one-shot every start orders around.

## Open

- **The full compose grammar.** One generated file serving worlds unknown at
  `generate` is what bayt needed `${X:-a}${X:+b}` for. With deployments chosen by
  section that need does not arise here; adopt the compose-spec's interpolation,
  held to compose-go's test vectors, only if it does.
- **Fragments.** A `config.d/` of JSON files owning disjoint top-level keys would
  let a secret arrive as a mounted file of its own; one file per app is enough
  until it is not.
- **The manifest and the configuration.** `effects.json` carries both what the
  build fixes (handlers, inputs) and what a deployment chooses (sinks); they split
  along that line.
- **What a release records**: the asset and the deployment it ran it as, so a
  rollback restores both.
- **Pages and deno deployments** run no airlock and no door of their own, so a static
  deployment's section is read at `build`, and whether they can share one build is
  the same question as promotion.
- **CUE 0.17's `replace`** ([cuelang.org](https://cuelang.org/docs/howto/replace-a-dependency-with-a-local-directory/)):
  apps importing pronto, mecha and sayt by version and the monorepo replacing
  them locally, which may also let `.say.cue` import sayt's configuration rather
  than `config.nu` finding it by path.
