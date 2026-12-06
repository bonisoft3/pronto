// The edge airlock's dispatcher Worker ([[../../../libraries/mecha/docs/archive/2026-11-06-edge-airlock-dispatcher]]):
// the queue's consumer that runs an app's effects apart from the Durable
// Object holding its database. Written after edge-ssr.ts, since the script
// holding the object (the release's own, or its separate database Worker) is
// the queue's producer and the dispatcher's way back.
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { bridgeBinding, bridgeBuild, bridgeDockerfile, bridgeNames, clusterBridges, isolateWorkerName, onCloudflare, writeIsolateWorker } from './edge-bridges.ts'
import { dispatcherSecrets, type References, type SectionedDeployment } from '../verify/secrets.ts'
import { PRONTO_RUNTIME_CLOUDFLARE_WORKER_COMPATIBILITY_DATE } from './cloudflare-runtime.ts'

interface Config {
  name: string
  main?: string
  containers?: object[]
  exports?: Record<string, object>
  durable_objects?: { bindings: { name: string; class_name: string; script_name?: string }[] }
  services?: { binding: string; service: string }[]
  queues?: { producers?: { binding: string; queue: string }[]; consumers?: unknown[] }
  r2_buckets?: { binding: string; bucket_name: string }[]
  vars?: Record<string, string>
  ai?: { binding: string }
}

/** What publish-edge.ts reads: the queue to create, the dispatcher's config,
 * the secrets only the dispatcher holds: those the effects declare, each
 * required, the AI settings among them; those their sinks' references
 * default, carried where the release's environment holds them; the keys their AI providers read, a
 * group per provider any of whose names serves; the keys each AI setting's
 * routes read, needed only where the deployment selects that route; and the
 * bridges whose containers the deploy builds, and the isolates' Workers,
 * which the publish deploys before the dispatcher that binds them. */
export interface AirlockRelease {
  queue: string
  deployment: 'airlock/wrangler.jsonc'
  secrets: string[]
  optional: string[]
  providers: string[][]
  routes: Record<string, Record<string, string[][]>>
  containers: string[]
  isolates: string[]
  /** An effect reads a secret field, so the dispatcher holds the seal key
   * and the object its public half (edge-seal.ts). */
  seal: boolean
}

/** The dispatcher's Worker and queue, named after the script holding the
 * object, within Cloudflare's 63 characters, refused at build before anything
 * deploys. */
export function dispatcherName(host: string): string {
  const name = `${host}-airlock`
  if (name.length > 63) throw new Error(`the dispatcher's name ${name} is longer than Cloudflare's 63 characters: shorten the worker name`)
  return name
}

const read = async (file: string) => JSON.parse(await Deno.readTextFile(file)) as Config


/** The dispatcher of the release `deployment` names: its Worker reads the
 * deployment's section of config.json by PRONTO_DEPLOYMENT, which the
 * release's front Worker holds as a var (edge.ts). */
export async function writeEdgeDispatcher(out: string, mecha: string, app: string, deployment: SectionedDeployment): Promise<AirlockRelease> {
  const main = path.join(out, 'wrangler.jsonc')
  let hostFile = main
  try {
    await Deno.stat(path.join(out, 'database.jsonc'))
    hostFile = path.join(out, 'database.jsonc')
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error
  }
  const host = await read(hostFile)
  const own = host.durable_objects?.bindings.find(b => b.name === 'CLUSTER' && !b.script_name)
  if (!own) throw new Error(`${hostFile} holds no Cluster object for the dispatcher to answer`)
  const queue = dispatcherName(host.name)
  host.queues = { ...host.queues, producers: [...(host.queues?.producers ?? []), { binding: 'AIRLOCK_QUEUE', queue }] }
  await Deno.writeTextFile(hostFile, JSON.stringify(host, null, 2) + '\n')

  const front = await read(main)
  // The keys are tsbifrost's own resolution of the deployment's models on
  // cloudflare, its section's `ai`, key aliases included.
  const { providerKeyGroups, optionalProviderKeys, routedSettings } = await import(String(pathToFileURL(path.join(mecha, 'services/airlock/ai-models.ts')))) as {
    optionalProviderKeys: (config: unknown, target: 'cloudflare') => string[]
    providerKeyGroups: (config: unknown, target: 'cloudflare') => string[][]
    routedSettings: (config: unknown, target: 'cloudflare') => Record<string, Record<string, string[][]>>
  }
  const providers = providerKeyGroups(deployment.section.ai, 'cloudflare')
  const routes = routedSettings(deployment.section.ai, 'cloudflare')
  const effectsManifest = await Deno.readTextFile(path.join(app, 'services/airlock/effects.json'))
  const { references } = await import(String(pathToFileURL(path.join(mecha, 'services/airlock/expand.ts')))) as { references: References }
  const { required: secrets, optional: optionalRefs } = dispatcherSecrets(effectsManifest, routes, deployment, references)
  const optional = [...new Set([...optionalRefs, ...optionalProviderKeys(deployment.section.ai, 'cloudflare')])].sort()
  const mechaEdge = (file: string) => {
    const rel = path.relative(path.join(out, 'src'), path.join(mecha, 'packages/mecha-edge/src', file)).replaceAll('\\', '/')
    return rel.startsWith('.') ? rel : `./${rel}`
  }
  const onEdge = onCloudflare(await clusterBridges(app))
  const bridges = onEdge.filter(b => b.isolate === undefined)
  const keyed = bridges.filter(b => b.instances)
  const singletons = bridges.filter(b => !b.instances)
  // An isolate's bridge is a Worker of its own, bound by service: its isolate
  // bounds its memory and time, which a class of this Worker would share.
  const isolates = await Promise.all(onEdge.filter(b => b.isolate !== undefined).map(async b => {
    const name = isolateWorkerName(queue, b.name)
    return { binding: bridgeBinding(b.name), service: name, deployment: await writeIsolateWorker(out, app, b, name) }
  }))
  const builds = new Map(await Promise.all(bridges.map(async b => [b.name, await bridgeBuild(app, b)] as const)))
  const bridgeClass = (b: typeof bridges[number]) => `
export class ${bridgeNames(b.name).className} extends ${b.instances ? 'KeyedBridge' : 'Bridge'} {
  defaultPort = ${b.port}
  sleepAfter = '10m'
  enableInternet = true
  envVars = ${JSON.stringify(builds.get(b.name)!.environment)}
}
`
  const binding = (b: typeof bridges[number]) => ({ name: bridgeBinding(b.name), class_name: bridgeNames(b.name).className })
  const exported = (list: typeof bridges) => Object.fromEntries(list.map(b => [bridgeNames(b.name).className, { type: 'durable-object', storage: 'sqlite' }]))
  await Deno.mkdir(path.join(out, 'airlock'), { recursive: true })
  for (const b of bridges) await Deno.writeTextFile(path.join(out, 'airlock', `Dockerfile.${b.name}`), await bridgeDockerfile(app, b, builds.get(b.name)!))
  const container = (b: typeof bridges[number], directory: string) => {
    const { args } = builds.get(b.name)!
    const dockerfile = path.relative(directory, path.join(out, 'airlock', `Dockerfile.${b.name}`)).replaceAll('\\', '/')
    const context = path.relative(directory, app).replaceAll('\\', '/') || '.'
    return { class_name: bridgeNames(b.name).className, image: `./${dockerfile}`, image_build_context: context, ...(Object.keys(args).length ? { image_vars: args } : {}), ...(b.instance_type ? { instance_type: b.instance_type } : {}), max_instances: b.instances?.max ?? 1 }
  }
  if (keyed.length) {
    if (hostFile !== main || !front.durable_objects || front.main !== 'src/index.ts') throw new Error('keyed container bridges require a front Worker holding the cluster')
    front.durable_objects.bindings.push(...keyed.map(binding))
    front.containers = [...(front.containers ?? []), ...keyed.map(b => container(b, out))]
    front.exports = { ...front.exports, ...exported(keyed) }
    await Deno.writeTextFile(main, JSON.stringify(front, null, 2) + '\n')
    await Deno.writeTextFile(path.join(out, front.main), `\nimport { KeyedBridge } from '${mechaEdge('bridge.ts')}'\n${keyed.map(bridgeClass).join('')}`, { append: true })
  }
  // Cloudflare retains the dispatcher's namespace when a singleton becomes
  // keyed. Its old alarms and addresses can still reach the original export.
  const retired = keyed.map(b => `
export class ${bridgeNames(b.name).className} extends DurableObject {
  async fetch() {
    await this.alarm()
    return new Response(null, { status: 410 })
  }
  async alarm() {
    const container = this.ctx.container
    if (container?.running) await container.destroy()
  }
}
`).join('')
  await Deno.writeTextFile(path.join(out, 'src/dispatcher.ts'), `// Written by pronto's edge.ts for ${host.name}: the airlock's dispatcher Worker.
import { edgeDispatcher } from '${mechaEdge('dispatch.ts')}'
${keyed.length ? `import { DurableObject } from 'cloudflare:workers'\n` : ''}${singletons.length ? `import { Bridge } from '${mechaEdge('bridge.ts')}'\n` : ''}import effects, { bridges } from './effects.js'
import config from './config.json'
export default edgeDispatcher({ effects, bridges, config })
${singletons.map(bridgeClass).join('')}${retired}`)
  const blobUrl = front.vars?.BLOB_URL
  // A handler's sink.origin is the object's: the release's domain.
  const origin = front.vars?.ORIGIN
  const named = front.vars?.PRONTO_DEPLOYMENT
  if (named !== deployment.name) throw new Error(`${main} names deployment ${named}, not ${deployment.name}, whose dispatcher this is`)
  await Deno.writeTextFile(path.join(out, 'airlock/wrangler.jsonc'), JSON.stringify({
    name: queue,
    main: '../src/dispatcher.ts',
    compatibility_date: PRONTO_RUNTIME_CLOUDFLARE_WORKER_COMPATIBILITY_DATE,
    compatibility_flags: ['nodejs_compat'],
    workers_dev: false,
    preview_urls: false,
    observability: { enabled: true },
    ai: { binding: 'AI' },
    durable_objects: {
      bindings: [
        { name: 'CLUSTER', class_name: 'Cluster', script_name: host.name },
        ...singletons.map(binding),
        ...keyed.map(b => ({ ...binding(b), script_name: front.name })),
      ],
    },
    // The object's lease on a run is what dispatches it again, so the queue
    // never redelivers: a retried message would be a run the ledger never counted.
    queues: { consumers: [{ queue, max_retries: 0, max_batch_size: 1 }] },
    ...(isolates.length ? { services: isolates.map(({ binding, service }) => ({ binding, service })) } : {}),
    ...(front.r2_buckets?.length ? { r2_buckets: front.r2_buckets.filter(b => b.binding === 'BLOB_OBJECTS') } : {}),
    vars: { ...(blobUrl ? { BLOB_URL: blobUrl } : {}), ...(origin ? { ORIGIN: origin } : {}), PRONTO_DEPLOYMENT: deployment.name },
    // `wrangler deploy` builds each image for linux/amd64 with the publisher's
    // Docker (publish-edge.ts), under the container's own build args, and
    // pushes it to Cloudflare's registry.
    ...(singletons.length ? {
      containers: singletons.map(b => container(b, path.join(out, 'airlock'))),
    } : {}),
    ...(bridges.length ? { exports: exported(bridges) } : {}),
  }, null, 2) + '\n')
  const manifest = JSON.parse(effectsManifest) as { effects: Record<string, { secretFields?: string[] }> }
  const seal = Object.values(manifest.effects).some(e => (e.secretFields ?? []).length > 0)
  const release: AirlockRelease = { queue, deployment: 'airlock/wrangler.jsonc', secrets, optional, providers, routes, containers: bridges.map(b => b.name), isolates: isolates.map(i => i.deployment), seal }
  await Deno.writeTextFile(path.join(out, 'src/airlock.json'), JSON.stringify(release))
  return release
}
