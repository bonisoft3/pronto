// Renders an edge release's src/effects.js: the app's external effects from
// services/airlock/effects.json, each bound to its handler module, and the
// bridges the release runs on cloudflare by binding, for mecha-edge's
// dispatch.ts, which takes each effect's sink from the deployment's section
// of config.json at each run.
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { bridgeBinding, CLOUDFLARE, clusterBridges, onCloudflare } from './edge-bridges.ts'

/** A bridge on cloudflare: the dispatcher's own container, reached by its
 * binding (edge-bridges.ts) on the port its class holds, or an isolate's
 * Worker, reached by its service binding. */
export type EdgeBridges = Record<string, { binding: string; isolate: boolean; instanceKey?: string }>

type Sink = { bridge: string; url: string } | Record<string, unknown> | null
type Config = { deployments: Record<string, { target: string; effects?: Record<string, Sink> }> }

/** The bridges a release on cloudflare binds, each one some cloudflare
 * deployment of config.json reaches; one reached and not bound is a tree
 * generated apart from its config.json. */
export async function edgeBridges(appDir: string): Promise<EdgeBridges> {
  const bridges: EdgeBridges = Object.fromEntries(onCloudflare(await clusterBridges(appDir)).map(b => [b.name, { binding: bridgeBinding(b.name), isolate: b.isolate !== undefined, ...(b.instances && { instanceKey: b.instances.key }) }]))
  const config = JSON.parse(await Deno.readTextFile(path.join(appDir, 'config.json'))) as Config
  for (const [name, d] of Object.entries(config.deployments)) {
    if (d.target !== CLOUDFLARE) continue
    for (const [effect, sink] of Object.entries(d.effects ?? {})) {
      if (sink !== null && typeof sink.bridge === 'string' && 'url' in sink && !Object.hasOwn(bridges, sink.bridge)) {
        throw new Error(`deployment ${name}'s effect ${effect} reaches the bridge ${sink.bridge}, which .pronto/cluster.json does not run on cloudflare: regenerate the app`)
      }
    }
  }
  return bridges
}

/** The object and dispatcher must agree on keyed routes to redeem a claim.
 * Only the dispatcher's module imports the handlers. */
export async function renderEffects(app: string, appDir: string, mecha: string, outDir: string): Promise<{ effects: string; declarations: string }> {
  const { parseManifest } = await import(pathToFileURL(path.join(mecha, 'services/airlock/reentry.ts')).href) as {
    parseManifest: (text: string) => Record<string, { handler: string; endowments?: string[] }>
  }
  const effects = parseManifest(await Deno.readTextFile(path.join(appDir, 'services/airlock/effects.json')))
  const names = Object.keys(effects).sort()
  const imports: string[] = []
  const entries: string[] = []
  const declared: string[] = []
  const bridges = await edgeBridges(appDir)
  const srcDir = path.join(outDir, 'src')
  const fromSrc = (p: string) => {
    const rel = path.relative(srcDir, p).replaceAll('\\', '/')
    return rel.startsWith('.') ? rel : `./${rel}`
  }

  for (const [i, name] of names.entries()) {
    const decl = effects[name]
    if (path.isAbsolute(decl.handler) || decl.handler.split(/[\\/]/).includes('..')) {
      throw new Error(`effect ${name}: unsafe handler path ${decl.handler}`)
    }
    const handlerPath = path.join(appDir, decl.handler)
    await Deno.stat(handlerPath)
    const ident = `handler_${i}`
    imports.push(`import * as ${ident} from ${JSON.stringify(fromSrc(handlerPath))}`)
    entries.push(
      `  ${JSON.stringify(name)}: effect(${JSON.stringify(decl)}, ${ident}),`,
    )
    declared.push(`  ${JSON.stringify(name)}: { declaration: ${JSON.stringify(decl)} },`)
  }
  // A handler here runs in the Worker's own realm, so the endowments it declares
  // past the platform's globals are defined for it, each mecha's frozen calls:
  // Pdf, Xlsx, and Crypto, the cage's SubtleCrypto facade, where the
  // platform's global of that name is WebCrypto's constructor.
  for (const [endowment, file] of [['Pdf', 'airlock/pdf.ts'], ['Xlsx', 'airlock/xlsx.ts'], ['Crypto', 'compute/crypto.ts']]) {
    if (!names.some((n) => effects[n].endowments?.includes(endowment))) continue
    imports.push(`import { ${endowment} } from ${JSON.stringify(fromSrc(path.join(mecha, 'services', file)))}`)
    // Its calls are frozen with it, or one handler's write to a call would
    // outlive the invocation in the isolate the next one shares.
    imports.push(`Object.values(${endowment}).forEach(Object.freeze)`)
    // Fixed, too: the platform's own Crypto is writable and configurable.
    imports.push(`Object.defineProperty(globalThis, '${endowment}', { value: Object.freeze(${endowment}), writable: false, configurable: false })`)
  }

  const harden = `const harden = (value, seen = new WeakSet()) => {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function') || seen.has(value)) return value
  seen.add(value)
  Object.freeze(value)
  for (const d of Object.values(Object.getOwnPropertyDescriptors(value))) for (const v of [d.value, d.get, d.set]) harden(v, seen)
  return value
}`

  const bridgeCatalog = `export const bridges = harden(${JSON.stringify(bridges)})`
  const handlers = `// Written by pronto's edge.ts for ${app}: the airlock effects, their handlers and the bridges bound, for the dispatcher Worker (mecha-edge's dispatch.ts).
${imports.join('\n')}

${harden}

const effect = (declaration, mod) => {
  if (typeof mod.issue !== 'function') throw new TypeError(\`effect \${declaration.handler} exports no issue function\`)
  if (mod.reconcile !== undefined && typeof mod.reconcile !== 'function') throw new TypeError(\`effect \${declaration.handler} reconcile export is not a function\`)
  harden(declaration)
  return {
    declaration,
    issue: (input, sink, secrets, flags) => mod.issue(harden(input), harden(sink), harden(secrets), harden(flags)),
    ...(typeof mod.reconcile === 'function'
      ? { reconcile: (input, sink, secrets) => mod.reconcile(harden(input), harden(sink), harden(secrets)) }
      : {}),
  }
}

${bridgeCatalog}

export default {
${entries.join('\n')}
}
`
  const declarations = `// Written by pronto's edge.ts for ${app}: the airlock effects' declarations, for the object (mecha-edge's airlock.ts).
${harden}

${bridgeCatalog}

export default harden({
${declared.join('\n')}
})
`
  return { effects: handlers, declarations }
}
