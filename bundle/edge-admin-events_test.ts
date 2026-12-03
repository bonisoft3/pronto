import assert from 'node:assert/strict'
import { adminAnalyticsRoute, adminEventAuthorization, type AdminAccess } from './edge-admin-events.ts'

const asOf = new Date('2026-12-02T15:30:00.000Z')
function fixture(answer: (request: Request) => Promise<Response> = () => Promise.resolve(Response.json({ totals: {} }))) {
  const sent: { from: string; to: string }[] = []
  let refusal: Response | null = null
  let checks = 0
  const route = adminAnalyticsRoute({
    async fetch(request) {
      assert.equal(new URL(request.url).pathname, '/admin/analytics')
      assert.equal(request.method, 'POST')
      sent.push(await request.clone().json())
      return answer(request)
    },
  }, (): Promise<AdminAccess | Response> => { checks++; return Promise.resolve(refusal ?? { user: 'operator', asOf }) })
  const post = (body: unknown, init: RequestInit = {}) => route(new Request('https://app.test/admin/analytics', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), ...init }))
  return { route, post, sent, refuse: (response: Response) => { refusal = response }, checks: () => checks }
}

Deno.test('a guest or a non-operator gets the cluster refusal and no query reaches the query Worker', async () => {
  const f = fixture()
  for (const status of [401, 403]) {
    f.refuse(Response.json({ error: 'refused' }, { status }))
    const refused = await f.post({ days: 7 })
    assert.equal(refused.status, status)
    assert.equal(refused.headers.get('cache-control'), 'private, no-store')
    assert.deepEqual(await refused.json(), { error: 'refused' })
  }
  assert.equal(f.checks(), 2)
  assert.deepEqual(f.sent, [])
})

Deno.test('the window is the last days UTC days ending at the authorization time', async () => {
  const f = fixture()
  for (const [body, from] of [[{}, '2026-11-26T00:00:00.000Z'], [{ days: 1 }, '2026-12-02T00:00:00.000Z'], [{ days: 90 }, '2026-09-04T00:00:00.000Z']] as const) {
    const response = await f.post(body)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    assert.equal(response.headers.get('vary'), 'Cookie')
    await response.body?.cancel()
    assert.deepEqual(f.sent.at(-1), { from, to: asOf.toISOString() })
  }
})

Deno.test('the route refuses other methods, bodies and windows before any query', async () => {
  const f = fixture()
  assert.equal((await f.route(new Request('https://app.test/admin/analytics'))).status, 405)
  assert.equal((await f.post({ days: 7 }, { headers: { 'content-type': 'text/plain' } })).status, 415)
  for (const body of [{ days: 0 }, { days: 91 }, { days: 1.5 }, { days: '7' }, { days: 7, sql: 'SELECT 1' }, [7], null]) {
    const response = await f.post(body)
    assert.equal(response.status, 400, JSON.stringify(body))
    await response.body?.cancel()
  }
  assert.deepEqual(f.sent, [])
})

Deno.test("the query Worker's refusal and failure reach the operator unchanged", async () => {
  let status = 413
  const f = fixture(() => Promise.resolve(Response.json({ error: 'over budget' }, { status })))
  const refused = await f.post({ days: 90 })
  assert.equal(refused.status, 413)
  assert.deepEqual(await refused.json(), { error: 'over budget' })
  status = 500
  assert.equal((await f.post({})).status, 500)
})

Deno.test('authorization uses the bound auth service with the device cookie, never a claimed browser identity', async () => {
  let status = 200
  let body: unknown = { user: { id: 'operator' }, asOf: asOf.toISOString() }
  const authorize = adminEventAuthorization(async (request) => {
    assert.equal(new URL(request.url).pathname, '/auth/admin')
    assert.equal(request.method, 'POST')
    assert.equal(request.headers.get('cookie'), '__Host-mecha_session=signed')
    assert.equal(request.headers.get('origin'), 'https://app.test')
    assert.equal(request.headers.has('authorization'), false)
    assert.equal(request.headers.has('x-admin'), false)
    return Response.json(status === 200 ? body : { error: 'not an administrator' }, { status })
  })
  const request = new Request('https://app.test/admin/analytics', { method: 'POST', headers: { cookie: '__Host-mecha_session=signed', origin: 'https://app.test', authorization: 'Bearer alleged-admin', 'x-admin': 'true' } })
  assert.deepEqual(await authorize(request), { user: 'operator', asOf })
  status = 403
  assert.equal(((await authorize(request)) as Response).status, 403)
  status = 200
  body = { asOf: asOf.toISOString() }
  await assert.rejects(authorize(request), /named no account/)
  body = { user: { id: 'operator' } }
  await assert.rejects(authorize(request), /named no server time/)
})

Deno.test('an authorization failure fails the request rather than answering empty analytics', async () => {
  let reached = false
  const route = adminAnalyticsRoute({ fetch: () => { reached = true; return Promise.resolve(Response.json({})) } }, () => Promise.reject(new Error('membership unavailable')))
  await assert.rejects(route(new Request('https://app.test/admin/analytics', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })), /membership unavailable/)
  assert.equal(reached, false)
})
