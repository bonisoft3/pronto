import assert from 'node:assert/strict'
import { releasedIceServers, settledRelease } from './edge-ice.ts'

const pageWith = (imports: Record<string, string>) =>
  `<!doctype html><html><head><script id="pronto-assets" type="importmap">${JSON.stringify({ imports })}</script></head></html>`

const builtImports = {
  '/shell/shell.json': '/shell/_immutable-new-shell.json',
  '/omnishell/interpreter/shell.js': '/omnishell/interpreter/_immutable-new-shell.js',
  '/robots.txt': '/_immutable-new-robots.txt',
}

Deno.test('settledRelease waits across stale / import maps and 404 assets until 3 consecutive matches', async () => {
  const oldPage = pageWith({
    '/shell/shell.json': '/shell/_immutable-old-shell.json',
    '/omnishell/interpreter/shell.js': '/omnishell/interpreter/_immutable-old-shell.js',
  })
  const newPage = pageWith(builtImports)
  const calls: string[] = []
  let round = 0
  await settledRelease(
    async (url) => {
      assert.equal(url, '/')
      return newPage
    },
    'https://example.test',
    (input) => {
      const pathname = new URL(String(input)).pathname
      calls.push(pathname)
      if (pathname === '/') {
        round++
        if (round === 1) return Promise.resolve(new Response(oldPage, { status: 200 }))
        return Promise.resolve(new Response(newPage, { status: 200 }))
      }
      if (round === 2 && pathname === builtImports['/robots.txt']) {
        return Promise.resolve(new Response('not found', { status: 404 }))
      }
      return Promise.resolve(new Response('ok', { status: 200 }))
    },
    { delayMs: 0, timeoutMs: 5000, streak: 3 },
  )
  assert.equal(calls.filter((p) => p === '/').length, 5)
})

Deno.test('settledRelease throws with the last mismatch on timeout', async () => {
  const newPage = pageWith(builtImports)
  await assert.rejects(
    () =>
      settledRelease(
        async () => newPage,
        'https://example.test',
        (input) => {
          const pathname = new URL(String(input)).pathname
          if (pathname === '/') return Promise.resolve(new Response(newPage, { status: 200 }))
          if (pathname === builtImports['/robots.txt']) return Promise.resolve(new Response('missing', { status: 404 }))
          return Promise.resolve(new Response('ok', { status: 200 }))
        },
        { delayMs: 0, timeoutMs: -1, streak: 3 },
      ),
    /did not settle on this release: \/_immutable-new-robots\.txt answered 404/,
  )
})

Deno.test('releasedIceServers re-reads / when a mid-deploy shell.json URL 404s', async () => {
  const oldUrl = '/shell/_immutable-old-shell.json'
  const newUrl = '/shell/_immutable-new-shell.json'
  let rootCalls = 0
  const ice = await releasedIceServers(
    async (url) => {
      if (url === '/') {
        rootCalls++
        return pageWith({ '/shell/shell.json': rootCalls === 1 ? oldUrl : newUrl })
      }
      if (url === oldUrl) throw new Error(`${oldUrl} answered 404`)
      assert.equal(url, newUrl)
      return JSON.stringify({ iceServers: [{ urls: 'stun:example.test' }] })
    },
    { delayMs: 0 },
  )
  assert.equal(rootCalls, 2)
  assert.deepEqual(ice, [{ urls: 'stun:example.test' }])
})
