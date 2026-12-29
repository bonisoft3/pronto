/// <reference lib="dom" />
import assert from 'node:assert/strict'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseHTML } from 'npm:linkedom@0.18.4'
import { addressEdgeAssets, edgeRoutingRules, prepareAssets } from './edge-addresses.ts'
import { builtRelease, deployedRelease, holdIceServers, releasedIceServers } from './edge-ice.ts'
import { edgeHints } from './edge-hints.ts'
import { acceptedLanguages, routeAt } from '../../omnishell/interpreter/fragment.js'

const omnishell = fileURLToPath(new URL('../../omnishell', import.meta.url))

const stun = [{ urls: 'stun:stun.example:3478' }]

async function fixture(changed = false, previous?: string, presenter?: { policy: string }, units?: Record<string, unknown>, { domain, extra }: { domain?: string; extra?: Record<string, string> } = {}) {
  const out = await Deno.makeTempDir({ prefix: 'edge-addresses-' })
  const cfg = {
    ...(presenter ? { presenter } : {}),
    ...(units ? { units } : {}),
    i18n: { default: 'pt-BR', locales: { 'pt-BR': { path: 'pt' }, 'en-GB': { path: 'en' } } },
    routes: [
      { path: '/equipe/:id', nav: { label: 'Equipe' }, paths: { 'pt-BR': '/equipe/:id', 'en-GB': '/team/:id' }, files: { html: 'shell/screens/team.html', css: 'shell/screens/team.css', handlers: ['shell/handlers/save.js'], shared: ['shell/shared/base.css'] } },
      { path: '/other/:shelf?', nav: { label: 'Other', entries: [{ label: 'Mine', key: 'nav_mine', params: { shelf: 'mine' } }] }, files: { html: 'shell/screens/other.html', css: 'shell/screens/other.css' } },
    ],
  }
  const files: Record<string, string> = {
    'shell/index.html': `<html><head><meta http-equiv="Content-Security-Policy" content="script-src 'self' 'inline-speculation-rules'; require-trusted-types-for 'script'"><base href="/shell/"><link rel="preload" as="fetch" href="./shell.json" crossorigin><script type="speculationrules">{\r\n"prefetch": []}</script></head><body><script type="module" src="./boot.js"></script></body></html>`,
    'shell/boot.js': 'import "./a.js"; export const boot = true;',
    'shell/a.js': 'import "./boot.js"; export const value = ' + (changed ? '2;' : '1;'),
    'shell/unused.js': 'export const unused = true;',
    'shell/shell.json': JSON.stringify(cfg),
    'shell/screens/team.html': '<h1>Team</h1><div data-live="team"><template data-item><a data-route="other">Other</a><div data-live="player" data-filter="team_id=eq.{id}"></div></template></div>',
    'shell/screens/team.css': '@import url("shared/base.css");',
    'shell/shared/base.css': '/* url(missing.svg) */ body { background: url("./ball.svg#ball"); mask: url("./a space.svg"); background-image: url("blob:https://release.invalid/456"); cursor: url("urn:isbn:0451450523"); }',
    'shell/shared/ball.svg': '<svg/>',
    'shell/shared/a space.svg': '<svg/>',
    'shell/screens/other.html': '<h1>Other</h1>',
    'shell/screens/other.css': 'h1 { color: red }',
    'shell/handlers/save.js': '(input) => input',
    'omnishell/interpreter/vendor/ses.umd.min.js': 'globalThis.lockdown = () => {}',
    'messages/pt-BR.json': '{}',
    'messages/en-GB.json': '{}',
    'manifest.webmanifest': '{}',
    ...extra,
  }
  for (const [name, body] of Object.entries(files)) {
    await Deno.mkdir(path.dirname(path.join(out, name)), { recursive: true })
    await Deno.writeTextFile(path.join(out, name), body)
  }
  try {
    const hints = await addressEdgeAssets(omnishell, out, { previous, iceServers: stun, domain })
    const { document } = parseHTML(await Deno.readTextFile(path.join(out, 'index.html')))
    const map = document.getElementById('pronto-assets')!.textContent!
    const imports = JSON.parse(map).imports as Record<string, string>
    return { out, hints, document, map, imports, files }
  } catch (error) {
    await Deno.remove(out, { recursive: true })
    throw error
  }
}

Deno.test('edge identity hashes the served bytes, preserves module bases, and authorizes the map under CSP', async () => {
  const f = await fixture()
  try {
    for (const [canonical, url] of Object.entries(f.imports)) {
      assert.equal(path.posix.dirname(url), path.posix.dirname(canonical))
      assert.ok(!url.startsWith('//'))
      const bytes = await Deno.readFile(path.join(f.out, decodeURIComponent(url)))
      const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(n => n.toString(16).padStart(2, '0')).join('')
      assert.ok(url.includes(`_immutable-${hash}-`))
    }
    assert.equal(await Deno.readTextFile(path.join(f.out, f.imports['/shell/boot.js'])), f.files['shell/boot.js'])
    assert.equal(await Deno.readTextFile(path.join(f.out, 'shell/boot.js')), f.files['shell/boot.js'])
    const css = await Deno.readTextFile(path.join(f.out, f.imports['/shell/screens/team.css']))
    assert.ok(css.includes(f.imports['/shell/shared/base.css']))
    const shared = await Deno.readTextFile(path.join(f.out, f.imports['/shell/shared/base.css']))
    assert.ok(shared.includes(f.imports['/shell/shared/ball.svg'] + '#ball'))
    const hash = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(f.map)))))
    assert.ok(f.document.querySelector('meta')!.getAttribute('content')!.includes(`'sha256-${hash}'`))
    const speculation = f.document.querySelector('script[type="speculationrules"]')!.textContent!
    assert.ok(!speculation.includes('\r'))
    const rulesHash = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(speculation)))))
    assert.ok(f.document.querySelector('meta')!.getAttribute('content')!.includes(`'sha256-${rulesHash}'`))
    assert.equal(f.document.head.children[0].tagName, 'META')
    assert.equal(f.document.head.children[1].id, 'pronto-assets')
    const preloads = f.document.querySelectorAll('link[rel="modulepreload"]')
    assert.equal(preloads.length, 2)
    for (const preload of preloads) {
      assert.ok(preload.getAttribute('integrity')?.startsWith('sha256-'))
    }
    const bootScript = f.document.querySelector('script[type="module"][src]')
    assert.ok(bootScript?.getAttribute('integrity')?.startsWith('sha256-'))
    assert.ok(!f.hints.common.some(link => link.includes('as=script') || link.includes('modulepreload')))
    assert.ok(!f.hints.common.some(link => link.includes('unused.js')))
    assert.ok(!f.hints.common.some(link => link.includes('team.html')))
    assert.ok(f.imports['/shell/screens/team.html'].endsWith('.txt'))
    const headers = await Deno.readTextFile(path.join(f.out, '_headers'))
    assert.ok(!headers.includes('Cache-Control'))
    assert.ok(!headers.includes('/shell/*\n'))
    assert.ok(headers.startsWith(`/\n  Content-Security-Policy: ${f.document.querySelector('meta')!.getAttribute('content')}; frame-ancestors 'none'\n  X-Frame-Options: DENY\n`))
    assert.deepEqual(JSON.parse(f.map).screens, { team: ['other'], other: [] })
    assert.deepEqual(f.hints.routes[0].screens, ['other'])
    // The Worker binds an optional segment only to its entries' values (routeAt), so the hints carry them.
    assert.deepEqual(f.hints.routes[1].nav, { entries: [{ params: { shelf: 'mine' } }] })
    assert.equal(f.hints.routes[0].nav, undefined)
  } finally { await Deno.remove(f.out, { recursive: true }) }
})

Deno.test("a presenter's worker script is sent with the presenter's policy, and none is sent without one", async () => {
  const policy = "default-src 'none'; connect-src blob: data:"
  const [with_, without] = [await fixture(false, undefined, { policy }), await fixture()]
  try {
    assert.ok((await Deno.readTextFile(path.join(with_.out, '_headers'))).includes(`/omnishell/interpreter/presenter.js\n  Content-Security-Policy: ${policy}\n`))
    assert.ok(!(await Deno.readTextFile(path.join(without.out, '_headers'))).includes('presenter.js'))
  } finally { await Promise.all([with_, without].map(f => Deno.remove(f.out, { recursive: true }))) }
})

// A realm's document loaded outside the seat's frame would run at this origin
// under no policy, so the edge sends it the seat's sandbox, as the door does.
Deno.test("a realm unit's files carry the seat's sandbox and only this app may frame them; an agent's carry nothing of their own", async () => {
  const f = await fixture(false, undefined, undefined, {
    map: { isolation: 'realm', src: 'shell/units/map/index.html', files: ['shell/units/map/index.html', 'shell/units/map/lib.js'] },
    geo: { isolation: 'agent', src: 'shell/units/geo/unit.js', files: ['shell/units/geo/unit.js'] },
  })
  try {
    const headers = await Deno.readTextFile(path.join(f.out, '_headers'))
    const sandbox = "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; frame-ancestors 'self'"
    assert.ok(headers.includes(`/shell/units/map/index.html\n  Content-Security-Policy: ${sandbox}\n`))
    // Regression: assets serve a document at its bare address, which had no rule.
    assert.ok(headers.includes(`/shell/units/map\n  Content-Security-Policy: ${sandbox}\n`))
    assert.ok(headers.includes(`/shell/units/map/lib.js\n  Content-Security-Policy: ${sandbox}\n`))
    assert.ok(!headers.includes('/shell/units/geo/'))
  } finally { await Deno.remove(f.out, { recursive: true }) }
})

// Regression: generate concatenated the label with meta.domain, so one tree
// released to a second deployment framed the first one's realm host.
Deno.test("a realm subdomain is framed at its label under the release's domain, in every document and _headers, and refused without one", async () => {
  const policy = (frames: string) => `script-src 'self'; ${frames}require-trusted-types-for 'script'`
  const document = (frames: string) => `<html><head><meta http-equiv="Content-Security-Policy" content="${policy(frames)}"><base href="/shell/"></head><body><script type="module" src="./boot.js"></script></body></html>`
  const units = { pay: { isolation: 'realm', subdomain: 'payments', src: 'shell/units/pay/index.html', files: ['shell/units/pay/index.html'] } }
  const unit = `<html><head><meta http-equiv="Content-Security-Policy" content="default-src 'self'"></head><body></body></html>`
  const local = "frame-src 'self' https://payments.localhost:*; "
  const extra = { 'shell/index.html': document(local), 'documents/about/index.html': document(local), 'shell/units/pay/index.html': unit }
  const f = await fixture(false, undefined, undefined, units, { domain: 'staging.example', extra })
  try {
    const framed = "frame-src 'self' https://payments.localhost:* https://payments.staging.example"
    const directive = (html: string) => parseHTML(html).document.querySelector('meta[http-equiv="Content-Security-Policy"]')!.getAttribute('content')!.split('; ').find((d: string) => d.startsWith('frame-src'))
    assert.equal(directive(await Deno.readTextFile(path.join(f.out, 'index.html'))), framed)
    assert.equal(directive(await Deno.readTextFile(path.join(f.out, 'documents/about/index.html'))), framed)
    const headers = await Deno.readTextFile(path.join(f.out, '_headers'))
    assert.ok(headers.split('\n').find((line) => line.startsWith('  Content-Security-Policy: script-src'))!.includes(`; ${framed}; `))
    assert.equal(await Deno.readTextFile(path.join(f.out, 'shell/units/pay/index.html')), unit)
  } finally { await Deno.remove(f.out, { recursive: true }) }
  await assert.rejects(fixture(false, undefined, undefined, units, { extra }), /realm subdomains payments are hosts under the release's domain, and the release names none/)
  await assert.rejects(fixture(false, undefined, undefined, units, { domain: 'staging.example', extra: { ...extra, 'shell/index.html': document('') } }), /shell\/index.html: its Content-Security-Policy has no frame-src/)
})

// Regression: addressing copied the shell over a pre-rendered root and sent
// the shell's policy for `/`, so a cluster-less release's home page was the
// empty shell under a policy that refused the home page's own inline script.
Deno.test("a pre-rendered root keeps its document and its own policy, and /shell carries the shell's", async () => {
  const home = `<html><head><meta http-equiv="Content-Security-Policy" content="script-src 'self' 'sha256-home'"><base href="/shell/"></head><body><h1>Home</h1><script type="module" src="./boot.js"></script></body></html>`
  const f = await fixture(false, undefined, undefined, undefined, { extra: { 'index.html': home } })
  try {
    assert.equal(f.document.querySelector('h1')?.textContent, 'Home')
    const policyOf = async (file: string) => parseHTML(await Deno.readTextFile(path.join(f.out, file))).document
      .querySelector('meta[http-equiv="Content-Security-Policy"]')!.getAttribute('content')!
    const [rootPolicy, shellPolicy] = [await policyOf('index.html'), await policyOf('shell/index.html')]
    assert.ok(rootPolicy.includes("'sha256-home'"))
    assert.notEqual(rootPolicy, shellPolicy)
    const headers = await Deno.readTextFile(path.join(f.out, '_headers'))
    assert.ok(headers.startsWith(`/\n  Content-Security-Policy: ${rootPolicy}; frame-ancestors 'none'\n  X-Frame-Options: DENY\n`))
    assert.ok(headers.includes(`\n/shell\n  Content-Security-Policy: ${shellPolicy}; frame-ancestors 'none'\n  X-Frame-Options: DENY\n`))
  } finally { await Deno.remove(f.out, { recursive: true }) }
})

Deno.test('changing a module keeps unrelated asset URLs and its importing module reusable', async () => {
  const before = await fixture(), after = await fixture(true)
  try {
    assert.notEqual(before.imports['/shell/a.js'], after.imports['/shell/a.js'])
    for (const name of Object.keys(before.imports).filter(name => name !== '/shell/a.js')) assert.equal(before.imports[name], after.imports[name])
    assert.notEqual(before.map, after.map)
  } finally { await Promise.all([before, after].map(f => Deno.remove(f.out, { recursive: true }))) }
})

Deno.test('a deployment retains verified prior URLs for open tabs without replacing current canonical files', async () => {
  const before = await fixture()
  const after = await fixture(true, before.out)
  try {
    assert.equal(await Deno.readTextFile(path.join(after.out, before.imports['/shell/a.js'])), before.files['shell/a.js'])
    assert.equal(await Deno.readTextFile(path.join(after.out, 'shell/a.js')), after.files['shell/a.js'])
    for (const dir of [after.out, path.dirname(after.out), path.join(after.out, 'public')]) {
      await assert.rejects(() => prepareAssets(omnishell, { operation: 'check', tree: after.out, previous: dir, binding: {} }), /separate directory trees/)
    }
    await Deno.writeTextFile(path.join(before.out, before.imports['/shell/a.js']), 'corrupt')
    await assert.rejects(() => fixture(true, before.out), /identity mismatch/)
  } finally { await Promise.all([before, after].map(f => Deno.remove(f.out, { recursive: true }))) }
})

Deno.test('route hints follow the shell’s locale and parameter resolution without preloading unrelated screens', async () => {
  const f = await fixture()
  try {
    for (const url of ['/en/team/42', '/equipe/42?lang=en-GB']) {
      const links = edgeHints(new Request('https://app.test' + url), f.hints, routeAt, [])
      for (const name of ['/shell/screens/team.html', '/shell/handlers/save.js', '/messages/en-GB.json', '/messages/pt-BR.json']) assert.ok(links.includes(f.imports[name]))
      assert.ok(!links.includes(f.imports['/shell/screens/other.html']))
      assert.ok(links.includes('crossorigin=anonymous'))
    }
    const portuguese = edgeHints(new Request('https://app.test/equipe/42'), f.hints, routeAt, acceptedLanguages('en-GB;q=0, pt-BR;q=1'))
    assert.ok(!portuguese.includes(f.imports['/messages/en-GB.json']))
  } finally { await Deno.remove(f.out, { recursive: true }) }
})

// A release that dropped the target's list would still duel in every dev and
// CI stack, which share a network, and fail only between two homes.
Deno.test('the built edge tree serves the target\'s ICE servers, built and deployed alike', async () => {
  const f = await fixture()
  const fetched = globalThis.fetch
  // The door, answering each path from the built tree.
  globalThis.fetch = async (input: RequestInfo | URL) => {
    const url = new URL(String(input))
    assert.equal(url.origin, 'https://door.example')
    try {
      return new Response(await builtRelease(f.out)(url.pathname))
    } catch (error) {
      if (!(error instanceof Deno.errors.NotFound)) throw error
      return new Response(null, { status: 404 })
    }
  }
  try {
    assert.deepEqual(await releasedIceServers(builtRelease(f.out)), stun)
    const deployed = deployedRelease('https://door.example')
    await holdIceServers(deployed, stun, 'the deployment')
    await assert.rejects(holdIceServers(deployed, [], 'the deployment'), /the deployment carries ICE servers \[\{"urls":"stun:stun.example:3478"\}\], not \[\]/)
  } finally {
    globalThis.fetch = fetched
    await Deno.remove(f.out, { recursive: true })
  }
})

Deno.test('edge routing rules route /* to worker', async () => {
  const tmp = await Deno.makeTempDir()
  try {
    for (const dir of ['shell/screens', 'messages', 'omnishell/interpreter', 'docs']) {
      await Deno.mkdir(path.join(tmp, dir), { recursive: true })
    }
    for (const file of ['index.html', 'favicon.ico', 'robots.txt', 'sitemap.xml', 'offline-first-sw.js', '_headers']) {
      await Deno.writeTextFile(path.join(tmp, file), '')
    }
    const rules = await edgeRoutingRules(tmp)
    assert.deepEqual(rules, ['/*'])
  } finally {
    await Deno.remove(tmp, { recursive: true })
  }
})


Deno.test('a new deployment can propagate before its release is checked, while permanent errors fail', async () => {
  const fetched = globalThis.fetch
  let requests = 0
  globalThis.fetch = async () => ++requests === 1
    ? new Response(null, { status: 404 })
    : new Response('the release')
  try {
    const read = deployedRelease('https://new-worker.example')
    assert.equal(await read('/'), 'the release')
    assert.equal(requests, 2)
    globalThis.fetch = async () => new Response(null, { status: 403 })
    await assert.rejects(read('/'), /answered 403/)
  } finally {
    globalThis.fetch = fetched
  }
})

// An opaque-origin sandboxed realm iframe (/shell/units/...) navigated with
// sec-fetch-mode: navigate must not receive top-level shell Link preload hints
// carrying crossorigin=anonymous, which abort with net::ERR_FAILED under origin "null".
Deno.test('the clustered entry omits shell preload Link headers on /shell/units/*, /docs/* and auth/admin HTML', async () => {
  const edgeSource = await Deno.readTextFile(new URL('./edge-entry.ts', import.meta.url))
  assert.match(edgeSource, /\/\^\\\\\/\(\?:_immutable-\|\(\?:shell\|omnishell\|messages\|docs\|auth\|admin\)\\\\\/\)\/\.test\(url\.pathname\)/)
  const guard = new RegExp('^/(?:_immutable-|(?:shell|omnishell|messages|docs|auth|admin)/)')
  assert.equal(guard.test('/shell/units/camera-lens/index.html'), true)
  assert.equal(guard.test('/docs/ir.html'), true)
  // Regression: the app's stylesheet hints reached the auth service's button
  // page, whose policy refuses them.
  assert.equal(guard.test('/auth/oidc/google/button'), true)
  assert.match(edgeSource, /url\.pathname === '\/admin'/)
  assert.equal(guard.test('/admin/chart.html'), true)
  assert.equal(guard.test('/admin/'), true)
  assert.equal(guard.test('/administrator'), false)
  assert.equal(guard.test('/camera'), false)
  assert.equal(guard.test('/gallery'), false)
})

Deno.test('Cloudflare and container finalization preserve asset layout and template suffix differences', async () => {
  const edge = await fixture()
  const container = await Deno.makeTempDir({ prefix: 'container-addresses-' })
  try {
    for (const [name, body] of Object.entries(edge.files)) {
      await Deno.mkdir(path.dirname(path.join(container, name)), { recursive: true })
      await Deno.writeTextFile(path.join(container, name), body)
    }
    const prepared = await prepareAssets(omnishell, { operation: 'finalize', tree: container, binding: { iceServers: stun } })
    assert.ok(edge.imports['/shell/screens/team.html'].endsWith('.html.txt'))
    assert.ok(prepared!.imports['/shell/screens/team.html'].endsWith('.html'))
  } finally {
    await Deno.remove(edge.out, { recursive: true })
    await Deno.remove(container, { recursive: true })
  }
})

Deno.test('release renders the root over the SPA placeholder before addressing and checks the locale plan', async () => {
  const entry = '<html><head><base href="/shell/"><meta http-equiv="Content-Security-Policy" content="script-src \'self\'"></head><body><main id="app"></main><script type="module" src="./boot.js"></script></body></html>'
  const build = (documentAddresses: string[]) => fixture(false, undefined, undefined, undefined, { extra: {
    'index.html': entry,
    'shell/index.html': entry,
    'shell/shell.json': JSON.stringify({
      app: 'Example', documentAddresses,
      routes: [{ screen: 'home', path: '/', prerender: true, ssr: 'ssg', nav: { strip: false }, files: { html: 'shell/screens/home.html', css: 'shell/screens/home.css', handlers: [] } }],
    }),
    'shell/screens/home.html': '<section class="screen" data-screen="home"><h1>Home</h1></section>',
    'shell/screens/home.css': 'h1 { color: red }',
    'omnishell/interpreter/deferred-boot.js': '',
    'omnishell/interpreter/early-gestures.js': '',
  } })
  const { out, document } = await build(['/'])
  try {
    assert.equal(document.querySelector('[data-served] h1')?.textContent, 'Home')
    assert.ok(document.querySelector('script[data-pronto-boot]')?.getAttribute('src')?.includes('_immutable-'))
    assert.ok(!(await Deno.readTextFile(path.join(out, 'shell/index.html'))).includes('data-served'))
  } finally {
    await Deno.remove(out, { recursive: true })
  }
  await assert.rejects(build(['/missing']), /expected documents \/missing, rendered \//)
})
