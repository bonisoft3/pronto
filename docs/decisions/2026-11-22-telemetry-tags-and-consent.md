---
type: decision
title: Telemetry, tags and consent
description: Accepted and building in slices (built so far: the tag frame, the consent bar, the click and consent rows, the declared conversions, events at `/e` into the lake on compose, k8s and Cloudflare, and the Rill project with its funnels) — one first-party collection path for product events and operational telemetry, routed by Vector to stores that differ in retention (DuckLake for product events, VictoriaMetrics and Jaeger for operations) and to advertising destinations server-side; tags are declared destinations, and the few that need the vendor's cookies run in an isolated same-origin tag frame, never in the app's document; consent is a framework screen and a row checked at every send, failing closed; Rill reads the lake, and operational dashboards are Perses.
status: accepted, building in slices
---

# Telemetry, tags and consent

An app that buys ads needs four things the platform does not give it: page and product
events kept long enough to read funnels, conversions and audiences delivered to ad
networks, a consent choice that holds in every jurisdiction a visitor comes from, and a
place to read the result. Each has a familiar vendor answer (an analytics SaaS, Google Tag
Manager, a consent management platform, a BI tool), and each of those puts third-party
code in the page, a second copy of the user in someone else's store, or both. This record
argues one path for all four, built from what the cluster already runs.

## What exists

- **Operations, on one target.** `plugins/pronto/k8s/observability/observability.cue`
  deploys VictoriaMetrics, Jaeger (OTLP) and Vector, provisioned on Kind only
  ([[../../k8s/README#7. Observability Architecture (Option B)|k8s README]]). The GCP
  target exports metrics to Cloud Monitoring from sidecars
  ([[../release-targets|release targets]]); compose collects nothing, and Cloudflare has its Workers Observability on.
- **Trace propagation at the door.** Caddy continues an incoming `traceparent` with or
  without a collector (`plugins/pronto/caddy-tracing.integration.test.ts`).
- **The lake.** Domain rows reach DuckLake through pg_duckpipe
  ([[2026-10-20-duckstream-backend-contract|the backend contract]]).
- **No product events.** A page can load no third-party script; the terminal forbids
  it ([terminal](https://github.com/bonisoft3/omnishell/blob/v0.57.0/docs/terminal.md)). Google's tag runs beside it in a
  tag frame, and the terminal asks the reader's consent for it (both below).

## What is decided

**One collection path, two kinds of store.** The browser and the native hosts send
batched events to the app's own door at `/e`; backends send theirs directly. Vector routes
them. Product events go to a DuckLake events table and are kept; metrics and traces go to
VictoriaMetrics and Jaeger and expire. The stores differ in retention and query shape
(per-user sequences over years against per-request spans over days), not in how events
arrive, so the collector is shared and the stores are not.

**The lake is written by one writer.** Vector 0.62 has no DuckLake sink, so its `http` sink
delivers batches to a small writer service in mecha's lake package, which inserts into
DuckLake. DuckLake 1.0 inlines small inserts in its catalog; a scheduled
`ducklake_flush_inlined_data` writes them to Parquet and `ducklake_merge_adjacent_files`
merges the small files, so a stream of small batches does not become a catalog of tiny
inserts. The alternative, Vector's S3 sink writing Parquet and a job registering the files
with `ducklake_add_data_files`, needs no new service but leaves registration, compaction
and replay to a cron job.

**Page events stay out of the app's database.** Domain facts (a sign-up, a generated deck,
a payment) are already rows and already reach the lake. Page views are high-volume and
loss-tolerant; putting them in the transactional database would make every page view a
replicated write. They meet the domain facts in the lake, where a funnel joins both.

**Ingestion is a mecha contract, not Vector.** Vector runs where containers run. Each
release target implements the same `/e` contract and carries operations its own way:

| Target | Operations (metrics, traces) | Product events at `/e` | Conversions | Rill |
| --- | --- | --- | --- | --- |
| `pages` | none | none: there is no door | refused: no rows, no airlock | none |
| `deno` | none | not designed: the browser tier runs no collector | not designed: no airlock | none |
| `docker`, `k8s` | VictoriaMetrics and Jaeger, in the appliance's process-compose and as k8s workloads alike | Vector and the lake writer | the airlock | the host's loopback under `launch`; not deployed on the appliance or k8s ([open](#open)) |
| `gcp` | Cloud Monitoring through the Managed Prometheus sidecars, which scrape the app's declared sidecars alone; traces to Cloud Trace over OTLP with `capabilities.observability`, not built | Vector as a sidecar beside the door; the lake on GCS, catalogued in Cloud SQL: refused until built | refused: Cloud Run's airlock has no `daprd`, so it reaches the database and the AI gateway alone, never Google or Meta | not deployed |
| `aws`, `azure` | the cloud's own, as `gcp` | Vector as a sidecar: refused until built | the airlock, with the target, which is designed and not built (`azure` is not yet a target) | not deployed |
| `cloudflare` | Workers Observability, traces exported over OTLP; Analytics Engine for custom metrics | Basin, below | the airlock's Worker and queue | on the operator's machine, over a local copy (`sayt rill@cloudflare`) |

`docker` is the container tier as one image, so it runs what `k8s` runs: the stack idles
near 20 MB, and an appliance that drops it is one a reader cannot debug. On the clouds
operations stay with the cloud's monitoring, which needs no hand on it, and pronto carries
only Vector, because `/e` needs it.

**Cloudflare writes Parquet.** Basin, Cloudflare's data platform since October 2026, is
each piece above in managed form: a Stream takes the batches over HTTP or a Worker
binding, a Pipeline transforms them in SQL, and an R2 sink writes Parquet files under the
events bucket's `events/` prefix, laid out by day. No DuckDB runs in the write path. That
matters twice: a Worker has 128 MB, a poor place to write a lake, and mecha's
`duckdb-workerd`, DuckDB compiled to wasm by emscripten for edge computations, does not yet
reproduce its pinned hashes on CI, which keeps `test@cloudflare` out of CI. The sink holds
no secret a release must carry: wrangler mints its R2 credentials when it is created, on a
consent page the releasing operator approves. The files are plain Parquet, which Rill
cannot reach on R2, so an operator's `sayt rill@cloudflare` reads them over R2's S3 API
into a DuckLake on their machine and runs the same Rill over it ([[#Rill and funnels]]);
the lake's snapshots and schema evolution are DuckLake's there, where the analysis runs.
Rejected: a Worker writing Parquet to R2 and registering it with `ducklake_add_data_files`,
which rebuilds Basin's buffering by hand; and Basin's Iceberg sink (below).

**Nothing is rendered undeclared.** A service is opt-in the way the airlock is: present
when the program declares what needs it, on every target and in `launch`, which has no
profiles of its own. An app that declares none of these gets none of them.

| Declaration | Renders |
| --- | --- |
| `meta.ads.buy.conversions` | the `conversion` outbox and its machines; the airlock comes with any effect |
| `meta.events` | `/e`, Vector and the lake writer (Basin on Cloudflare) |
| `meta.funnels` | Rill and the funnels' SQL models |
| `capabilities.observability` | VictoriaMetrics, Jaeger, and Vector's metrics and traces |

`launch` and `integrate` point every conversion sink at a simulator, as commerce points
at Stripe's; no real credential and no Google tag reach either (the tag mounts only on its
`hosts`).

**Tags are destinations, not scripts.** A tag manager's job is to send the same event to
several vendors under a consent policy. Pronto already declares effects and sinks, so a tag
is a declared destination of the event stream: conversions to Google Ads, remarketing
signals, Meta's Conversions API. Two delivery classes:

- *Conversions* are few and must not be lost: each is a Level 4 effect through the airlock
  ([[2026-10-03-external-effects|external effects]]), keyed by the click identifier stored
  with the user (`gclid`, `gbraid`, `wbraid`) and an idempotent transaction id
  ([below](#conversions-are-declared-rows)). Until that path exists, a conversion the
  terminal sees is reported from the tag frame.
  Sign-up is built as `meta.ads.buy.google.conversions.signup`, keyed by the account's id. A
  click-through to another site is built as `conversions.links`, once per page and with
  no key. That leaves the airlock no row to hold it to, so the link has to open in a new
  tab: the page and its frame then outlive the click long enough to send it. The
  alternatives were holding the navigation until the frame acknowledges, which delays
  every reader, and a redirect through the app's door, which would add a hop to the
  measurement. The contract is in
  [[../component-contracts#google-ads-tag-metaadsbuygoogle|component contracts]].
- *Signals* (page-level remarketing hits) are many and loss-tolerant: a Vector sink, the
  way server-side GTM and Zaraz fan out server to server.

Nothing third-party runs in the app's document, so its content security policy, the realm
lockdown and time travel are untouched, ad blockers see a first-party request, and the
native hosts send to the same door.

**What needs Google's cookies runs in a tag frame.** Some destinations work only from the
visitor's browser with the vendor's own cookies: Google's conversion linker and remarketing
match an anonymous visitor that way, and no server can forward those cookies. They run in a
hidden same-origin frame that pronto emits beside the app, with its own document, realm and
policy. The frame admits Google's tag and the scripts it chains; the app's document admits
only the frame. The app passes the frame the real page location, referrer, click
identifiers, route changes and consent by `postMessage`, origin-checked both ways. Same
origin keeps the `_gcl_*` cookies first-party, and is also why the frame separates policy
and realm but not authority: the vendor's code can reach `parent`. A cross-origin frame
would contain it and lose the first-party cookies. A GTM web container could live there too
without reaching the app. Built for Google's tag as `meta.ads.buy.google`; its contract is in
[[../component-contracts|component contracts]].

**Google Tag Manager is not the primitive.** GTM runs in the page because collection needs
the browser: the landing URL and its click identifiers, the referrer, first-party cookies
and interactions. Server-side GTM keeps that client half and moves only the fan-out. Pronto
already owns a client in the page, so the terminal collects the same fields, and the
first-party identifier is the session the auth service already keeps in its HttpOnly
`__Host-mecha_session` cookie; nothing adds a second one. A GTM web container is a remote
script whose contents change without a deploy, which the page's policy cannot admit and a
reviewer cannot read, so it never runs in the app's document. Its server container (sGTM) is
a fan-out service like the one above; an app whose marketers want GTM's interface may
declare sGTM as one destination.

**Native does not get a webview.** [Native
hosts](https://github.com/bonisoft3/omnishell/blob/v0.57.0/docs/native-hosts.md#rejected) rejects a webview for its cost; an invisible one to host GTM would pay it for a
script whose web cookies do not attribute an app. Native hosts post to `/e`; installs and
in-app purchases are attributed by the store integrations Google Ads already reads.

**Remarketing runs in the tag frame, Customer Match beside it.** Google's remarketing script
loads further scripts the app's policy refuses, and admitting them fails under the realm
lockdown; in the tag frame neither applies. Anonymous visitors are matched there by
Google's cookies. Signed-in users are also uploaded by Customer Match (hashed identifiers,
through the Data Manager API), which survives blocked scripts and expired cookies.
Rejected: remarketing from the server alone, which cannot carry Google's cookies and so
loses most anonymous visitors; Partytown, under which Google's tag is unreliable; an image
beacon without script, whose support by Google is unestablished.

**Consent is a framework screen and a row.** The terminal draws the choice like its own
chrome, in every language the app has, and it is stored as a row in a framework table
(choice, policy version, time) because it is evidence, not a preference. Every send reads
the current row, and anything but a grant under the declared policy is a refusal, so a
refused or revoked purpose is never sent, and Google destinations carry Consent Mode
v2's four signals.

*One purpose, in an advertiser's words.* An advertiser asks one thing, `advertising`: Google
storing and sending to measure the app's ads and to remarket (`ad_storage`, `ad_user_data`,
`ad_personalization`). `measurement`, the app's own first-party events into its own lake, is
not asked: it is never sent to a third party. Google's `analytics_storage` follows
`advertising` rather than being a second question, so Google stores nothing unless the reader
said yes to ads. A publisher asks other questions. An app that shows others' ads (AdMob,
AdSense) owes an IAB TCF string and, in the EEA, a Google-certified CMP. That is a separate
declaration, `ads.sell`, kept for a TCF engine such as c15t or a certified CMP (Cookiebot,
Usercentrics, Didomi), and it is not built.

*Two tiers: one bar, or by region.* The default tier has no geography: everyone sees the
same bar. A jurisdiction table (opt-in in the EEA, the UK, Switzerland and Brazil, opt-out
with Global Privacy Control in the US, notice elsewhere) needs the edge to locate every
reader, a table that ages and is reviewed like code, and a fallback for a reader it cannot
place, which has to be the strict case anyway. Asking everyone is the strict case without the
table, and an advertiser who only buys ads loses little by it: a reader who ignores the bar is
simply not measured. The regional tier is for apps whose strict-everywhere case costs real
money or breaks a rule, and it is chosen by the app's facts, not by a switch (below). It reads
the reader's country from the door, applies the jurisdiction's policy and presentation (a
compact bar in Brazil, a dialog in the EEA), and uses `@c15t/core` as its policy engine if it
runs under omnishell's lockdown, else as the source of its policy data. An app that has
decided for itself states `privacy.consent: "none"` with an explicit `none.advertising`, so
asking nobody is written down where a reviewer reads it.

*Declarations are facts; obligations are derived.* An author knows what the app does, not
which statute that triggers, so the declarations state facts in three blocks and pronto derives
the legal consequence:

```cue
meta: {
	ads: {
		buy: {                         // the advertiser: Consent Mode
			google: {id: "AW-…", hosts: [...], customer: "…", login?: "…", conversions: {...}}
			meta: pixel: "…"
			conversions: print_paid: {...}   // server-side, below
		}
		sell: {admob: {...}, adsense: {...}}  // the publisher: a TCF string
	}
	audience: {
		children: "none" | "mixed" | "directed"
		regions?: {allow?: [...], deny?: [...], otherwise: "refuse" | "<route>"}
	}
	privacy: {
		policy:  {url, version}
		consent: "bar" | "regional" | "none"   // derived, overridable
		none?: advertising!: "denied" | "granted"  // what "none" states for everyone
	}
}
```

- **Regional consent** is derived when `ads.sell` exists, since a TCF dialog everywhere costs
  a publisher its revenue outside the EEA, or when `audience.children` is not `none`, since
  the age of digital consent is 13 under COPPA, 13 to 16 across the EU and different again
  under Brazil's ECA Digital, and personalised ads to minors are restricted region by region.
  Sensitive data categories (health, biometrics) raise the strictness of the one ask instead:
  explicit consent is owed almost everywhere, so they do not need geography.
- **Availability is not consent.** Gambling and regulated finance owe a jurisdiction a refusal
  or a different product, not a different question: `audience.regions` refuses or reroutes a
  country at the door.
- **The reader's country** is a door capability (`CF-IPCountry` on Cloudflare, the load
  balancer's geo header on GCP, a GeoIP lookup on `docker` and `k8s`), derived when consent is
  regional or `regions` is declared; nothing turns it on directly.
- **Monetisation is not the block.** Commerce (an app's own checkout) is its own declaration;
  `ads.sell` earns from others' ads and `ads.buy` spends on one's own.

`meta.googleTag` and `meta.consent` move to `ads.buy.google` and `privacy`; shell.json, the
terminal's view, keeps its shape but for `hosts`, which leaves `consent` for the Google tag's
bridge alone, and the terminal drops its host check before the bar (below).

*Delayed first-interaction prompt and tab dismissal.* Advertising starts denied before any interaction, and the bar becomes eligible after the first trusted interaction with a short delay (2.5 s) rather than blocking initial paint; dismissing with `×` or `Escape` suppresses it for the browser tab (`sessionStorage`), while Privacy choices in the nav reopens it anytime. It is the nav's, not a control floating in a corner, because on every host a floating one lay over apps' own controls (a fullscreen player's Next); an app with no nav gets a strip holding it alone. A Reject is final until the reader reopens the choice, and Global Privacy Control is a Reject that shows no bar, unless the reader explicitly accepted: a standing browser default yields to an answer given on the site, as California's rules allow.
An `{op: "identity", consent: …}` machine step that lets a flow ask at its own moment remains planned through the identity mechanism
([PR #2510](https://github.com/bonisoft3/pronto/pull/2510#issuecomment-7089537089)).

*Native discloses at install.* An app store asks at install time, through structured data:
Play's Data safety form, and the App Store's privacy labels with `PrivacyInfo.xcprivacy`.
Pronto should generate those from the same declarations (`ads`, `audience` and `privacy`),
not draw a second consent screen inside a native host.

Built for the tag frame as `meta.privacy`, its contract in
[[../component-contracts#privacy-metaprivacy|component contracts]]. The choice is kept on the
device first. A `device` row is an entity of the app's, with a schema, a migration and a
data plane that opens after the first screen; the choice has to be read before the tag
mounts, by a terminal that owns no entity, so it sits beside the session in the device's
storage, and the evidence row is written from it into a framework table, not an app entity
([below](#the-click-and-the-choice-are-rows)).

**Rill reads the lake.** Rill runs on its live DuckLake connector. Its single-tenant
developer interface is the bound for an app before it scales; a shared, permissioned
deployment is Rill Cloud. Rill documents no base path, so it cannot be served under a prefix
of the app's door; it runs at the root of its own internal host, which no public route
reaches, and operators open it on the host's loopback under `launch`. The docker appliance,
k8s and the clouds have no such port, so Rill is not deployed there until an operator path
is chosen ([open](#open)).
Rill draws funnel and retention charts but computes no funnels, so pronto generates them as
SQL models from a funnel declared in CUE (its steps, the actor it counts by, and its window).

**Operational dashboards are Perses.** Rill answers what readers did; how the services
behave is a different reader over different stores. Pronto generates a Perses dashboard per
service as CUE, over VictoriaMetrics (its Prometheus plugin) and Jaeger, as part of
`capabilities.observability`; vmui and Jaeger's own interface stay for ad-hoc digging.
Dashboards drawn by hand in a UI are state no reviewer reads, and Perses' dashboards are CUE
like the rest of the declarations. dbt and dlt are not part of pronto: pronto generates the
models, and third-party data such as ad spend arrives through scheduled airlock reads into
the lake.

**Traces are W3C trace context, end to end.** The correlation id is the trace id; there is
no second one. A request carries `traceparent` from the door inward (Caddy continues it,
Dapr and Envoy forward it, the Deno services export OTLP), and a write carries it through
the change feed: `mecha.mark_txn()` records each transaction's traceparent as a
`mecha.txn_trace` row that reaches the WAL just ahead of the transaction's changes, the
transform stamps it on each following row, and every call a pipeline makes sends it on, so a
derived write's transaction joins the same trace
([change capture](https://github.com/bonisoft3/mecha/blob/v0.57.0/docs/change-capture.md#transaction-traces)).
Three gaps decide what `capabilities.observability` adds:

- *The trace starts at the door.* The terminal opens none, so a reader's action cannot be
  followed from the click; the terminal starts a trace per user action and sends its
  `traceparent` on `/crud`, `/auth` and `/e`, and an event at `/e` carries its trace id as
  `trace_id`, a column `events` gains with `capabilities.observability`, so a funnel step in
  Rill leads to its trace. One request carries a batch of many actions, so the header alone
  cannot. Not built; on Cloudflare the new column takes a new Basin stream name, since a
  stream's schema cannot change.
- *Tracing is on where a collector runs, which is k8s alone.* Wherever
  `capabilities.observability` is declared, `docker` and compose included, the door traces
  and the services export; on Cloudflare the Workers export OTLP to the declared collector.
  Without a trace at the door, `mecha.txn_trace` still marks every transaction, with `''`.
- *Some services are silent.* PostgREST, Electric, the ticker and the lake writer emit no
  spans of their own; the lake writer and the airlock gain them, and on k8s the others are
  seen through their Dapr sidecars (compose runs none for them). The k8s airlock may reach
  only Postgres and `airlock-mesh`, by its NetworkPolicy, its `--allow-net` and the wall's
  probes, so its spans leave through the mesh or under an egress allowance added to all
  three; adding one to fewer would drop the spans or fail the wall.

**Alerts are vmalert and Alertmanager on k8s, and Cloud Monitoring on gcp.** Planned with
`capabilities.observability`, not built. Production releases are `k8s` and `gcp`;
`cloudflare` is a demo and MVP target and carries no alerting.

- *k8s, and `docker` and compose where the capability is declared.* vmalert evaluates
  rules against VictoriaMetrics, and Prometheus Alertmanager groups, silences and sends
  them. Both are single Go binaries with no database: vmalert keeps no state of its own,
  and Alertmanager keeps silences and its notification log in a small file. At this
  scale each uses tens of megabytes, so 64 to 128 MiB requests are ample; for
  availability Alertmanager runs two replicas, which cluster by gossip, and it
  deduplicates what two vmalert replicas send. Pronto generates the rules per app from
  CUE, as it generates the Perses dashboards: a service down, error rates, airlock
  effects failing, conversions settling failed, the lake writer or Vector dropping events.
- *gcp.* Cloud Monitoring's alerting policies, over the metrics already sent there.
  Nothing more runs; the price is that gcp's rules are a second format beside the
  Prometheus rules k8s runs.
- *Delivery.* Alertmanager sends to email, a chat (Slack, Discord, Telegram) or a
  generic webhook natively; ntfy, reached by webhook, adds push to a phone with no
  vendor. One channel to start.
- *No on-call tool.* Rotations, escalation and acknowledgement wait until several people
  share one; GoAlert would answer then. Nothing alerts on a flag provider's stale snapshot
  either: OpenFeature reports `PROVIDER_STALE` and no more, and pronto follows it.

## The contract

Built in slices, each one a pull request that leaves the apps green. The first two
carry money, so they come first.

### The click and the choice are rows

The terminal reads the landing address's `gclid`, `gbraid`, `wbraid` and `fbclid` before
the first screen, as the tag frame's bridge already does, and keeps them in memory with the
landing time. Two framework tables hold what the terminal knows once the data plane opens,
as `app_user` is a framework table: written through two RPCs that take the owner from the
session's token, readable by no API role, and published on no change feed:

- **`pronto_consent`**: owner, `advertising` (`granted` or `denied`), the policy version, the
  source (`bar`, `gpc`, `none`, or `renewal` for the denial the terminal records while it
  asks again a reader whose answer was under an older policy version), the time the reader
  chose by the device's clock, which is evidence alone, and `at`, the time the server
  received it, stamped while it holds the owner's lock so two answers for one owner never
  share it. Insert-only: each answer is a new row, and the history is the evidence. The
  latest choice is the last the server received, by `at`, never by the device's clock. A
  grant also keeps the browser's user agent and the page's origin, which a Meta website
  event needs; a path can carry a token or an address, so no stored address keeps more
  than its origin and, for a landing, the click parameters. A denial keeps neither.
- **Consent belongs to the browser.** The choice is kept in the device's `pronto-consent`
  and recorded as a row under the session's owner; the tag loads if this browser granted,
  with no round trip to the server first, because the tag mounts before any row can be
  read. Signing in or out carries no choice between devices: each browser asks once and
  keeps its own answer, and records it again under each owner its session takes, so a
  provider's sign-in that mints a new id still has the browser's choice. Two people who
  share a browser share its choice.
- **Where it is asked.** The bar is shown wherever the app declares any `ads.buy`
  destination, on every host, `launch` and `integrate` included, and records there; the
  Google tag's `hosts` gate only the tag frame's mount, so a Meta-only app asks, and a local
  stack exercises the choice end to end against the simulators.
- **`pronto_attribution`**: owner, network (`google`, `meta`), the click's parameter (`gclid`,
  `gbraid`, `wbraid` or `fbclid`, since Data Manager takes each in its own field), the click
  id, the landing address and the click time; one landing may write several. Written only while advertising is granted. A choice granted later in
  the same page writes the clicks held in memory then; a page closed first loses them.
  Meta's `fbc` is built from the row (`fb.1.<ms>.<fbclid>`), its time the server's receipt
  of the click, never the device's clock, which could put it after the conversion; so no
  Meta cookie is read.

Both are owned by the session's id. A guest promoted in place keeps its id, so its rows
become the person's. A provider's sign-in that mints a new id strands them, the same gap
as the sign-up conversion ([open](#open)). Erasure deletes rows and rewrites no history:
deleting an account deletes the person's `pronto_consent` and `pronto_attribution` rows and
their settled Conversion rows, and what was already sent to a platform is the platform's,
beyond the app's reach. A Conversion row still sending cannot be deleted, as no machine's
row can be mid-invoke; the lookup at send finds no person and settles it skipped, in every
consent mode, and the cascade deletes it then. The owner is an id, not a reference to
`app_user`, so that cascade is the deletion's own statement, planned as a follow-up once
these slices land, not a foreign key's. The tables need a cluster: an app released
without a database keeps the device's copy alone and may declare no row conversion.

### Conversions are declared rows

Built ([[../component-contracts#conversions-metaadsbuyconversions|component contracts]]). A
conversion is a state an app's row reaches, declared beside the destinations it goes to:

```cue
meta: ads: buy: {
	google: {id: "AW-…", hosts: [...], customer: "9399163358"}   // login? for a manager
	meta: pixel: "1234567890"
	conversions: print_paid: {
		entity: "PrintOrder"
		when:   "NEW.status IN ('placed', 'placed_br')" // a filter: rows where it holds
		key:    "NEW.id"                                // the transaction id
		person: "NEW.owner_id"                          // whose click and consent apply
		email:  "NEW.customer_email"                    // hashed per destination, never stored
		value: {amount: "NEW.margin", currency: "'BRL'", minor: true}
		google: action: "1234567890"                    // an "Import from clicks" action
		meta: event: "Purchase"
	}
}
```

Destinations are the app's, not the conversion's: Google when `ads.buy.google.customer` is
set, Meta when `ads.buy.meta` is declared, and every conversion goes to every one. A mecha
machine's initial state, which claims its effect on insert, cannot be conditional.

`when`, `key`, `person`, `email` and `value` are SQL over `NEW`, as an effect's `input` is. What
counts as value is the app's business: Snapcards reports margin, so it adds a column
filled when the order is paid, and the framework reads a number. The outbox holds it in
minor units: a value declared with `minor: false` is stored times 100, so 12.50 is kept
exactly in its integer column rather than rounded to 13.

The outbox is the app's `Conversion` entity, declared with the fields pronto gives as
`#conversionFields` and the uniqueness over `(name, key)` as `#conversionUniques`, as a
schedule's entity takes `#tickFields`: the entity a reviewer reads is the entity that
exists. It is internal and off the change feed, since its rows identify buyers. Pronto
derives an `ensure` reducer per conversion on the converting entity, and one machine per
destination over a status column of the outbox row, `Conversion_google` over
`google_status` and `Conversion_meta` over `meta_status`:

```
sending ──invoke──► sent        (skipped when the attempt finds no grant,
   │                             or the person left no click and no email)
   └──────────────► failed      (the platform refused it: a visible row)
```

`when` filters rather than guards: a row that never satisfies it is never proposed, and one
that satisfies it on a later update is, once. A machine's initial state claims its effect in
a `BEFORE INSERT` trigger, which PostgreSQL fires before `ON CONFLICT` arbitrates, so the
reducer cannot lean on `ON CONFLICT DO NOTHING`: a re-entered state, such as Snapcards'
`placed_br` after a vendor check, would claim the ledger key again and abort the order's own
update. The reducer instead takes the advisory lock of `'<name>:' || key` in the writer's
transaction and inserts only where no `(name, key)` row exists, `ON CONFLICT DO NOTHING`
being the second line; two writes of one key take the lock in turn, and the later proposes
nothing, so telemetry never aborts a business write. The row's id is
`md5('<name>:' || key)::uuid`, and that id is the ledger key. A conversion proposed again,
because the lock was bypassed or erasure deleted its row while the converting row lived
on, is settled by the airlock's idempotency: its claim meets the ledger key, which is
never scrubbed, and nothing is sent twice. The reducer reads no ledger, which stays the
airlock's own; Google and Meta also deduplicate on that id.

The reducer hashes the email (SHA-256, hex) once per destination, under that destination's
normalization, since a hash cannot be renormalized: `email_google` per Google's
[formatting](https://developers.google.com/data-manager/api/devguides/concepts/formatting)
(trimmed and lowercased, and for `gmail.com` and `googlemail.com` the local part's dots and
any `+` suffix removed, so `jane.doe+shop@gmail.com` hashes as `janedoe@gmail.com`), and
`email_meta` trimmed and lowercased alone, as Meta's parameters ask. An email that is NULL,
blank after trimming or has no `@` hashes to NULL for both, never to the hash of an empty
string. No raw address reaches
the outbox or the ledger's frozen input. Tested with a dotted and a
plus-addressed Gmail account, a non-Gmail one whose dots and `+` stay, and a NULL, a blank
and a whitespace-only email, which reach no sink as a match key.

The claim freezes what the report is: the person, the latest click per network with its
parameter, the hashed emails, the consent row's user agent and page, the value, the
conversion's time (the row's `at`) and its idempotency key (the row's id). Consent is not
frozen: right before each send, the airlock's host looks it up once: the person's latest
`pronto_consent` row across every policy version, which counts only as a grant under the
declared one, so a refusal under a newer version still holds after a rollback (under `privacy.consent: "none"`,
the declared `none.advertising`, with no consent row read), and the same lookup finds no
grant for a person whose account no longer exists, in every mode. Anything but `granted`
(no person, no row, a grant under an earlier version, a denial, a `renewal`) settles the machine `sent` with
`{skipped: "consent"}` and calls no handler. An error in the lookup fails the run rather
than sending. A revocation the server received before a send is honoured by it; one
arriving while a request is in flight does not abort it. The handler's realm still reads
nothing of the database: the lookup runs in the host as the effect's `precondition`,
mecha's container airlock before the run and the edge's object at the claim.

Each handler also answers `{skipped: "no match key"}` when it has nothing to match the
person by, so `failed` means a platform refused the report. The invoke is an ordinary
[[2026-10-03-external-effects|external effect]]: claimed in the ledger, retried, replayed
from it. A 408 or 429 is retried, as a 5xx is, and so are Google's 401 and a Meta 4xx whose
body marks it transient or carries one of Graph API's temporary codes (1, 2, 4, 17, 341,
613); Meta's expired or revoked token, a 400 of code 190, is a refusal no retry renews. The
handlers ship with pronto (`plugins/pronto/effects/conversion-google-ads.js` and
`conversion-meta.js`), embedded into the app's `effects/` when it declares conversions.
Tests run against simulators of both sinks and include a conversion claimed while
granted and revoked before its send, which reaches no sink, and one under a policy version
bumped after the grant, and a grant under v1 followed by a refusal under v2 with the
deployment rolled back to v1, which reaches no sink.

- **Google Ads**: Google's Data Manager API (`datamanager.googleapis.com`,
  `events:ingest`), the path Google requires of new offline-conversion integrations since
  June 2026. The event carries the latest Google click (`gclid`, `gbraid` or `wbraid`), the
  value, the currency, the conversion's time, the Conversion row's id as `transactionId`
  (never the app's key, which may name a person) and the consent signals; with no click it
  carries the person's hashed email, which Google matches as an enhanced conversion. The
  credential is a service account added as a user on the advertiser or its manager
  account, addressed as `loginAccount`, its key the `GOOGLE_DATA_MANAGER_KEY` secret. Credentials are fresh at dispatch: each attempt
  signs its own bearer, a self-signed RS256 JWT carrying `aud` (`https://datamanager.googleapis.com/`, exactly) and
  no `scope`, as AIP-4111 has it, with `kid` the key's `private_key_id` and its `iat` the instant
  the host's ledger recorded the run as begun, handed to the handler as `sink.at`, since the
  realm has no clock. Google caps the token at an hour, so a time frozen at the claim would
  be expired on any retry an hour later and the conversion lost; the conversion's time and
  `transactionId` stay the claim's, so a late report is the same report. The sink
  deduplicates on `transactionId` within the conversion action, so it is declared
  idempotent. Its 200 is the request's acceptance; Data Manager processes it asynchronously,
  and a failure there is seen in its request diagnostics, not polled for ([open](#open)).
  Tested by a conversion whose retry runs more than an hour after its claim,
  against a simulator that refuses an expired JWT or one living longer than an hour, as
  Google does. Rejected: minting the token in the airlock host, which would put one vendor's
  token protocol in the generic airlock; the key is a secret handed to this handler alone,
  as every effect's credential is.
- **Meta**: the Conversions API (`graph.facebook.com/<version>/<pixel>/events`, the Graph API version pinned), a system user's
  token (`META_CAPI_TOKEN`) as the sink's credential, the Conversion row's id as `event_id`, `fbc` from the
  latest Meta click, the hashed email and `action_source: website`, which Meta requires to
  carry `client_user_agent` and `event_source_url`: the frozen user agent, and the click's
  landing's origin, else the consent row's. An event lacking either is skipped rather than sent
  invalid, as one lacking a match key is. Meta refuses an event older than seven days,
  so its effect's attempts fit inside that window. Meta documents `event_id`
  deduplication between its pixel and the server within 48 hours, not between two server
  sends, so the sink is not declared idempotent: `reentry: "repeat"`, and its `note` says a
  duplicate costs one doubled count.

The compiler refuses a conversion whose `entity` has no cluster rows or is undeclared, that
lacks the action or event of a declared destination, or an app with conversions and no
`privacy`, no conforming internal `Conversion` entity, no destination, or a target whose
airlock cannot reach the platforms (`pages`, `deno`, `gcp`). The simulators, pronto's `ads-simulator` hatch
behind an `ads` bridge, stand in for both sinks in `launch` and `integrate`, the way commerce
runs against Stripe's, and the airlock signs with a test-only fixture key, so nothing reaches
Google or Meta. A release settles per target: `docker` has no such bridge, so its
conversions settle `failed` "not deployed", as Stripe does; `k8s` and `cloudflare` send for
real. Whether a deployment reports is its own, not the build's, as Stripe's sandbox is: a
cloudflare deployment released with `--conversions off` (Snapcards' staging, which pays with
Stripe's test keys) settles them "not deployed" as `docker` does and holds neither
platform's key. A placeholder key would pass the publish's refusal of a missing one and send
staging's test orders as purchases. Every release refuses a google action or a meta pixel of `"0"`, which launch and
integrate accept: once per key, a conversion reported to a placeholder is never reported
again. `validateOnly` and Meta's `test_event_code` are a staging check, not a gate.

Customer Match uses the same credential through Data Manager's `audienceMembers:ingest`,
an effect over the same `pronto_consent` rows for signed-in people, with the same lookup
at send.

### Events reach the lake at `/e`

The terminal batches `page` and `track` events in Segment's shape, one JSON object each:
`{message_id, type: "page" | "track", name, anonymous_id, user_id | null, at, properties}`,
with `at` an RFC 3339 time with offset. The door takes `POST /e` with `{batch: [event, ...]}`
of at most 100 events and 64 KB: past 64 KB the door answers 413, and anything else
malformed is a 400, which on the container targets Vector's decoder answers synchronously
(a refusal later in its pipeline would drop the batch behind a 200) and on Cloudflare the
Worker answers; nothing refused goes on.

An event carries no new browser identifier. `anonymous_id` is the session owner's id, the
guest id the app already mints, and `user_id` is the same id once the session is a person's,
so the identity join needs no `identify` event: a promotion keeps the id. Both are claims
the browser makes: `/e` is open, since `sendBeacon`, which carries the batch at `pagehide`,
cannot send an `Authorization` header. Its size and batch bounds stay, and `/e` is limited per client
address: on the container targets by Vector's built-in `throttle` transform, keyed on the
client address the door forwards in its header, and on Cloudflare by a Workers Rate
Limiting binding. Rejected: a custom Caddy image carrying `caddy-ratelimit`, a module and
an image to pin for what Vector already does. The worst a forged batch does is pollute the analytics; `/e`
reads nothing back, so nothing private can be read through it. `measurement` is
never asked. The one thing the terminal stores in the browser is an event whose owner was
still being minted when its tab was left: it is kept in that tab's `sessionStorage` and sent
by the tab's next load, as from that load's owner when it is a guest, and dropped when it is
a person, whom a guest never minted must not be taken for. The contract is in
[[../component-contracts#events-metaevents|component contracts]].

Nothing in the table leaves the cluster but one copy: `sayt rill@cloudflare` copies a
Cloudflare app's whole `lake.events` to the operator's machine, under
`.pronto/development/rill-cloudflare/runs`, where it stays until the next run replaces it.
Only an operator holding the events bucket's read key can make it, and whoever holds that machine
holds every event, so the copy is kept as the key is.

Vector's `http_server` source takes the batch, validates and batches it, and its `http`
sink hands it to the lake writer, which inserts into one `events(message_id, type, name,
anonymous_id, user_id, at, properties, received_at)` table. The catalog is a dedicated
Postgres database `lake` on the app's Postgres and the data a volume, which one writer
replica alone mounts (rolled out by recreation, since a k8s volume attaches to one pod);
several writers would need the files on object storage. Delivery is at-least-once: the terminal mints `message_id`, a retry after a writer
timeout lands a second copy, and every generated model reads `events` deduplicated by
`message_id` rather than the writer deduplicating, which would need a lookup on the hot
path. Events are loss-tolerant, unlike consent: a send that fails is not shown to the
reader, and the writer's absence never blocks the app's own requests. On Cloudflare the
Worker validates each event before sending it to Basin, which lands it in Parquet. Basin
cannot alter a stream's schema and drops a record that disagrees with it without a word, so
a release that finds a held stream's schema different from the lake's columns fails instead
of shipping a door whose events vanish.

### Rill and funnels

A funnel is declared in CUE (its steps as page paths or action names, the actor it counts
by, `anonymous_id` or `user_id`, and a window), and the generator writes it as a SQL model
over `events` deduplicated by `message_id`. A funnel counts an actor's best attempt: any
step-1 event may start a run, as PostHog and Amplitude count, because anchoring on the first
would undercount every returning visitor over a model that spans all time
([[../component-contracts#funnels-metafunnels|component contracts]]). Rill runs on its own
internal host under `launch`, reached by its operators through a port on the host's
loopback and never through the door, and not yet on the docker appliance or k8s, as decided
above; it reads the catalog as `lake_reader`, a role that can only `SELECT`, so a
compromised Rill cannot write the lake it reports on.

A Cloudflare app's operators run `sayt rill@cloudflare`: it reads the sink's Parquet over
R2's S3 API into a DuckLake on their machine, which the same Rill reads, and writes nothing
to Cloudflare. Its contract and the key's scope are in
[[../component-contracts#events-metaevents|component contracts]]: an R2 API token's S3
credentials with Object Read on the events bucket alone, the least Cloudflare offers. Each
run replaces the copy once its own is whole. Rejected: registering the files in a DuckLake
with `ducklake_add_data_files`, which would leave them on R2, where Rill, offline with baked
extensions, holds no key; a DuckLake whose `DATA_PATH` is on R2, which writes to the
production bucket; and an incremental copy, whose snapshot bookkeeping a full copy does not
need at an operator's scale.

### The country, regional consent and availability

The door passes the reader's country to the terminal and to `regions`, on every target that
has one. The regional tier comes first as a check that `@c15t/core` runs in omnishell's realm
under its lockdown, which decides whether its policy packs are the engine or only its data;
then the per-jurisdiction policy and presentation, derived from `ads.sell` and
`audience.children`; then `audience.regions` at the door. `ads.sell` itself, the TCF string,
is built when an app shows others' ads.

### Stores disclose

The generator writes Play's Data safety answers and the App Store's privacy manifest from
`ads`, `audience` and `privacy`, so the native hosts draw no second consent.

## Rejected

- **Google Ads API click-conversion uploads**: closed to new offline-conversion
  integrations since June 2026, and its Customer Match to tokens that did not already use it.
- **Server-side conversions without a declaration**, an app's own effect calling Data
  Manager: every app would rewrite the consent guard, the click lookup and the deduplication.
- **An analytics SaaS** (PostHog, Mixpanel, Amplitude): a second copy of every user,
  priced per event. PostHog self-hosted is ClickHouse, Kafka, Postgres, Redis and MinIO,
  with roughly 8 GB of memory at hobby scale.
- **stratif.io** for funnels: a Python and React service for what a generated SQL model
  and Rill's chart do.
- **RisingWave as the landing store**: it maintains views; it is not where raw events are
  kept. It may read the stream for live aggregates later.
- **A tag manager or CMP script in the app's document**: see above.
- **An on-call platform now** (PagerDuty, Opsgenie, or self-hosted GoAlert or OneUptime):
  rotations and escalation serve a team sharing a pager, which there is not, and a
  self-hosted one costs more to run than a small team's commercial seat. Grafana OnCall
  OSS, the most complete open one, was archived in March 2026.
- **vmalert and Alertmanager on gcp**: one rule format across both production targets, at
  the price of VictoriaMetrics and the pair running always-on beside Cloud Run; Cloud
  Monitoring already holds gcp's metrics and alerts on them with nothing to run.

The rest were argued in review and lost to one principle, simplicity over corner cases:
handle what is reasonable, and build no machinery for unusual consent sequences.

- **Grant revisions per owner, and a read RPC that confirms a grant before the tag
  loads**: they close a grant uploaded late after a revocation on another device, at the
  price of a counter, a third RPC and a round trip before every signed-in page's tag.
  Consent belongs to the browser instead, and the server's arrival order decides.
- **An erasure marker and a rewrite of the ledger's frozen input**: deleting the person's
  rows already stops anything pending; a marker the gate must read in every mode, and the
  one exception to a ledger that never changes, buy nothing more, since what was sent is
  the platform's. A scrub of the ledger would answer a takedown request, which pronto does
  not implement, and the ledger's unchanged key is what keeps a re-proposed conversion from
  being sent twice.
- **A bearer on `/e`, checked by `forward_auth`**: `sendBeacon` cannot carry it, so the
  last batch of every page would be lost, and an auth round trip would ride every event
  batch to protect analytics that hold nothing private. A per-address rate limit bounds
  the abuse.
- **Consent re-checked against in-flight requests**: one lookup right before the send is
  the reasonable bound.
- **Basin's Iceberg sink (R2 Data Catalog)**: creating it takes `--catalog-token`, a
  Cloudflare API token with Data Catalog and storage write that every release creating the
  sink would carry, while the R2 sink's credentials are minted by wrangler and held by
  Cloudflare. The catalog's snapshots and schema evolution are DuckLake's already, where
  the analysis runs. Given up: R2 SQL over the table, the catalog's compaction of small
  files, and Iceberg engines outside pronto (Spark, Snowflake, PyIceberg) reading it
  without a copy.

## Open

- Whether logs also go to the lake with short retention, replacing a log store.
- Which channel alerts go to first: email, or the chat the owner watches.
- Funnel steps over conversions and domain tables; cohorts.
- Customer Match eligibility for the advertiser accounts.
- Whether Data Manager's REST endpoint takes the self-signed `aud` bearer, or wants the
  `datamanager` scope through the token exchange and `X-Goog-User-Project`: a staging call
  under `validateOnly` settles it before the handler is relied on.
- How operators reach Rill on the docker appliance, k8s and the clouds: a port-forward, or
  a service behind the cloud's identity proxy.
  On k8s the writer's files are on a ReadWriteOnce volume, so a Rill pod reading them must
  share the writer's node through pod affinity, and while it holds the volume there a
  writer recreated on another node fails on Multi-Attach. Rill's image is amd64 alone, so
  the pod also needs an `amd64` nodeSelector, which an arm writer node contradicts. The
  options: a ReadWriteMany volume (or object storage) both mount; a reader replica of the
  files Rill owns; or Rill at zero replicas until an operator scales it up for a session.
  The catalog's `lake_reader` role is already reconciled; its managed secret lands with Rill.
- Whether a conversion Data Manager accepted and then failed to process should surface: the
  effect settles `sent` on the request's acceptance, and following its `requestId` to the
  processing's outcome would be a second, later read.
- Erasure's cascade over the person's consent, attribution and Conversion rows, a
  follow-up once the slices land (above).
- Sign-ups the terminal cannot see: a provider's sign-in by a guest that wrote nothing makes
  its account under a new id, and only the auth service knows it made one. Its answer
  saying so, or the airlock's conversion effect on the account's row, would count them.
