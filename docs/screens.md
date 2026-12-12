---
type: concept
title: Screens
description: How pronto compiles a screen — what it derives from the markup, what it checks the markup against, and how each route's first document is rendered and cached.
---

# Screens

A screen is a route's HTML and CSS at its declared `files.html` and `files.css`
paths (defaulting to `shell/screens/`), or HTML composed from a `markup` string
in CUE, plus what `#Screen` keeps about it:
the route, its forms, its storyboard states and paths, how many instances the
navigation stack holds, and how its first document is rendered. The markup is
the authority on what a screen reads and binds; the program is the authority on
what exists. pronto derives the first from the markup, checks the markup
against the second, and decides per route what a crawler and a first paint
receive. Writing a screen is omnishell's [GUIDE](https://github.com/bonisoft3/omnishell/blob/v0.57.0/GUIDE.md), and
every attribute it may carry is its [REFERENCE](https://github.com/bonisoft3/omnishell/blob/v0.57.0/REFERENCE.md).

## Presentation editing

Use `sayt launch --watch` for Docker. Native `launch@host --watch` is disabled.
Authored HTML/CSS saves reach the served paths directly, without a
resident compiler. Development configuration covers declared capabilities so new
bindings to them need no generation. Reload the browser to see an edit.

[[pronto-hmr|Pronto HMR]] defines the transport, configuration and caching
behavior, the validation deferred by watch mode, and what launch actually checks.
A working watch preview does not establish that the current source passed
Pronto's authoring gates.

Keep independently edited presentation bytes in files. CUE-authored `markup`
still requires generation. A region can reference a declared actor chart with
`data-cortex="cardRows" data-machine-ref="study"`, resolving the chart from
`setup.actors.cardRows.charts.study` in generated configuration. Editing the
screen does not reevaluate or substitute chart JSON into its source; changing
the chart declaration requires generation.

## Derived from the markup

`derive.ts` reads each screen through the terminal's own markup reader and
writes four projections into `program_derived.cue`, which unifies into the program:

- `reads`, every read the markup makes as the terminal routes it (`#Read`): its
  table, whether it is a `data-live` region, a reduce's `data-reads` or a
  named `data-read-*`, whether an enclosing region nests it, its route (`server`, `snapshot`, `whole` or `view`, from
  omnishell's `routeOf`), its filter's clauses as column and op, the tables its
  select embeds, its cap, and every column an order it can be in names;
- `writes`, every write it states (`#Write`), by table: a form, a chart's
  effect, and each region's reduces (`data-on-<event>`, a drag's
  `data-handler`) as op `reduce` on its table;
- `charts`, every terminal chart, naming its entity, field, states and effect
  writes;
- `files.handlers`, every module `data-handler` and `data-on-*` bind.

They are facts, never decisions. All four are required on `#Screen`, so a
screen the derived file misses fails the export, and so does an html file for a
screen the program no longer declares. A screen authored in CUE has no html
before its first export, so `markup` supplies empty projection defaults and `write.ts` re-derives
until the derived file holds what the emitted markup says.

**Two statements of one fact need a checker, or one of them derived.** Reads,
writes, charts and handlers are derived, so no check compares them: a rule comparing a
restatement with the markup would be grading a copy.

The same settled reads supply screen neighbourhoods in `ir.html`, including
their embedded relations. The collection reach used by chart checks also
includes write-only collections, so it cannot supply a screen's read
neighbourhood. Keeping the graph bounded to those reads makes a screen's data
dependencies visible without turning each screen into the whole schema. See
[[../SPEC|the artifact spec]] for the generated diagrams and regions.

### The reads decide how a table is read

Durability decides where data survives and how it stays current. The read
mode decides when and how much to load, derived from the reads already present
in the screens. Delaying an eager collection's first subscription still loads
the whole shape; a lazy read instead obtains the queried subset. No additional
app-authored loading mode is needed.

What the program concludes from the reads is CUE's: `read.cue` computes
`#App.#read`, every server entity's read mode with its reason, and it lands on
`#Entity.read`. Read tables can be **lazy**: the shape opens from now, then
each active query obtains the rows it needs. A broad query on another screen
does not force this screen to download the table.

The runtime chooses per query, using the existing filter, order, embeds and
carrier metadata:

- A maintainable query loads its subset and its embeds by key. Identical
  queries share a view, including nested queries. Distinct nested filters can
  issue distinct requests; this reduces unrelated rows, not necessarily the
  request count.
- A local whole or snapshot query demands complete snapshots of its base and
  embedded tables before evaluating. This includes unsupported predicates,
  unordered caps, unsupported joined keys and capped free-text ordering:
  Postgres collation and browser ordering need not choose the same rows.
- A `server` entity always executes its read through PostgREST and opens no
  remote subscription. Completed local commands request a fresh result.
- Offset paging, full-text search and other server-computed live queries use
  authorized change notifications without retaining dependency rows. Their
  initial catch-up and resets invalidate the result, as do changes to any
  dependency. Markup records hinted and nested dependencies; foreign-key
  column relations resolve through schema refs. A server-computed query no
  longer makes those tables eager.

A subscription retains its demands while active. A named read retains them
until it settles, even if its screen leaves. Releasing demand releases the
view, but does not promise immediate eviction of rows cached by Electric.

Entity-wide requirements remain **eager**: `offline` durability, folds and
the signed-in strip. Who may read a table is none, since a synced row is not
judged in the terminal ([access](access.md#reach)); nor is a validation,
which asks the server by key for what the terminal holds in part.
Keyed writes also require a key Electric can compare to load an unseen row;
unsupported keys keep their write targets eager. Opaque mutations that need
the complete table demand it when executed and retain that view for later
writes. Tables with no screen reads remain eager.

derive writes each mode and its first reason into the fact store as
`read_mode`, and `shell.yaml` names the lazy tables under `read`. An author
cannot override the derived mode. The terminal refuses incidental partial
collection reads by validation, visibility and fold code; query snapshot reads
instead acquire explicit completeness ([data](https://github.com/bonisoft3/omnishell/blob/v0.57.0/docs/data.md)).

## Checked against the program

Every check runs at the cheapest verb that can answer it, and the grammar's
rules belong to whoever publishes the grammar: `interpreter/lint.ts` states the
terminal's rules beside its vocabulary, and `check markup` runs them against
what the app emitted, so a terminal consumed without pronto brings them along.

| check | verb | judges against | refuses |
|---|---|---|---|
| omnishell `check markup` | `lint` | `.pronto/shell/`'s `schema:` and `routes:` | a table the program does not declare; a `data-filter` column its entity lacks; a slot that may bind more than one row; a format its column cannot carry; a machine write its column cannot hold; an item template that is not one element; a control no seam reaches; a link written as a path instead of a route; a comparison in braces (`{mines == 10}`), which no binding evaluates |
| omnishell `check handlers` | `lint` | the role each module runs in | a declared module that does not load in its compartment |
| pronto `check-facts` | `lint` | `.pronto/facts/*.jsonl`, through `invariants.sql` | a stylesheet redeclaring a token the shared layer owns; an `@import` nothing serves; a route the ir and the program spell differently; a literal where a rung exists ([the design scale](design-scale.md)) |
| visual lint | `integrate` | the running app | binding text such as `{col}` painted on screen, among its other checks ([visual lint](https://github.com/bonisoft3/omnishell/blob/v0.57.0/docs/visual-lint.md)) |

**A rule that reports the platform's own grammar as an error is not ready.**
The filter rule reads the one filter grammar (`parseFilterSpec`), where `limit`
is a cap and an embed path is the server's to resolve, not a column. A region's
own `data-filter` interpolates the enclosing row, not its own. A rule gates
only after it has run clean over every app, which is where both of those
false positives show.

**Check against published data, never a copy.** The columns, uniques, closed
value sets and routes reach the checkers in `.pronto/shell/`, derived from the
program, and the text formats in `terminal.cue`. A checker that hard-codes any
of them is the next thing to drift.

What no static rule can say: whether a filter matches any row
(`pinned=eq.maybe` is well-typed and matches nothing), whether the CSS makes a
state visible (visual lint), whether a reduce's conclusion is right (a
[test pair](compiler.md#the-ladder)), or whether `keep` is right and the states `paths`
claims are reachable, which nothing walks without a browser.

**The numbered rules.** The comparisons between a screen's markup and its
program carry numbers the code and its tests cite (`R2` in `lint.ts`); there is
no R4.

| rule | states | where it stands |
|---|---|---|
| R1 | a region reads only collections its screen declares | derived: `reads` is written from the markup, so there is nothing to compare |
| R2 | a filter names only columns its entity has | `unknownColumns` in omnishell's `interpreter/lint.ts`, run by `check markup` |
| R3 | a `data-form` is a form the screen declares, with exactly its fields | not built |
| R5 | every `{field}` placeholder resolves against the row that binds it | not built; visual lint sees the braces once painted |
| R6 | a browser-tier `create` form states the whole row | not built |
| R7 | a handler, renderer or shared stylesheet the markup names is declared | handlers derived into `files.handlers`; an `@import` nothing serves is `check-facts`'s; renderer names not built |

What is not built is found at hydrate instead ([pending](../PENDING.md#screens)).

## How a route's first document is rendered

A screen may opt into `streamMutationPrefix: true` to stream a stable server-data
prefix ahead of declared local mutation folds. Omnishell checks the supported
boundary at render time; an unsupported dependency keeps full buffering. The
admission rules and limitations live in [omnishell/docs/renderer-lifecycle](https://github.com/bonisoft3/omnishell/blob/v0.57.0/docs/renderer-lifecycle.md).

pronto owns the policy: which routes are rendered where, and what the door and
a crawler are told. omnishell owns the mechanism: rendering a document anywhere
a DOM exists, and the shell taking it over where it stands once it boots
([screen updates](https://github.com/bonisoft3/omnishell/blob/v0.57.0/docs/screen-updates.md#a-pre-rendered-page)).
The policy is a screen's `access` (`"public" | "private"`) and `ssr` (`"spa" | "ssg" | "ssr"`), both derived from the program unless explicitly narrowed:

- `access` defaults to `"private"` when `auth.required` is true, when the screen declares forms (`len(forms) > 0`) or writes to server entities, or when every top-level live region reads a restricted server entity (`access.scope != "public"`). Otherwise `access` defaults to `"public"`. A screen with no server writes or restricted-only top-level reads that still requires sign-in (such as an entry shell redirecting to a signed-in editor) sets `access: "private"`. Declaring `access: "public"` on a screen under `auth.required: true` or with restricted-only top-level reads is refused.
- `ssr` defaults to `"ssg"` when `prerender` is true, `"ssr"` when `access == "public"` and the screen has at least one top-level live read of a public server entity, and `"spa"` otherwise.

| `ssr` | `access` | top-level read scope | rendering | caching | crawler | in this tree |
|---|---|---|---|---|---|---|
| `ssg`, `prerender: true` | `public` | none the server holds, each region naming the row it shows first | one document per locale at generate: the screen before its first read | file through a template, a hash of the file as its ETag | indexed; title, canonical, hreflang and OpenGraph | built |
| `ssr` | `public` | at least one `public` (mixed or purely public) | on first request, public regions drawn from guest reads and restricted regions left empty until the client store boots | provisional stream: `no-store`; admitted completion: `public, no-cache`, ETag | indexed; title, canonical, hreflang and OpenGraph from rows | built |
| `ssr` | `private`, or all top-level reads `private`/`folder` | `private`, `folder` | per session under row-level security | `private, no-store` | `noindex` | refused at emit ([pending](../PENDING.md#screens)) |
| `spa` | `public` or `private` | any | the entry shell; the store takes over | shell only | indexed if `access == "public"` and static; excluded from `sitemap.xml` if `access == "private"` | built |

Public visibility is required for shared caching and is derived from
`access.scope`, never declared a second time ([[access]]). The renderer also
checks coherence and durability: a public request-only `server` read does not
authorize retaining the document. The implemented admission contract is
[omnishell/docs/renderer-lifecycle](https://github.com/bonisoft3/omnishell/blob/v0.57.0/docs/renderer-lifecycle.md). A read nested in a region
(`nested` in the derived reads) is under whatever row encloses it, and a `tab`
or `device` entity has no scope, since the browser holds it. A screen with both
public and restricted top-level regions (`access: "public"`) renders its public
regions on request and leaves restricted regions for the client to fill once
authenticated; a screen whose top-level server reads are all restricted derives
`access: "private"` and `ssr: "spa"`. Rendering early moves content earlier, not
interactivity: the client bundle still loads, after the document has painted.

A route whose first view reads rows is rendered with them or not early at all.
Drawn before its reads land, its lists fill once the shell takes it over and
push down whatever follows them: golaberto's `/campeonatos` measured a layout
shift of 0.12 prerendered, and its home 0.74, against 0 for each rendered on
request. So `#DefaultTerminal` refuses `prerender` on a `private` screen or a
screen reading any entity the server holds, naming them. A `tab` or `device`
read is the browser's, and the terminal draws a prerendered document from an
empty store, so a tab entity's seed arrives with the shell as the server's rows
do, and a device entity's rows are each reader's own: the terminal's renderer
refuses a prerendered route with a region that draws nothing until its read
lands, and draws one that names the row it shows until then (`data-empty-row`)
from that row, which the reader's own replaces in place. truco's rules are the
case: they name the variant in force, from a fallback match. Drawing a tab
entity's seed into the document was the alternative; it buys nothing `ssr` does
not already draw, and a device read would still need its fallback row.

**`ssg`.** `prerender` and `ssg` imply each other, and `prerender` refuses a
route with a `:param`, because the rows an `/article/:slug` needs do not exist
when the build runs, a `private` screen, and a route reading rows the server
holds, as above. The emitter lists `documents<address>/index.html` for
every address of every prerendered route, in an app no sign-in walls, and
`write.ts` has the terminal render them (`terminal.surface.documentRenderer`,
`omnishell render documents`, under the config and lock
`terminal.surface.documentConfig` names) from the tree it has just written,
holding what it rendered to the list. Each is the app's entry with the screen in its mount
as it stands before its first read lands (`data-state="loading"`, no empty
note), the strip a guest sees, `lang`, `dir`, a `<title>` from the screen's
`h1`, and its canonical, `hreflang` alternates, `x-default` and OpenGraph.
Nothing at generate knows the origin those are absolute against, so they are
spelled after the sitemap's `{{$o}}`, and each document declares it as
`sitemap.xml` does: the emitter hands both to `write.ts` in the document's
entry, the terminal renders with the one, and `write.ts` writes the other ahead
of the document, any other `{{` in it written as the template's own literal of
it. The door answers them at `/srv<address>/index.html` through Caddy's
`templates`, so the origin is the deployment's `ORIGIN`, which the door holds
as `{$ORIGIN}` and never reads off the request: it answers any Host
([mecha's proxy](https://github.com/bonisoft3/mecha/blob/v0.57.0/docs/proxy.md#the-origin)). In
development that is `https://localhost:<port>`, on the port the door binds.

**`ssr`.** A route whose `ssr` is `"ssr"` is answered by the terminal's server
renderer ([the server terminal](https://github.com/bonisoft3/omnishell/blob/v0.57.0/docs/terminal.md#the-server-terminal)),
which the emitter adds to the cluster (`terminal.cue`'s `#Render`) beside a
Caddy route sending the route's addresses there, none of which is a file the
door serves: a route whose first segment is a :param widens to every path of
that depth. The public renderer reads through the guest boundary; `#emit`
refuses `ssr` on a private screen, restricted-only top-level reads, or an app requiring sign-in.
[omnishell/docs/renderer-lifecycle](https://github.com/bonisoft3/omnishell/blob/v0.57.0/docs/renderer-lifecycle.md) owns its process, streaming, admission
and failure behavior. A `tab` or `device` read is the browser's, so the renderer holds of it only what every reader starts from, the
entity's seed (`shell.json`'s `seed`, written from the program's): golaberto's
catalogue is drawn under its search's seeded row. A tab's rows last one page
load, so a document always meets the seed and keeps every row it was served; a
device that kept another row has the regions under it read again as the shell
takes the document over. Only admitted completed documents are retained.
Streaming delivery and cached SWR display are separate from the renderer's live subscription ownership.

**The door and the crawler files.** Caddy answers a prerendered address with
its document, a route rendered on request from the renderer, `{path}` or
`{path}/index.html` when the image carries one, else the entry document for a
path that matches a route, else 404. Static entry/template responses use `Cache-Control: no-cache`;
SSR response headers follow the renderer’s admission contract. On the
Cloudflare Edge worker (`edge-ssr.ts`), only routes with `ssr: "ssr"` invoke the
`RENDERER` and `CLUSTER` Durable Objects; `spa` and `ssg` routes serve directly
from `ASSETS` with `Link` preload hints. A render the object refuses (its
snapshot queue is full, its data directory is loading, or the renderer held the
snapshot past its 20 s lease) is answered as a `spa` route is, with the entry
shell, `no-store` and `x-render-source: refused`: the visitor loses the
server's rows for that request, never the page. Edge assets keep extensionless routes
without a trailing slash, so a prerendered `index.html` cannot change the
address the shell matches. The edge binds the generated origin templates to
the request origin, preserving the source validator; Caddy's literal escapes
are removed before release addressing hashes inline scripts. What the
door answers through `templates` (a prerendered document, `robots.txt`,
`sitemap.xml`) is answered with a hash of its bytes as its ETag, as every file
the door serves is (mecha's [proxy](https://github.com/bonisoft3/mecha/blob/v0.57.0/docs/proxy.md)),
so a revalidation of an unchanged one is a 304: `templates` deletes the
validator, since a template's output is in general no function of its file,
but these spell nothing beyond the address asked, and the asset's `templated`
snippet puts the file's back. A hash of each document stated in the Caddyfile
would be a second statement of every document, written before any is
rendered. An unprefixed address whose reader asks
for another language is answered with that language's document rather than
redirected to it, `Vary: Accept-Language`, and the shell restates the address
with `replaceState`. `robots.txt` allows everything and names the sitemap when
the app requires no sign-in, and disallows everything otherwise: an app behind
a login wall is not a site. `meta.crawlers: false` says the same of an app
whose public pages are only forms, such as a sign-in broker: it disallows
everything and offers no sitemap, and the pages stay open to people. `sitemap.xml` lists every `access: "public"` route
with no `:param` in any locale's spelling, with its locale alternates where the
app declares locales, since an address invented for a row id is a 404 or
somebody's row and a `private` route is not for crawlers.

The shell takes the served screen over in place, its rows brought to the
store's by key. Every document names the template it was rendered from
(`pronto-cas`); where that is not the worker's copy of the template, the shell
asks the network which is current and morphs a skeleton whose template has
moved on before it adopts it. That is what lets the service worker paint a
kept document at once, however old.

## Rejected

- **Comparing a restatement of reads or handlers with the markup** — derive
  them, and there is no second statement to drift.
- **Deciding a table's read mode in derive.ts** — derive projects the markup,
  and a rule over the projection, the entities and the type table is the kind
  of conclusion the rest of the program draws in CUE; in TypeScript it was a
  second front end for the program, with its own copy of the type table.
- **Declaring a read mode per entity** — the reads already say it, and a
  declaration could claim lazy for a table a validation requires whole.
- **A content hash in a public path** — it breaks every shared link at the next
  deploy, fragments a crawler's index, and needs a canonical back to the
  unhashed URL, conceding that URL was the identity. Hashes belong on internal
  assets.
- **Diffing the DOM against a collection, or a virtual DOM on the client** —
  the delta is already computed upstream (WAL, shape, collection, live query),
  and rows carry a real key, so hydrating is adopting nodes by `data-id` in one
  pass with no component tree to re-execute
  ([screen updates](https://github.com/bonisoft3/omnishell/blob/v0.57.0/docs/screen-updates.md#rejected)).
- **Streaming HTML and Suspense chunks** — the document is whole, and changes
  stream over the sync connection.
- **Serialising machine state into the page** — only rows cross the wire, as
  markup.
- **A log position in the page (`pronto-lsn`)** — where a client would resume
  the rows from. Clients keep no rows across loads, so a booting shell's first
  read is never older than the document it adopts, and Electric cannot resume a
  shape at a log position without the shape's handle
  ([pending](https://github.com/bonisoft3/omnishell/blob/v0.57.0/PENDING.md#the-terminal)).
- **Rendering the first screen beside the served one and swapping them** — it
  paints the same pixels, and throws away every node the reader was on, with
  their focus, their scroll in it and what they had typed.
- **Navigations from the network first** — a returning reader waits on the
  door for a page the worker holds, and the rows a kept document shows are
  brought current in place anyway.
- **Holding a prerendered list's space while it loads** — it trades the shift
  for a later largest paint (2.3 s against 0.8 s on golaberto's
  `/campeonatos`), since what paints first is then the list that lands last.
- **Rows written into a prerendered document at build or release** — stale at
  the first change after it, where a document rendered on request is dropped
  at that change.
- **Guessing a TTL** — change capture knows when a row changed, and the
  renderer's store is woken by exactly the changes that move a read.
- **The SSR frameworks as they are** — Next.js and Astro guess at invalidation
  with no view of the database, Qwik resumes with no sync engine, LiveView fails
  offline, and Linear's local-first sync ships no public page.
