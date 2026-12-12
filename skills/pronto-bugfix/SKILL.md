---
name: pronto-bugfix
description: "Fix one defect in a Pronto app with Sayt's TDD loop and end in a commit: reproduce it as a failing check at the lowest layer that shows it, make that check pass, climb the gates to the layer where it was seen, commit. The unit you commit; merging, releasing and announcing are the user's to ask for."
---

# Pronto bugfix

A **bugfix** is the unit you commit. It is Sayt's TDD loop run over one defect,
and it ends in one commit. What happens to the commit — a push, a pull request,
folding it into a [change](../pronto-change/SKILL.md) — is the user's call.

It owns no document. The commit message is its whole record: no journal entry,
no brief edit, no seat panel. A defect that needs a design decision, a new
screen or a new relation is not a bugfix; say so and hand it to a change.

## 0. Preflight

The same as a change's: if the app is not bootstrapped, follow
[bootstrap](../pronto-change/references/bootstrap.md) first, then run
`sayt doctor`. A missing tier stops the bugfix; name it. Where bare `sayt` is
not on `PATH` (exit 127), run each verb as `mise x -- ./saytw <verb>` from the
app directory.

When a gate's message is the symptom, search [`llms.txt`](../../../../llms.txt)
(where Pronto is an installed release,
`$(mise where github:bonisoft3/pronto)/llms.txt`) for it before reading
Pronto's source.

## 1. Name the defect and its layer

State the defect as behavior: what a person does, what they see, what they
should see. Then name the layer it lives in, which picks the verb pair:

| Where it lives | Pair |
| --- | --- |
| `program.cue`, `ir.html`, markup bindings | `sayt generate && sayt lint` |
| handlers, units, hatches | `sayt build && sayt test` |
| the running app: rendering, flows, policy | `sayt launch && sayt integrate` |

## 2. Red

Write the check that fails because of the defect, at the lowest layer that can
show it: a handler unit test before a Playwright journey, a journey before a
manual walk. Run the pair and read the failure: it must fail for the stated
reason, not for a typo in the test. A defect no check can reproduce is a
finding to report, not a fix to guess at.

A symptom that appears after repetition (a counter that drifts, a cap that is
reached, a slot that stops working) is checked by driving the sequence the
report describes up to where the symptom shows, and asserting there; the first
wrong value one step in is not enough. A defect that shows only at a viewport
width (a label wraps, a count is pushed off the edge) is checked by a rendered
journey at that width and at a laptop width. Measure a wrap by geometry: a
label on one line has one distinct top edge among its client rects. The visual
gate is not that check: a label wrapping inside a 36px button passes it.

## 3. Green

Make the smallest edit that turns the check green and ping-pong the pair until
it exits `0`. Read the pair's own exit, unpiped: piped into `tail`, a
failed gate reports `0`. Fix the configuration when the configuration is what is wrong.
Never edit an emitted file; fix its source and regenerate. A layout fix that
widens one control can widen its track and push a sibling off the edge:
re-measure every sibling in that row at the same width.

Then climb: run each pair from the defect's layer up to the layer where the
defect was seen, in order, each until it exits `0`. A defect seen in the
running app ends with `sayt integrate`; while iterating on it,
`sayt integrate@host` is the faster loop when the app has the host tier
(`.mise.host.toml`), and the container `sayt integrate` is the last run. If
the container run cannot start (the Docker socket is denied, say), run
`sayt integrate@host` in its place and report the container run as not done,
with its error.

A handler test reads the state row, not what a binding draws. When the defect
is something a person reads on screen, read it on screen too: launch the app,
drive the reported sequence at the reported width and at a laptop width, and
look at a screenshot of each. If no browser can run, say so.

Stop any stack you launched once you are done with it
([bootstrap](../pronto-change/references/bootstrap.md#stopping-a-launched-stack)).

## 4. Commit

One commit holding the check and the fix. Its message names the defect as
behavior, the check that reproduced it, and the gates that now pass. Commit on
the current branch, with every tracked file a gate rewrote (`sayt lint`
rewrites `.pronto/facts/*.jsonl` when a stylesheet changes): read
`git status --short` after the last gate and again after the commit. Do not push, open a pull request, merge, or release unless
the user asks.

## Report

The defect, the check that reproduced it (with its red output), the fix, each
gate run with its exit status, the screenshots you looked at and what each
showed, and the commit hash. Name which `integrate` ran, container or host, and
say plainly when a layer above the defect's was not run or the on-screen value
was not read.
