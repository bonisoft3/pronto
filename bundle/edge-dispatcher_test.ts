import { cp } from 'node:fs/promises'
import assert from 'node:assert/strict'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { clusterEntry } from './edge-entry.ts'
import { edgeBridges, renderEffects } from './edge-effects.ts'
import { dispatcherName, writeEdgeDispatcher } from './edge-dispatcher.ts'
import { missingDispatcherSecrets } from './publish-edge-secrets.ts'
import { deploymentNamed, notDeployed, parseConfig } from '../../../libraries/mecha/services/airlock/config.ts'
import { edgeTarget } from '../../../libraries/mecha/packages/mecha-edge/src/deployment.ts'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const mecha = path.join(root, 'libraries/mecha')
const snapcards = path.join(root, 'apps/snapcards')
const bridged = fileURLToPath(new URL('../testdata/edge-bridge/', import.meta.url))
const isolated = fileURLToPath(new URL('../testdata/edge-isolate/', import.meta.url))

/** An app's cloudflare deployment, as its Workers join it. */
const deployed = async (app: string, name: string) => deploymentNamed(parseConfig(await Deno.readTextFile(path.join(app, 'config.json')), 'config.json'), name, 'cloudflare')
/** The release's front Worker, holding the object, run as `deployment`. */
const front = (out: string, name: string, deployment = name) =>
  Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({ name, durable_objects: { bindings: [{ name: 'CLUSTER', class_name: 'Cluster' }] }, vars: { PRONTO_DEPLOYMENT: deployment } }))

// The object imported effects.js, every handler and what each imports: the
// isolate the dispatcher was meant to relieve held them all.
Deno.test('the object reads the effects as declarations alone, and only the dispatcher loads their handlers', async () => {
  const out = await Deno.makeTempDir()
  try {
    await Deno.mkdir(path.join(out, 'src'))
    const { effects, declarations } = await renderEffects('snapcards', snapcards, mecha, out)
    assert.match(effects, /^import \* as handler_0 from /m)
    assert.doesNotMatch(declarations, /^import /m)
    await Deno.writeTextFile(path.join(out, 'src/effect-declarations.js'), declarations)
    const { default: declared } = await import(`file://${out}/src/effect-declarations.js`)
    assert.deepEqual(Object.keys(declared).sort(), ['conversion-google-ads', 'conversion-meta', 'heavy-draft', 'illustrate-card', 'print-alert', 'print-check', 'print-confirm', 'print-fx', 'print-place', 'print-place-br', 'print-quote', 'print-quote-br', 'print-record', 'print-session', 'print-shipped', 'print-status', 'print-status-br', 'smollm3-draft'])
    for (const effect of Object.values(declared) as { declaration: { handler: string }; issue?: unknown }[]) {
      assert.deepEqual(Object.keys(effect), ['declaration'])
      assert.equal(typeof effect.declaration.handler, 'string')
      assert.ok(Object.isFrozen(effect.declaration))
    }
    // Where an effect calls is each deployment's, read from config.json at the
    // run: Prodigi's sandbox or live is its tier's origin, never a compiled URL.
    assert.doesNotMatch(effects + declarations, /api\.prodigi\.com|api\.stripe\.com/)
    const production = await deployed(snapcards, 'production')
    assert.deepEqual(production.effects['print-quote'], { origin: 'https://api.prodigi.com' })
    assert.deepEqual(edgeTarget(production, 'print-quote', {}, {}), { kind: 'origin', url: 'https://api.prodigi.com' })
    assert.deepEqual(edgeTarget(await deployed(snapcards, 'cloudflare'), 'print-quote', {}, {}), { kind: 'origin', url: 'https://api.sandbox.prodigi.com' })
    assert.deepEqual(edgeTarget(production, 'print-fx', {}, {}), { kind: 'origin', url: 'https://api.stripe.com' })
  } finally {
    await Deno.remove(out, { recursive: true })
  }
})

// The keys were read off `targets.cloudflare` alone, so a global `models`
// override naming Google published a dispatcher with no key to call it. They
// are the deployment's models now, its section's `ai`.
Deno.test("the dispatcher's provider keys are tsbifrost's resolution of the deployment's models", async () => {
  const out = await Deno.makeTempDir()
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await front(out, 'snapcards', 'production')
    const production = await deployed(snapcards, 'production')
    const ai = { image: ['heavy'], models: { image: { heavy: { provider: 'google', model: 'imagen-4.0-ultra-generate-001' } } } }
    const release = await writeEdgeDispatcher(out, mecha, snapcards, { ...production, section: { ...production.section, ai } })
    assert.deepEqual(release.providers, [['GEMINI_API_KEY', 'GOOGLE_API_KEY']])
    assert.deepEqual(JSON.parse(await Deno.readTextFile(path.join(out, 'src/airlock.json'))), release)
    const host = JSON.parse(await Deno.readTextFile(path.join(out, 'wrangler.jsonc')))
    assert.deepEqual(host.queues.producers, [{ binding: 'AIRLOCK_QUEUE', queue: 'snapcards-airlock' }])
  } finally {
    await Deno.remove(out, { recursive: true })
  }
})

// Level 3 was compiled to Gemini, so every deployment of one release needed
// a Gemini key. Snapcards' level 3 is each deployment's AI_IMAGE_HEAVY: a
// secret the publish carries or finds held, and the key only of its route.
Deno.test("an AI setting is the dispatcher's secret, and its route's key is the route's", async () => {
  const out = await Deno.makeTempDir()
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await front(out, 'snapcards', 'production')
    const release = await writeEdgeDispatcher(out, mecha, snapcards, await deployed(snapcards, 'production'))
    assert.ok(release.secrets.includes('AI_IMAGE_HEAVY'))
    assert.deepEqual(release.providers, [])
    assert.deepEqual(release.routes, { AI_IMAGE_HEAVY: { cloudflare: [], google: [['GEMINI_API_KEY', 'GOOGLE_API_KEY']] } })
  } finally {
    await Deno.remove(out, { recursive: true })
  }
})

// Staging's Stripe test orders would land at Google and Meta as purchases,
// and its publish refused for want of their keys; a placeholder key would
// pass that refusal and send anyway. A sandbox sends no conversions: its
// section reaches neither sink, so the object settles each not deployed and
// the dispatcher, its publish and verify ask for neither key.
Deno.test('a sandbox deployment needs neither conversion key, and production still refuses without them', async () => {
  const conversionKeys = ['GOOGLE_DATA_MANAGER_KEY', 'META_CAPI_TOKEN']
  const build = async (name: string) => {
    const out = await Deno.makeTempDir()
    try {
      await Deno.mkdir(path.join(out, 'src'))
      await front(out, name)
      const deployment = await deployed(snapcards, name)
      const release = await writeEdgeDispatcher(out, mecha, snapcards, deployment)
      const vars = JSON.parse(await Deno.readTextFile(path.join(out, 'airlock/wrangler.jsonc'))).vars
      return { release, deployment, vars }
    } finally {
      await Deno.remove(out, { recursive: true })
    }
  }
  const on = await build('production')
  const off = await build('cloudflare')
  assert.equal(on.vars.PRONTO_DEPLOYMENT, 'production')
  assert.equal(off.vars.PRONTO_DEPLOYMENT, 'cloudflare')
  for (const key of conversionKeys) {
    assert.ok(on.release.secrets.includes(key))
    assert.ok(!off.release.secrets.includes(key))
  }
  assert.deepEqual(off.release.secrets, on.release.secrets.filter((name: string) => !conversionKeys.includes(name)))
  // The publish carries every other secret, each AI setting on its cloudflare
  // route, and the dispatcher holds none.
  const carried = (secrets: string[]) => (name: string) => !secrets.includes(name) || conversionKeys.includes(name) ? undefined : name in on.release.routes ? 'cloudflare' : 'set'
  assert.deepEqual(await missingDispatcherSecrets(off.release, carried(off.release.secrets), async () => []), [])
  assert.deepEqual(await missingDispatcherSecrets(on.release, carried(on.release.secrets), async () => []), conversionKeys)
  for (const name of ['conversion-google-ads', 'conversion-meta']) {
    assert.equal(notDeployed(on.deployment, name, 'failed'), null)
    assert.deepEqual(notDeployed(off.deployment, name, 'failed')?.data, { deployment: 'cloudflare', reason: 'not deployed' })
    // Even a run the staging dispatcher is handed calls neither platform.
    assert.throws(() => edgeTarget(off.deployment, name, {}, {}), /is not deployed on cloudflare/)
  }
  // Every other effect is reached alike, Prodigi's at its sandbox.
  for (const name of Object.keys(on.deployment.effects).filter(name => !name.startsWith('conversion-'))) {
    assert.deepEqual(off.deployment.effects[name], ['print-quote', 'print-place', 'print-status'].includes(name) ? { origin: 'https://api.sandbox.prodigi.com' } : on.deployment.effects[name])
  }
})

// The base name was held to Cloudflare's 63 characters and the dispatcher's
// was not: `wrangler queues create` refused it mid-publish, after the object
// that enqueues to it was live.
Deno.test("a dispatcher's name past Cloudflare's 63 characters is refused at build", () => {
  assert.equal(dispatcherName('a'.repeat(55)), `${'a'.repeat(55)}-airlock`)
  assert.throws(() => dispatcherName('a'.repeat(56)), /longer than Cloudflare's 63 characters/)
})

// The release's --name (SAY_RELEASE_ARGS_NAME) names every Worker, queue and
// bucket it deploys; one Cloudflare would refuse is refused before the build
// reads the app or clears the last release's output.
Deno.test('edge.ts refuses a --name given empty or malformed before reading the app', async () => {
  for (const name of ['', 'Snap', '-x', 'a'.repeat(64)]) {
    const r = await new Deno.Command(Deno.execPath(), {
      args: ['run', '-A', '--config', fileURLToPath(new URL('./deno.json', import.meta.url)), fileURLToPath(new URL('./edge.ts', import.meta.url)), '/nonexistent', '--omnishell', '/nonexistent', '--mecha', '/nonexistent', '--ice-servers', '[]', '--name', name],
      stdout: 'null', stderr: 'piped',
    }).output()
    assert.equal(r.success, false)
    assert.match(new TextDecoder().decode(r.stderr), /--name must be lowercase letters/)
  }
})

// Codex on stage 5: a deployment's `ssrOrigin: "${SSR_ORIGIN}"` passed
// generate and reached edge.ts as written, which refused it as no origin
// whatever the release's environment set.
Deno.test('edge.ts expands the domain and SSR origin a deployment references from the release environment', async () => {
  const run = async (env: Record<string, string>) => {
    const r = await new Deno.Command(Deno.execPath(), {
      args: ['run', '-A', '--config', fileURLToPath(new URL('./deno.json', import.meta.url)), fileURLToPath(new URL('./edge.ts', import.meta.url)), '/nonexistent', '--omnishell', '/nonexistent', '--mecha', mecha, '--ice-servers', '[]', '--domain', '${HOST:-shop.example}', '--ssr-origin', '${SSR_ORIGIN}'],
      env, stdout: 'null', stderr: 'piped',
    }).output()
    assert.equal(r.success, false)
    return new TextDecoder().decode(r.stderr)
  }
  assert.match(await run({ HOST: 'Not A Host', SSR_ORIGIN: 'https://ssr.shop.example' }), /--domain "Not A Host" is no host name/)
  assert.match(await run({}), /SSR_ORIGIN is not set \(--ssr-origin\)/)
  const expanded = await run({ SSR_ORIGIN: 'https://ssr.shop.example' })
  assert.doesNotMatch(expanded, /--domain|--ssr-origin must be/)
})

// A bridge on cloudflare is a container of the dispatcher Worker: its class,
// binding, image and build context in the config, its class in the source
// with the environment bayt resolved, and its Dockerfile beside the config; a
// bridge on docker alone stays an address the edge never dials.
Deno.test('a bridge on cloudflare is lowered as a container of the dispatcher', async () => {
  const out = await Deno.makeTempDir()
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await front(out, 'fixture')
    const release = await writeEdgeDispatcher(out, mecha, bridged, await deployed(bridged, 'fixture'))
    assert.deepEqual(release.containers, ['fetch-pages'])
    const config = JSON.parse(await Deno.readTextFile(path.join(out, 'airlock/wrangler.jsonc')))
    assert.deepEqual(config.containers, [{ class_name: 'BridgeFetchPages', image: './Dockerfile.fetch-pages', image_build_context: path.relative(path.join(out, 'airlock'), bridged), max_instances: 1 }])
    assert.deepEqual(config.durable_objects.bindings, [
      { name: 'CLUSTER', class_name: 'Cluster', script_name: 'fixture' },
      { name: 'BRIDGE_FETCH_PAGES', class_name: 'BridgeFetchPages' },
    ])
    assert.deepEqual(config.exports, { BridgeFetchPages: { type: 'durable-object', storage: 'sqlite' } })
    assert.equal(config.migrations, undefined)
    const dockerfile = await Deno.readTextFile(path.join(out, 'airlock/Dockerfile.fetch-pages'))
    assert.match(dockerfile, /^# syntax=docker\/dockerfile:1\.27@sha256:[0-9a-f]{64}\nFROM rust:[^\n]* AS transport-appliance\n/)
    const source = await Deno.readTextFile(path.join(out, 'src/dispatcher.ts'))
    assert.match(source, /^import \{ Bridge \} from '[^']*packages\/mecha-edge\/src\/bridge\.ts'$/m)
    assert.match(source, /^export class BridgeFetchPages extends Bridge \{\n  defaultPort = 8090\n  sleepAfter = '10m'\n  enableInternet = true\n  envVars = \{"TRANSPORT_MODE":"live","RUST_LOG":"info"\}\n\}$/m)
    assert.doesNotMatch(source, /BridgeMail/)

    assert.match(source, /^import effects, \{ bridges \} from '\.\/effects\.js'\nimport config from '\.\/config\.json'\nexport default edgeDispatcher\(\{ effects, bridges, config \}\)$/m)

    const { effects } = await renderEffects('fixture', bridged, mecha, out)
    const bridges = await edgeBridges(bridged)
    assert.deepEqual(bridges, { 'fetch-pages': { binding: 'BRIDGE_FETCH_PAGES', isolate: false } })
    assert.match(effects, /^export const bridges = harden\(\{"fetch-pages":\{"binding":"BRIDGE_FETCH_PAGES","isolate":false\}\}\)$/m)
    const fixture = await deployed(bridged, 'fixture')
    assert.deepEqual(edgeTarget(fixture, 'acquire', bridges, {}), { kind: 'container', bridge: 'fetch-pages', binding: 'BRIDGE_FETCH_PAGES' })
    assert.deepEqual(notDeployed(fixture, 'confirm', 'failed')?.data, { bridge: 'mail', deployment: 'fixture', reason: 'not deployed' })
    // Its own bridge on docker alone, its sink on cloudflare an origin: the
    // edge calls the origin.
    assert.deepEqual(edgeTarget(fixture, 'notify', bridges, {}), { kind: 'origin', url: 'https://api.mail.example' })
    // Its sink on cloudflare another bridge, which runs there: the edge calls
    // that one.
    assert.deepEqual(edgeTarget(fixture, 'relay', bridges, {}), { kind: 'container', bridge: 'fetch-pages', binding: 'BRIDGE_FETCH_PAGES' })
    // Its sink on cloudflare the AI gateway, its bridge another target's.
    assert.deepEqual(edgeTarget(fixture, 'summarize', bridges, {}), { kind: 'tsbifrost', tier: 'cheap' })
  } finally {
    await Deno.remove(out, { recursive: true })
  }
})

// The dispatcher binds the bridges .pronto/cluster.json runs on cloudflare,
// and calls each where config.json's section names it: a tree whose two
// disagree would dial a binding that is not there, so the build refuses it.
Deno.test('a cloudflare deployment reaching a bridge the release does not bind is refused at build', async () => {
  const app = await Deno.makeTempDir()
  try {
    await Deno.mkdir(path.join(app, '.pronto'))
    await Deno.copyFile(path.join(bridged, '.pronto/cluster.json'), path.join(app, '.pronto/cluster.json'))
    const config = JSON.parse(await Deno.readTextFile(path.join(bridged, 'config.json')))
    config.deployments.fixture.effects.confirm = { bridge: 'mail', url: '${BRIDGE_MAIL_URL:-http://smtp:8080}' }
    await Deno.writeTextFile(path.join(app, 'config.json'), JSON.stringify(config))
    await assert.rejects(edgeBridges(app), /deployment fixture's effect confirm reaches the bridge mail, which \.pronto\/cluster\.json does not run on cloudflare/)
  } finally {
    await Deno.remove(app, { recursive: true })
  }
})

Deno.test('a bridge with instance_type carries it into airlock/wrangler.jsonc', async () => {
  const out = await Deno.makeTempDir()
  const app = await Deno.makeTempDir()
  try {
    for (const rel of ['.pronto', '.bayt', 'services/airlock']) await Deno.mkdir(path.join(app, rel), { recursive: true })
    const cluster = JSON.parse(await Deno.readTextFile(path.join(bridged, '.pronto/cluster.json')))
    cluster.bridges[0].instance_type = 'standard-1'
    await Deno.writeTextFile(path.join(app, '.pronto/cluster.json'), JSON.stringify(cluster))
    for (const rel of ['.bayt/Dockerfile.transport-appliance', '.bayt/compose.transport-appliance.yaml', 'services/airlock/effects.json', 'config.json']) {
      await Deno.copyFile(path.join(bridged, rel), path.join(app, rel))
    }
    await Deno.mkdir(path.join(out, 'src'))
    await front(out, 'fixture')
    await writeEdgeDispatcher(out, mecha, app, await deployed(app, 'fixture'))
    const config = JSON.parse(await Deno.readTextFile(path.join(out, 'airlock/wrangler.jsonc')))
    assert.equal(config.containers[0].instance_type, 'standard-1')
  } finally {
    await Deno.remove(out, { recursive: true })
    await Deno.remove(app, { recursive: true })
  }
})

Deno.test('keyed containers belong to the front Worker and share their namespace with the dispatcher', async () => {
  const out = await Deno.makeTempDir()
  const app = path.join(out, 'fixture')
  try {
    await cp(bridged, app, { recursive: true })
    const file = path.join(app, '.pronto/cluster.json')
    const cluster = JSON.parse(await Deno.readTextFile(file))
    cluster.bridges[0].instances = { key: 'job_id', max: 2 }
    cluster.bridges[0].targets = ['cloudflare']
    await Deno.writeTextFile(file, JSON.stringify(cluster))
    await Deno.mkdir(path.join(out, 'src'))
    const entry = clusterEntry({
      out, name: 'front', mecha, omnishell: path.join(root, 'plugins/omnishell'), app, blobs: false,
      eventsCode: { imports: '', route: '' }, hatches: [], clock: 'ticker', shell: { tables: [] },
      drains: [], realmDocuments: [], subdomainArgs: '', iceServers: [], machines: false, functions: false, effects: true,
    })
    await Deno.writeTextFile(path.join(out, 'src/index.ts'), entry)
    const config = path.join(out, 'wrangler.jsonc')
    await Deno.writeTextFile(config, JSON.stringify({ name: 'front', main: 'src/index.ts', vars: { PRONTO_DEPLOYMENT: 'fixture' }, durable_objects: { bindings: [{ name: 'CLUSTER', class_name: 'Cluster' }] }, exports: { Cluster: { type: 'durable-object', storage: 'sqlite' } } }))
    await writeEdgeDispatcher(out, mecha, app, await deployed(app, 'fixture'))
    const front = JSON.parse(await Deno.readTextFile(config))
    const dispatcher = JSON.parse(await Deno.readTextFile(path.join(out, 'airlock/wrangler.jsonc')))
    const bound = { name: 'BRIDGE_FETCH_PAGES', class_name: 'BridgeFetchPages' }
    assert.deepEqual(front.durable_objects.bindings[1], bound)
    assert.deepEqual(dispatcher.durable_objects.bindings[1], { ...bound, script_name: 'front' })
    assert.equal(dispatcher.containers, undefined)
    assert.deepEqual(dispatcher.exports, { BridgeFetchPages: { type: 'durable-object', storage: 'sqlite' } })
    const legacy = await Deno.readTextFile(path.join(out, 'src/dispatcher.ts'))
    assert.match(legacy, /export class BridgeFetchPages extends DurableObject/)
    const classes = legacy.slice(legacy.indexOf('export class BridgeFetchPages extends DurableObject'))
    const module = await import('data:text/javascript,' + encodeURIComponent('class DurableObject {}\n' + classes))
    const retired = new module.BridgeFetchPages()
    let destroyed = 0
    const container = { running: true, async destroy() { destroyed++; this.running = false } }
    retired.ctx = { container }
    await retired.alarm()
    await retired.alarm()
    assert.equal(destroyed, 1)
    container.running = true
    assert.equal((await retired.fetch()).status, 410)
    assert.equal(destroyed, 2)
    retired.ctx = {}
    assert.equal((await retired.fetch()).status, 410)
    assert.equal(front.containers[0].max_instances, 2)
    assert.equal(front.containers[0].image_build_context, 'fixture')
    await Deno.stat(path.join(out, front.containers[0].image))
    assert.match(await Deno.readTextFile(path.join(out, 'src/index.ts')), /BridgeFetchPages extends KeyedBridge/)
    const { effects, declarations } = await renderEffects('fixture', app, mecha, out)
    const catalog = declarations.match(/^export const bridges = harden\((.+)\)$/m)?.[1]
    assert.ok(catalog)
    assert.equal(JSON.parse(catalog)['fetch-pages'].instanceKey, 'job_id')
    assert.ok(effects.includes(`export const bridges = harden(${catalog})`))
    assert.match(entry, /import effects, \{ bridges \} from '.\/effect-declarations.js'/)
    assert.match(entry, /edgeObject\(\{[\s\S]*?effects, bridges,/)
    assert.match(legacy, /edgeDispatcher\(\{ effects, bridges, config \}\)/)
  } finally {
    await Deno.remove(out, { recursive: true })
  }
})

// Without a bridge on cloudflare the dispatcher declares no container, binds
// none and imports nothing that needs workerd.
Deno.test('a release without a bridge on cloudflare declares no container', async () => {
  const out = await Deno.makeTempDir()
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await front(out, 'snapcards', 'production')
    const release = await writeEdgeDispatcher(out, mecha, snapcards, await deployed(snapcards, 'production'))
    assert.deepEqual(release.containers, [])
    const config = JSON.parse(await Deno.readTextFile(path.join(out, 'airlock/wrangler.jsonc')))
    assert.equal(config.containers, undefined)
    assert.equal(config.exports, undefined)
    assert.equal(config.durable_objects.bindings.length, 1)
    assert.doesNotMatch(await Deno.readTextFile(path.join(out, 'src/dispatcher.ts')), /Container/)
  } finally {
    await Deno.remove(out, { recursive: true })
  }
})

// Snapcards' conversions, as its cloudflare release ships them: pronto's two
// handlers in the dispatcher, sent to Google and Meta themselves, under the
// deployment's own secrets. The ads simulator is compose's alone, and so is the
// fixture key it verifies: a release carrying either would report nothing real.
Deno.test("a cloudflare release sends Snapcards' conversions to Google and Meta under its own secrets", async () => {
  const out = await Deno.makeTempDir()
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await front(out, 'snapcards', 'production')
    const { effects, declarations } = await renderEffects('snapcards', snapcards, mecha, out)
    for (const handler of ['conversion-google-ads', 'conversion-meta']) {
      assert.match(effects, new RegExp(`^import \\* as handler_\\d+ from ".*/apps/snapcards/effects/${handler}\\.js"$`, 'm'))
    }
    const production = await deployed(snapcards, 'production')
    assert.deepEqual(edgeTarget(production, 'conversion-google-ads', {}, {}), { kind: 'origin', url: 'https://datamanager.googleapis.com' })
    assert.deepEqual(edgeTarget(production, 'conversion-meta', {}, {}), { kind: 'origin', url: 'https://graph.facebook.com' })
    const release = await writeEdgeDispatcher(out, mecha, snapcards, production)
    for (const secret of ['GOOGLE_DATA_MANAGER_KEY', 'META_CAPI_TOKEN']) assert.ok(release.secrets.includes(secret), secret)
    assert.ok(!release.containers.includes('ads'))
    const fixture = JSON.parse(await Deno.readTextFile(new URL('../simulators/ads-fixture-key.json', import.meta.url))).client_email
    for (const file of ['src/dispatcher.ts', 'src/airlock.json', 'airlock/wrangler.jsonc', 'wrangler.jsonc']) {
      const text = await Deno.readTextFile(path.join(out, file))
      assert.doesNotMatch(text, /ads-simulator|ADS_SIMULATOR/, file)
      assert.ok(!text.includes(fixture), file)
    }
    assert.ok(!effects.includes(fixture) && !declarations.includes(fixture))
  } finally {
    await Deno.remove(out, { recursive: true })
  }
})

// An isolate's bridge on cloudflare is a Worker of its own, not a class of the
// dispatcher's: its isolate bounds its memory and time. The dispatcher binds
// it by service, the publish deploys it first, and what deploys is the bundle
// every release makes, with the WebAssembly beside it as modules.
Deno.test('an isolate bridge on cloudflare is a Worker of its own, bound by service', async () => {
  const out = await Deno.makeTempDir()
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await front(out, 'fixture')
    const release = await writeEdgeDispatcher(out, mecha, isolated, await deployed(isolated, 'fixture'))
    assert.deepEqual(release.containers, [])
    assert.deepEqual(release.isolates, ['airlock/isolates/echo/wrangler.jsonc'])
    const config = JSON.parse(await Deno.readTextFile(path.join(out, 'airlock/wrangler.jsonc')))
    assert.deepEqual(config.services, [{ binding: 'BRIDGE_ECHO', service: 'fixture-airlock-echo' }])
    assert.equal(config.containers, undefined)
    assert.equal(config.exports, undefined)
    assert.deepEqual(config.durable_objects.bindings, [{ name: 'CLUSTER', class_name: 'Cluster', script_name: 'fixture' }])
    assert.doesNotMatch(await Deno.readTextFile(path.join(out, 'src/dispatcher.ts')), /Bridge/)
    const worker = JSON.parse(await Deno.readTextFile(path.join(out, 'airlock/isolates/echo/wrangler.jsonc')))
    assert.equal(worker.name, 'fixture-airlock-echo')
    assert.equal(worker.main, 'entry.js')
    assert.equal(worker.no_bundle, true)
    assert.equal(worker.workers_dev, false)
    assert.deepEqual(worker.rules, [{ type: 'ESModule', globs: ['**/*.js'] }, { type: 'CompiledWasm', globs: ['**/*.wasm'] }])
    // The shim, imported by a relative path from lib/sum.ts and by a bare
    // alias from main.ts, is never the bundle's: the bundle imports nothing,
    // and the registry beside it imports the shim, which the entry loads first.
    const dir = path.join(out, 'airlock/isolates/echo')
    const bundle = await Deno.readTextFile(path.join(dir, 'bundle.js'))
    assert.doesNotMatch(bundle, /^import .*;$/m)
    assert.match(bundle, /^import x from "\.\.\/docs\/add\.wasm\.js"`/m)
    assert.doesNotMatch(bundle, /AGFzbQ/)
    assert.match(await Deno.readTextFile(path.join(dir, 'shims.js')), /^import shim0 from "\.\/add\.wasm\.js"$/m)
    assert.equal(await Deno.readTextFile(path.join(dir, 'entry.js')), '// @generated by mecha (isolate.cue) — do not edit\nimport "./shims.js"\nexport { default } from "./bundle.js"\n')
    await Deno.stat(path.join(out, 'airlock/isolates/echo/add.wasm'))
    await Deno.stat(path.join(out, 'airlock/isolates/echo/add.wasm.js'))

    const bridges = await edgeBridges(isolated)
    assert.deepEqual(edgeTarget(await deployed(isolated, 'fixture'), 'echo', bridges, {}), { kind: 'isolate', bridge: 'echo', binding: 'BRIDGE_ECHO' })
  } finally {
    await Deno.remove(out, { recursive: true })
  }
})

// The bundle the edge deploys is the one Deno serves elsewhere: Workers-shaped,
// its WebAssembly a module under either.
Deno.test("an isolate's bundle serves under deno serve, its WebAssembly a module", async () => {
  // Deno loads a source-imported .wasm by its real path: macOS's temporary
  // directory is a symlink, from which the import is refused as unprepared.
  const out = await Deno.realPath(await Deno.makeTempDir())
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await front(out, 'fixture')
    await writeEdgeDispatcher(out, mecha, isolated, await deployed(isolated, 'fixture'))
    const port = 18000 + Math.floor(Math.random() * 1000)
    const server = new Deno.Command(Deno.execPath(), {
      args: ['serve', '--no-config', '--allow-net', '--port', String(port), path.join(out, 'airlock/isolates/echo/entry.js')],
      stdout: 'null', stderr: 'piped',
    }).spawn()
    try {
      let answer: unknown
      for (const deadline = Date.now() + 15000; Date.now() < deadline;) {
        try {
          const res = await fetch(`http://127.0.0.1:${port}/echo`, { method: 'POST', body: JSON.stringify({ a: 2, b: 3 }) })
          answer = await res.json()
          break
        } catch {
          await new Promise((r) => setTimeout(r, 50))
        }
      }
      if (answer === undefined) {
        try { server.kill('SIGKILL') } catch { /* it ended on its own */ }
        throw new Error(`deno serve never answered: ${new TextDecoder().decode((await server.output()).stderr)}`)
      }
      assert.deepEqual(answer, { echoed: { a: 2, b: 3 }, sum: 5, twice: 5, cdn: 'https://cdn.example/parser.wasm.js', note: 'example import("./docs/add.wasm.js") 2', page: '3\nimport x from "../docs/add.wasm.js"' })
    } finally {
      try { server.kill('SIGKILL') } catch { /* it ended on its own */ }
      await server.stderr.cancel().catch(() => {})
      await server.status.catch(() => {})
    }
  } finally {
    await Deno.remove(out, { recursive: true })
  }
})

// The dispatcher defined Pdf and Xlsx for its handlers and not Crypto, so on
// Cloudflare a conversion handler's Crypto was the platform's WebCrypto
// constructor, with no importKey or sign, and every Google conversion threw.
// The test runs the rendered module as the Worker does, the realm's globals
// untouched by the test.
Deno.test("the dispatcher endows Crypto to the conversion handlers, which sign and send", async () => {
  const app = await Deno.makeTempDir()
  const out = await Deno.makeTempDir()
  try {
    await Deno.mkdir(path.join(app, 'services/airlock'), { recursive: true })
    await Deno.mkdir(path.join(app, 'effects'))
    await Deno.mkdir(path.join(app, '.pronto'))
    await Deno.mkdir(path.join(out, 'src'))
    await Deno.writeTextFile(path.join(app, '.pronto/cluster.json'), '{}')
    await Deno.writeTextFile(path.join(app, 'config.json'), JSON.stringify({ deployments: { fixture: { target: 'cloudflare' } } }))
    const effectsDir = path.join(root, 'plugins/pronto/effects')
    for (const n of ['conversion-google-ads', 'conversion-meta']) await Deno.copyFile(path.join(effectsDir, `${n}.js`), path.join(app, `effects/${n}.js`))
    const declared = (field: string, handler: string, extra: Record<string, unknown>) => ({
      table: 'conversion', field, state: 'sending', onDone: 'sent', onError: 'failed', row: ['id'], key: ['id'], attempts: 5, handler, ...extra,
    })
    await Deno.writeTextFile(path.join(app, 'services/airlock/effects.json'), JSON.stringify({
      effects: {
        'conversion-google-ads': declared('google_status', 'effects/conversion-google-ads.js', {
          idempotent: true, secrets: ['GOOGLE_DATA_MANAGER_KEY'], endowments: ['Crypto', 'TextEncoder'],
        }),
        'conversion-meta': declared('meta_status', 'effects/conversion-meta.js', {
          idempotent: false, reentry: 'repeat',
          credential: { header: 'Authorization', scheme: 'Bearer', secret: 'META_CAPI_TOKEN' },
        }),
      },
      reads: {},
    }))
    const { effects } = await renderEffects('fixture', app, mecha, out)
    await Deno.writeTextFile(path.join(out, 'src/effects.js'), effects)
    const { default: rendered } = await import(`file://${out}/src/effects.js`)
    // One handler cannot replace it for the next in the isolate they share.
    const fixed = Object.getOwnPropertyDescriptor(globalThis, 'Crypto')
    assert.deepEqual([fixed?.writable, fixed?.configurable], [false, false])
    const simulators = path.join(root, 'plugins/pronto/simulators')
    const { createSimulator } = await import(`file://${simulators}/ads.ts`)
    const sim = createSimulator({ publicKey: await Deno.readTextFile(path.join(simulators, 'ads-fixture-key.pem')) })
    const sink = {
      key: 'k', at: '2026-11-28T10:00:00.000Z',
      async fetch(p: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
        const res = await sim.fetch(new Request(`http://sink${p}`, {
          method: init.method, body: JSON.stringify(init.body),
          headers: { Authorization: 'Bearer token', ...init.headers, 'Content-Type': 'application/json' },
        }))
        return { status: res.status, body: await res.json() }
      },
    }
    const input = {
      id: '3f2a6c1e-8b0d-5e4f-9a7c-2d1b0e9f8a6c', key: 'k1', name: 'purchase', person: 'ana', amount: 3003, currency: 'USD', minor: true,
      at: '2026-11-26T10:00:00Z', time: 1_795_687_200, email: null, click: { kind: 'gclid', click_id: 'G1' }, customer: '1234567890', login: null, action: '777',
      pixel: '555', event: 'Purchase', landing: 'https://example.com/lp', user_agent: 'Mozilla/5.0', page: null, fbclick: { click_id: 'F1', clicked_ms: 1 },
    }
    const secrets = { GOOGLE_DATA_MANAGER_KEY: (await Deno.readTextFile(path.join(simulators, 'ads-fixture-key.json'))).trim() }
    const google = await rendered['conversion-google-ads'].issue(input, sink, secrets)
    assert.equal(typeof google.done?.requestId, 'string', JSON.stringify(google))
    const meta = await rendered['conversion-meta'].issue(input, sink, {})
    assert.equal(meta.done?.events_received, 1, JSON.stringify(meta))
    assert.deepEqual(sim.recorded.map((r: { api: string }) => r.api), ['google', 'meta'])
  } finally {
    await Deno.remove(app, { recursive: true })
    await Deno.remove(out, { recursive: true })
  }
})
