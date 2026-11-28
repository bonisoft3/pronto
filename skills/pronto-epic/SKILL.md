---
name: pronto-epic
description: "Open or wrap a Pronto epic, the unit you advertise: four sprints (three to five with a stated reason) aimed at one press release written backwards from launch in prfaq.md. The wrap makes the press release true of the released app, rolls it out, and produces the campaign assets under prfaq/: landing page, social cards, screenshots, launch copy."
---

# Pronto epic

## What an epic is

A [change](../pronto-change/SKILL.md) is the unit you merge, a
[sprint](../pronto-sprint/SKILL.md) the unit you release, and an epic the unit
you advertise: four sprints aimed at one launch people are told about. As a
change owns `journal.html` and a sprint owns `brief.md`, an epic owns
`prfaq.md` and the campaign under `prfaq/`. Its closing pair is `rollout` /
`observe`: put the release in front of the people it is for, and read whether
it works for them.

Four sprints is the default, as four changes is a sprint's. Wrap after three or
five when the launch's natural boundary falls there, and say why in the cost
line.

The rules of a change hold: a verb adjudicates what a verb can adjudicate;
every step ends in a verdict; write no state. `prfaq.md` opens the epic and the
wrap's journal entry closes it.

## `prfaq.md`: working backwards

The epic starts from the announcement, written before the work as if the launch
had happened — Amazon's PR/FAQ. It is product writing, in the product's words,
with no mechanism in it:

- **Press release**, dated at the expected launch: a headline naming who it is
  for and what they can now do; a subhead with the one benefit; the problem as
  that person has it today; how the product solves it; a quote from the
  product's maker; how a person starts; a quote from a person who used it; the
  call to action.
- **External FAQ**: what a prospective user asks — price, platforms, privacy,
  what happens to their data, what it does not do.
- **Internal FAQ**: what the maker asks — why now, what it costs, the risks,
  the dependencies, what was left out and why.

Every claim the press release makes is one a person can check against the
running app. People edit `prfaq.md` at any time; the epic wrap rewrites it; a
sprint or a change never does. The brief's sprint plans are the road to it.

## When to run it

- **Opening:** when the app has no `prfaq.md`, or the last epic wrapped. Write
  `prfaq.md`, then have the sprint plan in `brief.md` aim at it. The press
  release is a taste decision with no unique answer: show the draft to the
  person and wait for their reaction before the first sprint plans from it.
- **Wrap:** after the fourth sprint since `prfaq.md` was last rewritten, or
  sooner when the press release is already true.

## The wrap

### 1. Hold the press release to the app

Walk every claim in the press release and the external FAQ against the
released app. Each claim maps to `acceptance.md` ids; a claim no id covers is a
finding. A claim the app does not keep is either built, cut from the press
release with the person's agreement, or carried into the next epic — never
announced.

### 2. Release and roll out

The epic's last sprint released and verified. Rolling out is putting that
release in front of the people the press release names: the production
target, its domain, the store listing, the stable tag. In Sayt the pair is
`rollout` / `observe`, but both names are only reserved today: until they are
built, rollout is the release's own publish to the production target followed
by `sayt verify` against it, and observe is reading whatever the app's
telemetry reports. Report observe as not run when there is nothing to read; do
not claim it.

### 3. Produce the campaign

Everything under `prfaq/` is built from the press release and the live
production app, so a campaign can run from the folder alone:

- `prfaq/index.html`: the landing page, built from `DESIGN.md`'s tokens and
  palette so it reads as the product's own, in both appearances, fluid from
  phone to widescreen; its call to action links to the production app.
- Social cards (`1200×630`) and a square variant, with the headline and a real
  screenshot.
- Screenshots and short recordings from the production app, phone and laptop,
  each showing one claim of the press release.
- Launch copy at three lengths — a one-line post, a paragraph, a long-form
  announcement — and the external FAQ as a page.

Every image is captured from the release, never mocked; every sentence traces
to the press release. Look at each asset before citing it.

### 4. Review the campaign

Launch the `product` seat **in the background** over `prfaq.md`, `prfaq/` and
the production app: a claim the app does not keep, a screenshot of a state the
app no longer draws, a landing page that reads as another product's. Fold
confirmed findings in before the wrap's entry is written.

### 5. Write the next press release

Rewrite `prfaq.md` for the next epic: the next launch, dated about four
sprints out. The announced press release survives in git history and in the
campaign assets that quote it. Then refresh `brief.md`'s plan toward the new
press release, as a sprint wrap would.

### 6. Record what it cost

Prepend `<article id="epic-YYYY-MM-DD">` to `journal.html`: the launch in one
paragraph with the landing page and social card, and one line of cost —
sprints, changes, bugfixes, wall time, claims cut or carried, and the reason
when the epic was not four sprints.

## Hand back

Report by step: step, gate, outcome. Name every claim cut or carried, every
asset produced with its path, whether rollout reached production, and what
observe read or that it did not run.

## What an epic does not do

| Not here | Because |
|---|---|
| A roadmap file | `prfaq.md` is the destination and `brief.md` the road |
| A sprint's wrap again | Each sprint already walked the ledger and released; the epic reads across them |
| Assets mocked before the release | A campaign that shows what the app does not draw is a claim the app does not keep |
| Marketing outside `prfaq/` | One folder is what a campaign is run from |
