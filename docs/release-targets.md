---
type: concept
title: Release targets
description: "Where a program is released: each target in meta.targets becomes a sayt release@<target> rule carrying the whole app on one tier of mecha's ladder; pages, deno, cloudflare, docker, gcp and k8s are built, and aws and azure are designed."
---

# Release targets

A program names the places it is released to in `meta.targets`, and the
emitter projects each into a rule of sayt's `release` verb on the platform of
the same name, so the word in `program.cue` is the word after `@` in
`sayt release@<target>`, and each deployment of a target into a rule of its
own ([deployments](#deployments)). A release builds the immutable artifact the target
consumes, runs the version ceremony and makes the artifact live; each target
carries the whole app on one tier of mecha's ladder. `pages`, `deno`, `cloudflare`,
`docker` and `gcp` are built, `deno` as the page's cluster served by Deno for
another stack to call, `cloudflare` for guests with drains, durable snapshot
computations and its clock,
`docker` as a single-container standalone appliance, `gcp` for a cluster of the
database, crud, auth and electric alone, and `k8s` against a named kube context
([the clouds and k8s](#the-clouds-and-k8s)). `aws` and `azure` are designed
and [not built](../PENDING.md#release-targets). How an author releases an app is
[the guide's](../GUIDE.md#release).

## Targets, platforms and tiers

- A sayt **platform** is where a verb generates its effects, the string after
  `@`. `release` and `verify` default to `preview`.
- A pronto **target** is a place a program is released to and verified
  against: `#Target` in `schema.cue`, which admits `pages`, `deno`,
  `cloudflare`, `docker`, `k8s`, `gcp` and `aws`, and not `azure`.
- A mecha **tier** is what the cluster is made of there. The ladder is
  mecha's: browser, CLI, single machine, k8s, cloud and edge
  ([invariant 4](https://github.com/bonisoft3/mecha/blob/v0.78.0/README.md#4-vertical-scalability-down-and-up)).
  pronto's `#Tier` names five of its rungs — `browser`, `edge`, `container`,
  which is mecha's single machine, `k8s`, and `cloud` — and the browser, the
  edge, and the container are built. `container` is where every app develops,
  and for release it is the `docker` target: the SQL fence `-- tier:
  container` … `-- tier: any` around the publication and the replica identity,
  the statements that need a WAL reader
  ([the fence](https://github.com/bonisoft3/mecha/blob/v0.78.0/docs/browser.md#the-fence)).

| target | tier | the artifact | the door |
|---|---|---|---|
| `pages` | browser | one HTML file | none: the page's fetch shim |
| `deno` | browser | an image: Deno, PGlite's assets, then the server, its payload and the page | Deno.serve on port 8080, HTTP/2 given a certificate |
| `cloudflare` | edge | the app Worker and PGlite Durable Object, its data directory, and private Query/Compute Workers for declared computations | the app Worker |
| `docker` | container | single-container appliance image running postgres, crud, caddy, auth, RisingWave + compute (when computations are declared), and process-compose | caddy on port 8080 |
| `gcp` | cloud | images by digest in Artifact Registry, one Cloud Run service and the Job that builds its schema | caddy, the service's ingress container |
| `aws`, `azure` | cloud | versioned images and the list naming them | caddy on the cloud's compute |
| `k8s` | k8s | skaffold's manifests | caddy in the named cluster |

## Deployments

A **deployment** is one running instance of the app: its target's asset run
with one configuration. `dev` is every app's, the one `launch`, `integrate`
and `test` run on the compose stack or the host. Each of `meta.targets` that
no declared deployment releases to is a production deployment named after it,
running as the app, so `targets: ["docker"]` alone releases one appliance;
`meta.deployments` declares the others, each named by a DNS label (`dev` is
reserved) and releasing to one of `meta.targets`, which names the assets the
app builds ([`#Deployments`](../deployments.cue)):

```cue
meta: targets: ["cloudflare", "k8s"]
meta: deployments: {
	production: {target: "cloudflare", tier: "production", domain: "snapcards.fun", name: "snapcards"}
	cloudflare: {
		target: "cloudflare", tier: "sandbox", domain: "snapcards.bonisoft3.com"
		secrets: "staging.secrets.enc.yaml"
		with: identity: {broker: "https://id.bonisoft3.com", providers: ["email"]}
	}
	kind: {target: "k8s", tier: "dev"}
}
```

A deployment's `tier` is what it may touch, not mecha's tier above: `dev`
the stand-ins and their fake keys, `sandbox` providers' test accounts,
`production` real accounts, each tier's keys kept where [Keys](#keys) says. A
dev-tier deployment reaches the stand-ins, which the compose stack and the
host run and a k8s release runs as bridges, so it runs on `compose`, `host`
or `k8s` and is refused elsewhere: kind is `{target: "k8s", tier: "dev"}`.

### Layers

A deployment's configuration is the program's unified with two layers,
`meta.tiers[<tier>]` and its own `with`. A layer is runtime configuration
alone, effects' sinks, sign-in (`identity: {providers, broker, passkeys}`),
`conversions` and its AI models (`ai`), never code, so every deployment of one target runs one asset
and promoting one changes its configuration alone. Two layers stating one
fact apart are refused at `generate`, naming both, so each fact has one owner.
A sink the program states is every deployment's, which a layer may restate
and never change; a sink the deployments tell apart is stated per tier or per
deployment, never in the program:

```cue
effects: charge: sink: credential: {scheme: "Bearer", secret: "STRIPE_SECRET_KEY"}
meta: tiers: {
	dev: effects: charge: sink: bridge: "stripe"
	sandbox: effects: charge: sink: origin: "https://api.stripe.com"
	production: effects: charge: sink: origin: "https://api.stripe.com"
}
```

Every deployment names one sink for every effect, a layer's naming exactly
one of `origin`, `bridge` and `ai`. A bridge a layer names is one its
deployment runs: one with a simulator on the dev tier,
else one naming the deployment's target ([container bridges](container-bridges.md#targets)). A
bridge the program names is settled not deployed where it does not run.

A layer's `ai` sets the deployment's models over its target's defaults, in
`capabilities.ai.models`' shape per modality and tier, which are every
deployment's and a layer may restate and never change (mecha's
[AI gateway](https://github.com/bonisoft3/mecha/blob/v0.78.0/docs/capabilities.md#the-ai-gateway)): iris
states Gemma 3 for its compose stand-in on the dev tier and Gemini for its edge
deployments. A tier routed by a setting is a cloudflare deployment's alone,
whose dispatcher reads it per call. A dev-tier layer's models are both the
compose stack's and the host's; the host's own defaults are its machine's
settings (`AI_HOST_*`), never an app's.

pronto's tier policies are defaults of `meta.tiers`, which an app reads and
overrides there (`meta: tiers: sandbox: conversions: true`): the dev tier
offers no sign-in, its stand-ins standing in for every provider, so its
passkeys sign up where `capabilities.auth.passkeys` enrolls them, restricts
them to `step-up`, or turns them off, and
conversions are sent from `dev`, to the ads simulator, and from `production`,
never from `sandbox`. Each network's conversion sink is a tier layer pronto
writes beside them. Elsewhere a deployment offers every provider of
`capabilities.auth` and uses the program's passkey mode; a layer may set
`step-up` or `off` (with a provider) and enrolls them only where the program
does, and a deployment with `enrolled`, `step-up`, or `off` and no provider is
refused. `pages` and `deno` run no sign-in
service, so a deployment there carries no identity and a layer giving it one
is refused.

### config.json

CUE runs at `generate`, never inside a deployment, so `generate` writes every
deployment's resolved configuration, a whole section each, to `config.json`
beside `bayt.json`. Every asset carries every section, and the running one
takes the section `PRONTO_DEPLOYMENT` names: pronto sets `dev` for the
launched stack, each generated rule its deployment's, and a runtime told none
refuses to start. The airlock's daprd renders its endpoints from it at its
start (mecha's [`render.ts`](https://github.com/bonisoft3/mecha/blob/v0.78.0/services/airlock/render.ts)),
the airlock settles an effect its section does not reach, and the auth
service turns on its section's providers and broker (mecha's
[`deployment.ts`](https://github.com/bonisoft3/mecha/blob/v0.78.0/services/auth/deployment.ts)), its
only source of them: `OIDC_<NAME>_*` carry each provider's client alone. The
edge's Workers embed it, and its object reads the same section's providers and
broker, the release handing it the variables the broker references. The AI
gateway, tsbifrost, and the edge's dispatcher call its section's `ai`: the
tiers `capabilities.ai` declares and the program's and layers' models. A section's sink is `{origin}`, `{bridge, url}`
or `{ai, tier, url}`, its `url` where the daprd dials the bridge or the AI
gateway; `{bridge, deployed: false}` where the deployment does not run the
bridge; and `null` for a conversion a deployment sends none of.

A string of a section may name its environment in the shell's plainest forms,
`$NAME`, `${NAME}`, `${NAME:-default}` and `$$` for a dollar
([`expand.ts`](https://github.com/bonisoft3/mecha/blob/v0.78.0/services/airlock/expand.ts)), held to
them at `generate`: an origin from a deployment's environment is
`origin: "${ACQUIRER_ORIGIN}"` in its layer. The environment fills the
references the file declares and nothing else, so the knobs are tracked in git
and only their values are not, and an unset variable with no default stops the
deployment. A dev-tier deployment names none without a default, so a launch
needs no variable set. A cloudflare deployment's `domain` and `ssrOrigin` are
expanded by its release and verify from their environment, as its runtime
expands the rest; a verify handed the deployed URL expands no domain, so one
naming a variable only the release's SOPS file sets still verifies. A k8s or
gcp deployment names its broker and domain literally: its release registers
the broker's clients and routes the domain before anything it runs could
expand them. What a deployment requires of its
environment is `.pronto/cluster.json`'s `deploymentKeys`: the secrets and
credentials of the effects it reaches, and the references without a default
its sinks name; a reference with one (`meshDefaulted`) a k8s release carries
to the daprd where its environment sets it.

### Release and verify rules

`generate` writes `release@<deployment>` and `verify@<deployment>` for every
deployment but `dev`: its target's rules, each command first setting
`PRONTO_DEPLOYMENT`, and its `domain`, `ssrOrigin` and name as the verb's
`--domain`, `--ssr-origin` and `--name` would. `release@<target>` and
`verify@<target>` run only the deployment named after the target, and with
none so named refuse, listing the app's deployments: none is inferred, and a
target's own rule, naming no deployment, reaches a runtime that refuses. A
release of a deployment naming `secrets` decrypts that app-relative SOPS file,
with the sops pronto's toolchain pins, into its environment after withholding
every key the app names (its edge hatches' bindings included) and every
variable any section references from the caller's, so a key the file lacks is
missing, never the caller's production value; a verify only names the
deployment. An app's CD runs `release@cloudflare`. A sandbox SOPS file carries
an age recipient alongside its Cloud KMS key. Local decryption uses KMS.
The CD release step supplies the mirror's `SOPS_AGE_KEY` and `SOPS_AGE_KEY_PQ`
as separate lines in SOPS's identity list. For a migration, provision the latter
with a fresh `age-keygen -pq` identity (age 1.3.1), replace the classical recipient
in `.sops.yaml` and rotate the file's data key with SOPS 3.12.2. Verify decryption
independently with age and KMS. Keep the classical identity while old releases
need it. A rotation leaves historical ciphertext and its recipients unchanged.

A deployment runs as its `name`, `<meta.name>-<deployment>` unless stated,
and one of `meta.targets`' shorthand as the app; two deployments of one target
never share one. On cloudflare the name is its Workers' and so its data's
([cloudflare](#cloudflare)), which is why snapcards.fun's states `name:
"snapcards"`. A k8s release takes it as `App.name`, which release.cue only
defaults to the app's: its namespace's and every resource's in it. A gcp release takes it as
`GCP.deployment`: its Cloud Run service's, Cloud SQL instance's, jobs',
secrets' and account's (`<name>-run`, so the name is 2 to 26 characters), its images
being the app's (`GCP.name`). So a sandbox and production of either run apart.
Its `domain` is the edge's `--domain` and a k8s release's gateway host, which
every k8s deployment states, so `k8s` in `meta.targets` needs a declared
deployment: unstated, the host would be `<name>.<domainSuffix>` of whichever
cluster environment the release was given, which its verify cannot know
without asking the cluster. On gcp
the deployment running as `GCP.name` is served as `GCP.service` at release.cue's
`GCP.domain` and its aliases, any other by its own name at its run.app address
alone, and a gcp deployment stating a domain is refused. Another deployment's
previews, image tags included, are parted from it by `--`
(`app-staging--pr-32`), which no gcp deployment's name or preview holds. A gcp release or
preview whose services or resources another gcp deployment holds in its project
(`.pronto/cluster.json`'s `deploymentNames`), as `app`'s preview `rc` would
`app-rc`'s, is refused before anything is touched; a k8s deployment's namespace
is its name, never stated.

## What a release is

A release rule is three steps the loop contract
([`loop.cue`](https://github.com/bonisoft3/sayt/blob/v0.58.0/loop.cue)) projects from one `release` verb: the
target's `cmds` build the artifact; `release.nu` runs the ceremony — the
git-cliff bump under the app's tag prefix, the `VERSION` gate, the tag, and
goreleaser as a shim with builds and the GitHub release off; `publish` makes
the artifact live, and `--snapshot` skips it. sayt hands a rule its flags as
environment (`SAY_RELEASE_ARGS_SNAPSHOT`, `SAY_RELEASE_ARGS_BASE`), because a
flag is only a flag to nushell when it is spelled in the call. Deploying is
never a verb of its own: for `pages` the gesture is the tag push.

Any target other than `pages` and `cloudflare` where an unsuspended schedule must fire names its clock in
`meta.clocks`, or the emitter refuses it (`_clockDeclared`): that clock lives
in a deploy tree mecha does not write, and without the declaration a schedule
nothing wakes fails silently. Compose runs the cluster's own clock, and the
cloudflare release writes its own ([below](#cloudflare)).

`verify@<target>` checks a live deployment. Pages, Cloudflare, Docker, and
Kubernetes use the HTTP and browser verification runner. Kubernetes and Docker
use the deployment's domain. For a running Docker appliance without a domain,
run `./saytw verify@docker --target=http://localhost:8080` or set `APP_URL`.

GCP defaults to the compose integration drivers that read
`APP_URL`, built and run in Cloud Build against the released service or a
named preview. An explicit `--target`, `--domain` or `APP_URL` selects the
HTTP and browser runner for GCP at that address, and `--tier`, `--headless` or
`--session` selects it at the deployment's own (`gcp/verify.nu address`): the
address the drivers are run against, or on GKE its Gateway's host. See
[[release-targets#gcp]].

## A release is its entry

Every target serves the files a page runs or fetches at their content
addresses, `_immutable-<sha256>-<name>` beside each file, and every document
that boots the terminal — the entry, a prerendered document, one rendered on
request — carries the map from logical path to address as its import map,
`#pronto-assets` (omnishell's [`release-addresses.ts`](https://github.com/bonisoft3/omnishell/blob/v0.78.0/server/release-addresses.ts)).
A page therefore runs one release, and an open one takes the next at the
level its changes allow ([screen updates](https://github.com/bonisoft3/omnishell/blob/v0.78.0/docs/screen-updates.md#when-a-deployment-lands)).
An address never changes and is served `immutable`; the map is an inline
script, so the door's policy names its hash.

The container door builds its tree as a release in a stage of its own, the
`served` target (`#DefaultCluster`): omnishell's tree, from the workspace or
an installed app's runtime image, and every static the door serves, each at its
URL's path, addressed in place (`omnishell.#Address`). The door copies that
tree and the scripts its documents run, which its `script-src` names as
`$PRONTO_RELEASE_SCRIPTS`; the renderer takes the entry from it. An edit under
`launch --watch` rebuilds the door, so the development loop takes a deployment
as a reader's tab does.

## ICE servers

An online race's data channel (omnishell's [kinetic](https://github.com/bonisoft3/omnishell/blob/v0.78.0/docs/kinetic.md))
gathers its candidates over the ICE servers in the terminal config,
`shell.json`'s `iceServers`. They are derived from the release target, by
`#IceServers` in [`distribution/config.cue`](../distribution/config.cue), and
an app never declares them:

| where | `iceServers` |
|---|---|
| tests, `launch`, `integrate` | none: host candidates only, so no test depends on a server outside the stack |
| `release@cloudflare` | `stun:stun.cloudflare.com:3478` |
| `release@docker`, `release@gcp`, `k8s` | `stun:stun.l.google.com:19302` |

The emitter writes `iceServers: []` beside `kinetic` in every app that mounts a
kinetic child, and a release writes its list into the config as it addresses
the tree (omnishell's `addressRelease`), so the list is part of the release's
identity. The cloudflare rule passes `edge.ts --ice-servers`. The container
targets share one stage, `served-release`, the door's tree addressed with
`--ice-servers`: the docker image copies it in place of the door's, and the gcp
and k8s releases bake their images from the app's compose project with every
`<app>-served` context moved to it (`release-tree` in
[`k8s/release.nu`](../k8s/release.nu)), so their door and renderer serve it.
`edge.ts` holds the tree it
built to the list, and `publish-edge.ts` holds what the deployed `/` maps
`shell.json` to the build's ([`edge-ice.ts`](../bundle/edge-ice.ts)).
`kinetic-child.test.ts` holds each target to its own list and the dev stack
to none, and `k8s/release_test.nu` the bake to the release's tree. Nothing
tests a NAT.

A STUN server sees each player's public address as the race connects. A
symmetric NAT needs a TURN relay as well
([RFC 8656](https://www.rfc-editor.org/rfc/rfc8656)), which needs an account and
short-lived credentials minted by a server-side key. At `release@cloudflare`, the
Worker serves dynamic ICE servers from `/rtc-ice`: when `CLOUDFLARE_TURN_KEY_ID`
and `CLOUDFLARE_TURN_KEY_TOKEN` are configured as Cloudflare secrets,
the Worker calls Cloudflare Calls TURN to mint ephemeral credentials. Without
them, the release defaults to STUN alone, preserving deployment on the free
card-less tier. Omnishell's kinetic child prefetches `/rtc-ice` to use dynamic
relays when available.

## pages

A page is one file with no blob storage behind it, so a `seedBlobs` object's URL
becomes its bytes in the scripts it carries: the file is that tier's storage.

`sayt release@pages` runs [`bundle.ts`](../bundle/bundle.ts), which writes
`dist/browser/index.html`: the interpreter and mecha's browser cluster as one
`deno bundle` module written inline, the files `shell.json` serves in a base64
table, SES installed through the interpreter's Trusted Types policy, and, for
an app with migrations, `rls.sql`, the
migrations and PGlite's wasm and data as base64 of gzip, inflated at boot.
Every PGlite bundle also embeds the full ICU data archive and loads it before
applying migrations, so declared collations retain case and accent semantics
offline. ICU and PGlite versions are pinned together in the browser runtime;
this is part of the database contract and requires no application setting. The
page's fetch shim serves the table by path and hands `/crud`, `/auth` and
`/electric` to [the one-user cluster](https://github.com/bonisoft3/mecha/blob/v0.78.0/docs/browser.md#the-one-user-cluster),
which mints its user at boot, so the tenancy floor runs against a real subject
and there is no door. A program begins as one HTML file, `ir.html`, and ships
as one.

What the bundler holds to:

- **The served set is `shell.json`'s**: what its routes name, the catalogues
  its locales name, and the shell's three files. `.pronto/manifest.json` is the
  writer's record of what it emitted and lacks a shared stylesheet an author
  wrote.
- **An `@import` is inlined** into the sheet that asks for it, because the
  browser fetches it past the shim; one naming a file outside the served set
  fails the bundle.
- **Inline script data cannot carry `<!--` or `</script`**, and SES and screens
  contain both, so the data rides as base64 and the module has both sequences
  escaped. The document's CSP authorizes the exact module bytes with a SHA-256
  hash. The module is inline so that `import.meta.url` is the page's own
  URL, which PGlite's relative asset URLs resolve against.
- **A publication or replica identity outside a container fence fails the
  bundle**, read by mecha's own fence grammar.
- **A host-DOM hatch is compiled into the module.** The terminal imports one by
  path, which no shim answers, so the bundler imports each declared hatch
  into the page and the shell mounts it from there (`hostDomModules`).
- **A unit rides with the page.** An agent is a worker the terminal starts
  from a `blob:` of bytes it fetched, so the shim answers it like any served
  file. A realm is a document of its own, behind an opaque origin and under no
  policy of the app's, and every way to put a document into one file —
  `srcdoc`, `blob:`, `data:` — inherits the creator's policy. So the page
  serves the realm from itself: the unit's declared scripts and sheets are
  inlined into its document, which rides as inert base64 before the
  document's first script, and the frame's `src` is the page's own URL with
  `#pronto-unit=<name>` (omnishell `hatch.js` `selfSrc`), one cache entry for
  both loads. That first script is the boot: in a sandboxed frame whose
  fragment names a unit it writes the unit and an unclosed `<plaintext>`,
  which ends parsing of the rest of the file as markup; anywhere else it
  installs the CSP `<meta>` before anything after it is parsed. The policy is
  therefore not in the static markup, and only inert data precedes it.
- A standalone page embeds the selected Pages deployment's client flag defaults. Screens, handlers and SQL read those values offline. Publishing a new page changes them. The artifact omits targeting rules, other variants, server flags and override controls.

- **`--base` mounts the page under a path prefix**, as a GitHub Pages project
  site needs: the shell takes the prefix off every address it matches and puts
  it on every address it composes, and the document is also written as
  `404.html`, which is how a deep link boots. `file://` is not a host, since
  the router is `pushState` on the path.

**The deploy.** The rule's `publish` pushes the tag. It reaches the app's
public mirror, whose emitted `cd.yml` runs
`sayt release@pages --snapshot --base=/<repo>` and deploys the file to a
project site. A private repository on a free plan has no Pages, so
the site lives on the mirror. An app at the root of its own public repository
tags `vX.Y.Z`, and the same workflow deploys it without a mirror.

**An installed app's mirror** is the app as its own repository, at its root
and without `mise.local.toml`, the file that points a checkout's copy at the
runtime's sibling trees, so the mirror runs the pronto, omnishell, mecha, bayt
and sayt releases its `.mise.toml` pins. It is published only once, with those
pins, `setup`, `build`, `lint` and `integrate` pass on the synced tree.
Nothing holds the mirror to what a checkout would regenerate. An app need not
be in sync with the framework, which is what anyone bumping one runtime piece
on its own meets; a change that needs an unreleased framework change holds the
mirror back until that release is pinned, rather than failing the pull request
that made it, as a check of every pull request against the pins would.

**The refusals.** `emit.cue` refuses the target, a `cue vet` error rather than
a broken release, for a program with:

- an agent presenter, which reads its pinned scripts and files through its own
  seat, past the document's shim;
- a shared entity, since one user shares with nobody, and no test holds its
  reach in the page's cluster to what the policies show;
- a server validation, pending end-to-end checks of the writing identity and
  privileged reads on this target. The [[decisions/2026-11-05-database-jessie#validations|predicate]]
  itself runs on Mecha PGlite.
- a [rewrite](rewrites.md), which the container door alone applies yet. The
  cloudflare target refuses one too.

**The page runs its drains and its clock**
([mecha's dispatcher](https://github.com/bonisoft3/mecha/blob/v0.78.0/docs/browser.md#drains-and-the-clock)):
the bundler carries the drains from `.pronto/cluster.json` and places mecha's
`schedule` table before the seed, as the edge's data directory does
([`edge-scripts.ts`](../bundle/edge-scripts.ts)). The clock runs while the
page is open, so the target asks for no clock: a boot records what came due
meanwhile, late where its lateness has passed. `code.meta.edgeClock:
"disabled"` stops it in a page as at the edge.

**The derived rows ship as the release found them.** The page runs no stream,
whose mapping is bloblang, and no computation, so for a program that declares
either the rule first runs
[`derived.ts`](../bundle/derived.ts): it brings the app's container cluster up
under a compose project of its own from the launch target's closure, which
publishes no port, so a running launch keeps the door's, waits until it has
settled, writes every
live table — the tables a stream or a computation writes without feeding the
publication — to `dist/derived.sql`, and tears the cluster down. The bundler
takes that file with `--derived` and the page runs it after the migrations,
each table emptied and refilled whole, so a seeded row the derivation no longer
produces is gone. Restoration is atomic and temporarily suspends user triggers
on the restored tables, preventing derived rows from being computed again.
Foreign-key checks remain active; original trigger modes are restored. The file is a release artifact, rebuilt at every release and
never committed. A write in the page recounts what its drains recount and
nothing a stream or a computation derives: those tables answer the rows it
was bundled with ([pending](../PENDING.md#release-targets)). A drain's sink
among them is recomputed at boot.

Settlement requires unchanged committed table contents, started stream inputs,
drained bus groups, completed pipeline work, and at least one completed run of
each computation. Successful no-op polls do not restart the quiet window;
changed rows or failure counters do. Repeated failures prevent settlement. The
window outlasts the slowest computation's cadence plus a 15-second margin,
allowing it to inspect stable inputs. Golaberto's ratings look every 300 seconds,
so its quiet window is 315 seconds.

Pipeline completion is checked at each original input, before any split or
filter changes its batch size. Input processor counters or a declared
single-message generator establish comparable acknowledgment counts; inputs
bound to the app's Redis use its pending and delivery state. Buffers must also
drain. Inputs without observable completion are refused.

The exported tables and their content fingerprint share one database snapshot.
A subsequent state check must still agree before the file is written. Row JSON
stays text through the exporter so bigint and numeric values retain their
precision. Computation logs establish that each computation has completed once,
but do not expose whether a later run is currently in progress.

The rule needs what `sayt launch` needs — Docker and the app's compose, whose
images build from the trees the compose names — on the machine that releases,
the mirror's workflow runner included. An app with no stream and no computation
releases without it.

The page serves no blob, and nothing refuses a program that declares one
([pending](../PENDING.md#release-targets)): `_pagesBundle` does not read
`capabilities.blobs`, and the shim routes only `/crud`, `/auth` and
`/electric`. Social sign-in providers (`capabilities.auth.providers`) are
refused at release (`_authTargetRefusal`): the browser tier runs a local
one-user cluster with guest sessions and has no server to redeem OIDC codes or
receive callbacks. A duckstream is neither a stream nor a computation, so
nothing in the page fills its sink.

## deno

A Deno image with [[feature-flags|feature flags]] reads `PRONTO_DEPLOYMENT` at startup. Set it to a
Deno deployment in the image’s `config.json`. Each process seeds its snapshot
with that deployment’s defaults before serving SQL reads or Electric shapes.
The page syncs the client definitions from that process.

`sayt release@deno` runs [`deno.ts`](../bundle/deno.ts), which writes
`dist/deno` and builds an image from it, tagged with the app directory's name
and `:deno`; publishing tags and pushes the image `--image` names, since a
fake's registry is its consumer's. It is the browser tier with Deno in place of
the page, for a program that stands in for a service in another stack's dev
environment and tests ([[decisions/2026-11-26-deno-target|the decision]]).

- **One database behind every caller.** [`serve.ts`](../bundle/serve.ts)
  boots mecha-browser's `createCluster` over PGlite with what a page's payload
  carries (migrations, RLS, seed, drains, its clock) from
  [`cluster-payload.ts`](../bundle/cluster-payload.ts), shared with
  `bundle.ts`, and answers `/crud`, `/auth` and `/electric` under
  `Deno.serve`. The page is `bundle.ts --no-cluster`: it boots no database,
  so its door is the server's and a write from either side reads back from
  the other.
- **Capabilities and refusals are pages'.** One connection, postgrest-js's
  subset of PostgREST, one guest per boot, eventual consistency. What pages
  refuses (presenter units, shared entities, validations, rewrites, token
  roles, a Google tag) deno refuses, and so does a program with no server
  entity, an effect or a computation, which the server does not run
  (`_pagesBundle`, `_denoServer`).
- **Layers by how often they change.** `denoland/deno:distroless` at the Deno
  `.mise.toml` pins, by digest (`DENO_IMAGE`); PGlite's wasm, data and initdb,
  the ICU archive and the `pg_ivm` and `unaccent` extensions at the versions
  mecha's cluster pins; then `server.js`, `deno bundle`'s of serve.ts under
  the cluster's frozen lock, `payload.json`, `snapshot.tar.gz` and `public/`.
  Nothing is fetched at boot.
- **Booted from a snapshot, ephemeral.** The release runs `server.js --dump`,
  which applies the migrations as `createCluster` does and writes the data
  directory; every process loads it instead of running initdb and the
  migrations, which leave the payload. Each boot starts from that state.
- **HTTP/2 given a certificate.** A page holds a long poll per live table,
  and over HTTP/1.1 those take the six connections a browser allows an
  origin, queueing its writes: Truco dealt no hand. `TLS_CERT_FILE` and
  `TLS_KEY_FILE`, mounted under `/tls`, make the door HTTP/2. A caller that is
  not a browser needs neither.
- **The image's permissions** are the network, the four variables it reads
  and reads of `/app` and `/tls`.

Measured for Truco: 163 MB unpacked and 73 MB to pull, ready in 1.2–1.8 s and
about 430–530 MB resident; booting from initdb and the migrations instead took
about 3 s and 830 MB.

## cloudflare

Blob storage is R2 here, the bucket `<app>-mecha-objects`, which `capabilities.blobs`
binds and the release does not create: it holds what a row names, generated and
imported pictures and `seedBlobs` alike, and `/blobs/mecha-objects/<key>` answers it
raw, read-only. R2 may ask for a card on the account.

`code.capabilities.edgeImages` adds the image service above it, Cloudflare Images:
`/img/insecure/plain/s3://mecha-objects/<key>` (or `s3:/` behind a slash-merging
reverse proxy) reads `<key>`. JPEG keys keep a lossy JPEG encoding at quality 60. Other images use WebP.
`mecha-objects` is the plane's logical name on every target, so a row's URL does not
depend on where it was written; `sourceBucket` keeps a physical name older rows
spelled. All objects in this bucket are public through those routes; it must not
contain private uploads.

The adapter accepts GET and HEAD, rejects other source buckets, and caches
transformed responses by object ETag and size for one hour. Besides plain
imgproxy URLs it answers `rs:fit:<w>:<w>` at the widths a screen's
[`data-image-src`](https://github.com/bonisoft3/omnishell/blob/v0.78.0/REFERENCE.md#responsive-images) offers, and
refuses every other transformation: each size of each picture is a paid
transformation.

A screen's `data-image-src` is the only thing that asks for those sizes, and the
release refuses it unless `edgeImages` declares `plan: "paid"`, so an app that
never uses the attribute needs no card for it. Free is no card anywhere; paid is at
least one service needing one. A card alone may not move Cloudflare Images off its
free allowance, past which a new transformation answers `9422`: subscribe under
Media → Images → Plans. The plain route needs no plan and has the same allowance.
The scoped Cache API leaves dynamic page and authentication caching unchanged.

`sayt release@cloudflare` runs [`edge.ts`](../bundle/edge.ts), which writes
`dist/cloudflare/`. The terminal modules and declared public files live in
`public/`, so each route loads only its own screen and required catalogues.
The terminal asks the Worker's origin for `/crud`, `/auth` and `/electric`.
Social sign-in providers are currently refused (`_authTargetRefusal`): the edge
cluster runs guest sessions, passkey ceremonies and shape tokens in its Durable Object,
leaving social provider integration to container and cloud tiers (`gcp`, `k8s`, `docker`).

Asset placement consumes `cluster.meta.served.inputs`, shared with container
and native preparation. The edge adapter converts its templates and hatch
attributes, then invokes Omnishell's versioned preparation CLI with the target's
ICE servers, `.txt` suffix and acquisition inventory enabled. The inventory is
metadata; runtime wave acquisition remains unchanged. See
[omnishell/docs/release-preparation-cli](https://github.com/bonisoft3/omnishell/blob/v0.78.0/docs/release-preparation-cli.md).

One generated tree releases to every cloudflare deployment
([deployments](#deployments)), `--deployment` naming its section
(`PRONTO_DEPLOYMENT`), `--domain` and `--ssr-origin` its host
(`meta.domain` and `meta.ssrOrigin` where it states none); a release without a
deployment is refused. `--name=<worker>`, the deployment's name,
names its Workers: the app Worker is `<worker>`, and every other piece is
named after it — `<worker>-airlock` and its queue, the R2 bucket
`<worker>-mecha-objects`, `<worker>-database`, the renderer, reader, query
and compute Workers — so two names are two deployments with their own data.
`sayt verify@<deployment>` asks its airlock for the secrets its section
needs. A name given empty or outside `^[a-z0-9][a-z0-9-]{0,62}$` is refused
by `edge.ts` and `verify.ts` before they read the app. The tree names no realm subdomain's
host: each door adds the unit's label under its own hosts to every document's
`frame-src`, `https://<subdomain>.<domain>` here (and so in `_headers`), and
`<subdomain>.localhost` and `<subdomain>.caddy` where the container door's
tree is addressed and in the development entry. A realm subdomain released
without a domain is refused.

The public tree is addressed as every target's is ([a release is its
entry](#a-release-is-its-entry)); Cloudflare's assets take its immutable rules
from the Worker on successful responses, answer `/` from a copy of the entry, and are given addressed
templates as `.txt`, since they answer `.html` by rules of their own.

The build computes the native modules' transitive static import closure and
places its modulepreloads after the import map. Response `Link` headers preload
styles, configuration, the requested screen's files, and the resolved locale's
catalogue. Modulepreloads in headers could resolve imports before the map;
ordinary `as=script` preloads promote the whole module graph ahead of first
paint. In-app navigation uses the same map for its screen preloads and fetches.
Cloudflare can turn eligible `Link` headers into HTTP 103 when the zone's
[Early Hints setting](https://developers.cloudflare.com/workers/examples/103-early-hints/)
is enabled. Emitting those headers does not establish that 103 is enabled on
the deployed hostname; verify the interim response on the wire.

Cloudflare binds the request origin only at logical document, `robots.txt` and
`sitemap.xml` URLs. An `_immutable-<sha256>-...` URL returns its stored bytes,
including any unbound template directive: substituting the origin there would
invalidate the content address. Fetch the logical URL for an origin-bound
representation.

For a subsequent build, `edge.ts --assets-from <previous-public-dir>` retains
verified immutable files, including earlier retained releases. The build writes
a complete public manifest; publishing verifies it and archives closed Worker
bundles outside the build output. `--previous-archive` checks the prior archive's
deployment receipt against the active Worker and prepares forward/rollback
packages with both asset sets. Rollback deploys the prepared previous entry,
rather than reactivating an old Assets binding. The complete contract and canary
procedure are in [[cloudflare-entry-rollout]].

For native M-SSR, declare `code.meta.ssrOrigin: "https://<public-host>"` so the
generated release recipe passes `edge.ts --ssr-origin https://<public-host>`.
By default,
the entry keeps its existing `Cluster` namespace and persisted filesystem format,
so enabling SSR does not replace live data. The builder writes `renderer.jsonc`
for a separate content-addressed renderer Worker. Its asset fetches are scoped
to rendering; authentication, import and database requests retain native fetch.
The snapshot stays open until rendering reads finish, independently of response
consumption. The publisher deploys the renderer before the database and entry.

For declared computations, [[../bundle/edge-compute.ts|the build]] also emits
`compute/queries/` and `compute/execution/`; an app with [[admin|Admin]] gets
`compute/queries/` too, named by `src/queries.json`. These private Workers have no public
routes: the Query Durable Object runs statically packaged DuckDB, and the
Compute Durable Object runs the admitted computation in a static SES cage with
the same numerical WASM modules. Their content-derived names bind a release to
its execution contract. The publisher deploys Query, then Compute, before the
renderer, database and app entry that use them. The database object retains
captures, retries and publication receipts. A separate `ComputeCoordinator` object
owns the computation alarm and dispatch; companion execution owns only scratch
state. The database object's alarm continues to serve schedules and drains even
when a computation is slow or exhausted. See [the computation contract](https://github.com/bonisoft3/mecha/blob/v0.78.0/docs/compute.md#cloudflare-snapshot-execution).

A new deployment can opt into `--ssr-database separate`: it writes
`database.jsonc` for `<app>-database` with compressed 128 KiB filesystem blocks,
and deploys renderer, database, then entry. That namespace starts empty; this
option is not an in-place migration of an existing app. The resumable import
verifies checksums and uses gzip transport. Do not switch database modes on a
live deployment without migrating its current data and controlling the cutover.

The Worker declares `exports.Cluster` with SQLite storage. Cloudflare reconciles
that declaration with the existing namespace; legacy migration tags are not
carried forward. Existing data stays in place. The switch from legacy migrations
to exports is one-way for subsequent deployments.

`capabilities.raster: true` adds Omnishell's single-seat Chromium rasterizer (`server/raster.ts`). On Compose it emits the `raster` service (`#DefaultCluster`); on Cloudflare it requires `meta.cloudflare.workersPaid: true` and binds a `Raster` Container Durable Object (`RASTER`, no egress) on the cluster Worker (`bundle/edge-raster.ts`).

Speculative document requests use cached HTML without starting or refreshing a
render. A cache miss returns `204` with `no-store`. Actual navigation may render
or revalidate stale HTML under public RLS without guest login. Language
negotiation matches the browser, and the response varies on `Accept-Language`.
See [omnishell/docs/native-worker-ssr](https://github.com/bonisoft3/omnishell/blob/v0.78.0/docs/native-worker-ssr.md) for the freshness and isolation
contract. Authentication and derivation support remain the edge target's.

The integrated deployment has been exercised on Paid; Free enforcement,
including the documented per-object storage limit discrepancy, requires
verification on a Free account before claiming a free deployment.

Two kinds of seeded file, by who refers to them. `capabilities.seedAssets` (a manifest
of `{file, sha256}` and the public origin they come from) is part of the app, read by
its code: the release ships it as static files under `public/seed-assets/`, each fetched
from the origin and refused unless it hashes to its sha256
([`edge-blobs.ts`](../bundle/edge-blobs.ts)), and `_headers` marks `/seed-assets/*`
immutable. `capabilities.seedBlobs` (a directory in the app) is part of the data, what
a row names: each file, named by its sha256, goes to blob storage at `seed/<file>`, by
the publish here and by a one-shot `seed-blobs` target in a cluster, and is then an
object like any other. Pages has no blob storage, and inlines them
([pages](#pages)). An effect's answered bytes are written at run time to the same
bucket ([the airlock's blobs](https://github.com/bonisoft3/mecha/blob/v0.78.0/services/airlock/README.md#a-handler)).
A session's upload is a claim first, `POST /blob-claim/<key>`, and then `PUT
/blobs/mecha-objects/<key>`, as behind the container's door; the plane's budget of claims is
what bounds guests, whose ids are free. A bridge naming `cloudflare` runs as a
Cloudflare Container of the airlock's dispatcher Worker, built from its Dockerfile
by the publish, which therefore needs Docker; one not naming it has its effects
settle failed without a call ([targets](container-bridges.md#targets)).
An app with effects runs them in a second Worker, `<object script>-airlock`, the
consumer of a queue of the same name that the script holding the object produces
to ([edge-dispatcher.ts](../bundle/edge-dispatcher.ts), mecha-edge's
[effects](https://github.com/bonisoft3/mecha/blob/v0.78.0/packages/mecha-edge/README.md#effects)): the
object never waits on an effect's network. The publish creates the queue when it
is missing and deploys the dispatcher after the object's script, which its
binding names. Both Workers embed the app's `config.json` and run as the
deployment their `PRONTO_DEPLOYMENT` var names: the object settles an effect
its section does not reach failed "not deployed" without a dispatch, and the
dispatcher calls each run's sink as the section names it, a reference such as
`${ACQUIRER_ORIGIN}` read from its environment at the run
([mecha-edge's effects](https://github.com/bonisoft3/mecha/blob/v0.78.0/packages/mecha-edge/README.md#effects)).
The dispatcher alone holds the secrets of the effects its deployment reaches,
the variables their sinks' references require, and the keys their AI
providers need (`GEMINI_API_KEY` for Google, `OPENAI_API_KEY` for OpenAI):
each is set from the publish's environment, or must already be the deployed
dispatcher's, or the publish is refused.

The release also contains PGlite for workerd in `pglite/`, baked from mecha's pinned sources
([pglite-workerd](https://github.com/bonisoft3/mecha/blob/v0.78.0/packages/pglite-workerd/README.md));
the data directory in `pgdata/`; and a Worker in `src/index.ts` exporting
[mecha's edge cluster](https://github.com/bonisoft3/mecha/blob/v0.78.0/packages/mecha-edge/README.md)
as its one Durable Object, over the shell's tables. `publish` runs
[`publish-edge.ts`](../bundle/publish-edge.ts): `wrangler deploy` at the
version pglite-workerd's `mise.toml` pins, with `JWT_SECRET` (once) and the
account as `CLOUDFLARE_ACCOUNT_ID` in the same version, then the data directory
loaded into the object as the operator's own `wrangler login`, which the Worker
admits for the account's administrators
([decision](https://github.com/bonisoft3/mecha/blob/v0.78.0/docs/decisions/2026-12-01-cloudflare-operator-imports.md)). The first cluster deployment provisions `JWT_SECRET` in Cloudflare,
using an explicit environment value or generating one. Subsequent deployments
verify the stored secret and leave it unchanged, even if the environment has an
older key. Local signing-key files are not read or written. An existing Worker
missing its signing key fails rather than replacing active sessions' authority.
Cluster deployments require a Cloudflare account so the publisher can inspect
existing deployments and secrets. The target keeps the compose stack's shape, one Cloudflare piece per
service, and nothing runs while no one uses the app:

| compose service | at the edge | sleeps | |
|---|---|---|---|
| caddy | the Worker: static files, `/crud`, `/auth`, `/electric`, settled reads from the Cache API | per request | built |
| database, crud, electric, auth | one Durable Object running mecha's edge cluster on PGlite, its data directory in the object's SQLite | when idle | built, guests only |
| conduit, mesh-events | for drains, a trigger per table and the object's dispatcher; for streams, an outbox table and a Cloudflare Queue | with the object | drains built, streams designed |
| compute | private Query and Compute Workers, each with a Durable Object; a separate coordinator object dispatches through service bindings | when idle | built, snapshot mode |
| transform | stream mapping through a Queue consumer | between batches | designed |
| ticker, clock | the object's alarm, and a Cron Trigger poking it | between occurrences | built |
| render | browser rendering, or a separate native M-SSR Worker | per request | built |

```
browser ──/crud──▶ app Worker ──▶ database object (PGlite, receipts)
   ▲                  │                          │ capture / publication RPC
   │               Cache API                     ▼
   │                                    Coordinator DO ──▶ Compute Worker/DO ──▶ Query Worker/DO (DuckDB)
   │                                        static SES + WASM ◀── query results
   │                                             │ complete sink rows
   └──── shape requests ◀── database publication ◀┘
```

What fixes its shape, as built:

- **An isolate has no fork, threads or sockets, and 128 MB.** PGlite runs
  there; Postgres needs all four. Its data directory lives page by page in the
  object's SQLite, read when Postgres asks for it, so the database is bounded
  by the object's storage, not its memory. Stock PGlite does not load in
  workerd — it misdetects its environment, asks for 128 MiB at instantiation,
  compiles WebAssembly at runtime for plpgsql and its callbacks, and re-arms an
  idle timer every 10 s that keeps the object awake — so the target ships a
  PGlite built without those, with ICU's root collation set.
- **The data directory is built off the object**, since `initdb` cannot run
  in it: [`pgdata.ts`](../bundle/pgdata.ts) applies `rls.sql`, the
  migrations and, for a program with streams or computations, the rows
  `derived.ts` wrote (as for `pages`) with npm's PGlite, the same Postgres the
  object runs. Where the program declares schedules it also applies mecha's
  `schedule` table, the container image's 800 step, before the 801 seed.
  `--from=<dir>` starts it from a directory built elsewhere
  instead, an archive restored from its database with the ledger of what that
  database applied
  ([`restore.ts`](https://github.com/bonisoft3/mecha/blob/v0.78.0/packages/pglite-workerd/restore.ts)),
  applies the release's scripts the ledger lacks as a publish applies them to
  a kept directory (below), and skips the derivation.
- **Loading is once, and a later release migrates.** The object opens only
  a directory whose load verified every chunk; a load resumes where it
  stopped and leaves a complete directory alone, so a later release changes
  the Worker and the page and never the data, unless `--reset` replaces it.
  A directory left alone is handed the release's migrations
  (`migrations.json`: the shell's files, then the cluster's pgroll set, in
  the order a directory applies them), and the object applies the ones its
  ledger lacks, in that order, and starts over on the new schema. The ledger
  is the docker appliance's `_pronto_migrations`, with each script's digest
  beside its name: a directory records what it applied when it was built (a
  fresh one applies the pgroll set after its files, as a fresh volume's
  migrate step does), an archive what its database applied, a script the
  ledger lacks is applied where the release orders it, a seed never, and a
  recorded script whose text the release changed is refused by name — a live
  schema moves only by a pgroll migration ([schema change
  admission](schema-change-admission.md#what-a-live-directory-carries)),
  never by the entity file a directory already ran. A directory built before
  the ledger existed is refused too. A definitive refusal is reported before the
  publisher attempts to restore each Worker's previous version, using the
  prepared retained-assets entry when `--previous-archive` was supplied. Durable Object
  schema migrations can prevent rollback; every failure remains visible and
  the publisher still attempts the other Workers. A lost response or HTTP
  500/502/503/504 can follow a committed migration and object restart: the
  publisher waits for the object to settle and resends the same scripts, up to
  three attempts. Exhausting those attempts fails the publish and retains the
  deployed Workers because the migration may have committed. `--reset` loads a
  directory built for this release.
- **One object, every user behind one writer.** PGlite is one connection.
  [`createRestHandler`](https://github.com/bonisoft3/mecha/blob/v0.78.0/packages/postgrest-js/src/rest-handler.ts)
  opens each request with a transaction-local role, `app.scopes` and
  `request.jwt.claims`, so a shared connection never leaks a subject, and row
  policy is Postgres's own here as on a single machine. Guests only:
  `/auth/guest` mints the credentials; passkeys and providers wait for mecha's
  auth service to run in the Worker.
- **Sync holds requests open.** A tab's live shape request waits on the
  object, which keeps the object awake while a tab is open; that is the price
  of the simplest path, and a poke on a hibernating WebSocket is the cheaper
  later step. The shape log lives in the isolate, so a new object sends every
  client back to a snapshot.
- **Settled reads are the colo's.** A shape response that is not live is a
  prefix of its log, so the Worker answers it again from the Cache API, keyed
  by the object's epoch; a public table's chunks are every guest's.
- **The drains run in the object**, called as their tables change and once
  after every boot that serves, a failed one's retry at the alarm
  ([the edge cluster](https://github.com/bonisoft3/mecha/blob/v0.78.0/packages/mecha-edge/README.md#drains)).
  A drain's writes reach a guest's cached `/crud` read once its 5 seconds pass,
  and a cached render once its minute does, as every write the object makes
  itself; the shape stream carries them at once.
- **Snapshot computations run after invalidation.** The database captures all
  declared source tables consistently, retains that input across retries and
  dispatches through a private service binding. Publication checks the exact
  computation version and claim and commits sink changes with its receipt.
  Query, pure execution and PGlite use separate Worker isolates. This path
  requires no Container and does not implement incremental relational state;
  bloblang streams remain a separate, unbuilt edge path.
- **Capacity is per isolate.** Each has 128 MB for JavaScript and WASM. A
  seeded demo does not establish that a full archive's captures, joins or global
  numerical jobs fit. The current
  [Worker upload limit](https://developers.cloudflare.com/workers/platform/limits/#worker-size)
  is 64 MiB uncompressed on both Free and Paid, with no compressed-size limit;
  the former 3/10 MB comparison is obsolete. Account quotas, CPU time and
  archive storage still determine which plan and workload are viable.
- **The clock is two, and sleeps.** The object's alarm stands at the next
  instant any schedule owes a runnable tick and sweeps as mecha's ticker
  does; a Cron Trigger (`triggers.crons`, written where the program declares
  an unsuspended cron schedule, a machine that arms a deadline, an effect or a
  hatch, and the clock is not disabled) pokes the object hourly from outside it,
  re-arming an alarm the platform dropped, recording the occurrences a lost span
  left behind, calling each [[edge-hatches|hatch's]] sweep and checkpointing, which
  nothing else does here; a publish pokes once, and sweeps nothing.
  Each wake of the object is a request and a boot, so the alarm, not the
  trigger, is the resolution: an app with a daily schedule idles inside the
  Free plan's day (100,000 requests, 13,000 GB-s of object duration, five Cron
  Triggers an account), where a minutely trigger would hold the object awake
  for a fifth of it. A tick wakes the drains that name its table.

As designed and [not built](../PENDING.md#release-targets):

- **The change path is an outbox.** There is no WAL reader in the object, so
  the statements fenced `-- tier: container` stay skipped and the triggers
  that fill the outbox run instead; the object sends the outbox to the Queue
  after each commit. A Queue delivers at least once, unordered, with retries,
  backoff and a dead-letter queue of its own, so every stream must be an
  idempotent keyed upsert. A long write holds every read behind it, so
  derivations write back in batches of hundreds of rows, and the object
  checkpoints after a burst, since every wake replays what the WAL holds.

Measured with GolAberto's full archive deployed (2026-10-10, 11): 7.1 GB in
the object's SQLite, loaded at 10.2 MiB/s and verified in the object in 70 s;
a guest's first request reaching an evicted object in about 2 s, a warm one in
0.25 s; object CPU per request 1–3 ms at the median, under 0.8 s at the
largest; no memory or CPU kill.

These archive measurements cover serving stored rows, not recomputing the full
history. Edge compute now executes bounded DuckDB snapshots and the unchanged
numerical algorithm. Native RisingWave retains its incremental relations and
partitioned capture contract; the edge release does not lower those relations
to an incremental object engine. Large global work must be measured against the
isolate budget before adoption; splitting execution into Workers does not make
one oversized numerical job fit.

An app's machines step in the object: the migration declares each step over
an engine the tier supplies, and the object's is PGlite for workerd's host
import, handed the machines `edge.ts` renders from the app's rules
([the edge cluster](https://github.com/bonisoft3/mecha/blob/v0.78.0/packages/mecha-edge/README.md#machines)).
A deadline a machine arms and a cron schedule the program declares are the
object's alarm, swept as the ticker sweeps them
([the clock](https://github.com/bonisoft3/mecha/blob/v0.78.0/packages/mecha-edge/README.md#the-clock)).
For a frozen archive, `code.meta.edgeClock: "disabled"` emits `--clock disabled`:
the object preserves schedule rows but runs no schedule ticks, and no schedule
Cron Trigger is written. Drain retry and computation deadlines still arm the
durable alarm. The default, `"ticker"`, runs the schedules too.


## Keys

Where a key lives follows what it can spend:

| Tier | Keys | Where |
| --- | --- | --- |
| Dev | Simulators' fakes | Plain, inline in the program's CUE |
| Sandbox | Providers' test accounts | SOPS-encrypted in the file a deployment's `secrets` names, decrypted into its release's environment alone ([release and verify rules](#release-and-verify-rules)) |
| Production | Real accounts | Only the target cloud's own secret service: on Cloudflare, Worker secrets. Never in the repo, SOPS or GitHub secrets, and never through a publisher's environment |

A hatch declares production keys in [`edge.secrets`](edge-hatches.md); a deploy
credential such as `CLOUDFLARE_API_TOKEN` is the release's own, not the app's.

## docker

`sayt release@docker` packages the container tier into a single-container
appliance image running under process-compose: PostgreSQL 18, PostgREST (`crud`),
Caddy as reverse proxy and static asset server, Deno running the app's `auth`
service (the auth plane, on wherever the data plane is, since writes and private
reads hold the session it mints), and, when the program declares
them, the program's forward migrations, the airlock with its daprd, the change
feed, RisingWave with `compute`, and the ticker with its clock.

What fixes its shape:

- **Single self-contained image.** The appliance builds on `core.nubox`
  (Debian slim with the lazybox toolbelt, Nushell, and GNU utilities),
  adding PostgreSQL 18 from PGDG with ICU collations (`--locale-provider=icu --icu-locale=und`),
  `setpriv`, PostgREST, Caddy and `process-compose`. PGDG ships neither pg_ivm, which
  the cluster preloads, nor the `plv8` language the database's Jessie names:
  mecha's `extensions` image builds both once, against PGDG's
  `postgresql-server-dev-18`, the major the appliance's server installs
  (mecha's `#AppliancePostgres`), from the recipe and pins its database image
  uses (pljs, QuickJS's PL/JavaScript, as `plv8`; and pg_ivm), and every app's
  appliance takes only their libraries and extension files. Outside the monorepo
  the release refuses until a mecha release publishes that image. With the auth
  plane, the Deno binary and cached `/deno-dir` are copied into the image and
  run alongside the other services.
- **Declared SSR runs in the appliance.** The renderer uses its pinned Deno
  binary and dependency cache, the `served-release` entry document, and the
  same prepared asset tree Caddy serves. One native `deno serve --parallel`
  instance sizes its worker pool from the available CPUs; release configuration
  neither sets nor exposes `DENO_JOBS`. Each worker admits four active documents
  (`RENDER_CONCURRENCY`) within its 64-job active/waiting bound (`RENDER_QUEUE`).
  Stores and document caches are per worker. Its internal reads go through Caddy
  at the configured `PORT`; the public `ORIGIN` remains separate. Streaming
  and buffered SWR use the ordinary renderer protocol; documents reading
  `server`-durability data remain `no-store`, including buffered responses.
  Apps without an SSR
  target package no renderer. Preparation is shared with other targets through
  [the preparation CLI](https://github.com/bonisoft3/omnishell/blob/v0.78.0/docs/release-preparation-cli.md).
- **A server out of restarts ends the appliance.** Each process that restarts
  on failure keeps the base file's cap and, in the appliance's overlay, ends
  process-compose once it gives up, so the container exits non-zero for
  whatever supervises it. A local launch and integrate keep the base file.
- **Durable PostgreSQL writes.** The appliance enables `fsync`,
  `synchronous_commit`, and `full_page_writes`, overriding the development
  cluster settings. Mount `PGDATA` on persistent storage.
- **Effects run as the compose stack runs them.** A program that declares
  effects gets the airlock and its daprd with one binding per effect in
  `/.bayt/process-compose.appliance.yaml`. The worker starts once the database
  and its daprd are ready. The appliance packages
  the compose services' own image contents: the airlock's Deno, cache, handlers,
  manifest and `config.json`; the daprd binary and its bindings-only config.
  The appliance runs as the docker deployment `PRONTO_DEPLOYMENT` names:
  `release@<deployment>` builds the image for it, and a start may name
  another, which is promotion; it refuses to start unnamed or as a deployment
  on another target: its daprd's endpoints
  are rendered from that deployment's section at its start, a bridge it runs
  at its appliance port, so a release reaches the sinks its tier says, never
  the dev deployment's stand-ins. Initdb installs Graphile, the ledger and the job-key
  function at the program's numbered steps. For a retained database, see
  [Mecha's schema and upgrade requirements](https://github.com/bonisoft3/mecha/blob/v0.78.0/docs/schema.md). Delivery is the
  airlock's: at-least-once, counted when a run starts, recovered from the ledger
  after a crash (the process restarts on failure).
- **Forward migrations run as the migrate service runs them.** The appliance
  takes pgroll, `migrate.sh` and the program's pgroll set from the migrate image,
  and process-compose's own `migrate` applies them after the database starts and
  before crud, the change feed and the airlock, recording them in pgroll's ledger,
  so a restart applies only what that ledger lacks.
- **The change feed runs as compose runs it.** A program with drains or pipelines
  runs Conduit off the logical slot, the bus on daprd over Redis, and Redpanda
  Connect running the pipelines and the drains' streams: process-compose's own
  processes, given the compose images' binaries (daprd, Conduit and its HTTP
  connector, Redpanda Connect), Leap's Redis (Redis's image links musl), and mecha's
  files where `MECHA_MESH_DIR` and `MECHA_TRANSFORM_DIR` name them. Delivery is the
  stack's: at-least-once, a change made while a process is down held by the slot.
  The appliance refuses to start without a secret an effect declares, as compose
  does.
- **Blobs run on `rclone-s3` and `imgproxy`.** When `capabilities.blobs` is
  set, the appliance bundles `rclone` from the `rclone-s3` image and `imgproxy`
  (with its bundled libraries, fonts, and MIME database) from the `imgproxy`
  image, matching compose and k8s. Caddy routes `/blobs/*` to `127.0.0.1:3900`
  and `/img/*` to `127.0.0.1:8081`, and the airlock (when effects are enabled)
  uses `BLOB_URL=/img/insecure/plain/s3://mecha-objects/` via its daprd's
  `BLOBS_S3_URL=http://127.0.0.1:3900` (`blobs.ts` still sends non-image types
  such as PDFs to `/blobs/mecha-objects/`). If `PRONTO_BLOBS_GCS_BUCKET` or
  `RCLONE_CONFIG_BLOBS_UPSTREAMS` is set, `rclone-s3` serves a `combine` remote
  (`blobs:`) backed by GCS (defaulting
  `mecha-objects=gcs:${PRONTO_BLOBS_GCS_BUCKET}`); otherwise it serves local
  disk at `PRONTO_BLOBS_DIR` (default `/var/lib/blobs`). When `PGHOST` is set
  with blobs enabled, startup refuses unless one of `PRONTO_BLOBS_GCS_BUCKET`,
  `RCLONE_CONFIG_BLOBS_UPSTREAMS`, or `PRONTO_BLOBS_DIR` is set. When
  `capabilities.seedBlobs` is declared, the image packages the seed files at
  `/seed-blobs/` and runs a one-shot `seed-blobs` loader against `rclone-s3`
  before Caddy starts.
- **Computations run on RisingWave.** Computations run with the compute service
  and RisingWave streaming PostgreSQL CDC; DuckDB snapshots are used only on
  `pages` and `cloudflare`.
- **Schedules and timers are swept by mecha's ticker.** A program that declares
  either runs the ticker and a clock poking it every `POKE_INTERVAL_SECONDS`
  (default 60), the cadence compose's clock keeps, with the same `SERVICE_JWT`
  default crud's development secret verifies; set both together in production.
- **A bridge runs as a process.** A bridge whose `targets` include `docker`
  declares an `appliance` form: the files copied from its real container's image
  and the command that serves its port on localhost
  ([container bridges](container-bridges.md#docker)). The airlock settles a
  bridge not on `docker` failed and not deployed there.
- **No AI gateway.** tsbifrost is no process of the appliance yet, so a program
  whose effects reach it is refused at release, its build failing with
  "release@docker does not yet run the AI gateway".
- **One address, no network walls.** The compose stack keeps the airlock's daprd
  and each bridge on networks of their own; inside one container every process
  shares the loopback and the container's egress. Deno's `--allow-net` still
  bounds the airlock to the database, its daprd and its health port, and the
  daprd's bindings-only API still offers only declared bindings, but a bridge's
  process reaches whatever the container may, so its own destination policy and
  the release environment's egress rules carry that boundary.
- **Loopback networking.** Internal services communicate over loopback.
  `appliance-entrypoint.sh` appends `127.0.0.1 crud database auth` to
  `/etc/hosts` before launching `process-compose`, with `airlock`, `airlock-mesh`
  and each docker bridge's container name when the program has effects,
  `risingwave` when it has computations, and `ticker` when it has schedules or
  timers (the change feed's processes dial `127.0.0.1`), so internal HTTP
  and database references resolve without external DNS service discovery.
- **Idempotent schema upgrades on an existing volume.** `docker-entrypoint.sh`
  initializes a fresh `PGDATA` database or inspects the existing one. A dedicated
  ledger table, `_pronto_migrations`, records applied migration scripts. On the
  volume an earlier container left, pending migrations run in order while seed
  scripts are skipped.
- **Startup isolation.** `pg_ctl` runs with `listen_addresses=''` during initial
  setup and migration runs, ensuring Postgres is only reachable over its Unix
  domain socket until all migrations finish. External clients and readiness
  probes see Postgres only once the final `postgres` daemon binds network
  interfaces.
- **Electric sync.** The appliance runs the patched Electric release against
  PostgreSQL. Caddy forwards authorized `/electric/*` GET requests over HTTP/2
  (`h2c` on loopback), so large subset predicates do not hit the HTTP/1 request-line
  limit. The shape authorization gate still validates every parameter. Electric
  stores its shape state under `PGDATA/electric`, on the database volume.
- **Persistence and updates.** The image declares no built-in volumes; every
  data directory defaults to the container's writable layer unless the operator
  opts in with Docker-managed named volumes (`-v <name>:/var/lib/pgsql/data` and,
  when the program declares computations, `-v <name>:/var/lib/duckstream`, and
  when it declares drains, pipelines or computations, `-v <name>:/var/lib/redis`,
  and when it declares `meta.events`, `-v <name>:/var/lib/lake`, never bind
  mounts). In production, mount `PGDATA`, `COMPUTE_STATE_DIR` and
  `/var/lib/redis`, where the change bus logs every write before it replies, on
  named volumes: an update stops the running container and starts the new image
  on the same volumes, applying pending migrations and reattaching RisingWave to
  its persisted Hummock state and PostgreSQL replication slots without cold
  re-snapshotting unchanged computations. `/var/lib/lake` and `PGDATA` go
  together, both on named volumes or neither: the lake's catalog is the `lake`
  database in `PGDATA` and names the Parquet files under `/var/lib/lake`, and
  the lake writer refuses to start when a file the catalog names is missing.
- **External PostgreSQL (`PGHOST`).** When `PGHOST` is set, the appliance
  skips starting its in-container PostgreSQL server and skips mapping
  `database` to `127.0.0.1` in `/etc/hosts`, pointing every database consumer
  (`crud`, `electric`, `auth`, `airlock`, `timer-check`,
  `migrate`, `conduit`, `compute`, and `lake`) at the external instance.
  `PGHOST` accepts either a TCP host (such as `127.0.0.1` behind a Cloud SQL
  Auth Proxy sidecar) or a Unix socket directory (such as
  `/cloudsql/<project>:<region>:<instance>`), though **Electric requires TCP**
  and refuses a Unix socket `PGHOST` at startup (run with a TCP proxy sidecar
  when using Cloud SQL). Schema initialization (`appliance-external-initdb.sh`)
  supports managed non-superuser owner roles (`BYPASSRLS` on `PGUSER`, and
  where the app runs the change feed, which reads the WAL as `PGUSER`,
  `REPLICATION` too; on Amazon RDS and Aurora, which give replication by
  `rds_replication` alone, initdb refuses an owner outside that role and names
  the grant; `SET` grants on token
  roles, `REPLICATION` on `electric`, while keeping
  `authenticator` `NOBYPASSRLS`) and re-runs idempotent definitions on start
  after first bootstrap. To run initial schema setup in a separate one-shot
  Job (for example over a Unix socket mount), run the image with entrypoint
  `/usr/local/bin/appliance-initdb.sh` and start the serving container with
  `PRONTO_INITDB=skip`.
- **Single instance (`max-instances: 1`).** Run at most one appliance
  container per database: Electric owns a single replication slot and local
  shape cache, and the in-container ticker, airlock, and change-feed workers
  assume a single active instance.
- **Configuration knobs.**
  - `PGHOST`, `PGPORT` (default `5432`), `PGDATABASE` (default `postgres`), `PGUSER` (default `postgres`), `PGPASSWORD` (or `POSTGRES_PASSWORD`), `AUTHENTICATOR_PASSWORD`, `ELECTRIC_PASSWORD`, `PGSSLMODE` (default `disable`), `ELECTRIC_STORAGE_DIR` (default `/tmp/electric` when `PGHOST` is set), `PRONTO_INITDB` (set to `skip` in serving containers when initialization runs via `/usr/local/bin/appliance-initdb.sh`): external PostgreSQL connection and non-superuser initialization controls.
  - `COMPUTE_STATE_DIR`: computation state directory (default `/var/lib/duckstream`), storing RisingWave single-node state under `${COMPUTE_STATE_DIR}/risingwave`. Mount a named volume there in production alongside `PGDATA` so unchanged computations reattach across restarts; when unmounted or when a computation's version or SQL changes, RisingWave reconstructs that computation from PostgreSQL on startup.
  - `RISINGWAVE_MEMORY_BYTES` and `RISINGWAVE_PARALLELISM`: optional RisingWave memory budget and compute-node parallelism overrides when unset defaults do not match the host container.
  - `CADDY_DATA_HOME`: Caddy data directory (default `/var/lib/caddy`). Optionally mount a named volume there to retain ACME certificates across container replacement.
  - `PGDATA`: path to PostgreSQL database directory for an opt-in named volume (default `/var/lib/pgsql/data`).
  - `/var/lib/lake`: the lake writer's Parquet files (`LAKE_DATA`, fixed), for a program declaring `meta.events`. Mount a named volume there whenever `PGDATA` has one, and never without it: the catalog in `PGDATA` names these files, and a writer whose catalog names files that are gone refuses to start.
  - `PORT`: external HTTP ingress port served by Caddy (default `8080`).
  - `ORIGIN`: public base URL of the service (default `http://localhost:8080`).
  - `WEBAUTHN_RP_ID` and `WEBAUTHN_ORIGIN`: WebAuthn relying party identity and origin; automatically inferred from `ORIGIN` when unset.
  - `PGRST_JWKS` and `TRUSTED_AUDIENCE`: for a program declaring token roles, the key set crud verifies by, which `trusted-keys.ts` composes from `PGRST_JWT_SECRET` and a trusted issuer's public keys, and crud's audience, `<ORIGIN>/crud` when unset ([identity](identity.md#token-roles-and-trusted-issuers)).
- **Image tagging and publication.** Distribution tasks derive the OCI image tag
  by stripping any path prefix from a prefixed release tag (`$tag | path basename`),
  defaulting publication to `ghcr.io/bonisoft3/<app>:<tag>` or the registry
  configured via `${BAYT_DOCKER_REPOSITORY}` and `${BAYT_IMAGE_TAG}`.

## gcp

`sayt release@gcp` runs [`gcp/release.nu`](../gcp/release.nu) with gcloud
alone — the Cloud CLI installed on the machine, the one tool here the
toolchain does not pin ([pending](../PENDING.md#release-targets)) — against
the app's `release.cue`, which declares `GCP:
schema.#Release & {name, project, region, domain, ...}` and `gcpRelease:
schema.#Build & {release: GCP}` from [`gcp/schema`](../gcp/schema/gcp.cue).
Every resource is described before it is made, so a second release with
nothing changed pushes the same digests and rolls nothing.

A release goes behind its integration tests, run against a preview of what
it deploys rather than a stack on the machine releasing: `release.nu` first
releases the checkout as the preview `rc` ([Previews](#previews)), then runs
`verify@gcp` against it, and only when every driver passes releases the app,
with the very images tested: copied by digest from the previews' repository,
not built again. The preview is stopped whatever happened (its service, jobs
and clock), and its Cloud SQL instance stays for the next release, which
starts it on an empty database: making an instance is most of ten minutes.
One release at a time, then; `--preview rc --delete` removes it all. A failing driver, or a
preview that does not come up, stops the release there. `--preview`,
`--dry-run` and `--snapshot` deploy as asked, untested, and `--no-gate`
releases without the preview. A local stack (`sayt integrate`) is for
development and CI.

`sayt verify@gcp` ([`gcp/verify.nu`](../gcp/verify.nu)) runs the drivers of
`verify@<target>` against the release's address, or a preview's with
`--preview`: every service of the app's compose project that reads `APP_URL`,
built as integrate builds it and run as integrate runs it, with `APP_URL` at
the address the release configured the service for, the domain mapped to it or
else its own `run.app` address, and nothing else of the stack up, all at once.
They run in Cloud Build in the target's project, on 32 vCPUs, since a driver's browser
renders in software and a 2-CPU runner timed a 3D page out; a machine whose
network refuses `run.app` verifies all the same. A check that reads no
`APP_URL` drives the cluster itself, and stays with integrate.

The images are built in Cloud Build, not on the machine releasing, which needs
no Docker daemon: the release uploads the app's files as git sees them (never
`.certs/`, the certificate pair `sayt setup` issues for one machine), and a
build step runs the app's compose project through `docker buildx bake --push`,
as integrate builds it, for linux/amd64 and reproducibly. Every context of the
app's images is its own directory or an image by digest, so nothing else is
sent. The build runs as the project's default Cloud Build account, which the
release lets push to the repository and write its log; the release reads each
digest back from the registry and names it in the service and jobs.

Runtime and driver layers are cached in Artifact Registry. Unchanged app
sources reuse their previously built digests; the cache key includes file
contents, modes, symlink targets, the build recipe, and platform. Driver images
build while the preview deploys. Image copies start while tests run, under a
candidate tag; promotion waits for a passing verdict and verifies each digest.

Infrastructure setup is cached by its plan and release script. After changing
resources manually, set `PRONTO_SETUP=always` to reconcile them. Deleting a
preview also deletes its setup marker so recreating it provisions resources.

| compose | on GCP |
|---|---|
| database | Cloud SQL, PostgreSQL 18, `cloudsql.logical_decoding=on`; the app's database image builds the schema once as the Job `<app>-initdb`, over the socket Cloud Run mounts, and reapplies its re-runnable steps when the initialization set changes |
| migrate | where the app declares pgroll migrations, the same `<app>-initdb` job runs the cluster's migration runner after initdb, using a combined `schema` image; the former separate migration job is removed |
| caddy, crud, auth, electric | containers of one Cloud Run service sharing localhost, beside the Cloud SQL Auth Proxy, caddy its ingress; at most one instance, since electric is one, and none at rest |
| ticker | where the app runs one, one more container of the service, writing through crud with the service role's token (`<app>-service-jwt`, signed with the gateway's secret) |
| clock | the Cloud Scheduler job `<app>-clock`, POSTing the door's `/poke` at the service's run.app address each minute with that token and no retry, as compose's clock does: the service answers anyone, so Cloud Run has no OIDC token to check |
| electric's storage | the instance's own: a new instance rebuilds its shapes from Postgres |
| the stack's secrets | Secret Manager, generated once; the database URLs are composed from the passwords there, since Cloud Run expands no `$(VAR)` |

This is mecha's [bundled unit](https://github.com/bonisoft3/mecha/blob/v0.78.0/docs/deployment.md#the-bundled-unit)
applied to the door: the containers wake together, reach each other on
localhost, and need no invoker between them. The door dials each upstream at
its own `PRONTO_UPSTREAM_<SERVICE>`, which a gcp release sets to the
service's port there and a k8s release to its Dapr sidecar. Electric takes
3002, since crud holds compose's 3000.

What bit on a real instance:

- **Database sizing.** `GCP.sqlTier` applies to new and existing Cloud SQL
  instances. Changing it patches the existing instance on the next release;
  tier and database-flag changes share one patch and can restart the database.

- **Cloud SQL's `postgres` is no superuser.** It creates `anon`, `app_user`
  and `service` with admin over them but no `SET`, so PostgREST could not
  switch into `anon`; initdb grants them to it on every release. PostgREST
  logs in as mecha's `authenticator` role, whose password initdb sets from
  `<app>-authenticator-password`, as compose's does. It owns the tables
  mecha puts under `FORCE ROW LEVEL SECURITY` and the `SECURITY DEFINER`
  functions that write them, so without a superuser's bypass every
  mecha-machine write failed its policies; initdb gives it `BYPASSRLS`.
- It does grant `BYPASSRLS` and `REPLICATION` to a role it made, so electric's
  role is compose's.
- **Electric's storage cannot be a bucket.** Its shape metadata is SQLite,
  which a GCS bucket mounted over FUSE cannot lock, so a restarted instance
  failed to migrate it; mecha's GCP deployment predates that store.
- **One instance takes 1000 requests at once**, Cloud Run's most: at its
  default of 80, a page load's hatch files beside electric's held live
  requests met "Rate exceeded".
- **A schema initdb built is not rebuilt.** initdb runs once per database, and
  only pgroll's migrations reach one it built, with one exception: the steps
  emit.cue writes re-runnable run when their initialization set changes.
  `005_create_tables`
  creates a new entity's table and leaves every other alone; `006_policies`,
  `007_txid` and `008_publication` restate every policy, trigger and
  publication; `016_mecha_actors`, or where `state.steps` places it, found
  by its suffix, replaces the mecha machines' functions and triggers, so a changed guard, rule or port reaches games already in play,
  keeping their instances, and refuses a new protocol `version`, whose
  instances need a migration. The initdb jobs and the Docker appliance with an
  external database hash the names and contents of every file in
  `/docker-entrypoint-initdb.d`, plus the ordered generated-step replay list. If that set changes, the
  replay list runs in its existing order from the first step a change reaches: a step whose bytes or place in the list changed, or, for
  a file outside the list that is added, changed or removed, the first step sorting past it. Every step after
  that one runs too, since a later step may take back what an earlier one grants. The steps before it are
  skipped, and so is the whole list when nothing changed.
  This avoids their application-table locks on unchanged inputs, not locks
  taken by later migration or reconciliation steps.

  `_pronto_initdb.bundle` records the last successful set, and `_pronto_initdb.input` each of its files. The
  schema and both tables are restricted to the migration owner, and the two tables are registered
  in `mecha.rls_exempt` when the tenancy audit is installed. Other tables in
  that schema remain subject to auditing. The hash check, replay and ledger
  update share a session advisory lock. Another initializer waits up to
  60 seconds before failing with an explicit contention error. Each script
  retains its own transaction and table-lock timeouts. A failed replay does
  not advance the hash, though earlier scripts may have committed: the files'
  hashes are cleared before the first script runs, so a retry, or a return to
  the earlier release, replays from there again, if both releases keep file hashes. A pronto version that
  keeps only the set's (v1.62.1 and before) does not. When such a release fails halfway, or follows one that
  did, a step the failed release applied can stay: run `DROP SCHEMA _pronto_initdb CASCADE` before the next
  release, which then replays everything. This serializes generated replay, not whole
  deployments or fresh database initialization.

  Fresh initialization records the set after all initialization files succeed.
  Existing databases without a set hash must apply it once; installed bytes
  cannot be inferred safely. One with a set hash and no file hashes (built by
  an earlier version) records them if the set is the same, and applies the
  whole list if it is not. That first run and later changed inputs may need
  a maintenance window. Hashes describe inputs, not database drift: a manual
  database edit does not cause replay, and one to what a skipped step states
  stays until that step runs again. A table or view that an authored file makes
  gets `008_publication`'s grants only when that step runs again; before,
  almost any later release gave them.

  **A later file or step that stops undoing an earlier step does not bring back what it undid**, since the
  earlier step is skipped. If `008_publication` grants `anon` a table and `016_mecha_actors` revokes it, a
  release that takes that `REVOKE` out of `016_mecha_actors` leaves `anon` without the grant. The reverse
  leaves access more open: if a later one stops granting what an earlier step revokes, the grant stays. Both
  hold for an authored file and for a step of the list, and whether it is changed, removed, held as applied or
  put back after a failed release. Change the earlier step too, or run `DROP SCHEMA _pronto_initdb CASCADE`,
  after which the next release replays everything once.

  **A migration can leave a table more open than before.** pgroll's migrations run after this replay and are
  not in the hashed folder, so the replay does not see what one undoes. If it recreates a table or turns row
  security off, roles with a grant on the table read every row; if it drops a restrictive policy, they read
  the rows that policy held back. This lasts until `005_create_tables` or `006_policies` runs again.
  When any changed file replayed the whole list, almost any later release repaired it. Restate the row
  security, policies and grants in that migration, or run `DROP SCHEMA _pronto_initdb CASCADE`, after which
  the next release replays everything. Authored migrations must explicitly
  update dependent objects when changing a database function or schema;
  they must not rely on a later release replaying unchanged generated SQL.
  A column added to an existing entity is still
  pgroll's: `CREATE TABLE IF NOT EXISTS` keeps the table's shape. When an app's initdb set changes
  in ways none carries (a framework upgrade restating its own steps, say),
  raising `GCP.sqlGeneration` starts it on a new, empty instance
  (`<app>-db-<n>`); the earlier one keeps its data and its replication slot,
  untouched, until its owner deletes it.
- **Every schema job is followed by a fresh service revision**, even when its
  images and configuration are unchanged. PostgREST starts after migrations
  finish and its `/ready` startup probe checks the new schema cache. The
  release waits for that revision; it does not rely on a reload notification.
- **The smallest tier admits about 25 connections**, so the instance is raised
  to 50. Crud's pool is capped at 5; Electric defaults to 5 and can be set with
  `GCP.electric.pool`. Its CPU and memory use `GCP.electric.cpu` (millicpu)
  and `GCP.electric.memory`. Previews keep CPU active between requests and
  allow a longer replication timeout while tests open shapes. A probe reaches a
  container at the instance's address, so crud binds `*`.

The release refuses an app whose compose project runs anything else: the
change-feed unit, compute, blobs, images or render, and an airlock whose
deployment reaches anything but the AI gateway, since Cloud Run's has no
daprd. It runs as the gcp deployment `PRONTO_DEPLOYMENT` names, whose section
the airlock and the auth service read as the k8s release's do: the providers
are the section's, each one's client comes from compose under any
`GCP.auth.oidc` the app sets, and its client secret from Secret Manager by
`GCP.auth.oidcSecrets`. With `domain` set, the
release maps it onto the service and prints the DNS records it needs; each of
`aliases` (www, say) is mapped too, and the door sends it on to the domain
(`PRONTO_ALIASES`), since a passkey's relying party is the domain alone. A
domain is verified once by its owner (Search Console) before Google routes it.

`GCP.sidecars` adds containers of the app's own beside the cluster's: each
names a service of the app's compose project (a plugin's collector, such as
pronto-perf's `perf-collector`), which the release builds and pushes as it does
the cluster's images and runs in the same instance, on a port none of the
cluster's holds. The door dials it at `PRONTO_UPSTREAM_<NAME>`, without waiting
on it: a collector down is no outage. One with `metrics: port` exports
Prometheus metrics, and Google's Managed Service for Prometheus collector for
Cloud Run runs beside it, scraping that port on loopback from a `RunMonitoring`
config the release keeps in the secret `<name>-gmp-config`; the release enables
Monitoring and gives the service's account `roles/monitoring.metricWriter`. The
series keep their names, so the app's PromQL rules and dashboards read them in
Cloud Monitoring (or a Grafana over its Prometheus API). A preview runs its
sidecars and scrapes nothing.

A sidecar runs with the environment compose gives its service, as the ticker
does, so one that talks to the cluster (a plugin's service writing through the
REST gateway) needs nothing more in `release.cue`. In the instance a peer
compose names is the port that container holds there: `http://crud:3000` is
`http://127.0.0.1:3000`, `electric:3000` is `127.0.0.1:3002`, and another
sidecar is its own port (the plan's `loopback`). A key naming one of the
cluster's secrets (`SERVICE_JWT`, `PGRST_JWT_SECRET`, …) is mounted from Secret
Manager, never compose's development value, and `ORIGIN` is where readers are.
`sidecars: <name>: env` adds to what compose gives.

```cue
GCP: schema.#Release & {
	sidecars: "perf-collector": {port: 8687, metrics: port: 9599}
	// A plugin's service writing through the gateway, as the service.
	sidecars: billing: {port: 8688, cpu: 100}
}
```

Cloud Run runs at most 10 containers in a revision, and the cluster holds up to
six of them (caddy, crud, auth, electric, the Auth Proxy and the ticker), so
the release refuses a service of more. A sidecar given
`apart: {}` runs as a Cloud Run service of its own, `<service>-<name>`, in
place of a container of the cluster's instance: one container taking the
service's requests at its port, beside Managed Prometheus's collector where it
exports metrics (its config the secret `<name>-<sidecar>-gmp-config`). The
release applies it after the cluster's service, public as the door is, and a
preview's goes with the preview. The door dials it at its run.app address over
TLS, so the app's route to it sets the Host that address answers to (`header_up
Host {upstream_hostport}`). Outside the instance, the cluster is reached through
the door: compose's `http://crud:3000` is `https://<the service's run.app
address>/crud`, another sidecar apart is its own address, and nothing else of
the cluster's is reachable (the plan's `peers`). It scales on its own
requests, none at rest; one that serves none, a worker polling the gateway,
keeps `apart: minScale` instances, its CPU unthrottled between requests.

```cue
GCP: schema.#Release & {
	// Behind the door's /perf, its own service and collector.
	sidecars: "perf-collector": {port: 8687, metrics: port: 9599, apart: {}}
	// A worker, which nothing calls: one instance kept.
	sidecars: analyst: {port: 8689, apart: minScale: 1}
}
```

A sidecar's `memory` is its container's (`"4Gi"`), as Cloud Run spells it;
absent, Cloud Run's default. `alwaysOn: true` keeps the instance's CPU
unthrottled between requests, for a sidecar inside it whose work runs while
nobody is asking.

An app that acts for its owner alone sets `iap: true`: Identity-Aware Proxy
stands in front of the service, the release grants `roles/run.invoker` to IAP's
service agent instead of `allUsers`, and only the people the project's owner
admits reach it, once, outside any release:

```sh
gcloud iap web add-iam-policy-binding --resource-type cloud-run --service <service> \
  --region <region> --project <project> --member user:<email> --role roles/iap.httpsResourceAccessor
```

A preview has no proxy, so the gate's drivers reach it; it holds nothing of the
release's.

A provider is refused at release in two cases that a program's development
settings produce. One whose issuer or internal address is a developer's machine
(`localhost`, `127.0.0.1`, `[::1]`, `host.docker.internal`), as the program's
defaults for a broker on that machine are, would send every reader to their own.
One the program offers that production does not serve leaves the terminal's
way in answering 404. `GCP.auth.oidc` gives the provider its production
settings: a broker the operator runs, or the provider's own issuer with a
client registered for the domain.

### Previews

`sayt release@gcp --preview=pr-32` releases a pull request's own copy of the
app beside the released one, and `sayt release@gcp --preview=pr-32 --delete`
removes it when the pull request closes. A preview is the release's whole
stack, not a stand-in for it: its own Cloud Run service (`<service>-pr-32`),
Cloud SQL instance (`<name>-pr-32-db`), initdb and migrate jobs, and secrets,
so it builds its schema and carries its migrations exactly as the release
does. Each thing two copies could not share is its own: the `postgres` and
`electric` passwords are the instance's, and electric's replication slot is
named alike in every database. It answers at its run.app address alone, with
no domain or alias mapped, so a passkey made there belongs to the preview.
Its images are tagged for it in the repository it releases to; the service
names them by digest, as the release's does.

What fixes its shape:

- **An instance each.** A first release of a preview waits several minutes
  for Cloud SQL; later pushes reuse it. The smallest tier costs cents a day,
  and `--delete` removes it.
- **A project of its own.** A preview runs a pull request's code, deployed by
  whatever the pull request's workflow signs in as. With `previewProject` set
  on the release, every preview lives there: its service, instance, jobs,
  secrets, images and account. The deployer holds roles there alone and none
  in the released app's project, so a pull request cannot reach the release.
  Conditions on resource names cannot give the same: Cloud Run does not
  recognize `resource.name` in IAM Conditions, so a role on its services would
  reach the release's service too. Absent, previews run beside the release.
- **No say over the project.** A preview's release enables no API, makes no
  repository or service account and grants no role, Cloud Build's included. Previews share one
  account, `<name>-preview`, which the project's owner makes once; the release
  refuses to run without it, or without the repository.
- **`--delete` names a preview.** Without `--preview` it refuses: a release is
  never deleted here.

What the owner does once, for an app `<name>` whose previews run in project
`<previews>` (number `<number>`, given the release as `previewProject`), released
from a GitHub repository `<owner>/<repo>`:

```sh
gcloud services enable run.googleapis.com artifactregistry.googleapis.com sqladmin.googleapis.com \
  secretmanager.googleapis.com iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com \
  cloudbuild.googleapis.com --project <previews>
gcloud artifacts repositories create pronto --repository-format docker --location <region> --project <previews>
# The account Cloud Build builds the images as pushes them and writes the build's log.
builds=$(gcloud builds get-default-service-account --project <previews> --format 'value(serviceAccountEmail)' | awk -F/ '{print $NF}')
gcloud artifacts repositories add-iam-policy-binding pronto --location <region> --project <previews> \
  --role roles/artifactregistry.writer --member serviceAccount:$builds
gcloud projects add-iam-policy-binding <previews> --role roles/logging.logWriter --condition None \
  --member serviceAccount:$builds
gcloud iam service-accounts create <name>-preview --project <previews>
for role in roles/cloudsql.client roles/secretmanager.secretAccessor; do
  gcloud projects add-iam-policy-binding <previews> --role $role --condition None \
    --member serviceAccount:<name>-preview@<previews>.iam.gserviceaccount.com
done
gcloud iam workload-identity-pools create github --project <previews> --location global
gcloud iam workload-identity-pools providers create-oidc github --project <previews> \
  --location global --workload-identity-pool github \
  --issuer-uri https://token.actions.githubusercontent.com \
  --attribute-mapping google.subject=assertion.sub,attribute.repository=assertion.repository \
  --attribute-condition "assertion.repository == '<owner>/<repo>'"
gcloud iam service-accounts create preview-deployer --project <previews>
gcloud iam service-accounts add-iam-policy-binding preview-deployer@<previews>.iam.gserviceaccount.com \
  --role roles/iam.workloadIdentityUser \
  --member principalSet://iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/github/attribute.repository/<owner>/<repo>
for role in roles/run.admin roles/cloudsql.admin roles/secretmanager.admin roles/browser \
  roles/cloudbuild.builds.editor roles/storage.admin roles/logging.viewer; do
  gcloud projects add-iam-policy-binding <previews> --role $role --condition None \
    --member serviceAccount:preview-deployer@<previews>.iam.gserviceaccount.com
done
gcloud artifacts repositories add-iam-policy-binding pronto --location <region> --project <previews> \
  --role roles/artifactregistry.writer --member serviceAccount:preview-deployer@<previews>.iam.gserviceaccount.com
gcloud iam service-accounts add-iam-policy-binding <name>-preview@<previews>.iam.gserviceaccount.com \
  --role roles/iam.serviceAccountUser --member serviceAccount:preview-deployer@<previews>.iam.gserviceaccount.com
# The release copies the images its gate tested: Cloud Build of the release's
# project reads the previews' repository (nothing of the release's is granted
# to previews).
released=$(gcloud builds get-default-service-account --project <project> --format 'value(serviceAccountEmail)' | awk -F/ '{print $NF}')
gcloud artifacts repositories add-iam-policy-binding pronto --location <region> --project <previews> \
  --role roles/artifactregistry.reader --member serviceAccount:$released
```

The repository's workflow signs in through the provider as the deployer: its
variables `GCP_WORKLOAD_IDENTITY_PROVIDER`
(`projects/<number>/locations/global/workloadIdentityPools/github/providers/github`)
and `GCP_PREVIEW_DEPLOYER` (`preview-deployer@<previews>.iam.gserviceaccount.com`).

## The clouds and k8s

A cloud target carries users, so its floor is dollars a month rather than
requests a day, and it is tuned for low cost and for scaling with no hand on
it. Each service of the compose stack becomes the cloud's managed equivalent
running the images bayt builds, declared as resources the cloud's own tool
applies:

| target | controller | compute | database |
|---|---|---|---|
| `gcp` | gcloud ([built](#gcp)) | Cloud Run | Cloud SQL |
| `aws` | ACK | ECS Express Mode on Fargate | Aurora Serverless v2, from 0.5 ACU |
| `azure` | Azure Service Operator v2 | Container Apps | Flexible Server, B1ms |
| `k8s` | `kubectl`, applying manifests rendered from CUE, against a named kube context | mecha's images, Deployments at the release's `replicas` (1 unless set) | CloudNativePG |

The clouds' compute scales by itself, and k8s's holds the replicas the
release states; the floor is the database, and AWS's is the highest, since
Aurora does not pause while logical replication is on. Project, account,
region and domain are declarations on the cluster; credentials are
each cloud's own and never in the session. Region is the first of the axes a
system shards along, before time and user. mecha's
[clouds as built](https://github.com/bonisoft3/mecha/blob/v0.78.0/docs/deployment.md#clouds-as-built)
is the mapping these start from.

A sign-in provider (`auth.providers`) is registered with the provider, told
the callback `<origin>/auth/oidc/<name>/callback`, which hands back a client
id. The program may give it, with the issuer and the rest, as
`auth.provider.<name>`: the auth service's defaults, which every target's
compose renders without an environment, a visual check's nested one included.
The deployment overrides each as `OIDC_<NAME>_<SETTING>`, and gives what the
program must not hold, Google's client secret as `OIDC_GOOGLE_CLIENT_SECRET`.
Another OpenID issuer may stand in the provider's place, such as a broker an
operator runs, by its issuer and the client `origin`
(mecha's [provider sign-in](https://github.com/bonisoft3/mecha/blob/v0.78.0/services/auth/README.md#provider-sign-in)).
Compose refuses to render the stack when neither gives a client id, and the
k8s release copies the public `OIDC_*` settings onto the auth service, which
turns on the providers its deployment's section names (`PRONTO_DEPLOYMENT`,
read from the `config.json` its image holds), the release registering their
clients where their issuer registers them, the section's broker standing in
first for those it brokers. Nonempty
client secrets go to a separate Kubernetes Secret through stdin; the Deployment
holds only Secret references and a digest that rolls auth when secrets change.
Client secret values never enter the rendered workload manifests or temporary
release metadata.

### Effects on k8s

A program that declares effects gets on k8s what compose gives it, from
compose's own images: the airlock, its daprd (`airlock-mesh`), the ledger's
upgrade and the bridges its deployment reaches
([`k8s/schema/airlock.cue`](../k8s/schema/airlock.cue)).

- **The release runs one deployment**: the one `PRONTO_DEPLOYMENT` names in
  its environment, which `release@<deployment>` sets, among `config.json`'s
  on the release's target, k8s, or gcp where `release@gcp` delegates to GKE;
  one naming none, or a deployment on another target, is refused
  (`release-deployment` in `k8s/release.nu`, which gcp's release shares). The
  cluster is where, the deployment what: kind runs whichever it is told. The
  airlock and its daprd run as it, and the airlock settles an effect its
  section does not reach not deployed.
- **The daprd is a pod of its own**, never the airlock's sidecar: a sidecar
  shares its pod's network, so the airlock would reach whatever its daprd
  does. It runs standalone, as compose's does, on its image's resources (the
  wall, the breaker, the blob plane's binding) and with no injector, and
  renders its endpoints at its start from the deployment's section of the
  `config.json` its image holds, as compose's does (mecha's
  `services/airlock/render.ts`): one per effect the section reaches, a
  bridge's at its Service, a reference filled from its environment. A changed
  section is a changed image, which rolls the daprd and the airlock both; a
  changed value of a reference rolls both by the Secret's digest, since the
  airlock's cache of reads does not know where an endpoint leads. While the
  release changes where a read is sent, the running airlock may still deliver
  an answer it cached from the previous sink, for at most that answer's
  freshness.
- **Compose's networks are NetworkPolicies.** The airlock reaches the
  cluster's resolver on port 53, the database and its daprd, and only the
  ticker's wake reaches it, on its health port. The resolver is
  kube-system's `k8s-app: kube-dns` pods and the addresses the kubelets hand
  pods as theirs, a NodeLocal DNSCache's among them, which the release reads
  from each node's kubelet configuration or the environment states as
  `resolvers`; a release that can do neither is refused. Only the airlock reaches the daprd, which reaches the resolver,
  the bridges, the blob plane and every address outside the private, shared,
  link-local and loopback ranges and the cluster's own: the release reads its
  nodes' addresses and pod ranges and the API server's endpoints, since any
  may be public. Only the daprd reaches a bridge, which reaches the resolver
  and those outside addresses alone. This holds where the network plugin
  applies an `ipBlock` to pod and node traffic as Kubernetes documents it; a
  plugin that rewrites addresses on the way out may show a peer another.
  Kubernetes always lets a pod and its own node reach each other, which no
  policy can close: on its node, a bridge or the daprd reaches what listens
  there, the kubelet among them, which its own authentication holds, and no
  pod of the three holds a token for the API. A declared name that resolves
  inward, the compose stack's residual, is not reached here.
- **A bridge is none of the app's.** The app's own services admit its pods
  by the app's name, and none of them admits a pod labelled
  `pronto.dev/bridge`, so a bridge reaches neither the database nor a service
  even before its policy holds it; the door alone admits anyone, as it does
  the world.
- **The wall is checked.** Only a network plugin that enforces NetworkPolicy
  applies one, and nothing in the API says whether it does. Before any of the
  airlock's pods starts, its policies applied, a probe as each role, wherever
  the scheduler places it, must reach the world as its policy says and not a
  listener open to any pod, and a control must reach that listener, so a
  plugin that enforces nothing is refused before any of the airlock's code
  runs. Once the airlock runs, the release starts short-lived probes on the airlock's image, one
  labelled as the airlock, one as its daprd and one as each bridge, beside
  each node a ready pod of the one it stands for runs on, so the policies hold
  each as they hold that pod. They try the world in each address family the
  airlock's pods hold an address in (`1.1.1.1:443`,
  `[2606:4700:4700::1111]:443`), and the Services below at each address of
  each ready pod behind them, every family's, never by a name a failing
  resolver could hide. The airlock's must reach its database and its daprd and
  neither the world nor a bridge; the daprd's the world and each bridge but
  not the database; a bridge's the world but neither the database, the daprd
  nor another bridge. None may reach a listener the release starts beside
  them, open to any pod, which only each one's own egress policy keeps it
  from, so a pod whose policy is missing is found; a control no policy holds
  must reach that listener and neither the airlock, its daprd nor a bridge,
  which their ingress keeps it from. A probe that cannot reach what it may
  shows nothing (a network that lets nothing out among them), so it fails the
  release as one that reaches what it may not does. The probes start once the
  listener serves, each repeats until its finding holds three rounds running,
  and they are deleted either way. A release whose wall is not certified, or
  whose rollouts fail between the first of those pods starting and the wall's
  certificate, scales the airlock, its daprd and its bridges to zero, so
  nothing runs behind a wall not certified; one that fails after, the wall
  certified, leaves them running inside it. kind's kindnet enforces
  them; EKS needs the VPC CNI's network policy agent, AKS a network policy
  engine. A spec with `networkPolicy.enabled: false` is refused.
- **The wall is the airlock's own policies alone.** Policies add up, so
  another that selects one of its pods, in a namespace the app shares, would
  open what its own close wherever the probes do not look: the release refuses
  one, its own aside, that could select them by the labels it gives them or
  any an admission webhook might add, before it starts any of those pods,
  scaling to zero those an earlier release runs, and again by the labels the
  pods were admitted with, and an app released into a namespace of
  the cluster's own (`default`, `kube-system`, `kube-public`,
  `kube-node-lease`, `cnpg-system`, `dapr-system`,
  `observability`, `external-secrets`, `envoy-gateway-system`), whose services
  admit every pod of theirs and whose Services, the API server's among them,
  a bridge's of the same name would take.
- **What the wall is made of.** Kubernetes' NetworkPolicies alone, for TCP
  and UDP as they define. A plugin's own policies (Cilium's, Calico's) that
  select the airlock's pods are outside what the release checks and may add
  to the wall's allowances, as may a plugin that lets through what
  NetworkPolicy leaves undefined, ICMP among it: a cluster running either is
  not one the release certifies, whatever its probes find. Its probes try
  TCP; UDP the policies hold alike, and the release does not probe it.
- **Where the wall holds.** On a plugin that holds a new pod to the policies
  it has handled before the pod starts, as Kubernetes asks, from the pod's
  first instant. One whose probe gets past the wall in any round does not,
  and is refused unless the environment states `policiesLate`; kind's does, since kindnet lets a new pod's first connections through, and there
  the wall is a development one: a bridge's first moments are outside its
  own policy, the app's services refusing it all the same, and the
  airlock's own Deno, allowed only the database, its daprd and its own port,
  keeps it in meanwhile. The cluster's addresses are those of the release:
  a node added since, its pod range among them, is excluded only from the
  next release on, which matters where they are public. An address the
  cluster serves to the internet, its door's among them, is the world's,
  reached as any client of it reaches it. The probes certify the nodes the
  pods ran on at the release, not those a pod moves to later.
- **Secrets reach no manifest.** The deployment's keys are those
  `.pronto/cluster.json` names for it (`deploymentKeys`): the airlock's, the
  handler secrets and credentials of the effects its section reaches, and the
  daprd's, the references without a default its sinks name. Their values are
  read from the release's own environment, never as compose resolved them
  (compose gives a stand-in's key `simulator`), and a release whose
  environment leaves one unset is refused. They are written to the Secret
  `<app>-airlock` through stdin; each Deployment names its own, and a digest
  of the values rolls both when one changes. A bridge's environment goes as
  compose resolves it to `<app>-bridge-<container>`.
- **The seal key is the release's.** Where an effect reads a secret field,
  the airlock opens it with `AIRLOCK_SEAL_KEY`, which the release takes from
  its own environment into `<app>-airlock` as an effect's secret, beside
  `AIRLOCK_SEAL_KEY_PREVIOUS` through a rotation (mecha's
  `services/airlock/README.md#rotating-the-seal-key`); a change of either
  rolls the airlock. It never makes one, refuses a release that sets none,
  and refuses the repository's development key, the one compose's airlock
  holds, however it is spelled; the airlock, never told it is the local
  stack's (`AIRLOCK_SEAL_DEV`), refuses it too.
- **A read goes out as an effect does**: its GET through the daprd, to the
  sink the deployment's section names, inside the same wall; the worker
  creates its read journal at startup.
- **CRUD rolls after all schema Jobs complete**, even when its image and
  configuration are unchanged. The release waits for the fresh Deployment
  to pass PostgREST's `/ready` probe, which checks its connection and schema
  cache. A failed rollout fails the release.
- **Initdb checks the queue and ledger.** A database built before the program
  declared its first effect has no queue or ledger, which only a fresh
  database builds, so initdb refuses it, naming the cluster to delete.
- **In the order the airlock goes out.** The bridges are applied with the
  other Deployments and rolled out, then the daprd, whose endpoints name
  them, then the airlock, so neither the airlock that runs nor its
  successor spends an attempt on a bridge still starting. What an earlier
  release deployed and this one does not, a bridge no longer on k8s or the
  whole airlock where the program declares no effect, is removed. The
  policies go first, so the wall never trails a pod: a release that moves an
  effect from one bridge to another cuts the running daprd from the old one
  before its successor serves, and a call meanwhile fails as a transport
  does.
- **The ticker wakes it** as in compose: `WAKE_URLS` names
  `http://airlock:9997/healthz`, the airlock's Service.
- **A bridge naming `k8s`** that the section reaches runs the image of its
  container's `<container>-appliance` target, a container's or an isolate's, as a
  Deployment behind a Service of the container's name, which the daprd dials
  ([container bridges](container-bridges.md#k8s)). It stays at one replica:
  nothing in front of it holds a call while it starts, so a call into a cold
  bridge would fail as a transport does and spend an attempt. Its container's
  name may not be one the release's own services hold.
- **The AI gateway runs among the stand-ins alone.** Only the daprd calls
  it, so a k8s deployment of another tier whose section reaches it is
  refused at `generate`, a gcp one released on GKE at release, and one whose
  layers name another sink for it releases without it.
- **A dev-tier deployment runs the stand-ins**
  ([deployments](#deployments)), as kind's does
  (`kind: {target: "k8s", tier: "dev"}`): its section's sinks are the
  compose stack's, and the containers compose runs at the URLs it names, its
  simulators and the AI gateway, run as bridges, each on its compose
  service's image and environment. Its airlock takes compose's own values
  for the deployment's keys (`simulator` and the ads simulator's fixture
  key), resolved with the host's values of those variables hidden, so
  nothing it sends reaches a vendor or an ad platform and no key the host
  exports reaches the cluster. What every release refuses and the local
  stack accepts, a conversion's placeholder ids, is accepted. A deployment of
  any other tier reaches its section's sinks and is refused them. A
  simulator's policy differs from a bridge's: it has no
  way to the world (the AI gateway alone does), and reaches what its compose
  environment names, the door (`caddy`, for webhooks and the artwork a
  provider fetches) and its own containers, which run beside it as bridges
  the daprd never calls (the mail simulator's Mailpit) and admit it alone;
  naming any other of the release's services is refused. A simulator compose
  hands `ORIGIN` serves a browser (the checkout's hosted page): the gateway
  gives it a plain-HTTP listener at `<container>.<app host>`, admitting only
  the gateway's proxies, and the release sets its `ORIGIN` to that address.
  The operator reads any of them through `kubectl port-forward`, which no
  policy holds.

## Events, the lake and Rill

What `meta.events` and `meta.funnels` give each target; the contract is in
[[component-contracts#events-metaevents|component contracts]] and the argument in
[[decisions/2026-11-22-telemetry-tags-and-consent#Events reach the lake at `/e`|the record]].

| target | `/e` and the lake | Rill |
|---|---|---|
| `pages` | refused: no server to land them | none |
| `deno` | refused: the server serves the page alone | none |
| `cloudflare` | the app Worker (the entry Worker on an SSR release) answers `/e` and sends to a Basin stream; a pipeline writes Parquet files under `events/` in `<worker>-events`, by day | `sayt rill@cloudflare` on the operator's machine, over a copy of the files |
| `docker` | the appliance runs Vector and the lake writer as processes | none |
| `k8s` | Vector and the lake writer in the app's namespace, the files on the PVC `<app>-lake` | none yet |
| `gcp` | refused until a Vector sidecar is built | none |
| `aws` | refused until a Vector sidecar is built | none |
| `azure` | designed, not built: it is no `#Target` | none |
| compose (`launch`, `integrate`) | Vector and the lake writer beside the app; a host launch runs the host roster's Vector | the `rill` service on `127.0.0.1:${RILL_HTTP_PORT:-25560}`, reading as `lake_reader` |

## Rejected

- **App Runner as AWS's door** — it has been closed to new customers since
  2026-04-30.
- **Crossplane for a single-cloud target** — each cloud's own controller is
  the vendor's reading of its own API, with no provider family to pin beside
  it.
- **A multicloud target on Crossplane** — deferred until partitioning and
  disaster recovery are solved: with one writer in one region, a second cloud
  is a second bill and not a second chance.
- **Config Connector for `gcp`** — it reconciles from inside a Kubernetes
  cluster, GKE or Config Controller, whose bill is a floor beside the
  database's for an app that otherwise scales to zero; gcloud applies the same
  declarative documents (`gcloud run services replace`) with none.
- **Neon as `gcp`'s database** — its regions are another cloud's, so every
  query would cross between clouds.
- **Postgres at the edge** — it needs fork, threads and sockets, which an
  isolate lacks; PGlite is Postgres without them, built for workerd.
- **Docker in one container running `./saytw launch`** — Containers run
  Docker without privilege or iptables, so compose's network is crippled, the
  disk is ephemeral so every wake re-pulls the stack, and the stack's own
  Postgres, Electric and Caddy would stand beside the object that already is
  them.
- **Containers kept awake** — about $30 a month for one that does nothing most
  of the day; scaling to zero with state on R2 costs a cold start instead.
- **Splitting the archive by age** across a live object and a read-only one —
  the whole archive fits one object's storage, and reads that span seasons
  would merge two sources.
- **Row policy compiled into the object's SQLite** — enforcement in the
  request path's own code turns a bug there into a breach, where Postgres's
  policies make it an outage.
- **Electric's sync service at the edge, or Electric Cloud** — the BEAM does
  not run in an isolate, and Electric Cloud has wound down; the object answers
  Electric's shape protocol itself, and nothing in omnishell changes.
- **A service worker in the page** — registration from a `blob:` URL is
  forbidden, and one document has nothing to precache.

## Asset preparation boundary

Container, native preparation and Cloudflare invoke the pinned Omnishell installation through the versioned
[preparation file protocol](https://github.com/bonisoft3/omnishell/blob/v0.78.0/docs/release-preparation-cli.md).
Pronto owns target packaging; Omnishell owns addressing, CSP hashes and retained
asset verification. The installed runtime is resolved by the same Mise wiring
as the checks, without importing its preparation functions into Pronto.
