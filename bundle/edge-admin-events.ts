export type AdminEventObject = { key: string; size: number; etag: string; httpEtag: string }
export interface AdminEventsBucket {
  list(options: { prefix: string; limit: number; cursor?: string }): Promise<{ objects: AdminEventObject[]; truncated: boolean; cursor?: string }>
  head(key: string): Promise<AdminEventObject | null>
  get(key: string, options: { range?: { offset: number; length: number }; onlyIf: { etagMatches: string } }): Promise<(AdminEventObject & { body?: ReadableStream<Uint8Array> }) | null>
}

const headers = () => new Headers({ 'cache-control': 'private, no-store', 'vary': 'Cookie, Authorization', 'x-content-type-options': 'nosniff' })
const answer = (status: number, message: string) => Response.json({ error: message }, { status, headers: headers() })
const day = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value

/** The guard must check the verified session and current operator membership
 * on every call. No decision, listing or object response is shared across requests. */
export function adminEventReads(bucket: AdminEventsBucket, prefix: string, authorize: (request: Request) => Promise<Response | null>) {
  if (!/^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(prefix)) throw new Error('invalid Admin event prefix')
  const objectKey = (key: string) => {
    if (!key.startsWith(`${prefix}/`)) return false
    const match = /^year=(\d{4})\/month=(\d{2})\/day=(\d{2})\/([a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.parquet)$/.exec(key.slice(prefix.length + 1))
    return !!match && !match[4].includes('..') && day(`${match[1]}-${match[2]}-${match[3]}`)
  }
  return async (request: Request): Promise<Response> => {
    const denied = await authorize(request)
    if (denied !== null) {
      if (denied.ok) throw new Error('Admin authorization must return a refusal or null')
      const response = new Response(request.method === 'HEAD' ? null : denied.body, denied)
      for (const [name, value] of headers()) response.headers.set(name, value)
      return response
    }
    if (!['GET', 'HEAD'].includes(request.method)) return new Response(null, { status: 405, headers: { ...Object.fromEntries(headers()), allow: 'GET, HEAD' } })
    const url = new URL(request.url)
    const params = url.searchParams
    if ([...params.keys()].some((key) => params.getAll(key).length !== 1)) return answer(400, 'duplicate parameter')
    if (url.pathname === '/admin/events') {
      if (request.method !== 'GET' || [...params.keys()].some((key) => !['partition', 'cursor'].includes(key))) return answer(400, 'invalid listing request')
      const partition = params.get('partition') ?? ''
      const cursor = params.get('cursor') ?? undefined
      if (!day(partition) || (cursor !== undefined && (!cursor || cursor.length > 2048))) return answer(400, 'invalid partition or cursor')
      const [year, month, date] = partition.split('-')
      const selected = `${prefix}/year=${year}/month=${month}/day=${date}/`
      const result = await bucket.list({ prefix: selected, limit: 256, ...(cursor ? { cursor } : {}) })
      if (result.truncated && !result.cursor) throw new Error('truncated event listing has no cursor')
      // A cursor is opaque provider state, never authority to widen the prefix.
      if (result.objects.some((object) => !object.key.startsWith(selected))) throw new Error('event listing escaped its partition')
      if (result.objects.some(object => !objectKey(object.key))) throw new Error('unexpected event object key')
      return Response.json({ partition, objects: result.objects.map(({ key, size, httpEtag }) => ({ key, size, etag: httpEtag })), cursor: result.truncated ? result.cursor : null }, { headers: headers() })
    }
    if (url.pathname !== '/admin/events/object') return answer(404, 'not found')
    const key = params.get('key') ?? ''
    if ([...params.keys()].some((name) => name !== 'key') || !objectKey(key)) return answer(400, 'invalid event object key')
    const object = await bucket.head(key)
    if (!object) return answer(404, 'event object not found')
    const out = headers()
    out.set('content-type', 'application/vnd.apache.parquet')
    out.set('accept-ranges', 'bytes')
    out.set('etag', object.httpEtag)
    let offset = 0
    let length = object.size
    const range = request.method === 'GET' && (!request.headers.has('if-range') || request.headers.get('if-range') === object.httpEtag) ? request.headers.get('range') : null
    if (range !== null) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range)
      if (!match || (!match[1] && !match[2])) return answer(416, 'invalid byte range')
      const first = match[1] ? Number(match[1]) : null
      const last = match[2] ? Number(match[2]) : null
      if ((first !== null && !Number.isSafeInteger(first)) || (last !== null && !Number.isSafeInteger(last))) return answer(416, 'invalid byte range')
      offset = first ?? Math.max(0, object.size - last!)
      const end = first === null || last === null ? object.size - 1 : Math.min(last, object.size - 1)
      length = end - offset + 1
      if (offset >= object.size || length <= 0) {
        out.set('content-range', `bytes */${object.size}`)
        return new Response(null, { status: 416, headers: out })
      }
      out.set('content-range', `bytes ${offset}-${end}/${object.size}`)
    }
    out.set('content-length', String(length))
    if (request.method === 'HEAD') return new Response(null, { headers: out })
    // A replacement between head and get must not splice two object versions
    // into the same Parquet scan or advertise a different body's byte count.
    const body = await bucket.get(key, { ...(range ? { range: { offset, length } } : {}), onlyIf: { etagMatches: object.etag } })
    if (!body) return answer(404, 'event object not found')
    if (!body.body) return answer(412, 'event object changed')
    return new Response(body.body, { status: range ? 206 : 200, headers: out })
  }
}

/** `auth` is the app's bound cluster, not a URL supplied by the browser. */
export function adminEventAuthorization(auth: (request: Request) => Promise<Response>) {
  return async (request: Request): Promise<Response | null> => {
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
    return null
  }
}
