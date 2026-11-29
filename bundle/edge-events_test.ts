import assert from 'node:assert/strict'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { EVENTS_COLUMNS } from '../../../libraries/mecha/services/lake/event.ts'
import { validate } from '../../../libraries/mecha/services/lake/event.ts'
import shape from '../events/shape.json' with { type: 'json' }
import { answerEvents, eventsPlan, eventsRelease, provisionEvents, releaseEvents, REQUESTS_PER_MINUTE, streamSchema } from './edge-events.ts'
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
    ],
  })
  assert.throws(() => streamSchema('n BIGINT NOT NULL'), /BIGINT/)
})

Deno.test('the binding and /e exist only for an app that declares meta.events', () => {
  const none = eventsRelease(undefined, './edge-events.ts', './event.ts')
  assert.deepEqual(none, { imports: '', route: '', wrangler: {} })
  const plan = eventsPlan('snap-cards', EVENTS_COLUMNS)
  assert.deepEqual(
    { bucket: plan.bucket, namespace: plan.namespace, table: plan.table, stream: plan.stream, sink: plan.sink, pipeline: plan.pipeline },
    { bucket: 'snap-cards-events', namespace: 'lake', table: 'events', stream: 'snap_cards_events', sink: 'snap_cards_events_iceberg', pipeline: 'snap_cards_events_to_lake' },
  )
  const some = eventsRelease(plan, './edge-events.ts', './event.ts')
  assert.deepEqual(some.wrangler, {
    pipelines: [{ binding: 'EVENTS', stream: 'snap_cards_events' }],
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
  } finally { await Deno.remove(out, { recursive: true }) }
})

/** wrangler as Cloudflare would answer it, holding `held` and recording each call. */
// `catalog` is the status `catalog get` prints, true for active; `colour`
// answers as wrangler 4.149.0's formatLabelledValues does under FORCE_COLOR,
// its label white and its value gray.
function fakeWrangler(held: { buckets?: string[]; catalog?: boolean | string; streams?: { id: string; name: string; schema?: unknown }[]; sinks?: string[]; pipelines?: string[]; colour?: boolean }) {
  const calls: string[][] = []
  const state = { buckets: [...held.buckets ?? []], catalog: held.catalog === true ? 'active' : held.catalog || null, streams: [...held.streams ?? []], sinks: [...held.sinks ?? []], pipelines: [...held.pipelines ?? []] }
  const labelled = (view: Record<string, string>) => Object.entries(view)
    .map(([label, value]) => held.colour ? `\x1b[37m${label}:\x1b[39m  \x1b[90m${value}\x1b[39m` : `${label}:  ${value}`).join('\n')
  const page = <T>(all: T[], args: string[]) => {
    const n = Number(args[args.indexOf('--page') + 1])
    return JSON.stringify(n === 1 ? all : [])
  }
  const wrangler = (args: string[]): Promise<string> => {
    calls.push(args)
    const cmd = args.filter((a) => !a.startsWith('-')).slice(0, 3).join(' ')
    if (cmd.startsWith('r2 bucket list')) return Promise.resolve(state.buckets.map((b) => labelled({ name: b, creation_date: '2026-11-01T00:00:00.000Z' })).join('\n\n'))
    if (cmd.startsWith('r2 bucket create')) { state.buckets.push(args[3]); return Promise.resolve('') }
    if (cmd.startsWith('r2 bucket catalog') && args[3] === 'get') {
      return Promise.resolve(state.catalog ? labelled({ 'Catalog URI': 'https://catalog.cloudflarestorage.com/acct/b', Warehouse: 'acct_b', Status: state.catalog }) : `Basin Catalog is not enabled for bucket '${args[4]}'.`)
    }
    if (cmd.startsWith('r2 bucket catalog') && args[3] === 'enable') { state.catalog = 'active'; return Promise.resolve('') }
    if (cmd === 'pipelines streams list') return Promise.resolve(page(state.streams, args))
    if (cmd.startsWith('pipelines streams get')) {
      const found = state.streams.find((s) => s.id === args[3])
      return found ? Promise.resolve(JSON.stringify({ ...found, schema: found.schema ?? streamSchema(EVENTS_COLUMNS) })) : Promise.reject(new Error(`no stream ${args[3]}`))
    }
    if (cmd.startsWith('pipelines streams create')) { state.streams.push({ id: 'stream-id-1', name: args[3] }); return Promise.resolve('') }
    // wrangler 4.149.0's sinks/list.ts logs the list through util.inspect even
    // under --json, which no JSON.parse reads.
    if (cmd === 'pipelines sinks list') return Promise.resolve(Deno.inspect(state.sinks.map((name, i) => ({ id: `sink-${i}`, name }))))
    if (cmd.startsWith('pipelines sinks get')) {
      const i = state.sinks.indexOf(args[3])
      return i < 0
        ? Promise.reject(new Error(`wrangler ${args.join(' ')} exited 1:\n\x1b[31m✘ \x1b[41;31m[\x1b[41;97mERROR\x1b[41;31m]\x1b[0m \x1b[1mSink "${args[3]}" not found.\x1b[0m\n`))
        : Promise.resolve(JSON.stringify({ id: `sink-${i}`, name: args[3] }))
    }
    if (cmd.startsWith('pipelines sinks create')) { state.sinks.push(args[3]); return Promise.resolve('') }
    if (cmd.startsWith('pipelines list')) return Promise.resolve(page(state.pipelines.map((name, i) => ({ id: `p-${i}`, name })), args))
    if (cmd.startsWith('pipelines create')) { state.pipelines.push(args[2]); return Promise.resolve('') }
    return Promise.reject(new Error(`unexpected wrangler ${args.join(' ')}`))
  }
  return { calls, wrangler }
}

const plan = eventsPlan('snap-cards', EVENTS_COLUMNS)
const creates = (calls: string[][]) => calls.filter((c) => c.includes('create') || c.includes('enable')).map((c) => c.slice(0, 4).join(' '))

Deno.test('a dry run lists the bucket, catalog, stream, sink and pipeline it would create, and creates none', async () => {
  const { calls, wrangler } = fakeWrangler({})
  const lines: string[] = []
  const { streamId } = await provisionEvents(plan, wrangler, { dryRun: true, catalogToken: undefined, schemaFile: '/tmp/schema.json', log: (l) => lines.push(l) })
  assert.equal(streamId, null)
  assert.deepEqual(creates(calls), [])
  assert.deepEqual(lines, [
    'would run: wrangler r2 bucket create snap-cards-events',
    'would run: wrangler r2 bucket catalog enable snap-cards-events',
    'would run: wrangler pipelines streams create snap_cards_events --schema-file /tmp/schema.json --http-enabled=false',
    'would run: wrangler pipelines sinks create snap_cards_events_iceberg --type r2-data-catalog --bucket snap-cards-events --namespace lake --table events --catalog-token $BASIN_CATALOG_TOKEN',
    'would run: wrangler pipelines create snap_cards_events_to_lake --sql INSERT INTO snap_cards_events_iceberg SELECT * FROM snap_cards_events',
  ])
})

Deno.test('provisioning creates what is missing, in order, and answers the stream id the binding names', async () => {
  const { calls, wrangler } = fakeWrangler({})
  const { streamId } = await provisionEvents(plan, wrangler, { dryRun: false, catalogToken: 'tok', schemaFile: '/tmp/schema.json', log: () => {} })
  assert.equal(streamId, 'stream-id-1')
  assert.deepEqual(creates(calls), [
    'r2 bucket create snap-cards-events',
    'r2 bucket catalog enable',
    'pipelines streams create snap_cards_events',
    'pipelines sinks create snap_cards_events_iceberg',
    'pipelines create snap_cards_events_to_lake --sql',
  ])
})

Deno.test('provisioning what exists creates nothing and needs no catalog token', async () => {
  const { calls, wrangler } = fakeWrangler({
    buckets: ['other', 'snap-cards-events'], catalog: true,
    streams: [{ id: 'held-stream', name: 'snap_cards_events' }], sinks: ['snap_cards_events_iceberg'], pipelines: ['snap_cards_events_to_lake'],
  })
  const { streamId } = await provisionEvents(plan, wrangler, { dryRun: false, catalogToken: undefined, schemaFile: '/tmp/schema.json', log: () => {} })
  assert.equal(streamId, 'held-stream')
  assert.deepEqual(creates(calls), [])
})

// Under FORCE_COLOR the plain-text listing matched no bucket, and the release
// tried to create the bucket it already held.
Deno.test('provisioning reads wrangler coloured as it is under FORCE_COLOR', async () => {
  const { calls, wrangler } = fakeWrangler({
    buckets: ['snap-cards-events'], catalog: true, colour: true,
    streams: [{ id: 'held-stream', name: 'snap_cards_events' }], sinks: ['snap_cards_events_iceberg'], pipelines: ['snap_cards_events_to_lake'],
  })
  const { streamId } = await provisionEvents(plan, wrangler, { dryRun: false, catalogToken: undefined, schemaFile: '/tmp/schema.json', log: () => {} })
  assert.equal(streamId, 'held-stream')
  assert.deepEqual(creates(calls), [])
})

// Any status once read as enabled, so a disabled catalog stayed off and its
// pipeline wrote nowhere.
Deno.test('an inactive catalog is enabled again', async () => {
  const { calls, wrangler } = fakeWrangler({
    buckets: ['snap-cards-events'], catalog: 'inactive',
    streams: [{ id: 'held-stream', name: 'snap_cards_events' }], sinks: ['snap_cards_events_iceberg'], pipelines: ['snap_cards_events_to_lake'],
  })
  await provisionEvents(plan, wrangler, { dryRun: false, catalogToken: undefined, schemaFile: '/tmp/schema.json', log: () => {} })
  assert.deepEqual(creates(calls), ['r2 bucket catalog enable'])
})

// With a sink held, `sinks list --json` printed util.inspect's notation and
// JSON.parse threw, so every publish after the first failed.
Deno.test('a held sink is found by name, and a lookup failing otherwise fails provisioning', async () => {
  const held = { buckets: ['snap-cards-events'], catalog: true, streams: [{ id: 'held-stream', name: 'snap_cards_events' }], sinks: ['other_sink', 'snap_cards_events_iceberg'], pipelines: ['snap_cards_events_to_lake'] }
  const { calls, wrangler } = fakeWrangler(held)
  await provisionEvents(plan, wrangler, { dryRun: false, catalogToken: undefined, schemaFile: '/tmp/schema.json', log: () => {} })
  assert.deepEqual(creates(calls), [])
  const { wrangler: down } = fakeWrangler(held)
  const failing = (args: string[]) => args.slice(0, 3).join(' ') === 'pipelines sinks get' ? Promise.reject(new Error('wrangler pipelines sinks get exited 1:\nAuthentication error [code: 10000]')) : down(args)
  await assert.rejects(() => provisionEvents(plan, failing, { dryRun: true, catalogToken: undefined, schemaFile: '/x', log: () => {} }), /Authentication error/)
})

Deno.test('a sink to create without a catalog token fails before anything is created', async () => {
  const { calls, wrangler } = fakeWrangler({})
  await assert.rejects(
    () => provisionEvents(plan, wrangler, { dryRun: false, catalogToken: undefined, schemaFile: '/tmp/schema.json', log: () => {} }),
    /BASIN_CATALOG_TOKEN/,
  )
  assert.deepEqual(creates(calls), [])
})

Deno.test('an API error fails provisioning loudly, and a failed sink create never echoes the token', async () => {
  await assert.rejects(
    () => provisionEvents(plan, () => Promise.reject(new Error('wrangler r2 bucket list exited 1: Authentication error [code: 10000]')), { dryRun: true, catalogToken: undefined, schemaFile: '/x', log: () => {} }),
    /Authentication error/,
  )
  const { wrangler } = fakeWrangler({ buckets: ['snap-cards-events'], catalog: true, streams: [{ id: 's', name: 'snap_cards_events' }] })
  const failing = (args: string[]) => args[1] === 'sinks' && args[2] === 'create' ? Promise.reject(new Error(`wrangler ${args.join(' ')} exited 1`)) : wrangler(args)
  const error = await provisionEvents(plan, failing, { dryRun: false, catalogToken: 's3cr3t-token', schemaFile: '/x', log: () => {} }).catch((e: Error) => e)
  assert.ok(error instanceof Error)
  assert.doesNotMatch(error.message, /s3cr3t-token/)
  assert.match(error.message, /sinks create/)
  // A catalog answer neither enabled nor refused is no answer to act on.
  const odd = (args: string[]) => args[3] === 'get' ? Promise.resolve('something else') : wrangler(args)
  await assert.rejects(() => provisionEvents(plan, odd, { dryRun: true, catalogToken: undefined, schemaFile: '/x', log: () => {} }), /catalog/)
})

// Basin drops every row that misses its stream's schema without a word, and a
// schema cannot change once the stream exists: a drifted stream must stop the
// publish, not swallow its events.
Deno.test('an existing stream whose schema is not the lake\'s fails provisioning, naming the remedy', async () => {
  const drifted = { fields: streamSchema(EVENTS_COLUMNS).fields.filter((f) => f.name !== 'received_at') }
  const { calls, wrangler } = fakeWrangler({ buckets: ['snap-cards-events'], catalog: true, streams: [{ id: 'old', name: 'snap_cards_events', schema: drifted }] })
  await assert.rejects(
    () => provisionEvents(plan, wrangler, { dryRun: true, catalogToken: undefined, schemaFile: '/x', log: () => {} }),
    /snap_cards_events \(old\).*cannot change.*name a new stream, or delete snap_cards_events \(wrangler pipelines streams delete old\)/,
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
    const held = { buckets: ['snap-cards-events'], catalog: true, streams: [{ id: 'held-stream', name: 'snap_cards_events' }], sinks: ['snap_cards_events_iceberg'], pipelines: ['snap_cards_events_to_lake'] }
    await releaseEvents(out, config, fakeWrangler(held).wrangler, { dryRun: true, catalogToken: undefined, log: () => {} })
    assert.equal(await Deno.readTextFile(config), built)
    await assert.rejects(() => Deno.stat(`${out}/src/events-schema.json`), Deno.errors.NotFound)
    await releaseEvents(out, config, fakeWrangler(held).wrangler, { dryRun: false, catalogToken: undefined, log: () => {} })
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
    await releaseEvents(out, `${out}/wrangler.jsonc`, wrangler, { dryRun: false, catalogToken: undefined, log: () => {} })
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
    id: 'held', name: 'snap_cards_events', version: 1,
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
    const { wrangler } = fakeWrangler({ buckets: ['snap-cards-events'], catalog: true, streams: [{ id: 'held', name: 'snap_cards_events' }], sinks: ['snap_cards_events_iceberg'], pipelines: ['snap_cards_events_to_lake'] })
    const answer = (args: string[]) => args[2] === 'get' && args[1] === 'streams' ? Promise.resolve(JSON.stringify(heldStream(fields))) : wrangler(args)
    return provisionEvents(plan, answer, { dryRun: true, catalogToken: undefined, schemaFile: '/x', log: () => {} })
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
// created the bucket, catalog, stream, sink and pipeline before refusing.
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

// eventsPlan refuses a name after edge.ts had moved the last release's public
// files aside and removed its output, so a refused name destroyed that build.
Deno.test('edge.ts plans the events before it clears the last release', async () => {
  const script = await Deno.readTextFile(new URL('./edge.ts', import.meta.url))
  const planned = script.indexOf('eventsPlan(name')
  assert.ok(planned > 0)
  for (const later of ["prefix: '.retained-'", 'await Deno.remove(out, { recursive: true })']) assert.ok(planned < script.indexOf(later), later)
})
