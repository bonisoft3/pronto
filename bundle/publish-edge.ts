import { archiveRelease, verifyPublicManifest, prepareRollback, recordDeployment, requireDeploymentArchive } from './edge-release.ts'
import { hatchEnvironment, refuseMissingHatchSecrets } from './edge-hatches.ts'
// Makes an edge release live: deploys <out> (edge.ts's) with the wrangler
// mecha's pglite-workerd pins, its secrets in the same version, and loads the
// data directory into its object. JWT_SECRET is set once, since every session
// is signed with it. /import/* is reached as the operator's own Cloudflare
// login, which the Worker checks against its account (operatorCredential).
// Secrets put after a deploy are a version of their own, which a request in
// between does not see. The load resumes a partial one and leaves a complete
// directory, live data, alone, unless --reset replaces it: the object answers
// 503 from the reset until the new directory is complete. The directory is handed this release's migrations (edge.ts's migrations.json), and
// the object applies the ones its ledger lacks; one it refuses — built before
// the ledger existed, or holding a file this release changed — fails the
// publish and attempts to restore every Worker's previous version. A Durable
// Object schema migration can prevent rollback; the refusal and every failed
// rollback are reported. The deployment's terminal config is then held to
// the build's ICE servers. Where the release
// carries a Cron Trigger, one poke ends the publish, so the object's clock
// starts now rather than at its first visitor. A release with events first
// provisions their Basin stream, R2 sink and pipeline (edge-events.ts), and its
// Worker's binding names the stream's id; --dry-run passes every refusal,
// lists what the publish would create, and writes and deploys nothing.
//
//   deno run -A --config bundle/deno.json bundle/publish-edge.ts <out> --mecha <dir> [--reset] [--temporary] [--dry-run]
import { Buffer } from 'node:buffer'
import https from 'node:https'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { gzipSync } from 'node:zlib'
import { SEED_TYPES } from './edge-blobs.ts'
import { placeQueries } from './edge-compute.ts'
import { releaseEvents } from './edge-events.ts'
import { builtRelease, deployedRelease, holdIceServers, releasedIceServers, settledRelease } from './edge-ice.ts'
import { migrateKeptDirectory, previousDeployment, rollbackRefusedMigration } from './publish-edge-state.ts'
import { dispatcherUploads, dropImportToken, keptJwtSecrets, missingDispatcherSecrets, operatorCredential, recoverySecrets, releaseRefusals, validateJwtMode } from './publish-edge-secrets.ts'
import { prepareStorage } from './publish-edge-storage.ts'
import { releaseJwtSecret } from './edge-jwt.ts'
import { releaseSealKey } from './edge-seal.ts'
import { requireLocalCluster } from './edge-deployment.ts'
import { oidcSecrets } from './edge-signin.ts'

/** One hop's deadline: a stalled stream to the data directory held a publish
 * for 36 minutes at 0% CPU (2026-11-08), past every retry the caller owns. */
const HOP_MS = 60_000
async function edgeFetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  try {
    const signal = init?.signal ? AbortSignal.any([init.signal, AbortSignal.timeout(HOP_MS)]) : AbortSignal.timeout(HOP_MS)
    return await fetch(input, { ...init, signal })
  } catch (err) {
    // A hop that ran out its deadline is the answer; the raw request below is
    // for a resolver that failed, not for a stream that stalled.
    if (err instanceof DOMException && (err.name === 'TimeoutError' || err.name === 'AbortError')) throw err
    const u = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (u.protocol !== 'https:') throw err
    const ips = await Deno.resolveDns(u.hostname, 'A', { nameServer: { ipAddr: '1.1.1.1', port: 53 } }).catch(() => [] as string[])
    const ip = ips[0]
    if (!ip) throw err
    const reqHeaders: Record<string, string> = { host: u.hostname }
    new Headers(init?.headers).forEach((v, k) => { reqHeaders[k] = v })
    return await new Promise<Response>((resolve, reject) => {
      const req = https.request({
        hostname: ip,
        port: u.port ? Number(u.port) : 443,
        path: u.pathname + u.search,
        method: init?.method ?? 'GET',
        servername: u.hostname,
        headers: reqHeaders,
      }, (res) => {
        const chunks: Uint8Array[] = []
        res.on('data', (c: Uint8Array) => chunks.push(c))
        res.on('end', () => {
          const status = res.statusCode ?? 500
          if ((status === 301 || status === 302 || status === 307 || status === 308) && res.headers.location && init?.redirect !== 'manual') {
            resolve(edgeFetch(new URL(res.headers.location, u), init))
            return
          }
          const body = (status === 204 || status === 304) ? null : Buffer.concat(chunks)
          const headers = new Headers()
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) v.forEach((item) => headers.append(k, item))
            else if (typeof v === 'string') headers.set(k, v)
          }
          resolve(new Response(body, { status, headers }))
        })
      })
      req.on('error', reject)
      if (init?.body instanceof Uint8Array || typeof init?.body === 'string') req.write(init.body)
      req.end()
    })
  }
}

function fail(msg: string): never {
  console.error(`publish-edge: ${msg}`)
  Deno.exit(1)
}

const args = Deno.args.slice()
const out = path.resolve(args.shift() ?? fail('usage: publish-edge.ts <out> --mecha <dir> [--reset] [--temporary] [--keep-jwt-secret] [--previous-archive <path>] [--dry-run]'))
if (args.shift() !== '--mecha') fail('--mecha names the mecha root')
const mecha = path.resolve(args.shift() ?? fail('--mecha takes a value'))
const flag = (name: string) => {
  const i = args.indexOf(name)
  if (i >= 0) args.splice(i, 1)
  return i >= 0
}
const previousArchiveAt = args.indexOf('--previous-archive')
const previousArchive = previousArchiveAt < 0 ? undefined : path.resolve(args.splice(previousArchiveAt, 2)[1] ?? fail('--previous-archive needs a path'))
const reset = flag('--reset')
const keepJwtSecret = flag('--keep-jwt-secret')
const dryRun = flag('--dry-run')
// A throwaway Cloudflare account wrangler makes when none is logged in; it
// expires unless claimed.
const temporary = flag('--temporary') ? ['--temporary'] : []
if (args.length) fail(`unknown arguments ${args.join(' ')}`)
validateJwtMode(keepJwtSecret, reset, temporary.length > 0)
const refused = await releaseRefusals(out)
if (refused.length) fail(refused.join('\n'))
const signInSecrets = oidcSecrets(Deno.env.toObject())
const workerd = path.join(mecha, 'packages/pglite-workerd')
let config = path.join(out, 'wrangler.jsonc')
await verifyPublicManifest(out)
const settings = JSON.parse(await Deno.readTextFile(config)) as { name: string; durable_objects?: { bindings: { name: string; script_name?: string }[] }; routes?: { pattern: string }[] }
let ssr = false
try { ssr = (await Deno.stat(path.join(out, 'renderer.jsonc'))).isFile }
catch (error) { if (!(error instanceof Deno.errors.NotFound)) throw error }
let authConfig = ssr && settings.durable_objects?.bindings.some((binding: { name: string; script_name?: string }) => binding.name === 'CLUSTER' && binding.script_name)
  ? path.join(out, 'database.jsonc') : config

/** With `told`, stderr is kept and joins the error, for a caller that reads
 * why a command failed (edge-events.ts's "not found"); else it streams.
 * `attended` streams stdout too, for a command that asks the operator to act. */
async function run(cmd: string, args: string[], { cwd = out, env, told = false, attended = false }: { cwd?: string; env?: Record<string, string>; told?: boolean; attended?: boolean } = {}): Promise<string> {
  if (attended) {
    const r = await new Deno.Command(cmd, { args, cwd, env, stdin: 'null', stdout: 'inherit', stderr: 'inherit' }).output()
    if (!r.success) throw new Error(`${cmd} ${args.join(' ')} exited ${r.code}`)
    return ''
  }
  const r = await new Deno.Command(cmd, { args, cwd, env, stdin: 'null', stdout: 'piped', stderr: told ? 'piped' : 'inherit' }).output()
  const text = new TextDecoder().decode(r.stdout)
  const said = told ? new TextDecoder().decode(r.stderr) : ''
  if (!r.success) throw new Error(`${cmd} ${args.join(' ')} exited ${r.code}:\n${text}${said}`)
  if (said) console.error(said.trimEnd())
  return text
}

const mise = Deno.env.get('SAYT_MISE_BIN') ?? 'mise'
await run(mise, ['trust', '--yes', '--all'], { cwd: workerd })
await run(mise, ['install', 'node', 'npm:wrangler'], { cwd: workerd })
const { wranglerTools } = await import(String(pathToFileURL(path.join(workerd, 'wrangler-tools.ts'))))
const { wrangler, env } = await wranglerTools()
const runWrangler = (args: string[]) => run(wrangler, args, { env })
async function prepareArchive(): Promise<string> {
  const archives = `${out}-releases`
  await Deno.mkdir(archives, { recursive: true })
  const archive = path.join(archives, crypto.randomUUID())
  await archiveRelease(out, archive, async (configPath, directory) => {
    await runWrangler(['deploy', '--dry-run', '--config', configPath, '--outdir', directory])
  })
  if (previousArchive) {
    await requireDeploymentArchive(previousArchive, settings.name, await previousVersion(config))
    const pair = `${archive}-pair`
    await Deno.mkdir(pair)
    await prepareRollback(previousArchive, archive, path.join(pair, 'rollback'))
    await prepareRollback(archive, previousArchive, path.join(pair, 'forward'))
    config = path.join(pair, 'forward', 'wrangler.jsonc')
    console.log(`publish-edge: rollback entry prepared at ${path.join(pair, 'rollback', 'wrangler.jsonc')}`)
  } else config = path.join(archive, 'wrangler.jsonc')
  await Deno.writeTextFile(path.join(out, 'archive-location.txt'), path.relative(out, path.dirname(config)) + '\n')
  console.log(`publish-edge: verified entry archive ${path.dirname(config)}`)
  authConfig = path.basename(authConfig) === 'database.jsonc' ? path.join(archive, 'database.jsonc') : config
  return archive
}
const random = () => [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('')
if (!settings.durable_objects) {
  await prepareArchive()
  if (reset) fail('--reset requires a cluster')
  if (dryRun) {
    console.log('publish-edge: a release without a cluster provisions nothing')
    Deno.exit(0)
  }
  const deployed = await runWrangler(['deploy', '--config', config, ...temporary])
  console.log(deployed)
  if (!temporary.length) await recordDeployment(path.dirname(config), settings.name, (await previousVersion(config)) ?? fail('deployed entry has no active version'))
  const origin = settings.routes?.length ? `https://${settings.routes[0].pattern}` : /https:\/\/\S+\.workers\.dev/.exec(deployed)?.[0] ?? fail('wrangler deploy named no workers.dev URL')
  await Deno.writeTextFile(path.join(out, 'origin.txt'), origin)
  const ghEnv = Deno.env.get('GITHUB_ENV')
  if (ghEnv) await Deno.writeTextFile(ghEnv, `PRONTO_DEPLOYED_URL=${origin}\n`, { append: true })
  await settledRelease(builtRelease(path.join(out, 'public')), origin, edgeFetch)
  await holdIceServers(deployedRelease(origin, edgeFetch), await releasedIceServers(builtRelease(path.join(out, 'public'))), origin)
  Deno.exit(0)
}

if (temporary.length) fail('Cluster releases require a Cloudflare account to preserve deployed secrets')
const { token, account } = await operatorCredential(runWrangler, Deno.env.get('CLOUDFLARE_ACCOUNT_ID'))
const operator = ['--var', `CLOUDFLARE_ACCOUNT_ID:${account}`]
const previous = await previousVersion(authConfig)
const authSettings = JSON.parse(await Deno.readTextFile(authConfig))
await requireLocalCluster({ config: authConfig, name: authSettings.name, previous, wrangler: runWrangler })
const jwtSecret = keepJwtSecret
  ? (await keptJwtSecrets(authConfig, runWrangler), undefined)
  : await releaseJwtSecret({ secret: Deno.env.get('JWT_SECRET'), config: authConfig, previous, wrangler: runWrangler, random })
const recSecrets = await recoverySecrets({
  notifyUrl: (authSettings.vars as Record<string, string> | undefined)?.SECURITY_NOTIFY_URL,
  env: (name) => Deno.env.get(name),
  deployedBefore: previous !== null,
  held: async () => (JSON.parse(await runWrangler(['secret', 'list', '--config', authConfig, '--format', 'json'])) as { name: string }[]).map((b) => b.name),
})
const secrets: Record<string, string> = { ...signInSecrets, ...recSecrets, ...await hatchEnvironment(out, name => Deno.env.get(name)), ...(jwtSecret ? { JWT_SECRET: jwtSecret } : {}) }
const turnId = Deno.env.get('CLOUDFLARE_TURN_KEY_ID')
const turnToken = Deno.env.get('CLOUDFLARE_TURN_KEY_TOKEN')
if (Boolean(turnId) !== Boolean(turnToken)) fail('Configure both Cloudflare TURN credentials together')
if (turnId && turnToken) {
  secrets.CLOUDFLARE_TURN_KEY_ID = turnId
  secrets.CLOUDFLARE_TURN_KEY_TOKEN = turnToken
}
/** The Workers this publish deploys, each with the version it replaces, for
 * the rollback a refused migration asks for; a first deploy has none. */
const deployed: { config: string; previous: string | null }[] = []
async function previousVersion(configPath: string): Promise<string | null> {
  const listing = await new Deno.Command(wrangler, {
    args: ['deployments', 'list', '--config', configPath, '--json'], cwd: out, env, stdin: 'null', stdout: 'piped', stderr: 'piped',
  }).output()
  return previousDeployment(listing)
}
async function deploy(configPath: string, ...flags: string[]): Promise<string> {
  // wrangler cannot list a temporary account's deployments, so a temporary
  // publish records no earlier version and cannot be rolled back.
  const previous = temporary.length ? null : await previousVersion(configPath)
  const text = await runWrangler(['deploy', '--config', configPath, ...flags, ...temporary])
  deployed.push({ config: configPath, previous })
  return text
}
await refuseMissingHatchSecrets({
  directory: out,
  configs: [config],
  temporary: !!temporary.length,
  deployedBefore: async configPath => await previousVersion(configPath) !== null,
  wrangler: runWrangler,
})
type EdgeContainerSpec = { class_name: string; image: string; image_build_context: string; image_vars?: Record<string, string> }

let dockerChecked = false
async function prebuildContainers(configPath: string, label: string): Promise<void> {
  const { containers = [] } = JSON.parse(await Deno.readTextFile(configPath)) as { containers?: EdgeContainerSpec[] }
  if (!containers.length) return
  const shipped = containers.map(c => c.class_name).join(', ')
  if (!dockerChecked) {
    const info = await new Deno.Command('docker', { args: ['info', '--format', '{{.ServerVersion}}'], cwd: out, stdin: 'null', stdout: 'piped', stderr: 'piped' }).output()
      .catch((error: Error) => fail(`${label} ships ${shipped} as Cloudflare Containers, and docker cannot be run: ${error.message}`))
    if (!info.success) fail(`${label} ships ${shipped} as Cloudflare Containers, and Docker is not running: ${new TextDecoder().decode(info.stderr).trim()}`)
    console.log(`publish-edge: Docker ${new TextDecoder().decode(info.stdout).trim()} builds ${shipped} for linux/amd64; a first deploy provisions each container, which takes minutes`)
    dockerChecked = true
  }
  for (const c of containers) {
    const args = Object.entries(c.image_vars ?? {}).flatMap(([k, v]) => ['--build-arg', `${k}=${v}`])
    const built = await new Deno.Command('docker', { args: ['build', '--platform', 'linux/amd64', '--provenance=false', '-f', c.image, ...args, c.image_build_context], cwd: path.dirname(configPath), stdin: 'null', stdout: 'inherit', stderr: 'inherit' }).output()
    if (!built.success) fail(`the image of ${c.class_name} (${c.image}) does not build, so nothing deploys`)
  }
}

await prebuildContainers(config, 'this release')

// The airlock's dispatcher (edge-dispatcher.ts): its queue exists before the
// object's script names it, and the effects' secrets are the dispatcher's alone.
let airlock: { queue: string; deployment: string; secrets: string[]; optional: string[]; providers: string[][]; routes: Record<string, Record<string, string[][]>>; containers: string[]; isolates?: string[]; seal?: boolean } | undefined
try { airlock = JSON.parse(await Deno.readTextFile(path.join(out, 'src/airlock.json'))) }
catch (error) { if (!(error instanceof Deno.errors.NotFound)) throw error }
if (airlock) {
  if (airlock.deployment !== 'airlock/wrangler.jsonc') throw new Error(`invalid airlock deployment: ${airlock.deployment}`)
  // A bridge's container is built here by the dispatcher's `wrangler deploy`,
  // for linux/amd64, and pushed to Cloudflare's registry: without a running
  // Docker the publish has no image to ship.
  if (airlock.containers.length) await prebuildContainers(path.join(out, airlock.deployment), 'the dispatcher')
  // A secret the environment does not carry must already be the deployed
  // dispatcher's, as an edge hatch's is (edge-hatches.ts): a release never
  // invents one, and a first deploy without it would run every effect keyless.
  // A provider's key is any one of the names tsbifrost reads for it; a routed
  // one's, only where the AI setting this publish carries selects its route.
  const dispatcher = path.join(out, airlock.deployment)
  const missing = await missingDispatcherSecrets(airlock, name => Deno.env.get(name), async () =>
    await previousVersion(dispatcher) === null ? [] : (JSON.parse(await runWrangler(['secret', 'list', '--config', dispatcher, '--format', 'json'])) as { name: string }[]).map(b => b.name))
  if (missing.length) fail(`the dispatcher needs ${missing.join(', ')}: set them in the environment of this publish, or on the deployed ${airlock.queue} Worker`)
}
// The seal key a secret field is sealed to: the dispatcher's private half, the
// object's public half, from this publish's environment or already deployed,
// never made here (edge-seal.ts).
let sealDispatcher: Record<string, string> = {}
if (airlock?.seal) {
  const dispatcher = path.join(out, airlock.deployment)
  // mecha's seal.ts, the one the airlock opens with, from the mecha this publish is handed.
  const seal = await import(String(pathToFileURL(path.join(mecha, 'services/airlock/seal.ts')))) as { sealKeys: (key: string) => Promise<{ current: { kid: string; public: JsonWebKey } }> }
  const names = async (config: string) => (JSON.parse(await runWrangler(['secret', 'list', '--config', config, '--format', 'json'])) as { name: string }[]).map(b => b.name)
  const released = await releaseSealKey({
    given: Deno.env.get('AIRLOCK_SEAL_KEY'),
    previous: Deno.env.get('AIRLOCK_SEAL_KEY_PREVIOUS'),
    dev: await Deno.readTextFile(path.join(mecha, 'services/airlock/dev-seal.key')),
    kidOf: async (key) => (await seal.sealKeys(key)).current.kid,
    held: async () => ({ dispatcher: await previousVersion(dispatcher) === null ? [] : await names(dispatcher), object: previous === null ? [] : await names(authConfig) }),
    publicOf: async (key) => {
      const keys = await seal.sealKeys(key)
      return JSON.stringify({ kid: keys.current.kid, key: keys.current.public })
    },
  })
  if (released) {
    Object.assign(secrets, released.object)
    sealDispatcher = released.dispatcher
  }
}
// Every refusal is above: the airlock's queue and the events' Basin are
// provisioned here, before the Worker whose bindings name them deploys.
if (airlock) {
  const exists = await new Deno.Command(wrangler, { args: ['queues', 'info', airlock.queue], cwd: out, env, stdin: 'null', stdout: 'null', stderr: 'null' }).output()
  if (!exists.success) {
    if (dryRun) console.log(`publish-edge: would run: wrangler queues create ${airlock.queue}`)
    else console.log(await runWrangler(['queues', 'create', airlock.queue]))
  }
}
await releaseEvents(out, config, (args, { attended } = { attended: false }) => run(wrangler, args, { env, told: true, attended }), { dryRun, databaseConfig: authConfig, log: line => console.log(`publish-edge: ${line}`) })
const archive = await prepareArchive()
if (dryRun) Deno.exit(0)
const secretsDir = await Deno.makeTempDir({ prefix: 'publish-edge-' })
const secretsFile = path.join(secretsDir, 'secrets.json')
let deployedText: string
try {
  await Deno.writeTextFile(secretsFile, JSON.stringify(secrets), { mode: 0o600 })
  let queries, compute
  try { queries = JSON.parse(await Deno.readTextFile(path.join(out, 'src/queries.json'))) }
  catch (error) { if (!(error instanceof Deno.errors.NotFound)) throw error }
  try { compute = JSON.parse(await Deno.readTextFile(path.join(out, 'src/compute.json'))) }
  catch (error) { if (!(error instanceof Deno.errors.NotFound)) throw error }
  if (compute && !queries) throw new Error('computations require the query Worker (src/queries.json)')
  // After releaseEvents, which creates the bucket the query Worker reads.
  const placed = queries ? await placeQueries(path.join(out, queries.deployment), runWrangler) : undefined
  if (placed) console.log(`publish-edge: the query Worker's Admin object is hinted to ${placed}, beside its events bucket`)
  // The query Worker first: the execution Worker and the app bind it.
  for (const companion of [...(queries ? [queries.deployment] : []), ...compute?.deployments ?? []]) {
    if (!/^compute\/(queries|execution|reader)\/wrangler\.jsonc$/.test(companion)) throw new Error(`invalid computation deployment: ${companion}`)
    console.log(await deploy(path.join(out, companion), '--durable-objects-code-update-mode', 'immediate'))
  }
  if (ssr) {
    console.log(await deploy(path.join(archive, 'renderer.jsonc'), '--durable-objects-code-update-mode', 'immediate'))
    if (authConfig !== config) {
      console.log(await deploy(authConfig, '--secrets-file', secretsFile, ...operator, '--durable-objects-code-update-mode', 'immediate'))
      await dropImportToken(authConfig, runWrangler)
    }
  }
  // The object restarts on the new code rather than at its next idle.
  deployedText = await deploy(config, '--secrets-file', secretsFile, ...operator, '--durable-objects-code-update-mode', 'immediate')
  await dropImportToken(config, runWrangler)
} finally {
  await Deno.remove(secretsDir, { recursive: true })
}
console.log(deployedText)
await recordDeployment(path.dirname(config), settings.name, (await previousVersion(config)) ?? fail('deployed entry has no active version'))
const deployedSettings = JSON.parse(await Deno.readTextFile(config)) as { routes?: { pattern: string }[]; triggers?: { crons: string[] } }
const origin = deployedSettings.routes?.length ? `https://${deployedSettings.routes[0].pattern}` : /https:\/\/\S+\.workers\.dev/.exec(deployedText)?.[0] ?? fail('wrangler deploy named no workers.dev URL')
await Deno.writeTextFile(path.join(out, 'origin.txt'), origin)
const ghEnv = Deno.env.get('GITHUB_ENV')
if (ghEnv) {
  await Deno.writeTextFile(ghEnv, `PRONTO_DEPLOYED_URL=${origin}\n`, { append: true })
}
// Wait for Cloudflare's public DNS (1.1.1.1) to publish the A record before
// querying the OS resolver, preventing local routers from caching NXDOMAIN.
{
  const host = new URL(origin).hostname
  for (let t0 = Date.now(); Date.now() - t0 < 60_000; ) {
    const ips = await Deno.resolveDns(host, 'A', { nameServer: { ipAddr: '1.1.1.1', port: 53 } }).catch(() => [] as string[])
    if (ips.length > 0) break
    await new Promise((r) => setTimeout(r, 2000))
  }
}
const send = (route: string, init?: RequestInit) => {
  const headers = new Headers(init?.headers)
  headers.set('authorization', `Bearer ${token}`)
  let body = init?.body
  if (route.startsWith('chunk?') && body instanceof Uint8Array) {
    body = new Uint8Array(gzipSync(body, { level: 1 }))
    headers.set('content-encoding', 'gzip')
  }
  return edgeFetch(`${origin}/import/${route}`, { ...init, body, headers })
}

/** The object answers three times in a row: the version just deployed is
 * everywhere once the Worker takes this token, and an object a migration
 * ended has booted again. */
async function settled(after: string) {
  for (let streak = 0, t0 = Date.now(); ; ) {
    const res = await send('status').catch((error: Error) => ({ ok: false, status: error.message, body: null }))
    await res.body?.cancel()
    if (res.ok) {
      if (++streak >= 3) break
    } else {
      streak = 0
    }
    if (Date.now() - t0 > 120_000) throw new Error(`${origin}/import/status still answers ${res.status} two minutes after ${after}`)
    await new Promise((r) => setTimeout(r, 2000))
  }
}
await settled('the deploy')

// Before a migration can name them.
const seedDir = path.join(out, 'seed-blobs')
let seedStored = 0
try {
  for await (const e of Deno.readDir(seedDir)) {
    const held = await send(`blob/seed/${e.name}`, { method: 'HEAD' })
    await held.body?.cancel()
    if (held.ok) continue
    if (held.status !== 404) fail(`seed blob ${e.name}: ${held.status}`)
    const res = await send(`blob/seed/${e.name}`, { method: 'PUT', headers: { 'content-type': SEED_TYPES[path.extname(e.name)] }, body: await Deno.readFile(path.join(seedDir, e.name)) })
    if (!res.ok) fail(`seed blob ${e.name}: ${res.status} ${await res.text()}`)
    if ((await res.json() as { stored: boolean }).stored) seedStored++
  }
  console.log(`publish-edge: ${seedStored} seed blobs stored`)
} catch (e) {
  if (!(e instanceof Deno.errors.NotFound)) throw e
}

const { load } = await import(String(pathToFileURL(path.join(workerd, 'load.ts'))))
const { isSeedScript } = await import(String(pathToFileURL(path.join(workerd, 'scripts.ts')))) as { isSeedScript: (name: string) => boolean }
const loaded = await load(path.join(out, 'pgdata'), send, { reset })
await prepareStorage(send, status => console.log(JSON.stringify({ storage: status })))
{
  const headers = { 'content-type': 'application/json', 'x-pronto-flag-release': (await Deno.readTextFile(path.join(out, 'flags-release'))).trim() }
  let migrationsBody: string
  try {
    const scripts = (JSON.parse(await Deno.readTextFile(path.join(out, 'migrations.json'))) as { name: string; sql: string | null }[])
      .filter((s) => !isSeedScript(s.name))
    migrationsBody = JSON.stringify(scripts)
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) migrationsBody = '[]'
    else throw e
  }
  let lost = false
  const migrated = await migrateKeptDirectory(async () => {
    let response = await send('migrate', { method: 'POST', headers, body: migrationsBody })
    for (let attempt = 0; attempt < 5 && response.status === 401; attempt++) {
      await response.body?.cancel()
      await new Promise(resolve => setTimeout(resolve, 2000))
      response = await send('migrate', { method: 'POST', headers, body: migrationsBody })
    }
    return response
  }, () => settled('the migration'), message => { lost = true; console.error(`publish-edge: ${message}`) })
  const { answer } = migrated
  if (migrated.status === 409 || migrated.status === 422) {
    await rollbackRefusedMigration(
      `the data directory refused this release's migrations: ${migrated.status} ${answer}`,
      deployed,
      async (configPath, previous) => {
        if (!previousArchive || configPath !== config) return runWrangler(['rollback', previous, '--config', configPath, '--yes', '--message', "the data directory refused this release's migrations"])
        const rollback = path.resolve(path.dirname(config), '../rollback')
        const restored = await runWrangler(['deploy', '--config', path.join(rollback, 'wrangler.jsonc'), '--durable-objects-code-update-mode', 'immediate'])
        await recordDeployment(rollback, settings.name, (await previousVersion(config)) ?? fail('restored entry has no active version'))
        await Deno.writeTextFile(path.join(out, 'archive-location.txt'), path.relative(out, rollback) + '\n')
        return restored
      },
      message => console.error(`publish-edge: ${message}`),
    )
  }
  if (!migrated.ok) fail(`the migrations' outcome is unknown, so the Workers stay on this release: ${migrated.status} ${answer}`)
  console.log(answer)
  // A lost answer may have been migrations that landed, which the ledger now answers as nothing owed.
  if (lost) {
    const restarted = await send('restart', { method: 'POST' })
    await restarted.body?.cancel()
    if (!restarted.ok) fail(`the restart after a lost migration answer failed: ${restarted.status}`)
  }
  if (lost || (JSON.parse(answer) as { applied: string[] }).applied.length) await settled('the migration')
}
// The dispatcher follows the directory's acceptance of this release: a refused
// migration rolls the object back with no dispatcher of this release left
// running, and runs the object enqueued meanwhile wait in the queue.
if (airlock) {
  const dispatcherDir = await Deno.makeTempDir({ prefix: 'publish-edge-airlock-' })
  try {
    const dispatcherSecrets = path.join(dispatcherDir, 'airlock.json')
    const names = dispatcherUploads(airlock, name => Deno.env.get(name))
    await Deno.writeTextFile(dispatcherSecrets, JSON.stringify({ ...Object.fromEntries(names.flatMap(name => Deno.env.get(name) ? [[name, Deno.env.get(name)!]] : [])), ...sealDispatcher }), { mode: 0o600 })
    // An isolate's Worker exists before the dispatcher whose service binding
    // names it. Every path is checked before any deploys, so a bad one leaves
    // no isolate of this release published.
    const isolates = airlock.isolates ?? []
    for (const isolate of isolates) {
      if (!/^airlock\/isolates\/[a-z0-9-]+\/wrangler\.jsonc$/.test(isolate)) throw new Error(`invalid isolate deployment: ${isolate}`)
    }
    for (const isolate of isolates) console.log(await deploy(path.join(out, isolate)))
    console.log(await deploy(path.join(out, airlock.deployment), '--secrets-file', dispatcherSecrets))
  } finally {
    await Deno.remove(dispatcherDir, { recursive: true })
  }
}
if (ssr) {
  const warm = await edgeFetch(`${origin}/`, { headers: { accept: 'text/html' } })
  await warm.text()
  if (!warm.ok) fail(`warming ${origin}/ answered ${warm.status}`)
}
// What a page reads at the deployment's door is what the build wrote: its
// terminal config carries the target's ICE servers (edge-ice.ts).
await settledRelease(builtRelease(path.join(out, 'public')), origin, edgeFetch)
await holdIceServers(deployedRelease(origin, edgeFetch), await releasedIceServers(builtRelease(path.join(out, 'public'))), origin)
const triggers = authSettings.triggers
if (triggers) {
  let poked!: Response
  let report = ''
  for (let attempt = 0; attempt < 10; attempt++) {
    poked = await edgeFetch(`${origin}/poke?caller=publish`, { method: 'POST', headers: { authorization: `Bearer ${token}` } })
    report = await poked.text()
    if (poked.status !== 401) break
    await new Promise((r) => setTimeout(r, 2000))
  }
  if (!poked.ok) fail(`deployed and loaded, and the poke answered ${poked.status}: ${report}`)
  console.log(report)
}
console.log(JSON.stringify({ origin, loaded }))
