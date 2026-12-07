import assert from 'node:assert/strict'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { writeEdgeSsr } from './edge-ssr.ts'
import { edgeImage } from './edge-images.ts'
import { faviconFallback, originAssets } from './edge-templates.ts'

const policy = "script-src 'self'; frame-ancestors 'none'"

async function securityHeaders(out: string) {
  await Deno.writeTextFile(path.join(out, 'public/_headers'), `/\n  Content-Security-Policy: ${policy}\n`)
}

type Config = { durable_objects: { bindings: { name: string; script_name?: string }[] } }

Deno.test('snapshot completion drains an already-started read', async () => {
  const path = new URL('../../../libraries/mecha/packages/mecha-edge/src/public-snapshot.ts', import.meta.url)
  const source = (await Deno.readTextFile(path)).replace(
    "import { clearMetadataCache, metadataCache, readRest, readRestBatch, type ReadSchema } from '@mecha/postgrest-js'",
    `type ReadSchema = unknown
     const { clearMetadataCache, metadataCache, readRest, readRestBatch } = (globalThis as any).__snapshotDrainTest`,
  )
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  let closed = false
  ;(globalThis as any).__snapshotDrainTest = {
    clearMetadataCache() {}, metadataCache() { return {} },
    async readRest() { started.resolve(); await release.promise; return Response.json([]) },
    readRestBatch() { throw new Error('unexpected batch') },
  }
  try {
    const { publicSnapshot } = await import(`data:application/typescript,${encodeURIComponent(source)}`)
    const db = { async transaction(fn: (tx: unknown) => Promise<unknown>) {
      try { return await fn({ exec: async () => [null, { rows: [{ revision: 'revision' }] }] }) }
      finally { closed = true }
    } }
    let escaped: { read(path: string): Promise<unknown[]> } | undefined
    const done = publicSnapshot(db, 'directory', async (snapshot: typeof escaped) => {
      escaped = snapshot
      void snapshot!.read('/item')
      await started.promise
    })
    await started.promise
    await new Promise(resolve => setTimeout(resolve, 0))
    assert.equal(closed, false)
    assert.throws(() => escaped!.read('/late'), /snapshot is closed/)
    release.resolve()
    await done
    assert.equal(closed, true)
  } finally { delete (globalThis as any).__snapshotDrainTest }
})

Deno.test('SSR keeps the private compute service binding on the database Worker in both modes', async () => {
  const out = await Deno.makeTempDir()
  const omnishell = fileURLToPath(new URL('../../omnishell/', import.meta.url))
  const mecha = fileURLToPath(new URL('../../../libraries/mecha/', import.meta.url))
  const compute = { definitions: [{ name: 'total', version: 'v1', reads: ['source'], to: ['sink'] }], services: [{ binding: 'COMPUTE', service: 'app-compute-version' }], reader: { name: 'COMPUTE_READER', class_name: 'ComputeReader', script_name: 'app-reader-version' } }
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await Deno.mkdir(path.join(out, 'public/shell'), { recursive: true })
    await Deno.writeTextFile(path.join(out, 'public/shell/shell.json'), JSON.stringify({ routes: [], tables: [], schema: {} }))
    await Deno.writeTextFile(path.join(out, 'src/compute.json'), JSON.stringify(compute))
    await Deno.writeTextFile(path.join(out, 'src/effects.js'), 'export default {}')
    await securityHeaders(out)
    for (const mode of ['existing', 'separate'] as const) {
      await Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({ assets: { directory: './public' }, services: compute.services }))
      await writeEdgeSsr(out, omnishell, mecha, 'app', 'https://app.example', [], mode)
      const source = await Deno.readTextFile(path.join(out, 'src/database.ts'))
      assert.match(source, /import effects, \{ bridges \} from '.\/effect-declarations.js'/)
      assert.match(source, /edgeObject\(\{[\s\S]*?effects, bridges,/)
      assert.match(source, /compute: \{ computations:.*"total".*machine: computeMachines\.compute_batch/)
      const entry = JSON.parse(await Deno.readTextFile(path.join(out, 'wrangler.jsonc')))
      if (mode === 'separate') {
        assert.equal(entry.services, undefined)
        assert.deepEqual(JSON.parse(await Deno.readTextFile(path.join(out, 'database.jsonc'))).services, compute.services)
      } else assert.deepEqual(entry.services, compute.services)
      const database = mode === 'separate' ? JSON.parse(await Deno.readTextFile(path.join(out, 'database.jsonc'))) : entry
      assert.ok(database.durable_objects.bindings.some((b: { name: string }) => b.name === 'COMPUTE_COORDINATOR'))
      assert.deepEqual(database.exports.ComputeCoordinator, { type: 'durable-object', storage: 'sqlite' })
      assert.ok(database.durable_objects.bindings.some((b: { name: string }) => b.name === 'COMPUTE_READER'))
      assert.deepEqual(database.durable_objects.bindings.find((b: { name: string }) => b.name === 'COMPUTE_READER'), compute.reader)
      assert.match(source, /physicalSnapshots: true/)
      assert.doesNotMatch(source, /export const ComputeReader/)
      if (mode === 'existing') assert.match(await Deno.readTextFile(path.join(out, 'src/index.ts')), /export \{ Cluster, ComputeCoordinator \}/)
      assert.match(source, /export class ComputeCoordinator extends computeCoordinator\(undefined, \[\], "app-compute-version"\)/)
      if (mode === 'separate') assert.ok(!entry.durable_objects.bindings.some((b: { name: string }) => b.name === 'COMPUTE_COORDINATOR'))
    }
  } finally { await Deno.remove(out, { recursive: true }) }
})

Deno.test('SSR database generation preserves the clock policy in both database modes', async () => {
  const out = await Deno.makeTempDir()
  const omnishell = fileURLToPath(new URL('../../omnishell/', import.meta.url))
  const mecha = fileURLToPath(new URL('../../../libraries/mecha/', import.meta.url))
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await Deno.mkdir(path.join(out, 'public/shell'), { recursive: true })
    await Deno.writeTextFile(path.join(out, 'public/shell/shell.json'), JSON.stringify({ routes: [], tables: [], schema: {} }))
    await securityHeaders(out)
    for (const mode of ['existing', 'separate'] as const) {
      for (const clock of ['ticker', 'disabled'] as const) {
        await Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({ assets: { directory: './public' } }))
        await writeEdgeSsr(out, omnishell, mecha, 'app', 'https://app.example', [], mode, clock)
        const source = await Deno.readTextFile(path.join(out, 'src/database.ts'))
        const options = source.slice(source.indexOf('const Base = edgeObject('), source.indexOf('export class Cluster'))
        const captured = new Function('edgeObject', 'pgliteWasm', 'initdbWasm', 'pgliteData', 'icu', 'config', options + '\nreturn Base')(Object, null, null, null, null, null)
        assert.equal(captured.clock, clock)
      }
    }
  } finally { await Deno.remove(out, { recursive: true }) }
})

Deno.test('an SSR Worker serves a realm document at its own address, as the static Worker does', async () => {
  const out = await Deno.makeTempDir()
  const omnishell = fileURLToPath(new URL('../../omnishell/', import.meta.url))
  const mecha = fileURLToPath(new URL('../../../libraries/mecha/', import.meta.url))
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await Deno.mkdir(path.join(out, 'public/shell'), { recursive: true })
    await Deno.writeTextFile(path.join(out, 'public/shell/shell.json'), JSON.stringify({ routes: [], tables: [], schema: {}, units: {
      map: { isolation: 'realm', src: 'shell/units/map/frame.html' },
      geocoder: { isolation: 'agent', src: 'shell/units/geocoder/unit.js' },
    } }))
    await securityHeaders(out)
    await Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({ assets: { directory: './public' } }))
    await writeEdgeSsr(out, omnishell, mecha, 'app', 'https://app.example', [])
    assert.match(await Deno.readTextFile(path.join(out, 'src/index.ts')), /originAssets\(env\.ASSETS, \["\/shell\/units\/map\/frame\.html"\]\)/)
  } finally { await Deno.remove(out, { recursive: true }) }
})

Deno.test('installed edge helpers load the supplied runtime without a monorepo sibling', async () => {
  const tmp = await Deno.makeTempDir({ prefix: 'edge installed ' })
  try {
    const bundle = path.join(tmp, 'pronto/bundle'), runtime = path.join(tmp, 'selected runtime'), out = path.join(tmp, 'release')
    for (const dir of [bundle, path.join(runtime, 'server'), path.join(runtime, 'interpreter'), path.join(out, 'src'), path.join(out, 'public/shell')]) await Deno.mkdir(dir, { recursive: true })
    for (const file of ['edge-ssr.ts', 'edge-hints.ts', 'edge-scripts.ts', 'edge-addresses.ts', 'edge-templates.ts', 'edge-events.ts', 'cloudflare-runtime.ts']) await Deno.copyFile(new URL(file, import.meta.url), path.join(bundle, file))
    await Deno.copyFile(new URL('../migration-sql.ts', import.meta.url), path.join(tmp, 'pronto/migration-sql.ts'))
    await Deno.mkdir(path.join(tmp, 'pronto/events'))
    await Deno.copyFile(new URL('../events/shape.json', import.meta.url), path.join(tmp, 'pronto/events/shape.json'))
    await Deno.copyFile(new URL('../load-shell.ts', import.meta.url), path.join(tmp, 'pronto/load-shell.ts'))
    await Deno.copyFile(new URL('../../omnishell/server/prepare-worker.ts', import.meta.url), path.join(runtime, 'server/prepare-worker.ts'))
    const jessie = await Deno.readTextFile(new URL('../../omnishell/interpreter/jessie.js', import.meta.url))
    await Deno.writeTextFile(path.join(runtime, 'interpreter/jessie.js'), jessie + '\n// selected runtime witness\n')
    await Deno.writeTextFile(path.join(out, 'public/shell/shell.json'), JSON.stringify({ routes: [], tables: [], schema: {} }))
    await securityHeaders(out)
    await Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({ assets: { directory: './public' } }))
    const installed = await import(pathToFileURL(path.join(bundle, 'edge-ssr.ts')).href)
    await installed.writeEdgeSsr(out, runtime, path.join(tmp, 'mecha'), 'app', 'https://app.example', [])
    const config = JSON.parse(await Deno.readTextFile(path.join(out, 'wrangler.jsonc')))
    assert.deepEqual(config.assets.run_worker_first, ['/*'])
    assert.equal(config.assets.html_handling, 'drop-trailing-slash')
    assert.match(await Deno.readTextFile(path.join(out, 'renderer/jessie-startup.js')), /selected runtime witness/)
    const entry = await Deno.readTextFile(path.join(out, 'src/index.ts'))
    const hintsImport = entry.match(/^import \{ edgeHints \} from '([^']+)'$/m)
    assert.ok(hintsImport)
    // Wrangler resolves filesystem imports literally, unlike Deno's URL loader.
    assert.ok((await Deno.stat(path.resolve(out, 'src', hintsImport[1]))).isFile)
    const probe = path.join(out, 'src/hints-probe.ts'), bundled = path.join(out, 'hints-probe.js')
    await Deno.writeTextFile(probe, hintsImport[0] + '\nexport { edgeHints }\n')
    const result = await new Deno.Command(Deno.execPath(), {
      args: ['bundle', '--no-config', '--no-lock', '--output', bundled, probe],
      stdout: 'piped', stderr: 'piped',
    }).output()
    assert.equal(result.success, true, new TextDecoder().decode(result.stderr))
    const { edgeHints } = await import(pathToFileURL(bundled).href)
    const manifest = { common: [], routes: [], catalogues: { en: '</en.json>; rel=preload' } }
    const links = edgeHints(new Request('https://app.example/'), manifest, (_cfg: unknown, _path: string, _search: string, preferred: string[]) => ({ route: { links: [] }, locale: preferred[0] }), ['en'])
    assert.equal(links, '</en.json>; rel=preload')
  } finally { await Deno.remove(tmp, { recursive: true }) }
})

Deno.test('SSR keeps cron with Cluster and binds an isolated immutable renderer', async () => {
  const out = await Deno.makeTempDir()
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await Deno.mkdir(path.join(out, 'public/shell'), { recursive: true })
    await Deno.writeTextFile(path.join(out, 'public/shell/shell.json'), JSON.stringify({ routes: [], tables: [], schema: {} }))
    await securityHeaders(out)
    const triggers = { crons: ['0 * * * *'] }
    await Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({ assets: {}, triggers, alias: { typescript: './typescript-absent.js' } }))
    await writeEdgeSsr(out, fileURLToPath(new URL('../../omnishell/', import.meta.url)), fileURLToPath(new URL('../../../libraries/mecha/', import.meta.url)), 'app', 'https://app.example', [])
    const config = JSON.parse(await Deno.readTextFile(path.join(out, 'wrangler.jsonc')))
    assert.deepEqual(config.triggers, triggers)
    assert.equal(config.alias.typescript, './typescript-absent.js')
    assert.deepEqual(config.durable_objects.bindings[0], { name: 'CLUSTER', class_name: 'Cluster' })
    assert.match(config.durable_objects.bindings[1].script_name, /^app-renderer-[a-f0-9]{12}$/)
    assert.deepEqual(config.exports, { Cluster: { type: 'durable-object', storage: 'sqlite' } })
    assert.equal(JSON.parse(await Deno.readTextFile(path.join(out, 'renderer.jsonc'))).name, config.durable_objects.bindings[1].script_name)
  } finally { await Deno.remove(out, { recursive: true }) }
})

Deno.test('enabling SSR on an existing app retains its Cluster namespace and persisted storage format', async () => {
  const out = await Deno.makeTempDir()
  const omnishell = fileURLToPath(new URL('../../omnishell/', import.meta.url))
  const mecha = fileURLToPath(new URL('../../../libraries/mecha/', import.meta.url))
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await Deno.mkdir(path.join(out, 'public/shell'), { recursive: true })
    await Deno.writeTextFile(path.join(out, 'public/shell/shell.json'), JSON.stringify({ routes: [], tables: [], schema: {} }))
    const migrations = [{ tag: 'v1', new_sqlite_classes: ['Cluster'] }]
    await securityHeaders(out)
    await Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({ assets: { directory: './public' }, migrations }))
    await writeEdgeSsr(out, omnishell, mecha, 'app', 'https://app.example', [])
    const config = JSON.parse(await Deno.readTextFile(path.join(out, 'wrangler.jsonc')))
    assert.equal(config.name, 'app')
    assert.deepEqual(config.durable_objects.bindings.find((b: { name: string }) => b.name === 'CLUSTER'), { name: 'CLUSTER', class_name: 'Cluster' })
    assert.equal(config.migrations, undefined)
    assert.deepEqual(config.exports, { Cluster: { type: 'durable-object', storage: 'sqlite' } })
    assert.match(await Deno.readTextFile(path.join(out, 'src/index.ts')), /export \{ Cluster \} from '.\/database.ts'/)
    assert.doesNotMatch(await Deno.readTextFile(path.join(out, 'src/database.ts')), /storageFormat/)
    assert.equal(config.alias['@electric-sql/pglite'], './pglite/index.js')
    await assert.rejects(Deno.stat(path.join(out, 'database.jsonc')), Deno.errors.NotFound)

    // Run the emitted boundary with a failing authority; unrelated failures
    // must still escape instead of being mislabeled as a transient outage.
    const source = await Deno.readTextFile(path.join(out, 'src/database.ts'))
    assert.doesNotMatch(source, /worker-roles\.ts|appRenderer/)
    const declaration = source.slice(source.indexOf('export class Cluster'), source.indexOf('export default')).replace('export class', 'class')
    class Loading extends Error {}
    class Capacity extends Error {}
    let failure: Error
    class Authority { readPublic() { return Promise.reject(failure) } }
    const Cluster = new Function('Base', 'DataDirectoryLoading', 'PublicSnapshotCapacity', declaration + '\nreturn Cluster')(Authority, Loading, Capacity)
    const cluster = new Cluster()
    for (const error of [new Loading('the data directory is loading'), new Capacity('public snapshot queue full')]) {
      failure = error
      for (const method of ['GET', 'HEAD']) {
        const response = await cluster.render(new Request('https://app.example/', { method }), null)
        assert.equal(response.status, 503)
        assert.equal(response.headers.get('retry-after'), '1')
        assert.equal(response.headers.get('cache-control'), 'no-store')
        assert.equal(await response.text(), method === 'HEAD' ? '' : error.message)
      }
    }
    failure = new Error('the data directory is loading')
    await assert.rejects(cluster.render(new Request('https://app.example/'), null), error => error === failure)
  } finally { await Deno.remove(out, { recursive: true }) }
})

Deno.test('generated Cluster holds the snapshot through rendering without waiting for body consumption', async () => {
  const out = await Deno.makeTempDir()
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await Deno.mkdir(path.join(out, 'public/shell'), { recursive: true })
    await Deno.writeTextFile(path.join(out, 'public/shell/shell.json'), JSON.stringify({ routes: [], tables: [], schema: {} }))
    await securityHeaders(out)
    await Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({ assets: { directory: './public' } }))
    const omnishell = fileURLToPath(new URL('../../omnishell/', import.meta.url))
    await writeEdgeSsr(out, omnishell, fileURLToPath(new URL('../../../libraries/mecha/', import.meta.url)), 'app', 'https://app.example', [])
    const rendererSource = await Deno.readTextFile(path.join(omnishell, 'server/render-object.ts'))
    await Deno.writeTextFile(path.join(out, 'render-object.ts'), rendererSource.replace(
      "import { DurableObject } from 'cloudflare:workers'",
      'class DurableObject { ctx = {} }',
    ))
    await Deno.copyFile(path.join(omnishell, 'server/render-queue.ts'), path.join(out, 'render-queue.ts'))
    const { renderObject } = await import(pathToFileURL(path.join(out, 'render-object.ts')).href)
    const source = await Deno.readTextFile(path.join(out, 'src/database.ts'))
    const setup = source.slice(source.indexOf('class SnapshotReader'), source.indexOf('const Base = edgeObject('))
    // The renderer batches reads (snapshot-store.js), and a reader that forwarded only read()
    // failed every server render once omnishell called readMany.
    const Reader = new Function('RpcTarget', setup + '\nreturn SnapshotReader')(class {})
    const forwarded = new Reader({ read: async (p: string) => [p], readMany: async (ps: string[]) => ps.map(p => [p]) }, () => {})
    assert.deepEqual(await forwarded.readMany(['/a', '/b']), [['/a'], ['/b']])
    const declaration = source.slice(source.indexOf('export class Cluster'), source.indexOf('export default')).replace('export class', 'class')
    let releaseRead!: () => void
    const gate = new Promise<void>(resolve => { releaseRead = resolve })
    let enterRead!: () => void
    const reading = new Promise<void>(resolve => { enterRead = resolve })
    let snapshotOpen = false
    let closed!: () => void
    const snapshotClosed = new Promise<void>(resolve => { closed = resolve })
    const waited: Promise<unknown>[] = []
    class Authority {
      env = { CF_VERSION_METADATA: { id: 'version' } }
      ctx = { waitUntil: (p: Promise<unknown>) => { waited.push(p) } }
      async readPublic<T>(use: (snapshot: { revision: string; read: () => Promise<unknown[]> }) => Promise<T>) {
        snapshotOpen = true
        try {
          return await use({ revision: 'revision', read: async () => { enterRead(); await gate; assert.equal(snapshotOpen, true); return [] } })
        } finally { snapshotOpen = false; closed() }
      }
    }
    const Renderer = renderObject(async (_request: Request, reader: { read(): Promise<unknown[]> }, stream: { onHead(info: { status: number; gone: boolean }): void; onChunk(chunk: string): void }) => {
      stream.onHead({ status: 200, gone: false })
      stream.onChunk('head')
      await reader.read()
      stream.onChunk(' tail')
      return { html: 'head tail', status: 200 }
    })
    // As workerd: the target is disposed once its last stub is. The renderer dropped the call's
    // own stub, so the object held its snapshot, and its one connection, past every render.
    class RpcTarget {
      constructor() {
        let stubs = 1
        return new Proxy(this, {
          get(target, key, receiver) {
            if (key === 'dup') return () => { stubs++; return receiver }
            if (key === Symbol.dispose) return () => { if (--stubs === 0) (Reflect.get(target, key, receiver) as () => void).call(receiver) }
            return Reflect.get(target, key, receiver)
          },
        })
      }
    }
    class Loading extends Error {}
    class Capacity extends Error {}
    const Cluster = new Function('RpcTarget', 'Base', 'DataDirectoryLoading', 'PublicSnapshotCapacity', setup + declaration + '\nreturn Cluster')(
      RpcTarget, Authority, Loading, Capacity,
    )
    const cluster = new Cluster()
    const response = await cluster.render(new Request('https://app.example/'), new Renderer())
    await reading
    assert.equal(snapshotOpen, true)
    releaseRead()
    await snapshotClosed
    assert.equal(snapshotOpen, false)
    assert.equal(await response.text(), 'head tail')
    await Promise.all(waited)
  } finally {
    await Deno.remove(out, { recursive: true })
  }
})

Deno.test('generated Cluster assigns background renders to the low lane', async () => {
  const out = await Deno.makeTempDir()
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await Deno.mkdir(path.join(out, 'public/shell'), { recursive: true })
    await Deno.writeTextFile(path.join(out, 'public/shell/shell.json'), JSON.stringify({ routes: [], tables: [], schema: {} }))
    await securityHeaders(out)
    await Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({ assets: { directory: './public' } }))
    await writeEdgeSsr(out, fileURLToPath(new URL('../../omnishell/', import.meta.url)), fileURLToPath(new URL('../../../libraries/mecha/', import.meta.url)), 'app', 'https://app.example', [])
    const source = await Deno.readTextFile(path.join(out, 'src/database.ts'))
    const setup = source.slice(source.indexOf('class SnapshotReader'), source.indexOf('const Base = edgeObject('))
    const declaration = source.slice(source.indexOf('export class Cluster'), source.indexOf('export default')).replace('export class', 'class')
    const priorities: string[] = []
    const waited: Promise<unknown>[] = []
    class Authority {
      ctx = { waitUntil: (p: Promise<unknown>) => { waited.push(p) } }
      readPublic<T>(use: (snapshot: { revision: string }) => Promise<T>, priority: string) {
        priorities.push(priority)
        return use({ revision: 'revision' })
      }
    }
    class RpcTarget {}
    class Loading extends Error {}
    class Capacity extends Error {}
    const Cluster = new Function('RpcTarget', 'Base', 'DataDirectoryLoading', 'PublicSnapshotCapacity', setup + declaration + '\nreturn Cluster')(RpcTarget, Authority, Loading, Capacity)
    const cluster = new Cluster()
    const renderer = { render(_request: Request, _revision: string, reader: { finish(): void }) { reader.finish(); return Promise.resolve(new Response('rendered')) } }
    const requests: Record<string, string>[] = [{ 'user-agent': 'Mozilla/5.0' }, { 'user-agent': 'Mozilla/5.0 (compatible; ExaSearchBot/1.0)' }, { 'x-pronto-speculative': '1' }]
    for (const headers of requests) {
      const response = await cluster.render(new Request('https://app.example/', { headers }), renderer)
      assert.equal(await response.text(), 'rendered')
    }
    await Promise.all(waited)
    assert.deepEqual(priorities, ['high', 'low', 'low'])
  } finally { await Deno.remove(out, { recursive: true }) }
})

// Snapcards releases with --ssr-origin: /e reaches the entry Worker, which
// fronts the cluster's, so an SSR release that sent /e on to edgeWorker would
// answer every beacon from the cluster and land nothing.
Deno.test('an SSR Worker answers /e from its EVENTS stream only where the release declares events', async () => {
  const omnishell = fileURLToPath(new URL('../../omnishell/', import.meta.url))
  const mecha = fileURLToPath(new URL('../../../libraries/mecha/', import.meta.url))
  const { EVENTS_COLUMNS } = await import('../../../libraries/mecha/services/lake/event.ts')
  const { eventsPlan, eventsRelease } = await import('./edge-events.ts')
  for (const declared of [true, false]) {
    const out = await Deno.makeTempDir()
    try {
      await Deno.mkdir(path.join(out, 'src'))
      await Deno.mkdir(path.join(out, 'public/shell'), { recursive: true })
      await Deno.writeTextFile(path.join(out, 'public/shell/shell.json'), JSON.stringify({ routes: [], tables: [], schema: {} }))
      await securityHeaders(out)
      const plan = eventsPlan('app', EVENTS_COLUMNS)
      const bindings = eventsRelease(plan, '', '').wrangler
      await Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({ assets: { directory: './public' }, ...declared ? bindings : {} }))
      if (declared) await Deno.writeTextFile(path.join(out, 'src/events.json'), JSON.stringify(plan))
      await writeEdgeSsr(out, omnishell, mecha, 'app', 'https://app.example', [])
      const config = JSON.parse(await Deno.readTextFile(path.join(out, 'wrangler.jsonc')))
      assert.deepEqual(config.pipelines, declared ? bindings.pipelines : undefined)
      assert.deepEqual(config.ratelimits, declared ? bindings.ratelimits : undefined)
      await Deno.writeTextFile(path.join(out, 'src/hints.json'), JSON.stringify({ common: [], catalogues: {}, routes: [] }))
      const source = await Deno.readTextFile(path.join(out, 'src/index.ts'))
      const stubbed = source.replace(/^export \{ Cluster \} from .+$/m, '').replace(
        /^import \{ edgeWorker \} from '[^']+'$/m,
        'const edgeWorker = { fetch() { return new Response("cluster", { status: 418 }) } }',
      )
      const entryPath = path.join(out, 'src/index-test.ts')
      await Deno.writeTextFile(entryPath, stubbed)
      const worker = (await import(pathToFileURL(entryPath).href)).default
      const sent: unknown[][] = []
      const env = { EVENTS: { send(records: unknown[]) { sent.push(records); return Promise.resolve() } }, EVENTS_LIMIT: { limit: () => Promise.resolve({ success: true }) } }
      const event = { message_id: '00000000-0000-4000-8000-000000000001', type: 'page', name: '/', anonymous_id: 'guest-1', user_id: null, at: '2026-11-27T10:00:00Z', properties: {} }
      const beacon = (at: string) => new Request('https://app.example/e', { method: 'POST', body: new Blob([JSON.stringify({ batch: [{ ...event, at }] })], { type: 'application/json' }), headers: { 'cf-connecting-ip': '203.0.113.7' } })
      // The entry's validator is mecha's event.ts, the lake writer's own: a
      // leap second, which DuckDB refuses, is refused at the door.
      const refused = await worker.fetch(beacon('2026-11-27T10:00:60Z'), env, { waitUntil() {} })
      assert.equal(refused.status, declared ? 400 : 418)
      assert.equal(sent.length, 0)
      const res = await worker.fetch(beacon(event.at), env, { waitUntil() {} })
      assert.equal(res.status, declared ? 200 : 418)
      assert.equal(sent.length, declared ? 1 : 0)
    } finally { await Deno.remove(out, { recursive: true }) }
  }
})

Deno.test('edge SSR caches 200 renders, serves fresh hits with pronto-reads, and strips pronto-reads on stale hits while revalidating', async () => {
  const out = await Deno.makeTempDir()
  const omnishell = fileURLToPath(new URL('../../omnishell/', import.meta.url))
  const mecha = fileURLToPath(new URL('../../../libraries/mecha/', import.meta.url))
  const savedCaches = Object.getOwnPropertyDescriptor(globalThis, 'caches')
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await Deno.mkdir(path.join(out, 'public/shell'), { recursive: true })
    await Deno.writeTextFile(path.join(out, 'public/shell/shell.json'), JSON.stringify({ routes: [], tables: [], schema: {} }))
    await securityHeaders(out)
    await Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({ assets: { directory: './public' } }))
    await writeEdgeSsr(out, omnishell, mecha, 'app', 'https://app.example', [])
    await Deno.writeTextFile(path.join(out, 'src/hints.json'), JSON.stringify({
      common: ['</shell/boot.js>; rel=preload; as=script'],
      catalogues: {},
      routes: [
        { path: '/', ssr: 'ssr', links: ['</shell/screens/home.html>; rel=preload; as=fetch; crossorigin=anonymous'] },
        { path: '/campeonato/:slug', ssr: 'ssr', links: ['</shell/screens/campeonato.html>; rel=preload; as=fetch; crossorigin=anonymous'] },
        { path: '/gerenciar', access: 'private', ssr: 'spa', links: ['</shell/screens/gerenciar.html>; rel=preload; as=fetch; crossorigin=anonymous'] },
      ],
    }))
    const source = await Deno.readTextFile(path.join(out, 'src/index.ts'))
    const stubbed = source.replace(/^export \{ Cluster \} from .+$/m, '').replace(
      /^import \{ edgeWorker \} from '[^']+'$/m,
      'const edgeWorker = { fetch(req) { return new URL(req.url).pathname === "/gerenciar" ? new Response("<!doctype html><title>SPA</title>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }) : new Response("api") } }',
    )
    const entryPath = path.join(out, 'src/index-test.ts')
    await Deno.writeTextFile(entryPath, stubbed)
    const worker = (await import(pathToFileURL(entryPath).href)).default

    const store = new Map<string, Response>()
    Object.defineProperty(globalThis, 'caches', {
      configurable: true,
      value: {
        default: {
          async match(req: Request) { return store.get(req.url)?.clone() ?? null },
          async put(req: Request, res: Response) {
            if (new URL(req.url).pathname.includes('//')) throw new TypeError('double slash cache key')
            store.set(req.url, res.clone())
          },
        },
      },
    })

    let renders = 0
    let refuse = false
    let releaseRender: (() => void) | null = null
    const env = {
      CF_VERSION_METADATA: { id: 'v1' },
      ASSETS: {
        async fetch(req: Request) {
          const pathname = new URL(req.url).pathname
          if (pathname === '/') return new Response('<!doctype html><title>SPA</title>', { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } })
          if (pathname === '/shell/screens/home.css') return new Response('body { color: red }', { status: 200, headers: { 'content-type': 'text/css' } })
          return new Response('Not found', { status: 404 })
        },
      },
      RENDERER: { idFromName: (n: string) => n, get: () => ({}) },
      CLUSTER: {
        idFromName: (n: string) => n,
        get: () => ({
          async render() {
            if (refuse) return new Response('public snapshot queue full', { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '1' } })
            renders += 1
            if (releaseRender) await new Promise<void>(r => { releaseRender = r })
            return new Response(
              `<html><body><h1>Render ${renders}</h1><script type="application/json" id="pronto-reads">{"/crud/game":"[${renders}]"}</script></body></html>`,
              {
                status: 200,
                headers: {
                  'content-type': 'text/html; charset=utf-8',
                  'cache-control': 'public, no-cache, must-revalidate',
                  etag: `"etag-${renders}"`,
                },
              },
            )
          },
        }),
      },
    }
    const background: Promise<unknown>[] = []
    const ctx = { waitUntil(p: Promise<unknown>) { background.push(p) } }

    for (const headers of <Record<string, string>[]>[{ purpose: 'prefetch' }, { 'sec-purpose': 'prefetch;prerender' }, { 'x-pronto-prefetch': '1' }]) {
      const speculative = await worker.fetch(new Request('https://app.example/', { headers }), env, ctx)
      assert.equal(speculative.status, 204)
      assert.equal(speculative.headers.get('cache-control'), 'no-store')
      assert.equal(renders, 0)
      assert.equal(background.length, 0)
    }

    // Concurrent cold misses share one in-flight render, even if one reader cancels its stream.
    releaseRender = () => {}
    const p1 = worker.fetch(new Request('https://app.example/'), env, ctx)
    const p2 = worker.fetch(new Request('https://app.example/'), env, ctx)
    const p3 = worker.fetch(new Request('https://app.example/'), env, ctx)
    await new Promise(r => setTimeout(r, 10))
    const unblock = releaseRender as () => void
    releaseRender = null
    unblock()
    const [first, concurrent, cancelled] = await Promise.all([p1, p2, p3])
    assert.equal(first.headers.get('content-security-policy'), policy)
    assert.equal(first.headers.get('x-edge-cache'), 'miss')
    assert.equal(first.headers.get('cache-control'), 'public, no-cache, must-revalidate')
    assert.equal(first.headers.get('etag'), '"etag-1"')
    await cancelled.body?.cancel()
    assert.match(await first.text(), /id="pronto-reads"/)
    assert.match(await concurrent.text(), /id="pronto-reads"/)
    assert.equal(renders, 1)

    const second = await worker.fetch(new Request('https://app.example/'), env, ctx)
    assert.equal(second.headers.get('content-security-policy'), policy)
    assert.equal(second.headers.get('x-edge-cache'), 'hit')
    assert.equal(second.headers.get('cache-control'), 'public, no-cache, must-revalidate')
    assert.equal(second.headers.get('vary'), 'Accept-Language')
    assert.equal(second.headers.get('etag'), '"etag-1"')
    assert.match(await second.text(), /id="pronto-reads"/)
    assert.equal(renders, 1)

    // Non-root routes without a matched locale must not produce a '//' segment in cacheKey.
    const nestedMiss = await worker.fetch(new Request('https://app.example/campeonato/brasileiro-2026'), env, ctx)
    assert.equal(nestedMiss.headers.get('x-edge-cache'), 'miss')
    await nestedMiss.text()
    await Promise.all(background.splice(0))
    const nestedHit = await worker.fetch(new Request('https://app.example/campeonato/brasileiro-2026'), env, ctx)
    assert.equal(nestedHit.headers.get('x-edge-cache'), 'hit')
    await nestedHit.text()
    assert.equal(renders, 2)
    store.delete([...store.keys()].find(k => k.endsWith('/campeonato/brasileiro-2026'))!)

    // Age the cached response past the 60s fresh window.
    for (const [key, res] of store) {
      const headers = new Headers(res.headers)
      headers.set('x-rendered-at', String(Date.now() - 61_000))
      store.set(key, new Response(await res.arrayBuffer(), { status: res.status, headers }))
    }

    for (const headers of <Record<string, string>[]>[{ purpose: 'prefetch' }, { 'sec-purpose': 'prefetch' }, { 'x-pronto-prefetch': '1' }]) {
      const speculative = await worker.fetch(new Request('https://app.example/', { headers }), env, ctx)
      assert.equal(speculative.headers.get('x-edge-cache'), 'stale')
      assert.equal(speculative.headers.get('etag'), null)
      await speculative.text()
      assert.equal(renders, 2)
      assert.equal(background.length, 0)
    }
    const stale1 = await worker.fetch(new Request('https://app.example/'), env, ctx)
    const stale2 = await worker.fetch(new Request('https://app.example/'), env, ctx)
    assert.equal(stale1.headers.get('content-security-policy'), policy)
    assert.equal(stale1.headers.get('x-edge-cache'), 'stale')
    assert.equal(stale1.headers.get('cache-control'), 'public, no-cache, must-revalidate')
    assert.equal(stale1.headers.get('etag'), null)
    const staleHtml = await stale1.text()
    await stale2.text()
    assert.match(staleHtml, /Render 1/)
    assert.doesNotMatch(staleHtml, /id="pronto-reads"/)
    await Promise.all(background.splice(0))
    assert.equal(renders, 3)

    const refreshed = await worker.fetch(new Request('https://app.example/'), env, ctx)
    assert.equal(refreshed.headers.get('x-edge-cache'), 'hit')
    assert.equal(refreshed.headers.get('etag'), '"etag-3"')
    const refreshedHtml = await refreshed.text()
    assert.match(refreshedHtml, /Render 3/)
    assert.match(refreshedHtml, /id="pronto-reads"/)

    // A write makes a document stale rather than absent: it moved the key once, so one visitor's
    // write cost the next reader of every page a render of seconds, with nothing on screen.
    await new Promise(resolve => setTimeout(resolve, 2))
    store.set('https://edge-cache.invalid/v1/0/writes/public', new Response(String(Date.now())))
    await new Promise(resolve => setTimeout(resolve, 2))
    const afterWrite = await worker.fetch(new Request('https://app.example/'), env, ctx)
    assert.equal(afterWrite.headers.get('x-edge-cache'), 'stale')
    assert.doesNotMatch(await afterWrite.text(), /id="pronto-reads"/)
    await Promise.all(background.splice(0))
    assert.equal(renders, 4)
    const afterRender = await worker.fetch(new Request('https://app.example/'), env, ctx)
    assert.equal(afterRender.headers.get('x-edge-cache'), 'hit')
    await afterRender.text()

    // A private / SPA route skips RENDERER + CLUSTER.render and serves the SPA entry with Link hints on GET and HEAD.
    const spa = await worker.fetch(new Request('https://app.example/gerenciar', { headers: { accept: 'text/html' } }), env, ctx)
    assert.equal(spa.status, 200)
    assert.equal(await spa.text(), '<!doctype html><title>SPA</title>')
    assert.match(spa.headers.get('link') ?? '', /gerenciar\.html/)
    const spaHead = await worker.fetch(new Request('https://app.example/gerenciar', { method: 'HEAD' }), env, ctx)
    assert.equal(spaHead.status, 200)
    assert.equal(await spaHead.text(), '')
    assert.match(spaHead.headers.get('link') ?? '', /gerenciar\.html/)
    assert.equal(renders, 4)

    // A link the shell prefetched seeds its tab from the reads; stripped on a
    // stale hit, a prefetch of any page past its first minute seeded nothing.
    await Promise.all(background.splice(0))
    for (const [key, res] of store) {
      const headers = new Headers(res.headers)
      if (!headers.has('x-rendered-at')) continue
      headers.set('x-rendered-at', String(Date.now() - 61_000))
      store.set(key, new Response(await res.arrayBuffer(), { status: res.status, headers }))
    }
    const prefetched = await worker.fetch(new Request('https://app.example/', { headers: { purpose: 'prefetch', 'x-pronto-prefetch': '1' } }), env, ctx)
    assert.equal(prefetched.headers.get('x-edge-cache'), 'stale')
    assert.equal(prefetched.headers.get('link'), null)
    assert.match(await prefetched.text(), /id="pronto-reads"/)

    // Non-cluster static asset routes fetch directly from env.ASSETS without passing through edgeWorker.
    const css = await worker.fetch(new Request('https://app.example/shell/screens/home.css', { headers: { accept: 'text/css' } }), env, ctx)
    assert.equal(css.status, 200)
    assert.equal(await css.text(), 'body { color: red }')

    // Missing assets return 404 with no-store so edge CDNs never cache missing immutable assets.
    const missingCss = await worker.fetch(new Request('https://app.example/shell/screens/missing.css', { headers: { accept: 'text/css' } }), env, ctx)
    assert.equal(missingCss.status, 404)
    assert.equal(await missingCss.text(), 'Not found')
    assert.equal(missingCss.headers.get('cache-control'), 'no-store')

    // Missing asset requests under asset prefixes never rewrite to the SPA entry document even with text/html accept.
    const missingAssetHtml = await worker.fetch(new Request('https://app.example/_immutable-missing.js', { headers: { accept: 'text/html' } }), env, ctx)
    assert.equal(missingAssetHtml.status, 404)
    assert.equal(missingAssetHtml.headers.get('cache-control'), 'no-store')

    // Unmatched HTML requests return 404 Page not found with no-store.
    const missingHtml = await worker.fetch(new Request('https://app.example/unknown-page', { headers: { accept: 'text/html' } }), env, ctx)
    assert.equal(missingHtml.status, 404)
    assert.equal(await missingHtml.text(), 'Page not found')
    assert.equal(missingHtml.headers.get('cache-control'), 'no-store')

    // Cluster routes still pass through to edgeWorker.
    const cluster = await worker.fetch(new Request('https://app.example/crud/game'), env, ctx)
    assert.equal(await cluster.text(), 'api')

    // A refused render once reached the visitor as its 503 body in place of a page; the entry
    // shell's store reads the rows itself, as on a spa route, and is never cached as the render.
    refuse = true
    const refused = await worker.fetch(new Request('https://app.example/campeonato/refused'), env, ctx)
    assert.equal(refused.status, 200)
    assert.equal(refused.headers.get('x-render-source'), 'refused')
    assert.equal(refused.headers.get('cache-control'), 'no-store')
    assert.equal(await refused.text(), '<!doctype html><title>SPA</title>')
    await Promise.all(background)
    refuse = false
    const after = await worker.fetch(new Request('https://app.example/campeonato/refused'), env, ctx)
    assert.equal(after.headers.get('x-edge-cache'), 'miss')
    assert.match(await after.text(), /<h1>Render/)
  } finally {
    if (savedCaches) Object.defineProperty(globalThis, 'caches', savedCaches)
    else Reflect.deleteProperty(globalThis, 'caches')
    await Deno.remove(out, { recursive: true })
  }
})

Deno.test('renderObject folds version into ETag, serves 304 on streaming GET, returns 503 on queue saturation, and surfaces post-head errors', async () => {
  const out = await Deno.makeTempDir()
  const omnishell = fileURLToPath(new URL('../../omnishell/', import.meta.url))
  try {
    await Deno.copyFile(path.join(omnishell, 'server/render-queue.ts'), path.join(out, 'render-queue.ts'))
    const rawSource = await Deno.readTextFile(path.join(omnishell, 'server/render-object.ts'))
    const stubbed = rawSource.replace(
      "import { DurableObject } from 'cloudflare:workers'",
      'class DurableObject { ctx: { waitUntil?: (p: Promise<unknown>) => void }; constructor(ctx?: { waitUntil?: (p: Promise<unknown>) => void }) { this.ctx = ctx ?? {} } }',
    )
    const modPath = path.join(out, 'render-object.ts')
    await Deno.writeTextFile(modPath, stubbed)
    const { renderObject } = await import(pathToFileURL(modPath).href)

    const reader = { read() { return Promise.resolve([]) }, dup() { return { ...this, [Symbol.dispose]() {} } }, [Symbol.dispose]() {} }
    const RendererV1 = renderObject(async (_req: Request, _reader: unknown, stream?: { onHead?: (h: { status: number; gone: boolean }) => void; onChunk?: (c: string) => void }) => {
      stream?.onHead?.({ status: 200, gone: false })
      stream?.onChunk?.('<html>v1</html>')
      return { html: '<html>v1</html>', status: 200 }
    }, 'renderer-v1')
    const RendererV2 = renderObject(async (_req: Request, _reader: unknown, stream?: { onHead?: (h: { status: number; gone: boolean }) => void; onChunk?: (c: string) => void }) => {
      stream?.onHead?.({ status: 200, gone: false })
      stream?.onChunk?.('<html>v2</html>')
      return { html: '<html>v2</html>', status: 200 }
    }, 'renderer-v2')

    const r1 = new RendererV1()
    const r2 = new RendererV2()
    const res1 = await r1.render(new Request('https://app.example/'), 'rev-1', reader)
    const res2 = await r2.render(new Request('https://app.example/'), 'rev-1', reader)
    const etag1 = res1.headers.get('etag')!
    const etag2 = res2.headers.get('etag')!
    assert.ok(etag1)
    assert.notEqual(etag1, etag2)
    assert.equal(await res1.text(), '<html>v1</html>')
    assert.equal(await res2.text(), '<html>v2</html>')

    // 304 Not Modified on streaming GET when If-None-Match matches the ETag.
    const notMod = await r1.render(new Request('https://app.example/', { headers: { 'if-none-match': etag1 } }), 'rev-1', reader)
    assert.equal(notMod.status, 304)
    assert.equal(notMod.body, null)

    // Post-head error aborts the response stream and rejects the waitUntil promise.
    const waited: Promise<unknown>[] = []
    const FailingAfterHead = renderObject(async (_req: Request, _reader: unknown, stream?: { onHead?: (h: { status: number; gone: boolean }) => void; onChunk?: (c: string) => void }) => {
      stream?.onHead?.({ status: 200, gone: false })
      stream?.onChunk?.('<!doctype html>')
      await new Promise(r => setTimeout(r, 5))
      throw new Error('nested read failed after head')
    }, 'renderer-fail')
    const failing = new FailingAfterHead({ waitUntil(p: Promise<unknown>) { waited.push(p) } })
    const streamRes = await failing.render(new Request('https://app.example/'), 'rev-1', reader)
    assert.equal(streamRes.status, 200)
    await assert.rejects(() => streamRes.text(), /nested read failed after head/)
    assert.equal(waited.length, 1)
    await assert.rejects(() => waited[0], /nested read failed after head/)

    // Synchronous RenderCapacity overflow on streaming GET returns 503 Service Unavailable.
    let releaseGate!: () => void
    const gate = new Promise<void>(r => { releaseGate = r })
    let entered = 0
    let allQueued!: () => void
    const readyForOverflow = new Promise<void>(r => { allQueued = r })
    const SlowRenderer = renderObject(async () => {
      await gate
      return { html: '<html>ok</html>', status: 200 }
    }, 'renderer-slow')
    const slow = new SlowRenderer()
    const inFlight = Array.from({ length: 16 }, () => {
      const p = slow.render(new Request('https://app.example/'), 'rev-1', reader)
      if (++entered === 16) setTimeout(allQueued, 5)
      return p
    })
    await readyForOverflow
    const overflow = await slow.render(new Request('https://app.example/'), 'rev-1', reader)
    assert.equal(overflow.status, 503)
    assert.equal(overflow.headers.get('retry-after'), '1')
    releaseGate()
    const responses = await Promise.all(inFlight)
    await Promise.all(responses.map((r: Response) => r.text()))
  } finally {
    await Deno.remove(out, { recursive: true })
  }
})

Deno.test('SSR retains native images and origin-bound assets', async () => {
  const out = await Deno.makeTempDir()
  const omnishell = fileURLToPath(new URL('../../omnishell/', import.meta.url))
  const mecha = fileURLToPath(new URL('../../../libraries/mecha/', import.meta.url))
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await Deno.mkdir(path.join(out, 'public/shell'), { recursive: true })
    await Deno.writeTextFile(path.join(out, 'public/shell/shell.json'), JSON.stringify({ routes: [], tables: [], schema: {} }))
    await securityHeaders(out)
    const bindings = {
      images: { binding: 'IMAGES' },
      r2_buckets: [{ binding: 'BLOB_OBJECTS', bucket_name: 'public-images' }],
      vars: { IMAGE_SOURCE_BUCKET: 'original-bucket' },
    }
    {
      await Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({ assets: { directory: './public' }, ...bindings }))
      await writeEdgeSsr(out, omnishell, mecha, 'app', 'https://app.example', [])
      const config = JSON.parse(await Deno.readTextFile(path.join(out, 'wrangler.jsonc')))
      for (const key of Object.keys(bindings)) assert.deepEqual(config[key], bindings[key as keyof typeof bindings])
      const source = await Deno.readTextFile(path.join(out, 'src/index.ts'))
      const imageImport = source.match(/^import \{ edgeImage \} from '([^']+)'$/m)
      assert.ok(imageImport)
      assert.ok((await Deno.stat(path.resolve(out, 'src', imageImport[1]))).isFile)
      const worker = new Function('edgeImage', 'IMAGE_WIDTHS', 'originAssets', 'faviconFallback', 'edgeWorker', 'acceptedLanguages', 'routeAt', 'hints', 'edgeHints', 'caches', source
        .replace(/^import .+$/gm, '').replace(/^export \{.+$/gm, '').replace('export default', 'return'))(
          edgeImage, [320, 640, 960], originAssets, faviconFallback, { fetch: () => new Response('api') }, () => [], () => null, {}, () => null,
          { default: { match: () => Promise.resolve(undefined), put: () => Promise.resolve() } },
        )
      let transforms = 0
      const env = {
        ...bindings.vars,
        ASSETS: { fetch: () => Promise.resolve(new Response('{{- $o := placeholder "http.vars.origin" -}}\n<url>https://pronto-origin.invalid/en</url>', { headers: { 'content-type': 'application/xml' } })) },
        BLOB_OBJECTS: {
          get: async (key: string) => { assert.equal(key, 'card.png'); return { etag: 'source', body: new Blob(['png']).stream() } },
          head: async () => ({ etag: 'source' }),
        },
        IMAGES: { input: () => ({ transform: () => ({ output: async () => {
          transforms++
          return { response: ({ headers }: { headers: HeadersInit }) => new Response('webp', { headers }) }
        } }) }) },
      }
      const pending: Promise<unknown>[] = []
      const ctx = { waitUntil: (promise: Promise<unknown>) => pending.push(promise) }
      const url = 'https://app.example/img/insecure/plain/s3://original-bucket/card.png'
      const image = await worker.fetch(new Request(url), env, ctx)
      assert.equal(await image.text(), 'webp')
      const etag = image.headers.get('etag')!
      const head = await worker.fetch(new Request(url, { method: 'HEAD' }), env, ctx)
      assert.equal(head.status, 200)
      assert.equal(await head.text(), '')
      assert.equal(head.headers.get('etag'), etag)
      assert.equal((await worker.fetch(new Request(url, { headers: { 'If-None-Match': etag } }), env, ctx)).status, 304)
      assert.equal(transforms, 1)
      const sitemap = await worker.fetch(new Request('https://app.example/sitemap.xml'), env, ctx)
      assert.equal(await sitemap.text(), '<url>https://app.example/en</url>')
      assert.equal(await (await worker.fetch(new Request('https://app.example/crud/card'), env, ctx)).text(), 'api')
      await Promise.all(pending)
    }
  } finally { await Deno.remove(out, { recursive: true }) }
})

Deno.test('the Cron Trigger follows the Worker that holds the object', async () => {
  const out = await Deno.makeTempDir()
  const omnishell = fileURLToPath(new URL('../../omnishell/', import.meta.url))
  const mecha = fileURLToPath(new URL('../../../libraries/mecha/', import.meta.url))
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await Deno.mkdir(path.join(out, 'public/shell'), { recursive: true })
    await Deno.writeTextFile(path.join(out, 'public/shell/shell.json'), JSON.stringify({ routes: [], tables: [], schema: {} }))
    await securityHeaders(out)
    const triggers = { crons: ['0 * * * *'] }
    for (const mode of ['existing', 'separate'] as const) {
      await Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({ assets: { directory: './public' }, triggers }))
      await writeEdgeSsr(out, omnishell, mecha, 'app', 'https://app.example', [], mode)
      const entry = JSON.parse(await Deno.readTextFile(path.join(out, 'wrangler.jsonc')))
      assert.deepEqual(entry.triggers, mode === 'existing' ? triggers : undefined)
      if (mode === 'separate') assert.deepEqual(JSON.parse(await Deno.readTextFile(path.join(out, 'database.jsonc'))).triggers, triggers)
      const entrySource = await Deno.readTextFile(path.join(out, 'src/index.ts'))
      const databaseSource = await Deno.readTextFile(path.join(out, 'src/database.ts'))
      if (mode === 'existing') {
        assert.match(entrySource, /scheduled: edgeWorker\.scheduled/)
        assert.doesNotMatch(databaseSource, /scheduled/)
      } else {
        assert.doesNotMatch(entrySource, /scheduled/)
        assert.match(databaseSource, /scheduled\(_controller, env\) \{ return pokeCluster\(env\) \}/)
      }
    }
  } finally { await Deno.remove(out, { recursive: true }) }
})

Deno.test('separate SSR upgrades pin each entry to its renderer while retaining the database namespace', async () => {
  const out = await Deno.makeTempDir()
  const omnishell = fileURLToPath(new URL('../../omnishell/', import.meta.url))
  const mecha = fileURLToPath(new URL('../../../libraries/mecha/', import.meta.url))
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await Deno.mkdir(path.join(out, 'public/shell'), { recursive: true })
    await Deno.writeTextFile(path.join(out, 'public/shell/shell.json'), JSON.stringify({ routes: [], tables: [], schema: {} }))
    await securityHeaders(out)
    await Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({ assets: { directory: './public' }, migrations: [{ tag: 'old' }] }))
    const build = async (origin = 'https://app.example') => {
      await writeEdgeSsr(out, omnishell, mecha, 'app', origin, [], 'separate')
      return JSON.parse(await Deno.readTextFile(path.join(out, 'wrangler.jsonc')))
    }
    const first = await build(), second = await build()
    assert.deepEqual(second.durable_objects, first.durable_objects)
    assert.equal(first.migrations, undefined)
    await Deno.writeTextFile(path.join(out, 'public/index.html'), '<p>new release</p>')
    const changed = await build()
    const binding = (config: Config, name: string) => config.durable_objects.bindings.find(item => item.name === name)!
    assert.deepEqual(binding(first, 'CLUSTER'), binding(changed, 'CLUSTER'))
    assert.notEqual(binding(first, 'RENDERER').script_name, binding(changed, 'RENDERER').script_name)
    const moved = await build('https://other.example')
    assert.notEqual(binding(moved, 'RENDERER').script_name, binding(changed, 'RENDERER').script_name)
    const renderer = JSON.parse(await Deno.readTextFile(path.join(out, 'renderer.jsonc')))
    assert.equal(renderer.name, binding(moved, 'RENDERER').script_name)
    const database: Config & { name: string } = JSON.parse(await Deno.readTextFile(path.join(out, 'database.jsonc')))
    assert.equal(database.name, binding(moved, 'CLUSTER').script_name)
    assert.equal(database.durable_objects.bindings.some(item => item.name === 'RENDERER'), false)
  } finally { await Deno.remove(out, { recursive: true }) }
})

Deno.test('SSR preserves Admin policy and guards telemetry before rendering in both database modes', async () => {
  const omnishell = fileURLToPath(new URL('../../omnishell/', import.meta.url))
  const mecha = fileURLToPath(new URL('../../../libraries/mecha/', import.meta.url))
  const admin = { emails: ['operator@example.test'], membership: { table: 'admins', group: 'group_id', user: 'user_id' } }
  for (const mode of ['existing', 'separate'] as const) {
    const out = await Deno.makeTempDir()
    try {
      await Deno.mkdir(path.join(out, 'src'))
      await Deno.mkdir(path.join(out, 'public/shell'), { recursive: true })
      await Deno.writeTextFile(path.join(out, 'public/shell/shell.json'), JSON.stringify({ routes: [], tables: [], schema: {} }))
      await securityHeaders(out)
      const buckets = [{ binding: 'BLOB_OBJECTS', bucket_name: 'blobs' }]
      const queries = { binding: 'QUERIES', service: 'app-queries-version', deployment: 'compute/queries/wrangler.jsonc' }
      await Deno.writeTextFile(path.join(out, 'wrangler.jsonc'), JSON.stringify({ assets: { directory: './public' }, r2_buckets: buckets }))
      await Deno.writeTextFile(path.join(out, 'src/admin.json'), JSON.stringify(admin))
      await assert.rejects(writeEdgeSsr(out, omnishell, mecha, 'app', 'https://app.example', [], mode), /Admin requires the query Worker/)
      await Deno.writeTextFile(path.join(out, 'src/queries.json'), JSON.stringify(queries))
      await writeEdgeSsr(out, omnishell, mecha, 'app', 'https://app.example', [], mode)
      assert.ok((await Deno.readTextFile(path.join(out, 'src/database.ts'))).includes(`admin: ${JSON.stringify(admin)}`))
      const entry = JSON.parse(await Deno.readTextFile(path.join(out, 'wrangler.jsonc')))
      assert.deepEqual(entry.r2_buckets, buckets)
      // The entry Worker answers /admin/analytics in both modes, so it holds the binding.
      assert.deepEqual(entry.services, [{ binding: 'QUERIES', service: 'app-queries-version' }])
      if (mode === 'separate') assert.equal(JSON.parse(await Deno.readTextFile(path.join(out, 'database.jsonc'))).services, undefined)
      await Deno.writeTextFile(path.join(out, 'src/hints.json'), JSON.stringify({ common: [], catalogues: {}, routes: [] }))
      const source = (await Deno.readTextFile(path.join(out, 'src/index.ts'))).replace(/^export \{ Cluster \} from .+$/m, '').replace(/^import \{ edgeWorker \} from '[^']+'$/m, 'const edgeWorker = { fetch() { throw new Error("unexpected fallback") } }')
      const entryPath = path.join(out, 'src/admin-test.ts')
      await Deno.writeTextFile(entryPath, source)
      const worker = (await import(pathToFileURL(entryPath).href)).default
      let allowed = false, reads = 0
      const env = {
        CLUSTER: { idFromName: () => 'cluster', get: () => ({ fetch: (req: Request) => {
          assert.equal(new URL(req.url).pathname, '/auth/admin')
          assert.equal(req.headers.get('cookie'), 'session=fixture')
          return Promise.resolve(allowed ? Response.json({ user: { id: 'operator' }, asOf: '2026-11-30T12:00:00.000Z' }) : new Response(null, { status: 403 }))
        } }) },
        QUERIES: { fetch: async (req: Request) => { reads++; return Response.json({ window: await req.json() }) } },
        ASSETS: { fetch: () => Promise.resolve(new Response('admin asset')) },
      }
      const request = () => new Request('https://app.example/admin/analytics', { method: 'POST', headers: { cookie: 'session=fixture', 'content-type': 'application/json' }, body: '{"days":1}' })
      assert.equal((await worker.fetch(request(), env, {})).status, 403)
      assert.equal(reads, 0)
      allowed = true
      const answered = await worker.fetch(request(), env, {})
      assert.equal(answered.status, 200)
      assert.deepEqual(await answered.json(), { window: { from: '2026-11-30T00:00:00.000Z', to: '2026-11-30T12:00:00.000Z' } })
      assert.equal(reads, 1)
      const page = await worker.fetch(new Request('https://app.example/admin'), env, {})
      assert.equal(await page.text(), 'admin asset')
      assert.equal(page.headers.has('Link'), false)
    } finally { await Deno.remove(out, { recursive: true }) }
  }
})
