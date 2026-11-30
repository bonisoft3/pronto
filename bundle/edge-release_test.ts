import assert from 'node:assert/strict'
import * as path from 'node:path'
import { archiveRelease, inventory, prepareRollback, verifyArchive, verifyPublicManifest, writePublicManifest, recordDeployment, requireDeploymentArchive } from './edge-release.ts'
import { retainedAssetWorker } from './edge-retained-assets.js'

Deno.test('archived Worker module names resolve bundled WASM and data imports', async () => {
  const root = await Deno.makeTempDir()
  try {
    const source = path.join(root, 'source'), archive = path.join(root, 'archive')
    await Deno.mkdir(path.join(source, 'public'), { recursive: true })
    for (const filename of ['wrangler.jsonc', 'database.jsonc']) {
      await Deno.writeTextFile(path.join(source, filename), JSON.stringify({ name: 'test', main: 'src/index.ts' }))
    }
    await writePublicManifest(source)
    await Deno.mkdir(path.dirname(archive), { recursive: true })
    await archiveRelease(source, archive, async (_, out) => {
      await Deno.writeTextFile(path.join(out, 'index.js'), `import wasm from './hash-pglite.wasm'; import data from './hash-pglite.data'; export default {wasm, data};`)
      await Deno.writeFile(path.join(out, 'hash-pglite.wasm'), new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
      await Deno.writeTextFile(path.join(out, 'hash-pglite.data'), 'fixture')
    })
    for (const filename of ['wrangler.jsonc', 'database.jsonc']) {
      const config = JSON.parse(await Deno.readTextFile(path.join(archive, filename)))
      const code = await Deno.readTextFile(path.join(archive, config.main))
      // Wrangler uploads the entry as index.js; additional names are relative to base_dir.
      const names = new Set(Object.keys(await inventory(path.join(archive, config.base_dir))))
      for (const [, specifier] of code.matchAll(/from '([^']+)'/g)) {
        const imported = path.posix.normalize(path.posix.join(path.posix.dirname(path.basename(config.main)), specifier))
        assert.ok(names.has(imported), `unresolved deployed module: ${imported}`)
      }
      assert.equal([...names].filter(name => name.endsWith('.js')).length, 1)
    }
    await verifyArchive(archive)
  } finally { await Deno.remove(root, { recursive: true }) }
})

Deno.test('complete inventories reject missing, extra, corrupt and symlinked assets', async () => {
  const root = await Deno.makeTempDir()
  try {
    await Deno.mkdir(path.join(root, 'public'))
    await Deno.writeTextFile(path.join(root, 'public', 'unadvertised.txt'), 'kept')
    await writePublicManifest(root)
    await verifyPublicManifest(root)
    await Deno.writeTextFile(path.join(root, 'public', 'extra'), 'unexpected')
    await assert.rejects(() => verifyPublicManifest(root), /mismatch/)
    await Deno.remove(path.join(root, 'public', 'extra'))
    await Deno.remove(path.join(root, 'public', 'unadvertised.txt'))
    await assert.rejects(() => verifyPublicManifest(root), /mismatch/)
    await Deno.symlink('/etc/hosts', path.join(root, 'public', 'link'))
    await assert.rejects(() => inventory(path.join(root, 'public')), /non-file/)
  } finally { await Deno.remove(root, { recursive: true }) }
})

Deno.test('a rollback pairs verified archives without replacing old logical files or importing secrets', async () => {
  const root = await Deno.makeTempDir()
  try {
    const make = async (label: string) => {
      const source = path.join(root, label), archive = path.join(root, label + '-archive')
      await Deno.mkdir(path.join(source, 'public'), { recursive: true })
      await Deno.writeTextFile(path.join(source, 'public', 'index.html'), label)
      const bytes = new TextEncoder().encode(label)
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(n => n.toString(16).padStart(2, '0')).join('')
      const file = `_immutable-${hash}-code.js`
      await Deno.writeFile(path.join(source, 'public', file), bytes)
      await Deno.writeTextFile(path.join(source, '.dev.vars'), 'SECRET=never-copy')
      await Deno.writeTextFile(path.join(source, 'wrangler.jsonc'), JSON.stringify({ name: 'test', main: 'src/index.ts', assets: { directory: 'public' }, durable_objects: { bindings: [{ name: 'CLUSTER', class_name: 'Cluster' }] } }))
      await writePublicManifest(source)
      await archiveRelease(source, archive, async (_, out) => { await Deno.writeTextFile(path.join(out, 'index.js'), `export default {fetch(){return new Response('${label}')}}`) })
      assert.equal(await Deno.stat(path.join(archive, '.dev.vars')).then(() => true, e => { if (e instanceof Deno.errors.NotFound) return false; throw e }), false)
      return { archive, file }
    }
    const a = await make('old'), b = await make('new'), rollback = path.join(root, 'rollback')
    await prepareRollback(a.archive, b.archive, rollback)
    await verifyArchive(rollback)
    await Deno.mkdir(path.join(rollback, '.wrangler'))
    await Deno.writeTextFile(path.join(rollback, '.wrangler', 'local-state'), 'not deployed')
    await verifyArchive(rollback)
    await recordDeployment(rollback, 'test', 'v1')
    await requireDeploymentArchive(rollback, 'test', 'v1')
    await assert.rejects(() => requireDeploymentArchive(rollback, 'test', 'other'), /active Worker/)
    const next = path.join(root, 'next')
    await prepareRollback(rollback, b.archive, next)
    await verifyArchive(next)
    const config = JSON.parse(await Deno.readTextFile(path.join(next, 'wrangler.jsonc')))
    const wrapper = await Deno.readTextFile(path.join(next, config.main))
    assert.equal(path.dirname(config.main), config.base_dir)
    assert.match(wrapper, /from '.\/index.js'/)
    assert.doesNotMatch(wrapper, /from '.\/rollback-entry.js'/)
    await assert.rejects(() => Deno.stat(path.join(next, '.wrangler')), Deno.errors.NotFound)

    assert.equal(await Deno.readTextFile(path.join(rollback, 'public/index.html')), 'old')
    for (const file of [a.file, b.file]) await Deno.stat(path.join(rollback, 'public', file))
    await Deno.writeTextFile(path.join(b.archive, 'public', b.file), 'corrupt')
    await assert.rejects(() => prepareRollback(a.archive, b.archive, path.join(root, 'refused')), /identity mismatch/)
  } finally { await Deno.remove(root, { recursive: true }) }
})

Deno.test('retained addressed responses bypass legacy rewriting, preserve bytes and never cache misses', async () => {
  let delegated = 0
  const worker = retainedAssetWorker({ fetch() { delegated++; return new Response('legacy') } })
  const pathname = '/shell/units/map/_immutable-' + 'a'.repeat(64) + '-index.html.txt'
  const env = { ASSETS: { fetch: async () => new Response('raw template', { headers: { 'content-type': 'text/plain', 'content-security-policy': "sandbox allow-scripts" } }) } }
  const response = await worker.fetch(new Request('https://test' + pathname), env, {})
  assert.equal(await response.text(), 'raw template')
  assert.match(response.headers.get('cache-control')!, /immutable/)
  assert.equal(response.headers.get('content-security-policy'), 'sandbox allow-scripts')
  assert.equal(delegated, 0)
  const head = await worker.fetch(new Request('https://test' + pathname, { method: 'HEAD' }), env, {})
  assert.equal(await head.text(), '')
  assert.match(head.headers.get('cache-control')!, /immutable/)
  assert.equal(await (await worker.fetch(new Request('https://test' + pathname, { method: 'POST' }), env, {})).text(), 'legacy')
  env.ASSETS.fetch = async () => new Response('missing', { status: 404 })
  assert.equal((await worker.fetch(new Request('https://test' + pathname), env, {})).headers.get('cache-control'), 'no-store')
  assert.equal(await (await worker.fetch(new Request('https://test/'), env, {})).text(), 'legacy')
})

Deno.test('archived Worker copies local container Dockerfiles and build contexts, rebases external contexts, and rejects escapes', async () => {
  const root = await Deno.makeTempDir()
  try {
    const appCtx = path.join(root, 'app-ctx')
    const source = path.join(appCtx, 'dist/cloudflare'), archive = path.join(appCtx, 'dist/cloudflare-releases/a1')
    const candidate = path.join(root, 'candidate'), rollback = path.join(appCtx, 'dist/cloudflare-releases/pair/rollback')
    await Deno.mkdir(path.join(source, 'public'), { recursive: true })
    await Deno.mkdir(path.join(source, 'raster/server'), { recursive: true })
    await Deno.writeTextFile(path.join(appCtx, 'app-marker.txt'), 'app\n')
    await Deno.writeTextFile(path.join(source, 'Dockerfile.raster'), 'FROM scratch\n')
    await Deno.writeTextFile(path.join(source, 'Dockerfile.hatch-whatsapp'), 'FROM busybox\n')
    await Deno.writeTextFile(path.join(source, 'raster/server/entry.ts'), 'export {}\n')
    await Deno.writeTextFile(path.join(source, 'wrangler.jsonc'), JSON.stringify({
      name: 'test',
      main: 'src/index.ts',
      durable_objects: { bindings: [{ name: 'CLUSTER', class_name: 'Cluster' }] },
      containers: [
        { class_name: 'Raster', image: './Dockerfile.raster', image_build_context: './raster' },
        { class_name: 'HatchWhatsapp', image: './Dockerfile.hatch-whatsapp', image_build_context: '../..' },
      ],
    }))
    await writePublicManifest(source)
    await Deno.mkdir(path.dirname(archive), { recursive: true })
    await archiveRelease(source, archive, async (_, out) => {
      await Deno.writeTextFile(path.join(out, 'index.js'), 'export default {fetch(){return new Response("ok")}}')
    })
    assert.equal(await Deno.readTextFile(path.join(archive, 'Dockerfile.raster')), 'FROM scratch\n')
    assert.equal(await Deno.readTextFile(path.join(archive, 'Dockerfile.hatch-whatsapp')), 'FROM busybox\n')
    assert.equal(await Deno.readTextFile(path.join(archive, 'raster/server/entry.ts')), 'export {}\n')
    assert.equal(await Deno.stat(path.join(archive, 'app-marker.txt')).then(() => true, () => false), false)
    const archivedCfg = JSON.parse(await Deno.readTextFile(path.join(archive, 'wrangler.jsonc')))
    assert.equal(path.resolve(archive, archivedCfg.containers[1].image_build_context), appCtx)
    await verifyArchive(archive)

    await Deno.mkdir(path.join(candidate, 'public'), { recursive: true })
    await Deno.writeTextFile(path.join(candidate, 'wrangler.jsonc'), JSON.stringify({
      name: 'test',
      main: 'src/index.ts',
      durable_objects: { bindings: [{ name: 'CLUSTER', class_name: 'Cluster' }] },
    }))
    await writePublicManifest(candidate)
    const candArchive = path.join(root, 'candidate-archive')
    await archiveRelease(candidate, candArchive, async (_, out) => {
      await Deno.writeTextFile(path.join(out, 'index.js'), 'export default {fetch(){return new Response("cand")}}')
    })
    await Deno.mkdir(path.dirname(rollback), { recursive: true })
    await prepareRollback(archive, candArchive, rollback)
    assert.equal(await Deno.readTextFile(path.join(rollback, 'Dockerfile.raster')), 'FROM scratch\n')
    assert.equal(await Deno.readTextFile(path.join(rollback, 'Dockerfile.hatch-whatsapp')), 'FROM busybox\n')
    assert.equal(await Deno.readTextFile(path.join(rollback, 'raster/server/entry.ts')), 'export {}\n')
    const rollbackCfg = JSON.parse(await Deno.readTextFile(path.join(rollback, 'wrangler.jsonc')))
    assert.equal(path.resolve(rollback, rollbackCfg.containers[1].image_build_context), appCtx)

    const bad = path.join(root, 'bad')
    await Deno.mkdir(path.join(bad, 'public'), { recursive: true })
    await Deno.writeTextFile(path.join(bad, 'wrangler.jsonc'), JSON.stringify({
      name: 'test',
      main: 'src/index.ts',
      containers: [{ class_name: 'Raster', image: '../escape/Dockerfile.raster' }],
    }))
    await writePublicManifest(bad)
    await assert.rejects(
      () => archiveRelease(bad, path.join(root, 'bad-archive'), async () => {}),
      /escapes source/,
    )
  } finally { await Deno.remove(root, { recursive: true }) }
})
