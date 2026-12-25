Writing an app? Read only this file and the [idioms](idioms/README.md), copy from them, and open another doc when a gate's error names it. SPEC, GUIDE and the prelude are references for that moment, not reading before you write.

# Working in this repository

Comments: DRY, concise, HEAD-only, non-local only. No paraphrase, no TODOs, no changelog. Favor regression rationale in tests. Delete rot.

Docs: md + wikilinks, DRY. Live: modify, kill, archive at will. Argue the alternatives code cannot. Links resolve. Shape follows content. A dated doc is a decision record with a status; when it is built, its contract moves to the reference or guide and the record is archived. A component's docs/index.md is where its documents start; where a doc and the code disagree, the code is right and the doc is the bug.

Errors: do not swallow errors, only try/catch what you can resolve, fail loudly, no fallback paths, die instead of logging.

Dependencies: cross clear domain boundaries only; pin internal and external deps. Prefer reproducible, portable, relocatable choices.

# Writing a pronto app

Time travel: an app with no hatches replays. The same rows, events, `?seed=` and `?clock=manual` give the same screens, from a click back to a physics frame. Nothing grants it; it emerges from the rules below. A hatch is where it stops.

Five languages, one job each: pure functions (Jessie) compute, SQL holds data, IVM moves it, HTML/CSS presents it, statecharts coordinate. A handler that fetches, a screen that queries, a pipeline that decides: each is the wrong language.

Lineage: The Elm Architecture for the screen loop (rows in, updates out), durable functions (Temporal, DBOS) for work that outlives a request, differential dataflow for derived data, block-mode terminals for forms. Their invariants are ours ([PHILOSOPHY.md](PHILOSOPHY.md)).

Stack: PostgreSQL holds rows, PostgREST serves them, Conduit and Dapr carry changes, Electric syncs shapes into TanStack DB, PGlite stands in within a tab, DuckDB checks facts and folds, Caddy is the one door, SES confines handlers. CUE states it all.

Split: pronto compiles brief → ir → program.cue; omnishell is the terminal (screens, handlers, machines in the browser); mecha is the cluster (Postgres, sync, pipelines, server machines); sayt is the loop (setup … release); bayt is the build graph.

Machines: a statechart over one row's field. In omnishell (`data-machine`) it owns a `tab` or `device` row; in mecha it runs in a Postgres trigger and rolls back an illegal transition. Cortex composes mecha machines into browser sessions and commands. Prefer machines for lifecycle coordination with ordering, guards or deadlines, keeping pure algorithms in functions and each machine's state field under one writer. Assert behavior and effects as well as chart paths; don't add services just for coverage.

Bootstrap: yours to run, first, in the app's directory, as [bootstrap](skills/pronto-change/references/bootstrap.md) says; it installs into that directory and mise's cache, nothing global. Until it has run, no gate has.

TDD loop: sayt's. Pick the verb for the layer you changed (`generate` and `lint` for CUE and markup, `test` for handlers, `integrate` for the running app), repeat until it exits 0, then move up a layer. The exit code is the verdict, so run each verb in the foreground and wait for it: a gate you backgrounded has not passed. A hand-written page or a test written around a handler is not the app.

Done: a bugfix ends with its gates green and one commit. Any other task that changes an app ends with the four verbs green, then using what you built as a person would, screenshots as evidence, and `journal.html` rewritten: a rich HTML page (most recent entry first), never markdown, authored by changes and read by people and models for what happened. Its header says what the product is; each change prepends what changed (before/after screenshots, recordings, diagrams or gate output) and a sentence of what the app is now, composing dated entries and assets under `journal/YYYY-MM-DD-<slug>.*`. The journal carries no requirements and is never state a change resumes from: a new requirement is an edit to `brief.md`, which people edit at any time and the sprint wrap rewrites; the wrap also garbage-collects superseded entries and `journal/` files from `HEAD` (git keeps full history). A change does neither, and ends committed on the current branch with nothing of it left uncommitted and nothing pushed.

Units: a **bugfix** is the unit you commit (sayt's TDD loop over one defect, ending in a commit), a **change** (older name: turn) the unit you merge (closes on `integrate`, owns `journal.html`), a **sprint** of four changes the unit you release (closes on `release`/`verify`, owns `brief.md`), and an **epic** of four sprints the unit you advertise (closes on `rollout`/`observe`, owns `prfaq.md` and the campaign in `prfaq/`). Each has a skill (`pronto-bugfix`, `pronto-change`, `pronto-sprint`, `pronto-epic`) in the plugins for Claude Code, Codex and Antigravity; see the README.

Fast paths: `./saytw launch --watch` serves saved screen HTML and CSS into the running stack without a rebuild ([Pronto HMR](docs/pronto-hmr.md)); `./saytw integrate@host` runs integrate on host processes when the app has `.mise.host.toml`. Monorepo CI runs lint, test and `integrate@host`. Use `integrate` to check container wiring.

Files: you write brief.md, journal.html (plus dated `journal/*`), prfaq.md (plus `prfaq/`, once an epic opens), ir.html (plus optional `ir/*.html` fragments), acceptance.md, DESIGN.md, program.cue, shell/screens and shell/handlers; a do-not-edit header means emitted. Import pronto as `github.com/bonisoft3/pronto`. Leave `id` and `ordinal` out of a new entity: `generate` mints both. Keep `program.cue` free of bulky inline `seed:` arrays: favor SQL migrations (`services/database/sql/*.sql`) when a database exists and the data is UGC/operational, `state: seed: src: "seed.json"` for held server archives, or split static seed rows into a sibling `seed.cue`. A `cue vet` error names the schema.cue line to read.

Idioms: [idioms](idioms/README.md) is a small app, compiled at this release, with one screen per concept. Copy from it before reading a full app or the compiler.

Components: for mentions and token editing, use `surface.interactions` with `kind: "token-editor"`; for a single- or multi-value combobox (standalone or inside a dialog, with optional server-backed `query` row binding), use `kind: "sdk-combobox"`; use `kind: "sdk-calendar"` for generated date selection and `kind: "sdk-control"` for the reviewed control families; copy the declared bindings and SDK markup from [Margin](https://github.com/bonisoft3/pronto/blob/main/apps/ui-sdk/README.md). See [interaction components](docs/interaction-components.md) for the contract and supported slots.
