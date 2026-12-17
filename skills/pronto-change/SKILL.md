---
name: pronto-change
description: "Drive one Pronto change, also called a turn: the unit you merge. One slice end to end — a design oracle when needed, Sayt as the mechanical gate up to integrate, a small consequence-based review panel, a live walk, a journal entry and a commit."
---

# Pronto change

Use this skill when the user asks to implement, deliver, review, or take a
Pronto app through its outer loop. A **change** is one slice end to end — one
screen or one relation with its oracle, gates, seats and live walk — and the
unit you merge. Earlier docs call it a **turn**; the words are synonyms.

It is one rung of a ladder of units, each closed by one Sayt pair and owning
one document:

| Unit | The unit you | Closing pair | Updates |
| --- | --- | --- | --- |
| [bugfix](../pronto-bugfix/SKILL.md) | commit | `build` / `test` (with `generate` / `lint`) | the commit |
| change | merge | `launch` / `integrate` | `journal.html` |
| [sprint](../pronto-sprint/SKILL.md) | release | `release` / `verify` | `brief.md` |
| [epic](../pronto-epic/SKILL.md) | advertise | `rollout` / `observe` | `prfaq.md`, `prfaq/` |

The working tree is the durable state. Do not create a state file, a phase
directory, or a second task tracker; the app's journal (`journal.html`, Rung 4)
is a log for people, never read to resume a change.

Pronto distinguishes two budgets. A command settles a checkable fact; an agent
reviews a decision whose consequences a command cannot judge. Never use an
agent to pronounce a command green, and do not spend a panel of agents on a
change whose only remaining question is mechanically decidable.

## The reference

[`llms.txt`](../../llms.txt) is Pronto's reference: `program.cue` and its
types, screens and bindings, each gate and how to run it directly, and what the
visual gate refuses. Where Pronto is an installed release it is at
`$(mise where github:bonisoft3/pronto)/llms.txt`, and the `AGENTS.md`
Pronto bootstraps says so. Read it before writing `program.cue` or a screen. When a gate fails,
search it for the message. Use the references and `llms.txt` as the contract.
Never read Pronto's or Omnishell's installed sources to find a fix.

## Bootstrap before the change

When starting or adopting a Pronto project, or completing an unfinished
bootstrap, read [the bootstrap contract](references/bootstrap.md) even if
`sayt` already works. Inspect the target's Pronto configuration and generated
toolchain, not just CLI availability; preserve an established project's module
and adapter choices. The agent owns this small seed phase: do not ask the user to
install a global CLI and do not invent a Pronto CLI. Once Sayt is running, CUE
is reached with `./saytw --script tools.nu cue`, never through an agent-plugin
installation path. Bootstrap does not select a terminal, cluster, or builder;
the selected adapters contribute their own tool requirements and Sayt rules.

## Model routing

Read [model routing](references/model-routing.md) before choosing phase models
or delegating. Use its host-specific dispatch contract and report substitutions;
the lead chooses the smallest route that can settle the actual risk.

## First green commit

Commit the requested slice after its last applicable gate in Rungs 1–3,
even if the change skips Rung 3. For a spec-only change, commit once
the oracle is ready and any required human decision is recorded.
Follow the [staging rules](#5-commit-and-hand-back).
Commit before waiting for reviews or starting integration so an interrupted
session leaves a recoverable change.

## 1. Rung 1 — Spec / Oracle (`product` seat)

Read the relevant brief, `ir.html`, `program.cue`, changed files, and the
nearest repository instructions. Run `sayt doctor` for a Pronto target before
depending on its toolchain. If a required tier is unavailable, report the
missing tier and stop instead of silently replacing the gate.

Classify the slice:

| Slice | Required work |
| --- | --- |
| A defect with a reproducible symptom | Not a change: run the [bugfix](../pronto-bugfix/SKILL.md) loop. |
| Mechanical or internal | Sayt verb pair and a focused implementation/review pass. |
| Visible surface | Design oracle (`product` seat), human decision if a choice is genuinely open, then Sayt. |
| Durable data, policy, pipeline, validation | Schema / Generate rung (`architect` seat) plus its mechanical gates. |
| Cross-layer or release-risk | Staged rungs (`product` → `architect` → `engineer` → `qa`) at the [review seat triggers](references/studio-seats.md). |

For a visible surface without an existing accepted oracle, read
[design tools](references/design-tools.md), generate a canvas or mockup, and ask
for human judgment before encoding a taste decision. `ir.html`,
not the canvas, is the contract that follows the decision. Skip this only when
the slice has no visible behavior.

When `brief.md`, `DESIGN.md`, `ir.html` framing/flows/storyboards, or
`acceptance.md` changes, **launch the `product` seat in the background**
([review seats](references/studio-seats.md)) and immediately continue to Rung 2
without blocking; where the host's subagent calls block, hold it for the first
green commit instead ([host adapter](#host-adapter)).

## 2. Rung 2 — Schema / Generate (`architect` seat in background)

When `program.cue`, `seed.cue`, `ir.html` topology (`entity`, `pipeline`,
`hatch`), RLS, or migrations change:

1. Choose each entity's durability for the person using the app, not for the
   request/response habit: shared rows people write are `live` (or `offline`
   when they must read with no signal), so writes show at once and survive a
   dropped connection; `server` only where `llms.txt` says the code or the brief
   forces it, with the reason in the journal.
2. Edit `program.cue` / `seed.cue` and run `sayt generate && sayt lint`. A
   nonzero exit is a failed gate; iterate until both exit `0`. Read each
   gate's own exit: piped into `tail` or `head`, a failed gate reports `0`.
3. Right after `sayt generate && sayt lint` are green, **launch the `architect`
   seat in the background** ([review seats](references/studio-seats.md)) and
   immediately continue to Rung 3 while it reviews in parallel (held for the
   first green commit where subagent calls block; see
   [host adapter](#host-adapter)).
4. Skip the `architect` seat when `program.cue`, `seed.cue`, topology, and
   hatches are untouched.

## 3. Rung 3 — Code / Unit (`engineer` seat in background + simplify)

Implement `shell/screens/*.{html,css}`, `shell/shared/*.css`, `shell/handlers/*.js`,
units/hatches, and unit/driver tests against the emitted contracts:

1. Use the `sayt build && sayt test` loop (`sayt lint` when bindings or static
   contracts change). Re-run the pair after every material change.
2. **Optional fast preview — Pronto HMR:** while shaping presentation, keep
   `sayt launch --watch` running in a separate session. A save to a screen's
   HTML or CSS is copied into the running stack with no regenerate and no
   rebuild; reload the browser to see it. It runs on the compose platform only
   (`launch@host --watch` refuses). It checks nothing: a preview that works is
   not a gate that passed, and a new entity, handler, chart or route still
   needs `sayt generate` and a relaunch. See
   [Pronto HMR](../../docs/pronto-hmr.md) for what it defers.
3. Delegate a self-contained implementation slice only when it can change a
   separate file set. Give the implementer an explicit target, acceptance gate,
   and ownership boundary. Keep cross-layer work with the lead so the cascade and
   generated artifacts stay coherent.
4. **Simplify once:** Once `sayt build && sayt test` are green, use an available
   host-native simplify skill or make one explicit simplification pass over this
   change's hand-written diff. Look for needless indirection, duplication, and a
   simpler expression of the same behavior. Respect repository comment discipline
   and generated-file ownership. Re-run `sayt build && sayt test`; if a
   simplification breaks a gate, undo only that pass's changes.
5. Make the [first green commit](#first-green-commit) after the applicable
   gates pass and before launching `engineer`.
6. **Launch the engineer review.** When `shell/`, units/hatches or drivers
   changed, launch the [engineer seat](references/studio-seats.md) in the
   background and proceed to Rung 4. If calls block, follow the
   [host adapter](#host-adapter) here even when no engineer review is due.

## 4. Rung 4 — System / Verify (drain background seats, `qa` seat, journal, and handoff)

Run the smallest final gate that proves the changed layer, plus `sayt
integrate` whenever the change affects an acceptance flow or rendered output.
Do not claim coverage that was skipped.

**Optional fast integrate:** when the app carries the host tier
(`.mise.host.toml`, which bootstrap writes), `sayt integrate@host` runs the
same batteries against the stack as host processes instead of containers. It
is the quicker loop while fixing what integrate found, and it is what
pull-request CI runs. The container `sayt integrate` stays the gate the change
merges on, because that is what `main` runs.

**No container tier:** when `sayt integrate` cannot start (`docker info` fails,
or the Docker socket is denied), run `sayt integrate@host` in its place and
report the container gate as not run, with its error. The host run is a named
substitute, never reported as the gate the change merges on.

Then use what the change built as a person would: launch it (`sayt launch`, or
`sayt launch@host` on the host tier, which prints the URL it serves and the
commands that reach its processes, as
[bootstrap](references/bootstrap.md#stopping-a-launched-stack) says) and play
the game, file the form, walk the flow the brief describes. A gate can pass an app nobody
can use; a person looking at it cannot. Capture screenshots of what you saw and
look at them: two states that look alike, such as an opened square drawn like a
closed one, are a bug. Look at every viewport the app declares, phone first: a
control that wraps or overflows at phone width is a bug even when `integrate
visual` passed. Walk a state that fills the layout too, such as a game in play
with its counters full, not only the state at rest: a counter that fits at rest
can overflow the phone width during play. Keep the stack up until `qa` has
reported: the fixes, the journal's screenshots and `qa` all need the running app.

A walk waits on what it asserts. A fold applies after the gesture, so a value
read straight after a click, a clock step or a write can be the old one: poll
each expected value until it matches or a timeout expires, and let a failed
click fail the walk. A unit test hands a handler its rows directly, so it
passes whether or not each region's `data-reads` names every table the handler
reads; the live walk is the check for that, and a change that adds a list or a
limit walks enough records to cross it.

**Collect review verdicts.** Combine findings from `product`, `architect`
and `engineer` with the playtest results. Include verdicts already returned
by blocking calls. Apply confirmed fixes together and re-run the owning
Sayt gates (max two revision rounds, escalate on a third flat round).

Write `journal.html` once the fixes are in and the gates they touched have
re-run green: it cites only screenshots that exist and gates whose exit you
saw, so an entry written before the gates is a claim nothing has checked. If
`qa`'s findings change the app, re-run the owning gates and update the entry:
the entry is the last edit before the commit. Maintain it as a reverse-chronological HTML
log (most recent entry first), never markdown, read by people and models for
what happened:
- **Product-centric `<header>`:** `<header>` always opens with a
  product-centric `<h1>` title (what the product is, never a single change or
  mechanism headline) and one paragraph saying what the product is, so a reader
  opening `journal.html` knows the product before scanning the log.
- **Change entries & dated composition (`journal/`):** Prepend this change's
  `<article>` entry at the top of the log showing the product and technical
  achievements with embedded before/after evidence (screenshots, recordings,
  diagrams, or gate output). Compose entries and assets under `journal/` using
  dated filenames (`journal/YYYY-MM-DD-<slug>.html`,
  `journal/YYYY-MM-DD-<slug>.png`), which the cluster serves under
  `/docs/journal/`.
- **No requirements, no collection:** The journal records what happened; a new
  requirement is an edit to `brief.md`, which the
  [sprint](../pronto-sprint/SKILL.md) wrap rewrites and a change never does.
  The wrap also deletes superseded entries and their `journal/` files from
  `HEAD` (git holds the full history); a change leaves earlier entries alone.

When acceptance IDs, test spans/drivers, user-visible behavior, or `journal.html`
changed, run the **`qa` seat** ([review seats](references/studio-seats.md)) to
verify that every acceptance check is genuinely falsifiable and the live playtest
and `journal.html` evidence match the running app.

Every seat review response across all four rungs must contain only actionable
findings with severity, file and line, failure scenario, and a suggested test or
gate. An empty report is an explicit no-finding verdict. The lead deduplicates
reports and rejects findings that a command already settles.

## 5. Commit and hand back

Stop the stack, as
[bootstrap](references/bootstrap.md#stopping-a-launched-stack) says: a stack
left running holds its ports and starves the next gate.

A change ends committed, whether or not the request mentions a commit: the
request to make a change is the request to commit it, and the last message
gives the hash, never an offer to commit. Commit the hand-written sources, `journal.html` and its
`journal/` files, and whatever `sayt generate` emitted, on the current branch
unless the person named another, until `git status` shows nothing of the
change's left over. For later fixes and the journal, use `git commit --amend`
only if `HEAD` is this change's own unpublished commit.
Otherwise create a new commit. Check `git branch -r --contains HEAD` and
treat uncertain publication as published.

Never commit local machinery: `.certs/` holds mkcert's
private keys, and `.task/` and scratch screenshots are per-machine. Ignore them
before staging: if `.gitignore` does not name them, add them, confirm each with
`git check-ignore -v <path>`, and read `git diff --cached --name-only` before
committing. Do not push, open a pull request or merge
unless the person asked; merging is the person's call, and `sayt integrate`
green on the commit is what they merge on.

Then report, as the last message: scope; the oracle decision or why none was
needed; each gate run with its exit status, in the order run; what using the app
showed, with the screenshots; seats run at each rung and their findings, and
seats skipped with the reason; the commit; actual model and design-tool routes;
and any remaining human decision.

## Host adapter

Use the host's native subagent facility for selected studio seats. Do not use
another host's command syntax, environment variables, or proprietary skill
names. `workflows/studio-review.js` is a Claude adapter, not a source of truth;
the role briefs and Pronto artifacts are portable.

If subagent calls block, defer the Rung 1 and 2 reviews. Immediately
after the [first green commit](#first-green-commit), launch the selected
`product`, `architect` and `engineer` reviews together in one message.
Re-request a review only when
a blocking finding from that seat changed code. Run `qa` separately in
Rung 4 after integration, the live walk and the journal.
