// Renders an edge release's src/effects.js: the app's external effects from
// services/airlock/effects.json, each bound to its handler module and target
// (tsbifrost, declared HTTPS origin or the dispatcher's secret naming one, or a
// bridge's container) for mecha-edge's airlock.ts.
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { bridgeBinding, CLOUDFLARE, type ClusterBridge, clusterBridges, onCloudflare } from './edge-bridges.ts'
import { type Conversions, deploymentManifest } from './edge-conversions.ts'

export type EffectTarget =
  | { kind: 'tsbifrost'; url?: string }
  | { kind: 'origin'; url: string }
  | { kind: 'origin'; secret: string }
  | { kind: 'bridge'; bridge: string }
  | { kind: 'container'; bridge: string; binding: string }
  | { kind: 'isolate'; bridge: string; binding: string }

// A bridge on cloudflare is the dispatcher's own container, reached by its
// binding (edge-bridges.ts) on the port its class holds, or an isolate's
// Worker, reached by its service binding; any other is an internal address
// the edge never dials, and the object settles its effect failed (mecha-edge's
// airlock.ts).
// `targets`, where effects.json carries them, are where the effect's sink is
// reachable, cloudflare among them exactly when the bridge it calls there is
// deployed there.
function bridgeTarget(name: string, bridge: string, targets: string[] | undefined, onEdge: Map<string, ClusterBridge>): EffectTarget {
  const deployed = onEdge.get(bridge)
  if (targets !== undefined && targets.includes(CLOUDFLARE) !== (deployed !== undefined)) {
    throw new Error(`effect ${name}: effects.json and .pronto/cluster.json disagree on whether the bridge ${bridge} is on cloudflare: regenerate the app`)
  }
  if (deployed === undefined) return { kind: 'bridge', bridge }
  const binding = bridgeBinding(bridge)
  return deployed.isolate ? { kind: 'isolate', bridge, binding } : { kind: 'container', bridge, binding }
}

/** The release's effects twice over: `effects`, each declaration and target
 * bound to its handler module, which only the dispatcher Worker imports, and
 * `declarations`, the declarations and targets alone, which the object reads
 * without loading a handler into its isolate. */
export async function renderEffects(app: string, appDir: string, mecha: string, outDir: string, conversions: Conversions = 'on'): Promise<{ effects: string; declarations: string }> {
  const { parseManifest } = await import(pathToFileURL(path.join(mecha, 'services/airlock/reentry.ts')).href) as {
    parseManifest: (text: string) => Record<string, {
      table: string
      field: string
      state: string
      onDone: string
      onError: string
      row: string[]
      idempotent: boolean
      reentry?: 'reconcile' | 'unknown' | 'repeat'
      attempts: number
      handler: string
      secrets?: string[]
      credential?: { header: string; scheme?: string; secret: string }
      endowments?: string[]
      edgeOrigin?: string | { secret: string }
      edgeBridge?: string
      edgeAi?: true
      bridge?: { name: string; targets: string[]; simulated: boolean }
    }>
  }
  const manifestText = deploymentManifest(await Deno.readTextFile(path.join(appDir, 'services/airlock/effects.json')), conversions)
  const effects = parseManifest(manifestText)
  const names = Object.keys(effects).sort()
  const imports: string[] = []
  const entries: string[] = []
  const declared: string[] = []
  const onEdge = new Map(onCloudflare(await clusterBridges(appDir)).map(b => [b.name, b]))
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
    // The effect's sink on cloudflare, which may be other than its own
    // bridge: an origin, the AI gateway, or another bridge.
    const edgeBridge = decl.edgeAi ? undefined : decl.edgeBridge ?? decl.bridge?.name
    // An origin's effect not deployed here (edge-conversions.ts's off) is
    // named by its bridge, which the dispatcher refuses to dial.
    const target: EffectTarget = decl.edgeOrigin !== undefined && decl.bridge !== undefined && !decl.bridge.targets.includes(CLOUDFLARE)
      ? { kind: 'bridge', bridge: decl.bridge.name }
      : typeof decl.edgeOrigin === 'string'
      ? { kind: 'origin', url: decl.edgeOrigin }
      : decl.edgeOrigin
      ? { kind: 'origin', secret: decl.edgeOrigin.secret }
      : edgeBridge !== undefined
      ? bridgeTarget(name, edgeBridge, decl.bridge?.targets, onEdge)
      : { kind: 'tsbifrost' }
    const ident = `handler_${i}`
    imports.push(`import * as ${ident} from ${JSON.stringify(fromSrc(handlerPath))}`)
    entries.push(
      `  ${JSON.stringify(name)}: effect(${JSON.stringify(decl)}, ${JSON.stringify(target)}, ${ident}),`,
    )
    declared.push(`  ${JSON.stringify(name)}: { declaration: ${JSON.stringify(decl)}, target: ${JSON.stringify(target)} },`)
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

  const handlers = `// Written by pronto's edge.ts for ${app}: the airlock effects and their handlers, for the dispatcher Worker (mecha-edge's dispatch.ts).
${imports.join('\n')}

${harden}

const effect = (declaration, target, mod) => {
  if (typeof mod.issue !== 'function') throw new TypeError(\`effect \${declaration.handler} exports no issue function\`)
  if (mod.reconcile !== undefined && typeof mod.reconcile !== 'function') throw new TypeError(\`effect \${declaration.handler} reconcile export is not a function\`)
  harden(declaration)
  harden(target)
  return {
    declaration,
    target,
    issue: (input, sink, secrets) => mod.issue(harden(input), harden(sink), harden(secrets)),
    ...(typeof mod.reconcile === 'function'
      ? { reconcile: (input, sink, secrets) => mod.reconcile(harden(input), harden(sink), harden(secrets)) }
      : {}),
  }
}

export default {
${entries.join('\n')}
}
`
  const declarations = `// Written by pronto's edge.ts for ${app}: the airlock effects' declarations and targets, for the object (mecha-edge's airlock.ts).
${harden}

export default harden({
${declared.join('\n')}
})
`
  return { effects: handlers, declarations }
}
