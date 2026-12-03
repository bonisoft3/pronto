---
type: decision
title: "Feature flags: Flipt's files, unified in CUE, behind OpenFeature"
description: An app's flags are Flipt v2 YAML embedded into the program, where CUE unification checks only what pronto relies on (each flag's default, and every reference naming a declared flag), evaluated through OpenFeature by the runtimes from declarative references the compiler emits, with each flag's default carried in, so an app that declares no flag server runs on defaults and a declared Flipt server is infrastructure an app adds for live changes, failing loudly when it cannot be reached.
status: proposed
---

# Feature flags

Pronto has no flags. A variant shown to some readers, a percentage rollout, or a
switch that stops an effect in production each needs a release today. Flags are
also tangled with three things pronto is building: a replayed session must see
the flags its reader saw, an experiment is only readable if events carry the
variant, and assignment keys on the same `anonymous_id`/`user_id` as events.

## Constraints

- **Declared, never coded.** An app declares its flags; the compiler writes every
  evaluation. A config-driven format is preferred; a code interface is acceptable
  only inside generated code.
- **Defaults without a server.** An app that declares no flag server runs on its
  flags' defaults: a local launch, a test, a pages release. Live flag changes are
  a capability an app adds, not a dependency of the program. A replay runs on
  defaults only for such an app; otherwise it replays the recorded values.
- **No vendor to pay.** Pronto apps are GPLv3 or fully commercial, and under
  either the owner pays no vendor; moving to managed or paid services at scale is
  the owner's choice later.

## Threat model

A browser evaluating locally downloads the whole snapshot of its namespace: every
flag, variant, segment and constraint value, readable by any visitor. So a flag's
value is readable by its reader, and a value a reader must not see is a
[[2026-11-16-secret-fields|secret field]], never a flag. Segments served to
browsers hold no personal data or private allowlists (no emails or user ids), and
targeting that needs them is evaluated server-side. Flags for the airlock and
other server-only gates live in a separate namespace that never enters a browser
snapshot.

## Decision

**Flipt v2's file format is the declaration, and Flipt owns it.** An app's flags
are Flipt v2 YAML (flags, variants, segments, rollouts) beside its program, and
Flipt's UI writes the same files as commits. Pronto does not validate the format:
Flipt checks its own files. CUE embeds the files so the program can inspect them,
and unifies them with constraints on only what pronto relies on:

- **A default for every flag.** A boolean flag declares `enabled` and a variant
  flag declares `enabled: true` and a `default_variant` naming one of its
  variants (Flipt answers a disabled variant flag with no variant at all), so
  every flag has a value to carry when no server answers, and `generate` fails
  when one does not.
- **References name declared flags, in the right namespace.** A screen region, a
  rule or an effect that names a flag must name one the embedded files declare,
  as any other reference in the program must resolve. Screens and rules name only
  browser-namespace flags; the airlock and other server gates name only
  server-namespace flags.

Everything else in the files (segments, rollouts, constraints) is Flipt's to
check and pronto passes it through untouched. The constraints are pronto's own few
lines; nothing from Flipt's server repository, whose license is not
GPL-compatible (see Licensing), is copied into pronto.

**Runtimes evaluate through OpenFeature.** A screen region or an effect
references a flag as it references anything else in the program (a region shown
when a flag holds, an effect gated by a switch). The compiler stays data-only: it
emits declarative flag references and each flag's default into the shell's and the
airlock's configuration, and the omnishell and mecha runtimes make the OpenFeature
calls, so a provider swap changes runtime wiring, not compiler output. A Mecha rule
runs confined inside the database and cannot reach a provider, so a flag that
affects a rule is evaluated outside the transaction and passed in as a recorded
event field. A client write reaches the database straight from the browser, so
that field is the caller's claim: only flags from the browser namespace may
travel this way, and never one that gates security, authorization, entitlement
or a kill switch. CUE refuses a rule that reads any other flag; a server-trusted
flag in a rule waits for a trusted hop that stamps it before the transaction,
which does not exist. No app author writes an evaluation.

**Defaults are carried in; the server is optional, and failure is loud.** An app
that declares no flag server is wired to an explicit defaults provider and runs
every flag at its default. An app that declares a Flipt server for live changes
reads the flags from git and serves snapshots that Flipt's client evaluates in
memory (its Rust engine, compiled to WASM, MIT-licensed, running in the browser and
in Deno, which is what the airlock, the render server and the deno target run;
Cloudflare Workers forbid compiling WebAssembly at run time, so the Worker
bundles the module statically). When a declared server cannot be reached or its snapshot fails
to load, that is an error, never a quiet return to defaults: a kill switch flipped
in production must not re-enable an effect because an instance started during an
outage. A runtime refuses to start without a valid snapshot, and an effect gated by
a flag does not run while its flag has no valid value. OpenFeature's value
methods answer the call site's default on any evaluation error, so with a
declared server the runtimes call only its details methods and treat an error
code, an `ERROR` reason, or a provider that is not ready as a hard error; the
compiled defaults are served only by the explicit defaults provider of an app
that declares no server. After a first snapshot, a refresh
that fails changes no value: evaluation continues on the last valid snapshot, and
the provider reports itself stale through OpenFeature's `PROVIDER_STALE` status,
as flag SDKs do (LaunchDarkly keeps its last known values with no expiry). Pronto
adds no alert of its own and has no channel for one; the stale status reaches the
logs and traces like any other provider event. No flag call blocks a screen on a network round
trip. The browser's snapshot fetch goes through the app's own door, as the
terminal's `connect-src 'self'` policy requires, and the door exposes only the
read-only snapshot route of the browser namespace: Flipt serves every
namespace's snapshot, its UI and its management API on one server, so any other
path or namespace through the door is refused.

**Replay sees what the reader saw.** Without a declared server every flag is its
default, deterministic by construction. With one, evaluation is local against a
refreshed snapshot, so no flag answer crosses a server-response boundary the
recorder would see. The runtime records each resolved value, with its variant and
its position among the session's inputs, at the evaluation boundary, and a replay
feeds them back through an in-memory provider in the same order. The session
recorder ([omnishell's Sessions](https://github.com/bonisoft3/omnishell/blob/v0.45.0/PENDING.md#sessions)) is
unbuilt, so this is a prerequisite and not an existing guarantee.

**Events carry the variant.** An experiment is read in Rill by splitting events
on the variant the reader was assigned, through the same lake the funnels read.

## Licensing

Flipt v2's clients are MIT and its server is the Fair Core License 1.0 with MIT
as the future license: anyone may read, use, modify and redistribute it for any
use that does not compete with the author's business, which in practice is a
rival flag service, and each version becomes MIT two years after its release.

- **GPLv3 apps.** Flipt runs as a separate service the app reaches over the
  network, an aggregate rather than a combined work. Pronto embeds and inspects
  the YAML and runs Flipt's image; it never vendors files from Flipt's server
  repository, schema included, into pronto or a program, which FCL's
  incompatibility with the GPL would forbid. The client engine is MIT.
- **Commercial apps.** Flagging one's own product is not a competing use.
- **No payment.** The free edition carries the evaluation engine, the UI,
  environments and branch environments; merge proposals and commit signing need
  a paid key and are not used.
- **Exit.** Flags go through OpenFeature and defaults are compiled from CUE, so
  leaving Flipt is a provider swap: to flagd by translating the files, or to a
  Flipt release older than two years, which is MIT.

The one case outside these terms is pronto itself as a hosted platform exposing
Flipt's UI to other people's apps as part of its service, which reads as the
managed flag service FCL reserves for its author. Should that platform exist,
this decision is revisited for flagd.

## Rejected

- **flagd, in-process.** The close second. OpenFeature's own backend, Apache 2.0,
  under the CNCF and active (0.16 in 2026). Its definitions are one JSON document
  with a published JSON Schema, and its in-process mode evaluates that document
  itself with no server anywhere, Cloudflare included, which is the cleanest fit
  for a program that is its own artifact. It lost on two counts: it has no UI, so
  every change is a CUE edit or a screen pronto would build, and its targeting is
  hand-written JsonLogic where Flipt has segments and rollouts. Its in-memory
  evaluation of the definition, its one clear advantage, is not a constraint here:
  running on defaults is, and Flipt meets that through an explicit defaults
provider. It
  is the exit, and the answer if the hosted-platform case above arrives.
- **A CUE schema of Flipt's format**, Flipt's own or one pronto would write. Flipt
  owns its format and checks it; pronto only needs a default per flag and
  resolvable references, which unification over the embedded files already
  enforces, so a full schema would duplicate Flipt's validation and drift from it.
- **Flipt's server as the only source, without embedding the files.** Live
  changes still come from the server either way; what embedding adds is that
  `generate` checks each flag's default and resolves every reference, and that a
  target with no server has defaults to compile in.
- **Failing closed when a refresh fails**, so an effect gated by a flag stops
  until the server answers again: a flag server outage would become an outage of
  every flagged feature. A kill switch is served instead by each gated effect's
  flag defaulting to its safe state, and its change takes force once the server
  is reachable.
- **Translating Flipt's files into flagd's format at `generate`**, to keep flagd's
  in-memory evaluation behind Flipt's UI: two flag models and the drift between
  them, for an advantage the constraints do not need.
- **Evaluating with a backend's own SDK, without OpenFeature.** The purest
  config-only path, but switching backends would change the runtimes' wiring.
- **GO Feature Flag.** File-based and built for OpenFeature, MIT, but carried
  mostly by one maintainer.
- **Unleash.** Mature, but its server moves to AGPLv3 with v8 (its images stay
  Apache 2.0), and its flags live in its own database and UI, the opposite of a
  declaration.
- **GrowthBook.** The strongest experiment statistics, but a whole platform with
  its own database; the variant on events in the lake answers experiments here.

## Open

- **The declaration's grammar**: how a screen region, a rule or an effect names a
  flag, and how the compiler maps it to the OpenFeature call.
- **The evaluation context**: which reader attributes beyond the owner reach the
  targeting rules, and whether experiment targeting falls under a consent tier.
- **The variant on events**: a column, which changes the event contract and the
  lake's table, or a join against assignments.
- **Flipt's server per target**: how a release that declares live flags runs it,
  and where Cloudflare's snapshots come from.
- **Kill switches on effects**: whether the airlock evaluates a switch per effect
  and how fast a change reaches it.
