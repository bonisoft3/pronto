import { ADMIN_MAX_DAYS } from './edge-admin-queries.ts'

const DAY = 86_400_000
const DEFAULT_DAYS = 7
const headers = () => new Headers({ 'cache-control': 'private, no-store', 'vary': 'Cookie', 'x-content-type-options': 'nosniff' })
const answer = (status: number, error: string) => Response.json({ error }, { status, headers: headers() })
const privately = (response: Response) => {
  const out = new Response(response.body, response)
  for (const [name, value] of headers()) out.headers.set(name, value)
  return out
}

export type AdminAccess = { user: string; asOf: Date }

/** `auth` is the app's bound cluster, not a URL supplied by the browser: its
 * refusal (401 guest, 403 not an operator) comes back as it was given. */
export function adminEventAuthorization(auth: (request: Request) => Promise<Response>) {
  return async (request: Request): Promise<AdminAccess | Response> => {
    const sent = new Headers()
    for (const name of ['cookie', 'origin']) {
      const value = request.headers.get(name)
      if (value !== null) sent.set(name, value)
    }
    const checked = await auth(new Request(new URL('/auth/admin', request.url), { method: 'POST', headers: sent, signal: request.signal }))
    if (!checked.ok) return checked
    if (checked.status !== 200) throw new Error('invalid Admin authorization response')
    const body = await checked.json()
    if (typeof body?.user?.id !== 'string' || !body.user.id) throw new Error('Admin authorization named no account')
    const asOf = new Date(body.asOf)
    if (typeof body.asOf !== 'string' || !Number.isFinite(asOf.getTime())) throw new Error('Admin authorization named no server time')
    return { user: body.user.id, asOf }
  }
}

/** POST /admin/analytics {days}: the last `days` UTC days up to the
 * authorization's server time, answered by the query Worker only after the
 * operator is checked. Nothing is cached. */
export function adminAnalyticsRoute(queries: { fetch(request: Request): Promise<Response> }, authorize: (request: Request) => Promise<AdminAccess | Response>) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...Object.fromEntries(headers()), allow: 'POST' } })
    // A JSON body cannot be sent cross-site without a preflight this route never grants.
    if (!(request.headers.get('content-type') ?? '').startsWith('application/json')) return answer(415, 'the body is JSON')
    const text = await request.text()
    const access = await authorize(request)
    if (access instanceof Response) return privately(access)
    let body: unknown
    try { body = text ? JSON.parse(text) : {} } catch (error) {
      if (error instanceof SyntaxError) return answer(400, 'the body is not JSON')
      throw error
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body) || Object.keys(body).some((key) => key !== 'days')) return answer(400, 'the body is {days}')
    const days = (body as { days?: unknown }).days ?? DEFAULT_DAYS
    if (!Number.isInteger(days) || (days as number) < 1 || (days as number) > ADMIN_MAX_DAYS) return answer(400, `days is an integer from 1 to ${ADMIN_MAX_DAYS}`)
    const to = access.asOf
    const from = new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), to.getUTCDate()) - ((days as number) - 1) * DAY)
    return privately(await queries.fetch(new Request('https://queries.internal/admin/analytics', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ from: from.toISOString(), to: to.toISOString() }), signal: request.signal,
    })))
  }
}
