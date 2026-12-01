import { fileURLToPath } from 'node:url'
import { assertEquals, assertStringIncludes } from 'jsr:@std/assert@1.0.11'
import { DuckDBInstance } from 'npm:@duckdb/node-api@1.5.6-r.1'
import { it, withPage } from '../../omnishell/playwright-tests/harness.ts'
import { writeEdgeAdmin } from './edge-admin.ts'
import { adminEventReads } from './edge-admin-events.ts'
import { EVENTS_COLUMNS } from '../../../libraries/mecha/services/lake/event.ts'

function assetHeaders(rules: string, pathname: string, mime: string): Headers {
  const headers = new Headers({ 'content-type': mime })
  let matched = false
  for (const line of rules.split('\n')) {
    if (line.startsWith('/')) matched = line.endsWith('*') ? pathname.startsWith(line.slice(0, -1)) : pathname === line
    else if (matched && line.startsWith('  ')) {
      const colon = line.indexOf(':')
      headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim())
    }
  }
  return headers
}

it('Admin loads pinned WASM under CSP, reads authenticated Parquet, and distinguishes revocation and empty data', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'admin-browser-' })
  const database = await DuckDBInstance.create(':memory:')
  const con = await database.connect()
  let server: Deno.HttpServer | undefined
  try {
    await Deno.mkdir(`${dir}/rill/models`, { recursive: true })
    for (const name of ['events_dedup', 'funnel_signup']) {
      const result = await new Deno.Command('cue', { args: ['export', './testdata/emit', '-e', `_funnelFiles["rill/models/${name}.sql"].text`, '--out', 'text'], cwd: new URL('../', import.meta.url), stdout: 'piped', stderr: 'piped' }).output()
      if (!result.success) throw new Error(new TextDecoder().decode(result.stderr))
      await Deno.writeFile(`${dir}/rill/models/${name}.sql`, result.stdout)
    }
    await writeEdgeAdmin(`${dir}/public`, dir, fileURLToPath(new URL('../../omnishell/', import.meta.url)), EVENTS_COLUMNS)
    const headerRules = await Deno.readTextFile(`${dir}/public/_headers`)
    await con.run(`CREATE TABLE events (${EVENTS_COLUMNS})`)
    const now = new Date()
    const day = now.toISOString().slice(0, 10)
    const stamp = new Date(now.getTime() - 3600000).toISOString()
    await con.run(`INSERT INTO events VALUES
      ('one','page','/','visitor',NULL,'${stamp}','{"path":"/"}','${stamp}'),
      ('one','page','/','visitor',NULL,'${stamp}','{"path":"/"}','${now.toISOString()}'),
      ('two','track','cards.open','visitor',NULL,'${stamp}','{"deck":"starter"}','${stamp}'),
      ('three','track','intent.signup','visitor',NULL,'${stamp}','{}','${stamp}')`)
    await con.run(`UPDATE events SET "at"="at"+INTERVAL '1 minute' WHERE message_id='two'; UPDATE events SET "at"="at"+INTERVAL '2 minutes' WHERE message_id='three'`)
    for await (const file of Deno.readDir(`${dir}/public/admin`)) assertEquals((await Deno.stat(`${dir}/public/admin/${file.name}`)).size < 25 * 1024 * 1024, true, file.name)
    const padding = Array.from({ length: 4000 }, () => crypto.randomUUID()).join('')
    await con.run(`UPDATE events SET properties=json_merge_patch(properties, '{"padding":"${padding}"}') WHERE message_id='two'`)
    const boundary = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 6))
    await con.run(`INSERT INTO events VALUES
      ('before','page','/before','outside',NULL,'${new Date(boundary.getTime() - 1).toISOString()}','{}','${stamp}'),
      ('late','track','late','visitor',NULL,'${new Date(boundary.getTime() + 1).toISOString()}','{}','${new Date(boundary.getTime() - 1).toISOString()}'),
      ('late','track','late','visitor',NULL,'${new Date(boundary.getTime() + 1).toISOString()}','{}','${stamp}'),
      ('distinct','page','/','visitor',NULL,'${stamp}','{"path":"/"}','${stamp}')`)
    await con.run(`CREATE SCHEMA lake; CREATE VIEW lake.events AS SELECT * FROM main.events; CREATE VIEW events_dedup AS SELECT * FROM (${await Deno.readTextFile(`${dir}/rill/models/events_dedup.sql`)}) WHERE "at">=TIMESTAMPTZ '${boundary.toISOString()}'`)
    const expected = (await con.runAndReadAll(await Deno.readTextFile(`${dir}/rill/models/funnel_signup.sql`))).getRowsJson().map(row => row.map(String))
    await con.run(`COPY events TO '${dir}/fixture.parquet' (FORMAT PARQUET, COMPRESSION ZSTD)`)
    const bytes = await Deno.readFile(`${dir}/fixture.parquet`)
    const key = `events/year=${day.slice(0, 4)}/month=${day.slice(5, 7)}/day=${day.slice(8)}/fixture.parquet`
    const object = { key, size: bytes.length, etag: 'fixture', httpEtag: '"fixture"' }
    let listingFault: 'size' | 'cursor' | null = null
    let chartFault = false
    let allowed = true, empty = false, transferred = 0, ranged = 0, full = 0
    const reader = adminEventReads({
      list: ({ prefix }) => Promise.resolve({ objects: !empty && key.startsWith(prefix) ? [object] : [], truncated: false }),
      head: () => Promise.resolve(object),
      get: (_, options) => {
        const range = options.range
        const body = range ? bytes.slice(range.offset, range.offset + range.length) : bytes
        transferred += body.length; if (range) ranged++; else full++
        return Promise.resolve({ ...object, body: new Response(body).body! })
      },
    }, 'events', (req) => Promise.resolve(allowed && req.headers.get('cookie') === 'admin=fixture' ? null : new Response('denied', { status: 403 })))
    server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen() {} }, async req => {
      const url = new URL(req.url)
      if (url.pathname === '/admin/events' && listingFault) return Response.json({ objects: listingFault === 'size' ? [{ ...object, size: 257 * 1024 * 1024 }] : [], cursor: listingFault === 'cursor' ? 'repeated' : null })
      if (url.pathname === '/admin/queries.json' && chartFault) {
        const queries = JSON.parse(await Deno.readTextFile(`${dir}/public/admin/queries.json`))
        return Response.json({ ...queries, funnels: { broken: "SELECT 1 AS step, NULL AS stage, 'broken' AS event, 1 AS entrants" } })
      }
      if (url.pathname.startsWith('/admin/events')) return reader(req)
      if (url.pathname.startsWith('/auth/admin') && !req.headers.get('cookie')) return new Response(null, { status: 401 })
      if (url.pathname.startsWith('/auth/admin')) return Response.json(allowed ? { enrolled: true, passkey: true, recent: true, setupRecent: true, asOf: new Date().toISOString() } : { error: 'denied' }, { status: allowed ? 200 : 403 })
      const file = url.pathname === '/admin' ? '/admin/index.html' : url.pathname === '/admin/chart' ? '/admin/chart.html' : url.pathname
      const ext = file.split('.').pop()
      const mime = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', wasm: 'application/wasm' }[ext!]
      try { return new Response(await Deno.readFile(`${dir}/public${file}`), { headers: assetHeaders(headerRules, url.pathname, mime ?? 'application/octet-stream') }) }
      catch (error) { if (error instanceof Deno.errors.NotFound) return new Response(null, { status: 404 }); throw error }
    })
    const origin = `http://127.0.0.1:${server.addr.port}`
    await withPage(async page => {
      const downloads: string[] = []
      page.on('request', req => downloads.push(new URL(req.url()).pathname))
      await page.goto(`${origin}/admin`)
      await page.getByText('Continue with email').waitFor()
      assertEquals(downloads.some(path => /analytics.js|duckdb|queries.json|chart.js|chart.html/.test(path)), false)
    })
    await withPage(async page => {
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      await page.context().addCookies([{ name: 'admin', value: 'fixture', url: origin }])
      await page.goto(`${origin}/admin`)
      await page.waitForFunction(() => document.querySelector('#status')!.textContent !== 'Reading analytics…' && document.querySelector('#status')!.textContent !== 'Checking access…', undefined, { timeout: 60000 })
      assertEquals(await page.locator('#status').textContent(), 'Analytics ready.', errors.join('\n'))
      assertStringIncludes(await page.locator('#totals').innerText(), '2\t1\t5')
      assertEquals(await page.locator('#funnels tbody tr').evaluateAll(rows => rows.map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent))), expected)
      console.log(`Admin fixture: ${bytes.length} bytes stored, ${transferred} bytes transferred, ${ranged} range reads; ${await page.locator('#measurement').innerText()}`)
      assertEquals(ranged > 0, true)
      assertEquals(full, 0)
      assertEquals(transferred < bytes.length * 1.1, true, 'summary and funnel queries must reuse the materialized scan')
      assertEquals(await page.locator('iframe.chart').count(), 3)
      assertEquals(await page.locator('iframe.chart').first().getAttribute('sandbox'), 'allow-scripts')
      const chart = page.frameLocator('#timeline iframe')
      await chart.locator('svg.main-svg[height="318"]').first().waitFor()
      // Plotly's drag overlay receives pointer events above the visible marks.
      await chart.locator('.scatterlayer .point').nth(Math.floor((Date.parse(stamp) - boundary.getTime()) / 86400000)).hover({ force: true })
      await chart.locator('.hoverlayer .hovertext').waitFor()
      assertEquals((await chart.locator('.hoverlayer').textContent())!.endsWith(': 2'), true)
      assertEquals(await chart.locator('body').evaluate(() => {
        try { void parent.document; return false } catch (error) { return error instanceof DOMException && error.name === 'SecurityError' }
      }), true)
      await chart.locator('[data-title="Zoom in"]').click()
      await chart.locator('[data-title="Reset axes"]').click()
      for (const section of ['pages', 'funnels']) {
        await page.locator(`#${section} iframe`).scrollIntoViewIfNeeded()
        const bars = page.frameLocator(`#${section} iframe`)
        await bars.locator('.barlayer .point path').first().waitFor()
        await bars.locator('.barlayer .point path').first().hover({ force: true })
        await bars.locator('.hoverlayer .hovertext').waitFor()
      }
      await page.locator('h1').scrollIntoViewIfNeeded()
      await page.mouse.move(0, 0)
      await page.screenshot({ path: `${dir}/pronto-admin-analytics.png`, fullPage: true })
      for (const fault of ['size', 'cursor'] as const) {
        listingFault = fault
        await page.locator('#refresh').click()
        await page.getByRole('button', { name: 'Try again' }).waitFor()
        assertEquals(await page.locator('#analytics').isVisible(), false)
        assertStringIncludes(await page.locator('#status').innerText(), fault === 'size' ? 'scan limit' : 'repeated a cursor')
        listingFault = null
        await page.getByRole('button', { name: 'Try again' }).click()
        await page.getByText('Analytics ready.', { exact: true }).waitFor()
      }
      chartFault = true
      await page.locator('#refresh').click()
      await page.getByRole('button', { name: 'Try again' }).waitFor()
      assertEquals(await page.locator('#analytics').isVisible(), false)
      assertStringIncludes(await page.locator('#status').innerText(), 'Invalid chart data')
      chartFault = false
      await page.getByRole('button', { name: 'Try again' }).click()
      await page.getByText('Analytics ready.', { exact: true }).waitFor()
      assertEquals(await page.locator('#analytics').isVisible(), true)
      assertEquals(await page.locator('iframe.chart').count(), 3)
      empty = true
      await page.locator('#refresh').click()
      await page.waitForFunction(() => document.querySelector('#status')!.textContent === 'Analytics ready.' && document.querySelector('#measurement')!.textContent!.startsWith('0 files'))
      assertStringIncludes(await page.locator('#pages').innerText(), 'No events')
      assertEquals(await page.locator('iframe.chart').count(), 0)
      allowed = false
      await page.locator('#refresh').click()
      await page.waitForFunction(() => document.querySelector('#status')!.textContent!.includes('does not have Admin'))
      assertEquals(await page.locator('#analytics').isVisible(), false)
      assertEquals(errors, [])
      for (const route of ['/admin/chart', '/admin/chart.html']) {
        const response = await page.goto(`${origin}${route}`)
        assertStringIncludes(response!.headers()['content-security-policy'], 'sandbox allow-scripts')
        assertEquals(await page.evaluate(() => {
          try { void localStorage; return false } catch (error) { return error instanceof DOMException && error.name === 'SecurityError' }
        }), true)
      }
    })
    listingFault = null
    chartFault = false
    allowed = true
    empty = false
    await withPage(async page => {
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      await page.context().addCookies([{ name: 'admin', value: 'fixture', url: origin }])
      await page.goto(`${origin}/admin`)
      await page.waitForFunction(() => document.querySelector('#status')!.textContent === 'Analytics ready.', undefined, { timeout: 60000 })
      for (const section of ['timeline', 'pages', 'funnels']) {
        await page.locator(`#${section} iframe`).scrollIntoViewIfNeeded()
        const chartFrame = page.frameLocator(`#${section} iframe`)
        await chartFrame.locator('svg.main-svg').first().waitFor()
        const svgWidth = Number(await chartFrame.locator('svg.main-svg').first().getAttribute('width'))
        assertEquals(svgWidth > 0 && svgWidth <= 360, true, `expected mobile ${section} SVG width <= 360, got ${svgWidth}`)
      }
      assertEquals(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
      const headerHeights = await page.locator('#funnels th').evaluateAll(ths => ths.map(th => th.getBoundingClientRect().height))
      assertEquals(headerHeights.length, 4)
      for (const h of headerHeights) assertEquals(h > 0 && h < 48, true, `expected single-line funnel header, got height ${h}`)
      assertEquals(errors, [])
    }, { viewport: { width: 390, height: 844 } })
  } finally {
    if (server) await server.shutdown()
    con.closeSync(); database.closeSync()
    await Deno.remove(dir, { recursive: true })
  }
})


it('Admin enrolls a verified email session, creates and confirms a browser passkey over HTTPS, then enforces revocation', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const { authCore } = await import('../../../libraries/mecha/services/auth/core.ts')
  const { prepareAuthTables, EVOLVE_AUTH_TABLES } = await import('../../../libraries/mecha/services/auth/schema.ts')
  const { providersFrom } = await import('../../../libraries/mecha/services/auth/oidc.ts')
  const { signJwt } = await import('../../../libraries/mecha/services/auth/jwt.ts')
  const { SESSION_COOKIE } = await import('../../../libraries/mecha/services/auth/session.ts')
  const { adminEventAuthorization } = await import('./edge-admin-events.ts')
  const dir = await Deno.makeTempDir({ prefix: 'admin-auth-browser-' })
  const db = await PGlite.create()
  let server: Deno.HttpServer | undefined
  try {
    await Deno.mkdir(`${dir}/rill/models`, { recursive: true })
    await Deno.writeTextFile(`${dir}/rill/models/events_dedup.sql`, 'SELECT * FROM lake.events')
    await writeEdgeAdmin(`${dir}/public`, dir, fileURLToPath(new URL('../../omnishell/', import.meta.url)), EVENTS_COLUMNS)
    const headerRules = await Deno.readTextFile(`${dir}/public/_headers`)
    await Deno.writeTextFile(`${dir}/openssl.cnf`, '[req]\ndistinguished_name=dn\nx509_extensions=v3\n[dn]\nCN=localhost\n[v3]\nsubjectAltName=DNS:localhost\nbasicConstraints=CA:FALSE\n')
    const certificate = await new Deno.Command('openssl', { args: ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', `${dir}/key.pem`, '-out', `${dir}/cert.pem`, '-days', '1', '-subj', '/CN=localhost', '-config', `${dir}/openssl.cnf`], stdout: 'null', stderr: 'piped' }).output()
    if (!certificate.success) throw new Error(new TextDecoder().decode(certificate.stderr))
    await db.exec('CREATE TABLE app_user(id uuid PRIMARY KEY, handle text UNIQUE NOT NULL); CREATE TABLE admin_member(group_id text, user_id uuid, PRIMARY KEY(group_id,user_id));')
    await db.exec(prepareAuthTables() + EVOLVE_AUTH_TABLES)
    const id = crypto.randomUUID(), secret = 'browser-admin-test-secret'
    await db.query("INSERT INTO app_user VALUES ($1,'operator')", [id])
    await db.query("INSERT INTO mecha_auth.identity_link(provider,issuer,sub,user_id,email) VALUES ('email','https://id.example.test','operator',$1,'operator@example.test')", [id])
    const core = authCore({
      db: { query: async (sql, params) => (await db.query(sql, params)).rows, tx: fn => db.transaction(tx => fn(async (sql, params) => (await tx.query(sql, params)).rows)) },
      secret, rpId: () => 'localhost', origin: req => new URL(req.url).origin, ceremonyOrigins: req => [new URL(req.url).origin], nativeSchemes: [],
      providers: providersFrom(k => ({ OIDC_PROVIDERS: 'email', OIDC_EMAIL_CLIENT_ID: 'origin', OIDC_EMAIL_ISSUER: 'https://id.example.test' }[k])),
      admin: { emails: ['operator@example.test'], membership: { table: 'admin_member', group: 'group_id', user: 'user_id' } },
    })
    const read = adminEventReads({ list: () => Promise.resolve({ objects: [], truncated: false }), head: () => { throw new Error('unexpected head') }, get: () => { throw new Error('unexpected get') } }, 'events', adminEventAuthorization(req => core.route(req)!))
    server = Deno.serve({ hostname: '127.0.0.1', port: 0, cert: await Deno.readTextFile(`${dir}/cert.pem`), key: await Deno.readTextFile(`${dir}/key.pem`), onListen() {} }, async req => {
      const pathname = new URL(req.url).pathname
      const auth = core.route(req)
      if (auth) return auth
      if (pathname.startsWith('/admin/events')) return read(req)
      const file = pathname === '/admin' ? '/admin/index.html' : pathname
      const mime = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json' }[file.split('.').pop()!]
      try { return new Response(await Deno.readFile(`${dir}/public${file}`), { headers: assetHeaders(headerRules, pathname, mime ?? 'application/octet-stream') }) }
      catch (error) { if (error instanceof Deno.errors.NotFound) return new Response(null, { status: 404 }); throw error }
    })
    const origin = `https://localhost:${server.addr.port}`
    await withPage(async page => {
      const cdp = await page.context().newCDPSession(page)
      await cdp.send('WebAuthn.enable')
      await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } })
      const now = Math.floor(Date.now() / 1000)
      const session = (since: number) => signJwt(secret, { purpose: 'device-session', sub: id, way: { kind: 'provider', provider: 'email', issuer: 'https://id.example.test', sub: 'operator' }, since, exp: now + 3600 })
      await page.context().addCookies([{ name: SESSION_COOKIE, value: await session(now - 601), url: origin, secure: true, httpOnly: true, sameSite: 'Lax' }])
      await page.goto(`${origin}/admin`)
      await page.getByText('Sign in again with email before setting up your passkey.').waitFor()
      await page.getByText('Continue with email').waitFor()
      await page.context().addCookies([{ name: SESSION_COOKIE, value: await session(now), url: origin, secure: true, httpOnly: true, sameSite: 'Lax' }])
      await page.reload()
      await page.getByRole('button', { name: 'Set up Admin' }).click()
      await page.getByRole('button', { name: 'Create a passkey' }).click()
      await page.getByRole('button', { name: 'Confirm access' }).click()
      await page.getByText('Analytics ready.', { exact: true }).waitFor({ timeout: 60000 })
      assertEquals((await page.context().cookies()).find(cookie => cookie.name === SESSION_COOKIE)?.path, '/')
      assertEquals(await page.evaluate(async () => (await fetch('/admin/events?partition=2026-11-30')).status), 200)
      await db.query('DELETE FROM admin_member WHERE user_id=$1', [id])
      assertEquals(await page.evaluate(async () => (await fetch('/admin/events?partition=2026-11-30')).status), 403)
      await page.getByRole('button', { name: 'Refresh' }).click()
      await page.getByText('This account does not have Admin access.').waitFor()
      await page.getByRole('button', { name: 'Try again' }).waitFor()
      await page.getByRole('button', { name: 'Sign out' }).click()
      await page.getByText('Continue with email').waitFor()
      await cdp.detach()
    }, { ignoreHTTPSErrors: true } as any)
  } finally {
    if (server) await server.shutdown()
    await db.close()
    await Deno.remove(dir, { recursive: true })
  }
})
