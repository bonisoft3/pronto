---
type: decision
title: "Units of work: bugfix, change, sprint, epic"
description: Four units, each closed by one sayt pair and owning one document — a bugfix commits, a change (the old turn) merges and writes the journal, a sprint of four changes releases and rewrites the brief, an epic of four sprints advertises and rewrites prfaq.md.
status: accepted
---

# Units of work

The [sprint decision](2026-10-29-sprints.md) named two units: a turn, one
slice end to end, and a sprint, four turns and a wrap. Three things were
missing. "Turn" is a word no reader brings with them. Nothing was smaller than
a turn, so a one-line defect paid for an oracle, four seats and a journal
entry, or skipped the loop altogether. And nothing was above the sprint:
releases happened, but no unit owned telling anyone about them.

## The decision

Each unit is closed by one sayt pair and owns one document that it, and only
it, rewrites:

| Unit | The unit you | Closing pair | Owns | Default size |
| --- | --- | --- | --- | --- |
| bugfix | commit | `build` / `test` | the commit message | one defect |
| change | merge | `launch` / `integrate` | `journal.html` | one engineer-week |
| sprint | release | `release` / `verify` | `brief.md` | four changes |
| epic | advertise | `rollout` / `observe` | `prfaq.md`, `prfaq/` | four sprints |

- **bugfix** is sayt's TDD loop over one defect: a check that fails for it at
  the lowest layer that shows it, the smallest fix, the gates up to the layer
  where it was seen, one commit. It writes no journal entry and runs no seat;
  what happens to the commit is the person's call.
- **change** is the turn renamed: the same four rungs, the same background
  seats. `/pronto:turn` stays as a synonym so existing prompts keep working.
- **sprint** is unchanged except that its release is verified, and that
  bugfixes do not count toward its four.
- **epic** opens with `prfaq.md`, a press release and FAQ written backwards
  from the launch as Amazon's PR/FAQ is, and wraps by holding every claim to
  the released app, rolling it out, and building the campaign under `prfaq/`
  from the press release and captures of the release.

Every unit is a skill (`skills/pronto-<unit>/`), because Codex and Antigravity
load skills, not commands; the Claude Code commands are thin adapters over
them, except `/pronto:change`, which carries Claude's seat-dispatch details.

## Four, by default

Four changes a sprint and four sprints an epic are defaults, not laws. A wrap
may come after three or five when the plan's natural boundary falls there, and
the cost line says why. A count the model chose afresh each time would make
cost lines incomparable and give it a reason to wrap early when the next item
looks hard; a default with a recorded exception keeps both honest.

## Why "change"

`pr`, `mr` and `cr` each name one forge's review object; `change` is what
Gerrit and Phabricator call the reviewable unit and reads in any of them. It
is generic, but `/pronto:change` and `pronto-change` are namespaced. `patch`
and `task` were considered for the commit unit: `task` collides with Taskfile
and bayt tasks, and the commit unit is defined by its flow — the TDD loop on a
defect — so it is named for that.

## Open

- `rollout` / `observe` are reserved in sayt and unbuilt
  ([rollout / observe](https://github.com/bonisoft3/sayt/blob/v0.51.1/docs/2026-11-12-rollout-observe.md)). Until
  they are, an epic rolls out by publishing the release to its production
  target and running `verify` there, and reports observe as not run when the
  app has no telemetry to read.
- `prfaq/` is not served by the cluster and no gate checks it; the landing page
  is held to `DESIGN.md` by review alone.
