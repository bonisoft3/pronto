import assert from 'node:assert/strict'
import * as path from 'node:path'
import { clusterRaster, rasterBridgeClass, rasterDockerfile, writeEdgeRaster } from './edge-raster.ts'
import { validateHatches } from './edge-hatches.ts'

const sample = {
  port: 8091,
  playwright: 'mcr.microsoft.com/playwright:v1.65.1-noble@sha256:1507cbfc550a63a6b7396791ca4f00df17beb56342d2447b3f106c306f525579',
  deno: 'denoland/deno:debian-2.9.7@sha256:fa335acdf6b72106eda2cb6a8cb5f4187e7630e357467489db4b2e7352d5e432',
}

Deno.test('clusterRaster reads optional raster config from .pronto/cluster.json', async () => {
  const app = await Deno.makeTempDir()
  try {
    assert.equal(await clusterRaster(app), undefined)
    await Deno.mkdir(path.join(app, '.pronto'))
    await Deno.writeTextFile(path.join(app, '.pronto/cluster.json'), JSON.stringify({ server: true }))
    assert.equal(await clusterRaster(app), undefined)
    await Deno.writeTextFile(path.join(app, '.pronto/cluster.json'), JSON.stringify({ server: true, raster: sample }))
    assert.deepEqual(await clusterRaster(app), sample)
  } finally {
    await Deno.remove(app, { recursive: true })
  }
})

Deno.test('writeEdgeRaster stages a self-contained server context and Dockerfile.raster', async () => {
  const root = await Deno.makeTempDir()
  try {
    const out = path.join(root, 'out')
    const omni = path.join(root, 'omnishell')
    await Deno.mkdir(path.join(omni, 'server'), { recursive: true })
    await Deno.writeTextFile(path.join(omni, 'server/raster.ts'), '// raster')
    await Deno.writeTextFile(path.join(omni, 'server/deno.json'), '{}')
    await Deno.writeTextFile(path.join(omni, 'server/deno.lock'), '{}')
    await writeEdgeRaster(out, omni, sample)
    assert.equal(await Deno.readTextFile(path.join(out, 'raster/server/raster.ts')), '// raster')
    const dockerfile = await Deno.readTextFile(path.join(out, 'Dockerfile.raster'))
    assert.equal(dockerfile, rasterDockerfile(sample))
    assert.match(dockerfile, /^FROM mcr\.microsoft\.com\/playwright:v1\.65\.1-noble@sha256:/m)
    assert.match(dockerfile, /^USER pwuser$/m)
    assert.match(dockerfile, /^EXPOSE 8091$/m)
    // Playwright 1.65.1 probes /proc/sys/fs/binfmt_misc/WSLInterop on Linux, which Deno restricts unless --allow-all is passed.
    assert.match(dockerfile, /ENTRYPOINT \["deno", "run",.*"--allow-all".*"server\/raster\.ts"\]/)
    const cls = rasterBridgeClass(sample)
    assert.match(cls, /export class Raster extends Bridge/)
    assert.match(cls, /enableInternet = false/)
    assert.match(cls, /defaultPort = 8091/)
  } finally {
    await Deno.remove(root, { recursive: true })
  }
})

Deno.test('edge hatches cannot declare RASTER as a reserved environment or secret binding', () => {
  assert.throws(() => validateHatches([{
    name: 'conv',
    edge: { src: 'conv/edge.js', route: '/conversation', secrets: ['RASTER'], publicAttributes: {} },
  }]), /Invalid hatch environment binding: RASTER/)
})
