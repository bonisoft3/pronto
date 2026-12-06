import assert from 'node:assert/strict'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { EVENTS_COLUMNS } from '../../../libraries/mecha/services/lake/event.ts'
import { validate } from '../../../libraries/mecha/services/lake/event.ts'
import shape from '../events/shape.json' with { type: 'json' }
import { answerEvents, eventsPlan, eventsRelease, provisionEvents, releaseEvents, REQUESTS_PER_MINUTE, sinkArgs, streamSchema } from './edge-events.ts'
import { clusterEntry, entrySpecifier } from './edge-entry.ts'

const event = (n: number) => ({
  message_id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  type: 'track',
  name: 'deck_created',
  anonymous_id: 'guest-1',
  user_id: null,
  at: '2026-11-27T10:00:00.000-03:00',
  properties: { deck: 'starter' },
})

function fakeStream() {
  const sent: unknown[][] = []
  return { sent, send: (records: unknown[]) => { sent.push(records); return Promise.resolve() } }
}

// The terminal's sendBeacon on pagehide posts a Blob typed application/json;
// Cloudflare adds the client's address.
const post = (body: BodyInit, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
  new Request('https://app.example/e', { method: 'POST', body, headers: { 'cf-connecting-ip': '203.0.113.7', ...headers } })

/** A Rate Limiting binding that passes `allowed` calls a key, recording each. */
function fakeLimit(allowed = Infinity) {
  const keys: string[] = []
  return { keys, limit: ({ key }: { key: string }) => { keys.push(key); return Promise.resolve({ success: keys.filter((k) => k === key).length <= allowed }) } }
}
const open = fakeLimit()

Deno.test('a valid batch is sent once, each event with the receipt time the lake writer stamps', async () => {
  const stream = fakeStream()
  const res = await answerEvents(post(new Blob([JSON.stringify({ batch: [event(1), event(2)] })], { type: 'application/json' })), stream, validate, open)
  assert.equal(res.status, 200)
  assert.equal(await res.text(), '')
  assert.equal(stream.sent.length, 1)
  const [rows] = stream.sent as Record<string, unknown>[][]
  assert.deepEqual(rows.map((r) => r.message_id), [event(1).message_id, event(2).message_id])
  assert.match(String(rows[0].received_at), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/)
  assert.deepEqual(Object.keys(rows[0]).sort(), [...Object.keys(event(1)), 'received_at'].sort())
})

// Parity with the container door (events.integration.test.ts): the same
// bodies get the same statuses and name the same fault, and none reaches the
// stream — Basin drops a row that misses its schema without a word.
Deno.test('the edge door refuses what the container door refuses, and sends none of it', async (t) => {
  const stream = fakeStream()
  await t.step('a body past 64 KB is 413', async () => {
    const big = JSON.stringify({ batch: [{ ...event(3), properties: { pad: 'x'.repeat(2 * 1024 * 1024) } }] })
    assert.equal((await answerEvents(post(big), stream, validate, open)).status, 413)
  })
  await t.step('a body past the bound without a content-length is 413', async () => {
    const chunks = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(shape.maxBytes + 1)); c.close() } })
    assert.equal((await answerEvents(post(chunks, {}), stream, validate, open)).status, 413)
  })
  await t.step(`${shape.maxEvents + 1} events are 400, naming the bound`, async () => {
    const res = await answerEvents(post(JSON.stringify({ batch: Array.from({ length: shape.maxEvents + 1 }, (_, i) => event(100 + i)) })), stream, validate, open)
    assert.equal(res.status, 400)
    assert.match(await res.text(), /a batch holds at most 100 events/)
  })
  await t.step('a body that is not JSON is 400', async () => {
    assert.equal((await answerEvents(post('not json'), stream, validate, open)).status, 400)
  })
  await t.step('a batch with one bad event is refused whole, naming it', async () => {
    const res = await answerEvents(post(JSON.stringify({ batch: [event(4), { ...event(5), context: {} }] })), stream, validate, open)
    assert.equal(res.status, 400)
    assert.match(await res.text(), /batch\[1\]\.context is not a field of an event/)
  })
  await t.step('a GET is 405', async () => {
    assert.equal((await answerEvents(new Request('https://app.example/e'), stream, validate, open)).status, 405)
  })
  assert.equal(stream.sent.length, 0)
})

// /e is open and its ids are claims (the record's ruling): past its rate an
// address is refused before its body is read, and nothing reaches the stream.
Deno.test('an address past its rate is 429, keyed by CF-Connecting-IP, and sends nothing', async () => {
  const stream = fakeStream()
  const limit = fakeLimit(1)
  const body = () => JSON.stringify({ batch: [event(1)] })
  assert.equal((await answerEvents(post(body()), stream, validate, limit)).status, 200)
  const refused = await answerEvents(post(body()), stream, validate, limit)
  assert.equal(refused.status, 429)
  assert.match(await refused.text(), /requests a minute/)
  assert.equal((await answerEvents(post(body(), { 'cf-connecting-ip': '198.51.100.1' }), stream, validate, limit)).status, 200)
  assert.deepEqual(limit.keys, ['203.0.113.7', '203.0.113.7', '198.51.100.1'])
  assert.equal(stream.sent.length, 2)
  const anonymous = new Request('https://app.example/e', { method: 'POST', body: body() })
  await assert.rejects(() => answerEvents(anonymous, stream, validate, limit), /CF-Connecting-IP/)
})

Deno.test('a send the stream refuses fails the request, never answered as accepted', async () => {
  const failing = { send: () => Promise.reject(new Error('stream unavailable')) }
  await assert.rejects(() => answerEvents(post(JSON.stringify({ batch: [event(1)] })), failing, validate, open), /stream unavailable/)
})

Deno.test('the stream schema is the lake table\'s columns, as the writer creates them', () => {
  assert.deepEqual(streamSchema(EVENTS_COLUMNS), {
    fields: [
      { name: 'message_id', type: 'string', required: true },
      { name: 'type', type: 'string', required: true },
      { name: 'name', type: 'string', required: true },
      { name: 'anonymous_id', type: 'string', required: true },
      { name: 'user_id', type: 'string', required: false },
      { name: 'at', type: 'timestamp', unit: 'millisecond', required: true },
      { name: 'properties', type: 'json', required: true },
      { name: 'received_at', type: 'timestamp', unit: 'millisecond', required: true },
      { name: 'flags', type: 'json', required: false },
    ],
  })
  assert.throws(() => streamSchema('n BIGINT NOT NULL'), /BIGINT/)
})

Deno.test('the binding and /e exist only for an app that declares meta.events', () => {
  const none = eventsRelease(undefined, './edge-events.ts', './event.ts')
  assert.deepEqual(none, { imports: '', route: '', wrangler: {} })
  const plan = eventsPlan('snap-cards', EVENTS_COLUMNS)
  assert.deepEqual(
    { bucket: plan.bucket, path: plan.path, partitioning: plan.partitioning, stream: plan.stream, sink: plan.sink, pipeline: plan.pipeline },
    { bucket: 'snap-cards-events', path: 'events', partitioning: 'year=%Y/month=%m/day=%d', stream: 'snap_cards_events_v2', sink: 'snap_cards_events_v2_parquet', pipeline: 'snap_cards_events_v2_to_lake' },
  )
  const some = eventsRelease(plan, './edge-events.ts', './event.ts')
  assert.deepEqual(some.wrangler, {
    pipelines: [{ binding: 'EVENTS', stream: 'snap_cards_events_v2' }],
    ratelimits: [{ name: 'EVENTS_LIMIT', namespace_id: plan.limits, simple: { limit: REQUESTS_PER_MINUTE, period: 60 } }],
  })
  // A positive integer, unique in the account, so each app counts its own.
  assert.match(plan.limits, /^[1-9]\d*$/)
  assert.notEqual(eventsPlan('other-app', EVENTS_COLUMNS).limits, plan.limits)
  assert.match(some.imports, /import \{ answerEvents \} from '\.\/edge-events\.ts'/)
  assert.match(some.imports, /import \{ validate as validateEvents \} from '\.\/event\.ts'/)
  assert.match(some.route, /url\.pathname === '\/e'/)
  assert.match(some.route, /answerEvents\(req, env\.EVENTS, validateEvents, env\.EVENTS_LIMIT\)/)
  assert.throws(() => eventsPlan('a'.repeat(60), EVENTS_COLUMNS), /63/)
  // A digit-led name provisioned the bucket, stream and sink, then failed at
  // the pipeline, whose SQL names them unquoted.
  assert.throws(() => eventsPlan('2fa-app', EVENTS_COLUMNS), /starts with no letter/)
})

// The entry a clustered release without SSR runs (edge-ssr_test.ts holds the
// SSR one's): its /e is answered before the cluster's routes, with mecha's
// validator, so a leap second, which DuckDB refuses, never reaches Basin.
Deno.test('a clustered Worker refuses an invalid event at /e and sends a valid one', async () => {
  const out = await Deno.makeTempDir()
  try {
    await Deno.mkdir(path.join(out, 'src'))
    await Deno.writeTextFile(path.join(out, 'src/hints.json'), JSON.stringify({ common: [], catalogues: {}, routes: [] }))
    const here = path.dirname(fileURLToPath(import.meta.url))
    const mecha = fileURLToPath(new URL('../../../libraries/mecha/', import.meta.url))
    const source = clusterEntry({
      out, name: 'app', mecha, omnishell: fileURLToPath(new URL('../../omnishell/', import.meta.url)), app: out, blobs: false,
      eventsCode: eventsRelease(eventsPlan('app', EVENTS_COLUMNS), entrySpecifier(out, path.join(here, 'edge-events.ts')), entrySpecifier(out, path.join(mecha, 'services/lake/event.ts'))),
      admin: { emails: ['operator@example.test'], membership: { table: 'member', group: 'group_id', user: 'user_id' } },
      hatches: [], clock: 'ticker', shell: { tables: [] }, drains: [], realmDocuments: [], subdomainArgs: '', iceServers: [],
      machines: false, functions: false, effects: false,
    })
    // The object, PGlite's assets and the cluster's routes are workerd's; /e
    // answers before any of them.
    const stubbed = source
      .replace(/^import \{ edgeObject \} from .+$/m, 'const edgeObject = () => class {}')
      .replace(/^import \{ edgeWorker \} from .+$/m, 'const edgeWorker = { fetch() { return new Response("cluster", { status: 418 }) } }')
      .replace(/^import (\w+) from '\.\.\/pglite\/.+$/gm, 'const $1 = null')
      .replace("import hints from './hints.json'", "import hints from './hints.json' with { type: 'json' }")
      .replace("import config from './config.json'", 'const config = null')
    const entryPath = path.join(out, 'src/index-test.ts')
    await Deno.writeTextFile(entryPath, stubbed)
    const worker = (await import(pathToFileURL(entryPath).href)).default
    const stream = fakeStream()
    const beacon = (at: string) => post(new Blob([JSON.stringify({ batch: [{ ...event(1), at }] })], { type: 'application/json' }))
    const refused = await worker.fetch(beacon('2026-11-27T10:00:60Z'), { EVENTS: stream, EVENTS_LIMIT: open }, { waitUntil() {} })
    assert.equal(refused.status, 400)
    assert.equal(stream.sent.length, 0)
    const res = await worker.fetch(beacon(event(1).at), { EVENTS: stream, EVENTS_LIMIT: open }, { waitUntil() {} })
    assert.equal(res.status, 200)
    assert.equal(stream.sent.length, 1)
    let allowed = true
    const adminEnv = {
      CLUSTER: { idFromName: () => 'cluster', get: () => ({ fetch: (req: Request) => {
        assert.equal(new URL(req.url).pathname, '/auth/admin')
        assert.equal(req.headers.get('cookie'), 'session=operator')
        return Promise.resolve(allowed ? Response.json({ user: { id: 'operator' }, asOf: '2026-11-30T12:00:00.000Z' }) : new Response(null, { status: 403 }))
      } }) },
      QUERIES: { fetch: () => Promise.resolve(Response.json({})) },
    }
    const request = () => new Request('https://app.test/admin/analytics', { method: 'POST', headers: { cookie: 'session=operator', 'content-type': 'application/json' }, body: '{}' })
    assert.equal((await worker.fetch(request(), adminEnv, {})).status, 200)
    allowed = false
    assert.equal((await worker.fetch(request(), adminEnv, {})).status, 403)
  } finally { await Deno.remove(out, { recursive: true }) }
})

/** wrangler as Cloudflare would answer it, holding `held` and recording each
 * call. A held sink is the API's R2 Parquet sink into the plan's prefix unless
 * given whole; a held pipeline inserts into the plan's sink unless its SQL is
 * given. `colour` answers as wrangler 4.149.0's formatLabelledValues does under
 * FORCE_COLOR, its label white and its value gray. */
type HeldSink = { name: string; type?: string; format?: Record<string, unknown>; config?: Record<string, unknown> }
function fakeWrangler(held: { buckets?: string[]; streams?: { id: string; name: string; schema?: unknown }[]; sinks?: (string | HeldSink)[]; pipelines?: (string | { name: string; sql: string })[]; colour?: boolean }) {
  const calls: string[][] = []
  const attended: string[][] = []
  const state = {
    buckets: [...held.buckets ?? []],
    streams: [...held.streams ?? []],
    sinks: (held.sinks ?? []).map((s) => typeof s === 'string' ? { name: s } : s),
    pipelines: (held.pipelines ?? []).map((p) => typeof p === 'string' ? { name: p, sql: `INSERT INTO snap_cards_events_v2_parquet SELECT * FROM snap_cards_events_v2` } : p),
  }
  const labelled = (view: Record<string, string>) => Object.entries(view)
    .map(([label, value]) => held.colour ? `\x1b[37m${label}:\x1b[39m  \x1b[90m${value}\x1b[39m` : `${label}:  ${value}`).join('\n')
  const page = <T>(all: T[], args: string[]) => {
    const n = Number(args[args.indexOf('--page') + 1])
    return JSON.stringify(n === 1 ? all : [])
  }
  const wrangler = (args: string[], options?: { attended: boolean }): Promise<string> => {
    calls.push(args)
    if (options?.attended) attended.push(args)
    const cmd = args.filter((a) => !a.startsWith('-')).slice(0, 3).join(' ')
    if (cmd.startsWith('r2 bucket list')) return Promise.resolve(state.buckets.map((b) => labelled({ name: b, creation_date: '2026-11-01T00:00:00.000Z' })).join('\n\n'))
    if (cmd.startsWith('r2 bucket create')) { state.buckets.push(args[3]); return Promise.resolve('') }
    if (cmd === 'pipelines streams list') return Promise.resolve(page(state.streams, args))
    if (cmd.startsWith('pipelines streams get')) {
      const found = state.streams.find((s) => s.id === args[3])
      return found ? Promise.resolve(JSON.stringify({ ...found, schema: found.schema ?? streamSchema(EVENTS_COLUMNS) })) : Promise.reject(new Error(`no stream ${args[3]}`))
    }
    if (cmd.startsWith('pipelines streams create')) { state.streams.push({ id: 'stream-id-1', name: args[3] }); return Promise.resolve('') }
    // wrangler 4.149.0's sinks/list.ts logs the list through util.inspect even
    // under --json, which no JSON.parse reads.
    if (cmd === 'pipelines sinks list') return Promise.resolve(Deno.inspect(state.sinks.map((s, i) => ({ id: `sink-${i}`, name: s.name }))))
    if (cmd.startsWith('pipelines sinks get')) {
      const i = state.sinks.findIndex((s) => s.name === args[3])
      if (i < 0) return Promise.reject(new Error(`wrangler ${args.join(' ')} exited 1:\n\x1b[31m✘ \x1b[41;31m[\x1b[41;97mERROR\x1b[41;31m]\x1b[0m \x1b[1mSink "${args[3]}" not found.\x1b[0m\n`))
      const s = state.sinks[i]
      return Promise.resolve(JSON.stringify({
        id: `sink-${i}`, name: s.name, type: s.type ?? 'r2',
        format: s.format ?? { type: 'parquet', compression: 'zstd' },
        config: s.config ?? { bucket: 'snap-cards-events', path: 'events', partitioning: { time_pattern: 'year=%Y/month=%m/day=%d' } },
      }))
    }
    if (cmd.startsWith('pipelines sinks create')) { state.sinks.push({ name: args[3] }); return Promise.resolve('') }
    if (cmd.startsWith('pipelines list')) return Promise.resolve(page(state.pipelines.map((p, i) => ({ id: `p-${i}`, name: p.name })), args))
    if (cmd.startsWith('pipelines get')) {
      const p = state.pipelines[Number(args[2].replace('p-', ''))]
      return p ? Promise.resolve(JSON.stringify({ id: args[2], name: p.name, sql: p.sql, status: 'running' })) : Promise.reject(new Error(`Pipeline "${args[2]}" not found.`))
    }
    if (cmd.startsWith('pipelines create')) { state.pipelines.push({ name: args[2], sql: args[args.indexOf('--sql') + 1] }); return Promise.resolve('') }
    return Promise.reject(new Error(`unexpected wrangler ${args.join(' ')}`))
  }
  return { calls, attended, wrangler }
}

const plan = eventsPlan('snap-cards', EVENTS_COLUMNS)
const creates = (calls: string[][]) => calls.filter((c) => c.includes('create')).map((c) => c.slice(0, 4).join(' '))
const whole = { buckets: ['snap-cards-events'], streams: [{ id: 'held-stream', name: 'snap_cards_events_v2' }], sinks: ['snap_cards_events_v2_parquet'], pipelines: ['snap_cards_events_v2_to_lake'] }

// The flags are wrangler 4.149.0's (`wrangler pipelines sinks create --help`)
// and Cloudflare's R2 sink reference
// (https://developers.cloudflare.com/pipelines/sinks/available-sinks/r2/):
// `--path` is the base prefix, `--partitioning` a strftime pattern beneath it
// (Hive-style `year=%Y/month=%m/day=%d`), files named `<uuid>.parquet`. With no
// --access-key-id and --secret-access-key, wrangler creates the sink's R2
// credentials itself; an r2-data-catalog sink instead requires --catalog-token,
// a secret every release would carry.
Deno.test('the sink is R2 Parquet under events/, by day, and takes no credential', () => {
  assert.deepEqual(sinkArgs(plan), [
    'pipelines', 'sinks', 'create', 'snap_cards_events_v2_parquet', '--type', 'r2', '--bucket', 'snap-cards-events',
    '--format', 'parquet', '--path', 'events', '--partitioning', 'year=%Y/month=%m/day=%d',
  ])
  for (const flag of ['--catalog-token', '--access-key-id', '--secret-access-key', '--namespace', '--table']) assert.ok(!sinkArgs(plan).includes(flag), flag)
})

Deno.test('a dry run lists the bucket, stream, sink and pipeline it would create, and creates none', async () => {
  const { calls, wrangler } = fakeWrangler({})
  const lines: string[] = []
  const { streamId } = await provisionEvents(plan, wrangler, { dryRun: true, schemaFile: '/tmp/schema.json', log: (l) => lines.push(l) })
  assert.equal(streamId, null)
  assert.deepEqual(creates(calls), [])
  assert.deepEqual(lines, [
    'would run: wrangler r2 bucket create snap-cards-events',
    'would run: wrangler pipelines streams create snap_cards_events_v2 --schema-file /tmp/schema.json --http-enabled=false',
    'would run: wrangler pipelines sinks create snap_cards_events_v2_parquet --type r2 --bucket snap-cards-events --format parquet --path events --partitioning year=%Y/month=%m/day=%d',
    'would run: wrangler pipelines create snap_cards_events_v2_to_lake --sql INSERT INTO snap_cards_events_v2_parquet SELECT * FROM snap_cards_events_v2',
  ])
})

Deno.test('provisioning creates what is missing, in order, and answers the stream id the binding names', async () => {
  const { calls, attended, wrangler } = fakeWrangler({})
  const { streamId } = await provisionEvents(plan, wrangler, { dryRun: false, schemaFile: '/tmp/schema.json', log: () => {} })
  assert.equal(streamId, 'stream-id-1')
  assert.deepEqual(creates(calls), [
    'r2 bucket create snap-cards-events',
    'pipelines streams create snap_cards_events_v2',
    'pipelines sinks create snap_cards_events_v2_parquet',
    'pipelines create snap_cards_events_v2_to_lake --sql',
  ])
  // The sink's credentials are minted on a consent page the operator opens.
  assert.deepEqual(attended, [sinkArgs(plan)])
})

Deno.test('provisioning what exists creates nothing', async () => {
  const { calls, wrangler } = fakeWrangler({ ...whole, buckets: ['other', 'snap-cards-events'] })
  const { streamId } = await provisionEvents(plan, wrangler, { dryRun: false, schemaFile: '/tmp/schema.json', log: () => {} })
  assert.equal(streamId, 'held-stream')
  assert.deepEqual(creates(calls), [])
})

// Under FORCE_COLOR the plain-text listing matched no bucket, and the release
// tried to create the bucket it already held.
Deno.test('provisioning reads wrangler coloured as it is under FORCE_COLOR', async () => {
  const { calls, wrangler } = fakeWrangler({ ...whole, colour: true })
  const { streamId } = await provisionEvents(plan, wrangler, { dryRun: false, schemaFile: '/tmp/schema.json', log: () => {} })
  assert.equal(streamId, 'held-stream')
  assert.deepEqual(creates(calls), [])
})

// With a sink held, `sinks list --json` printed util.inspect's notation and
// JSON.parse threw, so every publish after the first failed.
Deno.test('a held sink is found by name, and a lookup failing otherwise fails provisioning', async () => {
  const held = { ...whole, sinks: ['other_sink', 'snap_cards_events_v2_parquet'] }
  const { calls, wrangler } = fakeWrangler(held)
  await provisionEvents(plan, wrangler, { dryRun: false, schemaFile: '/tmp/schema.json', log: () => {} })
  assert.deepEqual(creates(calls), [])
  const { wrangler: down } = fakeWrangler(held)
  const failing = (args: string[]) => args.slice(0, 3).join(' ') === 'pipelines sinks get' ? Promise.reject(new Error('wrangler pipelines sinks get exited 1:\nAuthentication error [code: 10000]')) : down(args)
  await assert.rejects(() => provisionEvents(plan, failing, { dryRun: true, schemaFile: '/x', log: () => {} }), /Authentication error/)
})

// A release before this one made an Iceberg sink and a pipeline into it. Both
// hold events and a catalog, so provisioning names them and deletes neither.
Deno.test('an Iceberg sink under the name, or a pipeline into another sink, fails provisioning, naming the remedy', async () => {
  const iceberg = { name: 'snap_cards_events_v2_parquet', type: 'r2_data_catalog', config: { bucket: 'snap-cards-events', namespace: 'lake', table_name: 'events' } }
  const { calls, wrangler } = fakeWrangler({ ...whole, sinks: [iceberg] })
  await assert.rejects(
    () => provisionEvents(plan, wrangler, { dryRun: false, schemaFile: '/x', log: () => {} }),
    /sink snap_cards_events_v2_parquet \(sink-0\) is of type r2_data_catalog, format parquet,.*not R2 Parquet into snap-cards-events\/events: delete its pipeline snap_cards_events_v2_to_lake .* and it \(wrangler pipelines sinks delete sink-0\)/,
  )
  const elsewhere = { name: 'snap_cards_events_v2_parquet', config: { bucket: 'snap-cards-events', path: 'other' } }
  await assert.rejects(() => provisionEvents(plan, fakeWrangler({ ...whole, sinks: [elsewhere] }).wrangler, { dryRun: true, schemaFile: '/x', log: () => {} }), /not R2 Parquet/)
  // JSON files under the prefix, which the reader's *.parquet glob never finds.
  const json = { name: 'snap_cards_events_v2_parquet', format: { type: 'json' } }
  const third = fakeWrangler({ ...whole, sinks: [json] })
  await assert.rejects(() => provisionEvents(plan, third.wrangler, { dryRun: false, schemaFile: '/x', log: () => {} }), /is of type r2, format json, into snap-cards-events\/events, not R2 Parquet/)
  calls.push(...third.calls)
  const legacy = { ...whole, sinks: ['snap_cards_events_v2_iceberg'], pipelines: [{ name: 'snap_cards_events_v2_to_lake', sql: 'INSERT INTO snap_cards_events_v2_iceberg SELECT * FROM snap_cards_events_v2' }] }
  const second = fakeWrangler(legacy)
  await assert.rejects(
    () => provisionEvents(plan, second.wrangler, { dryRun: false, schemaFile: '/x', log: () => {} }),
    /pipeline snap_cards_events_v2_to_lake \(p-0\) runs .*snap_cards_events_v2_iceberg.*delete it \(wrangler pipelines delete p-0\) and the sink it names/,
  )
  for (const c of [...calls, ...second.calls]) assert.ok(!c.includes('create') && !c.includes('delete'), c.join(' '))
})

// The Worker sends to the plan's stream, and the reader expects every row
// and column: a held pipeline from another stream, or one that filters or
// projects, lost events while the publish passed.
Deno.test('a held pipeline must copy the plan\'s whole stream into its sink, however it is spelled', async () => {
  const run = (sql: string) => provisionEvents(plan, fakeWrangler({ ...whole, pipelines: [{ name: 'snap_cards_events_v2_to_lake', sql }] }).wrangler, { dryRun: true, schemaFile: '/x', log: () => {} })
  for (const sql of [
    'INSERT INTO snap_cards_events_v2_parquet SELECT * FROM snap_cards_events_v2',
    '  insert into "snap_cards_events_v2_parquet"\n  select *\tfrom "snap_cards_events_v2" ;\n',
  ]) assert.deepEqual(await run(sql), { streamId: 'held-stream' }, sql)
  for (const sql of [
    'INSERT INTO snap_cards_events_v2_parquet SELECT * FROM other_events',
    "INSERT INTO snap_cards_events_v2_parquet SELECT * FROM snap_cards_events_v2 WHERE type = 'track'",
    'INSERT INTO snap_cards_events_v2_parquet SELECT message_id, name FROM snap_cards_events_v2',
    'INSERT INTO "snap_cards_events_v2_parquet SELECT * FROM snap_cards_events_v2',
  ]) await assert.rejects(() => run(sql), /pipeline snap_cards_events_v2_to_lake \(p-0\) runs .*delete it/, sql)
})

Deno.test('an API error fails provisioning loudly', async () => {
  await assert.rejects(
    () => provisionEvents(plan, () => Promise.reject(new Error('wrangler r2 bucket list exited 1: Authentication error [code: 10000]')), { dryRun: true, schemaFile: '/x', log: () => {} }),
    /Authentication error/,
  )
  const { wrangler } = fakeWrangler({ buckets: ['snap-cards-events'], streams: [{ id: 's', name: 'snap_cards_events_v2' }] })
  const failing = (args: string[], options?: { attended: boolean }) => args[1] === 'sinks' && args[2] === 'create' ? Promise.reject(new Error(`wrangler ${args.join(' ')} exited 1`)) : wrangler(args, options)
  await assert.rejects(() => provisionEvents(plan, failing, { dryRun: false, schemaFile: '/x', log: () => {} }), /sinks create/)
})

// Basin drops every row that misses its stream's schema without a word, and a
// schema cannot change once the stream exists: a drifted stream must stop the
// publish, not swallow its events.
Deno.test('an existing stream whose schema is not the lake\'s fails provisioning, naming the remedy', async () => {
  const drifted = { fields: streamSchema(EVENTS_COLUMNS).fields.filter((f) => f.name !== 'received_at') }
  const { calls, wrangler } = fakeWrangler({ buckets: ['snap-cards-events'], streams: [{ id: 'old', name: 'snap_cards_events_v2', schema: drifted }] })
  await assert.rejects(
    () => provisionEvents(plan, wrangler, { dryRun: true, schemaFile: '/x', log: () => {} }),
    /snap_cards_events_v2 \(old\).*cannot change.*name a new stream, or delete snap_cards_events_v2 \(wrangler pipelines streams delete old\)/,
  )
  assert.deepEqual(creates(calls), [])
})

Deno.test('a dry run of the release writes neither the schema file nor wrangler.jsonc; a publish binds the stream id', async () => {
  const out = await Deno.makeTempDir()
  try {
    await Deno.mkdir(`${out}/src`)
    await Deno.writeTextFile(`${out}/src/events.json`, JSON.stringify(plan))
    const config = `${out}/wrangler.jsonc`
    const built = JSON.stringify({ name: 'snap-cards', ...eventsRelease(plan, './edge-events.ts', './event.ts').wrangler }, null, 2) + '\n'
    await Deno.writeTextFile(config, built)
    const databaseConfig = out + '/database.jsonc'
    await Deno.writeTextFile(databaseConfig, built)
    const held = whole
    await releaseEvents(out, config, fakeWrangler(held).wrangler, { dryRun: true, log: () => {} })
    assert.equal(await Deno.readTextFile(config), built)
    await assert.rejects(() => Deno.stat(`${out}/src/events-schema.json`), Deno.errors.NotFound)
    await releaseEvents(out, config, fakeWrangler(held).wrangler, { databaseConfig, dryRun: false, log: () => {} })
    assert.deepEqual(JSON.parse(await Deno.readTextFile(databaseConfig)).pipelines, [{ binding: 'EVENTS', stream: 'held-stream' }])
    assert.deepEqual(JSON.parse(await Deno.readTextFile(config)).pipelines, [{ binding: 'EVENTS', stream: 'held-stream' }])
    assert.deepEqual(JSON.parse(await Deno.readTextFile(`${out}/src/events-schema.json`)), plan.schema)
  } finally {
    await Deno.remove(out, { recursive: true })
  }
})

Deno.test('a release without events provisions nothing', async () => {
  const out = await Deno.makeTempDir()
  try {
    const { calls, wrangler } = fakeWrangler({})
    await releaseEvents(out, `${out}/wrangler.jsonc`, wrangler, { dryRun: false, log: () => {} })
    assert.deepEqual(calls, [])
  } finally {
    await Deno.remove(out, { recursive: true })
  }
})

/** A stream as `wrangler pipelines streams get --json` prints it: 4.149.0
 * logs the API's object unchanged (`logger.json(stream)`), whose fields are
 * cloudflare-typescript's `SourceField`s — `sql_name`, `metadata_key: null`,
 * `unit` only on a timestamp — in the order the API keeps them. */
function heldStream(fields: Record<string, unknown>[]) {
  return {
    id: 'held', name: 'snap_cards_events_v2', version: 1,
    created_at: '2026-11-28T00:00:00Z', modified_at: '2026-11-28T00:00:00Z',
    http: { enabled: false, authentication: true }, worker_binding: { enabled: true },
    format: { type: 'json' },
    schema: { inferred: null, fields },
  }
}
const apiFields = () => streamSchema(EVENTS_COLUMNS).fields
  .map(({ name, type, unit, required }) => ({ type: type.toUpperCase(), name, sql_name: name, metadata_key: null, ...unit ? { unit } : { unit: null }, ...required ? { required } : {} }))
  .reverse()

// Regression: the drift check compared JSON of the fields in order, with
// `unit` and `required` as given, so the API's reordered fields, null units and
// omitted `required: false` read as drift and every publish of a held stream failed.
Deno.test('a held stream in the API\'s own shape, reordered and with null units, is no drift; a true difference still is', async () => {
  const run = (fields: Record<string, unknown>[]) => {
    const { wrangler } = fakeWrangler({ ...whole, streams: [{ id: 'held', name: 'snap_cards_events_v2' }] })
    const answer = (args: string[]) => args[2] === 'get' && args[1] === 'streams' ? Promise.resolve(JSON.stringify(heldStream(fields))) : wrangler(args)
    return provisionEvents(plan, answer, { dryRun: true, schemaFile: '/x', log: () => {} })
  }
  assert.deepEqual(await run(apiFields()), { streamId: 'held' })
  const nullable = apiFields().map((f) => f.name === 'user_id' ? { ...f, required: false } : f)
  assert.deepEqual(await run(nullable), { streamId: 'held' })
  const retyped = apiFields().map((f) => f.name === 'at' ? { ...f, type: 'string', unit: null } : f)
  await assert.rejects(() => run(retyped), /cannot change/)
  const loosened = apiFields().map((f) => f.name === 'message_id' ? { ...f, required: false } : f)
  await assert.rejects(() => run(loosened), /cannot change/)
  await assert.rejects(() => run(apiFields().filter((f) => f.name !== 'received_at')), /cannot change/)
})

// The seal key's refusal ran after Basin was provisioned and after the dry
// run's exit, so a dry run passed a publish that would refuse, and a real one
// created the bucket, stream, sink and pipeline before refusing.
Deno.test('publish-edge refuses a seal key before it provisions anything or ends a dry run', async () => {
  const script = await Deno.readTextFile(new URL('./publish-edge.ts', import.meta.url))
  const at = (needle: string) => {
    const i = script.indexOf(needle)
    if (i < 0) throw new Error(`publish-edge.ts has no ${needle}`)
    return i
  }
  const sealed = at('await releaseSealKey(')
  for (const later of ["runWrangler(['queues', 'create'", 'await releaseEvents(', 'if (dryRun) Deno.exit(0)']) assert.ok(sealed < at(later), later)
})

// releaseEvents rewrites EVENTS' stream id in wrangler.jsonc, so sealing the
// release archive beforehand breaks recordDeployment's release-manifest check.
Deno.test('publish-edge binds events before sealing the cluster release archive', async () => {
  const script = await Deno.readTextFile(new URL('./publish-edge.ts', import.meta.url))
  const bound = script.indexOf('await releaseEvents(')
  const archived = script.indexOf('const archive = await prepareArchive()')
  assert.ok(bound > 0 && archived > bound)
  assert.ok(archived < script.indexOf('if (dryRun) Deno.exit(0)', bound))
})

// eventsPlan refuses a name after edge.ts had moved the last release's public
// files aside and removed its output, so a refused name destroyed that build.
Deno.test('edge.ts plans the events before it clears the last release', async () => {
  const script = await Deno.readTextFile(new URL('./edge.ts', import.meta.url))
  const planned = script.indexOf('eventsPlan(name')
  assert.ok(planned > 0)
  for (const later of ["prefix: '.retained-'", 'await Deno.remove(out, { recursive: true })']) assert.ok(planned < script.indexOf(later), later)
})
