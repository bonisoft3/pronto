import assert from 'node:assert/strict'
import { EVENTS_COLUMNS } from '../../../libraries/mecha/services/lake/event.ts'
import { ADMIN_BUDGET, ADMIN_TOP_PAGES, adminAnalytics, type AdminEngine, adminWindow, analyticsOf, eventProjection, type EventsBucket, windowDays } from './edge-admin-queries.ts'

const queries = { columns: EVENTS_COLUMNS, dedup: 'SELECT * FROM lake.events', funnels: {} }
const unused = () => Promise.reject(new Error('the engine must not start'))
const post = (body: unknown) => new Request('https://queries.internal/admin/analytics', { method: 'POST', body: JSON.stringify(body) })
const window = { from: '2026-11-26T00:00:00.000Z', to: '2026-12-02T15:30:00.000Z' }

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
  assert.equal(eventProjection(EVENTS_COLUMNS), 'message_id::VARCHAR AS message_id, type::VARCHAR AS type, name::VARCHAR AS name, anonymous_id::VARCHAR AS anonymous_id, user_id::VARCHAR AS user_id, "at"::TIMESTAMPTZ AS "at", properties::JSON AS properties, received_at::TIMESTAMPTZ AS received_at')
})

Deno.test('a window over the byte or object budget is refused before any object is read', async () => {
  const gets: string[] = []
  const prefixes: string[] = []
  const bucket = (size: number, count: number): EventsBucket => ({
    list: ({ prefix }) => { prefixes.push(prefix); return Promise.resolve({ objects: Array.from({ length: count }, (_, i) => ({ key: `${prefix}${i}.parquet`, size, etag: `${i}` })), truncated: false }) },
    get: (key) => { gets.push(key); return Promise.resolve(null) },
  })
  const bytes = await adminAnalytics(post(window), bucket(ADMIN_BUDGET.bytes / 7 + 1, 1), unused, queries)
  assert.equal(bytes.status, 413)
  assert.match((await bytes.json()).error, /budget/)
  assert.deepEqual(prefixes.slice(0, 2), ['events/year=2026/month=11/day=26/', 'events/year=2026/month=11/day=27/'])
  assert.equal(prefixes.length, 7)
  const objects = await adminAnalytics(post(window), bucket(1, Math.ceil(ADMIN_BUDGET.objects / 7) + 1), unused, queries)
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
  await assert.rejects(adminAnalytics(post(one), { list: listing, get: () => Promise.resolve(null) }, unused, queries), /vanished/)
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
  await assert.rejects(adminAnalytics(post(one), replaced, unused, queries), /changed during the read/)
  assert.deepEqual(asked, [{ onlyIf: { etagMatches: 'a1' } }, { onlyIf: { etagMatches: 'b1' } }])
  assert.equal(read.some((key) => key.endsWith('a.parquet')), false)
  const foreign: EventsBucket = { list: ({ prefix }) => Promise.resolve({ objects: [{ key: `${prefix}nested/a.parquet`, size: 1, etag: 'f' }], truncated: false }), get: () => Promise.resolve(null) }
  await assert.rejects(adminAnalytics(post(one), foreign, unused, queries), /unexpected event object key/)
  const invalid = await adminAnalytics(post({ from: one.from }), foreign, unused, queries)
  assert.equal(invalid.status, 400)
  await invalid.body?.cancel()
})

Deno.test('pages are the top rows by pageviews, limited in the SQL, beside the count of every page', () => {
  // Every distinct path once reached the response and the page's table,
  // growing with traffic: the engine itself stops at the top rows.
  const asked: string[] = []
  const table = (columns: string[], rows: unknown[][]) => ({
    schema: { fields: columns.map((name) => ({ name })) },
    toArray: () => rows.map((row) => ({ toJSON: () => Object.fromEntries(columns.map((name, i) => [name, row[i]])) })),
  })
  const engine: AdminEngine = {
    registerFileBuffer() {},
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
  }
  const result = analyticsOf(engine, queries, new Date(window.from), new Date(window.to), [])
  assert.equal(ADMIN_TOP_PAGES, 20)
  assert.match(asked.find((sql) => sql.includes('AS path'))!, /ORDER BY pageviews DESC, path LIMIT 20$/)
  assert.deepEqual(result.pages, [{ path: '/', pageviews: 9, visitors: 3 }])
  assert.equal(result.pagesTotal, 345)
})
