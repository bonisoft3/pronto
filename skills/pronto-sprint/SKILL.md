---
name: pronto-sprint
description: "Wrap a Pronto sprint, the unit you release: after four changes (three to five with a stated reason), refresh brief.md, collect the journal, walk the whole acceptance ledger, cut and verify a release, review across the changes, harvest the mechanisms and re-plan."
---

# Pronto sprint

## What a sprint is

A [change](../pronto-change/SKILL.md) (also called a turn) is one
engineer-week: one slice end to end, with its oracle, its gates, its seats and
a live walk. A sprint is four changes and a wrap, and the unit you release:
it closes on `release` / `verify` and owns `brief.md`, as a change closes on
`launch` / `integrate` and owns `journal.html`. Four sprints make an
[epic](../pronto-epic/SKILL.md), the unit you advertise.

The wrap is half a change, mostly mechanical, and it does what no single
change owns: the plan drifts, the journal grows, the acceptance ledger is
trusted rather than walked, and what the changes learned about the platform
stays in the dispositions.

Why four and not ten: ten engineer-weeks between wrap-ups is a quarter, and a
plan is stale long before that. Four is a month of engineer-weeks, which is
where a brief refresh, a journal collection and a re-plan pay for themselves
without becoming ceremony. Four is the default, not a law: wrap after three or
five when the plan's natural boundary falls there, and say why in the cost
line. The fixed default is what keeps cost lines comparable and plans
estimable; a count chosen afresh each sprint is neither.

[Bugfixes](../pronto-bugfix/SKILL.md) land between changes and do not count
toward the four.

The three rules of a change hold here unchanged: a verb adjudicates what a verb
can adjudicate; every step ends in a verdict; write no state. The sprint has no
file of its own. Its opening line is the rewrite of `brief.md` and its closing
line is the wrap's entry in `journal.html`, so a reader finds a sprint by that
entry and nothing new is introduced.

## When to run it

After the fourth change since `brief.md` was last rewritten, or sooner when the
plan's next item no longer describes what the app needs. Not after every
change: a wrap after one change is the change's own Rung 4 done twice.

## The wrap

### 1. Refresh the brief

Rewrite `brief.md` in place; `brief.html` beside the journal renders it, and
the journal never carries a copy. It says what the product is today, in the
product's words, and carries the plan: the next sprint's changes made
concrete, one slice each, and the rest left coarse. When the app has a
`prfaq.md`, the plan is the road from today to that press release; a plan item
the press release does not need is a question for the person, not a default.
Mark the changes this sprint finished. A plan item that no change will take is
deleted here, not carried. A person may have edited the brief mid-sprint; the
rewrite keeps what they wrote and plans from it.

### 2. Collect the journal

Superseded entries and their `journal/` files leave `HEAD`; git holds the
history. A capture taken before a visible change the sprint made (a rename, a
redesign, a strip that changed) is retaken from the live stack or dropped with
its entry. Every image the journal cites exists and shows what its caption
says; the `qa` seat checks this per change, the wrap checks it for the whole.

### 3. Walk the ledger

Every id in `acceptance.md` is walked once against the live stack in one pass,
in the order the ids appear, with two sessions where a line names two people.
A change walks its own lines and trusts the earlier ones; the sprint boundary
is where the whole ledger is due. An id that cannot be walked is a finding, not
a skip. Where the app carries an acceptance driver (`build: checks`), run it and
walk by hand only what it does not cover.

### 4. Cut and verify a release

The full gate chain from `sayt generate` to `sayt integrate` (the container
run, not `integrate@host`), then `sayt release --snapshot` locally, then
`sayt verify` against what it produced where the target can run locally, then
the tag on the merge commit. A sprint that cannot cut a release is not done;
name the gate that refused.

### 5. Review the sprint, not the changes

Launch the `product` and `architect` seats **in the background** over the
sprint's changes as a whole: `brief.md`, their journal articles, the decisions
the sprint added, and the dispositions it declined. The per-change seats look
at a slice; this pass looks at the seams between slices — a control named three
ways on three screens, a decision one change made that a later change quietly
undid, a cost accepted four times. Findings are dispositioned in `ir.html`'s
team-review section under the sprint's heading, as a change's are.

### 6. Harvest the mechanisms

Every trap that cost the sprint a relaunch cycle becomes a rule in the platform
reference (`llms.txt`), placed in the section it belongs to and phrased as a
mechanism, never as a changelog. Every seam the sprint worked around becomes a
line in `PENDING.md` naming whose pain it removes. Doing this once per sprint
is what keeps the reference free of recency bias; per change it would tilt
toward whatever broke last.

### 7. Record what it cost

Prepend the wrap's entry (`<article id="sprint-YYYY-MM-DD">`) to
`journal.html`: one line of cost — changes, bugfixes, wall time, defects found
by seats against defects found by the live walk, dispositions declined, and
the reason when the sprint was not four changes — and the harvest's pointers.
The next plan is estimated from the cost line, in engineer-weeks, one per
change.

## Hand back

Report the wrap by step: step, gate, outcome. Name the ledger ids that could
not be walked and the release gate if one refused. Then the next sprint's first
change starts with the plan's first concrete item; after the epic's last
sprint, the [epic](../pronto-epic/SKILL.md) wrap comes first.

## What a sprint does not do

| Not here | Because |
|---|---|
| A sprint file or board | `brief.md` opens the sprint and the wrap's journal entry closes it; the tree is the state |
| A retrospective document | The harvest and the cost line are the retrospective, in the places the next reader looks |
| A change's rungs again | Each change already ran its gates and seats; the wrap reads across them |
| A velocity metric | One change is one engineer-week by definition; the cost line records the variance |
| The press release | `prfaq.md` is the epic's; a sprint plans toward it and never rewrites it |
