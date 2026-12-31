# pronto

# Entry points

* [[verified-machine-handover|Verified machine handover]] — start here for the snapshot evidence work, live failures and independent Lean and Rust replay.

Writing an app needs these entries; the rest of this index is for when a gate or a lint names a document.

* [Agents](../AGENTS.md) - howto: Start here — time travel, the five languages, the lineage, the stack, the component split, machines, and the loop, in one screen.
* [Idioms](../idioms/README.md) - howto: One small compiled screen per concept — reduce, forms, fold, machine and time — to copy before reading a full app.
* [Bootstrap](../skills/pronto-change/references/bootstrap.md) - howto: the pinned seed phase that makes a repository a pronto consumer module with its sayt wrappers and toolchain.
* [pronto-change](../skills/pronto-change/SKILL.md) - howto: the outer loop an agent drives over a pronto app, one change (also called a turn) at a time — scope, sayt verbs, review by consequence, one simplify pass, evidence.
* [pronto-bugfix](../skills/pronto-bugfix/SKILL.md) - howto: sayt's TDD loop over one defect, from a failing check to one commit.
* [pronto-sprint](../skills/pronto-sprint/SKILL.md) - howto: the wrap after four changes — brief refresh, journal collection, the whole ledger, a verified release, the harvest.
* [pronto-epic](../skills/pronto-epic/SKILL.md) - howto: four sprints aimed at one launch — the press release written backwards in `prfaq.md`, then rollout and the campaign in `prfaq/`.
* [Claude Code commands](../commands/change.md) - howto: `/pronto:change` (alias `/pronto:turn`), `/pronto:bugfix`, `/pronto:sprint` and `/pronto:epic`, thin adapters over the skills.

# Reference

* [[interaction-components|Tab interaction components]] — author native Basecoat and Vercel components, bind rows and wire commands.
* [[native-ui-authoring-test|Native UI authoring test]] — evaluate catalog adoption, diagnostic recovery and replay in fresh LLM sessions.
* [[feature-flags|Feature flags]] — authoring, deployment defaults, evaluated values and operator overrides.
* [[admin|Admin]] — operator enrollment, authorization and analytics queried in the app's DuckDB Worker on Cloudflare.

Open one when a gate or a lint names it; the idioms already show what each describes.

* [Pronto](../README.md) - concept: A programming language whose source is markdown and whose compiler is an LLM, targeting an architecture in which whole classes of bugs cannot exist.
* [Philosophy](../PHILOSOPHY.md) - concept: The thesis that software is a loop of moving data, transforming data and updating invariants, and the classical works each part of pronto stands on.
* [Lean](../LEAN.md) - concept: Why a system made only of algebras suits LLMs and admits proof, and the theorem checked in Lean 4: a failed check is shown at its commit and stays shown, effects settle at most once, propagation ends by fuel.
* [Writing a pronto app](../GUIDE.md) - howto: The app author's tour — starting an app and running a change, the layout, the build loop, data modelling, screens, i18n, the capability bar, testing and release.
* [Pronto artifact spec](../SPEC.md) - reference: What a conforming brief.md, ir.html and program.cue contain, and the lints that enforce it.
* [The pronto prelude](../prelude.md) - reference: The component knowledge implicit in every brief-to-ir compilation — entities, durability, pipelines, screens, capability, identity, hatches, the team, the loop, tiers and tests.

# For contributors

How pronto works inside, what it decided and what it superseded.

* [Contributing to pronto](../CONTRIBUTING.md) - howto: Changing pronto itself — the two invariants, the commands, where a compiler check is declared, and where each subsystem is argued.
* [Pending](../PENDING.md) - metric: What pronto argues for and has not built, and what a measurement found that nothing has fixed, each checked against this tree on the date given.

## Subsystems

* [[../duckstream/docs/index|Streaming SQL compilation for DuckDB]] — pinned stock compilation, bounded typed-plan translation and checked generated-query artifacts.

* [[decisions/2026-10-20-duckstream-backend-contract|Streaming SQL backend contract]] — shared computation semantics, SQL feedback coordination, capability admission and a retained-snapshot DuckDB backend.

* [[decisions/2026-10-19-duckstream-runtime|Duckstream runtime]] — Conduit/Redis retirement design, recovery probes and Golaberto minibatches.
* [[automatic-verification|Automatic application verification]] — gate permissions, test paths, oracle classes and obligation inventory.

* [[decisions/2026-12-22-local-tool-views|Local tool dependencies by target]] — proposed runtime views for checkout tests.
* [[decisions/2026-12-19-machine-verification|Generated machine files and shared verification]] — machine file layout and proposed evidence reuse.

* [[cortex|Cortex machines]] — the app's screens over its Mecha machines, each a fold that reaches its machine through surface rows or plays it in place.

* [[cli|The CLI tier]] — command-line utilities as machines in CUE with pure Rust rules, interpreted under a thin native host, checked against XState and covered arrow by arrow.

* [The compiler and its review ladder](compiler.md) - concept: How a brief becomes an app — two model hops above deterministic rungs, what `cue export` emits and where it lands, what the bijection holds a person to sign, and how pronto reaches the parts it configures.
* [Component contracts](component-contracts.md) - concept: What each part of a pronto program — the app, the terminal, the cluster, the loop and the build graph — declares as its state, its capabilities and its surface, how data flows between them as one graph, and the dual-plane kinetic contract for universal time travel.
* [Types and identity](types-and-identity.md) - concept: What a field's value is and what an entity is: fifteen portable types, each equal exactly when its canonical strings are, and a minted type id with ordinals, so a name is a label nothing is keyed on.
* [Schema changes](schema-change-admission.md) - concept: What pronto admits when an entity changes — additions and retirements, never a rename, drop or retype — and the four readers that refuse the rest, each seeing what the others cannot.
* [The lattice](lattice.md) - concept: The durability ladder and the dimensions declared beside it — visibility, effect level, validation, fuel — how one writer per fact keeps the ladder free of merges, and which combinations the code refuses today.
* [Access](access.md) - concept: How an entity's declared access becomes the scope column, the tenancy-floor call and the policies at the cluster and the same rule in the browser, what a grant's role and a group allow, who stamps a row's owner, and how a reader inside an aggregate they cannot see gets an exact count.
* [Pipelines and schedules](pipelines-and-schedules.md) - concept: How a derived entity is kept from another's changes — a pure transform over an absolute read, delivered at least once into an idempotent sink — the shapes a program declares, when a value earns one, how a database function is called when its tables change, and how periodic work becomes rows.
* [Localization](localization.md) - concept: How an app's declared locales become catalogues, addresses, door redirects and crawlable documents, where locale-dependent code may run, and how text sorts — each gap a refusal before release, never a fallback that ships.
* [The design scale](design-scale.md) - concept: The value vocabulary beneath an app's design roles: rungs quoted byte for byte from vendored Open Props and Primer, a lint that refuses a literal wherever a rung exists, and a hatch with two checkable reasons.
* [daisyUI theme coverage](design-tokens.md) - metric: The finding design-tokens.test.ts prints when its reading of daisyUI's themes and its pin disagree.
* [[pronto-hmr|Pronto HMR]] — direct presentation sync, capability availability, deferred validation, and the launch guarantee.
* [Screens](screens.md) - concept: How pronto compiles a screen — what it derives from the markup, what it checks the markup against, and how each route's first document is rendered and cached.
* [Identity](identity.md) - concept: How a reader becomes someone — the visitor, guest and person the terminal shows, passkeys and the faces of a device's accounts, social sign-in and emailed codes through the `plugins/broker` pronto app on Ory Hydra + Kratos at `id.bonisoft3.com` (pairwise DCR, release-time/Electric branding, same-origin logo proxy), the OpenID Connect claims a session carries, and, planned, the ways under ⋯ More, recovery and step-up.
* [[decisions/2026-11-26-identity-on-first-write|Identity on the first owned write]] — proposed: subjectless public reads, transactional guest provisioning, and infrastructure-owned directory membership.
* [Release targets](release-targets.md) - concept: Where a program is released: each target in meta.targets becomes a sayt release@<target> rule carrying the whole app on one tier of mecha's ladder; pages, cloudflare, and docker are built, and the clouds and k8s are designed.
* [[cloudflare-entry-rollout|Cloudflare entry rollout]] - guide: verified archives, retained-asset rollback packages, local rehearsal and the Snapcards canary procedure.
* [Monorepo mode](monorepo.md) - reference: How an app runs against the platform's trees in the monorepo and the releases it pins in its mirror — `mise.local.toml`, `mise where`, the platform links its tests import through, the image switch, the escape rule, and sync's mirror gate.

## Decisions

* [[decisions/2026-12-09-opa-authorization|App authorization with OPA and whole-shape sync leases]] — proposed policy inputs, checked relational mappings, database enforcement and mux renewal.

* [[decisions/2026-12-29-incremental-core|One incremental semantics]] — accepted: every maintained relation is a Z-set circuit whose meaning Pronto.lean states once, authored as SQL and lowered at generation; a `no_std` core of pronto's own runs it from `tab` through `device` under a host that owns the disk, Feldera's open engine from `server` up; Lean replaying the ledger is the oracle, DuckDB checks the lowering, Electric and CDC are transports; SQLite leaves the CLI binary; the event store, the model factory, a Feldera binary per utility, generated triggers and an algebra authored in CUE are closed, Turso waits.
* [[decisions/2026-11-21-time-machine|The time machine]] — proposed, not scheduled: state keyed by its history and forked, tests as a prefix trie and a maintained view, deterministic interleavings across tiers, bayt executing, and pronto running its own loop.
* [[archive/2026-11-21-model-factory|The model factory]] — archived 2026-12-29, not scheduled: pronto as the control plane for post-training domain specialists on GPU islands up to about $1M plus CPUs; every app a gym, experts as build artifacts, frontier teachers as budgeted effects.
* [[decisions/2026-12-12-docker-free-host|A host tier that needs no Docker]] — proposed: where launch@host and integrate@host still reach for Docker (the PGlite build's fetch), the native SQL proof moved into the build graph beside the cluster, and what is left: crane for the PGlite build, the PGlite pass as a build check, and whether the host's PostgreSQL stays built on install.
* [[decisions/2026-12-11-generated-evidence|Generated evidence]] — proposed: the planner for every app, tours over lifecycle handlers, history-independence laws in differential testing, generated invariants, XState event cases with JSON Schema and CEL as the authoring surface, and CEL guards z3 reads.
* [[decisions/2026-11-21-proven-cortex|A proven Cortex]] — proposed, not scheduled: one framework theorem in Lean over a model that assumes maintained views, local obligations per app for z3, what pronto must build for the assumptions to hold, and the durable Mecha step as the first model.
* [[decisions/2026-11-27-pronto-cli|The pronto CLI]] — accepted, partially built (state on SQLite, recomputed): utilities of a few megabytes, with views, functions and charts compiled at generation time; purity from import-free WebAssembly through `wasm2c` (measured within 2× of C, faster than GNU uniq; QuickJS 129× slower); state and views move to the Z-set core of [[decisions/2026-12-29-incremental-core|one incremental semantics]], and SQLite leaves the binary with them.

* [[archive/2026-11-07-direct-presentation-sync|Direct presentation synchronization]] — built: declared development capabilities and source sync; live contract in [[pronto-hmr]].

* [[decisions/2026-10-28-integrations|Integrations through standard pieces and Pronto state]] — partially built: shared action/trigger host, target-specific live/demo behavior, and the responsibilities retained by Pronto.

* [[activepieces-hatches|Activepieces application hatches]] — app-owned standard pieces and CUE opt-in, generated package closure and isolated action runner.
* [[signals|Signals]] — a provider's public webhook as a word that a row may have changed, believed in nothing, with no code and no signature.
* [[rewrites|Rewrites]] — a path a client already calls, answered at a `/crud` path by the container door: Next.js's `rewrites`, a subset.
* [[edge-hatches|Edge hatch routes]] — trusted app-specific Worker routes, cluster database authority and public target configuration.

* [Review by consequence](decisions/2026-08-27-review-by-consequence.md) - decision, partially built: Levies ir coverage by what a write reaches — an update to a `tab` entity machine-checked only, one reaching `device` or above owing an ir element — with handler reach derived from the charts naming it, and an explicit write capability deferred.
* [Owner stamping](decisions/2026-08-31-owner-stamping.md) - decision, unbuilt: Moves a row's owner stamp from the apps' `default: "auth_uid()"` column defaults to an emitted per-table BEFORE INSERT trigger beside the policies, and narrows `#Field.default` to what a bare Postgres has, so the data-holding steps need nothing from the rules.
* [The next vocabulary](decisions/2026-09-08-the-next-vocabulary.md) - decision, accepted: Chooses the platform's next token layer — DTCG as the format, Tailwind's namespaces as the grammar, shadcn's names as the roles — for the names a model will write, of which only the contrast grading is built.
* [Pronto written in pronto](decisions/2026-09-27-pronto-written-in-pronto.md) - decision, unbuilt: The whole development loop in a browser tab — authoring, compilation, running and version control, with sayt's verbs run by an in-tab executor, inside an IDE that is itself a pronto app — none of which exists yet.
* [Cortex machines](decisions/2026-09-29-cortex-machines.md) - decision, partially built: Extending unbreakable statecharts to the backend — splitting client UI, relational transactions, streaming IVM / lake compute, and durable Level 4 orchestration into four pure-to-external tiers; DuckStreams without windows lower as PostgreSQL views until a streaming runtime exists (proposed).
* [[container-bridges|Container bridges]] - exposing an application container hatch to Airlock; SMTP recipe and callback ownership.
* [[isolate-hatches|Isolate hatches]] - a container of another shape: a Workers-format module pronto bundles once and serves with Deno, or as its own Worker on Cloudflare; pronto publishes one, `pronto/pdf`, that renders pdfmake documents.
* [External effects](decisions/2026-10-03-external-effects.md) - decision, partially built: How a machine reaches outside the cluster — a state invokes an external effect, the interpreter claims a ledger row and enqueues a Graphile job in the transition's commit, mecha's airlock runs the effect's Jessie handler against one declared sink through its Dapr binding, and the outcome returns through the interpreter as the machine's next event.
* [Units of work](decisions/2026-11-28-units-of-work.md) - decision, accepted: Four units, each closed by one sayt pair and owning one document — a bugfix commits, a change (the old turn) merges and writes the journal, a sprint of four changes releases and rewrites the brief, an epic of four sprints advertises and rewrites `prfaq.md`; replaces [Sprints](decisions/2026-10-29-sprints.md).
* [Agent onboarding](decisions/2026-10-14-agent-onboarding.md) - decision, partially built: What a cold agent needs to write its first pronto app inside a 128k context — an idioms package shipped and gated with the module, a first generate that compiles a hand-authored program, an author's card under 8k tokens, links that resolve in the mirror, and gates that refuse an app nobody can play.
* [Machine contracts](decisions/2026-10-15-machine-contracts.md) - decision, partially built: Rules out the races and stalls Truco's review found by construction — steps that hold their players, recorded time and randomness, rules declaring the inputs they read and the fields they write, and an app-independent lint that every event carries what its rules read, no reachable state is stuck, and every projected value fits its column — instead of simulating backends; Z3 deferred until a property needs it.
* [Releases by content](decisions/2026-10-16-releases-by-content.md) - decision, proposed: Replaces per-file revalidation, verified live-update releases and the edge's content addresses with the third for every target, so a page cannot run files from two deployments, a first visit never restarts, and a tab left open takes each deployment at the least disruptive level its changes allow.
* [Endowed Babylon](decisions/2026-10-22-endowed-babylon.md) - decision, accepted, partially built: The kinetic plane paints with raw Babylon in a worker whose globals are pruned to an allow-list and whose CSP forbids connections and stray code, while the simulation whose events reach a machine stays in the realm lockdown seals, since Babylon 9.31 cannot run sealed; a tamed facade and a name deny-list are rejected.
* [The kinetic machine](decisions/2026-10-23-kinetic-machine.md) - decision, accepted, partially built: the DOM plane (IVM, one to many) composes the kinetic plane (GGPO, few to few) through a `via kinetic` Cortex child that lifts app milestones at confirmed frames with their inputs; the HUD split by refresh rate, audio as a Jessie sound role, initials as a DOM-plane form, and 1v1 racing over GGRS on a data channel, its duel engine and netcode built.
* [Commerce through the airlock](decisions/2026-11-05-commerce-through-the-airlock.md) - decision, accepted, partially built: A print-on-demand app sells with no server hatch; an effect's origin being one literal is what stops it building.
* [verify@<target>](decisions/2026-10-27-verify-at-target.md) - decision, proposed: Post-release verification across live deployments on Cloudflare, Kubernetes, and GCP — fast HTTP asset & cold-cache sweep, one representative user journey per role/screen type, zero-tolerance network failure traps, and an airlock contract enforcing compensating rollbacks for write mutations.
* [Kinetic native targets](decisions/2026-11-04-kinetic-native-targets.md) - decision, accepted, partially built: Native targets split cleanly into Desktop (Bevy over Metal/DX12/Vulkan + Rust `winio` over AppKit/WinUI 3/GTK 4/Qt 6) and Phone (Google Filament over Vulkan/Metal + upstream DivKit on Android and iOS), both UI trees derived deterministically from Omnishell's screen markup, with glTF 2.0 + `EXT_mesh_gpu_instancing` stage buffers and the 60 Hz Jessie simulation kept in QuickJS/JavaScriptCore for cross-platform GGRS rollback parity.
* [Drive's roles and groups, and the origin of an event](decisions/2026-11-13-drive-roles-and-event-origin.md) - decision, partially built: A grant carries Drive's reader or writer role, an entity names the groups its rows are shared with and only the owner deletes or hands over, at the cluster; a mecha rule is XState's `{context, event}` whose event names its `_origin`, and a lifecycle guard reads the same field. States where each departs from its model. The terminal's seat for roles is unbuilt.
* [Secret fields](decisions/2026-11-16-secret-fields.md) - decision, accepted: A value a reader types once for an external effect, a Pix PIN, sealed by the page to the airlock's public key: a field flag whose column is always NULL, ciphertext alone in the request, the database and its logs, opened in memory just before the handler's call, and kept out of what the handler records by the handler's contract.
* [The Ory broker](decisions/2026-11-24-ory-broker.md) - decision, built: Why email codes, recovery, social providers and consent live in Ory Hydra + Kratos instead of hand-written protocol code; deployment contract lives in [Identity](identity.md).
* [The Ory broker — handover](decisions/2026-11-24-ory-broker-handover.md) - handover, live: `plugins/broker` is live at `id.bonisoft3.com` on Cloud SQL `broker-db`; staging apps need re-releasing for new pairwise Hydra clients, then Facebook and merge #2536.
* [[decisions/2026-11-30-admin-area|Admin inside the app]] — decision, accepted: One generated operator area using the app’s identity and groups, with analytics over authorized event reads; replacement for hosted Rill on Cloudflare. Its browser reads are replaced by the next record.
* [[decisions/2026-12-02-admin-server-queries|Admin queries on the server]] — decision, accepted: Analytics and Conversions run their SQL in the app's DuckDB query Worker and send the browser results, not files; operators are signed-in, allowlisted addresses verified by the broker or Google, enrolled on first visit, with no passkey step-up.
* [Telemetry — handover](decisions/2026-11-30-telemetry-handover.md) - handover, live: Where events, the lake, conversions, Rill and Basin stand on 2026-11-30, and the open direction for a generated /admin area inside each app, for the agent picking it up.
* [Telemetry, tags and consent](decisions/2026-11-22-telemetry-tags-and-consent.md) - decision, accepted, building in slices: One first-party collection path routed by Vector to stores that differ in retention, DuckLake for product events read by Rill and VictoriaMetrics and Jaeger for operations, dashboarded by Perses; tags are server-side destinations or run in an isolated tag frame, never in the app's document, and consent is a framework screen and a row checked at every send, failing closed; built: the tag frame, the consent bar, the click and consent rows, the declared conversions, events at `/e` into the lake and the Rill project with its funnels.
* [Jessie in the database](decisions/2026-11-05-database-jessie.md) - decision, partially built: Where app Jessie runs inside a transaction — validations, Mecha reducer steps and `state.functions`, pure fuel-bounded transformations a commit needs on plv8 and `pgl_step` — and the validation trigger's guarantees; asynchronous derivations stay computations.
* [The deno target](decisions/2026-11-26-deno-target.md) - decision, accepted, partially built: The browser tier outside the browser — the page's cluster under Deno behind a real port, HTTP/2 given a certificate, as a layered image, so a program stands in for a service in another stack's dev environment and tests; `deno compile` rejected for cache granularity; boot memory, persistence, rewrites and `verify@deno` open.
* [Session replay](session-replay-investigation.md) - investigation, open: Committed backend replay in the Docker Ping fixture, and the proposed manager for replaying reader sessions.
* [[archive/2026-11-28-feature-flags|Feature flags decision]] — built. Evaluator placement, store selection and rejected alternatives.

## Archive

* [[archive/2026-10-03-regenerable-mirror-design|golaberto's mirror is an installed app]] — built: the app regenerable in its mirror, the runtime by mise and CUE module; contract moved to [[monorepo]].
* [[archive/2026-10-28-activepieces-hatch|Activepieces hatch decision]] — built for local Docker/Compose; standard piece ownership, invocation isolation and supporting spikes.

* [Design: Pronto — AI App Builder With Constraint-Cascade Architecture](archive/2026-06-12-design-constraint-cascade.md) - decision, superseded: The startup-mode design — constraint-cascade generation and a scale-to-zero runtime against the prompt-to-app category — whose business analysis still stands.
* [A numeric stage](archive/2026-09-30-numeric-stage.md) - decision, built: A pronto rung for computation bloblang and Jessie cannot carry — a compute service fed by the lake, writing back through CRUD; proposed on JAX, revised to Jessie planning Wasm jobs on Deno.
* [DuckStream tempo and derivation invariants](archive/2026-10-01-duckstream-tempo-and-derivation.md) - decision, built: Replaces physical pipeline flags with application-level tempo (hot vs cold) and operator endowments, proving screen-mutation feedback loops statically in CUE and verifying SQL algebra via DuckDB AST serialization. Contract moved to [pipelines and schedules](pipelines-and-schedules.md#the-shapes).
* [Held seeds](archive/2026-10-02-held-seeds.md) - decision, built: Moves an archive of seed rows out of the program's CUE package into a JSON file judged by `cue vet` against the entities only when it or they change, after golaberto's 18,782-line seed made every evaluation of the program over ten times slower. Contract moved to [the guide](../GUIDE.md#seed-rows).
* [Web platform envelope](archive/2026-10-03-web-platform-envelope.md) - decision, built: Coordinates the shell metadata, HTTP door routing, and single-file bundling for browser chrome, crawlers, and LLMs — favicons, manifest, social cards, llms.txt, well-knowns, and preconnects. Contract moved to [component contracts](component-contracts.md#web-platform-envelope).
* [Jessie import](archive/2026-10-23-jessie-import.md) - decision, built: A Jessie module graph for kinetic engines, each module precompiled at build time by Endo's ModuleSource and imported by the terminal's SES Compartment; against a runtime parser, a linker of pronto's own and inlining by hand. Contract moved to [the kinetic host](https://github.com/bonisoft3/omnishell/blob/v0.84.2/docs/kinetic.md#a-jessie-engine).

* [[archive/2026-10-10-hatches|Hatches]] — built decision: derive effect levels and delivery, declare escape hatches, and review entities and machines by consequence. Contracts live in [[../SPEC|the artifact spec]], [[../GUIDE|the guide]] and [the terminal](https://github.com/bonisoft3/omnishell/blob/v0.84.2/docs/terminal.md).
* [[archive/2026-10-12-lifecycle-guards|Predicates belong to lifecycle transitions]] — built decision: guarded writes share the machine interpreter; access remains RLS.
* [[archive/2026-10-22-edge-drains|Drains where no stream runs]] — built decision: the page's and the edge's clusters call the drains and sweep the schedules themselves, bloblang left to the release's snapshot. Contract moved to [pipelines and schedules](pipelines-and-schedules.md#drains) and mecha's [drains and the clock](https://github.com/bonisoft3/mecha/blob/v0.84.1/docs/browser.md#drains-and-the-clock).
* [[archive/2026-10-28-unit-event-types|A unit's events are typed by the program]] — built: a 10 MiB size floor at the realm and agent seats; every other constraint comes from the payload `#Shape` each raised event declares.
* [[archive/2026-10-28-camel-bridges|Camel routes as container bridges]] — superseded: native Camel integration proposal; replacement rationale in [[decisions/2026-10-28-integrations|the integration decision]].
* [[archive/2026-11-24-broker-as-pronto-app|The Ory broker as a pronto app]] — built: Cloud Run 8-container deployment on `broker-db`, release-time/runtime branding and same-origin logo proxy; contract in [[identity|Identity]].
* [[archive/2026-12-02-deployments|Deployments]] — built: every deployment is the program unified with its tier's layer and its own, its whole configuration a section of one `config.json` chosen by `PRONTO_DEPLOYMENT`; contract moved to [[release-targets#Deployments]].
* [[archive/2026-12-21-reach-reads-by-exists|Reach reads by EXISTS]] — built: correlated reach predicates for shared entities and their children shipped as `806_read_reach.sql` and native `read_reach.sql` reconciliation; contract moved to [[access#Reach]].
