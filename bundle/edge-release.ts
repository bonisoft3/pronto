import * as path from 'node:path'
import { pathToFileURL } from 'node:url'

export const publicManifest = 'public-manifest.json'
const manifestName = 'release-manifest.json'
const digest = async (bytes: Uint8Array) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new Uint8Array(bytes)))].map(n => n.toString(16).padStart(2, '0')).join('')

/** Inventory the entire tree, including unadvertised retained assets and headers. */
export async function inventory(root: string, exclude: string | string[] = ''): Promise<Record<string, string>> {
  const files: Record<string, string> = {}
  async function visit(relative: string) {
    for await (const entry of Deno.readDir(path.join(root, relative))) {
      const name = path.posix.join(relative, entry.name)
      if ((Array.isArray(exclude) ? exclude : [exclude]).includes(name)) continue
      if (entry.isDirectory) await visit(name)
      else {
        if (!entry.isFile) throw new Error(`release contains a non-file: ${name}`)
        const hash = await digest(await Deno.readFile(path.join(root, name)))
        if (entry.name.startsWith('_immutable-') && /^_immutable-([a-f0-9]{64})-/.exec(entry.name)?.[1] !== hash) throw new Error(`asset identity mismatch: ${name}`)
        files[name] = hash
      }
    }
  }
  await visit('')
  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)))
}

export async function writePublicManifest(root: string) {
  const files = await inventory(path.join(root, 'public'))
  await Deno.writeTextFile(path.join(root, publicManifest), JSON.stringify({ version: 1, files }, null, 2) + '\n')
}

async function compare(root: string, filename: string, tree: string, exclude: string | string[] = '') {
  const manifest = JSON.parse(await Deno.readTextFile(path.join(root, filename)))
  if (manifest.version !== 1 || JSON.stringify(manifest.files) !== JSON.stringify(await inventory(tree, exclude))) throw new Error(`release manifest mismatch: ${root}/${filename}`)
  return manifest
}
export const verifyPublicManifest = (root: string) => compare(root, publicManifest, path.join(root, 'public'))
export const verifyArchive = (root: string) => compare(root, manifestName, root, [manifestName, '.wrangler'])
export async function recordDeployment(root: string, worker: string, version: string) {
  await verifyArchive(root)
  await Deno.writeTextFile(root + '.deployment.json', JSON.stringify({ worker, version, manifest: await digest(await Deno.readFile(path.join(root, manifestName))) }, null, 2) + '\n')
}
export async function requireDeploymentArchive(root: string, worker: string, version: string | null) {
  await verifyArchive(root)
  const receipt = JSON.parse(await Deno.readTextFile(root + '.deployment.json'))
  if (!version || receipt.worker !== worker || receipt.version !== version || receipt.manifest !== await digest(await Deno.readFile(path.join(root, manifestName)))) throw new Error('previous archive does not match the active Worker deployment')
}
async function seal(root: string, metadata: Record<string, unknown>) {
  await Deno.writeTextFile(path.join(root, manifestName), JSON.stringify({ version: 1, ...metadata, files: await inventory(root, [manifestName, '.wrangler']) }, null, 2) + '\n')
}
async function copyTree(from: string, to: string, exclude: string[] = []) {
  await Deno.mkdir(to, { recursive: true })
  for await (const entry of Deno.readDir(from)) {
    if (exclude.includes(entry.name)) continue
    if (entry.isDirectory) await copyTree(path.join(from, entry.name), path.join(to, entry.name))
    else if (entry.isFile) await Deno.copyFile(path.join(from, entry.name), path.join(to, entry.name))
    else throw new Error(`release contains a non-file: ${entry.name}`)
  }
}
function separate(a: string, b: string) {
  for (const relative of [path.relative(a, b), path.relative(b, a)]) {
    if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) throw new Error('release directories must be separate')
  }
}

function containerPath(root: string, target: string, nextRoot: string) {
  const resolved = path.resolve(root, target)
  const rel = path.relative(root, resolved)
  const inside = Boolean(rel) && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)
  return { inside, resolved, rel, rebased: (path.relative(nextRoot, resolved) || '.').replaceAll('\\', '/') }
}

/** Wrangler's dry-run bundles close over source dependencies; no secrets or database state are archived. */
export async function archiveRelease(source: string, destination: string, bundle: (config: string, out: string) => Promise<void>) {
  separate(source, destination)
  await verifyPublicManifest(source)
  await Deno.mkdir(destination)
  await copyTree(path.join(source, 'public'), path.join(destination, 'public'))
  const copied = new Set<string>()
  const configs = ['wrangler.jsonc', 'renderer.jsonc', 'database.jsonc']
  for (const name of configs) {
    let text: string
    try { text = await Deno.readTextFile(path.join(source, name)) }
    catch (error) { if (error instanceof Deno.errors.NotFound && name !== 'wrangler.jsonc') continue; throw error }
    const config = JSON.parse(text)
    for (const c of config.containers ?? []) {
      if (typeof c?.image === 'string' && (c.image.startsWith('.') || c.image.startsWith('/') || !c.image.includes(':'))) {
        const ctx = containerPath(source, c.image, destination)
        if (!ctx.inside) throw new Error(`release container path escapes source: ${c.image}`)
        if (!copied.has(`f:${ctx.rel}`)) {
          const target = path.join(destination, ctx.rel)
          await Deno.mkdir(path.dirname(target), { recursive: true })
          await Deno.copyFile(ctx.resolved, target)
          copied.add(`f:${ctx.rel}`)
        }
      }
      if (typeof c?.image_build_context === 'string') {
        const ctx = containerPath(source, c.image_build_context, destination)
        if (!ctx.inside) {
          c.image_build_context = ctx.rebased
        } else if (!copied.has(`d:${ctx.rel}`)) {
          await copyTree(ctx.resolved, path.join(destination, ctx.rel))
          copied.add(`d:${ctx.rel}`)
        }
      }
    }
    const directory = path.join(destination, 'compiled', name.replace('.jsonc', ''))
    await Deno.mkdir(directory, { recursive: true })
    await bundle(path.join(source, name), directory)
    const main = path.basename(config.main).replace(/\.[^.]+$/, '.js')
    await Deno.stat(path.join(directory, main))
    config.main = path.relative(destination, path.join(directory, main))
    const prefix = path.relative(destination, directory).replaceAll('\\', '/')
    config.base_dir = prefix
    config.rules = [
      { type: 'ESModule', globs: ['**/*.js', '**/*.mjs'], fallthrough: false },
      { type: 'CompiledWasm', globs: ['**/*.wasm'], fallthrough: false },
      { type: 'Data', globs: ['**/*.data', '**/*.tgz', '**/*.bin'], fallthrough: false },
      { type: 'Text', globs: ['**/*.txt'], fallthrough: false },
    ]
    delete config.alias
    delete config.dev
    config.no_bundle = true
    config.find_additional_modules = true
    if (config.assets) config.assets.directory = './public'
    await Deno.writeTextFile(path.join(destination, name), JSON.stringify(config, null, 2) + '\n')
  }
  await writePublicManifest(destination)
  await seal(destination, { kind: 'cloudflare-entry', sourcePublic: await digest(new TextEncoder().encode(JSON.stringify(await verifyPublicManifest(source)))) })
}

/** Prepare a new entry deployment, not a provider version rollback that loses newer assets. */
export async function prepareRollback(previous: string, candidate: string, destination: string) {
  separate(previous, destination); separate(candidate, destination)
  const before = await verifyArchive(previous), after = await verifyArchive(candidate)
  const oldConfig = JSON.parse(await Deno.readTextFile(path.join(previous, 'wrangler.jsonc')))
  const newConfig = JSON.parse(await Deno.readTextFile(path.join(candidate, 'wrangler.jsonc')))
  if (oldConfig.name !== newConfig.name) throw new Error('rollback Worker names differ')
  const cluster = (config: any) => config.durable_objects?.bindings?.find((b: any) => b.name === 'CLUSTER')
  if (JSON.stringify(cluster(oldConfig)) !== JSON.stringify(cluster(newConfig))) throw new Error('rollback changes Cluster identity')
  await Deno.mkdir(destination)
  await copyTree(previous, destination, ['.wrangler'])
  for (const name of Object.keys(after.files)) {
    if (!name.startsWith('public/') || !path.basename(name).startsWith('_immutable-')) continue
    await Deno.mkdir(path.dirname(path.join(destination, name)), { recursive: true })
    await Deno.copyFile(path.join(candidate, name), path.join(destination, name))
  }
  const entry = before.entry ?? oldConfig.main
  if (typeof entry !== 'string' || !before.files[entry] || !entry.startsWith('compiled/')) throw new Error('rollback entry is not an archived bundle')
  const moduleRoot = path.join(destination, oldConfig.base_dir)
  const relativeEntry = path.relative(moduleRoot, path.join(destination, entry)).replaceAll('\\', '/')
  await Deno.copyFile(new URL('./edge-retained-assets.js', import.meta.url), path.join(moduleRoot, 'retained-assets.js'))
  await Deno.writeTextFile(path.join(moduleRoot, 'rollback-entry.js'), `import previous from './${relativeEntry}';\nimport { retainedAssetWorker } from './retained-assets.js';\nexport * from './${relativeEntry}';\nexport default retainedAssetWorker(previous);\n`)
  oldConfig.main = path.relative(destination, path.join(moduleRoot, 'rollback-entry.js')).replaceAll('\\', '/')
  const modules = oldConfig.rules.find((rule: any) => rule.type === 'ESModule').globs
  if (!modules.includes('retained-assets.js')) modules.push('retained-assets.js')
  for (const c of oldConfig.containers ?? []) {
    if (typeof c?.image_build_context !== 'string') continue
    const ctx = containerPath(previous, c.image_build_context, destination)
    if (!ctx.inside) c.image_build_context = ctx.rebased
  }
  await Deno.writeTextFile(path.join(destination, 'wrangler.jsonc'), JSON.stringify(oldConfig, null, 2) + '\n')
  await writePublicManifest(destination)
  await seal(destination, { kind: 'cloudflare-entry-retained', entry, previous: await digest(new TextEncoder().encode(JSON.stringify(before))), candidate: await digest(new TextEncoder().encode(JSON.stringify(after))) })
}

if (import.meta.main) {
  const [operation, source, target, ...rest] = Deno.args
  if (operation === 'archive' && source && target && rest[0] === '--mecha' && rest[1] && rest.length === 2) {
    const { wranglerTools } = await import(pathToFileURL(path.resolve(rest[1], 'packages/pglite-workerd/wrangler-tools.ts')).href)
    const { wrangler, env } = await wranglerTools()
    await archiveRelease(path.resolve(source), path.resolve(target), async (config, out) => {
      const result = await new Deno.Command(wrangler, { args: ['deploy', '--dry-run', '--config', config, '--outdir', out], env, stdout: 'inherit', stderr: 'inherit' }).output()
      if (!result.success) throw new Error(`Wrangler archive failed: ${config}`)
    })
  } else if (operation === 'pair' && source && target && rest.length === 1) {
    const root = path.resolve(rest[0])
    await Deno.mkdir(root)
    await prepareRollback(path.resolve(source), path.resolve(target), path.join(root, 'rollback'))
    await prepareRollback(path.resolve(target), path.resolve(source), path.join(root, 'forward'))
  } else if (operation === 'verify' && source && !target) {
    await verifyArchive(path.resolve(source))
  } else throw new Error('usage: edge-release.ts archive <built-release> <new-archive> --mecha <root> | pair <previous-archive> <candidate-archive> <new-pair-directory> | verify <archive>')
}
