import * as path from 'node:path'
import { bridgeBinding, sliceTargetDockerfile, targetBuild } from './edge-bridges.ts'

export type EdgeHatchInstanceType = 'lite' | 'basic' | 'standard-1' | 'standard-2' | 'standard-3' | 'standard-4'

const INSTANCE_TYPES = new Set<EdgeHatchInstanceType>(['lite', 'basic', 'standard-1', 'standard-2', 'standard-3', 'standard-4'])

export interface WorkerEdgeHatchConfig {
  kind?: 'worker'
  src: string
  route: string
  bridges?: string[]
  environment?: string[]
  secrets?: string[]
  publicAttributes?: Record<string, string>
  email?: { name: string; recipients: string[] }
}

export interface ContainerEdgeHatchConfig {
  kind: 'container'
  route: string
  port: number
  instanceType?: EdgeHatchInstanceType
  sleepAfter?: string
  internet?: boolean
  vars?: Record<string, string>
  environment?: string[]
  secrets?: string[]
  publicAttributes?: Record<string, string>
}

export type EdgeHatchSpec =
  | { name: string; edge: WorkerEdgeHatchConfig }
  | { name: string; edge: ContainerEdgeHatchConfig }

export interface EdgeContainerHatchSpec {
  name: string
  route: string
  binding: string
  className: string
  port: number
  instanceType: EdgeHatchInstanceType
  sleepAfter: string
  internet: boolean
  vars: Record<string, string>
  forwardedKeys: string[]
  image: string
  imageBuildContext: string
  imageVars: Record<string, string>
}

export function isContainerHatch(hatch: EdgeHatchSpec): hatch is { name: string; edge: ContainerEdgeHatchConfig } {
  return hatch.edge.kind === 'container'
}

export function isWorkerHatch(hatch: EdgeHatchSpec): hatch is { name: string; edge: WorkerEdgeHatchConfig } {
  return hatch.edge.kind !== 'container'
}

export function containerHatchNames(name: string): { binding: string; className: string } {
  if (!/^[a-z][a-z0-9-]*$/.test(name) || name.endsWith('-')) {
    throw new Error(`Invalid container hatch name: ${name}`)
  }
  const words = name.split('-')
  if (words.includes('')) throw new Error(`container hatch ${name}: an empty segment between hyphens names no class`)
  return {
    binding: `HATCH_${name.replaceAll('-', '_').toUpperCase()}`,
    className: `Hatch${words.map(w => w[0].toUpperCase() + w.slice(1)).join('')}`,
  }
}

export function validateHatches(hatches: EdgeHatchSpec[]) {
  const routes = new Set<string>()
  const bindings = new Set<string>()
  const attributes = new Map<string, string>()
  const reserved = new Set(['CLUSTER', 'ASSETS', 'CF_VERSION_METADATA', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN', 'SOPS_AGE_KEY', 'SOPS_AGE_KEY_PQ', 'IMPORT_TOKEN', 'JWT_SECRET', 'CLOUDFLARE_TURN_KEY_ID', 'CLOUDFLARE_TURN_KEY_TOKEN', 'RASTER'])
  const containerNames = new Map<string, string>()
  for (const hatch of hatches) {
    if (isContainerHatch(hatch)) {
      const names = containerHatchNames(hatch.name)
      reserved.add(names.binding)
      for (const id of [names.binding, names.className]) {
        const other = containerNames.get(id)
        if (other !== undefined) throw new Error(`Container hatches ${other} and ${hatch.name} are both ${id}: rename one`)
        containerNames.set(id, hatch.name)
      }
      continue
    }
    const bridges = hatch.edge.bridges ?? []
    if (new Set(bridges).size !== bridges.length) throw new Error('Duplicate hatch bridge')
    for (const name of bridges) reserved.add(bridgeBinding(name))
  }
  const environment = new Set(hatches.flatMap(h => h.edge.environment ?? []))
  const secrets = new Set(hatches.flatMap(h => h.edge.secrets ?? []))
  for (const name of [...environment, ...secrets]) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name) || reserved.has(name)) throw new Error(`Invalid hatch environment binding: ${name}`)
    if (environment.has(name) && secrets.has(name)) throw new Error(`Hatch binding is both a setting and a secret: ${name}`)
  }
  for (const hatch of hatches) {
    if (!/^\/[A-Za-z][A-Za-z0-9_-]*$/.test(hatch.edge.route) || /^\/(auth|crud|electric|import|poke|blobs|img|rtc-ice)$/.test(hatch.edge.route)) throw new Error('Invalid hatch route')
    if (routes.has(hatch.edge.route)) throw new Error(`Duplicate hatch route: ${hatch.edge.route}`)
    routes.add(hatch.edge.route)
    if (isContainerHatch(hatch)) {
      const edge = hatch.edge
      if (!Number.isInteger(edge.port) || edge.port <= 0 || edge.port >= 65536) throw new Error(`Invalid container hatch port: ${edge.port}`)
      if (edge.instanceType !== undefined && !INSTANCE_TYPES.has(edge.instanceType)) throw new Error(`Invalid container hatch instanceType: ${edge.instanceType}`)
      if (edge.sleepAfter !== undefined && !/^[1-9][0-9]*[smh]$/.test(edge.sleepAfter)) throw new Error(`Invalid container hatch sleepAfter: ${edge.sleepAfter}`)
      for (const [key, value] of Object.entries(edge.vars ?? {})) {
        if (!/^[A-Z][A-Z0-9_]*$/.test(key) || reserved.has(key)) throw new Error(`Invalid container hatch var: ${key}`)
        if (String(value).includes('${')) throw new Error(`hatch ${hatch.name}: the var ${key} interpolates ${value}, which nothing expands on cloudflare: state the value`)
      }
    } else {
      const edge = hatch.edge
      if (!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)*\.js$/.test(edge.src) || edge.src.split('/').some(p => p === '.' || p === '..')) throw new Error('Invalid hatch source')
      if (edge.email) {
        if (reserved.has(edge.email.name) || environment.has(edge.email.name) || secrets.has(edge.email.name)) throw new Error(`Conflicting email binding: ${edge.email.name}`)
        if (bindings.has(edge.email.name)) throw new Error(`Duplicate email binding: ${edge.email.name}`)
        if (!/^[A-Z][A-Z0-9_]*$/.test(edge.email.name) || !edge.email.recipients.length || edge.email.recipients.some(r => !/^[^@ ]+@[^@ ]+\.[^@ ]+$/.test(r))) throw new Error('Invalid email binding')
        bindings.add(edge.email.name)
      }
    }
    for (const [key, value] of Object.entries(hatch.edge.publicAttributes ?? {})) {
      if (!/^data-[a-z][a-z0-9-]*$/.test(key) || /[<>&"']/.test(value)) throw new Error('Invalid public hatch attribute')
      if (attributes.has(key) && attributes.get(key) !== value) throw new Error(`Conflicting hatch attribute: ${key}`)
      attributes.set(key, value)
    }
  }
}
export async function readEdgeHatches(app: string): Promise<EdgeHatchSpec[]> {
  let hatches: EdgeHatchSpec[]
  try { hatches = JSON.parse(await Deno.readTextFile(path.join(app, '.pronto/edge-hatches.json'))) }
  catch (e) { if (e instanceof Deno.errors.NotFound) return []; throw e }
  validateHatches(hatches)
  for (const hatch of hatches) {
    if (!isWorkerHatch(hatch)) continue
    const source = path.resolve(app, hatch.edge.src)
    const real = await Deno.realPath(source)
    if (!real.startsWith(`${await Deno.realPath(app)}${path.sep}`)) throw new Error('Hatch source escapes app')
  }
  return hatches
}
export async function applyHatchAttributes(directory: string, hatches: EdgeHatchSpec[]) {
  const attrs = new Map(hatches.flatMap(h => Object.entries(h.edge.publicAttributes ?? {})))
  if (!attrs.size) return
  const found = new Set<string>()
  async function visit(directory: string) {
    for await (const entry of Deno.readDir(directory)) {
      const file = path.join(directory, entry.name)
      if (entry.isDirectory) await visit(file)
      else if (entry.isFile && entry.name.endsWith('.html')) {
        let html = await Deno.readTextFile(file)
        for (const [key, value] of attrs) {
          html = html.replaceAll(new RegExp(`(?<=\\s)${key}="[^"]*"`, 'g'), () => {
            found.add(key)
            return `${key}="${value}"`
          })
        }
        await Deno.writeTextFile(file, html)
      }
    }
  }
  await visit(directory)
  for (const key of attrs.keys()) if (!found.has(key)) throw new Error(`Missing public hatch attribute: ${key}`)
}

export async function hatchEnvironment(directory: string, get: (name: string) => string | undefined): Promise<Record<string, string>> {
  let names: string[]
  try { names = JSON.parse(await Deno.readTextFile(path.join(directory, 'edge-environment.json'))) }
  catch (e) { if (e instanceof Deno.errors.NotFound) return {}; throw e }
  const values: Record<string, string> = {}
  for (const name of names) {
    const value = get(name)
    if (!value?.trim()) throw new Error(`Missing required edge hatch setting: ${name}`)
    values[name] = value
  }
  return values
}

function referencedAdditionalContexts(dockerfile: string, contexts: string[]): string[] {
  if (!contexts.length) return []
  const allowed = new Set(contexts)
  const used = new Set<string>()
  const open: string[] = []
  for (const line of dockerfile.split('\n')) {
    if (open.length) {
      if (line.trim() === open[0]) open.shift()
      continue
    }
    const fromMatch = /^FROM\s+(?:--platform=\S+\s+)?([^\s:]+)/i.exec(line)
    if (fromMatch && allowed.has(fromMatch[1])) used.add(fromMatch[1])
    const copyMatch = /^COPY\b[^\n]*--from=([^\s:]+)/i.exec(line)
    if (copyMatch && allowed.has(copyMatch[1])) used.add(copyMatch[1])
    for (const m of line.matchAll(/<<-?\s*(?:'([^']+)'|"([^"]+)"|(\w+))/g)) open.push(m[1] ?? m[2] ?? m[3])
  }
  return [...used]
}

export async function containerHatchDockerfile(app: string, name: string): Promise<{ dockerfile: string; args: Record<string, string> }> {
  const build = await targetBuild(app, name, `hatch ${name}`, { rejectAdditionalContexts: false, literalEnvironment: false })
  const dockerfile = await sliceTargetDockerfile(app, name, `the hatch ${name}`, build.syntax)
  const used = referencedAdditionalContexts(dockerfile, build.additionalContexts)
  if (used.length) {
    throw new Error(`hatch ${name}: its container builds from other contexts (${used.join(', ')}), which wrangler's docker build cannot be given: a container on cloudflare builds from its own Dockerfile alone, with no deps, from.ref, copy.from, or incremental build`)
  }
  return { dockerfile, args: build.args }
}

export function containerHatchClass(hatch: EdgeContainerHatchSpec): string {
  return `
export class ${hatch.className} extends Bridge {
  defaultPort = ${hatch.port}
  sleepAfter = ${JSON.stringify(hatch.sleepAfter)}
  enableInternet = ${JSON.stringify(hatch.internet)}
  constructor(ctx: ConstructorParameters<typeof Bridge>[0], env: ConstructorParameters<typeof Bridge>[1]) {
    super(ctx, env)
    const runtimeEnv = env as unknown as Record<string, unknown>
    const envVars: Record<string, string> = ${JSON.stringify(hatch.vars)}
    if (typeof runtimeEnv.ORIGIN === 'string' && runtimeEnv.ORIGIN && !('PUBLIC_ORIGIN' in envVars)) envVars.PUBLIC_ORIGIN = runtimeEnv.ORIGIN
    for (const key of ${JSON.stringify(hatch.forwardedKeys)}) {
      const value = runtimeEnv[key]
      if (typeof value === 'string' && value) envVars[key] = value
    }
    this.envVars = envVars
  }
}
`
}

export async function writeEdgeContainerHatches(out: string, app: string, hatches: EdgeHatchSpec[]): Promise<EdgeContainerHatchSpec[]> {
  const result: EdgeContainerHatchSpec[] = []
  const context = path.relative(out, app).replaceAll('\\', '/') || '.'
  for (const hatch of hatches) {
    if (!isContainerHatch(hatch)) continue
    const { binding, className } = containerHatchNames(hatch.name)
    const { dockerfile, args } = await containerHatchDockerfile(app, hatch.name)
    const imageFile = `Dockerfile.hatch-${hatch.name}`
    await Deno.writeTextFile(path.join(out, imageFile), dockerfile)
    result.push({
      name: hatch.name,
      route: hatch.edge.route,
      binding,
      className,
      port: hatch.edge.port,
      instanceType: hatch.edge.instanceType ?? 'lite',
      sleepAfter: hatch.edge.sleepAfter ?? '10m',
      internet: hatch.edge.internet ?? false,
      vars: Object.fromEntries(Object.entries(hatch.edge.vars ?? {}).map(([k, v]) => [k, String(v)])),
      forwardedKeys: [...new Set([...(hatch.edge.environment ?? []), ...(hatch.edge.secrets ?? [])])],
      image: `./${imageFile}`,
      imageBuildContext: context,
      imageVars: args,
    })
  }
  return result
}

// A declared secret is the Worker's own, never the publisher's: refuse a release
// that would serve without one. A first deploy and a temporary account have
// nothing to list, and there the hatch's own refusal at its route is the failure.
export async function refuseMissingHatchSecrets(
  { directory, configs, temporary, deployedBefore, wrangler }: {
    directory: string
    configs: string[]
    temporary: boolean
    deployedBefore: (config: string) => Promise<boolean>
    wrangler: (args: string[]) => Promise<string>
  },
): Promise<void> {
  if (temporary) return
  let names: string[]
  try { names = JSON.parse(await Deno.readTextFile(path.join(directory, 'edge-secrets.json'))) }
  catch (e) { if (e instanceof Deno.errors.NotFound) return; throw e }
  if (!names.length) return
  for (const config of configs) {
    if (!await deployedBefore(config)) continue
    const bindings = JSON.parse(await wrangler(['secret', 'list', '--config', config, '--format', 'json'])) as { name: string }[]
    const missing = names.filter(name => !bindings.some(binding => binding.name === name))
    if (missing.length) throw new Error(`Worker secrets missing for ${config}: ${missing.join(', ')}. Set them in the dashboard (Settings > Variables and Secrets) or with wrangler secret put; a release never carries them.`)
  }
}
