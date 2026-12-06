import assert from 'node:assert/strict'
import { EVENTS_COLUMNS } from '../../../libraries/mecha/services/lake/event.ts'
import { ADMIN_BUDGET, ADMIN_CONCURRENCY, ADMIN_MAX_DAYS, ADMIN_SUBREQUESTS, ADMIN_TOP_PAGES, adminAnalytics, type AdminEngine, adminWindow, analyticsOf, cacheKey, eventProjection, type EventsBucket, type EventsCache, windowDays } from './edge-admin-queries.ts'

const queries = { columns: EVENTS_COLUMNS, dedup: 'SELECT * FROM lake.events', funnels: {} }
const unused = () => Promise.reject(new Error('the engine must not start'))
const post = (body: unknown) => new Request('https://queries.internal/admin/analytics', { method: 'POST', body: JSON.stringify(body) })
const window = { from: '2026-11-26T00:00:00.000Z', to: '2026-12-02T15:30:00.000Z' }
/** caches.default as one data center holds it. */
const memoryCache = () => {
  const held = new Map<string, Uint8Array>()
  const cache: EventsCache & { held: typeof held } = {
    held,
    match: (key) => Promise.resolve(held.has(key) ? new Response(held.get(key)!.slice()) : undefined),
    put: async (key, response) => { held.set(key, new Uint8Array(await response.arrayBuffer())) },
  }
  return cache
}
const on = (bucket: EventsBucket, cache: EventsCache = memoryCache()) => ({ bucket, name: 'fixture-events', cache })
const table = (columns: string[], rows: unknown[][]) => ({
  schema: { fields: columns.map((name) => ({ name })) },
  toArray: () => rows.map((row) => ({ toJSON: () => Object.fromEntries(columns.map((name, i) => [name, row[i]])) })),
})
/** Answers the summaries' SQL with fixed rows and records the buffers it is handed. */
const stubEngine = (asked: string[] = [], registered: Uint8Array[] = []): AdminEngine => ({
  registerFileBuffer(_name, bytes) { registered.push(bytes) },
  dropFile() {},
  memoryBytes: 0,
  connect: () => ({
    close() {},
    query(sql) {
      asked.push(sql)
      if (sql.includes('AS "pagesTotal"')) return table(['pagesTotal'], [[345n]])
      if (sql.includes('AS path')) return table(['path', 'pageviews', 'visitors'], [['/', 9n, 3n]])
      if (sql.includes('AS events')) return table(['pageviews', 'visitors', 'events'], [[9n, 3n, 9n]])
      return table([], [])
    },
  }),
})
/** One day's partition of `count` objects of 4 bytes, counting reads. */
const day = { from: '2026-12-02T00:00:00.000Z', to: window.to }
const partition = (count: number, etag = 'e1') => {
  const gets: string[] = []
  let open = 0, peak = 0
  const bucket: EventsBucket = {
    list: ({ prefix }) => Promise.resolve({ objects: prefix.endsWith('day=02/') ? Array.from({ length: count }, (_, i) => ({ key: `${prefix}${i}.parquet`, size: 4, etag })) : [], truncated: false }),
    get: async (key) => {
      gets.push(key)
      peak = Math.max(peak, ++open)
      await new Promise((resolve) => setTimeout(resolve, 1))
      open--
      return { size: 4, etag, body: new ReadableStream(), arrayBuffer: () => Promise.resolve(new Uint8Array([1, 2, 3, Number(key.match(/(\d+)\.parquet$/)![1])]).buffer) }
    },
  }
  return { bucket, gets, peak: () => peak }
}

Deno.test('the answer splits listing, fetching and querying, in its body and its Server-Timing', async () => {
  const { bucket } = partition(2)
  const response = await adminAnalytics(post(day), on(bucket), () => Promise.resolve(stubEngine()), queries)
  assert.equal(response.status, 200)
  const { scanned } = await response.json()
  assert.deepEqual(Object.keys(scanned), ['objects', 'cached', 'bytes', 'listMilliseconds', 'fetchMilliseconds', 'queryMilliseconds'])
  assert.deepEqual({ objects: scanned.objects, cached: scanned.cached, bytes: scanned.bytes }, { objects: 2, cached: 0, bytes: 8 })
  assert.equal(response.headers.get('server-timing'), `list;dur=${scanned.listMilliseconds}, fetch;dur=${scanned.fetchMilliseconds}, query;dur=${scanned.queryMilliseconds}`)
})

Deno.test('an event object is read from R2 once, then from the cache under its bucket, key and etag', async () => {
  // Every request read every object from R2: 364 objects for a week took
  // 5.1 of its 5.9 seconds, read again on each refresh.
  const cache = memoryCache()
  const first = partition(3)
  const registered: Uint8Array[] = []
  const cold = await (await adminAnalytics(post(day), on(first.bucket, cache), () => Promise.resolve(stubEngine([], registered)), queries)).json()
  assert.equal(first.gets.length, 3)
  assert.equal(cold.scanned.cached, 0)
  assert.deepEqual([...cache.held.keys()].sort(), [0, 1, 2].map((i) => cacheKey('fixture-events', `events/year=2026/month=12/day=02/${i}.parquet`, 'e1')))
  const warm = partition(3)
  const again: Uint8Array[] = []
  const answer = await (await adminAnalytics(post(day), on(warm.bucket, cache), () => Promise.resolve(stubEngine([], again)), queries)).json()
  assert.deepEqual(warm.gets, [])
  assert.equal(answer.scanned.cached, 3)
  assert.deepEqual(again, registered)
  // Another etag is another object: the cache never answers for it.
  const replaced = partition(3, 'e2')
  await (await adminAnalytics(post(day), on(replaced.bucket, cache), () => Promise.resolve(stubEngine()), queries)).body?.cancel()
  assert.equal(replaced.gets.length, 3)
  assert.equal(cacheKey('b', 'k', 'e1') === cacheKey('other', 'k', 'e1'), false)
})

Deno.test('a cache that fails or answers other bytes than listed fails the request', async () => {
  const failing: EventsCache = { match: () => Promise.reject(new Error('cache unavailable')), put: () => Promise.resolve() }
  await assert.rejects(adminAnalytics(post(day), on(partition(1).bucket, failing), unused, queries), /cache unavailable/)
  const refusing: EventsCache = { match: () => Promise.resolve(undefined), put: () => Promise.reject(new Error('put refused')) }
  await assert.rejects(adminAnalytics(post(day), on(partition(1).bucket, refusing), unused, queries), /put refused/)
  const short: EventsCache = { match: () => Promise.resolve(new Response(new Uint8Array(2))), put: () => Promise.resolve() }
  await assert.rejects(adminAnalytics(post(day), on(partition(1).bucket, short), unused, queries), /holds 2 bytes, not the 4 listed/)
})

Deno.test('reads stay within the connections an invocation may have waiting, and the subrequests it may make', async () => {
  // https://developers.cloudflare.com/workers/platform/limits/#simultaneous-open-connections:
  // six connections waiting for headers, R2's list and get and the Cache
  // API's match and put among them; a seventh only queues.
  assert.equal(ADMIN_CONCURRENCY, 6)
  const { bucket, peak } = partition(40)
  await (await adminAnalytics(post(day), on(bucket), () => Promise.resolve(stubEngine()), queries)).body?.cancel()
  assert.equal(peak(), ADMIN_CONCURRENCY)
  // https://developers.cloudflare.com/workers/platform/limits/#cache-api-limits:
  // Cache API calls share the subrequest quota, so a full budget of misses
  // makes three calls an object besides every listing page.
  assert.equal(ADMIN_SUBREQUESTS, ADMIN_MAX_DAYS + 9 + 3 * ADMIN_BUDGET.objects)
})

Deno.test('a window starts at a UTC midnight and spans less than 90 days', () => {
  assert.deepEqual(adminWindow(window), { from: new Date(window.from), to: new Date(window.to) })
  assert.deepEqual(windowDays(new Date(window.from), new Date(window.to)), ['2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02'])
  assert.equal(windowDays(new Date('2026-09-04T00:00:00.000Z'), new Date('2026-12-02T23:59:59.999Z')).length, 90)
  for (const body of [
    { from: '2026-11-26T01:00:00.000Z', to: window.to }, { from: window.to, to: window.from },
    { from: '2026-09-03T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' }, { from: '2026-11-26', to: window.to },
    { ...window, sql: 'SELECT 1' }, null, [],
  ]) assert.equal(typeof adminWindow(body), 'string', JSON.stringify(body))
})

Deno.test('the view casts every column EVENTS_COLUMNS declares', () => {
  assert.equal(eventProjection(EVENTS_COLUMNS), 'message_id::VARCHAR AS message_id, type::VARCHAR AS type, name::VARCHAR AS name, anonymous_id::VARCHAR AS anonymous_id, user_id::VARCHAR AS user_id, "at"::TIMESTAMPTZ AS "at", properties::JSON AS properties, received_at::TIMESTAMPTZ AS received_at, flags::JSON AS flags')
})

Deno.test('a window over the byte or object budget is refused before any object is read', async () => {
  const gets: string[] = []
  const prefixes: string[] = []
  const bucket = (size: number, count: number): EventsBucket => ({
    list: ({ prefix }) => { prefixes.push(prefix); return Promise.resolve({ objects: Array.from({ length: count }, (_, i) => ({ key: `${prefix}${i}.parquet`, size, etag: `${i}` })), truncated: false }) },
    get: (key) => { gets.push(key); return Promise.resolve(null) },
  })
  const bytes = await adminAnalytics(post(window), on(bucket(ADMIN_BUDGET.bytes / 7 + 1, 1)), unused, queries)
  assert.equal(bytes.status, 413)
  assert.match((await bytes.json()).error, /budget/)
  assert.deepEqual(prefixes.slice(0, 2), ['events/year=2026/month=11/day=26/', 'events/year=2026/month=11/day=27/'])
  assert.equal(prefixes.length, 7)
  const objects = await adminAnalytics(post(window), on(bucket(1, Math.ceil(ADMIN_BUDGET.objects / 7) + 1)), unused, queries)
  assert.equal(objects.status, 413)
  await objects.body?.cancel()
  assert.deepEqual(gets, [])
})

Deno.test('listing follows cursors and fails loudly on a foreign key, a vanished or a changed object', async () => {
  const pages: (string | undefined)[] = []
  const listing: EventsBucket['list'] = ({ prefix, cursor }) => {
    pages.push(cursor)
    if (!prefix.endsWith('day=02/')) return Promise.resolve({ objects: [], truncated: false })
    return Promise.resolve(cursor ? { objects: [{ key: `${prefix}b.parquet`, size: 4, etag: 'b1' }], truncated: false } : { objects: [{ key: `${prefix}a.parquet`, size: 4, etag: 'a1' }], truncated: true, cursor: 'next' })
  }
  const one = { from: '2026-12-02T00:00:00.000Z', to: window.to }
  await assert.rejects(adminAnalytics(post(one), on({ list: listing, get: () => Promise.resolve(null) }), unused, queries), /vanished/)
  assert.deepEqual(pages, [undefined, 'next'])
  // An object replaced since the listing is refused by R2's precondition, which
  // answers its metadata and no body: buffering the body before comparing its
  // size let a replacement of any size into the isolate's memory first.
  const asked: unknown[] = []
  const read: string[] = []
  const replaced: EventsBucket = {
    list: listing,
    get: (key, options) => {
      asked.push(options)
      const etag = key.endsWith('a.parquet') ? 'a2' : 'b1'
      if (options.onlyIf.etagMatches !== etag) return Promise.resolve({ size: 1 << 30, etag })
      return Promise.resolve({ size: 4, etag, body: new ReadableStream(), arrayBuffer: () => { read.push(key); return Promise.resolve(new ArrayBuffer(4)) } })
    },
  }
  await assert.rejects(adminAnalytics(post(one), on(replaced), unused, queries), /changed during the read/)
  assert.deepEqual(asked, [{ onlyIf: { etagMatches: 'a1' } }, { onlyIf: { etagMatches: 'b1' } }])
  assert.equal(read.some((key) => key.endsWith('a.parquet')), false)
  const foreign: EventsBucket = { list: ({ prefix }) => Promise.resolve({ objects: [{ key: `${prefix}nested/a.parquet`, size: 1, etag: 'f' }], truncated: false }), get: () => Promise.resolve(null) }
  await assert.rejects(adminAnalytics(post(one), on(foreign), unused, queries), /unexpected event object key/)
  const invalid = await adminAnalytics(post({ from: one.from }), on(foreign), unused, queries)
  assert.equal(invalid.status, 400)
  await invalid.body?.cancel()
})

Deno.test('pages are the top rows by pageviews, limited in the SQL, beside the count of every page', () => {
  // Every distinct path once reached the response and the page's table,
  // growing with traffic: the engine itself stops at the top rows.
  const asked: string[] = []
  const result = analyticsOf(stubEngine(asked), queries, new Date(window.from), new Date(window.to), [])
  assert.equal(ADMIN_TOP_PAGES, 20)
  assert.match(asked.find((sql) => sql.includes('AS path'))!, /ORDER BY pageviews DESC, path LIMIT 20$/)
  assert.deepEqual(result.pages, [{ path: '/', pageviews: 9, visitors: 3 }])
  assert.equal(result.pagesTotal, 345)
})
