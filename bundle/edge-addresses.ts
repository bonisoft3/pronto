/// <reference lib="dom" />
/// <reference lib="dom.iterable" />
import { documents, extensionless } from './edge-templates.ts'
import { loadShell } from '../load-shell.ts'
import * as path from 'node:path'
import { parseHTML } from 'npm:linkedom@0.18.4'

/** What this reads of omnishell's release addressing (server/release-addresses.ts). */
interface Release {
  imports: Record<string, string>
  screens: Record<string, string[]>
  cfg: {
    routes: { path: string; screen?: string; paths?: Record<string, string>; access?: 'public' | 'private'; ssr?: 'spa' | 'ssg' | 'ssr'; nav?: { entries?: { params?: Record<string, string> }[] }; files: Record<string, string | string[]> }[]
    i18n?: { locales?: Record<string, unknown> }
    prefix?: string
    presenter?: { policy: string }
    units?: Record<string, { isolation: string; subdomain?: string; files: string[] }>
  }
}
/** An RTCIceServer, as omnishell's release addressing writes it. */
export interface IceServer {
  urls: string | string[]
  username?: string
  credential?: string
}
/** File protocol with the pinned Omnishell installation resolved by Mise. */
export async function prepareAssets(omnishell: string, request: {
  operation: 'check' | 'finalize'
  tree: string
  binding: { documents?: typeof documents; htmlSuffix?: string; iceServers?: IceServer[]; frames?: string[]; nativeBridge?: string; ed25519Pkcs8?: string }
  previous?: string
}): Promise<Release | null> {
  const exchange = await Deno.makeTempDir({ prefix: 'pronto-prepare-' })
  try {
    const input = path.join(exchange, 'request.json')
    const output = path.join(exchange, 'result.json')
    await Deno.writeTextFile(input, JSON.stringify({ version: 1, ...request }))
    const child = await new Deno.Command(Deno.execPath(), {
      args: ['run', '--frozen', '--lock', path.join(omnishell, 'server/deno.lock'), '--config', path.join(omnishell, 'server/deno.json'),
        '--allow-read', '--allow-write', path.join(omnishell, 'server/prepare.ts'), '--request', input, '--result', output],
      stdout: 'inherit', stderr: 'piped',
    }).output()
    if (!child.success) throw new Error(`Omnishell preparation exited ${child.code}: ${new TextDecoder().decode(child.stderr)}`)
    const result = JSON.parse(await Deno.readTextFile(output))
    const kind = request.operation === 'check' ? 'validated' : 'prepared'
    if (result.version !== 1 || result.kind !== kind) throw new Error('unsupported Omnishell preparation result')
    if (request.operation === 'check') return null
    if (!result.release?.imports || !result.release?.screens || !Array.isArray(result.release?.cfg?.routes)) {
      throw new Error('invalid Omnishell prepared release')
    }
    return result.release
  } finally { await Deno.remove(exchange, { recursive: true }) }
}

function local(value: string, base: string) {
  const origin = 'https://release.invalid'
  const url = new URL(value, origin + base)
  return url.origin === origin && url.protocol === 'https:' ? url.pathname : null
}

export interface EdgeHints {
  common: string[]
  catalogues: Record<string, string>
  routes: { path: string; paths?: Record<string, string>; access?: 'public' | 'private'; ssr?: 'spa' | 'ssg' | 'ssr'; nav?: { entries: { params?: Record<string, string> }[] }; links: string[]; screens: string[] }[]
  i18n?: unknown
  prefix?: string
}

/** The labels of the realm units served at a host of their own. */
export function realmSubdomains(units: Record<string, { isolation?: string; subdomain?: string }> | undefined): string[] {
  return [...new Set(Object.values(units ?? {}).flatMap((unit) => unit.isolation === 'realm' && unit.subdomain ? [unit.subdomain] : []))].sort()
}

/** The edge's realm frame sources: each realm subdomain's label under the
 * release's domain, which generate never names (omnishell's admitFrames). */
function edgeFrames(units: Release['cfg']['units'], domain: string | undefined): string[] {
  const labels = realmSubdomains(units)
  if (!labels.length) return []
  if (!domain) throw new Error(`realm subdomains ${labels.join(', ')} are hosts under the release's domain, and the release names none`)
  return labels.map((label) => `https://${label}.${domain}`)
}

const REALM_POLICY = "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'"

/** Cloudflare's assets answer `.html` by their own routing rules, take cache
 * rules from `_headers`, and serve `/` from `index.html`; the Worker reads the
 * hints to send each route's preloads as early hints. The terminal config
 * carries the target's ICE servers. */
export async function addressEdgeAssets(omnishell: string, out: string, { previous, iceServers, domain, nativeBridge, ed25519Pkcs8 }: { previous?: string; iceServers: IceServer[]; domain?: string; nativeBridge?: string; ed25519Pkcs8?: string }): Promise<EdgeHints> {
  const { units, documentAddresses } = await loadShell(out, { inlineSeed: false }) as Release['cfg'] & { documentAddresses?: string[] }
  const index = path.join(out, 'index.html')
  let root
  try {
    root = await Deno.readTextFile(index)
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error
  }
  const placeholder = root !== undefined && root === await Deno.readTextFile(path.join(out, 'shell/index.html'))
  const rendersRoot = documentAddresses?.includes('/') ?? false
  if (rendersRoot && placeholder) await Deno.remove(index)
  const rootDocument = rendersRoot || (root !== undefined && !placeholder)
  const release = await prepareAssets(omnishell, { operation: 'finalize', tree: path.resolve(out), binding: { ...(documentAddresses ? { documents } : {}), htmlSuffix: '.txt', iceServers, frames: edgeFrames(units, domain), ...(nativeBridge ? { nativeBridge } : {}), ...(ed25519Pkcs8 ? { ed25519Pkcs8 } : {}) }, ...(previous ? { previous: path.resolve(previous) } : {}) })
  if (!release) throw new Error('Omnishell returned no prepared release')
  const { imports, screens, cfg } = release
  if (!rootDocument) await Deno.copyFile(path.join(out, 'shell/index.html'), path.join(out, 'index.html'))
  // Each document's policy as a header too, as the container door sends it:
  // the Worker answers every other navigation with `/shell`.
  const policyOf = async (file: string) => {
    const policy = parseHTML(await Deno.readTextFile(path.join(out, file))).document
      .querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute('content')
    if (!policy) throw new Error(`${file} carries no Content-Security-Policy`)
    return policy
  }
  const { document } = parseHTML(await Deno.readTextFile(path.join(out, 'shell/index.html')))
  const policy = await policyOf('shell/index.html')
  const rootPolicy = rootDocument ? await policyOf('index.html') : policy
  // A presenter's worker takes its policy from its script's own response.
  // Cache-Control headers are omitted here because Cloudflare's _headers applies
  // to 404 responses unconditionally; immutable caching is attached on 200 responses
  // only by the worker.
  // A realm's document is isolated by the seat's sandbox; loaded any other way
  // it would run at this origin under no policy, so it carries the sandbox
  // itself (omnishell hatch.js SANDBOX) and only this app may frame it, as the
  // container door sends it. A subdomain realm is relaxed to allow-same-origin
  // only by originAssets when requested on its dedicated host.
  const realms = Object.values(cfg.units ?? {})
    .filter((unit) => unit.isolation === 'realm').flatMap((unit) => unit.files)
  await Deno.writeTextFile(path.join(out, '_headers'), [
    `/\n  Content-Security-Policy: ${rootPolicy}; frame-ancestors 'none'\n  X-Frame-Options: DENY\n`,
    ...(rootDocument ? [`/shell\n  Content-Security-Policy: ${policy}; frame-ancestors 'none'\n  X-Frame-Options: DENY\n`] : []),
    ...(cfg.presenter ? [`/omnishell/interpreter/presenter.js\n  Content-Security-Policy: ${cfg.presenter.policy}\n`] : []),
    // Both a document's addresses: the Worker serves its .html one from the bare.
    ...realms.flatMap((file) => [...new Set([file, extensionless(file)])])
      .map((file) => `/${file}\n  Content-Security-Policy: ${REALM_POLICY}\n`),
  ].join('\n'))

  const link = (name: string, as: string) => {
    const url = imports[name]
    if (!url) throw new Error(`undeclared preload: ${name}`)
    return `<${url}>; rel=preload; as=${as}${as === 'fetch' ? '; crossorigin=anonymous' : ''}`
  }
  // Header modulepreloads can resolve dependencies before the map exists, so
  // the entry's stylesheets and fetch preloads are the hints all routes share.
  const common = new Set<string>()
  for (const node of document.querySelectorAll('link[rel="stylesheet"][href], link[rel="preload"][href]')) {
    const href = node.getAttribute('href')!
    if (!Object.values(imports).includes(href)) continue
    const as = node.getAttribute('rel') === 'stylesheet' ? 'style' : node.getAttribute('as')!
    common.add(`<${href}>; rel=preload; as=${as}${as === 'fetch' ? '; crossorigin=anonymous' : ''}`)
  }
  const routes = cfg.routes.map(route => {
    const name = route.screen ?? path.posix.basename(String(route.files.html), '.html')
    const links = new Set<string>()
    for (const [kind, value] of Object.entries(route.files)) {
      for (const file of typeof value === 'string' ? [value] : value) links.add(link(local(file, '/')!, kind === 'shared' ? 'style' : 'fetch'))
    }
    return {
      path: route.path,
      ...(route.paths ? { paths: route.paths } : {}),
      ...(route.access ? { access: route.access } : {}),
      ...(route.ssr ? { ssr: route.ssr } : {}),
      // The entries name what an optional segment may be bound to (routeAt's
      // entryValues): without them the Worker answers /mine with its 404.
      ...(route.nav?.entries?.length ? { nav: { entries: route.nav.entries.map(e => ({ params: e.params ?? {} })) } } : {}),
      links: [...links],
      screens: screens[name] ?? [],
    }
  })
  const catalogues = Object.fromEntries(Object.keys(cfg.i18n?.locales ?? {}).map(tag => [tag, link(`/messages/${tag}.json`, 'fetch')]))
  return { common: [...common], routes, catalogues, i18n: cfg.i18n, prefix: cfg.prefix }
}

/** Routing rules for Cloudflare Workers Assets run_worker_first: dynamic routes
 * and asset requests run the Worker first, so immutable assets attach
 * Cache-Control: public, max-age=31536000, immutable strictly on 200 responses,
 * while 404 responses are served with Cache-Control: no-store. */
export async function edgeRoutingRules(_publicDir: string): Promise<string[]> {
  return ['/*']
}

