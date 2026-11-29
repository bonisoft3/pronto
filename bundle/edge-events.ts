// `/e` on the edge (meta.events): the app Worker answers it as the container
// door and Vector do, with shape.json's bound and mecha's validate(), and sends what it
// accepts to a Basin stream bound as EVENTS. A pipeline copies the stream into
// an R2 Data Catalog sink, the Iceberg table `lake.events` in the bucket
// `<worker>-events`, whose columns are the lake writer's (EVENTS_COLUMNS).
// Delivery is at-least-once; readers dedupe by message_id (events_dedup).
// publish-edge.ts provisions all of it with provisionEvents. `/e` is open and
// its ids are claims, so a Workers Rate Limiting binding bounds each client
// address, as Vector's throttle does behind the container door.
import shape from '../events/shape.json' with { type: 'json' }

/** mecha's validate() (services/lake/event.ts): the entry imports it from the
 * mecha the release builds with and hands it in, since an installed pronto has
 * no mecha beside it. */
export type Validate = (body: unknown, max: number) => object[]

/** The Worker's binding to the stream (`pipelines: [{binding, stream}]`). */
export type EventsStream = { send(records: unknown[]): Promise<void> }

/** The Worker's Rate Limiting binding (`ratelimits: [{name, namespace_id, simple}]`). */
export type EventsLimit = { limit(options: { key: string }): Promise<{ success: boolean }> }

/** Requests to `/e` each client address may make a minute. The terminal posts
 * at 20 events or 5 s, so a reader stays under it at 600 events a minute, the
 * container door's bound (mecha's #EventsPerClient). Cloudflare counts per
 * location and eventually, so the bound is approximate. */
export const REQUESTS_PER_MINUTE = 60

/** A refusal in Vector's `{code, message}` shape, the message naming the first
 * fault; the terminal (omnishell's interpreter/events.js) reads only the status. */
const refuse = (code: number, message: string) =>
  new Response(JSON.stringify({ code, message }), { status: code, headers: { 'content-type': 'application/json' } })

/** The body, or null past the bound, read no further than it. */
async function bounded(req: Request): Promise<Uint8Array | null> {
  if (Number(req.headers.get('content-length') ?? 0) > shape.maxBytes) return null
  const body = new Uint8Array(shape.maxBytes)
  let size = 0
  if (req.body) {
    for await (const chunk of req.body) {
      if (size + chunk.byteLength > shape.maxBytes) return null
      body.set(chunk, size)
      size += chunk.byteLength
    }
  }
  return body.subarray(0, size)
}

/** One request to `/e`: 429 past the client's rate, 413 past the bound, 400
 * naming the first fault, 200 once the stream has the whole batch, each event
 * stamped `received_at` as the lake writer stamps it. A send the stream
 * refuses fails the request. */
export async function answerEvents(req: Request, stream: EventsStream, validate: Validate, limit: EventsLimit): Promise<Response> {
  if (req.method !== 'POST') return new Response(null, { status: 405, headers: { allow: 'POST' } })
  // Cloudflare sets it on every request a Worker is handed.
  const client = req.headers.get('cf-connecting-ip')
  if (!client) throw new Error('/e reached the Worker without CF-Connecting-IP, so it has no client to rate-limit')
  if (!(await limit.limit({ key: client })).success) return refuse(429, `at most ${REQUESTS_PER_MINUTE} requests a minute from one address`)
  const body = await bounded(req)
  if (!body) return new Response(null, { status: 413 })
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body))
  } catch (error) {
    return refuse(400, `body is not JSON: ${(error as Error).message}`)
  }
  let batch
  try {
    batch = validate(parsed, shape.maxEvents)
  } catch (error) {
    return refuse(400, (error as Error).message)
  }
  const received_at = new Date().toISOString()
  await stream.send(batch.map((event) => ({ ...event, received_at })))
  return new Response(null, { status: 200 })
}

export type StreamField = { name: string; type: 'string' | 'timestamp' | 'json'; unit?: 'millisecond'; required: boolean }

const STREAM_TYPES: Record<string, Pick<StreamField, 'type' | 'unit'>> = {
  VARCHAR: { type: 'string' },
  TIMESTAMPTZ: { type: 'timestamp', unit: 'millisecond' },
  JSON: { type: 'json' },
}

/** A structured stream's schema (`--schema-file`) from the lake table's
 * columns. A timestamp field takes RFC 3339 as sent; its unit reads numbers. */
export function streamSchema(columns: string): { fields: StreamField[] } {
  return {
    fields: columns.split(',').map((column) => {
      const m = /^\s*"?([a-z_]+)"?\s+([A-Z]+)(\s+NOT NULL)?\s*$/.exec(column)
      if (!m) throw new Error(`the lake column ${JSON.stringify(column.trim())} is not "name TYPE [NOT NULL]"`)
      const type = STREAM_TYPES[m[2]]
      if (!type) throw new Error(`the lake column ${m[1]} is ${m[2]}, which no Basin stream type holds`)
      return { name: m[1], ...type, required: !!m[3] }
    }),
  }
}

export type EventsPlan = {
  bucket: string
  namespace: string
  table: string
  stream: string
  sink: string
  pipeline: string
  /** The Rate Limiting namespace, a positive integer unique in the account. */
  limits: string
  schema: { fields: StreamField[] }
}

/** FNV-1a of the Worker's name, so each app's counters are its own. */
const namespaceOf = (worker: string) => {
  let h = 0x811c9dc5
  for (const c of new TextEncoder().encode(worker)) h = Math.imul(h ^ c, 0x01000193) >>> 0
  return String(h || 1)
}

/** What a Worker's events are named on Cloudflare: Pipelines names take
 * letters, digits and underscores; an R2 bucket's at most 63 characters. */
export function eventsPlan(worker: string, columns: string): EventsPlan {
  const bucket = `${worker}-events`
  if (bucket.length > 63) throw new Error(`the events bucket ${bucket} is longer than R2's 63 characters: shorten the worker name`)
  const base = worker.replaceAll('-', '_')
  // Unquoted in the pipeline's SQL, so a name a digit leads is no identifier.
  if (!/^[a-z]/.test(base)) throw new Error(`the worker name ${worker} starts with no letter, which the events pipeline's SQL names cannot: rename the worker`)
  return { bucket, namespace: 'lake', table: 'events', stream: `${base}_events`, sink: `${base}_events_iceberg`, pipeline: `${base}_events_to_lake`, limits: namespaceOf(worker), schema: streamSchema(columns) }
}

export type EventsBindings = {
  pipelines?: { binding: string; stream: string }[]
  ratelimits?: { name: string; namespace_id: string; simple: { limit: number; period: 60 } }[]
}

/** What edge.ts and edge-ssr.ts write for the plan: the index's imports of
 * this module and of mecha's event.ts (`validator`) and the route, over its
 * `url` and the request named `request`, and the bindings: the stream's,
 * which names it until publish-edge.ts writes its id, and the rate's. */
export function eventsRelease(plan: EventsPlan | undefined, module: string, validator: string, request = 'req'): { imports: string; route: string; wrangler: EventsBindings } {
  if (!plan) return { imports: '', route: '', wrangler: {} }
  return {
    imports: `import { answerEvents } from '${module}'\nimport { validate as validateEvents } from '${validator}'\n`,
    route: `    if (url.pathname === '/e') return await answerEvents(${request}, env.EVENTS, validateEvents, env.EVENTS_LIMIT)\n`,
    wrangler: {
      pipelines: [{ binding: 'EVENTS', stream: plan.stream }],
      ratelimits: [{ name: 'EVENTS_LIMIT', namespace_id: plan.limits, simple: { limit: REQUESTS_PER_MINUTE, period: 60 } }],
    },
  }
}

/** Provisions the events of the release in `out` (edge.ts's src/events.json)
 * and binds its Worker (`config`) to the stream's id. A dry run writes
 * nothing, neither the schema file nor the config. */
export async function releaseEvents(
  out: string,
  config: string,
  wrangler: Wrangler,
  { dryRun, catalogToken, log }: { dryRun: boolean; catalogToken: string | undefined; log: (line: string) => void },
): Promise<void> {
  let plan: EventsPlan
  try {
    plan = JSON.parse(await Deno.readTextFile(`${out}/src/events.json`))
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return
    throw error
  }
  const schemaFile = `${out}/src/events-schema.json`
  if (!dryRun) await Deno.writeTextFile(schemaFile, JSON.stringify(plan.schema))
  const { streamId } = await provisionEvents(plan, wrangler, { dryRun, catalogToken, schemaFile, log })
  if (dryRun || !streamId) return
  const written = JSON.parse(await Deno.readTextFile(config)) as { pipelines?: { binding: string; stream: string }[] }
  const binding = written.pipelines?.find((p) => p.binding === 'EVENTS')
  if (!binding) throw new Error(`${config} binds no EVENTS stream: rebuild it with this pronto's edge.ts`)
  binding.stream = streamId
  await Deno.writeTextFile(config, JSON.stringify(written, null, 2) + '\n')
}

/** wrangler with the publish's account; throws on a non-zero exit, the error
 * holding what wrangler printed to stdout and stderr. */
export type Wrangler = (args: string[]) => Promise<string>

/** Every item of a paged `--json` listing; `pipelines list` wraps its own in
 * `{pipelines}` beside legacy ones. */
async function listAll(wrangler: Wrangler, command: string[]): Promise<{ id: string; name: string }[]> {
  const all: { id: string; name: string }[] = []
  for (let page = 1; ; page++) {
    const answer = JSON.parse(await wrangler([...command, '--json', '--page', String(page), '--per-page', '100'])) as { id: string; name: string }[] | { pipelines: { id: string; name: string }[] }
    const items = Array.isArray(answer) ? answer : answer.pipelines
    if (!Array.isArray(items)) throw new Error(`wrangler ${command.join(' ')} answered no list: ${JSON.stringify(answer)}`)
    if (!items.length) return all
    all.push(...items)
  }
}

/** Creates what of the plan is missing, after reading everything first: a
 * dry run logs each command and runs none. The sink's catalog token
 * (BASIN_CATALOG_TOKEN, a Cloudflare API token with R2 Data Catalog and R2
 * storage write) is needed only to create the sink. Answers the stream's id,
 * null when a dry run would create it. */
export async function provisionEvents(
  plan: EventsPlan,
  wrangler: Wrangler,
  { dryRun, catalogToken, schemaFile, log }: { dryRun: boolean; catalogToken: string | undefined; schemaFile: string; log: (line: string) => void },
): Promise<{ streamId: string | null }> {
  // These two print labelled values, which wrangler colours whenever
  // FORCE_COLOR asks, piped or not. No node:util here: the Worker imports
  // this module.
  const labelled = async (args: string[]) => (await wrangler(args)).replaceAll(/\x1b\[[0-9;]*m/g, '')
  const buckets = [...(await labelled(['r2', 'bucket', 'list'])).matchAll(/^name:\s+(\S+)\s*$/gm)].map((m) => m[1])
  const bucket = buckets.includes(plan.bucket)
  let catalog = false
  if (bucket) {
    const status = await labelled(['r2', 'bucket', 'catalog', 'get', plan.bucket])
    const held = /^Status:\s+(\S+)\s*$/m.exec(status)?.[1]
    // An inactive catalog is a disabled one, which enable turns back on.
    if (held !== undefined) catalog = held === 'active'
    else if (!status.includes('is not enabled')) throw new Error(`the catalog of ${plan.bucket} is neither enabled nor disabled: ${status}`)
  }
  const stream = (await listAll(wrangler, ['pipelines', 'streams', 'list'])).find((s) => s.name === plan.stream)
  if (stream) {
    // A stream's schema is fixed at its creation: one that differs would
    // drop, without a word, every row this release sends it.
    // wrangler prints the API's stream as is: its fields carry sql_name and
    // metadata_key, a null or absent unit and required alike, in the API's order.
    const held = JSON.parse(await wrangler(['pipelines', 'streams', 'get', stream.id, '--json'])) as { schema?: { fields?: { name: string; type: string; unit?: string | null; required?: boolean | null }[] } | null }
    const shape = (fields: { name: string; type: string; unit?: string | null; required?: boolean | null }[] | undefined) => JSON.stringify((fields ?? [])
      .map(({ name, type, unit, required }) => ({ name, type: type.toLowerCase(), unit: unit ?? null, required: required ?? false }))
      .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    if (shape(held.schema?.fields) !== shape(plan.schema.fields)) {
      throw new Error(`the stream ${plan.stream} (${stream.id}) holds the schema ${shape(held.schema?.fields)}, and the lake's columns are ${shape(plan.schema.fields)}: a stream's schema cannot change, so name a new stream, or delete ${plan.stream} (wrangler pipelines streams delete ${stream.id}) and its pipeline ${plan.pipeline} and publish again`)
    }
  }
  // `sinks list --json` prints the list through util.inspect, not as JSON
  // (wrangler 4.149.0's sinks/list.ts); `sinks get` prints JSON, and names a
  // sink it cannot find.
  const sink = await wrangler(['pipelines', 'sinks', 'get', plan.sink, '--json']).then(
    () => true,
    (error: Error) => {
      if (error.message.replaceAll(/\x1b\[[0-9;]*m/g, '').includes(`Sink "${plan.sink}" not found.`)) return false
      throw error
    },
  )
  const pipeline = (await listAll(wrangler, ['pipelines', 'list'])).some((p) => p.name === plan.pipeline)
  if (!sink && !dryRun && !catalogToken) throw new Error(`the sink ${plan.sink} is to be created, which needs BASIN_CATALOG_TOKEN: a Cloudflare API token with R2 Data Catalog and R2 storage write`)

  // wrangler takes the catalog token as an argument alone, never from the
  // environment or --env-file, so it is in this process's arguments while the
  // sink is created, and replaced in every line this logs or throws.
  const sinkArgs = (token: string) => ['pipelines', 'sinks', 'create', plan.sink, '--type', 'r2-data-catalog', '--bucket', plan.bucket, '--namespace', plan.namespace, '--table', plan.table, '--catalog-token', token]
  const steps: { args: string[]; shown?: string[] }[] = [
    ...bucket ? [] : [{ args: ['r2', 'bucket', 'create', plan.bucket] }],
    ...catalog ? [] : [{ args: ['r2', 'bucket', 'catalog', 'enable', plan.bucket] }],
    ...stream ? [] : [{ args: ['pipelines', 'streams', 'create', plan.stream, '--schema-file', schemaFile, '--http-enabled=false'] }],
    ...sink ? [] : [{ args: sinkArgs(catalogToken ?? ''), shown: sinkArgs('$BASIN_CATALOG_TOKEN') }],
    ...pipeline ? [] : [{ args: ['pipelines', 'create', plan.pipeline, '--sql', `INSERT INTO ${plan.sink} SELECT * FROM ${plan.stream}`] }],
  ]
  for (const { args, shown = args } of steps) {
    if (dryRun) {
      log(`would run: wrangler ${shown.join(' ')}`)
      continue
    }
    log(`wrangler ${shown.join(' ')}`)
    await wrangler(args).catch((error: Error) => {
      throw catalogToken ? new Error(error.message.replaceAll(catalogToken, '$BASIN_CATALOG_TOKEN')) : error
    })
  }
  if (stream) return { streamId: stream.id }
  if (dryRun) return { streamId: null }
  const created = (await listAll(wrangler, ['pipelines', 'streams', 'list'])).find((s) => s.name === plan.stream)
  if (!created) throw new Error(`the stream ${plan.stream} was created and is not listed`)
  return { streamId: created.id }
}
