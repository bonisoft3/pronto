import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { computationDefinitions, computationMachine, type PackagedComputation } from './compute.ts'
import { PRONTO_RUNTIME_CLOUDFLARE_WORKER_COMPATIBILITY_DATE } from './cloudflare-runtime.ts'
import { ADMIN_SUBREQUESTS, type AdminQueries } from './edge-admin-queries.ts'

const digest = async (bytes: Uint8Array<ArrayBuffer>) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('')
const textDigest = (text: string) => digest(new TextEncoder().encode(text))
const modulePath = (from: string, file: string) => {
  const relative = path.relative(from, file).replaceAll('\\', '/')
  return relative.startsWith('.') ? relative : `./${relative}`
}
async function command(args: string[]) {
  const result = await new Deno.Command(Deno.execPath(), { args, stdout: 'piped', stderr: 'inherit' }).output()
  if (!result.success) throw new Error(`edge computation packaging failed: deno ${args.join(' ')}`)
  return new TextDecoder().decode(result.stdout)
}

/** The query Worker's service, which src/queries.json names for publish-edge.ts. */
export type EdgeQueries = { binding: 'QUERIES'; service: string; deployment: string }
/** Admin's declared queries over the app's events bucket. */
export type EdgeAdminQueries = AdminQueries & { bucket: string }

/** Immutable private Workers: the app's one DuckDB query Worker, serving its
 * computations and its Admin, and the computations' execution Worker, which
 * isolates PGlite, SQL and the pure computation realm. An app with Admin and
 * no computations deploys the query Worker alone. */
export async function writeEdgeCompute(out: string, mecha: string, omnishell: string, programs: PackagedComputation[], name: string, admin?: EdgeAdminQueries) {
  if (!programs.length && !admin) return {}
  await Deno.mkdir(out, { recursive: true })
  out = await Deno.realPath(out)
  mecha = await Deno.realPath(mecha)
  const directory = path.join(out, 'compute')
  const queryDirectory = path.join(directory, 'queries')
  const executionDirectory = path.join(directory, 'execution')
  await Deno.mkdir(queryDirectory, { recursive: true })
  await Deno.mkdir(path.join(out, 'src'), { recursive: true })
  const { packageDuckDB } = await import(pathToFileURL(path.join(mecha, 'packages/duckdb-workerd/build.ts')).href)
  const engine = await packageDuckDB(path.join(queryDirectory, 'duckdb'))
  const edge = path.join(mecha, 'packages/mecha-edge/src')
  const runtime = path.join(mecha, 'services/compute')
  const computed = programs.length ? await writeExecution(out, mecha, omnishell, programs, engine.fingerprint, directory, executionDirectory, edge, runtime) : undefined
  if (computed) await Deno.writeTextFile(path.join(queryDirectory, 'programs.json'), JSON.stringify(computed.queryPrograms))
  if (admin) await Deno.writeTextFile(path.join(queryDirectory, 'admin.json'), JSON.stringify({ bucket: admin.bucket, columns: admin.columns, dedup: admin.dedup, funnels: admin.funnels }))
  await Deno.writeTextFile(path.join(queryDirectory, 'entry.ts'), queryEntry(queryDirectory, edge, !!computed, !!admin))
  const workers = computed ? [queryDirectory, executionDirectory] : [queryDirectory]
  for (const dir of workers) {
    await command(['bundle', '--frozen', '--config', path.join(runtime, 'deno.json'), '--platform', 'browser', '--format', 'esm', '--minify', '--external', '*.wasm', '--external', './duckdb/runtime.js', '--output', path.join(dir, 'worker.js'), path.join(dir, 'entry.ts')])
    await Deno.remove(path.join(dir, 'entry.ts'))
  }
  const common = {
    main: 'worker.js', compatibility_date: PRONTO_RUNTIME_CLOUDFLARE_WORKER_COMPATIBILITY_DATE, workers_dev: false, preview_urls: false,
    observability: { enabled: true }, limits: { cpu_ms: 300000 },
    rules: [{ type: 'CompiledWasm', globs: ['**/*.wasm'], fallthrough: false }],
  }
  const queryConfig = {
    ...common,
    durable_objects: { bindings: [{ name: 'QUERIES', class_name: 'Queries' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['Queries'] }],
    ...(admin ? { r2_buckets: [{ binding: 'EVENTS', bucket_name: admin.bucket }], limits: { ...common.limits, subrequests: ADMIN_SUBREQUESTS } } : {}),
  }
  const computeConfig = {
    ...common,
    durable_objects: { bindings: [{ name: 'COMPUTATIONS', class_name: 'Compute' }] },
    migrations: [{ tag: 'v1', new_sqlite_classes: ['Compute'] }],
  }
  const release = (await textDigest(JSON.stringify([
    engine.fingerprint, queryConfig, ...(computed ? [computeConfig] : []),
    ...await Promise.all(workers.map(dir => Deno.readFile(path.join(dir, 'worker.js')).then(digest))),
    ...(computed?.wasm ?? []),
  ]))).slice(0, 12)
  const queryName = `${name.slice(0, 40)}-queries-${release}`
  await Deno.writeTextFile(path.join(queryDirectory, 'wrangler.jsonc'), JSON.stringify({ ...queryConfig, name: queryName }, null, 2))
  const queries: EdgeQueries = { binding: 'QUERIES', service: queryName, deployment: 'compute/queries/wrangler.jsonc' }
  await Deno.writeTextFile(path.join(out, 'src/queries.json'), JSON.stringify(queries))
  if (!computed) return { queries }
  const computeName = `${name.slice(0, 40)}-compute-${release}`
  await Deno.writeTextFile(path.join(executionDirectory, 'wrangler.jsonc'), JSON.stringify({
    ...computeConfig, name: computeName, services: [{ binding: 'QUERIES', service: queryName }],
  }, null, 2))
  const compute = {
    definitions: computationDefinitions(computed.packaged),
    paged: computed.packaged.map(p => p.spec.name),
    services: [{ binding: 'COMPUTE', service: computeName }],
    deployments: ['compute/execution/wrangler.jsonc'],
  }
  await Deno.writeTextFile(path.join(out, 'src/compute.json'), JSON.stringify(compute))
  return { queries, compute }
}

/** R2's location hints, each also a Durable Object's. */
const BUCKET_LOCATIONS = ['wnam', 'enam', 'weur', 'eeur', 'apac', 'oc']

/** Hints the query Worker's Admin object, which reads the events bucket, to
 * the bucket's location as wrangler reports it: Worker placement moves only
 * fetch handlers, and an object stays where its first `get()` creates it.
 * Answers the hint, or nothing for a query Worker without Admin. */
export async function placeQueries(config: string, wrangler: (args: string[]) => Promise<string>): Promise<string | undefined> {
  const settings = JSON.parse(await Deno.readTextFile(config)) as { r2_buckets?: { binding: string; bucket_name: string }[]; vars?: Record<string, string> }
  const bucket = settings.r2_buckets?.find(b => b.binding === 'EVENTS')?.bucket_name
  if (!bucket) return undefined
  const { location } = JSON.parse(await wrangler(['r2', 'bucket', 'info', bucket, '--json'])) as { location?: unknown }
  const hint = typeof location === 'string' ? location.toLowerCase() : ''
  if (!BUCKET_LOCATIONS.includes(hint)) throw new Error(`wrangler reports the events bucket ${bucket} at ${JSON.stringify(location)}, none of R2's locations (${BUCKET_LOCATIONS.join(', ')})`)
  await Deno.writeTextFile(config, JSON.stringify({ ...settings, vars: { ...settings.vars, EVENTS_LOCATION: hint } }, null, 2))
  return hint
}

/** /execute and /paged for computations and /admin/analytics for Admin, each
 * on its own object; Admin's queries run one at a time. */
function queryEntry(queryDirectory: string, edge: string, computations: boolean, admin: boolean) {
  const imports = [
    "import { createDuckDB } from './duckdb/runtime.js';",
    ...computations ? [
      `import { snapshotQuery } from ${JSON.stringify(modulePath(queryDirectory, path.join(edge, 'snapshot-query.ts')))};`,
      `import { pagedQueryAction } from ${JSON.stringify(modulePath(queryDirectory, path.join(edge, 'paged-query-action.ts')))};`,
      "import programs from './programs.json' with {type:'json'};",
    ] : [],
    ...admin ? [
      `import { adminAnalytics, ADMIN_READABLE, ADMIN_MEMORY } from ${JSON.stringify(modulePath(queryDirectory, fileURLToPath(new URL('edge-admin-queries.ts', import.meta.url))))};`,
      "import adminQueries from './admin.json' with {type:'json'};",
    ] : [],
  ]
  const adminRoute = `    if(path==='/admin/analytics'){
      const run=()=>adminAnalytics(request,{bucket:this.env.EVENTS,name:adminQueries.bucket,cache:caches.default},()=>this.admin??=this.ctx.blockConcurrencyWhile(()=>createDuckDB({readable:ADMIN_READABLE,memoryLimit:ADMIN_MEMORY})),adminQueries);
      const result=this.pending.then(run,run);this.pending=result.then(()=>undefined,()=>undefined);
      try { return await result; } catch(error) { return new Response(error instanceof Error ? error.message : String(error),{status:500}); }
    }
`
  const computationRoutes = `    if(path!=='/execute'&&path!=='/paged')return new Response(null,{status:404});
    try {
      const body=await request.json();
      const db=await this.open(path==='/paged');
      return Response.json(path==='/paged'?await pagedQueryAction(db,programs,body):await snapshotQuery(db,programs,body));
    } catch(error) { return new Response(error instanceof Error ? error.message : String(error),{status:500}); }
`
  const computationObjects = `  const key=url.pathname==='/paged'?url.searchParams.get('key'):null;
  if(url.pathname==='/paged'&&(!key||key.length>4096))return new Response('missing capture key',{status:400});
  let name='queries';
  if(key){
    let parsed;try{parsed=JSON.parse(key);}catch{parsed=null;}
    name=Array.isArray(parsed)&&typeof parsed[0]==='string'&&parsed[0]?'paged:'+parsed[0]:'paged:'+key;
  }
  return env.QUERIES.get(env.QUERIES.idFromName(name)).fetch(request);
`
  return `${imports.join('\n')}
export class Queries {
  constructor(ctx,env){this.ctx=ctx;this.env=env;this.ready=null;this.mode=null;this.admin=null;this.pending=Promise.resolve();}
  open(paged){
    if(this.mode!==null&&this.mode!==paged)throw new Error('query object mode differs');
    this.mode=paged;
    return this.ready??=this.ctx.blockConcurrencyWhile(()=>createDuckDB(paged
      ?{storage:this.ctx.storage.sql,memoryLimit:'32MB',maxDatabaseBytes:4*1024**3,maxTemporaryBytes:1024**3}
      :{memoryLimit:'80MB'}));
  }
  async fetch(request){
    if(request.method!=='POST')return new Response(null,{status:404});
    const path=new URL(request.url).pathname;
${admin ? adminRoute : ''}${computations ? computationRoutes : '    return new Response(null,{status:404});\n'}  }
}
export default {fetch(request,env){
  const url=new URL(request.url);
${admin ? `  if(url.pathname==='/admin/analytics'){
    if(!env.EVENTS_LOCATION)throw new Error('the query Worker has no EVENTS_LOCATION: publish it with publish-edge.ts, which places it');
    return env.QUERIES.get(env.QUERIES.idFromName('admin'),{locationHint:env.EVENTS_LOCATION}).fetch(request);
  }
` : ''}${computations ? computationObjects : '  return new Response(null,{status:404});\n'}}};
`
}

/** The computations' pure factories and the execution Worker's entry, versioned by the host that runs them. */
async function writeExecution(out: string, mecha: string, omnishell: string, programs: PackagedComputation[], engine: string, directory: string, executionDirectory: string, edge: string, runtime: string) {
  await Deno.mkdir(executionDirectory, { recursive: true })
  await Deno.writeTextFile(path.join(out, 'src/compute-machine.js'), await computationMachine(omnishell))
  // Every local module the Workers import, whatever files this mecha version splits them into.
  const graph = async (entry: string) => (JSON.parse(await command(['info', '--json', '--frozen', '--config', path.join(runtime, 'deno.json'), entry])) as
    { modules: { specifier: string }[] }).modules.map(module => module.specifier).filter(specifier => specifier.startsWith('file:')).map(specifier => fileURLToPath(specifier))
  const roots = [...['snapshot-query.ts', 'snapshot-compute.ts', 'paged-query-action.ts', 'paged-compute.ts', 'paged-transport.ts'].map(file => path.join(edge, file)),
    path.join(runtime, 'static-build.ts')]
  const hostFiles = [
    ...[...new Set((await Promise.all(roots.map(graph))).flat())].sort(),
    fileURLToPath(new URL('edge-compute.ts', import.meta.url)),
    ...['mise.toml', 'mise.lock'].map(file => path.join(mecha, 'packages/pglite-workerd', file)),
  ]
  const stepSources: (string | null)[] = []
  for (const [index, program] of programs.entries()) {
    if (!program.spec.steps) { stepSources.push(null); continue }
    const entry = path.join(directory, `steps-${index}.ts`)
    const output = path.join(directory, `steps-${index}.js`)
    await Deno.writeTextFile(entry, `import {step} from ${JSON.stringify(modulePath(directory, program.spec.steps))};
export const reads=[]; export const queries={}; export const plan=(host,_seed,state)=>step(host,state); export const finish=()=>({});`)
    try {
      await command(['bundle', '--frozen', '--config', path.join(runtime, 'deno.json'), '--platform', 'browser', '--format', 'esm', '--minify', '--output', output, entry])
      stepSources.push(await Deno.readTextFile(output))
    } finally {
      await Deno.remove(entry)
      await Deno.remove(output).catch(error => { if (!(error instanceof Deno.errors.NotFound)) throw error })
    }
  }
  const host = await textDigest(JSON.stringify([Deno.version.deno, engine, stepSources, ...await Promise.all(hostFiles.map(async file => digest(await Deno.readFile(file))))]))
  const packaged = await Promise.all(programs.map(async p => ({ ...p, version: await textDigest(JSON.stringify([p.version, host])) })))
  const buildInput = path.join(directory, 'build-input.json')
  const buildScript = path.join(directory, 'build-static.ts')
  await Deno.writeTextFile(buildInput, JSON.stringify(packaged.map((p,i) => ({ compiled: p.compiled, steps: stepSources[i], file: p.spec.file, endowments: p.spec.endowments ?? [] }))))
  await Deno.writeTextFile(buildScript, `import { staticFactory } from ${JSON.stringify(modulePath(directory, path.join(runtime, 'static-build.ts')))};
import { compile } from ${JSON.stringify(modulePath(directory, path.join(runtime, 'workers.ts')))};
const inputs=JSON.parse(await Deno.readTextFile(new URL('./build-input.json',import.meta.url)));
console.log(JSON.stringify(inputs.map(p=>({factory:staticFactory(p.compiled,p.file,p.endowments),steps:p.steps===null?null:staticFactory(compile(p.file,p.steps),p.file,p.endowments)}))));
`)
  let factories: {factory: string; steps: string | null}[]
  try {
    factories = JSON.parse(await command(['run', '-A', '--frozen', '--config', path.join(runtime, 'deno.json'), buildScript]))
  } finally {
    await Deno.remove(buildScript)
    await Deno.remove(buildInput)
  }
  const sharedWasm = new Map<string, { bytes: Uint8Array<ArrayBuffer>; variable: string }>()
  const imports: string[] = []
  const entries: string[] = []
  const queryPrograms = []
  for (const [index, p] of packaged.entries()) {
    const wasm: string[] = []
    for (const file of p.spec.wasm) {
      const base = path.basename(file)
      if (!/^[A-Za-z0-9_-]+\.wasm$/.test(base)) throw new Error(`invalid WASM artifact name: ${base}`)
      const bytes = await Deno.readFile(file)
      let previous = sharedWasm.get(base)
      if (previous && (previous.bytes.length !== bytes.length || !previous.bytes.every((byte, i) => byte === bytes[i]))) throw new Error(`WASM artifact name collision: ${base}`)
      if (!previous) {
        previous = { bytes, variable: `wasm${sharedWasm.size}` }
        sharedWasm.set(base, previous)
        await Deno.mkdir(path.join(executionDirectory, 'wasm'), { recursive: true })
        await Deno.writeFile(path.join(executionDirectory, 'wasm', base), bytes)
        imports.push(`import ${previous.variable} from './wasm/${base}';`)
      }
      wasm.push(`${JSON.stringify(path.basename(base, '.wasm'))}:${previous.variable}`)
    }
    const { name: computation, to, endowments, types, queryTypes, sinkTypes, sinkWrites } = p.spec
    const contract = { paged: true, version: p.version, reads: p.reads, queries: p.queries, ...(p.queryStages ? { queryStages: p.queryStages } : {}), spec: { name: computation, file: `${computation}.js`, to, endowments, types, queryTypes, sinkTypes, sinkWrites } }
    queryPrograms.push(contract)
    entries.push(`{...${JSON.stringify(contract)},factory:${factories[index].factory},${factories[index].steps ? `steps:${factories[index].steps},` : ""}wasm:{${wasm.join(',')}}}`)
  }
  await Deno.writeTextFile(path.join(executionDirectory, 'programs.js'), `${imports.join('\n')}\nexport default [${entries.join(',\n')}];\n`)
  await Deno.writeTextFile(path.join(executionDirectory, 'entry.ts'), `import { computeSnapshot } from ${JSON.stringify(modulePath(executionDirectory, path.join(edge, 'snapshot-compute.ts')))};
import { pagedComputeStep } from ${JSON.stringify(modulePath(executionDirectory, path.join(edge, 'paged-compute.ts')))};
import { pagedRequest } from ${JSON.stringify(modulePath(executionDirectory, path.join(edge, 'paged-transport.ts')))};
import programs from './programs.js';
export class Compute {
  constructor(_ctx,env){this.env=env;this.pending=Promise.resolve();}
  async fetch(request){
    const path=new URL(request.url).pathname;
    if(request.method!=='POST'||(path!=='/execute'&&path!=='/paged'))return new Response(null,{status:404});
    try {
      const body=await request.json();
      const run=()=>path==='/execute'?computeSnapshot(programs,this.env.QUERIES,body)
        :body.action==='step'?pagedComputeStep(programs,this.env.QUERIES,body.capture)
        :pagedRequest(this.env.QUERIES,body);
      const result=this.pending.then(run,run);this.pending=result.then(()=>undefined,()=>undefined);
      return Response.json(await result);
    } catch(error) { return new Response(error instanceof Error ? error.message : String(error),{status:500}); }
  }
}
export default {fetch(request,env){return env.COMPUTATIONS.get(env.COMPUTATIONS.idFromName('compute')).fetch(request);}};
`)
  const wasm = await Promise.all([...sharedWasm].map(async ([file, { bytes }]) => [file, await digest(bytes)]))
  return { packaged, queryPrograms, wasm }
}
