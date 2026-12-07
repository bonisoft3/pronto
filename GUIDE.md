---
type: howto
title: Writing a pronto app
description: The app author's tour — starting an app and running a change, the layout, the build loop, data modelling, screens, i18n, the capability bar, testing and release.
---

# Writing a pronto app

The author's tour of one app, from the first change to a release. What a
conforming `brief.md`, `ir.html` and `program.cue` contain is
[`SPEC.md`](SPEC.md); the component knowledge every compile assumes is
[`prelude.md`](prelude.md); a screen, in detail, is omnishell's
[`GUIDE.md`](https://github.com/bonisoft3/omnishell/blob/v0.49.0/GUIDE.md), and every attribute it may carry is
omnishell's [`REFERENCE.md`](https://github.com/bonisoft3/omnishell/blob/v0.49.0/REFERENCE.md).

## Starting an app and running a change

Pronto is a CUE module and a source distribution, not a CLI; the agent plugin
carries the installation knowledge, and the
[bootstrap contract](skills/pronto-change/references/bootstrap.md) is the seed
phase that ends in `./saytw setup`, `doctor`, `generate` and `lint`.

Everything after that runs in four units, each a skill on every host and a
command in Claude Code:

| Unit | The unit you | Skill | Claude Code |
|---|---|---|---|
| bugfix | commit | [`pronto-bugfix`](skills/pronto-bugfix/SKILL.md) | [`/pronto:bugfix`](commands/bugfix.md) |
| change (older name: turn) | merge | [`pronto-change`](skills/pronto-change/SKILL.md) | [`/pronto:change`](commands/change.md), alias [`/pronto:turn`](commands/turn.md) |
| sprint, four changes | release | [`pronto-sprint`](skills/pronto-sprint/SKILL.md) | [`/pronto:sprint`](commands/sprint.md) |
| epic, four sprints | advertise | [`pronto-epic`](skills/pronto-epic/SKILL.md) | [`/pronto:epic`](commands/epic.md) |

A change routes each obligation to the budget that can decide it — checkable
to a sayt verb, reviewable to a seat — and each step ends in a verdict. It
writes no state file: the tree is the state, and re-running the change resumes
it.

## The layout

An app is one directory. What you author:

| File | What it is |
|---|---|
| `brief.md` | the product-altitude source: what the app is today and the next sprint's changes; rewritten at the sprint wrap, edited by people at any time (`brief.html`, a fixed emitted page, renders it in the browser) |
| `journal.html`, `journal/*` | the reverse-chronological change log, authored by changes and read by people and models (dated entries and assets in `journal/`, collected at the sprint wrap) |
| `prfaq.md`, `prfaq/*` | the epic's press release and FAQ, written backwards from the launch, and the campaign built from it (landing page, social cards, screenshots, launch copy); rewritten at the epic wrap |
| `ir.html`, `ir/*.html` | the engineering design doc, pinned per compile (optionally composed from `ir/*.html` fragments) |
| `acceptance.md` | the flat checklist whose `{#accept-…}` ids every test and path cites |
| `DESIGN.md` | the design block in its frontmatter, the argument in its body |
| `program.cue` and the `.cue` files of its package | the program: entities, pipelines, screens, flows, tests, decisions (split into sibling files like `screens.cue` or `seed.cue` when large) |
| `shell/screens/<name>.html` + `.css`, or `markup:` in CUE | a screen: HTML at `files.html`, or a `markup` string for a component-bearing screen, which the writer emits there |
| `shell/handlers/*.js`, `shell/validations/*.js` | Jessie modules, one arrow function each |
| `pipelines/*.blobl`, `pipelines/*.browser.js` | a pipeline's transform and its browser twin |
| `messages/<tag>.json` | one message catalogue per declared locale |
| `services/database/sql/*.sql` | SQL beyond the derived DDL |
| `seed.json` | seed rows a tool produced, held as data ([Seed rows](#seed-rows)) |
| `tests/*` | the app's own tests and drivers, each declared as a check |
| `.mise.toml`, `mise.lock` | the toolchain, scaffold-owned |

`write.ts` emits the rest — the shell (`.pronto/shell/`), entry page,
stylesheets, migrations (`.pronto/database/migrations/`), `schema/entities.proto`,
`.pronto/docker/*`, `compose.yaml`, `bayt.cue` and `.pronto/bayt/`, `.say.yaml`,
`.vscode/tasks.json`, and the derived `program_*.cue` files that unify into the
program — each with a do-not-edit header and listed in `.pronto/manifest.json`.
Never edit an emitted file; edit what it derives from and run the writer.
`.pronto/` is the compiler's own record (`manifest.json`, `cel.json`,
`facts/*.jsonl`, `seeds.json`); root `identity.json` holds the identity snapshot
(see [Identity](#identity)).

Generation also bootstraps the app-root `AGENTS.md` when there is none, with
Pronto's two paragraphs: the file-discovery instruction, and where Pronto's
reference `llms.txt` is. From its first byte the file is the author's: it is
outside the generated-file manifest and generation never reads or writes it
again, so a reworded paragraph reaches only apps bootstrapped after it.

## Document splash

Declare `surface.splash` for HTML/CSS shown in the initial document, before
JavaScript or screen data loads. Keep the authored files beside `program.cue`
and embed their contents:

```cue
@extern(embed)

_splashHtml: _ @embed(file="splash.html", type=text)
_splashCss:  _ @embed(file="splash.css", type=text)

app: pronto.#App & {
    surface: splash: {html: _splashHtml, css: _splashCss}
}
```

`splash.html` is a static body fragment, for example `<p>Opening…</p>`.
The shell wraps it in `<div id="pronto-splash" role="status">` outside `#app`.
Scope its CSS to `#pronto-splash`; for a full-page cover:

```css
#pronto-splash {
  position: fixed;
  inset: 0;
  z-index: 1000;
  display: grid;
  place-items: center;
  background: #fff;
  color: #111;
}
```

Generation includes the fragment in the entry document and emits its stylesheet
as `shell/splash.css`. Edit the embedded sources, not those generated files.
The shell removes the splash when it presents the first screen, opens the
sign-in gate, or displays a startup error. Navigation and screen revalidation
never recreate it. This surface supports static HTML/CSS only: no scripts,
handlers, data bindings, or application-controlled dismissal. Generation rejects
active markup using the terminal’s markup rules; frames, embedded sheets, and
shell-owned ids are also refused. Its stylesheet
remains loaded after dismissal, so keep all rules scoped to the splash.

## The build loop

```bash
deno run --allow-read --allow-write --allow-run --allow-env \
  plugins/pronto/write.ts apps/<name>
```

`write.ts` derives from the emitted markup, re-emits and re-derives until a
fixed point, so a markup change reports errors about the previous markup on the
first run — run it again. Do not delete `shell/screens/*.html` to clear a stale
error: manifest cleanup removes what the last manifest listed and the current
bundle lacks, hand-authored handlers included; omnishell's guide has
[the recovery](https://github.com/bonisoft3/omnishell/blob/v0.49.0/GUIDE.md#the-writer-deleted-my-handler).

The verbs are sayt's, and every check lands under the verb whose layer it
needs: `lint` for anything that fails in seconds without executing the app
(`cue vet`, `check-facts`, `check-sql`, `check-mecha`, `identity.ts check`,
omnishell's `check handlers` and `check markup`), `test` for the app's behaviour against fixtures
with no live service (`tests/*.test.ts`, `check machines`, `check battery`),
`integrate` for anything that needs the cluster up (the migration replay, the
scheduled pipelines, visual lint). `sayt launch` brings the cluster up,
minting a local TLS pair on first run. An app adds a check as
`loop: surface: checks: <name>: {verb, cmds, note}` in its program, and one
that talks to the running app as `build: checks: <name>: {cmds, note}`, which
runs in a container beside the stack
([checks and verbs](docs/component-contracts.md#checks-and-verbs)); it never
invents a verb or a script nobody runs.

On the running shell, `?storybook` renders every screen × state against
fixtures — the review surface, where the dark twin is one more frame — and
`?clock=manual` stops the terminal's clock, which `__prontoClock.advance(ms)`
steps and `next()` jumps to the soonest wait, so a test asserts a timeout
rather than sleeping through one; `?tempo=` and `?seed=` pin motion and
randomness the same way.
`__prontoBusy()` reports the refreshes, held waits and syncing tables still
in flight, so a driver waits on `regions === 0` rather than on network idle,
which Electric's open shape connections never reach.

## Data

### Durability

An entity takes one durability, the cheapest that still holds — `tab`,
`device`, `server`, `live`, `offline`, defined in the
[prelude](prelude.md#durability). The emitter derives table, trigger,
publication entry, policy and the terminal's collection from that one word, so
a reviewer sees the cost someone chose, and a program promotes an entity by
changing it ([the lattice](docs/lattice.md#the-durability-ladder)).

### Access

Each cluster entity declares who may see and change its rows, as `#Access` in
`schema.cue`:

```cue
access: {scope: "private", owner: "owner_id", shared: {via: "note_share", on: "note_id", user: "user_id", role: "role"}}
access: {scope: "private", owner: "owner_id", groups: [{group: "finance", of: "company_id", role: "reader"}]}
access: {scope: "folder", parent: "Note", on: "note_id"}
access: {scope: "public"}
access: {scope: "internal"}
access: {scope: "group", group: "group_id", user: "user_id"}
```

The model is Google Drive's. `private` rows belong to their `owner` column,
optionally shared through a table (`via`, joined on `on`, granting `user`, or
the group its `group` column names, the Drive role its `role` column holds,
`reader` or `writer`) and, every row of the entity, with declared groups
(`<value of "of">:<group>`, the row's key where `of` is omitted), or read by
everyone and still written by their owner alone (`anyone: "reader"`, a
comment section); `folder` rows
inherit a private parent's access through `on`, role included; `public` is
read-only to anyone; `internal` is reachable by backend services alone;
`group` is the membership list, which a member reads and the service writes.
Only an owner deletes a shared row or names another owner, and is then its
writer. A writer edits its grants unless `shared: {writersCanShare: false}`.
What each mode compiles to, and why, is [access](docs/access.md).

### Field behaviour

Which fields any client may write is the field's, in Google's
[AIP-203](https://google.aip.dev/203) words, as Drive marks a file's
`modifiedTime` "Output only": the same for every caller, beside the roles
that decide who writes a row.

```cue
fields: [
	{name: "quote", type: "decimal", precision: 12, scale: 6, outputOnly: true},
	{name: "currency", type: "string", immutable: true},
]
```

`outputOnly` is set by the server alone: a value a client sends is cleared,
never refused, so a client's insert takes the default and its update keeps
the value. `immutable` is set when the row is created and never changed: an
update stating the same value passes, and one changing it is refused as an
invalid argument (400). A client is any role a token names but the
service's; machines, computations, seeds, migrations and the service write
both. A form, a chart's assign or effect, and a handler's
update that would write either against its behaviour are refused at
generate, and the store applies both before its optimistic row stands.
Neither is a key's, a generated field's, a retired one's or a row machine's
state field's, which a client moves the machine by writing, and a field is
not both ([access](docs/access.md#field-behaviour)).

### Validations

A rule a field or row CEL cannot state and a unique cannot encode is a
lifecycle guard: a Jessie predicate over the row and the rows its declared
references reach. The machine names which writes it guards.

```cue
state: mecha: rows: FavoriteRules: {
	entity: "Favorite"
	guards: "own-article": {
		src: "shell/validations/own-article.js"
		via: ["article_id"]
		note: "a reader cannot favorite what they wrote"
	}
	on: {
		insert: guard: "own-article"
		update: guard: "own-article"
	}
}
```

```js
({context, event}) => context.rows.article.every((a) => a.author_id !== event.row.user_id);
```

`via` lists the edges the predicate may follow: a field of this entity carrying
`ref` walks forward to the one referenced row, `"<Entity>.<field>"` whose
field refs this entity walks backward to every row pointing here, and
`"_origin"` walks to the sender's rows of the membership list (the
`scope: "group"` entity). `event` is
`{type: "insert" | "update" | "delete", row, _origin}`. `_origin` is who sent
the write, `user:<id>`, stated by the seat that runs the guard and never by
the row, and absent on a write the service makes; a rule that depends on who
is acting reads it, as a mecha rule reads its event's. `row` is the resulting row
on insert/update and the previous row on delete; `context.items` is `[]` on
insert and `[previous]` on update/delete; `context.rows` holds one array per
edge, keyed by the target table, and an edge may be empty. The answer is a
boolean; a refusal carries the validation's name (`refused.validation` in a
machine, `validation <table>.<name>` from the server). No clock, no draw, no
reads beyond `via`.

A lifecycle transition accepts `guard: "name"` or an ordered list of guard
names, followed by optional `actions`. Every named guard must be declared in
that machine and used by at least one transition. The entity's `validations`
map is derived from these declarations and cannot carry independent predicates.

Guarded server interpreters run `AFTER`: RLS has accepted the write, generated
columns exist, and related rows are read in that transaction. A false answer
rolls back the row and actions; a non-boolean is a program error. `BEFORE` and
`assign` are refused for guarded lifecycle machines. Relational actions run on
the server. A browser entity may have guard-only lifecycle machines; the store
checks all guarded rows before starting a local mutation batch. Access remains
RLS plus its browser visibility mirror, not a privileged Jessie guard.

`derive.ts` refuses, when the writer runs, a `via` that is no reference, an
edge from a server entity to a `tab` or `device` one, two edges to one table,
an edge to a table no screen reads and no form writes, a name a unique already
uses and a denied name in the source. A validation is an ir kind
(`data-kind="validation"`, `data-of` its entity), paired by the bijection like
a handler. The rung it fills is [the lattice's](docs/lattice.md#the-validation-ladder);
where it runs and when the server judges it are
[Jessie in the database](docs/decisions/2026-11-05-database-jessie.md#validations)'s.

### A count the reader is inside of

If the reader can see every row an aggregate is over, count them in a live
query. If they cannot — a favourite count over private favourites — declare a
`fold` pipeline whose sink carries the total and whose private `pair` table
tells each reader whether that total counted them; its fields are
[the fold's](docs/pipelines-and-schedules.md#the-shapes), and why nothing local
can tell is [access](docs/access.md#a-count-the-reader-is-inside-of).

### Seed rows

An entity's `seed` states the rows its store holds before anyone writes one: a
cluster durability renders them into `900_seed.sql`, a `tab` one into
`.pronto/shell/seed/*.jsonl`. Keep `program.cue` free of bulky inline `seed:` lists:
- When a database exists and the data is user-generated content (UGC) or
  operational state, favor SQL migrations (`services/database/sql/*.sql`) or
  runtime writes over static `seed:` declarations.
- When the rows are static CUE declarations, split them into a sibling
  `seed.cue` in the app's root package so reading `program.cue` does not pull
  the dataset into context.
- When the rows are a large archive a tool or crawler produced, hold them as
  data outside CUE evaluation in `seed.json` (`state: seed: src: "seed.json"`),
  since CUE otherwise unifies every stated row on every export, vet and check.

```cue
state: seed: src: "seed.json" // {"<Entity>": [row, ...]}
```

- Its rows go only to server entities, and render into `900_seed.sql` with the
  stated ones; an entity's rows are stated or held, never both.
- `derive.ts` judges them with `cue vet -d 'code.#Seed' . seed.json` — the same
  constraints a stated row meets — and then with the `beyond` checks. A bad row
  fails the writer, its path in cue's report (`Game.5.home_score`).
- The verdict is recorded in `.pronto/facts/*.jsonl` (`seed_vetted`) under a key
  over the file, the entities, `program_cel.cue` and pronto's `types.cue` and
  `schema.cue`, so a write that changed none of them does not judge again, and
  the file's `artifact` row makes `check-facts` refuse an edit the writer never
  saw.
- Write a row's constraints as its fields' types and `cel`. A constraint
  written on `seed` by hand is still applied, but the key does not cover it.

Why data, and why judged this way rather than in TypeScript or not at all, is
[held seeds](docs/archive/2026-10-02-held-seeds.md).

### Schedules

Periodic work is declared as `schedules` (`#Schedule` in `schema.cue`), and
mecha's [ticker](https://github.com/bonisoft3/mecha/blob/v0.49.0/services/ticker/README.md) turns each
occurrence into a row the app's pipelines read; how it wakes, what it
guarantees and how to choose a cadence are there.

```cue
schedules: "session-keepalive": {
	cron:               "*/5 * * * *"   // three touches inside a 15-minute session
	maxLatenessSeconds: 300             // never wider than the cadence
	emits: {entity: "SessionTouch", values: {status: "requested"}}
}
```

- `emits.entity` takes the ticker's five columns with
  `list.Concat([#tickFields, [...]])`.
- `concurrency` is `Allow` unless a second run would do damage; `Forbid` names
  a `done` entity and a filter that says the previous tick was answered.
- A table only the pipeline may read, such as the sessions' cookies, is
  `access: {scope: "internal"}`, and its rows still reach the change feed if it
  is `server`: keep a credential in blob storage and put its key in the row.
- `suspend: true` keeps a schedule declared and inert.

What the emitter refuses — each entity's durability, a target's clock — is
[pipelines and schedules](docs/pipelines-and-schedules.md#schedules).

### Drains

Work the database already does in SQL — a queue drained in batches, a
projection recomputed whole — is declared as `drains` and called when its
tables change, never on an interval:

```cue
drains: "team-profiles": {
	on:   ["team_profile_dirty", "day_tick"] // tables whose change wakes it
	call: "refresh_team_profiles"            // the RPC, as the service role
	body: batch_size: 50
}
```

An answer that moves with the date wakes on a schedule's tick table, as
`day_tick` here, a `#Schedule` emitting at local midnight:

```cue
schedules: "local-day": {
	cron:     "0 0 * * *"
	timeZone: "America/Sao_Paulo"
	emits: {entity: "DayTick", values: {}}
}
```

What the function owes the drain, and whose job the publication is, is
[pipelines and schedules](docs/pipelines-and-schedules.md#drains).

### Identity

An entity is a durable identity — a Cap'n Proto type id, with ordinals for its
fields — and no model mints it:

```bash
deno run --allow-read --allow-write --allow-run plugins/pronto/identity.ts mint apps/<name>
```

stamps every entity and field that has none and grows `identity.json`;
`identity.ts check` runs at lint and refuses a program that lost one. With the
ordinal, generate writes a new field's boundary cases after its `cel`, and
with the id a new entity's after its `invariant` (`admits: [0], refuses:
[-1]`; `identity.ts mint` run alone writes none); they are yours from then
on, and generate fails when the rule and they disagree. Where none derive,
state them
([examples](docs/types-and-identity.md#examples)). To drop a
field, set `retired: true` and leave it in place; to change a field's type or
name, retire it and add a new one
([what pronto admits](docs/schema-change-admission.md#what-pronto-admits)).

To change a live database, declare the change as a pgroll migration in
`code.state.migrations` while the entity does **not** declare it; once every
deployment has run it, fold the change into the entity and delete the
migration ([the two-step rule](docs/schema-change-admission.md#pgroll-migrations)).

## Screens

A screen is HTML the terminal interprets, with no build step and no component
per screen. Omnishell's [`GUIDE.md`](https://github.com/bonisoft3/omnishell/blob/v0.49.0/GUIDE.md) is the contract and
the rules that bite, and [`REFERENCE.md`](https://github.com/bonisoft3/omnishell/blob/v0.49.0/REFERENCE.md) is every
attribute and placeholder, [machines](https://github.com/bonisoft3/omnishell/blob/v0.49.0/REFERENCE.md#machines)
included.

## i18n

An app declares its locales in `meta.i18n`, one
[BCP 47 tag](docs/localization.md#locale-tags) each, with the URL segment it is
served under:

```cue
_catalogues: _ @embed(glob="messages/*.json")   // at the package's top level
meta: i18n: {
	default: "pt-BR"
	locales: {"pt-BR": path: "pt-br", "es-AR": path: "ar"}
	catalogues: _catalogues
}
```

`@embed` resolves against the directory it is written in, which is why the
catalogues, `messages/<tag>.json`, are embedded in the app and handed in
([catalogues](docs/localization.md#catalogues)). Markup names a message as
`{msg.key}`, or `{msg[column]}` where a row stores the key, as text content or
an attribute value, never CSS `content`; an element's `data-msg-plural` or
`data-msg-select` picks an arm of a message that is a map. Dates, times, numbers
and languages are the terminal's value formats
([where locale-dependent code runs](docs/localization.md#where-locale-dependent-code-runs));
currency and fixed-decimal display use an app renderer granted `Intl` via `surface.endowments`.

A screen opts into a localized address with `slug: "<key>"`, localizes its nav
word with `label: "<key>"`, and, on a route with no `:param` over no rows the
server holds, asks for one crawlable document per locale with `prerender:
true`; a route over public reads
asks to be rendered with its rows on request with `ssr: "ssr"`
([addresses](docs/localization.md#addresses),
[crawlable documents](docs/localization.md#crawlable-documents)). An internal
link names a route rather than a path — `<a data-route="<screen>">`, with
`data-param-<name>` for its params ([links](https://github.com/bonisoft3/omnishell/blob/v0.49.0/REFERENCE.md#links)) —
and a language switcher is the same link with `data-locale`.

A missing translation is refused, never shown in the default language: at
`cue vet` for a slug or label key, and by `check i18n` at `test` for the rest
([what it finds](docs/localization.md#catalogues)). Rows are not translated
([rows](docs/localization.md#rows-in-the-readers-language)), and `order=`
cannot order per language ([sorting](docs/localization.md#sorting)).

## The capability bar

An ir is designed against everything the terminal and the cluster publish, and a
decision against a capability the app plausibly wants is a Decisions entry; the
bar, item by item, is the [prelude](prelude.md#capability).

## Testing

The acceptance spine — `acceptance.md` ids cited by `data-accepts`, invariants as
prose with CEL — is [SPEC's](SPEC.md#acceptancemd), and `check-facts` warns
about an acceptance claim nothing has settled. What runs today is the app's own
drivers and omnishell's battery ([the ladder](docs/compiler.md#the-ladder)). An
acceptance driver walks the checklist against the running
app, each case citing the ids it realizes — `apps/truco/tests/acceptance.ts`
(standalone readers: the `bonisoft3/truco` mirror), declared as an
`integrate` check, drives the table under `?clock=manual`.
Omnishell's `check battery` (at `test`) runs
[the battery](https://github.com/bonisoft3/omnishell/blob/v0.49.0/docs/automated-tests-battery.md) over every handler
and validation module; `check machines` fires every arrow of every chart;
visual lint (at `integrate`) fails only on `critical`. The battery runs from
the committed `.bayt` closure: render it with the cue.mod-pinned `bayt`
(`bayt generate`) and commit `.bayt/` before the first integrate — no sayt
verb produces it. Every driver reads `APP_URL`
when set, so the same drivers can be pointed at any door.

## Release

A program names the targets it is released to in `meta.targets`, and each
becomes a `release@<target>` rule. Which targets exist, what `pages` bundles and
refuses, and how a tag deploys are [release targets](docs/release-targets.md).

```bash
sayt release@pages --snapshot   # build dist/browser/index.html and tag nothing
sayt release@pages              # bump the version, tag, and push the tag, which deploys
```

`sayt verify` is [agent-driven](SPEC.md#verify-is-agent-driven). To check a
released door, run an `integrate` driver with `APP_URL` set to it.
