// Admin's analytics in the app's DuckDB query Worker (edge-compute.ts): the
// window's event objects read through the events bucket's R2 binding, or the
// data center's cache of them, handed to duckdb-workerd as buffers, and the
// compiler's dedup and funnel SQL run over them unchanged (docs/admin.md).

/** The one directory the engine may read: buffers registered under it. */
export const ADMIN_READABLE = '/reads/'
export const ADMIN_MEMORY = '64MB'
export const ADMIN_MAX_DAYS = 90
/** Pages answered: the most viewed, so the response never grows with the paths seen. */
export const ADMIN_TOP_PAGES = 20
/** Registered buffers are copied into the engine's WASM memory, beside its
 * 64 MB limit, inside a 128 MB isolate. */
export const ADMIN_BUDGET = { objects: 9_000, bytes: 24 * 1024 * 1024 }
/** The query Worker's `limits.subrequests`: every listing page, and a cache
 * match, an R2 get and a cache put per object. */
export const ADMIN_SUBREQUESTS = ADMIN_MAX_DAYS + Math.ceil(ADMIN_BUDGET.objects / 1000) + 3 * ADMIN_BUDGET.objects
export const ADMIN_CONCURRENCY = 6
const DAY = 86_400_000

export type AdminQueries = { columns: string; dedup: string; funnels: Record<string, string> }
export type EventObject = { key: string; size: number; etag: string }
/** As R2 answers: a get whose precondition fails returns the metadata and no body. */
export interface EventsBucket {
  list(options: { prefix: string; limit: number; cursor?: string }): Promise<{ objects: EventObject[]; truncated: boolean; cursor?: string }>
  get(key: string, options: { onlyIf: { etagMatches: string } }): Promise<
    { size: number; etag: string } | { size: number; etag: string; body: ReadableStream; arrayBuffer(): Promise<ArrayBuffer> } | null
  >
}
/** The Cache API (`caches.default`), local to the data center it runs in. */
export interface EventsCache {
  match(key: string): Promise<Response | undefined>
  put(key: string, response: Response): Promise<void>
}
/** The events bucket's binding and name, which keys its cached objects. */
export type Events = { bucket: EventsBucket; name: string; cache: EventsCache }
type Table = { toArray(): { toJSON(): Record<string, unknown> }[]; schema: { fields: { name: string }[] } }
export interface AdminEngine {
  registerFileBuffer(name: string, bytes: Uint8Array): void
  dropFile(name: string): void
  connect(): { query(sql: string): Table; close(): void }
  readonly memoryBytes: number
}
export type Rows = { columns: string[]; rows: unknown[][] }
export type AdminAnalytics = {
  window: { from: string; to: string }
  totals: { pageviews: number; visitors: number; events: number }
  timeline: { day: string; pageviews: number }[]
  pages: { path: string; pageviews: number; visitors: number }[]
  pagesTotal: number
  funnels: Record<string, Rows>
  scanned: { objects: number; cached: number; bytes: number; listMilliseconds: number; fetchMilliseconds: number; queryMilliseconds: number }
  heapBytes: number
}

const refuse = (status: number, error: string) => Response.json({ error }, { status })
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`

/** The UTC days whose partitions can hold an event received in the window. */
export function windowDays(from: Date, to: Date): string[] {
  const days: string[] = []
  for (let day = from.getTime(); day <= to.getTime(); day += DAY) days.push(new Date(day).toISOString().slice(0, 10))
  return days
}

/** `{from, to}`: from a UTC midnight to an instant under 90 days later. */
export function adminWindow(body: unknown): { from: Date; to: Date } | string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'the body is not an object'
  const { from, to, ...rest } = body as Record<string, unknown>
  if (Object.keys(rest).length) return `unexpected fields: ${Object.keys(rest).join(', ')}`
  if (typeof from !== 'string' || typeof to !== 'string') return 'from and to are ISO instants'
  const start = new Date(from), end = new Date(to)
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start.toISOString() !== from || end.toISOString() !== to) return 'from and to are ISO instants'
  if (start.getTime() % DAY !== 0) return 'from is not a UTC midnight'
  if (end <= start || end.getTime() - start.getTime() >= ADMIN_MAX_DAYS * DAY) return `the window is not between an instant and ${ADMIN_MAX_DAYS} days`
  return { from: start, to: end }
}

/** EVENTS_COLUMNS as a projection casting each Parquet column to its type. */
export function eventProjection(columns: string): string {
  return columns.split(/,\s*\n/).map((line) => {
    const column = /^\s*("[a-z_]+"|[a-z_][a-z0-9_]*)\s+([A-Z]+)\b/.exec(line)
    if (!column) throw new Error(`unreadable event column: ${line}`)
    return `${column[1]}::${column[2]} AS ${column[1]}`
  }).join(', ')
}

async function pool<T, R>(items: T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(ADMIN_CONCURRENCY, items.length) }, async () => {
    while (next < items.length) {
      const index = next++
      results[index] = await work(items[index])
    }
  }))
  return results
}

async function listPartition(bucket: EventsBucket, day: string): Promise<EventObject[]> {
  const prefix = `events/year=${day.slice(0, 4)}/month=${day.slice(5, 7)}/day=${day.slice(8)}/`
  const objects: EventObject[] = []
  let cursor: string | undefined
  do {
    const page = await bucket.list({ prefix, limit: 1000, ...(cursor ? { cursor } : {}) })
    for (const { key, size, etag } of page.objects) {
      if (!key.startsWith(prefix) || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.parquet$/.test(key.slice(prefix.length))) throw new Error(`unexpected event object key: ${key}`)
      objects.push({ key, size, etag })
    }
    if (page.truncated && !page.cursor) throw new Error('truncated event listing has no cursor')
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return objects
}

/** A sink never rewrites an object, so its key and etag name its bytes. */
export const cacheKey = (bucket: string, key: string, etag: string) =>
  `https://${encodeURIComponent(bucket)}.events.cache/${key}?etag=${encodeURIComponent(etag)}`

/** The listed object's bytes from the cache, or from R2 into the cache. */
async function read(events: Events, { key, size, etag }: EventObject): Promise<{ bytes: Uint8Array; cached: boolean }> {
  const address = cacheKey(events.name, key, etag)
  const held = await events.cache.match(address)
  if (held) {
    const bytes = new Uint8Array(await held.arrayBuffer())
    if (bytes.byteLength !== size) throw new Error(`cached event object ${key} holds ${bytes.byteLength} bytes, not the ${size} listed`)
    return { bytes, cached: true }
  }
  // Only the listed object is read, so the budget bounds every body.
  const object = await events.bucket.get(key, { onlyIf: { etagMatches: etag } })
  if (!object) throw new Error(`event object ${key} vanished during the read`)
  if (!('body' in object)) throw new Error(`event object ${key} changed during the read`)
  const bytes = new Uint8Array(await object.arrayBuffer())
  await events.cache.put(address, new Response(bytes.slice(), { headers: { 'cache-control': 'public, max-age=31536000, immutable' } }))
  return { bytes, cached: false }
}

const plain = (value: unknown) => typeof value === 'bigint' ? (Number.isSafeInteger(Number(value)) ? Number(value) : String(value)) : value

function rows(connection: ReturnType<AdminEngine['connect']>, sql: string): Rows {
  const table = connection.query(sql)
  const columns = table.schema.fields.map((field) => field.name)
  return { columns, rows: table.toArray().map((row) => { const values = row.toJSON(); return columns.map((name) => plain(values[name])) }) }
}
const records = ({ columns, rows }: Rows) => rows.map((row) => Object.fromEntries(columns.map((name, i) => [name, row[i]])))

/** Synchronous from registration to the last query, so no other request's
 * catalog or files interleave with this one's. */
export function analyticsOf(db: AdminEngine, queries: AdminQueries, from: Date, to: Date, buffers: Uint8Array[]) {
  const files = buffers.map((_, i) => `${ADMIN_READABLE}${i}.parquet`)
  const connection = db.connect()
  try {
    connection.query('CREATE SCHEMA lake')
    try {
      buffers.forEach((bytes, i) => db.registerFileBuffer(files[i], bytes))
      const window = (column: string) => `${column} >= TIMESTAMPTZ ${quote(from.toISOString())} AND ${column} <= TIMESTAMPTZ ${quote(to.toISOString())}`
      connection.query(files.length
        ? `CREATE VIEW lake.events AS SELECT ${eventProjection(queries.columns)} FROM (SELECT * FROM read_parquet([${files.map(quote).join(',')}], hive_partitioning=false, union_by_name=true) UNION ALL BY NAME SELECT NULL::JSON AS flags WHERE false) WHERE ${window('"at"')} AND ${window('received_at')}`
        : `CREATE TABLE lake.events (${queries.columns})`)
      connection.query(`CREATE TEMP TABLE events_dedup AS ${queries.dedup.trim().replace(/;$/, '')}`)
    } finally {
      connection.query('DROP SCHEMA lake CASCADE')
      for (const file of files) db.dropFile(file)
    }
    const [totals] = records(rows(connection, "SELECT count(*) FILTER (WHERE type='page') AS pageviews, count(DISTINCT anonymous_id) AS visitors, count(*) AS events FROM events_dedup"))
    const [{ pagesTotal }] = records(rows(connection, "SELECT count(DISTINCT coalesce(properties->>'path', name)) AS \"pagesTotal\" FROM events_dedup WHERE type='page'"))
    return {
      totals: totals as AdminAnalytics['totals'],
      timeline: records(rows(connection, `SELECT strftime("at", '%Y-%m-%d') AS day, count(*) AS pageviews FROM events_dedup WHERE type='page' GROUP BY day ORDER BY day`)) as AdminAnalytics['timeline'],
      pages: records(rows(connection, `SELECT coalesce(properties->>'path', name) AS path, count(*) AS pageviews, count(DISTINCT anonymous_id) AS visitors FROM events_dedup WHERE type='page' GROUP BY path ORDER BY pageviews DESC, path LIMIT ${ADMIN_TOP_PAGES}`)) as AdminAnalytics['pages'],
      pagesTotal: pagesTotal as number,
      funnels: Object.fromEntries(Object.entries(queries.funnels).map(([name, sql]) => [name, rows(connection, sql)])),
    }
  } finally { connection.close() }
}

/** POST {from, to}: the window's analytics, or a refusal naming why. */
export async function adminAnalytics(request: Request, events: Events, engine: () => Promise<AdminEngine>, queries: AdminQueries): Promise<Response> {
  let body: unknown
  try { body = await request.json() } catch (error) {
    if (error instanceof SyntaxError) return refuse(400, 'the body is not JSON')
    throw error
  }
  const window = adminWindow(body)
  if (typeof window === 'string') return refuse(400, window)
  const started = Date.now()
  const objects = (await pool(windowDays(window.from, window.to), (day) => listPartition(events.bucket, day))).flat()
  const listed = objects.reduce((sum, object) => sum + object.size, 0)
  if (objects.length > ADMIN_BUDGET.objects || listed > ADMIN_BUDGET.bytes) {
    return refuse(413, `the window holds ${objects.length} event objects of ${listed} bytes, over the query Worker's budget of ${ADMIN_BUDGET.objects} objects and ${ADMIN_BUDGET.bytes} bytes: choose a shorter window`)
  }
  const fetching = Date.now()
  const reads = await pool(objects, (object) => read(events, object))
  const querying = Date.now()
  const db = await engine()
  const analytics = analyticsOf(db, queries, window.from, window.to, reads.map(({ bytes }) => bytes))
  const scanned = {
    objects: objects.length, cached: reads.filter(({ cached }) => cached).length, bytes: listed,
    listMilliseconds: fetching - started, fetchMilliseconds: querying - fetching, queryMilliseconds: Date.now() - querying,
  }
  const result: AdminAnalytics = { window: { from: window.from.toISOString(), to: window.to.toISOString() }, ...analytics, scanned, heapBytes: db.memoryBytes }
  return Response.json(result, { headers: { 'server-timing': `list;dur=${scanned.listMilliseconds}, fetch;dur=${scanned.fetchMilliseconds}, query;dur=${scanned.queryMilliseconds}` } })
}
