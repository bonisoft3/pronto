# Idioms

The least a pure pronto app needs to show each concept working. The authored
files are `brief.md`, `journal.html`, `acceptance.md`, `DESIGN.md`, `ir.html`, `program.cue`,
`messages/`, `shell/screens/`, `shell/handlers/` and `tests/handlers.test.ts`;
everything else here is emitted by `generate` and is never copied or edited.

| Screen | Concepts | Read further |
|---|---|---|
| Counter `/` | **reduce**: a seeded `tab` row, a click, `from` telling buttons apart, a minted entity id | omnishell `GUIDE.md` (the reduce contract), `docs/types-and-identity.md` |
| Todo `/todo` | **forms**: `create` mints the key, `{now}` in a hidden `data-value`, a form inside an item updates that item; `device` durability; `{msg.*}` in two locales; state as an attribute CSS draws | omnishell `docs/data.md`, `docs/lattice.md`, `docs/localization.md` |
| Lights out `/grid` | **fold**: the row id is the datum, a CUE-computed seed, read vs heard, recompute absolutely and write differentially, total over any rows | omnishell `GUIDE.md` (rules that bite), `docs/data.md` |
| Timer `/timer` | **machine and time**: a `data-machine` chart, `after` on the terminal's clock, a draw by `then: {seed: true}` | omnishell `docs/machines.md`, `docs/data.md` (the step after) |
| Cascade `/cascade` | **a chart per row**: a list without a chart nests, in each item, a region of its own row (`data-filter="id=eq.{id}"`) holding a chart that alone writes `state`; a fold writes an intent column (`want`) the chart reads with an `always` arrow, so a cascade crosses rows and every move of `state` is an arrow the walk fires | omnishell `docs/machines.md` (machine or reduce, closed over the row) |
| Difficulty `/difficulty` | **derive, don't store**: one field holds the choice; each button's `aria-pressed` is a `data-project` `eq` against its literal, never a flag per button; a form inside the item writes the field | omnishell `REFERENCE.md` (derived columns), `docs/accessibility.md` |
| Feed `/feed` | **scroll observations**: `data-on-scrollend` hears native `scrollend` with `atEnd` against CSS `--scroll-reach`; a pure reduce marks the next ten rows without a hatch | omnishell `docs/machines.md#Scroll observations`, `REFERENCE.md` |

`tests/handlers.test.ts` loads a handler file as the value it is and calls it.
Replay any screen with `?clock=manual` and `?seed=`.

## Start an app

Bootstrap the app's directory as pronto's
`skills/pronto-change/references/bootstrap.md` says; it writes only there and in
mise's cache. Copy the authored files, change
them, and loop until each exits 0:

```sh
./saytw generate && ./saytw lint && ./saytw test && ./saytw integrate
```

Then launch it and use it as a person would, play the game or walk the flow,
and capture what you saw. The app is done when `integrate` exits 0 and using it
shows what the brief promised: a page written by hand or a test written around
the handlers is not the app. Rewrite the app's journal with the turn's before and
after, as the pronto-change skill says.


For packaged mentions/token editing, see [[../ui-sdk/README|Margin]] and [[../../plugins/pronto/docs/interaction-components|interaction components]]. That package has a trusted browser interaction boundary; the idioms app retains its hatch-free replay contract.
