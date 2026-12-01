import assert from 'node:assert/strict'
import { adminEventReads, type AdminEventsBucket, type AdminEventObject } from './edge-admin-events.ts'

const key = 'events/year=2026/month=11/day=30/a.parquet'
const metadata: AdminEventObject = { key, size: 8, etag: 'version', httpEtag: '"version"' }
function fixture() {
  const calls: string[] = []
  let admitted = true
  let changed = false
  let guards = 0
  const bucket: AdminEventsBucket = {
    list(options) { calls.push('list'); assert.equal(options.prefix, 'events/year=2026/month=11/day=30/'); assert.equal(options.limit, 256); return Promise.resolve({ objects: [metadata], truncated: false }) },
    head(name) { calls.push('head'); assert.equal(name, key); return Promise.resolve(metadata) },
    get(name, options) {
      calls.push('get'); assert.equal(name, key); assert.equal(options.onlyIf.etagMatches, 'version')
      const bytes = new TextEncoder().encode('PAR1data')
      const part = options.range ? bytes.slice(options.range.offset, options.range.offset + options.range.length) : bytes
      return Promise.resolve({ ...metadata, ...(changed ? {} : { body: new Response(part).body! }) })
    },
  }
  const read = adminEventReads(bucket, 'events', () => { guards++; return Promise.resolve(admitted ? null : new Response('denied', { status: 403 })) })
  const at = (path: string, init?: RequestInit) => read(new Request(`https://app.test${path}`, init))
  return { bucket, at, calls, revoke: () => { admitted = false }, change: () => { changed = true }, guards: () => guards }
}
const object = `/admin/events/object?key=${encodeURIComponent(key)}`

Deno.test('every Admin list, head and range rechecks permission and cannot enter shared caches', async () => {
  const f = fixture()
  const list = await f.at('/admin/events?partition=2026-11-30')
  assert.equal(list.status, 200)
  assert.deepEqual(await list.json(), { partition: '2026-11-30', objects: [{ key, size: 8, etag: '"version"' }], cursor: null })
  const head = await f.at(object, { method: 'HEAD' })
  assert.equal(head.headers.get('content-length'), '8')
  assert.equal(await head.text(), '')
  f.revoke()
  for (const path of [object, '/admin/events?partition=2026-11-30']) {
    const refused = await f.at(path, { headers: { range: 'bytes=0-3' } })
    assert.equal(refused.status, 403)
    assert.equal(refused.headers.get('cache-control'), 'private, no-store')
    assert.equal(refused.headers.get('vary'), 'Cookie, Authorization')
    await refused.text()
  }
  assert.equal(f.guards(), 4)
  assert.deepEqual(f.calls, ['list', 'head'])
})

Deno.test('Admin range reads preserve byte counts, suffixes, open ranges and object identity', async () => {
  const f = fixture()
  for (const [range, expected, contentRange] of [
    ['bytes=0-3', 'PAR1', 'bytes 0-3/8'], ['bytes=-4', 'data', 'bytes 4-7/8'],
    ['bytes=4-', 'data', 'bytes 4-7/8'], ['bytes=4-99', 'data', 'bytes 4-7/8'],
  ]) {
    const response = await f.at(object, { headers: { range } })
    assert.equal(response.status, 206)
    assert.equal(response.headers.get('content-range'), contentRange)
    assert.equal(response.headers.get('content-length'), '4')
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.equal(await response.text(), expected)
  }
  const replacement = await f.at(object, { headers: { range: 'bytes=0-3', 'if-range': '"old"' } })
  assert.equal(replacement.status, 200)
  assert.equal(await replacement.text(), 'PAR1data')
  f.change()
  const changed = await f.at(object, { headers: { range: 'bytes=0-3' } })
  assert.equal(changed.status, 412)
  await changed.text()
})

Deno.test('Admin rejects foreign prefixes, URLs, traversal, duplicate parameters and invalid partitions before storage', async () => {
  const f = fixture()
  for (const value of ['other/year=2026/month=11/day=30/a.parquet', 'https://elsewhere.test/a.parquet', 'events/../secrets', 'events/year=2026/month=02/day=30/a.parquet', 'events/year=2026/month=11/day=30/a..parquet', key + '/extra']) {
    const response = await f.at(`/admin/events/object?key=${encodeURIComponent(value)}`)
    assert.equal(response.status, 400, value); await response.text()
  }
  for (const query of ['partition=2026-02-30', 'partition=2026-11-30&prefix=private', 'partition=2026-11-30&partition=2026-11-29', 'partition=2026-11-30&cursor=']) {
    const response = await f.at(`/admin/events?${query}`)
    assert.equal(response.status, 400, query); await response.text()
  }
  assert.deepEqual(f.calls, [])
})

Deno.test('malformed or unsatisfiable ranges never fetch an object body', async () => {
  const f = fixture()
  for (const range of ['bytes=8-', 'bytes=-0', 'bytes=4-2', 'bytes=0-1,4-5', 'bytes=-', 'bytes=9007199254740992-', 'items=0-3']) {
    const response = await f.at(object, { headers: { range } })
    assert.equal(response.status, 416, range); await response.text()
  }
  assert.equal(f.calls.includes('get'), false)
})

Deno.test('authorization failures and storage failures do not become empty analytics', async () => {
  const f = fixture()
  const unavailable = adminEventReads(f.bucket, 'events', () => Promise.reject(new Error('membership unavailable')))
  await assert.rejects(unavailable(new Request(`https://app.test${object}`)), /membership unavailable/)
  assert.deepEqual(f.calls, [])
  f.bucket.list = () => Promise.reject(new Error('bucket unavailable'))
  await assert.rejects(f.at('/admin/events?partition=2026-11-30'), /bucket unavailable/)
  f.bucket.list = () => Promise.resolve({ objects: [{ ...metadata, key: 'private/secret.parquet' }], truncated: false })
  await assert.rejects(f.at('/admin/events?partition=2026-11-30'), /escaped its partition/)
})

Deno.test('Admin reads use the bound auth service with the device cookie, never a claimed browser identity', async () => {
  const { adminEventAuthorization } = await import('./edge-admin-events.ts')
  let status = 200
  const authorize = adminEventAuthorization(async (request) => {
    assert.equal(new URL(request.url).pathname, '/auth/admin')
    assert.equal(request.method, 'POST')
    assert.equal(request.headers.get('cookie'), '__Host-mecha_session=signed')
    assert.equal(request.headers.get('origin'), 'https://app.test')
    assert.equal(request.headers.has('authorization'), false)
    assert.equal(request.headers.has('x-admin'), false)
    return Response.json(status === 200 ? { user: { id: 'operator' } } : { error: 'not an administrator' }, { status })
  })
  const request = new Request(`https://app.test${object}`, { headers: { cookie: '__Host-mecha_session=signed', origin: 'https://app.test', authorization: 'Bearer alleged-admin', 'x-admin': 'true' } })
  assert.equal(await authorize(request), null)
  status = 403
  assert.equal((await authorize(request))?.status, 403)
  const broken = adminEventAuthorization(() => Promise.resolve(Response.json({})))
  await assert.rejects(broken(request), /named no account/)
})

Deno.test('partition pagination stays bounded and distinguishes empty data from a missing object', async () => {
  const f = fixture()
  f.bucket.list = (options) => {
    assert.equal(options.prefix, 'events/year=2026/month=11/day=30/')
    assert.equal(options.limit, 256)
    if (options.cursor) {
      assert.equal(options.cursor, 'next-page')
      return Promise.resolve({ objects: [], truncated: false })
    }
    return Promise.resolve({ objects: [metadata], truncated: true, cursor: 'next-page' })
  }
  assert.equal((await (await f.at('/admin/events?partition=2026-11-30')).json()).cursor, 'next-page')
  assert.deepEqual(await (await f.at('/admin/events?partition=2026-11-30&cursor=next-page')).json(), { partition: '2026-11-30', objects: [], cursor: null })
  f.bucket.head = () => Promise.resolve(null)
  const missing = await f.at(object)
  assert.equal(missing.status, 404)
  await missing.text()
})

Deno.test('unexpected objects fail loudly and denied HEAD never returns a body', async () => {
  const f = fixture()
  f.bucket.list = () => Promise.resolve({ objects: [{ ...metadata, key: key.replace('a.parquet', 'nested/a.parquet') }], truncated: false })
  await assert.rejects(f.at('/admin/events?partition=2026-11-30'), /unexpected event object key/)
  f.revoke()
  assert.equal(await (await f.at(object, { method: 'HEAD' })).text(), '')
})
