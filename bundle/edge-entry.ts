// The Worker entry of a clustered edge release, src/index.ts: the Cluster
// object over PGlite and the fetch in front of it (edge.ts writes it; an SSR
// release replaces it with edge-ssr.ts's).
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { containerHatchClass, type EdgeContainerHatchSpec, type EdgeHatchSpec, isWorkerHatch } from './edge-hatches.ts'
import { bridgeBinding } from './edge-bridges.ts'
import { rasterBridgeClass, type ClusterRaster } from './edge-raster.ts'

const here = path.dirname(fileURLToPath(import.meta.url))

/** `p` as an import specifier from `<out>/src`, which a Windows path's separators would escape. */
export const entrySpecifier = (out: string, p: string): string => {
  const rel = path.relative(path.join(out, 'src'), p).replaceAll('\\', '/')
  return rel.startsWith('.') ? rel : `./${rel}`
}

export function clusterEntry({ out, name, mecha, omnishell, app, blobs, eventsCode, admin, recovery, compute, reader, hatches, containerHatches = [], raster, clock, shell, drains, realmDocuments, subdomainArgs, iceServers, machines, functions, effects, flags }: {
  out: string
  name: string
  mecha: string
  omnishell: string
  app: string
  blobs: boolean
  eventsCode: { imports: string; route: string }
  admin?: { emails: string[]; membership: {table: string; group: string; user: string}; conversions?: boolean }
  recovery?: { delaySeconds: number }
  compute?: { paged?: unknown[]; services: { service: string }[]; definitions: unknown }
  reader?: { script_name: string }
  hatches: EdgeHatchSpec[]
  containerHatches?: EdgeContainerHatchSpec[]
  raster?: ClusterRaster
  clock: string
  shell: { auth?: { guests?: boolean; admission?: boolean | { guests?: boolean } }; tables: string[]; schema?: Record<string, unknown>; presenter?: { scripted: string[] } }
  drains: unknown
  realmDocuments: unknown
  subdomainArgs: string
  iceServers: unknown
  machines: boolean
  functions: boolean
  flags?: boolean
  effects: boolean
}): string {
  const from = (p: string) => entrySpecifier(out, p)
  const workerHatches = hatches.filter(isWorkerHatch)
  const needsBridge = Boolean(raster || containerHatches.length > 0)
  return `// Written by pronto's edge.ts for ${name}.
import { edgeObject } from '${from(path.join(mecha, 'packages/mecha-edge/src/object.ts'))}'
import { ${shell.auth?.guests === false ? 'accountResources, ' : ''}edgeWorker } from '${from(path.join(mecha, 'packages/mecha-edge/src/worker.ts'))}'
${needsBridge ? `import { Bridge } from '${from(path.join(mecha, 'packages/mecha-edge/src/bridge.ts'))}'\n` : ''}import { edgeHints } from '${from(path.join(here, 'edge-hints.ts'))}'
import { faviconFallback, originAssets } from '${from(path.join(here, 'edge-templates.ts'))}'
${blobs ? `import { edgeImage } from '${from(path.join(here, 'edge-images.ts'))}'\n` : ''}import { acceptedLanguages, IMAGE_WIDTHS, routeAt } from '${from(path.join(omnishell, 'interpreter/fragment.js'))}'
import hints from './hints.json'
${admin ? `import { adminAnalyticsRoute, adminEventAuthorization } from '${from(path.join(here, "edge-admin-events.ts"))}'\n` : ''}${eventsCode.imports}${compute ? `import { computeCoordinator } from '${from(path.join(mecha, "packages/mecha-edge/src/compute-coordinator.ts"))}'\nexport class ComputeCoordinator extends computeCoordinator(undefined, ${JSON.stringify(compute.paged ?? [])}, ${JSON.stringify(compute.services[0].service)}) {}\n` : ''}
${compute ? "import computeMachines from './compute-machine.js'\n" : ''}
${workerHatches.map((h, i) => `import { createHatch as hatch${i} } from '${from(path.join(app, h.edge.src))}'`).join('\n')}
${flags ? "import declaration from './flags.flagd.json'\nimport store from './flags-store.json'\n" : ''}${machines ? "import machines from './machines.js'\n" : ''}${functions ? "import functions from './functions.js'\n" : ''}${effects ? "import effects, { bridges } from './effect-declarations.js'\n" : ''}import config from './config.json'
import pgliteWasm from '../pglite/pglite.wasm'
import initdbWasm from '../pglite/initdb.wasm'
import pgliteData from '../pglite/pglite.data'
import icu from '../pglite/icu-root.tgz'

export const Cluster = edgeObject({
  clock: ${JSON.stringify(clock)},
  ${admin ? `admin: ${JSON.stringify(admin)},` : ''}
  ${recovery ? `recovery: ${JSON.stringify(recovery)},` : ''}
  hatches: [${workerHatches.map((h, i) => `{ route: ${JSON.stringify(h.edge.route)}, ${h.edge.bridges?.length ? `bridgeBindings: ${JSON.stringify(h.edge.bridges.map(bridgeBinding))}, ` : ''}create: hatch${i} }`).join(',')}],
  assets: { pgliteWasm, initdbWasm, pgliteData, icu },
  ${shell.auth?.guests === false ? 'accountsOnly: true,' : ''}
  ${shell.auth?.admission ? 'admission: true,' : ''}
  ${typeof shell.auth?.admission === 'object' && shell.auth.admission.guests ? 'admissionGuests: true,' : ''}
  tables: ${JSON.stringify(shell.tables)},
  schema: ${JSON.stringify(shell.schema ?? {})},
  ${compute ? 'compute: { computations: ' + JSON.stringify(compute.definitions) + ', machine: computeMachines.compute_batch, physicalSnapshots: true, reader: ' + JSON.stringify(reader!.script_name) + ' },' : ''}
  drains: ${JSON.stringify(drains)},${machines ? '\n  machines,' : ''}${functions ? '\n  functions,' : ''}${effects ? '\n  effects, bridges,' : ''}
  ${flags ? "flags: { declaration, store }," : ""}
  config,
})
export default {
  scheduled: edgeWorker.scheduled,
  async fetch(req, env, ctx) {
    env = { ...env, ASSETS: originAssets(env.ASSETS, ${JSON.stringify(realmDocuments)}${subdomainArgs}) }
    const icon = await faviconFallback(req, env.ASSETS)
    if (icon) return icon
    const reqPath = new URL(req.url).pathname
${shell.auth?.guests === false ? `    const protectedResource = accountResources(req, env)
    if (protectedResource) return protectedResource
` : ''}
${workerHatches.length ? `    if (${JSON.stringify(workerHatches.map(h => h.edge.route))}.some(route => reqPath === route || reqPath.startsWith(route + '/'))) return env.CLUSTER.get(env.CLUSTER.idFromName('cluster')).fetch(req)\n` : ''}${containerHatches.map(h => `    if (reqPath === ${JSON.stringify(h.route)} || reqPath.startsWith(${JSON.stringify(h.route + '/')})) return env.${h.binding}.get(env.${h.binding}.idFromName(${JSON.stringify(h.name)})).fetch(req)\n`).join('')}${blobs ? '    const image = await edgeImage(req, env, caches.default, ctx, IMAGE_WIDTHS)\n    if (image) return image\n' : ''}
${shell.presenter ? `    // A presenter's module import of this origin is answered by a static
    // asset, which never reaches upstream dynamic handlers, or not at all: the cluster's
    // GET may act (omnishell's terminal.cue \`presenter.scripted\`).
    if (${JSON.stringify(shell.presenter.scripted)}.includes(req.headers.get('sec-fetch-dest') ?? '')) {
      if (env.ASSETS) {
        const asset = await env.ASSETS.fetch(req)
        if (asset.status === 200 || asset.status === 304) {
          if (asset.status === 200) {
            const path = new URL(req.url).pathname
            if (path.startsWith('/_immutable-') || path.includes('/_immutable-')) {
              const out = new Response(req.method === 'HEAD' ? null : asset.body, asset)
              out.headers.set('cache-control', 'public, max-age=31536000, immutable')
              return out
            }
          }
          return asset
        }
      }
      return new Response(null, { status: 403 })
    }
` : ''}    const url = new URL(req.url)
${admin ? `    if (url.pathname === '/admin/analytics') {
      const cluster = env.CLUSTER.get(env.CLUSTER.idFromName('cluster'))
      return adminAnalyticsRoute(env.QUERIES, adminEventAuthorization(request => cluster.fetch(request)))(req)
    }
` : ''}${eventsCode.route}    if (req.method === 'GET' && url.pathname === '/rtc-ice') {
      const baseIce = ${JSON.stringify(iceServers)}
      const keyId = env.CLOUDFLARE_TURN_KEY_ID
      const token = env.CLOUDFLARE_TURN_KEY_TOKEN
      if (!keyId || !token) {
        return new Response(JSON.stringify(baseIce), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        })
      }
      try {
        const turnRes = await fetch(\`https://rtc.live.cloudflare.com/v1/turn/keys/\${keyId}/credentials/generate-ice-servers\`, {
          method: 'POST',
          headers: {
            'Authorization': \`Bearer \${token}\`,
            'Content-Type': 'application/json',
            'User-Agent': 'cloudflare-worker/1.0',
          },
          body: JSON.stringify({ ttl: 86400 }),
        })
        if (!turnRes.ok) {
          return new Response(JSON.stringify(baseIce), {
            headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
          })
        }
        const turnData = await turnRes.json()
        const dynamicServers = Array.isArray(turnData.iceServers) ? turnData.iceServers : [turnData.iceServers]
        return new Response(JSON.stringify(dynamicServers.filter(Boolean)), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        })
      } catch (_) {
        return new Response(JSON.stringify(baseIce), {
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
        })
      }
    }
    const response = await edgeWorker.fetch(req, env, ctx)
    if (req.method !== 'GET' || response.status !== 200 || url.pathname === '/admin' ||
        /^\\/(?:_immutable-|(?:shell|omnishell|messages|docs|auth|admin)\\/)/.test(url.pathname) ||
        !(response.headers.get('content-type') ?? '').includes('text/html') ||
        !(req.headers.get('sec-fetch-mode') === 'navigate' || (req.headers.get('accept') ?? '').includes('text/html'))) return response
    const result = new Response(response.body, response)
    result.headers.set('Link', edgeHints(req, hints, routeAt, acceptedLanguages(req.headers.get('accept-language') ?? '')))
    return result
  },
}${raster ? `\n${rasterBridgeClass(raster)}` : ''}${containerHatches.map(containerHatchClass).join('')}
`
}
