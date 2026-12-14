import { assertEquals, assertStringIncludes } from 'jsr:@std/assert@1.0.11'
import { it, withPage } from '../../omnishell/playwright-tests/harness.ts'
import { writeEdgeAdmin } from './edge-admin.ts'
import { adminAnalyticsRoute, type AdminAccess } from './edge-admin-events.ts'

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

// The query Worker's answer (edge-admin-queries.integration.test.ts holds its
// numbers to native DuckDB); the page only draws it.
const SIGNUP = { columns: ['step', 'stage', 'event', 'entrants'], rows: [[1, '1. page:/', 'page:/', 1], [2, '2. cards.open', 'cards.open', 1], [3, '3. intent.signup', 'intent.signup', 1]] }
type Fault = 'empty' | 'chart' | 'busy' | null
const DAYS = (window: { from: string; to: string }) =>
  Array.from({ length: Math.floor((Date.parse(window.to) - Date.parse(window.from)) / 86400000) + 1 }, (_, i) => new Date(Date.parse(window.from) + i * 86400000).toISOString().slice(0, 10))
function answer(window: { from: string; to: string }, fault: Fault) {
  const day = window.to.slice(0, 10)
  // A window whose every day has pageviews, over the query Worker's top 20 of 345 pages.
  if (fault === 'busy') {
    return { window, totals: { pageviews: 9000, visitors: 400, events: 9500 }, timeline: DAYS(window).map((day, i) => ({ day, pageviews: 50 + i })),
      pages: Array.from({ length: 20 }, (_, i) => ({ path: `/articles/${i}`, pageviews: 200 - i, visitors: 100 - i })), pagesTotal: 345,
      funnels: { signup: SIGNUP }, scanned: { objects: 900, cached: 0, bytes: 4096, listMilliseconds: 1, fetchMilliseconds: 2, queryMilliseconds: 3 }, heapBytes: 1 }
  }
  return fault === 'empty'
    ? { window, totals: { pageviews: 0, visitors: 0, events: 0 }, timeline: [], pages: [], pagesTotal: 0, funnels: { signup: { columns: SIGNUP.columns, rows: SIGNUP.rows.map(row => [...row.slice(0, 3), 0]) } }, scanned: { objects: 0, cached: 0, bytes: 0, listMilliseconds: 0, fetchMilliseconds: 0, queryMilliseconds: 0 }, heapBytes: 1 }
    : { window, totals: { pageviews: 2, visitors: 1, events: 5 }, timeline: [{ day, pageviews: 2 }], pages: [{ path: '/', pageviews: 2, visitors: 1 }], pagesTotal: 1,
      funnels: { signup: fault === 'chart' ? { columns: SIGNUP.columns, rows: [[1, '1. page:/', 'page:/', 1], [2, '2. broken', 'broken', -1]] } : SIGNUP }, scanned: { objects: 1, cached: 1, bytes: 2048, listMilliseconds: 40, fetchMilliseconds: 1250, queryMilliseconds: 600 }, heapBytes: 1 }
}

it('Admin draws server results under a CSP with no engine, and distinguishes refusals, revocation and empty data', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'admin-browser-' })
  let server: Deno.HttpServer<Deno.NetAddr> | undefined
  try {
    await writeEdgeAdmin(`${dir}/public`, true)
    const headerRules = await Deno.readTextFile(`${dir}/public/_headers`)
    for await (const file of Deno.readDir(`${dir}/public/admin`)) assertEquals(/duckdb|\.wasm|queries\.json/.test(file.name), false, file.name)
    let access: 'guest' | 'denied' | 'operator' = 'operator'
    let fault: Fault = null
    let budgetDays = 31
    const asked: { from: string, to: string }[] = []
    const route = adminAnalyticsRoute({
      async fetch(request) {
        const window = await request.json()
        asked.push(window)
        // The query Worker's own refusal of a window over its byte budget.
        if (Date.parse(window.to) - Date.parse(window.from) > budgetDays * 86400000) return Response.json({ error: 'the window holds 9001 event objects, over the query Worker\'s budget' }, { status: 413 })
        return Response.json(answer(window, fault))
      },
    }, (request): Promise<AdminAccess | Response> => Promise.resolve(
      access === 'guest' || request.headers.get('cookie') !== 'session=fixture' ? new Response(null, { status: 401 })
        : access === 'denied' ? Response.json({ error: 'not an operator' }, { status: 403 })
        : { user: 'operator', asOf: new Date() }))
    // The ledger's counts as the auth core answers them: a skip names its reason.
    const CONVERSIONS = [
      { day: '2026-12-01', name: 'deck_created', destination: 'google', status: 'skipped:consent', count: 2 },
      { day: '2026-12-01', name: 'deck_created', destination: 'google', status: 'sent', count: 1 },
      { day: '2026-12-02', name: 'deck_created', destination: 'google', status: 'skipped:consent', count: 3 },
      { day: '2026-12-02', name: 'print_paid', destination: 'meta', status: 'failed', count: 1 },
    ]
    // Two outcomes on each of the window's days: 180 rows over 90 days.
    const BUSY_CONVERSIONS = (window: { from: string; to: string }) => DAYS({ from: `${window.from}T00:00:00.000Z`, to: `${window.to}T00:00:00.000Z` }).flatMap(day => [
      { day, name: 'deck_created', destination: 'google', status: 'sent', count: 4 },
      { day, name: 'deck_created', destination: 'meta', status: 'skipped:consent', count: 1 },
    ])
    const conversionsAsked: { from: string, to: string }[] = []
    const flag = {
      key: 'illustrationModel', variants: ['google', 'cloudflare'], declared: 'google', deployment_default: 'cloudflare',
      declared_values: { google: { provider: 'google', model: 'released-model' }, cloudflare: { provider: 'cloudflare', model: 'another-model' } },
      override_variant: null as string | null, value_overrides: {} as Record<string, unknown>,
    }
    const flagChanges: unknown[] = []
    server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen() {} }, async req => {
      const url = new URL(req.url)
      if (url.pathname === '/admin/analytics') return route(req)
      if (url.pathname === '/auth/admin/flags') {
        if (req.headers.get('cookie') !== 'session=fixture') return new Response(null, { status: 401 })
        if (access === 'denied') return new Response(null, { status: 403 })
        const change = await req.json()
        if (Object.hasOwn(change, 'key')) {
          if (change.value?.model === 'refused') return Response.json({ error: 'value must match the declared variant type' }, { status: 400 })
          flagChanges.push(change)
          if (!Object.hasOwn(change, 'value')) flag.override_variant = change.variant
          else if (change.value === null) delete flag.value_overrides[change.variant]
          else flag.value_overrides[change.variant] = change.value
        }
        return Response.json({ rows: [flag] })
      }
      if (url.pathname === '/auth/admin/conversions') {
        const window = await req.json()
        conversionsAsked.push(window)
        return Response.json({ ...window, rows: fault === 'empty' ? [] : fault === 'busy' ? BUSY_CONVERSIONS(window) : CONVERSIONS })
      }
      if (url.pathname === '/auth/oidc') return Response.json({ passkeys: "signup", providers: ['google', 'email'], credential: { google: 'client.apps.googleusercontent.com' } })
      const file = url.pathname === '/admin' ? '/admin/index.html' : url.pathname === '/admin/chart' ? '/admin/chart.html' : url.pathname
      const ext = file.split('.').pop()
      const mime = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json' }[ext!]
      try { return new Response(await Deno.readFile(`${dir}/public${file}`), { headers: assetHeaders(headerRules, url.pathname, mime ?? 'application/octet-stream') }) }
      catch (error) { if (error instanceof Deno.errors.NotFound) return new Response(null, { status: 404 }); throw error }
    })
    const origin = `http://127.0.0.1:${server.addr.port}`
    // A guest is sent to the app's own sign-in, coming back to /admin, and
    // its page downloads no analytics runtime.
    await withPage(async page => {
      const downloads: string[] = []
      page.on('request', req => downloads.push(new URL(req.url()).pathname))
      await page.goto(`${origin}/admin`)
      await page.getByText('Continue with email').waitFor()
      assertEquals(await page.getByText('Continue with email').getAttribute('href'), '/auth/oidc/email/start?return=%2Fadmin')
      assertEquals(await page.getByText('Sign in from the app').getAttribute('href'), '/')
      assertEquals(await page.getByText('Continue with Google').count(), 0)
      assertEquals(await page.locator('#signout').isVisible(), false)
      assertEquals(await page.locator('#controls').isVisible(), false)
      assertEquals(downloads.some(path => /duckdb|\.wasm|queries\.json|chart\.html/.test(path)), false)
      assertEquals(asked, [])
    })
    await withPage(async page => {
      const errors: string[] = []
      const downloads: string[] = []
      const posted: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      page.on('request', req => {
        downloads.push(new URL(req.url()).pathname)
        if (new URL(req.url()).pathname === '/admin/analytics') posted.push(req.postData() ?? '')
      })
      await page.context().addCookies([{ name: 'session', value: 'fixture', url: origin }])
      await page.goto(`${origin}/admin`)
      await page.waitForFunction(() => !['Reading analytics…', 'Checking access…'].includes(document.querySelector('#status')!.textContent!), undefined, { timeout: 60000 })
      assertEquals(await page.locator('#status').textContent(), 'Analytics ready.', errors.join('\n'))
      assertEquals(posted, ['{"days":7}'])
      const google = page.getByRole('group', { name: 'illustrationModel · google' })
      const cloudflare = page.getByRole('group', { name: 'illustrationModel · cloudflare' })
      await google.getByLabel('model', { exact: true }).fill('refused')
      await google.getByRole('button', { name: 'Save value' }).click()
      await page.getByText('value must match the declared variant type').waitFor()
      assertEquals(await google.getByLabel('model', { exact: true }).inputValue(), 'refused')
      await cloudflare.getByLabel('model', { exact: true }).fill('next-draft')
      await google.getByLabel('model', { exact: true }).fill('new-model')
      await google.getByRole('button', { name: 'Save value' }).click()
      await google.getByRole('button', { name: 'Restore release value' }).waitFor()
      assertEquals(await cloudflare.getByLabel('model', { exact: true }).inputValue(), 'next-draft')
      assertEquals(flagChanges, [{ key: flag.key, variant: 'google', value: { provider: 'google', model: 'new-model' } }])
      const selection = page.getByRole('combobox', { name: flag.key })
      assertEquals(await selection.locator('option:checked').innerText(), 'Deployment default (cloudflare)')
      await selection.selectOption('google')
      await page.getByRole('button', { name: 'Apply', exact: true }).click()
      await page.getByText('File: google · Live: google', { exact: true }).waitFor()
      await google.getByRole('button', { name: 'Restore release value' }).click()
      await google.getByRole('button', { name: 'Restore release value' }).waitFor({ state: 'detached' })
      assertEquals(await google.getByLabel('model', { exact: true }).inputValue(), 'released-model')
      assertEquals(await selection.inputValue(), 'google')
      assertEquals(await cloudflare.getByLabel('model', { exact: true }).inputValue(), 'next-draft')
      assertEquals(flagChanges.slice(1), [{ key: flag.key, variant: 'google' }, { key: flag.key, variant: 'google', value: null }])
      // Conversions ask for the very UTC days Analytics drew, and add the days up.
      assertEquals(conversionsAsked.at(-1), { from: asked.at(-1)!.from.slice(0, 10), to: asked.at(-1)!.to.slice(0, 10) })
      assertEquals(await page.locator('#conversions').isVisible(), true)
      assertEquals(await page.locator('#conversion-totals tbody tr').evaluateAll(rows => rows.map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent))), [
        ['deck_created', 'google', 'skipped:consent', '5'], ['deck_created', 'google', 'sent', '1'], ['print_paid', 'meta', 'failed', '1'],
      ])
      assertEquals(await page.locator('#conversion-days tbody tr').count(), CONVERSIONS.length)
      assertStringIncludes(await page.locator('#totals').innerText(), '2\t1\t5')
      assertEquals(await page.locator('#funnels tbody tr').evaluateAll(rows => rows.map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent))), SIGNUP.rows.map(row => row.map(String)))
      assertStringIncludes(await page.locator('#measurement').innerText(), '1 files (1 cached) · 0.00 MiB read on the server · list 0.04 s · fetch 1.25 s · query, transfer and drawing ')
      assertEquals(await page.locator('iframe.chart').count(), 3)
      assertEquals(await page.locator('iframe.chart').first().getAttribute('sandbox'), 'allow-scripts')
      const chart = page.frameLocator('#timeline iframe')
      await chart.locator('svg.main-svg[height="318"]').first().waitFor()
      // Plotly's drag overlay receives pointer events above the visible marks.
      await chart.locator('.scatterlayer .point').nth(6).hover({ force: true })
      await chart.locator('.hoverlayer .hovertext').waitFor()
      assertEquals((await chart.locator('.hoverlayer').textContent())!.endsWith(': 2'), true)
      assertEquals(await chart.locator('body').evaluate(() => {
        try { void parent.document; return false } catch (error) { return error instanceof DOMException && error.name === 'SecurityError' }
      }), true)
      for (const section of ['pages', 'funnels']) {
        await page.locator(`#${section} iframe`).scrollIntoViewIfNeeded()
        const bars = page.frameLocator(`#${section} iframe`)
        await bars.locator('.barlayer .point path').first().waitFor()
      }
      await page.locator('h1').scrollIntoViewIfNeeded()
      await page.mouse.move(0, 0)
      await page.screenshot({ path: `${dir}/pronto-admin-analytics.png`, fullPage: true })
      // The window control asks the server for another window; the browser draws its answer.
      await page.locator('#window').selectOption('30')
      await page.getByText('Analytics ready.', { exact: true }).waitFor()
      assertEquals(posted.at(-1), '{"days":30}')
      const thirty = asked.at(-1) as { from: string; to: string }
      assertStringIncludes(await page.locator('#range').innerText(), thirty.from.slice(0, 10))
      await page.locator('#window').selectOption('90')
      await page.getByRole('button', { name: 'Try again' }).waitFor()
      assertEquals(await page.locator('#analytics').isVisible(), false)
      // Conversions sit outside Analytics: a failed refresh hides both, never
      // leaving the last window's counts beside a refusal.
      assertEquals(await page.locator('#conversions').isVisible(), false)
      assertStringIncludes(await page.locator('#status').innerText(), 'Analytics request failed (413)')
      assertStringIncludes(await page.locator('#status').innerText(), 'budget')
      await page.locator('#window').selectOption('7')
      await page.getByText('Analytics ready.', { exact: true }).waitFor()
      fault = 'chart'
      await page.locator('#refresh').click()
      await page.getByRole('button', { name: 'Try again' }).waitFor()
      assertEquals(await page.locator('#analytics').isVisible(), false)
      assertEquals(await page.locator('#conversions').isVisible(), false)
      assertStringIncludes(await page.locator('#status').innerText(), 'Invalid chart data')
      fault = null
      await page.getByRole('button', { name: 'Try again' }).click()
      await page.getByText('Analytics ready.', { exact: true }).waitFor()
      assertEquals(await page.locator('iframe.chart').count(), 3)
      fault = 'empty'
      await page.locator('#refresh').click()
      await page.waitForFunction(() => document.querySelector('#status')!.textContent === 'Analytics ready.' && document.querySelector('#measurement')!.textContent!.startsWith('0 files'))
      assertStringIncludes(await page.locator('#pages').innerText(), 'No events')
      assertStringIncludes(await page.locator('#conversion-totals').innerText(), 'No conversions in this window.')
      assertEquals(await page.locator('iframe.chart').count(), 0)
      fault = null
      access = 'denied'
      await page.locator('#refresh').click()
      await page.waitForFunction(() => document.querySelector('#status')!.textContent!.includes('does not have Admin'))
      assertEquals(await page.locator('#analytics').isVisible(), false)
      assertEquals(await page.locator('#conversions').isVisible(), false)
      assertEquals(await page.locator('#controls').isVisible(), false)
      assertEquals(await page.locator('#signout').isVisible(), true)
      assertEquals(errors, [])
      // The Analytics page downloads no DuckDB asset: no engine, extension or event file.
      assertEquals(downloads.filter(path => /duckdb|\.wasm|extension|queries\.json|parquet|\/admin\/events/.test(path)), [])
      access = 'operator'
      for (const route of ['/admin/chart', '/admin/chart.html']) {
        const response = await page.goto(`${origin}${route}`)
        assertStringIncludes(response!.headers()['content-security-policy'], 'sandbox allow-scripts')
        assertEquals(await page.evaluate(() => {
          try { void localStorage; return false } catch (error) { return error instanceof DOMException && error.name === 'SecurityError' }
        }), true)
      }
    })
    // Seven days over the query Worker's budget on the very first load: the
    // page still offers a shorter window, and one day loads.
    budgetDays = 2
    await withPage(async page => {
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      await page.context().addCookies([{ name: 'session', value: 'fixture', url: origin }])
      await page.goto(`${origin}/admin`)
      await page.getByRole('button', { name: 'Try again' }).waitFor({ timeout: 60000 })
      assertStringIncludes(await page.locator('#status').innerText(), 'Analytics request failed (413)')
      assertEquals(await page.locator('#conversions').isVisible(), false)
      assertEquals(await page.locator('#window option').evaluateAll(options => options.map(option => (option as HTMLOptionElement).value)), ['1', '3', '7', '30', '90'])
      assertEquals(await page.locator('#window').inputValue(), '7')
      await page.locator('#window').selectOption('1')
      await page.getByText('Analytics ready.', { exact: true }).waitFor()
      assertEquals(await page.locator('#analytics').isVisible(), true)
      assertEquals(await page.locator('#conversions').isVisible(), true)
      assertEquals(errors, [])
    })
    budgetDays = 31
    await withPage(async page => {
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      await page.context().addCookies([{ name: 'session', value: 'fixture', url: origin }])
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
    // Production's 90 days drew a table row per page ever viewed, per day and
    // per day's conversion outcome: every table stops at a fixed count, and
    // says what it left to the chart or out.
    fault = 'busy'
    budgetDays = 90
    await withPage(async page => {
      const errors: string[] = []
      page.on('pageerror', error => errors.push(error.message))
      await page.context().addCookies([{ name: 'session', value: 'fixture', url: origin }])
      await page.goto(`${origin}/admin`)
      await page.waitForFunction(() => document.querySelector('#status')!.textContent === 'Analytics ready.', undefined, { timeout: 60000 })
      assertEquals(await page.locator('#timeline tbody tr').count(), 7)
      assertEquals(await page.locator('#conversion-days tbody tr').count(), 14)
      assertEquals(await page.locator('#timeline .note, #conversion-days .note').count(), 0)
      await page.locator('#window').selectOption('90')
      await page.getByText('Analytics ready.', { exact: true }).waitFor()
      const days = DAYS(asked.at(-1)!)
      assertEquals(days.length, 90)
      const cells = (selector: string) => page.locator(`${selector} tbody tr`).evaluateAll(rows => rows.map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent)))
      assertEquals((await cells('#timeline')).map(row => row[0]), days.slice(-14))
      assertEquals(await page.locator('#timeline .note').innerText(), '+76 earlier days in the chart')
      const timeline = page.frameLocator('#timeline iframe')
      await timeline.locator('.scatterlayer .point').first().waitFor()
      assertEquals(await timeline.locator('.scatterlayer .point').count(), 90)
      assertEquals(await page.locator('#pages tbody tr').count(), 20)
      assertEquals(await page.locator('#pages .note').innerText(), 'Top 20 of 345 pages')
      await page.locator('#pages iframe').scrollIntoViewIfNeeded()
      const pages = page.frameLocator('#pages iframe')
      await pages.locator('.barlayer .point').first().waitFor()
      assertEquals(await pages.locator('.barlayer .point').count(), 20)
      const conversionDays = await cells('#conversion-days')
      assertEquals(conversionDays.length, 30)
      assertEquals(conversionDays[0][0], days[75])
      assertEquals(conversionDays.at(-1)![0], days[89])
      assertEquals(await page.locator('#conversion-days .note').innerText(), '+150 more rows')
      assertEquals(await cells('#conversion-totals'), [['deck_created', 'google', 'sent', '360'], ['deck_created', 'meta', 'skipped:consent', '90']])
      assertEquals(errors, [])
    })
  } finally {
    if (server) await server.shutdown()
    await Deno.remove(dir, { recursive: true })
  }
})
