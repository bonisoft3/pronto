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
`sayt doctor`. A missing tier stops the bugfix; name it.

When a gate's message is the symptom, search [`llms.txt`](../../llms.txt)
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

## 3. Green

Make the smallest edit that turns the check green and ping-pong the pair until
it exits `0`. Read the pair's own exit, unpiped: piped into `tail`, a
failed gate reports `0`. Fix the configuration when the configuration is what is wrong.
Never edit an emitted file; fix its source and regenerate.

Then climb: run each pair from the defect's layer up to the layer where the
defect was seen, in order, each until it exits `0`. A defect seen in the
running app ends with `sayt integrate`; while iterating on it,
`sayt integrate@host` is the faster loop when the app has the host tier
(`.mise.host.toml`), and the container `sayt integrate` is the last run.
Stop any stack you launched once you are done with it
([bootstrap](../pronto-change/references/bootstrap.md#stopping-a-launched-stack)).

## 4. Commit

One commit holding the check and the fix. Its message names the defect as
behavior, the check that reproduced it, and the gates that now pass. Commit on
the current branch; do not push, open a pull request, merge, or release unless
the user asks.

## Report

The defect, the check that reproduced it (with its red output), the fix, each
gate run with its exit status, and the commit hash. Say plainly when a layer
above the defect's was not run.
