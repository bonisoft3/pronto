// A settled source and derived snapshot for portable releases. The page and
// edge runtime continue snapshot computations after this bootstrap.
//
//   deno run -A --config bundle/deno.json bundle/derived.ts <appDir> --tables <t,...> --streams <s,...> --out <file> [--timeout <seconds>]
//
// --tables are the source and derived tables to export; --streams are the ids the transform runs
// them under. The cluster is the app's compose under a project of its own,
// built as `sayt launch` builds it, and it is torn down after, settled or not.
//
// Settlement requires unchanged committed rows for a settlement margin,
// started inputs, drained bus groups, and
// completed computations. Successful no-op reads leave the quiet window open;
// outstanding pipeline work blocks export. The export's rows and fingerprint
// share one database snapshot, checked again before the file is written.
import * as path from 'node:path'

const MARGIN = 15
const POLL = 5

function fail(msg: string): never {
  console.error(`derived: ${msg}`)
  Deno.exit(1)
}

const ident = (s: string) => `"${s.replaceAll('"', '""')}"`

/** `text` dollar-quoted under a tag it does not contain. */
export function dollar(text: string): string {
  let tag = '$derived$'
  for (let n = 1; text.includes(tag); n++) tag = `$derived${n}$`
  return `${tag}${text}${tag}`
}

/** `tables`, each after every other one it references; a cycle is refused. */
export function dependencyOrder(tables: string[], refs: [string, string][]): string[] {
  const order: string[] = []
  const visiting = new Set<string>()
  const visit = (t: string, from: string[]) => {
    if (order.includes(t)) return
    if (visiting.has(t)) throw new Error(`the live tables reference each other in a cycle: ${[...from, t].join(' -> ')}`)
    visiting.add(t)
    for (const [child, parent] of refs) if (child === t && parent !== t && tables.includes(parent)) visit(parent, [...from, t])
    visiting.delete(t)
    order.push(t)
  }
  for (const t of [...tables].sort()) visit(t, [])
  return order
}

/** SQL replacing each table's rows with `rows[t]`, a JSON array of row
 * objects; `order` lists the tables as dependencyOrder does. */
export function derivedSql(order: string[], columns: Record<string, string[]>, rows: Record<string, string>): string {
  const relations = order.map((t) => `${literal(`public.${ident(t)}`)}::regclass`).join(', ')
  const lines = [
    'DECLARE saved pg_trigger[]; t pg_trigger;',
    'BEGIN',
    `SELECT coalesce(array_agg(g), '{}') INTO saved FROM pg_trigger g
      WHERE NOT g.tgisinternal AND g.tgenabled <> 'D' AND g.tgrelid = ANY(ARRAY[${relations}]);`,
    "FOREACH t IN ARRAY saved LOOP EXECUTE format('ALTER TABLE %s DISABLE TRIGGER %I', t.tgrelid::regclass, t.tgname); END LOOP;",
  ]
  for (const t of [...order].reverse()) lines.push(`DELETE FROM public.${ident(t)};`)
  for (const t of order) {
    const cols = columns[t].map(ident).join(', ')
    const selected = columns[t].map((c) => `r.${ident(c)}`).join(', ')
    lines.push(`INSERT INTO public.${ident(t)} (${cols}) SELECT ${selected} FROM json_populate_recordset(NULL::public.${ident(t)}, ${dollar(rows[t])}) AS r;`)
  }
  lines.push(
    'SET CONSTRAINTS ALL IMMEDIATE;',
    "FOREACH t IN ARRAY saved LOOP EXECUTE format('ALTER TABLE %s ENABLE %s TRIGGER %I', t.tgrelid::regclass, CASE t.tgenabled WHEN 'A' THEN 'ALWAYS' WHEN 'R' THEN 'REPLICA' ELSE '' END, t.tgname); END LOOP;",
    'END;',
  )
  return `-- The live tables as the settled container cluster holds them: ${order.join(', ')}.\nDO ${dollar(lines.join('\n'))};\n`
}

type Table = { schema: string; name: string }
export type Snapshot = { fingerprint: string; rows: Record<string, string> }
const literal = (s: string) => "'" + s.replaceAll("'", "''") + "'"

// pg_stat_user_tables omits pg_toast* only; pg_temp_* relations created by
// concurrent DuckDB/compute sessions cannot be read from another session.
export const SNAPSHOT_TABLES_SQL =
  "SELECT coalesce(json_agg(json_build_object('schema', u.schemaname, 'name', u.relname)), '[]') FROM pg_stat_user_tables u JOIN pg_class c ON c.oid = u.relid WHERE c.relpersistence <> 't' AND u.schemaname !~ '^pg_temp'"

/** Row JSON stays text through JavaScript so bigint and numeric stay exact. */
export function snapshotSql(all: Table[], selected: string[] = []): string {
  const fingerprints = all.map(({ schema, name }) => `SELECT ${literal(schema)} AS schema, ${literal(name)} AS name,
    coalesce((SELECT md5(string_agg(md5(r::text), '' ORDER BY md5(r::text))) FROM ${ident(schema)}.${ident(name)} r), md5('')) AS digest`)
  const rows = selected.map((name) => `SELECT ${literal(name)} AS name,
    (SELECT coalesce(json_agg(r ORDER BY r::text), '[]')::text FROM public.${ident(name)} r) AS rows`)
  return `SELECT json_build_object(
    'fingerprint', (${fingerprints.length ? `SELECT json_agg(f ORDER BY schema, name)::text FROM (${fingerprints.join(' UNION ALL ')}) f` : "SELECT '[]'"}),
    'rows', (${rows.length ? `SELECT json_object_agg(name, rows) FROM (${rows.join(' UNION ALL ')}) r` : "SELECT '{}'::json"}))`
}

type Metric = { name: string; labels: Record<string, string>; value: number }

type Input = {
  generate?: { batch_size?: number }
  http_server?: Record<string, unknown>
  redis_streams?: { url?: string }
  broker?: { inputs: Input[] }
  sequence?: { inputs: Input[] }
}
type Completion = 'single' | 'bus'
type Bus = { url: string; aliases: ReadonlySet<string> }

export function singleMessageInput(input: Input): boolean {
  return (input.generate !== undefined && (input.generate.batch_size ?? 1) === 1) || input.http_server !== undefined
}

export function inputCompletions(input: Input, stream: string, bus?: Bus, at = 'root.input'): Map<string, Completion> {
  if (input.broker) return new Map(input.broker.inputs.flatMap((child, i) => [...inputCompletions(child, stream, bus, `${at}.broker.inputs.${i}`)]))
  if (input.sequence) return new Map(input.sequence.inputs.flatMap((child) => [...inputCompletions(child, stream, bus, `${at}.sequence`)]))
  if (singleMessageInput(input)) return new Map([[`${stream}:${at}`, 'single']])
  if (input.redis_streams?.url && bus) {
    const url = new URL(input.redis_streams.url.replaceAll('${REDIS_URL}', bus.url))
    if (url.protocol === 'redis:' && !url.search && !url.hash && bus.aliases.has(url.hostname) && (url.port || '6379') === '6379' && ['', '/', '/0'].includes(url.pathname) && !url.username && !url.password) {
      return new Map([[`${stream}:${at}`, 'bus']])
    }
  }
  return new Map()
}

export function pipelineState(text: string, streams: string[], completions: ReadonlyMap<string, Completion> = new Map()): { waiting: string[]; active: string[]; failures: string } {
  const metrics: Metric[] = text.split('\n').filter((line) => line && !line.startsWith('#')).map((line) => {
    const match = /^(\w+)(?:\{(.*)\})?\s+(\S+)$/.exec(line)
    if (!match) throw new Error(`invalid transform metric: ${line}`)
    const labels: Record<string, string> = {}
    for (const label of (match[2] ?? '').matchAll(/(\w+)=("(?:[^"\\]|\\.)*")/g)) labels[label[1]] = JSON.parse(label[2])
    return { name: match[1], labels, value: Number(match[3]) }
  })
  const waiting: string[] = [], active: string[] = []
  for (const stream of streams) {
    const series = metrics.filter((m) => m.labels.stream === stream)
    const up = series.filter((m) => m.name === 'input_connection_up')
    if (up.length === 0 || up.some((m) => !(m.value > 0))) waiting.push(`stream ${stream} to start`)
    const count = (name: string, at: string) => {
      const samples = series.filter((m) => m.name === name && m.labels.path === at)
      if (samples.some((m) => !Number.isSafeInteger(m.value) || m.value < 0)) throw new Error(`stream ${stream}: invalid ${name}`)
      return samples.length ? samples.reduce((sum, m) => sum + m.value, 0) : undefined
    }
    const inputPaths = series.filter((m) => m.name === 'input_received').map((m) => m.labels.path)
    const leaves = [...new Set(inputPaths)].filter((at) => !inputPaths.some((child) => child.startsWith(`${at}.`)))
    const inputs = (name: string) => leaves.reduce((sum, at) => sum + (count(name, at) ?? 0), 0)
    const received = leaves.length ? inputs('input_received') : undefined
    if (received === undefined) {
      waiting.push(`stream ${stream} input metrics`)
      continue
    }
    const buffered = count('buffer_batch_received', 'root.buffer')
    if (buffered !== undefined) {
      if (buffered !== (count('buffer_latency_ns_count', 'root.buffer') ?? 0)) {
        active.push(`stream ${stream} buffer to drain`)
      }
    }
    let unfinished = false
    for (const at of leaves) {
      const first = `${at}.processors.0`
      const batches = count('processor_batch_received', first)
      const completed = count('input_latency_ns_count', at) ?? 0
      const kind = completions.get(`${stream}:${at}`)
      if (batches !== undefined) {
        unfinished ||= count('input_received', at) !== count('processor_received', first) || batches !== completed
      } else if (kind === 'single') {
        unfinished ||= count('input_received', at) !== completed
      } else if (kind !== 'bus') {
        throw new Error(`stream ${stream} exposes no batch-comparable completion metrics`)
      }
    }
    if (unfinished) active.push(`stream ${stream} to finish`)
  }
  const failures = metrics.filter((m) => /(?:_error|_connection_failed|_connection_lost)$/.test(m.name))
    .map((m) => JSON.stringify(m)).sort().join('\n')
  return { waiting, active, failures }
}

export class Settlement {
  private last = ''
  private since: number
  constructor(private window: number, now: number) { this.since = now }
  observe(state: { waiting: string[]; active: string[]; moving: string }, now: number): { quiet: number; settled: boolean } {
    if (state.waiting.length || state.moving !== this.last) this.since = now
    this.last = state.moving
    const quiet = (now - this.since) / 1000
    return { quiet, settled: !state.waiting.length && !state.active.length && quiet >= this.window }
  }
}

type Run = { ok: boolean; stdout: string; stderr: string }

async function run(cmd: string, args: string[], cwd: string): Promise<Run> {
  const out = await new Deno.Command(cmd, { args, cwd, stdin: 'null', stdout: 'piped', stderr: 'piped' }).output()
  return { ok: out.success, stdout: new TextDecoder().decode(out.stdout), stderr: new TextDecoder().decode(out.stderr) }
}

type Service = { command?: string[] | string; depends_on?: Record<string, unknown>; volumes_from?: string[]; environment?: Record<string, string>; build?: { context?: string; additional_contexts?: Record<string, string> }; develop?: { watch?: { path: string; target?: string }[] }; networks?: Record<string, { aliases?: string[] } | null> }

type Compose = { services: Record<string, Service>; [key: string]: unknown }

export function snapshotCompose(model: Compose): Compose {
  const snapshot = structuredClone(model)
  const dropped = Object.keys(snapshot.services).filter((name) =>
    name.endsWith('-risingwave') || name.endsWith('-rill') || name.endsWith('-lake') || name.endsWith('-vector') || name.endsWith('-mesh-events')
  )
  for (const name of dropped) delete snapshot.services[name]
  const hasComputations = Object.entries(snapshot.services).some(([name, service]) => name.endsWith('-compute') && Boolean(service.environment?.COMPUTATIONS))
  for (const [name, service] of Object.entries(snapshot.services)) {
    for (const dependency of dropped) if (service.depends_on) delete service.depends_on[dependency]
    if (service.volumes_from) service.volumes_from = service.volumes_from.filter((source) => !dropped.includes(source.split(':')[0]))
    for (const [context, source] of Object.entries(service.build?.additional_contexts ?? {})) {
      if (dropped.some((name) => source === `service:${name}`)) delete service.build!.additional_contexts![context]
    }
    if (name.endsWith('-compute') && service.environment?.COMPUTATIONS) {
      service.environment.DUCKSTREAM_ENGINE = 'duckdb-snapshot'
      delete service.environment.RISINGWAVE_URL
    }
    if (name.endsWith('-transform') && hasComputations) {
      const prefix = name.slice(0, -'-transform'.length)
      const groups: unknown = JSON.parse(service.environment!.CDC_GROUPS)
      if (!Array.isArray(groups) || !groups.every((group) => typeof group === 'string' && group.length > 0)) {
        throw new Error(`${name} requires a CDC_GROUPS array of consumer names`)
      }
      const computeGroup = service.environment?.COMPUTE_GROUP ?? `${prefix}-compute`
      service.environment = { ...service.environment, COMPUTE_GROUP: computeGroup, CDC_GROUPS: JSON.stringify([...new Set([...groups, computeGroup])].sort()) }
      if (!service.command) {
        const pipelines = (service.develop?.watch ?? []).map((w) => w.target).filter((t): t is string => Boolean(t?.startsWith('/pipelines/')))
        service.command = ['streams', '--no-api', '-r', '/cdc-trace.yaml', ...pipelines, '/compute-events.yaml']
      } else if (Array.isArray(service.command)) {
        if (!service.command.includes('/compute-events.yaml')) {
          service.command = [...service.command, '/compute-events.yaml']
        }
      } else {
        throw new Error(`${name} declares a string command; expected an argv array`)
      }
    }
  }
  return snapshot
}

/** Serializes an already-resolved `docker compose config --format json` model, which already escapes literal `$` as `$$`. */
export function serializeResolvedCompose(model: Compose): string {
  return JSON.stringify(model)
}

async function main() {
  const args = Deno.args.slice()
  const app = await Deno.realPath(args.shift() ?? fail('usage: derived.ts <appDir> --tables <t,...> --streams <s,...> --out <file> [--timeout <seconds>]'))
  const flags: Record<string, string> = {}
  while (args.length) {
    const flag = args.shift()!
    if (!['--tables', '--streams', '--out', '--timeout'].includes(flag)) fail(`unknown flag ${flag}`)
    flags[flag] = args.shift() ?? fail(`${flag} takes a value`)
  }
  const list = (s: string | undefined) => (s ?? '').split(',').filter((x) => x !== '')
  const tables = list(flags['--tables'])
  if (tables.length === 0) fail('--tables names the live tables to write')
  const streams = list(flags['--streams'])
  const out = path.resolve(flags['--out'] ?? fail('--out names the file to write'))
  const timeout = Number(flags['--timeout'] ?? 1800)
  if (!(timeout > 0)) fail(`--timeout is seconds, not ${flags['--timeout']}`)

  const project = `${path.basename(app)}-derived`.toLowerCase().replace(/[^a-z0-9_-]/g, '-')
  // Nothing on the host reads this cluster — every call is a compose exec —
  // so it comes up from the launch target's closure, which bayt writes
  // without the ports file: the door's host port stays the running launch's.
  const closure = path.join('.bayt', 'compose.launch.closure.yaml')
  await Deno.stat(path.join(app, closure)).catch(() => fail(`${closure} is not emitted; bayt writes it for the launch target`))
  let composeFile = closure
  const composeRun = (...a: string[]) => run('docker', ['compose', '-p', project, '-f', composeFile, ...a], app)
  const compose = async (...a: string[]) => {
    const r = await composeRun(...a)
    if (!r.ok) throw new Error(`docker compose ${a.join(' ')} failed:\n${r.stderr}`)
    return r.stdout
  }

  // The cluster's services as compose resolves them, picked by build context:
  // the cluster the app instantiates declares targets of the same names.
  const model = snapshotCompose(JSON.parse(await compose('config', '--format', 'json')) as Compose)
  const services = model.services
  const service = (target: string) =>
    Object.entries(services).find(([name, s]) => name.endsWith(`-${target}`) && s.build?.context === app)
  const database = service('database') ?? fail('the compose runs no database')
  // The closure's services carry the app's prefix, the launch entry too.
  const launch = Object.keys(services).find((name) => name.endsWith('-launch')) ?? fail('the closure runs no launch')
  const transform = service('transform')
  const redis = service('redis')
  const compute = service('compute')
  if (streams.length > 0 && (!transform || !redis)) fail('--streams names streams, and the compose runs no transform and bus')
  const computations = compute
    ? (JSON.parse(compute[1].environment?.COMPUTATIONS ?? fail(`${compute[0]} declares no COMPUTATIONS`)) as { name: string }[])
    : []
  const bus: Bus | undefined = redis && transform?.[1].environment?.REDIS_URL
    ? { url: transform[1].environment.REDIS_URL, aliases: new Set([redis[0], ...Object.values(redis[1].networks ?? {}).flatMap((n) => n?.aliases ?? [])]) }
    : undefined
  const hasComputeEvents = Boolean(compute && transform?.[1].environment?.COMPUTE_GROUP)
  const observedStreams = [...streams, ...(hasComputeEvents ? ['compute-events'] : [])]
  const completions = new Map<string, Completion>(hasComputeEvents ? [['compute-events:root.input', 'bus']] : [])
  if (transform) {
    for (const stream of streams) {
      const source = transform[1].develop?.watch?.find((w) => w.target === `/pipelines/${stream}.yaml`)
      if (!source) fail(`${transform[0]} declares no pipeline source for ${stream}`)
      const exported = await run('cue', ['export', source.path, '--out', 'json'], app)
      if (!exported.ok) throw new Error(`reading ${source.path} failed:\n${exported.stderr}`)
      const pipeline = JSON.parse(exported.stdout) as { input: Input }
      for (const [key, kind] of inputCompletions(pipeline.input, stream, bus)) completions.set(key, kind)
    }
  }
  const env = database[1].environment ?? {}
  const psql = (sql: string) =>
    compose('exec', '-T', database[0], 'psql', '-U', env.POSTGRES_USER ?? fail(`${database[0]} declares no POSTGRES_USER`),
      '-d', env.POSTGRES_DB ?? fail(`${database[0]} declares no POSTGRES_DB`), '-AtX', '-v', 'ON_ERROR_STOP=1', '-c', sql)
  const window = MARGIN

  const snapshot = async (selected: string[] = []): Promise<Snapshot> => {
    const all: Table[] = JSON.parse(await psql(SNAPSHOT_TABLES_SQL))
    return JSON.parse(await psql(snapshotSql(all, selected)))
  }

  async function state() {
    for (const line of (await compose('ps', '-a', '--format', 'json')).split('\n').filter((l) => l.trim())) {
      const c = JSON.parse(line) as { Service: string; State: string; ExitCode: number }
      if (c.State === 'restarting' || c.State === 'dead' || (c.State === 'exited' && c.ExitCode !== 0)) {
        throw new Error(`${c.Service} is ${c.State} (exit ${c.ExitCode}):\n${await compose('logs', '--tail', '40', c.Service)}`)
      }
    }
    const waiting: string[] = []
    let failures = ''
    let active: string[] = []
    if (transform && redis) {
      const metrics = pipelineState(await compose('exec', '-T', transform[0], 'wget', '-qO-', 'http://localhost:4195/metrics'), observedStreams, completions)
      waiting.push(...metrics.waiting)
      active = metrics.active
      failures = metrics.failures
      const cli = (...a: string[]) => compose('exec', '-T', redis[0], 'redis-cli', '--json', ...a)
      const keys = (await compose('exec', '-T', redis[0], 'redis-cli', '--scan')).split('\n').filter((l) => l)
      for (const key of keys) {
        if (JSON.parse(await cli('TYPE', key)) !== 'stream') continue
        const last = (JSON.parse(await cli('XINFO', 'STREAM', key)) as Record<string, unknown>)['last-generated-id']
        for (const g of JSON.parse(await cli('XINFO', 'GROUPS', key)) as Record<string, unknown>[]) {
          if (g.pending !== 0 || g['last-delivered-id'] !== last) waiting.push(`group ${g.name} on ${key} to drain`)
        }
      }
    }
    if (compute) {
      const ran = new Set(
        (await compose('logs', '--no-log-prefix', '--no-color', compute[0])).split('\n')
          .filter((l) => l.startsWith('{')).map((l) => (JSON.parse(l) as { computation?: string }).computation),
      )
      for (const c of computations) if (!ran.has(c.name)) waiting.push(`computation ${c.name} to run`)
    }
    const { fingerprint } = await snapshot()
    return { waiting, active, moving: `${failures}\n${fingerprint}`, fingerprint }
  }

  async function dump() {
    const names = tables.map(literal).join(', ')
    const refs = (await psql(`
      SELECT c.relname, p.relname FROM pg_constraint k
        JOIN pg_class c ON c.oid = k.conrelid JOIN pg_class p ON p.oid = k.confrelid
      WHERE k.contype = 'f' AND c.relnamespace = 'public'::regnamespace AND p.relnamespace = 'public'::regnamespace AND c.relname IN (${names})`))
      .split('\n').filter((l) => l).map((l) => l.split('|') as [string, string])
    const order = dependencyOrder(tables, refs)
    const columns: Record<string, string[]> = {}
    for (const t of order) {
      columns[t] = (await psql(`
        SELECT a.attname FROM pg_attribute a
        WHERE a.attrelid = 'public.${ident(t)}'::regclass AND a.attnum > 0 AND NOT a.attisdropped AND a.attgenerated = ''
        ORDER BY a.attnum`)).split('\n').filter((l) => l)
      if (columns[t].length === 0) throw new Error(`public.${t} has no columns`)
    }
    const { rows, fingerprint } = await snapshot(order)
    return { sql: derivedSql(order, columns, rows), fingerprint }
  }

  composeFile = await Deno.makeTempFile({ dir: path.join(app, '.bayt'), prefix: 'compose.derived-', suffix: '.json' })
  await Deno.writeTextFile(composeFile, serializeResolvedCompose(model))
  let failure: unknown
  try {
    await compose('down', '-v', '--remove-orphans')
    console.error(`derived: building and launching ${project}`)
    await compose('up', '-d', '--wait', '--build', launch)
    const deadline = Date.now() + timeout * 1000
    const settlement = new Settlement(window, Date.now())
    let said = '', sql = ''
    while (true) {
      const current = await state()
      const { quiet, settled } = settlement.observe(current, Date.now())
      const blocked = [...current.waiting, ...current.active]
      const now = blocked.length > 0 ? `waiting for ${blocked.join(', ')}` : `quiet, settling over ${window}s`
      if (now !== said) console.error(`derived: ${now}`)
      said = now
      if (settled) {
        const candidate = await dump()
        const checked = await state()
        if (candidate.fingerprint !== current.fingerprint) settlement.observe({ ...current, moving: candidate.fingerprint }, Date.now())
        const stable = settlement.observe(checked, Date.now()).settled
        if (candidate.fingerprint === current.fingerprint && checked.moving === current.moving && stable) {
          sql = candidate.sql
          break
        }
      }
      if (Date.now() > deadline) throw new Error(`not settled after ${timeout}s: ${now}, quiet for ${quiet}s`)
      await new Promise((r) => setTimeout(r, POLL * 1000))
    }
    await Deno.mkdir(path.dirname(out), { recursive: true })
    await Deno.writeTextFile(out, sql)
    console.error(`derived: ${out}, ${(sql.length / 1024 / 1024).toFixed(2)} MB, ${tables.length} tables`)
  } catch (e) {
    failure = e
  }
  const down = await composeRun('down', '-v', '--remove-orphans')
  await Deno.remove(composeFile)
  if (failure) throw failure
  if (!down.ok) fail(`tearing ${project} down failed:\n${down.stderr}`)
}

if (import.meta.main) await main()
