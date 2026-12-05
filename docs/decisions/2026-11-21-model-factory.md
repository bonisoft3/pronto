---
type: decision
title: "The model factory: pronto as the control plane for domain models"
description: Proposed, not scheduled — post-training of domain specialists (distillation, then RL, under a mixture of experts with frontier models as teachers) run on scattered GPU islands of up to about $1M each plus ordinary CPUs, with pronto coordinating rollouts, experts, teacher spend and releases, and every pronto app serving as its own RL environment.
status: proposed, not scheduled
---

# The model factory

Pronto has never had a path for heavy training: a frontier run's memory and
communication patterns belong to one tightly coupled cluster. This record
argues that the workload a domain business actually runs is a different one.
Pretraining is a purchase. What remains is distillation, post-training and
reinforcement learning of specialists, and that work is coordination and
dependency analysis over small units, which is pronto's ground. It rests on
[[2026-11-21-time-machine|the time machine]] as its primitive.

## The unit of compute

A frontier training replica needs hundreds of GPUs and a run needs tens of
thousands; no island of up to about $1M (one to four 8-GPU nodes) holds one.
Such an island does hold:

- a full replica of a model up to a few tens of billions of parameters, and so
  one island of a low-communication run in the DiLoCo family, whose islands
  exchange weight deltas every few hundred steps;
- an open-weights frontier-class teacher for inference, since a large
  mixture-of-experts model in FP8 fits on one 8-GPU node of recent memory;
- an RL rollout worker for any of the above.

Ordinary CPUs carry the rest: sandboxes, verifiers, test runners and browsers,
which is where agentic RL spends its time.

## Every pronto app is a gym

An RL environment needs valid actions, legal transitions, a reward and
realistic starting states. A pronto app already declares them: its schema and
constraints, its charts, verify's acceptance tests, and a production ledger
that replays deterministically. Fork production at a ledger position, let the
student act, and score it by whether the invariants hold and its folds match
what happened. A business building on pronto gets a domain environment as a
side effect of building its app.

Two refinements come from the same algebra as incremental maintenance.
Provenance (the semiring view in [[2026-11-21-time-machine|the time machine]])
names which actions produced the rows a reward reads, assigning credit per step
instead of per episode. An invariant relaxed to its distance from satisfied
shapes the reward: a near miss scores above a gross violation, while the
invariant itself stays exact at commit.

## The time machine in RL

- **Episodes start mid-history.** A snapshot is any reached state, so episodes
  begin where the signal is instead of at the start, as Go-Explore returns
  before it explores.
- **Rollouts share prefixes.** The prefix trie branches rollouts at decision
  points; each pays only for its suffix.
- **Reward hacking replays.** An exploit is a ledger prefix; it reproduces
  exactly and the fix is checked against that fork.

## Experts as build artifacts

Branch-Train-Merge (Li et al., 2022) and Branch-Train-MiX (Sukhbaatar et al.,
2024) branch domain experts from a shared base, train each without
communication, and merge them into a mixture of experts whose router alone is
trained jointly. That is island-shaped: an expert per island.

An expert's address is the digest of its base, data shards, teacher version and
recipe, as an action's is in bayt. Which experts are stale is a view over the
data ledger and those addresses; a changed shard or teacher retrains only what
it reaches. Evaluations are verdicts, promotion is a chart transition, and a
model ships by content with cohorts and rollback, as
[[2026-10-16-releases-by-content|releases by content]] already ship code.

## The teacher as a budgeted effect

Frontier calls are the expensive input, and pronto already records a model's
output as a row. Escalation is a Cortex chart: a deterministic verifier first,
then the student's self-consistency, then the open-weights teacher on an
island, then the frontier model only where those disagree or fail. A teacher's
answer is content-addressed and never bought twice; spend lands where the
student is uncertain.
[MeshLLM](https://github.com/Mesh-LLM/mesh-llm) is a candidate for the island
rung: it pools consumer GPUs behind an OpenAI-compatible API, and the answers
it returns are trusted only as far as their provenance can be revoked.

## Rollouts across islands

Islands generate rollouts tagged with the policy version that produced them; a
learner island consumes them. Policy versions are releases; a rollout is
admissible for a step only within a staleness bound, an invariant over a view,
with V-trace (IMPALA, Espeholt et al., 2018) correcting what the bound admits.
Islands are row machines with leases and deadlines on the ticker; a late
island's rollouts are reweighted or refused, never silently mixed in. What
crosses the network is an adapter or an expert, not a model.

## Tenant forks

The time machine's feedback loop forks a release for the reader who complained.
Its model analogue is an adapter trained on one tenant's ledger, on that
tenant's island, watched by a view of whether the complaint stops, and promoted
into the shared expert or retired. Data stays where it lives; only deltas move.

## Preconditions

- **Distill before reinforcing.** For small students, distillation from a
  strong teacher has beaten RL run directly on them (DeepSeek-R1, 2025). RL is
  the second stage.
- **Merged experts trail joint training.** Router training closes part of the
  gap; the record bets that per-expert incrementality is worth the rest.
- **Teacher terms.** Several frontier providers restrict training on their
  outputs; open-weights teachers do not.
- **Hermetic environments.** A reward is only as reproducible as the replay
  behind it; the time machine's hermeticity holes are reward noise here.

## Alternatives

- **Rent one cluster and fine-tune centrally.** Simplest while one team owns
  all data and compute. It gives up tenant isolation and per-expert
  incrementality, and every change retrains the whole model.
- **Hand-built RL environments**, as agent labs build them today. Each is a
  bespoke simulator that drifts from the product it imitates; a pronto app's
  environment is the product.
- **Frontier API alone.** No training at all; cost scales with every call
  forever and nothing compounds into an owned model.

## First step

One app's environment: fork its ledger, run an open-weights student against it,
and score episodes by its invariants and acceptance tests on CPUs alone. If
those rewards separate good actions from bad, every later layer — teachers,
experts, islands — has a signal to train on.
