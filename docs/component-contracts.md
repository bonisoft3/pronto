---
type: concept
title: Component contracts
description: What each part of a pronto program — the app, the terminal, the cluster, the loop and the build graph — declares as its state, its capabilities and its surface, and how data flows between them as one graph.
---

# Component contracts

A pronto program is five CUE values in one package. `code` is the app itself,
a `pronto.#App`. The other four are the systems it runs on: `cluster` (mecha),
`terminal` (omnishell) and `loop` (sayt), each published by its own module, and
`build`, pronto's own build graph lowered onto bayt's `#project`. Each part
declares what it holds, what it offers or asks for,
and what it exposes for another part to compose against. `#emit` in
[`emit.cue`](../emit.cue) is the one place they meet, and data moves among them
as one graph.

## The five parts

| part | type | re-exported by | default instance |
|---|---|---|---|
| `code` | `#App` ([`schema.cue`](../schema.cue)) | — | the app's `program.cue` |
| `cluster` | `#Cluster` ([`cluster.cue`](https://github.com/bonisoft3/mecha/blob/v0.74.0/cluster.cue)) | [`clusters/mecha.cue`](../clusters/mecha.cue) | `#DefaultCluster` |
| `terminal` | `#Terminal` ([`terminal.cue`](https://github.com/bonisoft3/omnishell/blob/v0.74.0/terminal.cue)) | [`terminals/omnishell.cue`](../terminals/omnishell.cue) | `#DefaultTerminal` |
| `loop` | `#Loop` ([`loop.cue`](https://github.com/bonisoft3/sayt/blob/v0.55.0/loop.cue)) | [`loops/sayt.cue`](../loops/sayt.cue) | `#DefaultLoop` |
| `build` | `#Build` ([`builders/bayt.cue`](../builders/bayt.cue)), over bayt's `#project` | — | `#DefaultBuild` |

The brief's frontmatter and [SPEC](../SPEC.md#frontmatter-the-per-app-harness)
call the last four, with the team, **seats**: a slot in the program that an
implementation fills. `cluster: mecha` in a brief resolves through the file
under `clusters/`, which re-exports one implementation from its home. Pronto
owns the roster and each implementation owns itself, so adding an
implementation is one roster file, and pinning or forking its module is how a
program versions it. The emitted `bayt.cue` redeclares the `cluster`, `terminal`
and `loop` escape-hatch seams, while the resolved build graph is emitted to
`bayt.json`.

## What each part declares

| | state | capabilities | surface | identity |
|---|---|---|---|---|
| `#App` | `entities`, `pipelines`, `drains`, `computations`, `schedules`, `migrations`, `rawMigrations` | requested: `auth`, `native`, `blobs`, `hatches`, `vendored` | `screens`, `handlers`, `design`, `flows` | `meta`: `name`, `ir`, `targets`, `clocks`, `decisions`, `tests`, `i18n`, `favicon` |
| `#Terminal` | `navigation: true` | offered: `auth`, `text-formats`, `message-arms`, `renderer`, `sensors`, `background`, `hardware`, `os-bridge`, `network-peer`, `isolation`, `hatch`, `floors` | the entry page and its `assets`, the served file lists, `verbs`, `checks`, `statics` | `app`, `description`, `language`, `direction` |
| `#Cluster` | `migrations`, `pipelines`, `schedules` (names only) | switches: `server`, `auth`, `blobs` | `targets`, `verbs`, `checks` | `meta`: `app`, `images`, the door, `statics` |
| `#Loop` | — | — | `sources`, `buildCmd`, `testCmd`, `verbs`, `checks`, `sayYaml`, `tasksJson` | `meta.app` |
| `#Build` | — | — | `project`, bayt's `#project`; `checks` beside the stack | `meta`, plus the `cluster` it lowers |

**State** is data that persists and is queried. It is domain-shaped on the app
(entities), infrastructure-shaped on the terminal (the navigation stack, which
the terminal owns outright and no app configures beyond a screen's `keep`), and
thin on the cluster, which learns only which migrations to apply and whether a
schedule exists. The loop and the build graph own no data.

**Capabilities are offered on one side and requested on the other.** The
terminal publishes what it offers as data, the app asks against that
vocabulary, and `#emit` refuses the mismatch at `cue vet`: an auth mode the
terminal does not list, a vendored unit whose `isolation` it does not offer,
or a unit whose `src` is not among its files; a unit's `ports` are judged
against the app's own entities in `#App` and against the screens by the
terminal's markup check. The cluster's capabilities are switches, each turning on a
**plane**, mecha's word for the services behind one switch: the data plane
(`server`), the auth plane and the blob plane. `#DefaultCluster` derives every
switch from the app, so none is wired by hand.

**Surface** is what another part composes against. The terminal's screens are
a file-path projection of the app's (`#DefaultTerminal`), the cluster's surface
is the bayt targets it runs as, and the loop's is nearly everything it has,
because a lifecycle contract exists to expose verbs. The terminal's own entry
page, stylesheet, boot script and service worker reach the app as values
(`surface.assets`), embedded inside omnishell's package: `@embed` cannot leave
its directory, and `write.ts` refuses a `src` outside the app.

**Returned requests are a protocol, not a field.** A reduce's `{updates, then}`
and a machine's effects are how a unit acts on state
([the terminal's surfaces](https://github.com/bonisoft3/omnishell/blob/v0.74.0/docs/terminal.md#what-the-terminal-owns)).
They are the verb, not a third noun beside state and capabilities, so no part
declares them. `#App.surface.flows` is the one place a program names one,
filed under the screen it starts from.

## Checks and verbs

The terminal and the cluster each declare `checks` and `verbs` about their own
surface, each naming the verb whose layer it needs: `lint` for what fails in
seconds without running the app, `test` for fixtures with no live service,
`integrate` for anything that needs the cluster up. `#DefaultLoop` merges both
with pronto's own compiler checks, a name declared twice is a unification
conflict rather than an overwrite, and the loop buckets them into `.say.json`
by verb. So a check the terminal publishes (visual lint, `check markup`,
`check battery`) lands in every app's loop, and mecha's `caddy` check with it.

The checks are invariants of that part's own surface, the way `auth` is its
doctrine: an app cannot be expected to re-derive that a tap target has a
minimum size, and apps that each did would each do it differently.

An app's own check that talks to the running app is declared on the build
seat, `build: checks: <name>: {srcs, cmds, note}`, because what it needs is a
container: the build graph gives each one a service beside the stack, on the
runtime's compose network, that waits on the launch aggregate healthy and
reaches the app at `https://caddy:8443` (`APP_URL`, which omnishell's
`baseUrl` honours). Caddy's own CA signs the certificate there, so a command
ignores errors for `caddy`. `#emit` files the rule under `integrate`, under the
check's `priority`, running the check's bkid runner `ci-<name>`: the check's
closure, built and brought up inside a build as a stack of its own,
`<COMPOSE_PROJECT_NAME>_<name>`, torn down before and after, so a check never
touches the stack a person launched. The verdict is the container's exit code.
Each check starts from a fresh database: it seeds what it reads. The image is setup's — the trees and the app's
pinned toolchain, under `mise x` — or, with `browser: true`, the same toolchain
on playwright's base (with Omnishell's frozen screen battery pre-warmed into `DENO_DIR` at build time). Pronto supplies `.pronto/cluster.json`.

Declare the app files each check reads in `srcs`. The same list controls which
files enter the Docker image and which changes invalidate the check. Include
entrypoints, imported helpers, fixtures, and any local configuration and lockfiles
used by `warm`. Use `srcs: []` for a check that needs no app files. For discovery
across the entire test tree, include `tests/**` explicitly so the container
discovers the same cases as the host. The host runs in the checkout and tracks
the whole test tree for its shared integration run.

A check that runs locked Deno modules outside the screen battery declares
`warm` (`config`, `lock`, `entrypoints`, or `#ScreenBattery.warm`).

```cue
build: checks: "favorites": {
	srcs: ["tests/favorites.ts", "tests/deno.json", "tests/deno.lock"]
	priority: 1
	cmds: ["deno run --config tests/deno.json --lock tests/deno.lock --frozen --allow-env --allow-read --allow-net --unsafely-ignore-certificate-errors=caddy tests/favorites.ts ."]
	note: "a favourite is counted by the pipelines"
}
build: checks: "paint": {
	browser: true
	srcs: ["tests/paint.ts", "fixtures/**"]
	cmds: ["deno run -A --unsafely-ignore-certificate-errors=caddy tests/paint.ts ."]
	note: "the painted colours against the ground truth"
}
```

## The platform's dependency graph

The platform's trees depend one way: mecha ← omnishell ← pronto. Apps run on
mecha and omnishell and are compiled by pronto; nothing imports pronto as a
library, tests included, and pronto depends on no app: its shipped modules
read no app's files, and of its tests only `check-outcomes.test.ts`,
`check-workflows.test.ts`, `workflow-invocations.test.ts` and
`bundle/edge-dispatcher_test.ts` read one, `apps/snapcards`, as a fixture.
omnishell's one production edge to mecha is a bundle it builds from the
mecha it pins, not a committed copy. pronto emits files
into the app (`.pronto/check-inputs.json`, `.pronto/verification/`,
`.pronto/functions.json`, `.pronto/cluster.json`, the migrations) or runs as a command over the app's
files. One rule resolves a module of another tree: a command that runs code
of that tree passes the tree's own Deno config and lock, found as it runs
with `mise where github:bonisoft3/<tree>` (`#Platform`, `#ScreenBattery`), so a
test runs against HEAD in the monorepo and against the releases in a mirror.
The rule, its integrity and the mirror gate are
[monorepo mode](monorepo.md#commands-find-the-platform-with-mise-where).

## Web platform envelope

An app's inner domain is its state ([entities and pipelines](#what-each-part-declares)) and surface ([screens](screens.md)). Between the client runtime and the outside world sits the **web platform envelope**: the metadata, HTTP door routing, and discovery documents declared under `#App.meta` that browsers, OS shells, crawlers, and LLMs read before or outside screen execution.

`meta.name` is the app's identifier: its directory, Worker, compose services, replication slot and release project. `meta.title`, which defaults to `name`, is what a reader sees: the end of every document's `<title>` (`<h1> — <title>`), the sign-in heading, and the default name of the manifest and the social card. `shell.json` carries `title` only where it differs from `app`.

### Favicons & App Icons (`meta.favicon`)

An app declares browser and home screen icons under `#App.meta.favicon`:

- **String shorthand**:
  - Short glyph, emoji, or text (e.g. `"🚀"`, `"R&D"`): synthesized into an SVG vector icon at `shell/favicon.svg` and linked as `<link rel="icon" type="image/svg+xml" href="./favicon.svg">`.
  - Raw SVG markup (e.g. `"<svg xmlns=..."`): written directly to `shell/favicon.svg` and linked as SVG.
  - Local asset path (e.g. `"favicon.ico"`, `"shell/favicon.svg"`): paths under `shell/...` are linked under base (`./...`), while other paths are linked from origin root (`/...`) with leading `./` or `/` normalized; registered as cluster statics (`/srv/...`). Supported formats: `.ico`, `.png`, `.svg`, `.webp`, `.jpg`, `.jpeg`.
  - Remote URL (e.g. `"https://..."`): linked verbatim without cluster static registration.
  - Data URI (e.g. `"data:image/svg+xml,..."`): linked with HTML attribute quotes escaped (`&quot;`).
- **Structured item or list**: `#FaviconItem` (`rel`, `sizes`, `type`, `href`). Local assets are registered as cluster statics (`/srv/...`), resolved per path rule, and inlined into data URIs during single-file page bundles (`bundle.ts`).
- **Safari on iOS apple-touch-icon constraint & auto-derivation**: Safari on iOS strictly refuses SVG, WebP, ICO, raw SVG markup, and emoji for `apple-touch-icon`. Declaring an explicit `rel: "apple-touch-icon"` with any unsupported format fails compilation loudly (enforced strictly by extension and content prefix, ignoring spoofed MIME types). When no explicit `apple-touch-icon` is declared, the compiler automatically derives `<link rel="apple-touch-icon" href="...">` if a PNG or JPEG favicon is available, prioritizing touch sizes (180x180, 192x192, 512x512). If only SVG, WebP, or emoji favicons are present, no invalid apple-touch-icon tag is emitted.
- **Door**: Caddy, and on Cloudflare the edge Worker (`faviconFallback` in `bundle/edge-templates.ts`), serves the first match among `/favicon.ico`, `/shell/favicon.ico`, `/favicon.svg`, `/shell/favicon.svg`, `/favicon.png`, and `/shell/favicon.png` with `Cache-Control: no-cache`. If none exist, unsolicited probes receive a 204 No Content response to satisfy Lighthouse audits without spurious 404 logs.

### Web App Manifest & Mobile Chrome (`meta.manifest`, `meta.themeColor`)

Declared via `meta.manifest: bool | #Manifest` and `meta.themeColor: string`:

- **Schema defaults**: When `manifest: true`, `name` and `short_name` default to `#App.meta.title` and `description` to `#App.meta.description`. `display` defaults to `"standalone"`, `start_url` and `scope` to `"/"`, `background_color` to `"#ffffff"`. When omitted, icons are inferred from local and remote `#App.meta.favicon` declarations (including SVG, PNG, WebP, and ICO).
- **Adaptive theme color**: When `meta.themeColor` is omitted, the compiler derives adaptive `<meta name="theme-color" media="(prefers-color-scheme: light)" content="...">` and `<meta name="theme-color" media="(prefers-color-scheme: dark)" content="...">` meta tags directly from `surface.design` tokens (`colors.surface` vs `dark.surface`).
- **PWA shortcuts derivation**: When `manifest.shortcuts` is omitted, shortcuts are automatically inferred from top non-root static screens in `surface.screens` (mapping `title` to `name` and `route` to `url`). When `capabilities.auth.required == true`, auto-deriving PWA shortcuts is suppressed behind the login wall unless explicitly authored in `manifest.shortcuts`.
- **Head injection**: Emits `<link rel="manifest" href="/manifest.webmanifest">`, adaptive `<meta name="theme-color">`, `<meta name="mobile-web-app-capable" content="yes">`, `<meta name="apple-mobile-web-app-status-bar-style" content="default">`, and `<meta name="apple-mobile-web-app-title">`.
- **Door**: Caddy routes `/manifest.webmanifest` and `/shell/manifest.webmanifest` with `Content-Type: application/manifest+json` and issues a `308` permanent redirect for `/manifest.json`.
- **Statics**: Local icons declared in manifest or inferred from favicons are registered as cluster statics under `/srv/`. Remote and protocol-relative icon URLs are preserved without local static registration.
- **Bundling**: `bundle.ts` parses the manifest, preserves absolute or rewrites relative `start_url` and `scope` under `--base`, inlines referenced local icon files as base64 data URIs, and serializes the manifest as a `data:application/manifest+json;base64,...` URI on `<link rel="manifest">`. Referenced local icon files must exist on disk; missing files fail bundling loudly.

### SEO, Social Cards & OpenGraph (`meta.social`)

Every app carries a card; `meta.social: #Social` refines it:

- **Tags emitted**: OpenGraph (`og:title`, `og:description`, `og:type`, `og:image`, `og:image:alt`) and Twitter Card (`twitter:card`, `twitter:title`, `twitter:description`, `twitter:image`, `twitter:site`, `twitter:creator`).
- **Defaults**: `title` and `description` inherit from `#App.meta` (`title` from `meta.title`), so an app that declares nothing still previews as its name and description. `card` defaults to `"summary_large_image"` if `image` is set, else `"summary"`. `type` defaults to `"website"`. Only the image needs declaring: a messenger shows a picture for a shared address only when the card names one.
- **The origin is the deployment's**: a card names no address of its own. The app's absolute addresses are spelled against one origin, the deployment's `ORIGIN`, stated beside the auth service's origin ([mecha's proxy](https://github.com/bonisoft3/mecha/blob/v0.74.0/docs/proxy.md#the-origin)); the image never holds it. `#Social` has no `url`, so declaring one is a compile error rather than a second statement of the origin that the build would fix into an image every deployment runs.
- **Local images**: Social card scrapers require absolute image URLs. A local `image` is mounted as a cluster static under `/srv/` and named from the root (`/preview.png`) in the entry; a rendered document spells it absolute against the origin. A remote `https://` or `http://` image is named as written. Protocol-relative URLs (`//`), data URIs and path traversal (`..`) are refused at compile time.
- **Per address**: the card above is the entry's, spelled for the app, and the entry is the shell every client-routed address is answered with, so it names no `og:url`, as it names no canonical: either would claim the root for every address. A [rendered document](screens.md#how-a-routes-first-document-is-rendered) (`ssg` or `ssr`) states its own canonical, absolute against the deployment's origin, and its card follows it: `og:url` is the canonical (dropped where the address has none), `og:title` and `twitter:title` are the page's title, a local image is absolute; the rest of the card stands. An address meant to be shared with a scraper-readable image is one that is rendered.

### Crawler & LLM Discovery (`meta.llms`)

Declared via `meta.llms: bool | #Llms`:

- **Auto-synthesis (`llms: true`)**: When enabled without manual files, the compiler automatically synthesizes `/llms.txt` (concise overview, authentication model, screens, entity index) and `/llms-full.txt` (full AST/IR specification with complete field types and screen reads). When `capabilities.auth.required == true`, auto-synthesizing schema is refused at compile time to protect private data models.
- **Author overrides**: `text` or `file` for `/llms.txt`, and `fullText` or `fullFile` for `/llms-full.txt`. When manual `text` or `file` is supplied, `/llms-full.txt` is not synthesized unless `fullText` or `fullFile` is explicitly declared. Declaring both `text` and `file` for the same document is refused at compile time.
- **Cluster statics**: Emits `srv/llms.txt` and `srv/llms-full.txt`.
- **Door**: Caddy serves `/llms.txt` and `/llms-full.txt` with `Content-Type: text/markdown; charset=utf-8` and `Cache-Control: no-cache`.

### Sitemaps & Search Engine Discovery (`meta.sitemap`)

Declared via `meta.sitemap: bool | #SitemapConfig`:

- **Intelligent priority and change frequency**: Root routes (`/`) infer priority `1.0`. Screens with entity reads infer priority `0.8` and `"daily"` change frequency. Static screens infer priority `0.6` and `"weekly"` or `"monthly"` frequency. Screen-level author declarations (`screen.priority`, `screen.changefreq`) override inferred defaults.
- **Auth conflict refusal**: When `capabilities.auth.required == true`, declaring `sitemap: true` or an enabled sitemap is refused at compile time because all routes are behind authentication and robots.txt declares `Disallow: /`.
- **Crawlers conflict refusal**: `meta.crawlers: false` makes robots.txt declare `Disallow: /` for an app that requires no sign-in and turns the sitemap off by default; declaring an enabled sitemap beside it is refused at compile time.
- **Exclusion & Extra routes**: `exclude` (`[...string]`, prefix-matched, must start with `/`) filters screens out of `sitemap.xml`. `extra` (`[...string]`, must start with `/`, `http://`, or `https://`) appends external or unmapped URLs with XML entities properly escaped.
- **Head injection & robots.txt**: When declared, emits `<link rel="sitemap" type="application/xml" href="/sitemap.xml">` in the document head and advertises `Sitemap: {{$o}}/sitemap.xml` in `robots.txt`, `$o` being the deployment's origin as the door holds it. When `sitemap: false`, sitemap generation, statics, and robots.txt declarations are disabled.

### Platform Well-Knowns (`meta.wellKnown`)

Declared via `meta.wellKnown: [string]: #WellKnownItem`:

- **Payload options**: `#WellKnownItem` supports string shorthand (text) or `{text?: string, file?: string}`. Declaring both `text` and `file` is refused at compile time.
- **Static emission**: Files are mounted under `/srv/.well-known/<name>`. Keys containing `/` or `..` and file paths containing `..` are compile-time refusals.
- **Door**: Caddy serves extensionless files under `/.well-known/*` (such as Apple App Site Association `apple-app-site-association` or asset links) with `Content-Type: application/json`.

### Early Resource Hints (`meta.preconnect`, `meta.dnsPrefetch`)

Declared via `meta.preconnect: string | #PreconnectItem | [...(string | #PreconnectItem)]` and `meta.dnsPrefetch: string | [...string]`:

- **Ordering**: Injected at the head of envelope links, preceding favicons, manifests, and social tags.
- **Crossorigin**: Preconnect accepts origin string shorthand (`"https://fonts.googleapis.com"`) or `#PreconnectItem` with `crossorigin: true` (emitting `<link rel="preconnect" href="..." crossorigin>`).
- **Validation**: Origins must begin with `https://`, `http://`, or `//` and cannot contain whitespace, newlines, or `..`.

### Google Ads tag (`meta.ads.buy.google`)

Declared via `meta.ads.buy.google: #AdsBuyGoogle` (`id: "AW-…"`, `hosts`, `conversions?`, `customer?`, `login?`) beside `meta.privacy`, which it requires; `schema.cue` states what each field means. The tag runs in a **tag frame**, `shell/tag.html`, a hidden frame of the app's own origin:

- **Two documents**: the entry carries one inline bridge, admitted by its hash, and nothing of Google's; the terminal's policy is otherwise unchanged, its `frame-src 'self'` admitting the frame. The frame carries its own policy as its meta, which the door leaves alone (`@terminal` excludes it): Google's Ads origins for scripts and pings, `img-src https:` for the remarketing pixel at the reader's own `www.google.<TLD>`, no Trusted Types. Its window is its own realm, so the terminal's lockdown never reaches Google's scripts and Google's scripts never reach a sealed intrinsic.
- **First-party**: the frame shares the app's origin, so the conversion linker's `_gcl_aw` and `_gcl_au` are the app's cookies. The same origin is also why the frame is no boundary against Google's code, which can reach its parent; what it separates is policy and realm.
- **Messages**: both sides check origin and source. The terminal's first `gtag("consent", "update", …)` mounts the frame, which announces `ready`; the bridge answers `init` with that consent, the landing URL as `page_location`, the document's referrer and the landing `gclid`, `gbraid` and `wbraid` (written into the frame's own address before the loader runs). Each push or traverse of the Navigation API is a `page_view` with its address and the one before; a replace is not. The bridge's `gtag` forwards `consent` and `event` commands, throws on any other, and throws on an event before the terminal has stated consent; the frame throws on a message it does not know. The frame configures with `page_location` and `page_referrer` stated and has no referrer of its own, so Ads sees the reader's page, never `/shell/tag.html`.
- **Hosts**: the bridge mounts the frame on a host in `hosts` alone, and the frame refuses to run unframed or elsewhere, so a launch, a test or a preview sends Google nothing. The hosts gate the frame alone: the consent bar asks on every host. An empty `hosts` is refused, as is a `pages` release, one file with no frame beside it.
- **Consent**: every storage starts denied, and the frame applies the consent `init` carries before `config`, so the tag never measures under a default it did not ask for. Where storage is denied the tag sends cookieless pings with ad data redacted; a later update writes the landing gclid's cookies and remarkets.
- **Conversions**: `conversions` names the conversion actions the terminal reports, each by its label (what follows `AW-…/` in its `send_to`); `shell.json` hands omnishell's `interpreter/conversions.js` the whole `send_to`. There are two kinds. Each of `links` names a click-through to another site: a click or middle click on an `<a data-conversion="<name>">` sends `gtag("event", "conversion", {send_to})` the first time in a document, and the navigation waits for nothing. Omnishell's `check markup` refuses a `data-conversion` on anything but a link to an `https://` address with `target="_blank"`, refuses a name the app does not declare, and refuses a declared name that no link uses. A link that opens in the same tab would unload the page, and the tag frame with it, before the conversion is sent. `signup` is `gtag("event", "conversion", {send_to, transaction_id})`, the account's id the transaction Google de-duplicates on, when a guest's session gives way to a person's under the guest's id — its promotion by a passkey or a provider ([[identity#What the reader sees|identity]]) — or a sign-in gate's passkey makes an account. A sign-in to an account already made, a guest minted, a reload or a sign-out reports nothing, and off `hosts` the bridge sends nothing; a promotion the page reloads after is reported by the next page. A malformed label, a link name that is not lowercase `[a-z][a-z0-9-]*`, or another kind is refused at compile time. A kind the terminal does not know throws at boot, and so does a click on a link whose name is not declared. A provider's sign-in by a guest that wrote nothing makes its account under a new id, which the terminal cannot tell from a returning sign-in, and goes unreported ([[decisions/2026-11-22-telemetry-tags-and-consent#Open|open]]).
- **Why a frame**: in the app's realm, remarketing's `googleads.g.doubleclick.net` viewthroughconversion script is refused by the terminal's Trusted Types, and with Google's `goog#html` policy admitted it throws into SES's uncaught handler (`browser-security.test.ts`). Loosening the terminal for one vendor would weaken every screen; a frame weakens nothing the app runs.
- **Why not a hatch**: a hatch is app code behind ports into the machines; the tag has no port, runs before any screen, and both its scripts are fixed text the compiler hashes, so it belongs with the envelope. Its egress is a level 4 effect nonetheless, which is why it is a declaration a reviewer reads and consent-gated by default.

### Privacy (`meta.privacy`)

Declared via `meta.privacy: #Privacy` (`policy: {url, version}`, `consent`, `none?`) beside the `ads.buy` destinations it governs, Google's tag or Meta's server-side conversions. A Google tag without consent is refused, and so is consent without any destination. The terminal draws it from the declaration (omnishell's `interpreter/consent.js`), from `shell.json`'s `consent`, whose `tag` says whether the entry carries Google's bridge to state the signals to; a Meta-only app has none, and its choice is only recorded.

- **Purposes**: in an advertiser's words, one purpose is asked: `advertising`, Consent Mode's `ad_storage`, `ad_user_data` and `ad_personalization`. Google's `analytics_storage` follows it, so Google stores nothing unless advertising is granted; that keeps the choice one question. `measurement`, the app's own first-party analytics into its own lake, is never asked. `ads.sell` is reserved for the publisher's side: an app showing others' ads (AdMob, AdSense) owes a TCF string, which a future `meta.ads.sell` would produce through c15t or a certified CMP. It is not built.
- **Everyone alike**: the terminal does not know where a reader is and does not ask the door. Every reader on every host gets the same bar, a launch or a test included, so a local stack exercises the choice end to end against the simulators.
- **Mode `bar`** (the default): a compact floating card in the bottom-end corner that becomes eligible after the reader's first trusted interaction plus a short delay, leaving initial load unobstructed. It holds a header row with the title and `×` close button, one sentence with the policy link, and Reject and Accept buttons styled once (emit.cue's `_consentCss`, on the design's tokens). It is first in the body, so the first Tab reaches it, and its words are the `chrome_consent_*` keys, which `check i18n` asks of every catalogue.
  - Until the reader answers, advertising is denied; the bar stays hidden until the delayed interaction trigger fires.
  - Clicking `×` or pressing `Escape` dismisses the bar for the current browser tab (`sessionStorage`) while leaving advertising denied.
  - An answer is final: a Reject is not asked again. Global Privacy Control (`navigator.globalPrivacyControl`) is read as a Reject and the bar is not shown, unless the reader has explicitly accepted, which stands.
  - **Privacy choices**, a shield control in the nav's flow (omnishell's `drawStrip`, named by `chrome_consent_choices`), reopens the bar (immediately canceling any pending timer), focusing its first button and marking the held choice `aria-pressed`; `×` or Escape closes it again and returns focus to it. Withdrawing is one control away, as granting is. An app that draws no nav (`shell.nav: "none"`) gets a strip holding Privacy choices alone; nothing floats over the page, so no app control is ever covered. An app that hides its nav for a takeover state, such as a fullscreen player, returns it on leaving that state.
- **Mode `none`**: nobody is asked. `none.advertising` (`denied` or `granted`) must be written, and it holds for every reader. Nothing is drawn.
- **Choice**: kept on the device under `pronto-consent` as `{version, advertising, at}`, beside the session. A record under another policy version is asked again. The device holds one choice: an answer given in one tab becomes every open tab's, its signals restated there at once, and a choice is recorded as stored when it is sent, never as a tab first heard it.
- **Order**: before any screen, the terminal states the signals (the held choice, else denied) through the bridge's `gtag`, where there is a tag, which mounts the tag frame with them; each later choice is an update.
- **Rows**: an app with a server also gets framework SQL (`804_telemetry.sql`, restated by the release's reconcile so a live database whose initdb predates consent gets it too), not entities: `pronto_consent(owner, advertising, version, source, at, user_agent, page, chosen_at)`, insert-only evidence of each answer (`source` is `bar`, `gpc`, `none`, or `renewal`: the denial in force while a choice stored under an older policy version is asked again), and `pronto_attribution(owner, network, click_id, kind, landing, clicked_at)`, unique on `(owner, kind, click_id)`. No role but their owner holds a grant on either, and both are in `mecha.rls_exempt`; they are the operator's and the server's. The terminal writes them through `POST /crud/rpc/record_consent {advertising, version, source, user_agent?, page?, chosen_at?}` and `POST /crud/rpc/record_attribution {kind, click_id, landing, clicked_at}`, which take the owner from the token's `sub`. The terminal (omnishell's `interpreter/attribution.js`) records a choice once per owner, then each click id on the landing, non-empty and within the bounds below, (`gclid`, `gbraid`, `wbraid`, `fbclid`, values byte-exact) only while advertising is granted, with `landing` the origin and path. Granted is checked as each click leaves, against this tab's choice and the device's stored one, so another tab's rejection holds before this tab hears it and a withdrawal stops the clicks queued after it (a request already sent is not aborted); another tab's answer is this tab's choice too, so a tab holding the landing's clicks sends them when the reader accepts elsewhere. The server refuses a click (403) unless the owner's latest choice, the last it received, grants advertising; that refusal ends the tab's sends quietly, and a sign-in or sign-out mid-run stops the run, leaving the new session's run to record its choice, then its clicks. A guest's token is free, so the RPCs refuse (400) an empty click id or landing, a click id over 512 characters, a landing over 2048 and a version over 64, and record a choice without a page over 2048 or a user agent over 1024 rather than refuse it; refuse (429) an owner's 101st choice in a day, unless it withdraws a standing grant, and 1001st new click (one already held is no new row); and clamp `clicked_at` to the server's now. A choice carries the browser's user agent and the page's origin and path as it is sent. Every choice also carries the device's time (a reader's answer, `source` `bar`, the time it was chosen), kept as sent as `chosen_at` (the server's now when absent) beside `at`, the server's arrival time, which alone orders choices; an answer that repeats the owner's latest row (`bar`, same `advertising`, version and `chosen_at`) is not a second row, also when two calls arrive at once.

### Conversions (`meta.ads.buy.conversions`)

Declared via `meta.ads.buy.conversions.<name>: #ConversionDecl` (`entity`, `when`, `key`, `person`, `email?`, `value: {amount, currency, minor}`, `google?: {action}`, `meta?: {event}`), with `meta.privacy` and at least one destination: `meta.ads.buy.google.customer` (optional `login`) or `meta.ads.buy.meta: {pixel}`. `schema.cue` states what each field means; the record argues why ([[decisions/2026-11-22-telemetry-tags-and-consent#Conversions are declared rows|conversions are declared rows]]).

- **Outbox**: the app declares an entity `Conversion`, table `conversion`, with `#conversionFields` (`list.Concat` adds its own) and `#conversionUniques` (unique over `name`, `key`), and `access: scope: "internal"`. The compiler names the field or unique that is missing, and refuses an empty `conversions`. It holds `amount` in minor units (`minor` is always true): a value declared with `minor: false` is stored as `round(amount * 100)`, so a fractional major-unit value stays exact in the integer column, and the handlers divide by 100. The outbox stays off the change feed's publication: nothing reads it from the bus, and its rows identify buyers.
- **Email**: no raw address is stored. The reducer keeps each declared destination's SHA-256 (hex) of it, normalized as that platform asks: `email_google` trimmed and lowercased, and for `gmail.com` and `googlemail.com` the local part's dots and any `+` suffix removed; `email_meta` trimmed and lowercased alone. An email that is NULL, blank or has no `@` is NULL for both. Each handler sends its own hash as it is.
- **Derived**: an `ensure` reducer per conversion on its `entity`, and the machines `Conversion_google` (over `google_status`) and `Conversion_meta` (over `meta_status`), each `sending` then `sent` or `failed`, one effect each. Destinations are app-wide, so every conversion goes to every declared one.
- **Once per key**: `when` is a filter over `NEW`, and a NULL key, value, currency or person proposes nothing. The reducer takes the advisory lock of `'<name>:' || key`, then inserts where no `(name, key)` row exists, `ON CONFLICT DO NOTHING`, with the id `md5('<name>:' || key)::uuid`: two writes of one key at once both commit, and the later proposes nothing.
- **Consent**: each effect declares a `precondition` the airlock's host (mecha's container airlock before the run, the edge's object at the claim) reads once right before each send: the person's latest `pronto_consent` row, the last the server received, under any version, which grants only under the declared `meta.privacy.policy.version`. Anything else (no row, as for an erased person, a denial, a `renewal`, a grant under another version) settles the machine `sent` with `{skipped: "consent"}` and calls no handler; an error in the lookup fails the run. A revocation the server received before a send is honoured by it; one arriving while a request is in flight does not abort it. The input carries the latest click per network, and the handler answers `{skipped: "no match key"}` without a click or an email. `failed` is a platform's refusal; a 408, 429 or 5xx is retried, and so are Google's 401 and a Meta 4xx whose error is `is_transient` or of code 1, 2, 4, 17, 341 or 613. Meta's expired or revoked token, a 400 of code 190, fails.
- **Website context**: Meta's input also carries the consent row's `user_agent` and `page`; its event sends `client_user_agent` and, as `event_source_url`, the Meta click's landing, else that page. Without both it answers `{skipped: "no website context"}`, and the simulator refuses a website event that lacks either.
- **Handlers**: `effects/conversion-google-ads.js` (Data Manager, a self-signed RS256 JWT, `aud` the Data Manager host, no `scope` and `kid` the key's `private_key_id` (AIP-4111), from the `GOOGLE_DATA_MANAGER_KEY` secret issued at the run's start, `sink.at`, idempotent on `transactionId`; Data Manager's answer is its acceptance of the request, and its asynchronous processing is not polled) and `effects/conversion-meta.js` (the Conversions API, `META_CAPI_TOKEN` as the credential, `reentry: "repeat"`, five attempts) ship in pronto and are embedded into the app's `effects/` where the program declares conversions. Both send the Conversion row's id as `transactionId` and `event_id`.
- **Local and integrate**: the `ads-simulator` hatch behind the `ads` bridge stands in for both sinks on the dev tier, as kind's, and a test-only fixture key signs for Google.
- **Releases**: a production deployment sends for real, a docker appliance's as a cloudflare or k8s one's. A deployment of tier `sandbox` sends none, as Snapcards' staging, unless `meta.tiers` says `conversions: true` ([[release-targets#Layers]]): its section of `config.json` names no sink for either effect, so its airlock (the edge's object) settles each `failed` "not deployed" with no dispatch, its dispatcher calls neither platform whatever a run names, and the dispatcher, its publish and `verify` ask for neither `GOOGLE_DATA_MANAGER_KEY` nor `META_CAPI_TOKEN`. A layer setting `conversions` in a program without them is refused. A conversion already queued when a deployment stops sending is settled not deployed at its next run. The compiler refuses a `gcp` target, whose airlock reaches the database and the AI gateway alone, and a `pages` one, which has no server. Every release refuses a google action or a meta pixel of `"0"` (`releaseRefusals` in `.pronto/cluster.json`), which launch and integrate accept.

### Events (`meta.events`)

Declared via `meta.events: #Events` (`actions?`, on by default); the event and its `validate()` are mecha's lake writer's (`services/lake/event.ts`), which `events/shape.ts` re-exports with the door's bounds, and the record argues the design ([[decisions/2026-11-22-telemetry-tags-and-consent#Events reach the lake at `/e`|events reach the lake at `/e`]]). Undeclared, none of what follows is rendered, on any target.

- **The terminal**: a `page` on each screen it shows, named by the path, with the referrer's origin and path; with `actions`, a `track` named `<screen>.<action>` for each submitted form and each app command clicked (its `--` dropped; never the browser's own invokers such as `show-modal`, and never a submit button's, whose form's submit is the action), carrying the route's params and the names of the form's fields (a command has none), never their values, and `intent.<name>` for each intent. Batches go at 20 events or 5 s, and by `sendBeacon` on `pagehide`.
- **The door**: `POST /e` with `{batch: [event, ...]}`. The door refuses a body with a `Content-Encoding` with `415`, since Vector would inflate it past the bound, bounds the body at `events/shape.json`'s 64 KB and answers `413` past it, closing the connection, whose unread rest would otherwise be taken for the next request; the close is the site's error route, so it holds for any 413 the door answers. It dials `{$PRONTO_UPSTREAM_EVENTS:vector:8686}` under the `events` hop's bound (`resilience.cue`), through caddy's sidecar on k8s.
- **Vector**: its `http_server` source decodes the whole body with `events/validate.vrl`, which `events/render.ts` writes from `shape.ts`: a batch of one to 100 events, each with seven required fields and optional client flag variants, every value checked as the writer's `validate()` checks it (`events/vrl-parity_test.ts` runs both over one table on the pinned Vector). Anything else is a `400` with `{code, message}`, the message naming the first thing wrong, and nothing of it goes on. A refusal must come from the decoder: a `remap` that aborts drops the event and the source still answers `200`. `/e` is open and its ids are claims, so a `throttle` keyed on the client address the door forwards (`X-Forwarded-For`) passes each address at most mecha's `#EventsPerClient` events a minute and drops the rest after the `200`. Its `http` sink posts what it accepted to the lake writer as `{"batch": [...]}`, retrying a `5xx` up to 20 times, backing off to 30 s, then dropping the batch, and drops the newest past a 10,000-event buffer: events are loss-tolerant, and the door never waits on the lake.
- **Delivery**: at-least-once. A batch the writer committed but whose answer was lost is retried and lands twice, and Basin's pipeline may repeat a record, so the table can hold an event more than once; `message_id`, minted by the terminal, is its identity, and every reader reads `events_dedup` (below). Nothing waits on the lake: a refused or dropped batch is lost, which events tolerate.
- **The lake**: mecha's lake writer, one replica, its files on a volume (an anonymous one under compose, the PVC `<app>-lake` on k8s), its catalog the database `lake` on the app's Postgres, which the migrate step's `databases` reconcile creates on every release, outside a transaction, so a live database gets it too. It is owned by the role `lake`, which the writer logs in as and which holds nothing of the app's; its password is the deployment's `LAKE_PASSWORD` (the Secret `<app>-lake-db` on k8s, whose managed role the operator keeps), which migrate sets on every release and the writer reads as `PGPASSWORD`, never in a URI. Vector merges events from many requests into one batch, so the writer drops an event it refuses, logging each with a count, and commits the rest. It refuses to start when its catalog names a file missing from its volume.
- **Targets**: compose and the docker appliance run Vector and the writer beside the app; k8s runs them in the app's namespace, behind NetworkPolicies that admit caddy's sidecar alone to Vector's and Vector alone to the writer. The compiler refuses `pages`, which has no server, `deno`, which serves the page alone, `gcp` and `aws`, where no Vector runs yet, and an app without `capabilities.auth`, whose auth service mints the guest session once a visitor writes and whose Postgres holds the lake's catalog (before a write, events carry a tab-ephemeral `visitor` id). Cloudflare lands them in Basin (below), which an operator reads through `sayt rill@cloudflare`. An integrate check declared `lake: true` reads the lake as a reader does: `LAKE_CATALOG`, the `lake` database as the database's own role, `LAKE_DATA`, the writer's files mounted read-only, and `LAKE_EXTENSIONS`, the extensions the writer's image installed (a volume seeded from the image under compose), for DuckDB opened with that `extension_directory` and autoinstall off, which `LOAD`s and never fetches, then `ATTACH 'ducklake:postgres:…' (DATA_PATH …, READ_ONLY)`. A host launch runs the host roster's Vector, resolved through `mise which vector` and never `PATH`, on the same config, on loopback; where Vector publishes no build (Intel macOS, Windows) mise installs none and the launch refuses at Vector's start.
- **Cloudflare**: the app Worker answers `/e` itself (`bundle/edge-events.ts`): `429` past 60 requests a minute from one client address (`CF-Connecting-IP`), counted by the Workers Rate Limiting binding `EVENTS_LIMIT` in a namespace of the Worker's own, per Cloudflare location and so approximately, which a terminal posting at 20 events or 5 s stays under at the container door's 600 events a minute; `413` past `events/shape.json`'s 64 KB, read no further; `400` in Vector's `{code, message}` shape, the message naming the first fault mecha's `validate()` finds, which the entry imports from the mecha it builds with; else `200` once `env.EVENTS.send()` takes the whole batch, each event stamped `received_at`. `EVENTS` binds a structured Basin stream (`<worker>_events`, its schema the lake's `EVENTS_COLUMNS`, no HTTP endpoint), which the pipeline `<worker>_events_to_lake` (`INSERT INTO … SELECT *`) copies into the R2 sink `<worker>_events_parquet`: zstd Parquet files in the bucket `<worker>-events` under `events/year=%Y/month=%m/day=%d/<uuid>.parquet`, a file every 300 s while events arrive. `publish-edge.ts` creates whichever of the bucket, the stream, the sink and the pipeline is missing before the Worker deploys, after its own refusals, then writes the stream's id into the binding. It refuses a held stream whose schema differs from the lake's columns (a stream's schema cannot change: name a new one, or delete it and its pipeline), a held sink of that name that is not R2 Parquet into `events/` (as an Iceberg one is), and a held pipeline whose SQL is anything but `INSERT INTO <sink> SELECT * FROM <stream>` (into another sink, from another stream, or keeping less), naming the commands that delete them; it deletes nothing. The sink is created with no access key, so wrangler mints its R2 credentials on Cloudflare's consent page, which opens in the releasing operator's browser; no release passes a secret for it. `--dry-run` lists what it would create and writes and deploys nothing. An SSR release's entry Worker answers `/e` the same way (`edge-ssr.ts`), ahead of every route it renders.
- **Rill on Cloudflare**: an app with `meta.events` and the `cloudflare` target gets the verb `sayt rill@cloudflare [--name=<worker>] [--port=<port>]` (`bundle/rill-cloudflare.ts`), its Worker name the release's. It needs `BASIN_READ_ACCESS_KEY_ID` and `BASIN_READ_SECRET_ACCESS_KEY`, the S3 credentials of an R2 API token with Object Read only, scoped to `<worker>-events` alone, and `CLOUDFLARE_ACCOUNT_ID`, which names R2's S3 endpoint `https://<account>.r2.cloudflarestorage.com`. The DuckDB CLI the app pins installs `httpfs` and `ducklake` (signed, at its own version) into `.pronto/development/rill-cloudflare/extensions/`, holds the key as a temporary `S3` secret scoped to the bucket, and reads `read_parquet('s3://<worker>-events/events/**/*.parquet')` into a new DuckLake under `.pronto/development/rill-cloudflare/runs/` (catalog `catalog.ducklake`, Parquet under `data/`), each column cast to its `EVENTS_COLUMNS` type, a timestamp without a zone read as UTC. A bucket with no file yet fails the copy. A run holds `.pronto/development/rill-cloudflare/lock` until it exits, and fails at once while another run holds it or while an earlier run's Rill container is still up. The directory is the operator's alone (`0700`); a run inside it is open to every reader, since Rill runs as its image's user, which is handed that run alone. Once its copy is whole, `current` is pointed at it and the older runs removed; a failed copy leaves `current` as it was, and its error has the secret key redacted. It then builds the `rill` target of `.bayt/compose.rill.yaml` and runs it with the run bind-mounted read-only at its own path, since DuckLake refuses a `DATA_PATH` other than the one it recorded, as `LAKE_CATALOG` and `LAKE_DATA`, published on `127.0.0.1:<port>` (9009 by default) until stopped. Nothing is written to Cloudflare; the operator's machine holds a copy of every event.

- **Rill**: the app's `rill/` project reads the lake: `rill.yaml` (`olap_connector: lake`, and every model refreshed each minute, under `rill start` too, since Rill serves a model's metrics from cache until the model refreshes), `connectors/lake.yaml`, `models/events_dedup.sql` (below), `metrics/events.yaml` (dimensions `name`, `type`, `path`; measures `events`, `actors`) and its explore, `dashboards/events.yaml`. The connector is Rill's own DuckDB, whose `init_sql` turns autoinstall and autoload off, `LOAD`s each extension mecha's image baked and `ATTACH 'ducklake:{{ .env.LAKE_CATALOG }}' AS lake (DATA_PATH '{{ .env.LAKE_DATA }}', READ_ONLY)`, `LAKE_CATALOG` being DuckLake's metadata path (`postgres:<conninfo>` under compose); an `attach:` connector would make the lake Rill's database and refuse every model. Compose runs it as mecha's `rill` service (`rilldata/rill` by digest, amd64 alone, its DuckDB's `ducklake`, `postgres_scanner`, `aws` and `azure` downloaded by checksum at build): logged in as `lake_reader`, which the `databases` reconcile grants SELECT on what `lake` creates and nothing else, its password `LAKE_READER_PASSWORD` (on k8s unset until Rill lands there, leaving the role no password, which an unset one also clears and an empty one is refused), the writer's files mounted read-only, on the internal network, published by a launch on `127.0.0.1` alone (`RILL_HTTP_PORT`) and routed by no door; the launch aggregate waits on its `/v1/health`. A host launch runs no Rill, and the docker appliance and k8s deploy none yet ([[decisions/2026-11-22-telemetry-tags-and-consent#Open|open]]).

### Funnels (`meta.funnels`)

Declared via `meta.funnels: [name]: #Funnel` beside `meta.events`, without which the compiler refuses it; the record argues the design ([[decisions/2026-11-22-telemetry-tags-and-consent#Rill and funnels|Rill and funnels]]). Each funnel is `steps` (two or more), a `window` (`<n> minutes|hours|days`, `n` at least 1) and `by`, `anonymous_id` (the default) or `user_id`; a `meta.funnels` that names no funnel is refused.

- **A step**: `event` is `page:<path>`, the path not empty, matching `type = 'page' AND name = '<path>'`, or any other name, matching `type = 'track' AND name = '<event>'` (`<screen>.<action>`, `intent.<name>`); `where`, optional, is a DuckDB predicate over the event row (`type`, `name`, `anonymous_id`, `user_id`, `"at"`, `properties`), ANDed in parentheses, one fragment and no `;`. The lint plans every `rill/` model with DuckDB, not squawk, so a `where` DuckDB cannot parse, bind or plan (a malformed pattern, a constant it cannot cast) is a finding.
- **The count**: an actor is the `by` column where it is not null. Every step-1 event is an attempt; an attempt reaches step k at its earliest step-k event later than its step k-1 and no later than its step-1 time plus `window`. An actor is counted once at step k when any of its attempts reaches it, so a returning visitor whose earlier visit stopped short still converts on a later one, over a model that spans all time.
- **The models**: `rill/models/events_dedup.sql` is `lake.events` one row per `message_id`, the first received, and every model reads it; `rill/models/funnel_<name>.sql` is `(step INTEGER, stage VARCHAR, event VARCHAR, entrants BIGINT)`, one row per step in order, `stage` the step's ordinal and `event` (`2. cards.open`), so two steps on one event are two stages, and `rill/metrics/funnel_<name>.yaml` its metrics view (dimensions `stage` and `event`, measure `entrants`), which a `funnel_chart` in `rill/dashboards/funnels.yaml` draws by `stage`, in the funnel's order. Undeclared, no funnel model, view or canvas is emitted.

## One graph

```
form or reduce ──► collection (optimistic, outbox) ──► PostgREST ──► Postgres
                        ▲                                               │
                        └────────────── Electric shape ◄─────────── WAL ┤
                                                                        │
collections ──► live query ──► region ──► DOM          bus ◄── Conduit ◄┘
                                                        │
                                          pipeline transform ──► sink table
```

- **Collections are the graph's input nodes**, not its sink. An optimistic
  local write and a row synced from the server arrive at the same node, which
  is why one model covers the terminal and the cluster.
- **Postgres is upstream of reads and downstream of writes.**
- **The region is the sink**, and the terminal owns it. Rows are keyed by
  primary key, so the sink applies a delta rather than diffing two trees
  ([screen updates](https://github.com/bonisoft3/omnishell/blob/v0.74.0/docs/screen-updates.md#when-data-changes)).
  A sink whose input empties takes its output with it: a vanished row is a
  removal, never a template left standing over the last value.
- **A pipeline is the same shape one tier down.** The bus carries the
  messages, the transform is the pure operator, and its sink table is a
  materialised derived collection, kept off the publication so the pipeline
  does not feed itself ([the lattice](lattice.md#the-durability-ladder)).
- **Durability is an axis of the input nodes**
  ([the lattice](lattice.md)). A `tab` or `device` entity is a collection the
  browser builds from a local factory; the rest arrive through a shape or an
  outbox. A tab-local toggle is read by a region and written by a form exactly
  like a server row, so interface state needs no component, no lifecycle and no
  second data language.

A region's read is a query the store maintains
([omnishell's data](https://github.com/bonisoft3/omnishell/blob/v0.74.0/docs/data.md#a-regions-rows)).
Server-computed reads (full-text search, embed-path filters, hinted or nested
embeds, a filter the store cannot translate) stay PostgREST queries, re-run
when a table they depend on changes. The collections are the change signal,
never a clock.

## Dual planes and the kinetic contract

A program's state lives in two planes, a hierarchy traded on fan-out
against latency:

| | DOM plane | Kinetic plane |
| --- | --- | --- |
| State | durable entities (`tab`, `device`, `offline`, `live`, `server`) moved by IVM: the store, Electric shapes, the pipelines | a deterministic engine's frames below `tab`, moved by GGPO-style rollback with prediction |
| Presented by | HTML and CSS over rows | canvas, in a presenter's worker ([the seats](https://github.com/bonisoft3/omnishell/blob/v0.74.0/docs/terminal.md#the-seats)) |
| Fans out | one to many | few to few: one session's peers |
| Latency | a round trip per change | none locally; a late input is a rollback |

The DOM plane composes the kinetic one: a Cortex state hosts a kinetic
child, and the child reaches rows only by **lifting milestones**, the
app-level events the engine names (a checkpoint, a stage's end, a duel's
finish), each at a confirmed frame, with every seat's inputs since the last
one. Confirmation is the condition and the milestone the trigger, so a
lifted row is never rolled back and nothing is lifted per frame. Authority
runs one way: a row can overrule the kinetic plane, never the reverse. A
reader past the session's peers reads the lifted rows. Scrubbing the DOM
plane's history to a milestone loads the kinetic host at its frame; between
milestones the host's ring travels frame by frame.

The engine contract that makes this hold is the kinetic host's
([Kinetic host](https://github.com/bonisoft3/omnishell/blob/v0.74.0/docs/kinetic.md)): `initState(seed)`,
`advanceFrame(state, cmd)`, and `saveState`/`loadState` with
$\text{loadState} \circ \text{saveState} = \text{id}$, checked by its sync
test on every tick. Why each piece is where it is, and what was rejected, is
[[decisions/2026-10-23-kinetic-machine|the kinetic-machine record]].

## Rejected

- **Test configs that name where the platform lives** — written from `mise
  where`, they carry one machine's absolute paths; rewritten by copybara for
  each mirror, the mirror runs a config the monorepo never tested, and a
  rewrite whose text drifted passes as a no-op.
- **The workspace at the repository's root** — the root's `package.json` is
  mecha's npm workspace, which needs `nodeModulesDir` manual where the apps'
  tests need none, and a workspace has one.
- **JSR for the platform's modules** — publishing needs an account, and the
  registry is a central service the mirrors do not need.
- **pnpm `github:` dependencies** — they install into `node_modules`, under
  which deno refuses to strip TypeScript.
- **Returned requests as a namespace beside state** — it repeats MVC's
  controller, which collapses what changed into where things live.
- **Deriving `#emit` by matching field names across the parts** — CUE
  comments are not values, and the lowering is a projection rather than a
  rename: the app's screens become the terminal's file paths, and even identity
  is `meta.name` on one side and `app` on the other. A part changing shape is a
  compile error at every stale reference, so the hand-written wiring cannot
  drift silently.
- **A generic capability map sized from one example** — named groups under
  `capabilities`, the way `auth` has its own field, beat a wrapper built for a
  guess.
- **Capability groups invented per need** — `sensors`, `background`,
  `hardware`, `os-bridge` and `network-peer` are caniuse's own categories,
  grouped by the shape of the authority they grant rather than by topic. GPU
  and Worker APIs (WebGL, WebGPU, OffscreenCanvas, SharedArrayBuffer) are no
  capability: they are the `isolation` axis, which boundary a unit runs behind,
  a different question from which resource it may reach.
- **`transport` for the unit boundary** — a compartment passes no messages;
  what varies across compartment, realm and agent is the boundary, so the
  field is `isolation`.
- **`pages` for screens** — "screen" is the design-layer word both Apple's and
  Android's guidelines use, while their API class names have changed twice.
- **`islands` for handlers** — Astro's islands are hydrated components that own
  their DOM, nearly the opposite of a pure function with nothing endowed.
  Elm's `update` assumes the whole model, which a handler is denied, and
  React's `useEffect` assumes the imperative access SES exists to prevent; a
  plain event handler has the right shape, bounded arguments in and a decision
  out.
- **A file extension for Jessie** — Jessie is a subset of JavaScript's syntax,
  so a handler must stay loadable as an ES module; `#File.format` tells a
  handler apart as `"jessie"`, and `#Jessie` pins its path to `.js`.
- **Reaching the terminal's shell files by `src:` path** — `@embed` cannot
  cross a directory and `write.ts` refuses a `src` leaving the app, so the
  content travels through the package graph as values.
