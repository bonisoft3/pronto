// Bundles a pronto app into one HTML document: the interpreter and the cluster
// as one module written inline, the files shell.json serves in a base64 table,
// the migrations and RLS for the cluster the page boots with the drains it
// calls (.pronto/cluster.json), and PGlite's wasm and data as base64 of gzip
// inflated at boot. The module is `deno bundle`'s, so
// the page resolves through the same map and lock `deno run` would, and it is
// written inline so `import.meta.url` is the page's own, which PGlite's
// relative asset URLs resolve against. Inline script data cannot carry `<!--`
// or `</script`: the data rides as base64, and executable scripts escape both.
//
//   deno run -A --config bundle/deno.json bundle/bundle.ts <appDir> --omnishell <dir> --mecha <dir> [--base /prefix] [--derived <file>] [--out <dir>] [--clock ticker|disabled]
//
// The interpreter is omnishell's and the cluster is mecha's, so both roots are
// named by the caller; the module resolves `omnishell/` and `mecha-browser/`
// through a map written from them, and the cluster's own pins and lock ride along.
//
// --base mounts the page under a path prefix, as a GitHub Pages project site
// does: the shell reads it from its config, takes it off every address it
// matches and puts it on every address it composes, and the same document is
// written as 404.html, which is what makes a deep link boot instead of 404.
//
// --derived names the rows the app's streams and computations derive, as
// derived.ts writes them, run after the migrations: the page runs neither, its
// drains and its clock aside, so what they derive ships as it stood when the
// page was bundled.
import { encodeBase64 } from '@std/encoding/base64'
import * as path from 'node:path'
import { computationPackages, computationDefinitions, computationMachine, browserComputations } from './compute.ts'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assetPaths, bundlePins, clusterPayload, clusterPins, pins } from './cluster-payload.ts'
import { pageDefaults, pageFlagSql } from './pages-flags.ts'
import { ASSET_FILES } from './database-assets.ts'
import { loadShell } from '../load-shell.ts'

function fail(msg: string): never {
  console.error(`bundle: ${msg}`)
  Deno.exit(1)
}

const here = path.dirname(fileURLToPath(import.meta.url))
const args = Deno.args.slice()
const app = path.resolve(args.shift() ?? fail('usage: bundle.ts <appDir> --omnishell <dir> --mecha <dir> [--base /prefix] [--derived <file>] [--out <dir>] [--clock ticker|disabled]'))
const flags: Record<string, string> = {}
while (args.length) {
  const flag = args.shift()!
  if (flag === '--no-cluster' || flag === '--external-cluster' || flag === '--update-lock') {
    flags[flag] = 'true'
  } else {
    flags[flag] = args.shift() ?? fail(`${flag} takes a value`)
  }
}
const omnishell = path.resolve(flags['--omnishell'] ?? fail('--omnishell names the interpreter root'))
const mecha = path.resolve(flags['--mecha'] ?? fail('--mecha names the mecha root'))
const base = (flags['--base'] ?? '').replace(/\/$/, '')
if (base && !base.startsWith('/')) fail(`--base is a path from the site root, such as /truco, not ${base}`)
const out = path.resolve(flags['--out'] ?? path.join(app, 'dist/browser'))
for (const flag of Object.keys(flags)) if (!['--omnishell', '--mecha', '--base', '--derived', '--out', '--no-cluster', '--external-cluster', '--clock', '--update-lock', '--deployment'].includes(flag)) fail(`unknown flag ${flag}`)
// A frozen archive's page runs no clock over the schedules it keeps.
const clock = flags['--clock'] ?? 'ticker'
if (clock !== 'ticker' && clock !== 'disabled') fail('--clock must be ticker or disabled')

const read = (p: string) => Deno.readTextFile(path.join(app, p))
const shell = await loadShell(app, { inlineSeed: true }) as {
  flagsOnlyDatabase?: boolean
  flags?: string[]
  staticFlags?: ReturnType<typeof pageDefaults>
  access?: Record<string, unknown>
  seedBlobs?: { dir: string }
  routes: { files: Record<string, string | string[]>; ssr?: string }[]
  i18n?: { locales: Record<string, unknown> }
  migrations: string[]
  tables: string[]
  units?: Record<string, { isolation: string; src: string; files: string[]; role?: string; self?: boolean }>
  hostDom?: Record<string, { src: string }>
  prefix?: string
}
// A presenter reads its pinned scripts and files through its own seat, which
// no shim answers.
const presenters = Object.entries(shell.units ?? {}).filter(([, u]) => u.role === 'presenter').map(([n]) => n)
if (presenters.length) fail(`presenter units are not bundled yet: ${presenters.join(', ')}`)

// A module carries the two sequences only in a string, a regex or a comment,
// where `\/` and `\!` read as the character.
const scriptText = (text: string) => text.replace(/\r\n?/g, '\n').replaceAll('\0', '\\x00').replaceAll('</script', '<\\/script').replaceAll('<!--', '<\\!--')
// The served set is shell config's: what its routes name, the catalogues its
// locales name, agent worker units, and the shell's own stylesheets (shell.json itself is written below).
const served = new Set<string>(['shell/shell.css', 'shell/design.css'])
const entryHtml = await read('shell/index.html')
for (const [, href] of entryHtml.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)) {
  if (!isExternal(href)) served.add(new URL(href, 'file:///shell/').pathname.slice(1))
}
for (const route of shell.routes) {
  for (const v of Object.values(route.files)) for (const f of typeof v === 'string' ? [v] : v) served.add(f)
}
for (const u of Object.values(shell.units ?? {})) {
  if (u.isolation !== 'agent') continue
  served.add(u.src)
  for (const f of u.files) served.add(f)
}
for (const loc of Object.keys(shell.i18n?.locales ?? {})) served.add(`messages/${loc}.json`)
const files: Record<string, string> = {}
for (const p of [...served].sort()) {
  if (p.startsWith('/omnishell/')) files[p.slice(1)] = await Deno.readTextFile(path.join(omnishell, p.slice('/omnishell/'.length)))
  else if (p.startsWith('/')) fail(`${p} is served from neither the app nor the terminal`)
  else files[p] = await read(p)
}
// An agent is fetched by its seat and started from a blob:, so the shim
// answers it like any other file. A realm is a document of its own: its
// declared scripts and sheets are inlined into it, it rides as inert base64
// beside the boot, and the seat frames this very document with the unit named
// in the fragment (omnishell hatch.js selfSrc), which the boot then writes
// instead of the app. A reference the unit makes to anything it did not
// declare is refused rather than left to 404 in the frame.
const realms: Record<string, string> = {}
for (const [name, unit] of Object.entries(shell.units ?? {})) {
  if (unit.isolation === 'agent') continue
  const dir = path.posix.dirname(unit.src)
  const declared = (ref: string) => {
    const p = path.posix.normalize(path.posix.join(dir, ref))
    if (!unit.files.includes(p)) fail(`unit ${name} loads ${ref}, which its files do not declare`)
    return p
  }
  let doc = await read(unit.src)
  for (const m of [...doc.matchAll(/<script\b([^>]*?)\s+src="([^"]+)"([^>]*)><\/script>/g)]) {
    if (isExternal(m[2])) continue
    doc = doc.replace(m[0], () => `<script${m[1]}${m[3]}>${scriptText(Deno.readTextFileSync(path.join(app, declared(m[2]))))}</script>`)
  }
  for (const m of [...doc.matchAll(/<link\b[^>]*\brel="stylesheet"[^>]*\bhref="([^"]+)"[^>]*>/g)]) {
    if (isExternal(m[1])) continue
    doc = doc.replace(m[0], () => `<style>${Deno.readTextFileSync(path.join(app, declared(m[1])))}</style>`)
  }
  for (const m of doc.matchAll(/\b(?:src|href)="([^"#][^"]*)"/g)) {
    if (!isExternal(m[1])) fail(`unit ${name} references ${m[1]}, which a single-file page cannot serve`)
  }
  realms[name] = doc
  unit.self = true
}
if (shell.flags && !flags['--external-cluster']) {
  const { flags: definitions } = JSON.parse(await read('flags.flagd.json'))
  const { deployments } = JSON.parse(await read('config.json'))
  shell.staticFlags = pageDefaults(definitions, deployments, flags['--deployment'] ?? Deno.env.get('PRONTO_DEPLOYMENT') ?? 'pages')
  if (shell.flagsOnlyDatabase) shell.migrations = []
  delete shell.flagsOnlyDatabase
  shell.tables = shell.tables.filter(table => table !== 'pronto_client_flags')
  if (shell.access) delete shell.access.pronto_client_flags
}
if (base) shell.prefix = base
for (const route of shell.routes) route.ssr = 'spa'
files['shell/shell.json'] = JSON.stringify(shell)

// A stylesheet's @import is fetched by the browser, not by the shim, so each
// import is inlined into the sheet that asks for it, imports of imports too. A
// screen's sheet and the shell's own are injected into the head, so their
// imports resolve against /shell/; a shared sheet is fetched at its own path
// and its imports resolve beside it. An import the bundler does not read is
// refused rather than left to the browser.
const IMPORT = /@import\s+(?:url\(\s*["']?([^"')]+?)["']?\s*\)|["']([^"']+)["'])\s*;/g
const inHead = new Set(['shell/shell.css', 'shell/design.css', ...shell.routes.map((r) => r.files.css as string)])
const baseOf = (p: string) => (inHead.has(p) ? 'file:///shell/' : `file:///${path.posix.dirname(p)}/`)
const inlined = new Map<string, string>()
const cssAssets = new Map<string, string>()
const CSS_TOKEN = /@import\s+(?:url\(\s*["']?[^"')]+?["']?\s*\)|["'][^"']+["'])\s*;|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|url\(\s*(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|((?:\\[\s\S]|[^\s)\\])+))\s*\)/gi
function rebaseAssets(sheet: string, p: string): string {
  return sheet.replace(CSS_TOKEN, (token, double, single, bare) => {
    const value = double ?? single ?? bare
    if (value === undefined) return token
    if (value.includes('\\')) fail(`${p} names a CSS asset with escapes: ${value}`)
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(value)) return token
    const resolved = new URL(value, baseOf(p))
    const target = decodeURIComponent(resolved.pathname).slice(1)
    if (target.split('/').includes('..') || target.includes('\\')) fail(`${p} names an invalid CSS asset: ${value}`)
    const source = target.startsWith('omnishell/')
      ? path.join(omnishell, target.slice('omnishell/'.length))
      : path.join(app, target)
    cssAssets.set(target, source)
    return `url("${base}${resolved.pathname}${resolved.search}${resolved.hash}")`
  })
}
// A comment is prose: an @import in one is neither inlined nor refused. A
// string is code, and a `/*` inside one opens no comment.
const TOKEN = /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\/\*[\s\S]*?\*\//g
/** The sheet as alternating code and comments, code first. */
function parts(sheet: string): string[] {
  const out = ['']
  let at = 0
  for (const m of sheet.matchAll(TOKEN)) {
    out[out.length - 1] += sheet.slice(at, m.index)
    if (m[0].startsWith('/*')) out.push(m[0], '')
    else out[out.length - 1] += m[0]
    at = m.index + m[0].length
  }
  out[out.length - 1] += sheet.slice(at)
  return out
}
const comment = (i: number) => i % 2 === 1
const outsideComments = (sheet: string, f: (code: string) => string) =>
  parts(sheet).map((part, i) => (comment(i) ? part : f(part))).join('')
function inline(p: string, asking: string[]): string {
  if (asking.includes(p)) fail(`${asking.join(' imports ')} imports ${p} again`)
  let sheet = inlined.get(p)
  if (sheet === undefined) {
    sheet = outsideComments(rebaseAssets(files[p], p), (code) => code.replace(IMPORT, (_m, a, b) => {
      const target = new URL(a ?? b, baseOf(p)).pathname.slice(1)
      if (!(target in files)) fail(`${p} imports ${target}, which shell.json does not serve`)
      return inline(target, [...asking, p])
    }))
    if (parts(sheet).some((part, i) => !comment(i) && /@import\b/.test(part))) fail(`${p} carries an @import the bundler does not inline`)
    inlined.set(p, sheet)
  }
  return sheet
}
for (const p of Object.keys(files)) if (p.endsWith('.css')) files[p] = inline(p, [])

// An app with no migration has no cluster to boot: its document carries the
// files alone, and the page runs the shell without PGlite.
const clustered = !flags['--external-cluster'] && !flags['--no-cluster'] && shell.migrations.length > 0
const derived = flags['--derived']
if (derived && !clustered) fail('--derived names rows for a cluster, and this app has no migration')
const cluster = clustered ? await clusterPayload(app, mecha, shell, { derived, clock, flagSql: shell.staticFlags && pageFlagSql(shell.staticFlags.values) }) : undefined
const programs = clustered ? await computationPackages(app, mecha) : []
const compute = programs.length ? { ...await browserComputations(programs, mecha), computations: computationDefinitions(programs) } : undefined

// The module's map: the cluster's pins, rebased from where they are written,
// the bundler's own, and the two roots. The cluster's lock is the module's,
// frozen, so a pin the lock does not carry is refused rather than resolved anew.
const rebase = (file: string, imports: Record<string, string>) =>
  Object.fromEntries(Object.entries(imports).map(([k, v]) => [
    k.startsWith('.') ? String(pathToFileURL(path.resolve(path.dirname(file), k))) : k,
    v.startsWith('.') ? String(pathToFileURL(path.resolve(path.dirname(file), v))) : v,
  ]))
const pinsFile = clusterPins(mecha)
const pageLock = path.join(mecha, 'packages/mecha-browser/page.lock')
const map: { imports: Record<string, string> } = {
  imports: {
    ...rebase(pinsFile, pins(pinsFile)),
    ...rebase(path.join(here, 'deno.json'), bundlePins(path.join(here, 'deno.json'))),
    'omnishell/': String(pathToFileURL(path.join(omnishell, 'interpreter') + '/')),
    'mecha-browser/': String(pathToFileURL(path.join(mecha, 'packages/mecha-browser') + '/')),
    'node:fs': String(pathToFileURL(path.join(here, 'node-shims.ts'))),
    'node:path': String(pathToFileURL(path.join(here, 'node-shims.ts'))),
    'fs': String(pathToFileURL(path.join(here, 'node-shims.ts'))),
    'path': String(pathToFileURL(path.join(here, 'node-shims.ts'))),
  },
}
// The page's PGlite is mecha's build, the engine the edge and the machine
// tests run, so pgl_step and the modules linked into it are the page's too.
const pglite = cluster ? await (await import(String(pathToFileURL(path.join(mecha, 'packages/mecha-pglite/fetch.ts')))) as { mechaPglite: (root: string) => Promise<URL> }).mechaPglite(path.join(app, '.pronto/development')) : undefined
if (pglite) map.imports['@electric-sql/pglite'] = new URL('index.js', pglite).href
const work = await Deno.makeTempDir({ prefix: 'bundle-' })
const jsFile = path.join(work, 'page.js')
const sesFile = path.join(work, 'ses.js')
let js: string
try {
  const ses = await Deno.readTextFile(path.join(omnishell, 'interpreter/vendor/ses.umd.min.js'))
  await Deno.writeTextFile(sesFile, `export function installSes() {\n${ses}\n}\n`)
  map.imports['pronto-bundle-ses'] = String(pathToFileURL(sesFile))
  const computeMachineFile = path.join(work, 'compute-machine.js')
  await Deno.writeTextFile(computeMachineFile, programs.length ? await computationMachine(omnishell) : 'export default {}')
  map.imports['pronto-bundle-compute-machine'] = String(pathToFileURL(computeMachineFile))
  // A host-DOM hatch is a module the terminal imports by path, which no shim
  // can answer, so each is compiled into the page and handed to the shell by
  // its src (omnishell host-dom.js hostDomModules).
  const hatches = Object.values(shell.hostDom ?? {}).map((h) => h.src)
  const hatchesFile = path.join(work, 'hatches.js')
  await Deno.writeTextFile(hatchesFile, [
    ...hatches.map((src, i) => `import * as h${i} from ${JSON.stringify(String(pathToFileURL(path.join(app, src))))}`),
    `export const hostDomModules = {${hatches.map((src, i) => `${JSON.stringify(src)}: h${i}`).join(', ')}}`,
  ].join('\n') + '\n')
  map.imports['pronto-bundle-hatches'] = String(pathToFileURL(hatchesFile))
  const { clientEngineConfig } = await import(pathToFileURL(path.join(mecha, 'packages/client/runtime.ts')).href)
  const config = await clientEngineConfig(work, map)
  const bundled = new Deno.Command(Deno.execPath(), {
    args: [
      'bundle', '--config', config, '--platform', 'browser', '--format', 'esm', '--packages', 'bundle',
      ...(!shell.flags?.length || shell.staticFlags ? ['--external', './feature-flags.js'] : []),
      '--lock', pageLock, ...(flags['--update-lock'] ? [] : ['--frozen']), '--output', jsFile, path.join(here, 'page.ts'),
    ],
    env: { DENO_NO_PACKAGE_JSON: '' },
    stdout: 'inherit',
    stderr: 'inherit',
  }).outputSync()
  if (!bundled.success) fail('deno bundle failed')
  js = await Deno.readTextFile(jsFile)
  // Browsers cannot resolve bare node:* specifiers. NodeFS in PGlite is never
  // invoked in browser environments, so replace any dangling node:* imports with
  // safe browser shims so that scripts parse and run without network CORS errors.
  js = js
    .replaceAll(/import\s*\*\s*as\s+(\w+)\s+from\s*["']node:fs["'];?/g, 'const $1 = { existsSync: () => false, mkdirSync: () => {} };')
    .replaceAll(/import\s*\*\s*as\s+(\w+)\s+from\s*["']node:path["'];?/g, 'const $1 = { resolve: (...a) => a.filter(Boolean).join("/"), join: (...a) => a.filter(Boolean).join("/") };')
    .replaceAll(/import\s*\*\s*as\s+(\w+)\s+from\s*["']node:[^"']+["'];?/g, 'const $1 = {};')
} finally {
  await Deno.remove(work, { recursive: true })
}

let assets = {}
if (cluster) {
  const gz64 = async (f: string) => {
    const bytes = (await Deno.readFile(f)) as Uint8Array<ArrayBuffer>
    return encodeBase64(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).bytes())
  }
  const files = assetPaths(pins(pinsFile))
  for (const k of ['wasm', 'data', 'initdb'] as const) files[k] = fileURLToPath(new URL(ASSET_FILES[k].file, pglite))
  assets = Object.fromEntries(await Promise.all(Object.entries(ASSET_FILES).map(async ([k, { gzip }]) =>
    [k, gzip ? await gz64(files[k as keyof typeof files]) : encodeBase64(await Deno.readFile(files[k as keyof typeof files]))])))
}
const payload = {
  files,
  ...(cluster ? { cluster: { ...cluster, assets, compute } } : {}),
}

const b64 = (s: string) => encodeBase64(new TextEncoder().encode(s))
const module = scriptText(js)
// A function, so a `$` in a stylesheet is written as it is and not read as
// a replacement pattern.
const replace = (html: string, from: string | RegExp, to: string) => {
  const next = html.replace(from, () => to)
  return next === html ? fail(`shell/index.html: ${String(from)} not found`) : next
}
let html = entryHtml
if (programs.length) html = html.replace(/trusted-types ([^";]+)/g, '$& mecha-compute').replace("connect-src 'self'", "connect-src 'self' blob:")
html = replace(html, '<link rel="stylesheet" href="./shell.css">', `<style>${files['shell/shell.css']}</style>`)
html = replace(html, '<link rel="stylesheet" href="./design.css">', `<style>${files['shell/design.css']}</style>`)
html = html.replace(/<link rel="stylesheet" href="([^"]+)">/g, (_match, href) => {
  const p = new URL(href, 'file:///shell/').pathname.slice(1)
  if (!(p in files)) fail(`shell/index.html links ${p}, which shell.json does not serve`)
  return `<style>${files[p]}</style>`
})
html = html.replace(/<link rel="modulepreload"[^>]*>\n/g, '').replace(/<script type="speculationrules">[\s\S]*?<\/script>\n/, '')
// A preload of a file the shim serves goes to the network past it: on a host
// that answers an unknown path with the document, it downloads the whole page.
html = html.replace(/<link rel="preload" href="([^"]+)"[^>]*>\n/g, (tag, href) => {
  if (isExternal(href)) return tag
  const p = new URL(href, 'file:///shell/').pathname.slice(1)
  return p in files ? '' : fail(`shell/index.html preloads ${p}, which shell.json does not serve`)
})

function isExternal(url: string) {
  return url.startsWith('data:') || url.startsWith('http://') || url.startsWith('https://') || url.startsWith('//')
}

// Mirrors #faviconPlan href emission in schema.cue (./ relative to shell/, / relative to root).
const resolveShellAsset = (appPath: string, href: string): string | null => {
  if (isExternal(href)) return null
  if (href === '/manifest.webmanifest') return path.join(appPath, 'shell', 'manifest.webmanifest')
  if (href.startsWith('/')) return path.join(appPath, href.slice(1))
  return path.join(appPath, 'shell', href.replace(/^\.\//, ''))
}

// Mirrors #manifestPlan icon emission in schema.cue (all local paths relative to root).
const resolveManifestIcon = (appPath: string, src: string): string | null =>
  isExternal(src) ? null : path.join(appPath, src.startsWith('/') ? src.slice(1) : src.replace(/^\.\//, ''))

const inlineAsset = async (filePath: string, label: string): Promise<string> => {
  const ext = path.extname(filePath).toLowerCase()
  const mime =
    ext === '.svg' ? 'image/svg+xml' :
    ext === '.png' ? 'image/png' :
    ext === '.ico' ? 'image/x-icon' :
    ext === '.webp' ? 'image/webp' :
    ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' :
    fail(`${label}: unsupported asset format: ${ext}`)
  const data = await Deno.readFile(filePath)
  return `data:${mime};base64,${encodeBase64(data)}`
}

for (const match of html.matchAll(/<link\s+[^>]*rel=["'][^"']*\bicon\b[^"']*["'][^>]*>/gi)) {
  const tag = match[0]
  const hrefMatch = tag.match(/href=["']([^"']+)["']/)
  if (!hrefMatch) continue
  const fullPath = resolveShellAsset(app, hrefMatch[1])
  if (fullPath) {
    const dataUri = await inlineAsset(fullPath, 'shell/index.html')
    const inlinedTag = tag.replace(hrefMatch[0], () => `href="${dataUri}"`)
    html = html.replace(tag, () => inlinedTag)
  }
}

for (const match of html.matchAll(/<link\s+[^>]*rel=["']manifest["'][^>]*>/gi)) {
  const tag = match[0]
  const hrefMatch = tag.match(/href=["']([^"']+)["']/)
  if (!hrefMatch) continue
  const fullPath = resolveShellAsset(app, hrefMatch[1])
  if (!fullPath) continue
  const manifestText = await Deno.readTextFile(fullPath)
  const manifestObj: Record<string, unknown> = JSON.parse(manifestText)
  const cleanBase = base ? (base.endsWith('/') ? base : base + '/') : undefined
  const rebasePath = (u: string): string => {
    if (u.includes('://') || u.startsWith('//')) return u
    if (cleanBase) return u.startsWith('/') ? cleanBase + u.slice(1) : cleanBase + u.replace(/^\.\//, '')
    return u.startsWith('./') ? '/' + u.slice(2) : u
  }

  if (typeof manifestObj.start_url === 'string') {
    manifestObj.start_url = rebasePath(manifestObj.start_url)
  }
  if (typeof manifestObj.scope === 'string') {
    manifestObj.scope = rebasePath(manifestObj.scope)
  }
  if (Array.isArray(manifestObj.shortcuts)) {
    for (const sc of manifestObj.shortcuts as Array<Record<string, unknown>>) {
      if (typeof sc.url === 'string') {
        sc.url = rebasePath(sc.url)
      }
    }
  }
  if (Array.isArray(manifestObj.icons)) {
    for (const icon of manifestObj.icons as Array<Record<string, unknown>>) {
      if (typeof icon.src === 'string') {
        const iconPath = resolveManifestIcon(app, icon.src)
        if (iconPath) {
          icon.src = await inlineAsset(iconPath, 'manifest icon')
        }
      }
    }
  }
  const inlinedManifestJson = JSON.stringify(manifestObj)
  const manifestDataUri = `data:application/manifest+json;base64,${encodeBase64(new TextEncoder().encode(inlinedManifestJson))}`
  const inlinedTag = tag.replace(hrefMatch[0], () => `href="${manifestDataUri}"`)
  html = html.replace(tag, () => inlinedTag)
}
// Bundling changes external scripts into inline scripts; authorize only their
// exact bytes under every policy, including a script-src-elem override.
const hash = `'sha256-${encodeBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(module))))}'`
html = html.replace(/<meta\b[^>]*>/gi, (tag) => {
  if (!/\bhttp-equiv\s*=\s*["']Content-Security-Policy["']/i.test(tag)) return tag
  return tag.replace(/\bcontent\s*=\s*"([^"]*)"/i, (_attribute, policy: string) => {
    const directives = policy.split(';').map((d) => d.trim()).filter(Boolean)
    const find = (name: string) => directives.findIndex((d) => d.split(/\s/)[0] === name)
    const element = find('script-src-elem')
    const script = element < 0 ? find('script-src') : element
    if (script >= 0) directives[script] = `${directives[script].replace(/\s+'none'(?=\s|$)/g, '')} ${hash}`
    else {
      const fallback = directives[find('default-src')]?.split(/\s+/).slice(1).filter((s) => s !== "'none'") ?? []
      directives.push(['script-src', ...fallback, hash].join(' '))
    }
    return `content="${directives.join('; ')}"`
  })
})
// The policy is installed by the document's first script rather than parsed
// from markup, because the same file is also a realm unit's document: in a
// sandboxed frame (an opaque origin) whose fragment names a unit, the boot
// writes that unit and an unclosed <plaintext>, which ends parsing of the rest
// of this document as markup, so the app never runs there and the unit runs
// under no policy of the app's. Anywhere else the policy goes in first; only
// inert unit data precedes the boot. A malformed unit still installs it.
let policy = ''
html = html.replace(/<meta\b[^>]*\bhttp-equiv\s*=\s*["']Content-Security-Policy["'][^>]*>\n?/i, (tag) => {
  policy = /\bcontent\s*=\s*"([^"]*)"/i.exec(tag)![1].replaceAll('&quot;', '"').replaceAll('&amp;', '&')
  return ''
})
const boot = `(()=>{const policy=()=>{const m=document.createElement("meta");m.httpEquiv="Content-Security-Policy";m.content=${JSON.stringify(policy)};document.head.append(m)};` +
  `const name=new URLSearchParams(location.hash.slice(1)).get("pronto-unit");` +
  `const unit=name!==null&&self.origin==="null"?document.getElementById("pronto-unit-"+name):null;` +
  `if(!unit){if(${JSON.stringify(policy)})policy();return}` +
  `let doc;try{doc=new TextDecoder().decode(Uint8Array.from(atob(unit.textContent),(c)=>c.charCodeAt(0)))}catch(e){policy();throw e}` +
  `document.write(doc+"<plaintext hidden>")})()`
html = html.replace(/<head\b[^>]*>/, (head) =>
  head + Object.entries(realms).map(([name, doc]) => `<script type="application/octet-stream" id="pronto-unit-${name}">${b64(doc)}</script>`).join('') +
    `<script>${scriptText(boot)}</script>`)
html = replace(
  html,
  '<script type="module" src="./boot.js"></script>',
  `<script type="application/octet-stream" id="pronto-payload">${b64(JSON.stringify(payload))}</script>\n` +
    `<script type="module">${module}</script>`,
)

await Deno.mkdir(out, { recursive: true })
for (const [target, source] of cssAssets) {
  const destination = path.join(out, target)
  await Deno.mkdir(path.dirname(destination), { recursive: true })
  await Deno.copyFile(source, destination)
}
await Deno.writeTextFile(path.join(out, 'index.html'), html)
// A host that answers an unknown path with 404.html serves the same document
// there, and the deep link boots.
if (base) await Deno.writeTextFile(path.join(out, '404.html'), html)
console.error(`bundle: ${out}/index.html, ${(html.length / 1024 / 1024).toFixed(2)} MB, ${Object.keys(files).length} files, ${cluster ? `${cluster.sql.length} sql${derived ? ', derived rows last' : ''}` : 'no cluster'}`)
