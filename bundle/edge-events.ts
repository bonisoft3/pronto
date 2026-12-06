// `/e` on the edge (meta.events): the app Worker answers it as the container
// door and Vector do, with shape.json's bound and mecha's validate(), and sends what it
// accepts to a Basin stream bound as EVENTS, whose fields are the lake writer's
// columns (EVENTS_COLUMNS). A pipeline copies the stream into an R2 sink:
// Parquet files under `events/`, laid out by day, in the bucket `<worker>-events`.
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
  /** The sink's prefix in the bucket, under which it partitions by day. */
  path: string
  partitioning: string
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
  const schema = streamSchema(columns)
  const version = schema.fields.some(field => field.name === 'flags') ? '_v2' : ''
  return { bucket, path: 'events', partitioning: 'year=%Y/month=%m/day=%d', stream: `${base}_events${version}`, sink: `${base}_events${version}_parquet`, pipeline: `${base}_events${version}_to_lake`, limits: namespaceOf(worker), schema }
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
  { dryRun, log, databaseConfig }: { dryRun: boolean; log: (line: string) => void; databaseConfig?: string },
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
  const { streamId } = await provisionEvents(plan, wrangler, { dryRun, schemaFile, log })
  if (dryRun || !streamId) return
  for (const file of new Set([config, ...(databaseConfig ? [databaseConfig] : [])])) {
    const written = JSON.parse(await Deno.readTextFile(file)) as { pipelines?: { binding: string; stream: string }[] }
    const binding = written.pipelines?.find(p => p.binding === 'EVENTS')
    if (!binding && file !== config) continue
    if (!binding) throw new Error(`${file} binds no EVENTS stream: rebuild it with this pronto's edge.ts`)
    binding.stream = streamId
    await Deno.writeTextFile(file, JSON.stringify(written, null, 2) + '\n')
  }
}

/** wrangler with the publish's account; throws on a non-zero exit, the error
 * holding what wrangler printed to stdout and stderr. `attended` runs it with
 * the operator's terminal, for a command that asks them to act. */
export type Wrangler = (args: string[], options?: { attended: boolean }) => Promise<string>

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

/** The sink as `wrangler pipelines sinks create` makes it, for the plan. */
export function sinkArgs(plan: EventsPlan): string[] {
  return ['pipelines', 'sinks', 'create', plan.sink, '--type', 'r2', '--bucket', plan.bucket, '--format', 'parquet', '--path', plan.path, '--partitioning', plan.partitioning]
}

/** Creates what of the plan is missing, after reading everything first: a
 * dry run logs each command and runs none. Answers the stream's id, null
 * when a dry run would create it. */
export async function provisionEvents(
  plan: EventsPlan,
  wrangler: Wrangler,
  { dryRun, schemaFile, log }: { dryRun: boolean; schemaFile: string; log: (line: string) => void },
): Promise<{ streamId: string | null }> {
  // `r2 bucket list` prints labelled values, which wrangler colours whenever
  // FORCE_COLOR asks, piped or not. No node:util here: the Worker imports
  // this module.
  const labelled = async (args: string[]) => (await wrangler(args)).replaceAll(/\x1b\[[0-9;]*m/g, '')
  const bucket = [...(await labelled(['r2', 'bucket', 'list'])).matchAll(/^name:\s+(\S+)\s*$/gm)].some((m) => m[1] === plan.bucket)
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
  // (wrangler 4.149.0's sinks/list.ts); `sinks get` prints the API's sink as
  // JSON, and names a sink it cannot find.
  const sink = await wrangler(['pipelines', 'sinks', 'get', plan.sink, '--json']).then(
    (held) => JSON.parse(held) as { id: string; type: string; format?: { type?: string }; config?: { bucket?: string; path?: string } },
    (error: Error) => {
      if (error.message.replaceAll(/\x1b\[[0-9;]*m/g, '').includes(`Sink "${plan.sink}" not found.`)) return null
      throw error
    },
  )
  // Anything else under the sink's name writes elsewhere or otherwise, an
  // Iceberg table, JSON files or another prefix, where no reader of these
  // events looks.
  const prefix = (at: string | undefined) => (at ?? '').replace(/^\/+|\/+$/g, '')
  if (sink && (sink.type !== 'r2' || sink.format?.type !== 'parquet' || sink.config?.bucket !== plan.bucket || prefix(sink.config?.path) !== plan.path)) {
    throw new Error(`the sink ${plan.sink} (${sink.id}) is of type ${sink.type}, format ${sink.format?.type}, into ${sink.config?.bucket}/${sink.config?.path ?? ''}, not R2 Parquet into ${plan.bucket}/${plan.path}: delete its pipeline ${plan.pipeline} (wrangler pipelines delete ${plan.pipeline}) and it (wrangler pipelines sinks delete ${sink.id}) and publish again`)
  }
  const sql = `INSERT INTO ${plan.sink} SELECT * FROM ${plan.stream}`
  const pipeline = (await listAll(wrangler, ['pipelines', 'list'])).find((p) => p.name === plan.pipeline)
  if (pipeline) {
    // A pipeline's SQL is fixed at its creation: one into another sink, as a
    // release that wrote Iceberg left it, from another stream, or keeping
    // less than every row and column, loses what the Worker sends.
    const held = JSON.parse(await wrangler(['pipelines', 'get', pipeline.id, '--json'])) as { sql?: string }
    const ran = /^\s*INSERT\s+INTO\s+("?)(\w+)\1\s+SELECT\s+\*\s+FROM\s+("?)(\w+)\3\s*;?\s*$/i.exec(held.sql ?? '')
    if (ran?.[2] !== plan.sink || ran?.[4] !== plan.stream) {
      throw new Error(`the pipeline ${plan.pipeline} (${pipeline.id}) runs ${JSON.stringify(held.sql)}, not ${JSON.stringify(sql)}: delete it (wrangler pipelines delete ${pipeline.id}) and the sink it names, and publish again`)
    }
  }

  // With no access key given, wrangler mints the sink's R2 credentials
  // through Cloudflare's consent page, which the operator approves in a browser.
  const steps: { args: string[]; attended?: boolean }[] = [
    ...bucket ? [] : [{ args: ['r2', 'bucket', 'create', plan.bucket] }],
    ...stream ? [] : [{ args: ['pipelines', 'streams', 'create', plan.stream, '--schema-file', schemaFile, '--http-enabled=false'] }],
    ...sink ? [] : [{ args: sinkArgs(plan), attended: true }],
    ...pipeline ? [] : [{ args: ['pipelines', 'create', plan.pipeline, '--sql', sql] }],
  ]
  for (const { args, attended = false } of steps) {
    if (dryRun) {
      log(`would run: wrangler ${args.join(' ')}`)
      continue
    }
    log(`wrangler ${args.join(' ')}`)
    await wrangler(args, { attended })
  }
  if (stream) return { streamId: stream.id }
  if (dryRun) return { streamId: null }
  const created = (await listAll(wrangler, ['pipelines', 'streams', 'list'])).find((s) => s.name === plan.stream)
  if (!created) throw new Error(`the stream ${plan.stream} was created and is not listed`)
  return { streamId: created.id }
}
