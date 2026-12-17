import { duckdbDistribution, duckdbExtension } from './duckdb-assets.ts'
import * as path from 'node:path'
import { encodeBase64 } from '@std/encoding/base64'
import { renderComputeMachines } from './edge-machines.ts'
import { batchMachine } from '../compute/machine.ts'

type Spec = { name: string; file: string; wasm: string[]; risingwave?: string; steps?: string; to: string[]; sinkWrites?: Record<string, 'replace' | 'upsert'>; onComplete?: string; [key: string]: unknown }
export type PackagedComputation = { spec: Spec; compiled: object; reads: string[]; queries: Record<string, string>; queryStages?: Record<string, {sql: string; stages: {name: string; sql: string}[]}>; version: string }
const workerTrust = `if (globalThis.trustedTypes) trustedTypes.createPolicy('default', { createScript(source, _type, sink) { if (sink !== 'eval' && sink !== 'Function') throw new TypeError('untrusted worker script sink: ' + sink); return source; } });\n`
const inside = (root: string, file: string) => {
  if (path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) throw new Error(`unsafe computation file: ${file}`)
  return path.join(root, file)
}
export async function computationPackages(app: string, mecha: string): Promise<PackagedComputation[]> {
  const cluster = JSON.parse(await Deno.readTextFile(path.join(app, '.pronto/cluster.json')))
  if (!Array.isArray(cluster.computations)) throw new Error('generate this app before packaging its computations')
  if (!cluster.computations.length) return []
  const specs = cluster.computations.map((s: Spec) => ({ ...s, file: inside(app, s.file), wasm: s.wasm.map((f) => inside(app, f)), ...(s.risingwave ? { risingwave: inside(app, s.risingwave) } : {}), ...(s.steps ? { steps: inside(app, s.steps) } : {}) }))
  const result = await new Deno.Command(Deno.execPath(), {
    args: ['run', '-A', '--unstable-worker-options', '--config', path.join(mecha, 'services/compute/deno.json'), path.join(mecha, 'services/compute/snapshot-service.ts'), '--package'],
    env: { COMPUTATIONS: JSON.stringify(specs) }, stdout: 'piped', stderr: 'inherit',
  }).output()
  if (!result.success) throw new Error('computation admission failed')
  return JSON.parse(new TextDecoder().decode(result.stdout))
}
export const computationDefinitions = (programs: PackagedComputation[]) => programs.map(({ spec, reads, version }) => ({
  name: spec.name, version, reads, to: spec.to, ...(spec.onComplete ? { onComplete: spec.onComplete } : {}),
  ...(spec.sinkWrites ? { sinkWrites: spec.sinkWrites } : {}),
}))
export async function computationMachine(omnishell: string): Promise<string> {
  const work = await Deno.makeTempDir({ prefix: 'compute-machine-' })
  try {
    await Deno.copyFile(new URL('../compute/rules.js', import.meta.url), path.join(work, 'rules.js'))
    return await renderComputeMachines('duckstream', work, omnishell, { compute_batch: { reducer: batchMachine.machine as any, rules: 'rules.js' } })
  } finally { await Deno.remove(work, { recursive: true }) }
}
export async function browserComputations(programs: PackagedComputation[], mecha: string) {
  if (!programs.length) return undefined
  const gzip = async (bytes: Uint8Array<ArrayBuffer>) => encodeBase64(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('gzip'))).bytes())
  const work = await Deno.makeTempDir({ prefix: 'compute-browser-' })
  const bundle = async (file: string) => {
    const dest = path.join(work, `${path.basename(file)}.js`)
    const result = await new Deno.Command(Deno.execPath(), { args: ['bundle', '--platform', 'browser', '--format', 'esm', '--config', path.join(mecha, 'services/compute/deno.json'), '--frozen', '--output', dest, file], stdout: 'inherit', stderr: 'inherit' }).output()
    if (!result.success) throw new Error(`browser computation worker failed: ${file}`)
    return await gzip(new TextEncoder().encode(workerTrust + await Deno.readTextFile(dest)))
  }
  try {
    const dist = await duckdbDistribution()
    return {
      programs: await Promise.all(programs.map(async (p) => ({ ...p, wasm: Object.fromEntries(await Promise.all(p.spec.wasm.map(async (file) => [path.basename(file, '.wasm'), encodeBase64(await Deno.readFile(file))]))) }))),
      assets: {
        json: await gzip(await duckdbExtension('json')),
        icu: await gzip(await duckdbExtension('icu')),
        duckdb: await gzip(new TextEncoder().encode(workerTrust + await Deno.readTextFile(path.join(dist, 'duckdb-browser-eh.worker.js')))),
        wasm: await gzip(await Deno.readFile(path.join(dist, 'duckdb-eh.wasm'))),
        cage: await bundle(path.join(mecha, 'services/compute/cage.ts')),
        job: await bundle(path.join(mecha, 'services/compute/job.ts')),
      },
    }
  } finally { await Deno.remove(work, { recursive: true }) }
}
