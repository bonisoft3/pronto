import assert from 'node:assert/strict'
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { EVENTS_COLUMNS } from '../../../libraries/mecha/services/lake/event.ts'
import { startWorker } from '../../../libraries/mecha/packages/pglite-workerd/wrangler-dev.ts'
import { PRONTO_RUNTIME_CLOUDFLARE_WORKER_COMPATIBILITY_DATE } from './cloudflare-runtime.ts'
import { placeQueries, writeEdgeCompute } from './edge-compute.ts'

const here = new URL('../', import.meta.url)
async function run(cmd: string, args: string[], stdin?: string): Promise<string> {
  const child = new Deno.Command(cmd, { args, cwd: here, stdin: stdin === undefined ? 'null' : 'piped', stdout: 'piped', stderr: 'piped' }).spawn()
  if (stdin !== undefined) {
    const writer = child.stdin.getWriter()
    await writer.write(new TextEncoder().encode(stdin))
    await writer.close()
  }
  const result = await child.output()
  if (!result.success) throw new Error(`${cmd} ${args.join(' ')}: ${new TextDecoder().decode(result.stderr)}`)
  return new TextDecoder().decode(result.stdout)
}
const funnelModels = async (): Promise<{ dedup: string; funnel: string }> =>
  JSON.parse(
    await run('cue', [
      'export',
      './testdata/emit/events',
      '-e',
      '{dedup: _funnelFiles[".pronto/rill/models/events_dedup.sql"].text, funnel: _funnelFiles[".pronto/rill/models/funnel_signup.sql"].text}',
      '--out',
      'json',
    ]),
  )

const FROM = '2026-11-24T00:00:00.000Z'
const TO = '2026-11-30T18:00:00.000Z'

/** Basin's layout at Snapcards' roll: a file per 16 minutes of arrivals, by
 * UTC day of receipt. Visitors are spread over the window and the day before
 * it; every sixth page view is delivered twice, 400 s apart, so the copies
 * land in different files; every eleventh visitor's events arrive 30 hours
 * late, in a later partition or after the window's end; every seventh signs
 * up after the funnel's hour. Every third reads one of 400 articles, each
 * read two or three times, so the top pages end inside a tie. */
const FIXTURE = (dir: string) => `
SET TimeZone='UTC';
CREATE TABLE visitors AS SELECT v, TIMESTAMPTZ '${FROM}' - INTERVAL 1 HOUR + to_seconds(((v * 487) % (7 * 86400 + 3600))::BIGINT) AS start FROM range(3000) t(v);
CREATE TABLE steps AS
  SELECT v, 'page' AS type, '/' AS name, '{"path":"/"}' AS properties, start AS moment, 0 AS step FROM visitors
  UNION ALL SELECT v, 'page', '/kids', '{"path":"/kids"}', start + INTERVAL 30 SECOND, 1 FROM visitors WHERE v % 9 = 0
  UNION ALL SELECT v, 'page', '/articles/' || (v % 400), '{"path":"/articles/' || (v % 400) || '"}', start + INTERVAL 90 SECOND, 4 FROM visitors WHERE v % 3 = 1
  UNION ALL SELECT v, 'track', 'cards.open', CASE WHEN v % 3 = 0 THEN '{"deck":"other"}' ELSE '{"deck":"starter"}' END, start + INTERVAL 60 SECOND, 2 FROM visitors WHERE v % 4 <> 3
  UNION ALL SELECT v, 'track', 'intent.signup', '{}', start + CASE WHEN v % 7 = 0 THEN INTERVAL 2 HOUR ELSE INTERVAL 120 SECOND END, 3 FROM visitors WHERE v % 5 IN (0, 1, 2);
CREATE TABLE deliveries AS
  SELECT v || '-' || step AS message_id, type, name, 'anon-' || v AS anonymous_id, NULL::VARCHAR AS user_id, moment AS "at", properties,
    moment + CASE WHEN v % 11 = 0 THEN INTERVAL 30 HOUR ELSE INTERVAL 5 SECOND END AS received_at FROM steps
  UNION ALL SELECT v || '-' || step, type, name, 'anon-' || v, NULL, moment, properties, moment + INTERVAL 405 SECOND FROM steps WHERE step = 0 AND v % 6 = 0;
COPY (SELECT message_id, type, name, anonymous_id, user_id, "at", properties, received_at,
    strftime(received_at, '%Y') AS year, strftime(received_at, '%m') AS month, strftime(received_at, '%d') AS day,
    (epoch(received_at)::BIGINT % 86400) // 960 AS slot FROM deliveries)
  TO '${dir}' (FORMAT PARQUET, COMPRESSION ZSTD, PARTITION_BY (year, month, day, slot));
`

/** The same SQL in native DuckDB over every fixture file, with no partition
 * selection: what the query Worker answers must be this. */
const NATIVE = (dir: string, out: string, dedup: string, funnel: string) => `
SET TimeZone='UTC';
CREATE SCHEMA lake;
CREATE VIEW lake.events AS SELECT message_id, type, name, anonymous_id, user_id, "at", properties::JSON AS properties, received_at
  FROM read_parquet('${dir}/events/*/*/*/*.parquet', hive_partitioning=false, union_by_name=true)
  WHERE "at" BETWEEN TIMESTAMPTZ '${FROM}' AND TIMESTAMPTZ '${TO}' AND received_at BETWEEN TIMESTAMPTZ '${FROM}' AND TIMESTAMPTZ '${TO}';
CREATE TEMP TABLE events_dedup AS ${dedup.trim().replace(/;$/, '')};
.mode json
.once ${out}/totals.json
SELECT count(*) FILTER (WHERE type='page') AS pageviews, count(DISTINCT anonymous_id) AS visitors, count(*) AS events FROM events_dedup;
.once ${out}/timeline.json
SELECT strftime("at", '%Y-%m-%d') AS day, count(*) AS pageviews FROM events_dedup WHERE type='page' GROUP BY day ORDER BY day;
.once ${out}/pages.json
SELECT coalesce(properties->>'path', name) AS path, count(*) AS pageviews, count(DISTINCT anonymous_id) AS visitors FROM events_dedup WHERE type='page' GROUP BY path ORDER BY pageviews DESC, path;
.once ${out}/funnel.json
${funnel.trim().replace(/;$/, '')};
.once ${out}/raw.json
SELECT count(*) AS deliveries, count(DISTINCT message_id) AS messages, count(*) FILTER (WHERE received_at > "at" + INTERVAL 1 HOUR) AS late FROM lake.events;
`

Deno.test('the query Worker answers Admin over 600 Parquet objects as native DuckDB does', async () => {
  const root = await Deno.makeTempDir({ prefix: 'edge-admin-queries-' })
  const mecha = new URL('../../../libraries/mecha/', import.meta.url).pathname
  const omnishell = new URL('../../omnishell/', import.meta.url).pathname
  const { dedup, funnel } = await funnelModels()
  const fixture = path.join(root, 'fixture')
  await Deno.mkdir(fixture)
  await run('duckdb', [':memory:'], FIXTURE(path.join(fixture, 'hive')))
  // DuckDB's partition directories as Basin's keys: events/year=/month=/day=/<file>.parquet.
  const objects: { key: string; file: string }[] = []
  for await (const year of Deno.readDir(path.join(fixture, 'hive'))) for await (const month of Deno.readDir(path.join(fixture, 'hive', year.name))) for await (const day of Deno.readDir(path.join(fixture, 'hive', year.name, month.name))) {
    const partition = path.join(fixture, 'hive', year.name, month.name, day.name)
    await Deno.mkdir(path.join(fixture, 'events', year.name, month.name, day.name), { recursive: true })
    for await (const slot of Deno.readDir(partition)) for await (const file of Deno.readDir(path.join(partition, slot.name))) {
      const key = `events/${year.name}/${month.name}/${day.name}/${slot.name.replace('=', '-')}-${file.name}`
      await Deno.rename(path.join(partition, slot.name, file.name), path.join(fixture, key))
      objects.push({ key, file: path.join(fixture, key) })
    }
  }
  const native = path.join(root, 'native')
  await Deno.mkdir(native)
  await run('duckdb', [':memory:'], NATIVE(fixture, native, dedup, funnel))
  const expected = Object.fromEntries(await Promise.all(['totals', 'timeline', 'pages', 'funnel', 'raw'].map(async (name) => [name, JSON.parse(await Deno.readTextFile(path.join(native, `${name}.json`)))])))
  const inWindow = objects.filter(({ key }) => /day=(2[4-9]|30)\//.test(key) && key.includes('month=11'))
  assert.ok(inWindow.length >= 600, `${inWindow.length} objects in the window`)
  // The fixture exercises what dedup and the window must handle.
  assert.ok(expected.raw[0].deliveries > expected.raw[0].messages, 'repeated deliveries')
  assert.ok(expected.raw[0].late > 0, 'late arrivals')

  const { queries } = await writeEdgeCompute(path.join(root, 'release'), mecha, omnishell, [], 'fixture', { bucket: 'fixture-events', columns: EVENTS_COLUMNS, dedup, funnels: { signup: funnel } })
  // As publish-edge.ts places it, from what `wrangler r2 bucket info` reports.
  await placeQueries(path.join(root, 'release', queries!.deployment), () => Promise.resolve(JSON.stringify({ name: 'fixture-events', location: 'ENAM' })))
  // A Worker beside it fills the same local bucket and reaches the query Worker by its service binding, as the app Worker does.
  await Deno.mkdir(path.join(root, 'seed'))
  await Deno.writeTextFile(path.join(root, 'seed/seed.js'), `export default { async fetch(request, env) {
  const url = new URL(request.url)
  if (request.method === 'PUT') { await env.EVENTS.put(decodeURIComponent(url.pathname.slice(1)), await request.arrayBuffer()); return new Response(null, { status: 204 }) }
  return env.QUERIES.fetch(request)
} }`)
  await Deno.writeTextFile(path.join(root, 'seed/wrangler.jsonc'), JSON.stringify({
    name: 'fixture-seed', main: 'seed.js', compatibility_date: PRONTO_RUNTIME_CLOUDFLARE_WORKER_COMPATIBILITY_DATE,
    r2_buckets: [{ binding: 'EVENTS', bucket_name: 'fixture-events' }], services: [{ binding: queries!.binding, service: queries!.service }],
  }))
  const worker = await startWorker(pathToFileURL(path.join(root, 'seed/wrangler.jsonc')), path.join(root, 'state'), [pathToFileURL(path.join(root, 'release', queries!.deployment))])
  try {
    let next = 0
    await Promise.all(Array.from({ length: 16 }, async () => {
      while (next < objects.length) {
        const { key, file } = objects[next++]
        const put = await fetch(`${worker.origin}/${encodeURIComponent(key)}`, { method: 'PUT', body: await Deno.readFile(file) })
        assert.equal(put.status, 204, await put.text())
      }
    }))
    const ask = async (body: unknown) => {
      const started = performance.now()
      const response = await fetch(`${worker.origin}/admin/analytics`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      const text = await response.text()
      return { status: response.status, text, timing: response.headers.get('server-timing'), milliseconds: performance.now() - started }
    }
    const timings: number[] = []
    const splits = []
    let answer
    for (let i = 0; i < 3; i++) {
      const { status, text, timing, milliseconds } = await ask({ from: FROM, to: TO })
      assert.equal(status, 200, text)
      answer = JSON.parse(text)
      const { listMilliseconds: list, fetchMilliseconds: fetch, queryMilliseconds: query } = answer.scanned
      assert.equal(timing, `list;dur=${list}, fetch;dur=${fetch}, query;dur=${query}`)
      // The first request reads every object from R2, the next from the cache.
      assert.equal(answer.scanned.cached, i === 0 ? 0 : inWindow.length)
      timings.push(milliseconds)
      splits.push({ list, fetch, query })
    }
    const bytes = await Promise.all(inWindow.map(async ({ file }) => (await Deno.stat(file)).size))
    assert.deepEqual(answer.scanned.objects, inWindow.length)
    assert.deepEqual(answer.scanned.bytes, bytes.reduce((a, b) => a + b, 0))
    assert.deepEqual(answer.window, { from: FROM, to: TO })
    assert.deepEqual(answer.totals, expected.totals[0])
    assert.deepEqual(answer.timeline, expected.timeline)
    // Native DuckDB's every page, of which the Worker answers the top rows.
    assert.ok(expected.pages.length > 300, `${expected.pages.length} pages`)
    assert.equal(expected.pages[19].pageviews, expected.pages[20].pageviews, 'the top rows end inside a tie')
    assert.equal(answer.pages.length, 20)
    assert.deepEqual(answer.pages, expected.pages.slice(0, 20))
    assert.equal(answer.pagesTotal, expected.pages.length)
    assert.deepEqual(answer.funnels.signup.columns, Object.keys(expected.funnel[0]))
    assert.deepEqual(answer.funnels.signup.rows, expected.funnel.map((row: Record<string, unknown>) => Object.values(row)))
    assert.ok(answer.heapBytes < 128 * 1024 * 1024, `engine heap ${answer.heapBytes}`)
    console.log(JSON.stringify({ objects: answer.scanned.objects, bytes: answer.scanned.bytes, splits, requestMilliseconds: timings.map(Math.round), heapBytes: answer.heapBytes, funnel: answer.funnels.signup.rows }))
    const widest = await ask({ from: '2026-09-02T00:00:00.000Z', to: TO })
    assert.equal(widest.status, 200, widest.text)
    assert.ok(JSON.parse(widest.text).scanned.objects > inWindow.length)
    console.log(JSON.stringify({ window: '90 days', objects: JSON.parse(widest.text).scanned.objects, requestMilliseconds: Math.round(widest.milliseconds) }))
    const wider = await ask({ from: '2026-09-01T00:00:00.000Z', to: TO })
    assert.equal(wider.status, 400, wider.text)
  } finally {
    await worker.stop()
    await Deno.remove(root, { recursive: true })
  }
})
