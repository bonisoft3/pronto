---
description: Drive one change (also called a turn) — the unit you merge — through the outer loop over a problem statement
argument-hint: "<problem statement>"
allowed-tools: Bash, Read, Write, Edit, Glob, Grep, Skill, Workflow, Agent, Artifact
---

# One change

The problem statement: **$ARGUMENTS**

## What a change is

A change is one slice end to end and the unit you merge; `/pronto:turn` is its
older name. Below it, `/pronto:bugfix` is the unit you commit; above it,
`/pronto:sprint` releases and `/pronto:epic` advertises
(`${CLAUDE_PLUGIN_ROOT}/skills/pronto-change/SKILL.md` has the ladder).

The inner loop is sayt's: pick the verb pair for the layer, ping-pong until
green, advance the cascade. It is total, mechanical and free, and it settles
everything a command can settle.

This is the outer loop. Its whole job is routing — `docs/decisions/2026-08-27-review-by-consequence.md`
splits every obligation into *checkable* and *reviewable*, and a change sends each
one to the budget that can decide it. Checkable goes to a verb. Reviewable goes
to a seat, bounded. Nothing else happens here.

Three rules hold for the whole change:

1. **An LLM never adjudicates what a verb can adjudicate.** If `sayt lint` has an
   opinion about the thing under discussion, run it instead of reasoning about it.
2. **Every step ends in a verdict, not prose.** Report the step, the gate, and the
   outcome. The next step reads the outcome.
3. **Write no state.** The change is resumable by re-running it: the artifacts are on
   disk (`brief.md`, `ir.html`, `program.cue`, the branch) and the verbs are
   idempotent. There is no phase directory and no `STATE.md`, because a second
   source of truth for where you are is a second thing that can be wrong. The
   app's journal (`journal.html`, Rung 4) is a log for people that no change reads to decide what
   to do.

## The reference

`llms.txt` is Pronto's reference: the program and its types, screens and
bindings, each gate and how to run it directly, and what the visual gate
refuses. It is `${CLAUDE_PLUGIN_ROOT}/llms.txt` in an installed plugin,
the repository root's `llms.txt` in the pronto monorepo, and
`$(mise where github:bonisoft3/pronto)/llms.txt` from inside a bootstrapped app.
Read it before writing `program.cue` or a screen, and search it for a failing
gate's message before opening Pronto's source.

## The rungs

Read `${CLAUDE_PLUGIN_ROOT}/skills/pronto-change/references/model-routing.md` for
the phase defaults and native dispatch contract, and
`${CLAUDE_PLUGIN_ROOT}/skills/pronto-change/references/studio-seats.md` for the four
review seats (`product`, `architect`, `engineer`, `qa`). Each seat is launched
**in the background** (`run_in_background: true` on Agent or async Workflow
invocation with `args: {context, ir, team, seat, routes}`) at the trigger in the
review seats table. Do not block the lead waiting for a seat before
starting the next rung. Address background seat findings when they report back
(with full context from the downstream work) and verify before handoff. Skills
that run in this conversation retain its model; report that actual route.

### 0. Bootstrap and preflight — abort gate

If this repository is not bootstrapped, read
`${CLAUDE_PLUGIN_ROOT}/skills/pronto-change/references/bootstrap.md` and perform its seed phase before
running the doctor. That contract is shared with Codex and Agy; this command
does not replace it with a Claude-specific installer.

Run `sayt doctor` and read which tiers are ready. If a tier this change needs is
missing, stop and name it. Do not route around a missing tool; `sayt setup` or a
fix to `.mise.toml` is the only move.

Run it as a tool call, not as a `!`-expansion in this file. An expansion happens
before the change starts, so a machine without the toolchain fails the command
itself and step 0 never gets to report which tier was missing — which is the one
thing it exists to say.

### 1. Rung 1: Spec / Oracle — escalation gate + `product` seat

When the problem statement is a defect with a reproducible symptom and no open
design question, it is a bugfix, not a change: run `/pronto:bugfix` instead.

Read `${CLAUDE_PLUGIN_ROOT}/skills/pronto-change/references/design-tools.md`.
Invoke the available `design` skill and put the change's visible surface on a canvas. Its job
is to write the oracle *before* the code exists — without it, "done" means
whatever the implementer decided it meant.

The canvas is not the contract. `ir.html` is. The order is: canvas → the human
reacts → the reaction becomes ir rationale (`brief.md`, `DESIGN.md`, `ir.html`
`#screens` / `#flows`). This is the one step a human is genuinely required for,
because there is no unique answer and no verb can score it. Stop here and wait
when a taste decision is genuinely open.

When `brief.md`, `DESIGN.md`, `ir.html` framing/flows/storyboards, or
`acceptance.md` changed, **launch the `product` seat in the background**
(`seat: 'product'`) and immediately proceed to Rung 2 while it reviews in
parallel. Skip Rung 1 only when the change touches nothing visible, and say that
you skipped it.

### 2. Rung 2: Schema / Generate — `sayt generate && sayt lint` + `architect` seat (background)

When `program.cue`, `seed.cue`, `ir.html` topology (`entity`, `pipeline`,
`hatch`), RLS, or migrations change:

1. Edit `program.cue` / `seed.cue` and run `sayt generate && sayt lint`. That is
   `check-facts`, `derive`, the ir↔program bijection and `cue vet` — the
   checkable schema budget, in full. Iterate until clean (max 3 passes; findings
   must decrease between iterations or escalate).
2. Right after `sayt generate && sayt lint` exit `0`, **launch the `architect`
   seat in the background** (`seat: 'architect'`) and immediately proceed to
   Rung 3 while it reviews in parallel.
3. Skip the `architect` seat when `program.cue`, `seed.cue`, topology, and
   hatches are untouched.

### 3. Rung 3: Code / Unit — `sayt build && sayt test`, simplify, + `engineer` seat (background)

Load the `sayt:tdd` skill and drive it over `shell/screens/*.{html,css}`,
`shell/shared/*.css`, `shell/handlers/*.js`, units/hatches, and unit/driver tests:

- name the **layer** the change actually lives in before running anything;
- pick the **verb pair** (`sayt build && sayt test`, plus `sayt lint` when
  bindings change) and announce it;
- ping-pong inside the layer until both exit `0`;
- fix config, not just code, when the config is what is wrong.

While shaping presentation, `sayt launch --watch` is an optional fast preview
(Pronto HMR, `docs/pronto-hmr.md`): run it in the background and a saved
screen HTML or CSS file reaches the running stack with no regenerate or
rebuild; reload the browser to see it. It runs on compose only
(`launch@host --watch` refuses), it checks nothing, and a new entity, handler,
chart or route still needs `sayt generate` and a relaunch. A working preview is
never a green gate.

For a self-contained slice, dispatch the `sayt:sayt-dev-loop` agent and let it own
the ping-pong. Whether to split Rung 3 across worktrees is a case-by-case call using
worktree isolation. When work from separate worktrees or branches comes back together,
merge only the hand-written sources — the brief, `ir.html`, the app's own `.cue`,
handlers, stylesheets and tests. Never merge a file `write.ts` emits: resolve a
conflict in one by taking either side, then re-run `write.ts` and re-pin the ir's
sha256.

Once `sayt build && sayt test` are green:

1. **Simplify — once:** Invoke the `simplify` skill exactly once over the
   hand-written diff. Re-run `sayt build && sayt test`; if the layer is not
   green, revert the simplification rather than repairing it.
2. **Commit the first green slice** as described under “First green commit” in
   `${CLAUDE_PLUGIN_ROOT}/skills/pronto-change/SKILL.md`.
3. **Launch `engineer` seat in background:** Launch the **`engineer` seat in the
   background** (`seat: 'engineer'`) and immediately proceed to Rung 4 while it
   reviews in parallel.

### 4. Rung 4: System / Verify — `sayt integrate`, playtest, drain background seats, `journal.html`, + `qa` seat

Run `sayt integrate`, plus the battery and whatever oracle the app carries. This
is the last checkable gate and it is not negotiable.

When the app has the host tier (`.mise.host.toml`), `sayt integrate@host` runs
the same batteries against host processes instead of containers: use it as the
fast loop while fixing what integrate found (it is what pull-request CI runs),
and finish with the container `sayt integrate`, which is what `main` runs.

Then use what the change built in a live browser, at every viewport the app
declares, phone first, and capture screenshots of what you saw. Keep the stack
up until `qa` has reported. Collect the verdicts from the background seats launched at Rungs 1–3
(`product`, `architect`, `engineer`) alongside any issues uncovered during
playtesting, apply all confirmed fixes in one consolidated pass with full
implementation context, and re-run the owning Sayt gates (max 2 revision rounds;
a flat count escalates).

Update `journal.html` after the fixes and their re-run gates (and again if
`qa`'s findings change the app), as
`${CLAUDE_PLUGIN_ROOT}/skills/pronto-change/SKILL.md` Rung 4 says, and run the **`qa` seat** (`seat: 'qa'`) over the acceptance
coverage, test drivers, live playtest evidence, and `journal.html`.

### 5. Commit and hand back

Stop the stack, as `${CLAUDE_PLUGIN_ROOT}/skills/pronto-change/references/bootstrap.md`
("Stopping a launched stack") says. Commit remaining changes on the
current branch unless the person named another. Follow the staging and
amend rules in section 5 of `${CLAUDE_PLUGIN_ROOT}/skills/pronto-change/SKILL.md`.
Never commit `.certs/` (mkcert's private keys), `.task/` or
scratch screenshots; `.gitignore` them. Do not push, open a pull request or
merge unless asked.

Report the change by rung: rung, mechanical gate, seat verdict, outcome. Name every
rung that escalated and every seat you skipped, with the reason. Never collapse
"nothing to review here" into "I could not look" — they are different outcomes
and a summary that merges them hides the second one.

Include actual model and design-tool routes, including host substitutions or
inherited choices; a requested model is not evidence that it ran.

## What a change does not do

Naming these because every general-purpose loop grows them, and each one is a
generic answer to a question this repo answers specifically:

| Not here | Because |
|---|---|
| A state file | The tree is the state; re-run the change; the journal is a log for people |
| Phase directories | The ir is the plan |
| A roadmap or milestone layer | The branch is the milestone; the brief and `prfaq.md` are the plan above it |
| App-kind detection | The app's own CUE says what it is |
| A verb this change invents | sayt has ten; anything else is `.say.yaml` or a direct command |
