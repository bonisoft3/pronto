import { writePublicManifest } from './edge-release.ts'
// Builds a pronto app's edge release into <out> (dist/cloudflare): a Worker in
// front of mecha's edge cluster, one Durable Object running PGlite
// (libraries/mecha/packages/mecha-edge), with the page as its static assets and
// the data directory the object loads once (publish-edge.ts).
//
//   deno run -A --config bundle/deno.json bundle/edge.ts <appDir> --omnishell <dir> --mecha <dir> --ice-servers <json> [--out <dir>] [--name <worker-name>] [--domain <host>]
//     [--derived <file> | --from <dir>] [--assets-from <previous-public-dir>] [--ssr-origin <https-origin>] [--ssr-database existing|separate] [--clock ticker|disabled]
//     --deployment <name>
//
// <out>/public   the terminal and app assets; data requests reach the Worker
// <out>/pglite   pglite-workerd's package, exported from its pinned image
// <out>/src/machines.js   the app's machines, each the step its migration
//                declares (mecha-reducer.ts), for the object's host import
// <out>/src/functions.js  the app's database functions (database-functions.ts),
//                for the same host import
// <out>/pgdata   rls.sql, the migrations and --derived's rows, applied on disk;
//                or, with --from, a copy of a directory built elsewhere (an
//                archive) with the scripts its ledger lacks applied (pgdata.ts),
//                the pgroll set read from the app's cluster by cue
// <out>/refusals.json   what the program refuses to this release
//                (the app's .pronto/cluster.json), which the publish reads first
// <out>/migrations.json   the migrations by name in the order a directory
//                applies them, the cluster's pgroll set last: what a publish
//                hands a data directory the object kept (publish-edge.ts)
// <out>/src/index.ts, <out>/wrangler.jsonc
import { applyHatchAttributes, type EdgeHatchSpec, isWorkerHatch, readEdgeHatches, writeEdgeContainerHatches } from './edge-hatches.ts'
import { clusterRaster, writeEdgeRaster } from './edge-raster.ts'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeEdgeAssets, type StaticAsset } from './edge-assets.ts'
import { addressEdgeAssets, edgeRoutingRules, realmSubdomains, prepareAssets } from './edge-addresses.ts'
import { builtRelease, holdIceServers } from './edge-ice.ts'
import { type Identity, recoveryVars, signInVars } from './edge-signin.ts'
import { readAppBrand } from '../identity/brand.ts'
import { brokeredSettings, registerClients } from '../identity/register.ts'
import { ASSET_CACHE_RULE, seedBlobFiles, writeEdgeAssets as writeSeedAssets } from './edge-blobs.ts'
import { databaseScript, writeEdgeSsr } from './edge-ssr.ts'
import { realmDocumentsOf, subdomainRealmsOf } from './edge-templates.ts'
import { type Reducers, renderMachines } from './edge-machines.ts'
import { type MechaReducerMachine, timed } from '../mecha-reducer.ts'
import { loadShell } from '../load-shell.ts'
import { computationPackages } from './compute.ts'
import { writeEdgeCompute } from './edge-compute.ts'
import { writeEdgeReader } from './edge-reader.ts'
import { adminQueries, writeEdgeAdmin } from './edge-admin.ts'
import { type Functions, renderFunctions } from './edge-functions.ts'
import { renderEffects } from './edge-effects.ts'
import { eventsPlan, eventsRelease } from './edge-events.ts'
import { clusterEntry, entrySpecifier } from './edge-entry.ts'
import { dispatcherName, writeEdgeDispatcher } from './edge-dispatcher.ts'
import { imagePlanRefusal } from './edge-image-plan.ts'
import { clusterDrains, clusterRefusals, clusterSteps, EDGE_CAPABILITIES_CUE, EDGE_STATE_CUE, hasEffects, releaseScripts } from './edge-scripts.ts'
import { PRONTO_RUNTIME_CLOUDFLARE_WORKER_COMPATIBILITY_DATE } from './cloudflare-runtime.ts'

function fail(msg: string): never {
  console.error(`edge: ${msg}`)
  Deno.exit(1)
}

const here = path.dirname(fileURLToPath(import.meta.url))
const args = Deno.args.slice()
const usage = 'usage: edge.ts <appDir> --omnishell <dir> --mecha <dir> --ice-servers <json> --deployment <name> [--out <dir>] [--name <worker-name>] [--domain <host>] [--derived <file> | --from <dir>] [--assets-from <previous-public-dir>] [--ssr-origin <https-origin>] [--ssr-database existing|separate] [--clock ticker|disabled] [--no-register]'
const app = path.resolve(args.shift() ?? fail(usage))
const flags: Record<string, string> = {}
let noRegister = false
while (args.length) {
  const flag = args.shift()!
  if (flag === '--no-register') {
    noRegister = true
    continue
  }
  flags[flag] = args.shift() ?? fail(`${flag} takes a value`)
}
for (const flag of Object.keys(flags)) {
  if (!['--omnishell', '--mecha', '--ice-servers', '--out', '--name', '--domain', '--derived', '--from', '--assets-from', '--ssr-origin', '--ssr-database', '--clock', '--deployment'].includes(flag)) fail(`unknown flag ${flag}`)
}
const clock = flags['--clock'] ?? 'ticker'
if (clock !== 'ticker' && clock !== 'disabled') fail('--clock must be ticker or disabled')
const databaseMode = flags['--ssr-database'] ?? 'existing'
if (databaseMode !== 'existing' && databaseMode !== 'separate') fail('--ssr-database must be existing or separate')
if (flags['--ssr-database'] && !flags['--ssr-origin']) fail('--ssr-database requires --ssr-origin')
const omnishell = path.resolve(flags['--omnishell'] ?? fail('--omnishell names the interpreter root'))
const mecha = path.resolve(flags['--mecha'] ?? fail('--mecha names the mecha root'))
let out = path.resolve(flags['--out'] ?? path.join(app, 'dist/cloudflare'))
const WORKER_NAME = /^[a-z0-9][a-z0-9-]{0,62}$/
const workerNameRefusal = '--name must be lowercase letters, digits and hyphens, at most 63 characters'
if ('--name' in flags && !WORKER_NAME.test(flags['--name'])) fail(`${workerNameRefusal}, not ${JSON.stringify(flags['--name'])}`)
// A deployment's domain and SSR origin may reference the release's
// environment (its config.json section's, pronto's #Expandable), expanded as
// its runtime expands the rest of the section.
const { expandString, references } = await import(String(pathToFileURL(path.join(mecha, 'services/airlock/expand.ts')))) as {
  expandString: (s: string, env: Record<string, string>, at: string) => string
  references: (s: string) => { name: string }[]
}
for (const flag of ['--domain', '--ssr-origin']) if (flag in flags) flags[flag] = expandString(flags[flag], Deno.env.toObject(), flag)
const domain = flags['--domain'] ?? ''
if ('--domain' in flags && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(domain)) fail(`--domain ${JSON.stringify(domain)} is no host name`)
if ('--ssr-origin' in flags) {
  const origin = URL.parse(flags['--ssr-origin'])
  if (origin?.origin !== flags['--ssr-origin'] || origin.protocol !== 'https:') fail('--ssr-origin must be an HTTPS origin without a trailing slash')
}
// The deployment released: its section of config.json, which the Workers
// read by PRONTO_DEPLOYMENT at each run (mecha's services/airlock/config.ts),
// and its sign-in, which the release registers.
type Section = { [key: string]: unknown }
type Config = { deployments: Record<string, Section & { target: string }> }
type Deployment = { name: string; section: Section; effects: Record<string, { [field: string]: string | boolean } | null> }
const { deploymentNamed, identityOf, parseConfig } = await import(String(pathToFileURL(path.join(mecha, 'services/airlock/config.ts')))) as {
  parseConfig: (text: string, at: string) => Config
  deploymentNamed: (config: Config, name: string | undefined, target?: string) => Deployment
  identityOf: (deployment: Deployment, env: Record<string, string | undefined>) => Identity | undefined
}
const config = parseConfig(await Deno.readTextFile(path.join(app, 'config.json')), path.join(app, 'config.json'))
const onEdge = Object.entries(config.deployments).filter(([, d]) => d.target === 'cloudflare').map(([n]) => n)
const deployment = deploymentNamed(config, flags['--deployment'] ?? fail(`--deployment names the deployment released: one of ${onEdge.join(', ')}`), 'cloudflare')
const previousAssets = flags['--assets-from'] ? path.resolve(flags['--assets-from']) : undefined
// The target's, from distribution's #IceServers: the release rule names them.
const iceServers = JSON.parse(flags['--ice-servers'] ?? fail('--ice-servers names the target\'s ICE servers'))
await prepareAssets(omnishell, { operation: 'check', tree: out, binding: { htmlSuffix: '.txt', iceServers }, ...(previousAssets ? { previous: previousAssets } : {}) })

async function run(cmd: string, args: string[], cwd?: string, env?: Record<string, string>) {
  const r = await new Deno.Command(cmd, { args, cwd, env, stdout: 'inherit', stderr: 'inherit' }).output()
  if (!r.success) fail(`${cmd} ${args.join(' ')} exited ${r.code}`)
}

const shell = await loadShell(app, { inlineSeed: false }) as {
  auth?: { guests?: boolean; admission?: boolean }
  app?: string
  native?: string[]
  ai?: Record<string, unknown>
  tables: string[]
  schema?: Record<string, { durability?: string }>
  migrations: string[]
  routes?: { files: { html: string } }[]
  units?: Record<string, { role?: string; isolation?: string; subdomain?: string; src?: string }>
  presenter?: { policy: string; scripted: string[] }
}
const clustered = shell.migrations.length > 0
// Asked before anything is cleared, as addressEdgeAssets would refuse it.
const subdomains = realmSubdomains(shell.units)
if (subdomains.length && !domain) fail(`realm subdomains ${subdomains.join(', ')} are hosts under the release's domain: --domain names it`)
if (!clustered && (flags['--derived'] || flags['--from'] || flags['--ssr-origin'])) fail('a release without a cluster cannot use --derived, --from, or --ssr-origin')
// A unit's per-unit security headers ride in _headers (edge-addresses.ts): a
// realm's document carries the seat's sandbox, a presenter's worker script its
// own policy, with the refusal of its scripted fetches below; an agent is a
// static file the seat starts from a blob: under the document's policy.
const name = flags['--name'] ?? shell.app ?? path.basename(app)
if (!WORKER_NAME.test(name)) fail(`the worker name ${JSON.stringify(name)} is refused: ${workerNameRefusal}`)
let specs: EdgeHatchSpec[] = []
try {
  specs = JSON.parse(await Deno.readTextFile(path.join(app, '.pronto/edge-hatches.json'))) as EdgeHatchSpec[]
} catch (e) {
  if (!(e instanceof Deno.errors.NotFound)) throw e
}
const builtDirs = new Set<string>()
for (const spec of specs) {
  if (!isWorkerHatch(spec)) continue
  const dir = spec.edge.src.split('/')[0]
  if (!dir || builtDirs.has(dir)) continue
  builtDirs.add(dir)
  const hatchDir = path.join(app, dir)
  const hasBuild = await Deno.stat(path.join(hatchDir, 'build.ts')).then(s => s.isFile, () => false)
  if (!hasBuild) continue
  const built = await new Deno.Command('deno', {
    args: ['run', '-A', 'build.ts'],
    cwd: hatchDir,
    stdout: 'inherit',
    stderr: 'inherit',
  }).output()
  if (!built.success) fail(`edge hatch ${dir}/build.ts exited ${built.code}`)
}
const hatches = await readEdgeHatches(app)
if (hatches.length && flags['--ssr-origin']) fail('edge hatches are not packaged for SSR releases')
if (hatches.length && !clustered) fail('edge hatches run in the cluster, which an app with no migration does not have')
const raster = await clusterRaster(app)
if (raster && flags['--ssr-origin']) fail('capabilities.raster is not packaged for SSR releases')
if (raster && !clustered) fail('capabilities.raster runs in the cluster, which an app with no migration does not have')
const drains = clustered ? await clusterDrains(path.join(app, '.pronto/cluster.json')) : []

// Asked before anything is cleared: a refused release leaves the last one's output standing.
const seedOut = await new Deno.Command('cue', { args: ['export', '.', '-e', EDGE_CAPABILITIES_CUE, '--out', 'json'], cwd: app, stdout: 'piped', stderr: 'inherit' }).output()
if (!seedOut.success) fail('cue export of code.capabilities failed')
const { assets, seedBlobs, blobs, images, signIn, admin, recovery, events } = JSON.parse(new TextDecoder().decode(seedOut.stdout)) as { assets: { manifest: string; origin: string } | null; seedBlobs: { dir: string } | null; blobs: boolean; images: { sourceBucket?: string; plan: 'free' | 'paid' } | null; signIn: Record<string, { client?: string; issuer?: string; scope?: string; params?: string; credential?: true }>; admin: {emails: string[]; membership: {table: string; group: string; user: string}; conversions?: boolean; flags?: boolean} | null; recovery: { delaySeconds: number; codes?: boolean } | null; events: boolean }
const routeScreens: Record<string, string> = {}
for (const { files } of shell.routes ?? []) routeScreens[files.html] = await Deno.readTextFile(path.join(app, files.html))
const imagePlan = imagePlanRefusal(routeScreens, images)
if (imagePlan) fail(imagePlan)
// Basin's stream, sink and pipeline, which publish-edge.ts provisions from
// src/events.json; a name they refuse is refused here.
if (admin && !clustered) fail('Admin Analytics requires the Cloudflare app cluster')
const eventColumns = events ? (await import(String(pathToFileURL(path.join(mecha, 'services/lake/event.ts'))))).EVENTS_COLUMNS as string : undefined
const eventsOf = events ? eventsPlan(name, eventColumns!) : undefined

let retainedFrom = previousAssets
let tempRetained: string | undefined
if (!retainedFrom) {
  const existingPublic = path.join(out, 'public')
  try {
    if ((await Deno.stat(existingPublic)).isDirectory) {
      tempRetained = await Deno.makeTempDir({ dir: path.dirname(out), prefix: '.retained-' })
      const stage = path.join(tempRetained, 'public')
      await Deno.rename(existingPublic, stage)
      retainedFrom = stage
    }
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e
  }
}

await Deno.remove(out, { recursive: true }).catch((e) => { if (!(e instanceof Deno.errors.NotFound)) throw e })
await Deno.mkdir(path.join(out, 'src'), { recursive: true })
out = await Deno.realPath(out)
// The object reads its deployment's section of the config.json it is built
// with: its providers and broker, and which effects it reaches.
await Deno.copyFile(path.join(app, 'config.json'), path.join(out, 'src/config.json'))
if (clustered) await Deno.copyFile(path.join(app, '.pronto/flags-release'), path.join(out, 'flags-release'))
const hasFlags = deployment.section.flags !== undefined
if (hasFlags) {
  await Deno.writeTextFile(path.join(out, "src/flags-store.json"), JSON.stringify(await Deno.readTextFile(new URL("../flags/store.sql", import.meta.url))))
  await Deno.copyFile(path.join(app, "flags.flagd.json"), path.join(out, "src/flags.flagd.json"))
}
if (eventsOf) await Deno.writeTextFile(path.join(out, 'src/events.json'), JSON.stringify(eventsOf))
// The app's DuckDB query Worker, for its computations and its Admin.
const { compute, queries } = clustered
  ? await writeEdgeCompute(out, mecha, omnishell, await computationPackages(app, mecha), name, admin ? { bucket: eventsOf!.bucket, ...await adminQueries(app, eventColumns!) } : undefined)
  : {}
await Deno.writeTextFile(path.join(out, 'edge-environment.json'), JSON.stringify([...new Set(hatches.flatMap(h => h.edge.environment ?? []))]))
await Deno.writeTextFile(path.join(out, 'edge-secrets.json'), JSON.stringify([...new Set(hatches.flatMap(h => h.edge.secrets ?? []))]))

// Use the same public files as the container door; the cluster stays remote.
const publicDir = path.join(out, 'public')
const statics = await new Deno.Command('cue', {
  args: ['export', '.', '-e', 'cluster.meta.served.inputs', '--out', 'json'],
  cwd: app, stdout: 'piped', stderr: 'inherit',
}).output()
if (!statics.success) fail('cue export of public assets failed')
const inputs = JSON.parse(new TextDecoder().decode(statics.stdout)) as StaticAsset[]
await writeEdgeAssets(app, omnishell, publicDir, inputs)
await applyHatchAttributes(publicDir, hatches)
let nativeBridgeBytes: Uint8Array | undefined
if (shell.native) {
  const { projectAppNative } = await import(pathToFileURL(path.join(omnishell, 'project-native.ts')).href) as {
    projectAppNative: (appDir: URL, options?: { origin?: string }) => Promise<{ screens: Record<string, { divkit: unknown }> }>
  }
  const projected = await projectAppNative(pathToFileURL(app + '/'), { origin: domain ? `https://${domain}` : undefined })
  await Deno.mkdir(path.join(publicDir, 'shell/screens'), { recursive: true })
  for (const [screenName, spec] of Object.entries(projected.screens)) {
    await Deno.writeTextFile(path.join(publicDir, `shell/screens/${screenName}.divkit.json`), JSON.stringify(spec.divkit))
  }
  const bridgeFiles: string[] = []
  for (const sub of ['android/src/main/kotlin/com/pronto/omnishell/bridge', 'ios/Sources/Omnishell/bridge']) {
    const dir = path.join(omnishell, sub)
    try {
      for await (const entry of Deno.readDir(dir)) {
        if (entry.isFile) bridgeFiles.push(path.join(dir, entry.name))
      }
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e
    }
  }
  bridgeFiles.sort()
  const parts: Uint8Array[] = []
  for (const f of bridgeFiles) parts.push(await Deno.readFile(f))
  const total = parts.reduce((n, b) => n + b.length, 0)
  nativeBridgeBytes = new Uint8Array(total)
  let offset = 0
  for (const b of parts) {
    nativeBridgeBytes.set(b, offset)
    offset += b.length
  }
}
const ed25519Pkcs8B64 = Deno.env.get('NATIVE_MANIFEST_ED25519_PKCS8')?.trim() ?? ''
const hints = await addressEdgeAssets(omnishell, publicDir, { previous: retainedFrom, iceServers, domain: domain || undefined, nativeBridge: nativeBridgeBytes ? [...new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(nativeBridgeBytes)))].map(n => n.toString(16).padStart(2, "0")).join("") : undefined, ed25519Pkcs8: ed25519Pkcs8B64 || undefined })
if (tempRetained) await Deno.remove(tempRetained, { recursive: true })
await holdIceServers(builtRelease(publicDir), iceServers, publicDir)
await Deno.writeTextFile(path.join(out, 'src/hints.json'), JSON.stringify(hints))

// Blob storage is R2 here, one bucket per app, and the image service a layer above it.
const blobVars: Record<string, string> = blobs ? {
  BLOB_URL: images ? '/img/insecure/plain/s3://mecha-objects/' : '/blobs/mecha-objects/',
  ...(images?.sourceBucket ? { IMAGE_SOURCE_BUCKET: images.sourceBucket } : {}),
} : {}
async function assetlinksApkKeyHashes(publicDir: string): Promise<string> {
  let raw: string
  try {
    raw = await Deno.readTextFile(path.join(publicDir, '.well-known/assetlinks.json'))
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return ''
    throw e
  }
  const statements = JSON.parse(raw) as Array<{
    relation?: unknown
    target?: { namespace?: unknown; sha256_cert_fingerprints?: unknown }
  }>
  if (!Array.isArray(statements)) return ''
  const hashes = new Set<string>()
  for (const stmt of statements) {
    if (stmt?.target?.namespace !== 'android_app') continue
    if (!Array.isArray(stmt.relation) || !stmt.relation.includes('delegate_permission/common.get_login_creds')) continue
    if (!Array.isArray(stmt.target.sha256_cert_fingerprints)) continue
    for (const fp of stmt.target.sha256_cert_fingerprints) {
      if (typeof fp !== 'string') continue
      const hex = fp.replaceAll(':', '').trim()
      if (!/^[0-9a-fA-F]{64}$/.test(hex)) fail(`assetlinks.json sha256_cert_fingerprints entry ${JSON.stringify(fp)} is not 32 hex bytes`)
      const bytes = new Uint8Array(32)
      for (let i = 0; i < 32; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
      const b64url = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
      hashes.add(`android:apk-key-hash:${b64url}`)
    }
  }
  return [...hashes].join(',')
}

if (admin) await writeEdgeAdmin(publicDir, admin.flags)

const androidApkKeyHashes = Deno.env.get('ANDROID_APK_KEY_HASHES') ?? await assetlinksApkKeyHashes(publicDir)
const nativeSchemes = Deno.env.get('NATIVE_SCHEMES') ?? ((shell.native || androidApkKeyHashes !== '') && shell.app ? shell.app : '')
const authOrigin = domain ? `https://${domain}` : undefined
const identity = identityOf(deployment, Deno.env.toObject())
const baseAuthVars = signInVars(signIn, identity, (name) => Deno.env.get(name))
// The object expands its section's broker from its own environment, as the
// auth service does: the release hands it what the broker references.
const brokerVars = Object.fromEntries(references(String((deployment.section.identity as { broker?: string } | undefined)?.broker ?? ''))
  .flatMap(({ name }) => { const v = Deno.env.get(name); return v === undefined ? [] : [[name, v]] }))
// Registration asks each provider's issuer as the auth service will: the
// broker in the place of those it brokers (register.ts, as k8s's and gcp's).
async function registered(): Promise<Record<string, string>> {
  const named = { ...baseAuthVars, OIDC_PROVIDERS: (identity?.providers ?? []).join(',') }
  const { OIDC_PROVIDERS: _, ...vars } = await registerClients(identity?.broker ? brokeredSettings(named, identity.broker) : named, authOrigin, fetch, await readAppBrand(app, authOrigin ?? null))
  return vars
}
const authVars: Record<string, string> = {
  ...brokerVars,
  ...(noRegister ? baseAuthVars : await registered()),
  ...recoveryVars((name) => Deno.env.get(name)),
  ...(androidApkKeyHashes ? { ANDROID_APK_KEY_HASHES: androidApkKeyHashes } : {}),
  ...(nativeSchemes ? { NATIVE_SCHEMES: nativeSchemes } : {}),
}
const workerVars: Record<string, string> = {
  ...blobVars,
  ...authVars,
  ...(domain ? { ORIGIN: `https://${domain}` } : {}),
  PRONTO_DEPLOYMENT: deployment.name,
}
const blobBindings = blobs ? {
  r2_buckets: [{ binding: 'BLOB_OBJECTS', bucket_name: `${name}-mecha-objects` }],
  vars: blobVars,
  ...(images ? { images: { binding: 'IMAGES' } } : {}),
} : {}
// The app's own files ride with its release, after addressing: they are already
// named by their content.
if (assets) {
  const count = await writeSeedAssets(publicDir, JSON.parse(await Deno.readTextFile(path.join(app, assets.manifest))), assets.origin)
  await Deno.writeTextFile(path.join(publicDir, '_headers'), '\n' + ASSET_CACHE_RULE, { append: true })
  console.error(`edge: ${count} seed assets`)
}
// What the publish puts in blob storage, outside what the release serves.
if (seedBlobs) {
  if (!clustered) fail('seedBlobs names objects for a cluster, and this app has no migration')
  const count = await seedBlobFiles(path.join(app, seedBlobs.dir), path.join(out, 'seed-blobs'))
  console.error(`edge: ${count} seed blobs`)
}

// A realm's document, served at its own address ([[edge-templates.ts]]).
const realmDocuments = realmDocumentsOf(shell)
const subdomainRealms = subdomainRealmsOf(shell)
const subdomainArgs = Object.keys(subdomainRealms).length ? `, ${JSON.stringify(subdomainRealms)}` : ''
const customDomains = domain ? [domain, ...subdomains.map((sub) => `${sub}.${domain}`)].map((pattern) => ({ pattern, custom_domain: true })) : undefined
// What a publish refuses and the local stack accepts (publish-edge.ts).
await Deno.writeTextFile(path.join(out, 'refusals.json'), JSON.stringify(await clusterRefusals(path.join(app, '.pronto/cluster.json'))))
if (!clustered) {
  const worker = path.relative(path.join(out, 'src'), path.join(here, 'edge-static.ts')).replaceAll('\\', '/')
  const staticWorker = worker.startsWith('.') ? worker : `./${worker}`
  const imageWorker = path.relative(path.join(out, 'src'), path.join(here, 'edge-images.ts')).replaceAll('\\', '/')
  const fragment = path.relative(path.join(out, 'src'), path.join(omnishell, 'interpreter/fragment.js')).replaceAll('\\', '/')
  await Deno.writeTextFile(path.join(out, 'src/index.ts'), blobs
    ? `import { staticWorker as serveStatic } from '${staticWorker}'\nconst staticWorker = serveStatic(${JSON.stringify(realmDocuments)}${subdomainArgs})\nimport { edgeImage } from '${imageWorker.startsWith('.') ? imageWorker : `./${imageWorker}`}'\nimport { IMAGE_WIDTHS } from '${fragment.startsWith('.') ? fragment : `./${fragment}`}'\nexport default { async fetch(req, env, ctx) { return await edgeImage(req, env, caches.default, ctx, IMAGE_WIDTHS) ?? staticWorker.fetch(req, env) } }\n`
    : `import { staticWorker } from '${staticWorker}'\nexport default staticWorker(${JSON.stringify(realmDocuments)}${subdomainArgs})\n`)
  await Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({
    name, main: 'src/index.ts', compatibility_date: PRONTO_RUNTIME_CLOUDFLARE_WORKER_COMPATIBILITY_DATE,
    assets: { directory: './public', binding: 'ASSETS', run_worker_first: await edgeRoutingRules(publicDir), html_handling: 'drop-trailing-slash', not_found_handling: 'none' },
    observability: { enabled: true },
    ...blobBindings,
    ...(customDomains ? { routes: customDomains } : { workers_dev: true }),
  }, null, 2) + '\n')
  await writePublicManifest(out)
  console.error(`edge: ${out}`)
  Deno.exit(0)
}

// PGlite for workerd. Bake reads the project's compose from its .bayt/, and a
// local export adds to its destination, which is fresh here.
const pglite = path.join(out, 'pglite')
const workerd = path.join(mecha, 'packages/pglite-workerd')
await run('docker', ['buildx', 'bake', `--allow=fs.read=${workerd}`, `--allow=fs.write=${out}`, '-f', 'compose.yaml', '--set', `pull.output=type=local,dest=${pglite}`, 'pull'], path.join(workerd, '.bayt'))
await Deno.remove(path.join(pglite, '.bayt'), { recursive: true }).catch((e) => { if (!(e instanceof Deno.errors.NotFound)) throw e })
const reader = compute ? await writeEdgeReader(out, mecha, compute.definitions, name) : undefined
if (compute) {
  compute.deployments.push('compute/reader/wrangler.jsonc')
  await Deno.writeTextFile(path.join(out, 'src/compute.json'), JSON.stringify({ ...compute, reader }))
}

// The cluster's pgroll set: what carries a database forward, a fresh
// directory's and an archive's alike (pgdata.ts), and a kept one's at publish.
const pgroll = path.join(out, 'pgroll.json')
const pgrollOut = await new Deno.Command('cue', { args: ['export', '.', '-e', 'cluster.state.pgroll', '--out', 'json'], cwd: app, stdout: 'piped', stderr: 'inherit' }).output()
if (!pgrollOut.success) fail(`cue export of cluster.state.pgroll exited ${pgrollOut.code}`)
await Deno.writeFile(pgroll, pgrollOut.stdout)
const cluster = path.join(mecha, 'packages/mecha-browser')
// The cluster uses its Deno pins, independently of the surrounding npm workspace.
await run(Deno.execPath(), [
  'run', '-A', '--no-config', '--import-map', path.join(cluster, 'cluster.deno.json'), '--lock', path.join(cluster, 'deno.lock'), '--frozen',
  path.join(here, 'pgdata.ts'), app, '--mecha', mecha, '--out', path.join(out, 'pgdata'), '--pgroll', pgroll, '--pglite', pglite, '--deployment', deployment.name,
  ...(flags['--derived'] ? ['--derived', path.resolve(flags['--derived'])] : []),
  ...(flags['--from'] ? ['--from', path.resolve(flags['--from'])] : []),
], undefined, { DENO_NO_PACKAGE_JSON: '1' })

// What a publish hands a directory the object kept: the scripts a directory
// is built from (edge-scripts.ts), in the order it applies them.
const release = await releaseScripts(app, mecha, shell.migrations, JSON.parse(new TextDecoder().decode(pgrollOut.stdout)), await clusterSteps(path.join(app, '.pronto/cluster.json')), hasFlags)
await Deno.writeTextFile(path.join(out, 'migrations.json'), JSON.stringify(release.scripts))

// The app's machines and functions: the migration declared each over an engine
// this tier supplies (mecha-edge's machines.ts), so the object is handed the
// same modules PostgreSQL would run in plv8 (edge-machines.ts, edge-functions.ts). And what owes a
// tick — its cron schedules, its reducers that arm a deadline; a plv8
// machine's timers never run here — for the clock outside the object below.
const stateOut = await new Deno.Command('cue', {
  args: ['export', '.', '-e', EDGE_STATE_CUE, '--out', 'json'],
  cwd: app, stdout: 'piped', stderr: 'inherit',
}).output()
if (!stateOut.success) fail('cue export of the machines and schedules failed')
const { reducers, functions, crons } = JSON.parse(new TextDecoder().decode(stateOut.stdout)) as { reducers: Reducers; functions: Functions; crons: string[] }
if (Object.keys(reducers).length) await Deno.writeTextFile(path.join(out, 'src/machines.js'), await renderMachines(name, app, omnishell, reducers))
if (Object.keys(functions).length) await Deno.writeTextFile(path.join(out, 'src/functions.js'), await renderFunctions(name, app, omnishell, functions))
const withEffects = await hasEffects(app)
if (withEffects) {
  // The dispatcher is named after the script that holds the object.
  dispatcherName(flags['--ssr-origin'] ? databaseScript(name, databaseMode) : name)
  const { effects, declarations } = await renderEffects(name, app, mecha, out)
  await Deno.writeTextFile(path.join(out, 'src/effects.js'), effects)
  await Deno.writeTextFile(path.join(out, 'src/effect-declarations.js'), declarations)
}

// The object's clock is the ticker's own sweep (mecha-edge's clock.ts), whose
// cron reader croner reaches wrangler's bundler through node_modules beside
// the ticker, installed from its lock; the auth routes (services/auth/core.ts)
// reach the pinned WebAuthn server through node_modules beside auth.
await run(Deno.execPath(), ['install', '--frozen'], path.join(mecha, 'services/ticker'))
await run(Deno.execPath(), ['install', '--frozen'], path.join(mecha, 'services/auth'))
await run(Deno.execPath(), ['install', '--frozen', '--node-modules-dir=auto'], path.join(mecha, 'packages/mecha-edge'), { DENO_NO_PACKAGE_JSON: '1' })
await run(Deno.execPath(), ['install', '--frozen', '--config', path.join(mecha, 'services/airlock/deno.json')], path.join(mecha, 'services/airlock'))
// The clock outside the object: a Cron Trigger poking hourly where anything
// can owe a tick, so the free plan pays a day of object wakes for an alarm
// the platform lost rather than a minute's; the alarm is the exact one.
const workerHatches = hatches.filter(isWorkerHatch)
const armed = Object.values(reducers).some((h) => timed(h.reducer as MechaReducerMachine))
const pokes = !!compute || clock !== 'disabled' && (crons.length > 0 || armed || withEffects || workerHatches.length > 0)
const POKE_CRON = '0 * * * *'

const rel = (p: string) => {
  const r = path.relative(out, p).replaceAll('\\', '/')
  return r.startsWith('.') ? r : `./${r}`
}
if (raster) await writeEdgeRaster(out, omnishell, raster)
const containerHatches = await writeEdgeContainerHatches(out, app, hatches)
const containers = [
  ...(raster ? [{ class_name: 'Raster', image: './Dockerfile.raster', image_build_context: './raster', instance_type: 'standard-1', max_instances: 1 }] : []),
  ...containerHatches.map(h => ({
    class_name: h.className,
    image: h.image,
    image_build_context: h.imageBuildContext,
    ...(Object.keys(h.imageVars).length ? { image_vars: h.imageVars } : {}),
    instance_type: h.instanceType,
    max_instances: 1,
  })),
]
if (admin) await Deno.writeTextFile(path.join(out, 'src/admin.json'), JSON.stringify(admin))
if (recovery) await Deno.writeTextFile(path.join(out, 'src/recovery.json'), JSON.stringify(recovery))
const eventsCode = eventsRelease(eventsOf, entrySpecifier(out, path.join(here, 'edge-events.ts')), entrySpecifier(out, path.join(mecha, 'services/lake/event.ts')))
await Deno.writeTextFile(path.join(out, 'src/index.ts'), clusterEntry({
  out, name, mecha, omnishell, app, blobs, eventsCode, admin: admin ?? undefined, recovery: recovery ?? undefined, compute, reader, hatches, containerHatches, raster, clock, shell, drains, realmDocuments, subdomainArgs, iceServers,
  flags: hasFlags, machines: Object.keys(reducers).length > 0, functions: Object.keys(functions).length > 0, effects: withEffects,
}))
await Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({
  name,
  main: 'src/index.ts',
  compatibility_date: PRONTO_RUNTIME_CLOUDFLARE_WORKER_COMPATIBILITY_DATE,
  // The object's airlock runs Graphile Worker, which needs Node's built-ins.
  compatibility_flags: ['nodejs_compat'],
  ...(compute || admin ? { services: [...(admin ? [{ binding: queries!.binding, service: queries!.service }] : []), ...(compute?.services ?? [])] } : {}),
  // run_worker_first routes /* to the Worker so immutable assets attach
  // Cache-Control: public, max-age=31536000, immutable strictly on 200 responses,
  // while 404 responses are served with Cache-Control: no-store.
  assets: { directory: './public', binding: 'ASSETS', run_worker_first: await edgeRoutingRules(publicDir), html_handling: 'drop-trailing-slash' },
  durable_objects: { bindings: [{ name: 'CLUSTER', class_name: 'Cluster' }, ...(raster ? [{ name: 'RASTER', class_name: 'Raster' }] : []), ...containerHatches.map(h => ({ name: h.binding, class_name: h.className })), ...(compute ? [{ name: 'COMPUTE_COORDINATOR', class_name: 'ComputeCoordinator' }, reader] : [])] },
  ...(shell.ai ? { ai: { binding: 'AI' } } : {}),
  version_metadata: { binding: 'CF_VERSION_METADATA' },
  ...(workerHatches.some(h => h.edge.email) ? { send_email: workerHatches.flatMap(h => h.edge.email ? [{name: h.edge.email.name, allowed_destination_addresses: h.edge.email.recipients}] : []) } : {}),
  exports: { Cluster: { type: 'durable-object', storage: 'sqlite' }, ...(raster ? { Raster: { type: 'durable-object', storage: 'sqlite' } } : {}), ...Object.fromEntries(containerHatches.map(h => [h.className, { type: 'durable-object', storage: 'sqlite' }])), ...(compute ? { ComputeCoordinator: { type: 'durable-object', storage: 'sqlite' } } : {}) },
  ...(containers.length ? { containers } : {}),
  observability: { enabled: true },
  ...blobBindings,
  ...eventsCode.wrangler,
  // A handler's sink.origin: the release's domain, never the host a request came by.
  ...(Object.keys(workerVars).length ? { vars: workerVars } : {}),
  ...(pokes ? { triggers: { crons: [POKE_CRON] } } : {}),
  ...(customDomains ? { routes: customDomains } : { workers_dev: true }),
  rules: [
    { type: 'CompiledWasm', globs: ['**/*.wasm'], fallthrough: false },
    { type: 'Data', globs: ['**/*.data', '**/*.tgz'], fallthrough: false },
  ],
  // mecha's sources import these by bare name.
  alias: {
    '@electric-sql/pglite': './pglite/index.js',
    '@electric-sql/pglite/basefs': './pglite/fs/base.js',
    '@mecha/postgrest-js': rel(path.join(mecha, 'packages/postgrest-js/src/index.ts')),
    typescript: rel(path.join(mecha, 'packages/mecha-edge/src/typescript-absent.js')),
  },
}, null, 2) + '\n')
if (flags['--ssr-origin']) {
  const origin = new URL(flags['--ssr-origin'])
  const mise = Deno.env.get('SAYT_MISE_BIN') ?? fail('SAYT_MISE_BIN is required to install the renderer with its pinned Node')
  await run(mise, ['exec', '--', 'npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund'], path.join(omnishell, 'server/worker'))
  await writeEdgeSsr(out, omnishell, mecha, name, origin.origin, drains, databaseMode, clock)
}
// Written last: the queue's producer is whichever script holds the object.
if (withEffects) {
  const airlock = await writeEdgeDispatcher(out, mecha, app, deployment)
  console.error(`edge: dispatcher ${airlock.queue}`)
}
await writePublicManifest(out)
console.error(`edge: ${out}`)
