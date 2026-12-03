import assert from 'node:assert/strict'
import { computationDefinitions, computationPackages, type PackagedComputation } from './compute.ts'
import { ADMIN_SUBREQUESTS } from './edge-admin-queries.ts'
import { placeQueries, writeEdgeCompute } from './edge-compute.ts'

Deno.test('edge computations package private immutable Workers, static WASM and no database authority', async () => {
  const temporary = await Deno.makeTempDir({ prefix: 'edge-compute-' })
  const mecha = new URL('../../../libraries/mecha/', import.meta.url).pathname
  const omnishell = new URL('../../omnishell/', import.meta.url).pathname
  try {
    await Deno.mkdir(`${temporary}/app/.pronto`, { recursive: true })
    await Deno.writeTextFile(`${temporary}/app/program.js`, `export const reads=['source']; export const queries={source:'SELECT * FROM source'}; export const plan=()=>[]; export const finish=inputs=>({sink:inputs.source});`)
    await Deno.writeTextFile(`${temporary}/app/steps.ts`, `export const step=()=>({checkpoint:null,writes:{sink:[]},done:true});`)
    await Deno.writeFile(`${temporary}/app/shared.wasm`, new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))
    await Deno.writeTextFile(`${temporary}/app/.pronto/cluster.json`, JSON.stringify({ computations: ['copy', 'second'].map(name => ({ name, file: 'program.js', ...(name === 'second' ? { steps: 'steps.ts' } : {}), wasm: ['shared.wasm'], to: ['sink'], ...(name === 'copy' ? { sinkWrites: { sink: 'upsert' } } : {}) })) }))
    const programs = await computationPackages(`${temporary}/app`, mecha)
    const { compute: output, queries } = await writeEdgeCompute(`${temporary}/release`, mecha, omnishell, programs, 'fixture')
    assert.equal(output?.services[0].binding, 'COMPUTE')
    assert.deepEqual(output?.paged, ['copy', 'second'])
    assert.match(output!.services[0].service, /^fixture-compute-[a-f0-9]{12}$/)
    assert.notEqual(output!.definitions[0].version, programs[0].version)
    const directory = `${temporary}/release/compute`
    const query = JSON.parse(await Deno.readTextFile(`${directory}/queries/wrangler.jsonc`))
    const execution = JSON.parse(await Deno.readTextFile(`${directory}/execution/wrangler.jsonc`))
    assert.equal(query.workers_dev, false)
    assert.equal(execution.workers_dev, false)
    assert.equal(query.preview_urls, false)
    assert.equal(execution.preview_urls, false)
    assert.equal(execution.services[0].service, query.name)
    assert.deepEqual(queries, { binding: 'QUERIES', service: query.name, deployment: 'compute/queries/wrangler.jsonc' })
    assert.deepEqual(JSON.parse(await Deno.readTextFile(`${temporary}/release/src/queries.json`)), queries)
    assert.deepEqual(output!.deployments, ['compute/execution/wrangler.jsonc'])
    assert.equal(query.r2_buckets, undefined)
    assert.doesNotMatch(await Deno.readTextFile(`${directory}/queries/worker.js`), /admin\/analytics/)
    assert.equal(query.containers, undefined)
    assert.equal(execution.containers, undefined)
    const source = await Deno.readTextFile(`${directory}/execution/worker.js`)
    assert.match(source, /shared\.wasm/)
    assert.doesNotMatch(JSON.stringify(output) + source, /DATABASE_URL|JWT_SECRET|IMPORT_TOKEN/)
    const files = []
    for await (const file of Deno.readDir(`${directory}/execution/wasm`)) files.push(file.name)
    assert.deepEqual(files, ['shared.wasm'])
    const declarations = JSON.parse(await Deno.readTextFile(`${directory}/queries/programs.json`))
    assert.equal(declarations[0].version, output!.definitions[0].version)
    assert.equal(declarations[0].spec.file, 'copy.js')
    assert.deepEqual(output!.definitions[0].sinkWrites, { sink: 'upsert' })
    assert.deepEqual(declarations[0].spec.sinkWrites, { sink: 'upsert' })
    assert.equal(output!.definitions[1].sinkWrites, undefined)
    assert.equal(declarations[0].paged, true)
    assert.equal(declarations[1].paged, true)
    const { compute: repeated } = await writeEdgeCompute(`${temporary}/repeat`, mecha, omnishell, programs, 'fixture')
    assert.equal(repeated!.services[0].service, output!.services[0].service)
    await Deno.writeTextFile(`${temporary}/app/program.js`, `export const reads=['source']; export const queries={source:'SELECT * FROM source'}; export const plan=()=>[]; export const finish=inputs=>({sink:inputs.source.map(row=>row)});`)
    // A changed emitter must not overwrite a companion even when admission versions stay equal.
    const changed = (await computationPackages(`${temporary}/app`, mecha)).map((p, i) => ({ ...p, version: programs[i].version }))
    const { compute: emitted } = await writeEdgeCompute(`${temporary}/emitted`, mecha, omnishell, changed, 'fixture')
    assert.deepEqual(emitted!.definitions, output!.definitions)
    assert.notEqual(emitted!.services[0].service, output!.services[0].service)
    await Deno.writeTextFile(`${temporary}/app/steps.ts`, `export const step=()=>({checkpoint:1,writes:{sink:[]},done:true});`)
    const { compute: stepsChanged } = await writeEdgeCompute(`${temporary}/changed-steps`, mecha, omnishell, programs, 'fixture')
    assert.notEqual(stepsChanged!.definitions[1].version, output!.definitions[1].version)
    assert.notEqual(stepsChanged!.services[0].service, output!.services[0].service)
    await Deno.mkdir(`${temporary}/conflict`)
    await Deno.writeFile(`${temporary}/conflict/shared.wasm`, new Uint8Array([1]))
    const conflict = { ...programs[0], spec: { ...programs[0].spec, wasm: [`${temporary}/conflict/shared.wasm`] } }
    await assert.rejects(() => writeEdgeCompute(`${temporary}/bad`, mecha, omnishell, [...programs, conflict], 'fixture'), /WASM artifact name collision/)
  } finally { await Deno.remove(temporary, { recursive: true }) }
})

// One DuckDB per app: Admin's queries ride the computations' query Worker, and
// an app with Admin alone gets that Worker without looking like `compute`,
// which would bind a coordinator and require a reader it never builds.
Deno.test('Admin shares the query Worker, which an app without computations deploys alone', async () => {
  const temporary = await Deno.makeTempDir({ prefix: 'edge-queries-' })
  const mecha = new URL('../../../libraries/mecha/', import.meta.url).pathname
  const omnishell = new URL('../../omnishell/', import.meta.url).pathname
  const admin = { bucket: 'fixture-events', columns: 'message_id VARCHAR NOT NULL', dedup: 'SELECT * FROM lake.events', funnels: { signup: 'SELECT 1 AS step' } }
  try {
    const alone = await writeEdgeCompute(`${temporary}/alone`, mecha, omnishell, [], 'fixture', admin)
    assert.equal(alone.compute, undefined)
    await assert.rejects(Deno.stat(`${temporary}/alone/src/compute.json`), Deno.errors.NotFound)
    await assert.rejects(Deno.stat(`${temporary}/alone/compute/execution`), Deno.errors.NotFound)
    const config = JSON.parse(await Deno.readTextFile(`${temporary}/alone/compute/queries/wrangler.jsonc`))
    assert.deepEqual(alone.queries, { binding: 'QUERIES', service: config.name, deployment: 'compute/queries/wrangler.jsonc' })
    assert.match(config.name, /^fixture-queries-[a-f0-9]{12}$/)
    assert.deepEqual(config.r2_buckets, [{ binding: 'EVENTS', bucket_name: 'fixture-events' }])
    assert.equal(config.workers_dev, false)
    assert.deepEqual(config.limits, { cpu_ms: 300000, subrequests: ADMIN_SUBREQUESTS })
    assert.deepEqual(JSON.parse(await Deno.readTextFile(`${temporary}/alone/compute/queries/admin.json`)), admin)
    const worker = await Deno.readTextFile(`${temporary}/alone/compute/queries/worker.js`)
    assert.match(worker, /\/admin\/analytics/)
    assert.match(worker, /locationHint:\w+\.EVENTS_LOCATION/)
    assert.match(worker, /caches\.default/)
    assert.doesNotMatch(worker, /\/paged/)
    await Deno.mkdir(`${temporary}/app/.pronto`, { recursive: true })
    await Deno.writeTextFile(`${temporary}/app/program.js`, `export const reads=['source']; export const queries={source:'SELECT * FROM source'}; export const plan=()=>[]; export const finish=inputs=>({sink:inputs.source});`)
    await Deno.writeTextFile(`${temporary}/app/.pronto/cluster.json`, JSON.stringify({ computations: [{ name: 'copy', file: 'program.js', wasm: [], to: ['sink'] }] }))
    const shared = await writeEdgeCompute(`${temporary}/shared`, mecha, omnishell, await computationPackages(`${temporary}/app`, mecha), 'fixture', admin)
    const sharedWorker = await Deno.readTextFile(`${temporary}/shared/compute/queries/worker.js`)
    assert.match(sharedWorker, /\/admin\/analytics/)
    assert.match(sharedWorker, /\/paged/)
    const execution = JSON.parse(await Deno.readTextFile(`${temporary}/shared/compute/execution/wrangler.jsonc`))
    assert.deepEqual(execution.services, [{ binding: 'QUERIES', service: shared.queries!.service }])
    assert.deepEqual(shared.compute!.deployments, ['compute/execution/wrangler.jsonc'])
    assert.deepEqual(await writeEdgeCompute(`${temporary}/none`, mecha, omnishell, [], 'fixture'), {})
  } finally { await Deno.remove(temporary, { recursive: true }) }
})

// The Admin object read Snapcards' ENAM bucket from wherever its first
// request created it, 364 objects for a week in 5.1 s; Worker placement
// (`placement.region`, smart) moves only fetch handlers, never that object.
Deno.test('publishing hints the Admin object to the events bucket\'s location', async () => {
  const temporary = await Deno.makeTempDir({ prefix: 'edge-place-' })
  try {
    const config = `${temporary}/wrangler.jsonc`
    const asked: string[][] = []
    const reporting = (location: unknown) => (args: string[]) => { asked.push(args); return Promise.resolve(JSON.stringify({ name: 'fixture-events', location })) }
    await Deno.writeTextFile(config, JSON.stringify({ name: 'fixture-queries-0', r2_buckets: [{ binding: 'EVENTS', bucket_name: 'fixture-events' }] }))
    assert.equal(await placeQueries(config, reporting('ENAM')), 'enam')
    assert.deepEqual(asked, [['r2', 'bucket', 'info', 'fixture-events', '--json']])
    assert.deepEqual(JSON.parse(await Deno.readTextFile(config)).vars, { EVENTS_LOCATION: 'enam' })
    await assert.rejects(placeQueries(config, reporting('(unknown)')), /reports the events bucket fixture-events at "\(unknown\)"/)
    await Deno.writeTextFile(config, JSON.stringify({ name: 'fixture-queries-0' }))
    assert.equal(await placeQueries(config, () => Promise.reject(new Error('no bucket to ask about'))), undefined)
    assert.equal(JSON.parse(await Deno.readTextFile(config)).vars, undefined)
  } finally { await Deno.remove(temporary, { recursive: true }) }
})

Deno.test('sink publication modes survive computation definition packaging', () => {
  const program: PackagedComputation = {
    version: 'v1', reads: ['source'], queries: {}, compiled: {},
    spec: { name: 'history', file: 'program.js', to: ['history', 'current'], wasm: [], sinkWrites: { history: 'upsert', current: 'replace' } },
  }
  assert.deepEqual(computationDefinitions([program]), [{
    name: 'history', version: 'v1', reads: ['source'], to: ['history', 'current'], sinkWrites: { history: 'upsert', current: 'replace' },
  }])
})
