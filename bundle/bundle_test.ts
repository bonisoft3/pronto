// The derived rows a pages release ships: derived.ts's SQL, and bundle.ts
// carrying it into a page whose PGlite runs it after the migrations.
import './edge-addresses_test.ts'
import './edge-signin_test.ts'
import './css-assets_test.ts'
import './edge-jwt_test.ts'
import './edge-templates_test.ts'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dependencyOrder, derivedSql, dollar, inputCompletions, pipelineState, serializeResolvedCompose, Settlement, singleMessageInput, snapshotCompose, snapshotSql } from './derived.ts'
import { writeEdgeAssets } from './edge-assets.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../../..')

Deno.test('edge assets preserve lazy module and route delivery without bundling the browser cluster', async () => {
  const scratch = await Deno.makeTempDir({ prefix: 'edge-assets-' })
  try {
    const app = path.join(scratch, 'app'), terminal = path.join(scratch, 'terminal'), out = path.join(scratch, 'public')
    for (const dir of [path.join(app, 'shell/screens'), path.join(terminal, 'interpreter')]) await Deno.mkdir(dir, { recursive: true })
    const html = '<!doctype html><base href="/shell/"><script type="module" src="./boot.js"></script>'
    await Deno.writeTextFile(path.join(app, 'shell/index.html'), html)
    await Deno.writeTextFile(path.join(app, 'shell/boot.js'), 'import "/omnishell/interpreter/shell.js";')
    await Deno.writeTextFile(path.join(app, 'shell/screens/second.html'), '<h1>Another route</h1>')
    await Deno.writeTextFile(path.join(terminal, 'interpreter/shell.js'), 'export const runtime = true;')
    await writeEdgeAssets(app, terminal, out, [
      { file: 'shell/index.html', target: '/srv/shell/index.html' },
      { file: 'shell/boot.js', target: '/srv/shell/boot.js' },
      { file: 'shell/screens/second.html', target: '/srv/shell/screens/second.html' },
      { file: 'a different installed runtime/interpreter/shell.js', target: '/omnishell/interpreter/shell.js' },
      { file: 'private.sql', target: '/database/private.sql' },
    ])
    assert.equal(await Deno.readTextFile(path.join(out, 'index.html')), html)
    assert.equal(await Deno.readTextFile(path.join(out, 'shell/index.html')), html)
    assert.equal(await Deno.readTextFile(path.join(out, 'shell/screens/second.html')), '<h1>Another route</h1>')
    assert.equal(await Deno.readTextFile(path.join(out, 'omnishell/interpreter/shell.js')), 'export const runtime = true;')
    // A cluster-less release serves its pre-rendered root as is: copying the shell over it
    // served crawlers "Loading…" in place of pronto.bonisoft3.com's page.
    const document = '<!doctype html><title>Home</title><h1>Pre-rendered</h1>'
    await Deno.writeTextFile(path.join(app, 'home.html'), document)
    await writeEdgeAssets(app, terminal, out, [
      { file: 'shell/index.html', target: '/srv/shell/index.html' },
      { file: 'home.html', target: '/srv/index.html' },
    ])
    assert.equal(await Deno.readTextFile(path.join(out, 'index.html')), document)
    await assert.rejects(() => writeEdgeAssets(app, terminal, out, [{ file: 'shell/index.html', target: '/srv/../escape.html' }]), /invalid static asset target/)
  } finally { await Deno.remove(scratch, { recursive: true }) }
})

Deno.test('a table follows the tables it references, and a cycle is refused', () => {
  assert.deepEqual(dependencyOrder(['b', 'a', 'c'], [['a', 'b'], ['c', 'a'], ['c', 'game'], ['a', 'a']]), ['b', 'a', 'c'])
  assert.throws(() => dependencyOrder(['a', 'b'], [['a', 'b'], ['b', 'a']]), /cycle/)
})

Deno.test('a row carrying the quote tag is quoted under another', () => {
  assert.deepEqual(dollar('[]'), '$derived$[]$derived$')
  assert.deepEqual(dollar('["$derived$"]'), '$derived1$["$derived$"]$derived1$')
})

const metric = (name: string, value: number, stream = 'refresh', at = 'root.input') =>
  `${name}{label="",path="${at}",stream="${stream}"} ${value}`
const direct = (received: number, sent = received, acknowledged = sent) => [
  metric('input_connection_up', 1), metric('input_received', received),
  metric('input_latency_ns_count', acknowledged), metric('output_sent', sent, 'refresh', 'root.output'),
  metric('output_error', 0, 'refresh', 'root.output'),
].join('\n')

Deno.test('completed periodic no-op refreshes settle across the full computation cadence', () => {
  const settlement = new Settlement(315, 0)
  for (let seconds = 0; seconds <= 316; seconds += 2) {
    const pipeline = pipelineState(direct(seconds / 2 + 1), ['refresh'], inputCompletions({generate:{}}, 'refresh'))
    assert.deepEqual(pipeline.active, [])
    const observed = settlement.observe({ ...pipeline, moving: `${pipeline.failures}\nunchanged rows` }, seconds * 1000)
    assert.equal(observed.settled, seconds >= 315)
  }
})

Deno.test('committed changes restart settlement; pending groups, first computations and unfinished requests block export', () => {
  const settlement = new Settlement(315, 0)
  const state = { waiting: [] as string[], active: [] as string[], moving: 'rows A' }
  settlement.observe(state, 0)
  assert.equal(settlement.observe({ ...state, moving: 'rows B' }, 310000).settled, false)
  state.moving = 'rows B'
  assert.equal(settlement.observe(state, 624000).settled, false)
  assert.equal(settlement.observe({ ...state, ...pipelineState(direct(50, 49), ['refresh'], inputCompletions({generate:{}}, 'refresh')) }, 626000).settled, false)
  assert.equal(settlement.observe(state, 628000).settled, true)
  assert.equal(settlement.observe({ ...state, waiting: ['group events to drain'] }, 630000).settled, false)
  assert.equal(settlement.observe(state, 944000).settled, false)
  assert.equal(settlement.observe({ ...state, waiting: ['computation odds to run'] }, 945000).settled, false)
})

Deno.test('batched and filtered events finish by batch acknowledgments without equating messages with batches', () => {
  const events = (received: number, processed: number, batches: number, acknowledged: number) => [
    metric('input_connection_up', 1, 'events'), metric('input_received', received, 'events'),
    metric('input_latency_ns_count', acknowledged, 'events'),
    metric('processor_received', processed, 'events', 'root.input.processors.0'),
    metric('processor_batch_received', batches, 'events', 'root.input.processors.0'),
    metric('processor_batch_sent', 0, 'events', 'root.pipeline.processors.0'),
    metric('output_sent', 0, 'events', 'root.output'),
  ].join('\n')
  assert.deepEqual(pipelineState(events(10, 10, 1, 1), ['events']).active, [])
  assert.deepEqual(pipelineState(events(20, 20, 2, 1), ['events']).active, ['stream events to finish'])
  assert.deepEqual(pipelineState(events(20, 10, 1, 1), ['events']).active, ['stream events to finish'])
})

Deno.test('buffer acknowledgments cover work after inputs acknowledge storage', () => {
  const buffered = (completed: number) => direct(10, 0, 1) + '\n' + [
    metric('buffer_received', 10, 'refresh', 'root.buffer'),
    metric('buffer_batch_received', 1, 'refresh', 'root.buffer'),
    metric('buffer_latency_ns_count', completed, 'refresh', 'root.buffer'),
    metric('processor_received', 10, 'refresh', 'root.input.processors.0'),
    metric('processor_batch_received', 1, 'refresh', 'root.input.processors.0'),
  ].join('\n')
  assert.deepEqual(pipelineState(buffered(0), ['refresh']).active, ['stream refresh buffer to drain'])
  assert.deepEqual(pipelineState(buffered(1), ['refresh']).active, [])
  assert.throws(() => pipelineState(direct(1), ['refresh']), /batch-comparable completion metrics/)
  assert.ok(pipelineState('', ['refresh']).waiting.includes('stream refresh to start'))
})

Deno.test('a buffer drains independently of original input transactions that expand before storage', () => {
  const expanded = (received: number, inputCompleted: number, bufferCompleted: number) => [
    metric('input_connection_up', 1), metric('input_received', received),
    metric('input_latency_ns_count', inputCompleted),
    metric('processor_received', received, 'refresh', 'root.input.processors.0'),
    metric('processor_batch_received', received, 'refresh', 'root.input.processors.0'),
    metric('buffer_received', 14, 'refresh', 'root.buffer'),
    metric('buffer_batch_received', 14, 'refresh', 'root.buffer'),
    metric('buffer_latency_ns_count', bufferCompleted, 'refresh', 'root.buffer'),
  ].join('\n')
  const metadata = inputCompletions({generate:{}}, 'refresh')
  assert.deepEqual(pipelineState(expanded(1, 1, 14), ['refresh'], metadata).active, [])
  assert.deepEqual(pipelineState(expanded(1, 1, 13), ['refresh'], metadata).active, ['stream refresh buffer to drain'])
  assert.deepEqual(pipelineState(expanded(2, 1, 14), ['refresh'], metadata).active, ['stream refresh to finish'])
})

Deno.test('broker completion sums leaf message and batch counters without counting parents twice', () => {
  const broker = (completed: number) => [
    metric('input_connection_up', 1, 'events', 'root.input.broker.inputs.0'),
    metric('input_connection_up', 1, 'events', 'root.input.broker.inputs.1.broker.inputs.0'),
    metric('input_received', 10, 'events', 'root.input.broker.inputs.0'),
    metric('input_received', 2, 'events', 'root.input.broker.inputs.1'),
    metric('input_received', 2, 'events', 'root.input.broker.inputs.1.broker.inputs.0'),
    metric('input_latency_ns_count', 1, 'events', 'root.input.broker.inputs.0'),
    metric('input_latency_ns_count', completed, 'events', 'root.input.broker.inputs.1.broker.inputs.0'),
    metric('processor_received', 10, 'events', 'root.input.broker.inputs.0.processors.0'),
    metric('processor_batch_received', 1, 'events', 'root.input.broker.inputs.0.processors.0'),
  ].join('\n')
  assert.deepEqual(pipelineState(broker(2), ['events'], inputCompletions({broker:{inputs:[{}, {broker:{inputs:[{generate:{}}]}}]}}, 'events')).active, [])
  assert.deepEqual(pipelineState(broker(1), ['events'], inputCompletions({broker:{inputs:[{}, {broker:{inputs:[{generate:{}}]}}]}}, 'events')).active, ['stream events to finish'])
})

Deno.test('input expansion completes by its original transaction; Redis completion belongs to the bus drain gate', () => {
  const metrics = (completed: number) => [
    metric('input_connection_up', 1, 'events', 'root.input.broker.inputs.0'),
    metric('input_connection_up', 1, 'events', 'root.input.broker.inputs.1'),
    metric('input_received', 10, 'events', 'root.input.broker.inputs.0'),
    metric('input_latency_ns_count', 1, 'events', 'root.input.broker.inputs.0'),
    metric('input_received', 1, 'events', 'root.input.broker.inputs.1'),
    metric('input_latency_ns_count', completed, 'events', 'root.input.broker.inputs.1'),
    metric('processor_received', 1, 'events', 'root.input.broker.inputs.1.processors.0'),
    metric('processor_batch_received', 1, 'events', 'root.input.broker.inputs.1.processors.0'),
    metric('processor_received', 24, 'events', 'root.pipeline.processors.0'),
    metric('processor_batch_received', 15, 'events', 'root.pipeline.processors.0'),
  ].join('\n')
  const metadata = inputCompletions({broker:{inputs:[{redis_streams:{url:'${REDIS_URL}'}},{generate:{}}]}}, 'events', {url:'redis://redis:6379', aliases:new Set(['redis'])})
  assert.deepEqual(pipelineState(metrics(1), ['events'], metadata).active, [])
  assert.deepEqual(pipelineState(metrics(0), ['events'], metadata).active, ['stream events to finish'])
  assert.throws(() => pipelineState(metrics(1), ['events'], inputCompletions({broker:{inputs:[{redis_streams:{url:'redis://external:6379'}},{generate:{}}]}}, 'events', {url:'redis://redis:6379', aliases:new Set(['redis'])})), /batch-comparable/)
  assert.equal(inputCompletions({redis_streams:{url:'redis://redis:6379/0?db=1'}}, 'events', {url:'redis://redis:6379', aliases:new Set(['redis'])}).size, 0)
  assert.equal(inputCompletions({redis_streams:{url:'${REDIS_URL}'}}, 'events', {url:'redis://redis:6379?db=1', aliases:new Set(['redis'])}).size, 0)
  const settlement = new Settlement(315, 0)
  const state = {...pipelineState(metrics(1), ['events'], metadata), moving:'rows'}
  settlement.observe(state, 0)
  assert.equal(settlement.observe({...state, waiting:['Redis group to drain']}, 315000).settled, false)
})

Deno.test('direct acknowledgments require single-message metadata; recovered nacks settle and recurring failures restart quiet', () => {
  assert.equal(singleMessageInput({generate:{}}), true)
  assert.equal(singleMessageInput({generate:{batch_size:1}}), true)
  assert.equal(singleMessageInput({generate:{batch_size:10}}), false)
  assert.equal(singleMessageInput({}), false)
  const known = inputCompletions({generate:{}}, 'refresh')
  const inspected = (received: number, completed: number, failed: number) => pipelineState(
    direct(received, received - failed, completed).replace(metric('output_error', 0, 'refresh', 'root.output'), metric('output_error', failed, 'refresh', 'root.output')),
    ['refresh'], known,
  )
  const settlement = new Settlement(315, 0)
  const state = (received: number, completed: number, failed: number) => {
    const pipeline = inspected(received, completed, failed)
    return {...pipeline, moving: `${pipeline.failures}\nunchanged dirty queues and rows`}
  }
  settlement.observe(state(1, 1, 0), 0)
  assert.equal(settlement.observe(state(2, 2, 1), 10000).settled, false)
  assert.equal(settlement.observe(state(10, 10, 1), 325000).settled, true)
  assert.equal(settlement.observe(state(11, 10, 1), 326000).settled, false)
  assert.equal(settlement.observe(state(11, 11, 1), 327000).settled, true)
  assert.equal(settlement.observe(state(12, 12, 2), 328000).settled, false)
  assert.equal(settlement.observe(state(13, 13, 3), 640000).settled, false)
  assert.throws(() => pipelineState(direct(10), ['refresh'], new Map()), /batch-comparable/)
})

Deno.test('sequence and http_server inputs settle using Redpanda Connect real metric paths', () => {
  const input = {
    sequence: {
      inputs: [
        { generate: {} },
        { broker: { inputs: [{ redis_streams: { url: '${REDIS_URL}' } }, { http_server: { path: '/replay' } }] } },
      ],
    },
  }
  const completions = inputCompletions(input, 'cover', { url: 'redis://redis:6379', aliases: new Set(['redis']) })
  assert.equal(completions.get('cover:root.input.sequence'), 'single')
  assert.equal(completions.get('cover:root.input.sequence.broker.inputs.0'), 'bus')
  assert.equal(completions.get('cover:root.input.sequence.broker.inputs.1'), 'single')

  const wakeMetrics = [
    metric('input_connection_up', 1, 'cover', 'root.input.sequence'),
    metric('input_received', 1, 'cover', 'root.input.sequence'),
    metric('input_latency_ns_count', 1, 'cover', 'root.input.sequence'),
  ].join('\n')
  const wakeDone = pipelineState(wakeMetrics, ['cover'], completions)
  assert.deepEqual(wakeDone.waiting, [])
  assert.deepEqual(wakeDone.active, [])

  const wakeInFlight = pipelineState(
    wakeMetrics.replace(metric('input_latency_ns_count', 1, 'cover', 'root.input.sequence'), metric('input_latency_ns_count', 0, 'cover', 'root.input.sequence')),
    ['cover'],
    completions,
  )
  assert.deepEqual(wakeInFlight.active, ['stream cover to finish'])

  const postWakeMetrics = [
    wakeMetrics,
    metric('input_connection_up', 1, 'cover', 'root.input.sequence.broker.inputs.0'),
    metric('input_received', 2, 'cover', 'root.input.sequence.broker.inputs.0'),
    metric('input_connection_up', 1, 'cover', 'root.input.sequence.broker.inputs.1'),
    metric('input_received', 0, 'cover', 'root.input.sequence.broker.inputs.1'),
    metric('input_latency_ns_count', 0, 'cover', 'root.input.sequence.broker.inputs.1'),
  ].join('\n')
  const postWakeDone = pipelineState(postWakeMetrics, ['cover'], completions)
  assert.deepEqual(postWakeDone.waiting, [])
  assert.deepEqual(postWakeDone.active, [])

  const replayInFlight = pipelineState(
    postWakeMetrics.replace(metric('input_received', 0, 'cover', 'root.input.sequence.broker.inputs.1'), metric('input_received', 1, 'cover', 'root.input.sequence.broker.inputs.1')),
    ['cover'],
    completions,
  )
  assert.deepEqual(replayInFlight.active, ['stream cover to finish'])
})

Deno.test('an authoritative restore suppresses derivation triggers, retains foreign keys and rolls back rows and trigger modes on failure', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'derived-restore-test-' })
  try {
    const browser = path.join(repo, 'libraries/mecha/packages/mecha-browser')
    await Deno.writeTextFile(path.join(dir, 'restore.ts'), `
      import assert from 'node:assert/strict'
      import { PGlite } from '@electric-sql/pglite'
      import { derivedSql } from ${JSON.stringify(String(pathToFileURL(path.join(here, 'derived.ts'))))}
      const db = await PGlite.create()
      await db.exec(\`CREATE TABLE source (id text PRIMARY KEY, saved text, t text);
        CREATE TABLE sink (id text PRIMARY KEY REFERENCES source(id), n integer);
        CREATE TABLE deferred_sink (id text PRIMARY KEY REFERENCES source(id) DEFERRABLE INITIALLY DEFERRED);
        CREATE TABLE trigger_hits (id text);
        CREATE FUNCTION derive() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          INSERT INTO sink VALUES (NEW.id, 9); INSERT INTO trigger_hits VALUES (NEW.id); RETURN NEW; END $$;
        CREATE FUNCTION noop() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
        CREATE TRIGGER derive AFTER INSERT ON source FOR EACH ROW EXECUTE FUNCTION derive();
        CREATE TRIGGER disabled BEFORE INSERT ON source FOR EACH ROW EXECUTE FUNCTION noop();
        CREATE TRIGGER replica BEFORE INSERT ON source FOR EACH ROW EXECUTE FUNCTION noop();
        CREATE TRIGGER always BEFORE INSERT ON source FOR EACH ROW EXECUTE FUNCTION noop();
        CREATE TRIGGER deferred_noop BEFORE INSERT ON deferred_sink FOR EACH ROW EXECUTE FUNCTION noop();
        ALTER TABLE source DISABLE TRIGGER disabled;
        ALTER TABLE source ENABLE REPLICA TRIGGER replica;
        ALTER TABLE source ENABLE ALWAYS TRIGGER always;
        INSERT INTO source (id) VALUES ('old'); TRUNCATE trigger_hits;\`)
      const modes = async () => (await db.query("SELECT tgname, tgenabled FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname")).rows
      const originalModes = await modes()
      const restore = (sink: string, deferred_sink = '[{"id":"a"}]') => derivedSql(['source', 'sink', 'deferred_sink'], {source:['id','saved','t'], sink:['id','n'], deferred_sink:['id']}, {
        source:'[{"id":"a","saved":"captured","t":"literal"}]', sink, deferred_sink,
      })
      await db.exec(restore('[{"id":"a","n":7}]'))
      assert.deepEqual((await db.query('SELECT * FROM source')).rows, [{id:'a', saved:'captured', t:'literal'}])
      assert.deepEqual((await db.query('SELECT * FROM sink')).rows, [{id:'a', n:7}])
      assert.deepEqual((await db.query('SELECT * FROM trigger_hits')).rows, [])
      assert.deepEqual((await db.query('SELECT * FROM deferred_sink')).rows, [{id:'a'}])
      assert.deepEqual(await modes(), originalModes)
      await db.exec("INSERT INTO source (id) VALUES ('b')")
      assert.deepEqual((await db.query("SELECT * FROM sink WHERE id = 'b'")).rows, [{id:'b', n:9}])
      assert.deepEqual((await db.query('SELECT * FROM trigger_hits')).rows, [{id:'b'}])
      const before = (await db.query('SELECT * FROM sink ORDER BY id')).rows
      await assert.rejects(() => db.exec(restore('[{"id":"missing","n":0}]')), /foreign key/)
      assert.deepEqual((await db.query('SELECT * FROM sink ORDER BY id')).rows, before)
      assert.deepEqual(await modes(), originalModes)
      await assert.rejects(() => db.exec(restore('[{"id":"a","n":7}]', '[{"id":"missing"}]')), /foreign key/)
      assert.deepEqual((await db.query('SELECT * FROM sink ORDER BY id')).rows, before)
      assert.deepEqual((await db.query('SELECT * FROM deferred_sink')).rows, [{id:'a'}])
      assert.deepEqual(await modes(), originalModes)
      await db.exec("INSERT INTO source (id) VALUES ('c')")
      assert.deepEqual((await db.query("SELECT * FROM sink WHERE id = 'c'")).rows, [{id:'c', n:9}])
      await db.close()
    `)
    const ran = await new Deno.Command(Deno.execPath(), {
      env: { DENO_NO_PACKAGE_JSON: '1' },
      args: ['run', '-A', '--no-config', '--import-map', path.join(browser, 'cluster.deno.json'), '--lock', path.join(browser, 'deno.lock'), '--frozen', path.join(dir, 'restore.ts')],
      stdout: 'inherit', stderr: 'inherit',
    }).output()
    assert.equal(ran.success, true, 'the authoritative restore regression failed')
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
})

Deno.test('a committed-content snapshot sees changes immediately and preserves numeric JSON text', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'derived-snapshot-test-' })
  try {
    const browser = path.join(repo, 'libraries/mecha/packages/mecha-browser')
    await Deno.writeTextFile(path.join(dir, 'snapshot.ts'), `
      import assert from 'node:assert/strict'
      import { PGlite } from '@electric-sql/pglite'
      import { SNAPSHOT_TABLES_SQL, snapshotSql, derivedSql } from ${JSON.stringify(String(pathToFileURL(path.join(here, 'derived.ts'))))}
      const db = await PGlite.create()
      await db.exec(\`CREATE TABLE source (id bigint PRIMARY KEY, amount numeric, stamp timestamptz);
        CREATE TABLE sink (id bigint PRIMARY KEY REFERENCES source(id), amount numeric);
        CREATE SCHEMA other; CREATE TABLE other.trigger (id integer PRIMARY KEY, n integer);
        -- Concurrent compute sessions hold pg_temp_* tables that pg_stat_user_tables lists
        -- even though a fresh psql session cannot read another session's temp schema.
        CREATE TEMP TABLE session_scratch (id integer);
        INSERT INTO source VALUES (9007199254740993, 123456789.123456789123456789, '2026-10-06Z');
        INSERT INTO sink SELECT id, amount FROM source; INSERT INTO other.trigger VALUES (1, 0);\`)
      const all = (await db.query(SNAPSHOT_TABLES_SQL)).rows[0].coalesce
      assert.equal(all.some((t) => t.name === 'session_scratch' || t.schema.startsWith('pg_temp')), false)
      const read = async () => (await db.query(snapshotSql(all, ['source', 'sink']))).rows[0].json_build_object
      const before = await read()
      assert.match(before.rows.source, /9007199254740993/)
      assert.match(before.rows.source, /123456789\\.123456789123456789/)
      await db.exec('UPDATE source SET amount = amount')
      assert.equal((await read()).fingerprint, before.fingerprint)
      await db.exec('UPDATE other.trigger SET n = 1')
      const triggered = await read()
      assert.notEqual(triggered.fingerprint, before.fingerprint)
      await db.exec(\`BEGIN; UPDATE source SET amount = 7; UPDATE sink SET amount = 7; COMMIT;\`)
      const changed = await read()
      assert.notEqual(changed.fingerprint, triggered.fingerprint)
      assert.match(changed.rows.source, /"amount":7/)
      assert.match(changed.rows.sink, /"amount":7/)
      await db.exec(derivedSql(['source','sink'], {source:['id','amount','stamp'],sink:['id','amount']}, before.rows))
      assert.equal((await read()).rows.source, before.rows.source)
      assert.equal((await read()).rows.sink, before.rows.sink)
      await db.close()
    `)
    const ran = await new Deno.Command(Deno.execPath(), {
      env: { DENO_NO_PACKAGE_JSON: '1' },
      args: ['run', '-A', '--no-config', '--import-map', path.join(browser, 'cluster.deno.json'), '--lock', path.join(browser, 'deno.lock'), '--frozen', path.join(dir, 'snapshot.ts')],
      stdout: 'inherit', stderr: 'inherit',
    }).output()
    assert.equal(ran.success, true, 'the database snapshot regression failed')
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
})

Deno.test('a page bundled with derived rows boots holding them in place of the seed', async () => {
  const app = await Deno.makeTempDir({ prefix: 'bundle-test-' })
  try {
    const write = async (p: string, text: string) => {
      await Deno.mkdir(path.dirname(path.join(app, p)), { recursive: true })
      await Deno.writeTextFile(path.join(app, p), text)
    }
    await write('shell/shell.json', JSON.stringify({
      routes: [{ files: { css: 'shell/screens/home.css', shared: ['shell/shared/chrome.css', 'shell/shared/rail.css'] } }],
      migrations: ['m/001.sql', 'm/900_seed.sql'], tables: ['tally', 'tally_read'],
      schema: { tally: { durability: 'live' }, tally_read: { durability: 'server' } },
    }))
    await write('shell/shell.css', '')
    await write('shell/design.css', '')
    await write('shell/screens/home.css', '')
    // A comment naming the @import a screen's sheet carries is prose, not an
    // import, which the bundler refused a shared sheet for.
    // A string's `/*` opens no comment: the import after it is still inlined.
    await write('shell/shared/chrome.css', '/* shared through the @import atop each screen; was @import "./gone.css"; */ body { padding-top: 72px; } a::after { content: "/*"; } @import "./rail.css";')
    await write('shell/shared/rail.css', '.rail { gap: 0; }')
    await write('shell/index.html', [
      '<!doctype html><html><head>',
      '<link rel="stylesheet" href="./shell.css">',
      '<link rel="stylesheet" href="./design.css">',
      '<link rel="stylesheet" href="../shell/shared/chrome.css">',
      '</head><body><div id="app"></div>',
      '<script type="module" src="./boot.js"></script>',
      '</body></html>',
    ].join('\n'))
    await write('m/001.sql', [
      // The one user's row, which the cluster mints at boot.
      'CREATE TABLE app_user (id uuid PRIMARY KEY, handle text NOT NULL);',
      "CREATE TABLE tally (id text PRIMARY KEY, n int NOT NULL, scope_id text GENERATED ALWAYS AS ('public:') STORED);",
      'CREATE VIEW tally_read WITH (security_invoker=true) AS SELECT * FROM tally;',
      'CREATE TABLE tally_note (id text PRIMARY KEY, tally_id text NOT NULL REFERENCES tally(id), note text);',
      "CREATE COLLATION search (provider = icu, locale = 'und-u-ks-level1', deterministic = false);",
      'CREATE TABLE names (name text COLLATE search);',
      "INSERT INTO names VALUES ('Flamengo'), ('São Paulo'), ('Other');",
      // The page's PGlite loads unaccent from the payload, as a generated
      // search column over it needs (emit.cue's #unaccentSql).
      'CREATE EXTENSION unaccent SCHEMA public;',
      "CREATE FUNCTION immutable_unaccent(text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT RETURN public.unaccent('public.unaccent'::regdictionary, $1);",
      "CREATE TABLE meeting (title text, search tsvector GENERATED ALWAYS AS (to_tsvector('simple', immutable_unaccent(title))) STORED);",
      "INSERT INTO meeting VALUES ('Reunião de equipe'), ('Almoço');",
      // A drain the page calls as the service role, over the rows it boots with.
      'CREATE ROLE service NOLOGIN BYPASSRLS; GRANT USAGE ON SCHEMA public TO service;',
      'CREATE TABLE tally_count (n int NOT NULL); GRANT SELECT ON tally TO service; GRANT ALL ON tally_count TO service;',
      'CREATE FUNCTION count_tallies() RETURNS integer LANGUAGE sql AS $$ DELETE FROM tally_count; INSERT INTO tally_count SELECT count(*) FROM tally; SELECT 1 $$;',
    ].join('\n'))
    await write('.pronto/cluster.json', JSON.stringify({ server: true, computations: [], drains: [{ name: 'count', on: ['tally'], call: 'count_tallies', body: {} }] }))
    // A seeded row the derivation no longer produces, which the page must not keep.
    await write('m/900_seed.sql', "INSERT INTO tally VALUES ('gone', 9);")
    const order = dependencyOrder(['tally_note', 'tally'], [['tally_note', 'tally']])
    await write('dist/derived.sql', derivedSql(order, { tally: ['id', 'n'], tally_note: ['id', 'tally_id', 'note'] }, {
      tally: JSON.stringify([{ id: 'a', n: 2 }, { id: 'b', n: 3 }]),
      tally_note: JSON.stringify([{ id: 'x', tally_id: 'b', note: "it's $derived$" }]),
    }))

    const bundled = await new Deno.Command(Deno.execPath(), {
      env: { DENO_NO_PACKAGE_JSON: '1' },
      args: [
        'run', '-A', '--config', path.join(here, 'deno.json'), path.join(here, 'bundle.ts'), app,
        '--omnishell', path.join(repo, 'plugins/omnishell'), '--mecha', path.join(repo, 'libraries/mecha'),
        '--derived', path.join(app, 'dist/derived.sql'),
      ],
      stdout: 'inherit',
      stderr: 'inherit',
    }).output()
    assert.deepEqual(bundled.success, true, 'bundle.ts failed')
    const html = await Deno.readTextFile(path.join(app, 'dist/browser/index.html'))
    assert.ok(html.includes('<style>/* shared through the @import atop each screen; was @import "./gone.css"; */ body { padding-top: 72px; } a::after { content: "/*"; } .rail { gap: 0; }</style>'))
    assert.ok(!/<link rel="stylesheet"/.test(html))
    assert.ok(!/import\s+.*from\s+["']node:/.test(html), 'the bundled page must not contain unresolvable node:* imports')

    // Exercise the page's actual asset bootstrap with network access forbidden:
    // accepting CREATE COLLATION without ICU silently gives case-sensitive reads.
    const browser = path.join(repo, 'libraries/mecha/packages/mecha-browser')
    const clusterPins = path.join(browser, 'cluster.deno.json')
    const { imports } = JSON.parse(await Deno.readTextFile(clusterPins))
    await write('boot-imports.json', JSON.stringify({ imports: {
      ...Object.fromEntries(Object.entries(imports).map(([k, v]) => [
        k.startsWith('.') ? String(pathToFileURL(path.resolve(browser, k))) : k,
        String(v).startsWith('.') ? String(pathToFileURL(path.resolve(browser, String(v)))) : v,
      ])),
      '@std/encoding/base64': 'jsr:@std/encoding@1.0.7/base64',
      'mecha-browser/': String(pathToFileURL(browser + '/')),
      // The payload's wasm and data are mecha's build, which only its own loader accepts.
      '@electric-sql/pglite': new URL('index.js', await (await import(String(pathToFileURL(path.join(repo, 'libraries/mecha/packages/mecha-pglite/fetch.ts'))))).mechaPglite(path.join(app, '.pronto/development'))).href,
    } }))
    await write('boot.ts', `
      import { createPageDatabase } from ${JSON.stringify(String(pathToFileURL(path.join(here, 'database.ts'))))}
      import { createCluster } from ${JSON.stringify(String(pathToFileURL(path.join(browser, 'cluster.ts'))))}
      const html = await Deno.readTextFile(Deno.args[0])
      const b64 = /<script type="application\\/octet-stream" id="pronto-payload">([^<]*)<\\/script>/.exec(html)![1]
      const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))))
      globalThis.fetch = () => { throw new Error('the bundled database must boot offline') }
      const db = await createPageDatabase(payload.cluster.assets)
      const cluster = await createCluster({ db, sql: payload.cluster.sql, tables: payload.cluster.tables, drains: payload.cluster.drains, schema: JSON.parse(payload.files['shell/shell.json']).schema, log: console.error, fail: (e) => { throw e } })
      await cluster.drains.idle()
      await cluster.stop()
      const rows = async (sql: string) => (await db.query(sql)).rows
      console.log(JSON.stringify({
        tally: await rows('SELECT id, n FROM tally ORDER BY id'),
        note: await rows('SELECT id, tally_id, note FROM tally_note'),
        read: await rows('SELECT id, n FROM tally_read ORDER BY id'),
        search: await rows("SELECT name FROM names WHERE name LIKE '%flamengo%' OR name LIKE '%sao%' ORDER BY name"),
        unaccented: await rows("SELECT title FROM meeting WHERE search @@ plainto_tsquery('simple', immutable_unaccent('Reuniao'))"),
        counted: await rows('SELECT n FROM tally_count'),
      }))
      await db.close()
    `)
    const booted = await new Deno.Command(Deno.execPath(), {
      env: { DENO_NO_PACKAGE_JSON: '1' },
      args: [
        'run', '-A', '--no-config', '--lock', path.join(browser, 'deno.lock'), '--frozen',
        '--import-map', path.join(app, 'boot-imports.json'),
        path.join(app, 'boot.ts'), path.join(app, 'dist/browser/index.html'),
      ],
      stdout: 'piped',
      stderr: 'inherit',
    }).output()
    assert.deepEqual(booted.success, true, 'the page did not boot')
    assert.deepEqual(JSON.parse(new TextDecoder().decode(booted.stdout)), {
      tally: [{ id: 'a', n: 2 }, { id: 'b', n: 3 }],
      note: [{ id: 'x', tally_id: 'b', note: "it's $derived$" }],
      read: [{ id: 'a', n: 2 }, { id: 'b', n: 3 }],
      search: [{ name: 'Flamengo' }, { name: 'São Paulo' }],
      unaccented: [{ title: 'Reunião de equipe' }],
      counted: [{ n: 2 }],
    })
  } finally {
    await Deno.remove(app, { recursive: true })
  }
})

// Regression: the page's cluster answered a refused subset `{message}`, and the
// store counts a 400 a refusal only when Electric's `errors.subset` names it.
// Every predicate the program stated wrong was then asked again forever, its
// read never settled, and the region over it stayed loading with the cause on
// the console alone, where the stack raises a ProgramError naming the table.
Deno.test("the page's store behind its cluster raises a refused subset as the program's error", async () => {
  const dir = await Deno.makeTempDir({ prefix: 'page-store-test-' })
  try {
    const browser = path.join(repo, 'libraries/mecha/packages/mecha-browser')
    const interpreter = path.join(repo, 'plugins/omnishell/interpreter')
    const at = (p: string) => JSON.stringify(String(pathToFileURL(p)))
    await Deno.writeTextFile(path.join(dir, 'page.ts'), `
      import { PGlite } from '@electric-sql/pglite'
      import { createCluster } from ${at(path.join(browser, 'cluster.ts'))}
      const rls = await Deno.readTextFile(${JSON.stringify(path.join(repo, 'libraries/mecha/services/database/rls/rls.sql'))})
      const db = await PGlite.create()
      const cluster = await createCluster({
        db, tables: ['item'], log: console.error, fail: (e) => { throw e },
        sql: [rls, \`CREATE TABLE app_user (id uuid PRIMARY KEY, handle text NOT NULL);
          CREATE TABLE item (id text PRIMARY KEY, game int NOT NULL, txid bigint NOT NULL DEFAULT txid_current(),
            scope_id text GENERATED ALWAYS AS ('public:') STORED NOT NULL);
          INSERT INTO item (id, game) VALUES ('a', 7), ('b', 8);\`],
      })
      // The page's shim, and the window the store's client touches.
      globalThis.fetch = (input, init) => {
        const url = new URL(String(input instanceof Request ? input.url : input))
        return cluster.handle(new Request(\`http://cluster.local\${url.pathname}\${url.search}\`, init))
      }
      const backing = new Map()
      const storage = { getItem: (k) => backing.get(k) ?? null, setItem: (k, v) => void backing.set(k, v), removeItem: (k) => void backing.delete(k),
        key: (i) => [...backing.keys()][i] ?? null, get length() { return backing.size } }
      Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
      globalThis.document = { addEventListener: () => {}, removeEventListener: () => {} }
      globalThis.window = { localStorage: storage, location: { origin: 'http://page' }, addEventListener: () => {}, removeEventListener: () => {},
        setTimeout, clearTimeout, setInterval, clearInterval }
      const { createStore } = await import(${at(path.join(interpreter, 'data-sync.js'))})
      const { ProgramError } = await import(${at(path.join(interpreter, 'fragment.js'))})
      const { FIXTURE_CARRIERS } = await import(${at(path.join(interpreter, 'fixture-types.js'))})
      const store = createStore('http://page', {
        carriers: FIXTURE_CARRIERS, appBase: 'http://page/app/', tables: ['item'], read: { item: 'lazy' },
        // A field the program declares and the database lacks.
        schema: { item: { fields: [{ name: 'id', type: 'string' }, { name: 'game', type: 'int32' }, { name: 'ghost', type: 'string' }] } },
      })
      const read = async (filter) => {
        const stop = store.subscribe('item', () => {}, { filter })
        try {
          return await store.query('item', null, { filter }).then((rows) => rows.map((r) => r.id), (e) => e)
        } finally {
          stop()
        }
      }
      const loaded = await read('game=eq.7')
      const refused = await Promise.race([read('ghost=eq.x'), new Promise((r) => setTimeout(() => r('still waiting'), 3000))])
      console.log(JSON.stringify({ loaded, refused: refused instanceof ProgramError ? refused.message : String(refused) }))
      Deno.exit(0)
    `)
    const ran = await new Deno.Command(Deno.execPath(), {
      env: { DENO_NO_PACKAGE_JSON: '1' },
      args: ['run', '-A', '--no-config', '--import-map', path.join(browser, 'cluster.deno.json'), '--lock', path.join(browser, 'deno.lock'), '--frozen', path.join(dir, 'page.ts')],
      stdout: 'piped',
      stderr: 'inherit',
    }).output()
    assert.deepEqual(ran.success, true, 'the page did not run')
    const { loaded, refused } = JSON.parse(new TextDecoder().decode(ran.stdout))
    assert.deepEqual(loaded, ['a'])
    assert.match(refused, /the stack refused a subset of item: .*ghost/)
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
})

Deno.test('a bundled page resolves its imports and authorizes only its exact inline scripts', async () => {
  const app = await Deno.makeTempDir({ prefix: 'no-cluster-bundle-test-' })
  try {
    const write = async (p: string, text: string) => {
      await Deno.mkdir(path.dirname(path.join(app, p)), { recursive: true })
      await Deno.writeTextFile(path.join(app, p), text)
    }
    await write('shell/shell.json', JSON.stringify({
      routes: [{ ssr: 'ssr', files: { css: 'shell/screens/home.css' } }, { ssr: 'ssg', files: { css: 'shell/screens/home.css' } }],
      migrations: ['m/001.sql'], tables: ['item'],
      schema: { item: { durability: 'live' } },
    }))
    await write('shell/shell.css', '')
    await write('shell/design.css', '')
    await write('shell/screens/home.css', '')
    const policy = (await Deno.readTextFile(path.join(repo, 'plugins/omnishell/content-security-policy.txt'))).trim()
    await write('shell/index.html', `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy}"><link rel="stylesheet" href="./shell.css"><link rel="stylesheet" href="./design.css"></head><body><div id="app"></div><script type="module" src="./boot.js"></script></body></html>`)
    await write('m/001.sql', 'CREATE TABLE item (id text PRIMARY KEY);')
    await write('.pronto/cluster.json', JSON.stringify({ server: true, computations: [], drains: [] }))

    const bundled = await new Deno.Command(Deno.execPath(), {
      env: { DENO_NO_PACKAGE_JSON: '1' },
      args: [
        'run', '-A', '--config', path.join(here, 'deno.json'), path.join(here, 'bundle.ts'), app,
        '--omnishell', path.join(repo, 'plugins/omnishell'), '--mecha', path.join(repo, 'libraries/mecha'),
      ],
      stdout: 'inherit',
      stderr: 'inherit',
    }).output()
    assert.deepEqual(bundled.success, true, 'bundle.ts failed')
    const html = await Deno.readTextFile(path.join(app, 'dist/browser/index.html'))
    assert.ok(!html.includes('pronto-client-flags'), 'a standalone page has no live flag provider')
    const encoded = /<script type="application\/octet-stream" id="pronto-payload">([^<]*)<\/script>/.exec(html)![1]
    const payload = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))))
    assert.deepEqual(JSON.parse(payload.files['shell/shell.json']).routes.map((route: { ssr: string }) => route.ssr), ['spa', 'spa'])
    assert.ok(!/import\s+.*from\s+["']node:/.test(html), 'the bundled page must not contain unresolvable node:* imports')
    // The boot runs first and installs the policy; only the module runs under it.
    const [boot, ...scripts] = [...html.matchAll(/<script(?: type="module")?>([\s\S]*?)<\/script>/g)].map((m) => m[1])
    assert.equal(scripts.length, 1, 'SES must initialize through the interpreter inside the application module')
    assert.ok(!scripts[0].includes('\0'), 'HTML replaces literal NULs before checking script hashes')
    assert.ok(!/http-equiv="Content-Security-Policy"/.test(html), 'the policy is the boot\'s to install, not markup')
    assert.ok(html.indexOf(boot) < html.indexOf('<style>'), 'nothing but inert data precedes the boot')
    const hashes = await Promise.all(scripts.map(async (source) => {
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source))
      return `'sha256-${Buffer.from(digest).toString('base64')}'`
    }))
    const bundledPolicy = JSON.parse(/m\.content=("(?:[^"\\]|\\.)*")/.exec(boot)![1])
    assert.equal(bundledPolicy, policy.replace(/script-src ([^;]+)/, `$& ${hashes.join(' ')}`))
    assert.ok(!/<script src="data:/.test(html), 'data: would authorize scripts beyond this release')
  } finally {
    await Deno.remove(app, { recursive: true })
  }
})


// Regression: the shell's preloads went to the network past the page's shim,
// and a host that answers an unknown path with the document sent the whole
// page (5.6 MB for GolAberto) for each.
Deno.test('a bundled page preloads nothing its shim serves', async () => {
  const app = await Deno.makeTempDir({ prefix: 'preload-bundle-test-' })
  try {
    const write = async (p: string, text: string) => {
      await Deno.mkdir(path.dirname(path.join(app, p)), { recursive: true })
      await Deno.writeTextFile(path.join(app, p), text)
    }
    await write('shell/shell.json', JSON.stringify({ routes: [{ files: { css: 'shell/screens/home.css' } }], migrations: [], tables: [] }))
    await write('shell/shell.css', '')
    await write('shell/design.css', '')
    await write('shell/screens/home.css', '')
    await write('shell/index.html', [
      '<!doctype html><html><head><link rel="stylesheet" href="./shell.css"><link rel="stylesheet" href="./design.css">',
      '<link rel="preload" href="./shell.json" as="fetch" crossorigin>',
      '<link rel="preload" href="https://fonts.example/a.woff2" as="font" crossorigin>',
      '</head><body><div id="app"></div><script type="module" src="./boot.js"></script></body></html>',
    ].join('\n'))
    const bundled = await new Deno.Command(Deno.execPath(), {
      env: { DENO_NO_PACKAGE_JSON: '1' },
      args: [
        'run', '-A', '--config', path.join(here, 'deno.json'), path.join(here, 'bundle.ts'), app,
        '--omnishell', path.join(repo, 'plugins/omnishell'), '--mecha', path.join(repo, 'libraries/mecha'),
      ],
      stdout: 'inherit',
      stderr: 'inherit',
    }).output()
    assert.equal(bundled.success, true, 'bundle.ts failed')
    const html = await Deno.readTextFile(path.join(app, 'dist/browser/index.html'))
    const preloads = [...html.matchAll(/<link rel="preload" href="([^"]+)"/g)].map((m) => m[1])
    assert.deepEqual(preloads, ['https://fonts.example/a.woff2'])
    assert.match(html, /preload: false/)
  } finally {
    await Deno.remove(app, { recursive: true })
  }
})

Deno.test('Pages precomputation forces snapshots, wires compute-events on transform, and excludes RisingWave', () => {
  const model = {
    networks: { default: { name: 'derived' } },
    services: {
      'plausible-risingwave': { environment: { RUST_LOG: 'info' } },
      'plausible-rill': { environment: {} },
      'plausible-transform': {
        develop: { watch: [{ path: '../docker/pipeline.yaml', target: '/pipelines/pipeline.yaml' }] },
        environment: { CRUD_URL: 'http://crud:3000', REDIS_URL: 'redis://redis:6379', CDC_GROUPS: '[]' },
      },
      'plausible-compute': {
        build: { additional_contexts: { 'plausible-risingwave': 'service:plausible-risingwave', 'plausible-rill': 'service:plausible-rill', 'compute-image': 'docker-image://compute' } },
        environment: { COMPUTATIONS: '[{"name":"analytics","risingwave":"/app/analytics.json"}]', DUCKSTREAM_ENGINE: 'risingwave', RISINGWAVE_URL: 'http://risingwave:4566' },
        depends_on: { 'plausible-risingwave': { condition: 'service_healthy' }, 'plausible-rill': { condition: 'service_healthy' }, 'plausible-database': { condition: 'service_healthy' } },
      },
      'plausible-database': { environment: { POSTGRES_DB: 'plausible' } },
    },
  }
  const result = snapshotCompose(model)
  assert.equal(result.services['plausible-risingwave'], undefined)
  assert.equal(result.services['plausible-rill'], undefined)
  assert.deepEqual(result.services['plausible-compute'].environment, {
    COMPUTATIONS: model.services['plausible-compute'].environment.COMPUTATIONS,
    DUCKSTREAM_ENGINE: 'duckdb-snapshot',
  })
  assert.deepEqual(result.services['plausible-transform'].environment, {
    CRUD_URL: 'http://crud:3000',
    REDIS_URL: 'redis://redis:6379',
    CDC_GROUPS: '["plausible-compute"]',
    COMPUTE_GROUP: 'plausible-compute',
  })
  assert.deepEqual(result.services['plausible-transform'].command, [
    'streams',
    '--no-api',
    '-r',
    '/cdc-trace.yaml',
    '/pipelines/pipeline.yaml',
    '/compute-events.yaml',
  ])
  assert.deepEqual(result.services['plausible-compute'].depends_on, { 'plausible-database': { condition: 'service_healthy' } })
  assert.deepEqual(result.services['plausible-compute'].build?.additional_contexts, { 'compute-image': 'docker-image://compute' })
  assert.deepEqual(result.networks, model.networks)
  assert.equal(model.services['plausible-compute'].environment.DUCKSTREAM_ENGINE, 'risingwave')
  assert.deepEqual(snapshotCompose({ services: {} }), { services: {} })

  const noPipelines = snapshotCompose({
    services: {
      'plausible-transform': { environment: { CRUD_URL: 'http://crud:3000', REDIS_URL: 'redis://redis:6379', CDC_GROUPS: '[]' } },
      'plausible-compute': { environment: { COMPUTATIONS: '[{"name":"analytics"}]', DUCKSTREAM_ENGINE: 'risingwave' } },
    },
  })
  assert.deepEqual(noPipelines.services['plausible-transform'].command, [
    'streams',
    '--no-api',
    '-r',
    '/cdc-trace.yaml',
    '/compute-events.yaml',
  ])

  const existingArgv = snapshotCompose({
    services: {
      'plausible-transform': { command: ['streams', '--no-api', '-r', '/cdc-trace.yaml'], environment: { CDC_GROUPS: '[]' } },
      'plausible-compute': { environment: { COMPUTATIONS: '[{"name":"analytics"}]', DUCKSTREAM_ENGINE: 'risingwave' } },
    },
  })
  assert.deepEqual(existingArgv.services['plausible-transform'].command, [
    'streams',
    '--no-api',
    '-r',
    '/cdc-trace.yaml',
    '/compute-events.yaml',
  ])
  assert.deepEqual(snapshotCompose(existingArgv).services['plausible-transform'].command, existingArgv.services['plausible-transform'].command)
  assert.deepEqual(JSON.parse(noPipelines.services['plausible-transform'].environment!.CDC_GROUPS), ['plausible-compute'])
  existingArgv.services['plausible-transform'].environment!.CDC_GROUPS = '["another-reader","plausible-compute"]'
  assert.deepEqual(JSON.parse(snapshotCompose(existingArgv).services['plausible-transform'].environment!.CDC_GROUPS), ['another-reader', 'plausible-compute'])

  assert.throws(
    () =>
      snapshotCompose({
        services: {
          'plausible-transform': { command: 'streams --no-api', environment: { CDC_GROUPS: '[]' } },
          'plausible-compute': { environment: { COMPUTATIONS: '[{"name":"analytics"}]', DUCKSTREAM_ENGINE: 'risingwave' } },
        },
      }),
    /plausible-transform declares a string command/,
  )

  // Regression: compose config --format json already escapes literal $ as $$;
  // doubling $ again broke bayt's http200 healthcheck (`status=$$("$$@")` -> `$$$$`).
  const health = 'status=$$("$$@"); [ "$$status" = 200 ]'
  const serialized = JSON.parse(serializeResolvedCompose(snapshotCompose({
    services: { 'realworld-caddy': { healthcheck: { test: ['CMD', 'sh', '-ec', health] } } as Record<string, unknown> },
  })))
  assert.equal(serialized.services['realworld-caddy'].healthcheck.test[3], health)

  const eventsModel = snapshotCompose({
    services: {
      'snapcards-lake': {},
      'snapcards-vector': {},
      'snapcards-mesh-events': {},
      'snapcards-database': { environment: { POSTGRES_DB: 'snapcards' } },
      'snapcards-launch': {
        depends_on: {
          'snapcards-lake': { condition: 'service_healthy' },
          'snapcards-vector': { condition: 'service_healthy' },
          'snapcards-mesh-events': { condition: 'service_healthy' },
          'snapcards-database': { condition: 'service_healthy' },
        },
        build: {
          context: '.',
          additional_contexts: {
            'snapcards-lake': 'service:snapcards-lake',
            'snapcards-vector': 'service:snapcards-vector',
            'snapcards-mesh-events': 'service:snapcards-mesh-events',
            'snapcards-database': 'service:snapcards-database',
          },
        },
      },
    },
  })
  assert.equal(eventsModel.services['snapcards-lake'], undefined)
  assert.equal(eventsModel.services['snapcards-vector'], undefined)
  assert.equal(eventsModel.services['snapcards-mesh-events'], undefined)
  assert.deepEqual(eventsModel.services['snapcards-launch'].depends_on, { 'snapcards-database': { condition: 'service_healthy' } })
  assert.deepEqual(eventsModel.services['snapcards-launch'].build?.additional_contexts, { 'snapcards-database': 'service:snapcards-database' })
})

// A realm unit is a document of its own, so a single-file page serves it from
// itself (omnishell hatch.js selfSrc): inlined, inert beside the boot, and
// marked `self` in the shell's units. An agent is fetched through the shim.
Deno.test('a bundled page carries its realm units inlined beside the boot, its agents behind the shim and its host-DOM hatches compiled in', async () => {
  const app = await Deno.makeTempDir({ prefix: 'unit-bundle-test-' })
  try {
    const write = async (p: string, text: string) => {
      await Deno.mkdir(path.dirname(path.join(app, p)), { recursive: true })
      await Deno.writeTextFile(path.join(app, p), text)
    }
    const units = {
      map: { isolation: 'realm', src: 'shell/units/map/index.html', files: ['shell/units/map/index.html', 'shell/units/map/vendor/lib.js', 'shell/units/map/vendor/lib.css'], ports: { reads: [], raises: {} } },
      geocoder: { isolation: 'agent', src: 'shell/units/geocoder/unit.js', files: ['shell/units/geocoder/unit.js'], ports: { reads: [], raises: {} } },
    }
    const shellJson = (u: unknown) => JSON.stringify({ routes: [{ files: { css: 'shell/screens/home.css' } }], migrations: [], tables: [], units: u, hostDom: { press: { src: 'shell/hatches/press.js', note: 'prints' } } })
    await write('shell/hatches/press.js', 'export default () => () => "press-hatch-compiled-in"')
    await write('shell/shell.json', shellJson(units))
    await write('shell/shell.css', '')
    await write('shell/design.css', '')
    await write('shell/screens/home.css', '')
    await write('shell/index.html', '<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="script-src \'self\'"><link rel="stylesheet" href="./shell.css"><link rel="stylesheet" href="./design.css"></head><body><div id="app"></div><script type="module" src="./boot.js"></script></body></html>')
    await write('shell/units/map/index.html', '<!doctype html><html><head><link rel="stylesheet" href="vendor/lib.css"><script src="vendor/lib.js"></script></head><body>São Paulo</body></html>')
    await write('shell/units/map/vendor/lib.js', 'window.lib = "</script><!--"')
    await write('shell/units/map/vendor/lib.css', 'body{color:red}')
    await write('shell/units/geocoder/unit.js', 'postMessage({type:"pronto:ready"})')
    const bundle = () => new Deno.Command(Deno.execPath(), {
      args: [
        'run', '-A', '--config', path.join(here, 'deno.json'), path.join(here, 'bundle.ts'), app, '--no-cluster',
        '--omnishell', path.join(repo, 'plugins/omnishell'), '--mecha', path.join(repo, 'libraries/mecha'),
      ],
      stdout: 'piped',
      stderr: 'piped',
    }).output()
    const done = await bundle()
    assert.equal(done.success, true, new TextDecoder().decode(done.stderr))
    const html = await Deno.readTextFile(path.join(app, 'dist/browser/index.html'))
    const data = /<script type="application\/octet-stream" id="pronto-unit-map">([^<]*)<\/script>/.exec(html)
    assert.ok(data, 'the realm rides inert beside the boot')
    assert.ok(html.indexOf(data![0]) < html.indexOf('<script>'), 'and before it, so the boot can read it')
    const doc = new TextDecoder().decode(Buffer.from(data![1], 'base64'))
    assert.match(doc, /<style>body\{color:red\}<\/style>/)
    assert.match(doc, /<script>window\.lib = "<\\\/script><\\!--"<\/script>/)
    assert.match(doc, /São Paulo/)
    const payload = JSON.parse(new TextDecoder().decode(Buffer.from(/id="pronto-payload">([^<]*)</.exec(html)![1], 'base64')))
    assert.equal(payload.files['shell/units/geocoder/unit.js'], 'postMessage({type:"pronto:ready"})')
    assert.equal(JSON.parse(payload.files['shell/shell.json']).units.map.self, true)
    assert.equal(JSON.parse(payload.files['shell/shell.json']).units.geocoder.self, undefined)
    // A host-DOM hatch is imported by path, which no shim answers: it rides
    // compiled into the page's module.
    assert.ok(html.includes('press-hatch-compiled-in'), 'the hatch is compiled into the page')

    await write('shell/units/map/index.html', '<!doctype html><html><head><script src="vendor/other.js"></script></head></html>')
    const undeclared = await bundle()
    assert.equal(undeclared.success, false)
    assert.match(new TextDecoder().decode(undeclared.stderr), /unit map loads vendor\/other\.js, which its files do not declare/)

    await write('shell/shell.json', shellJson({ painter: { ...units.geocoder, role: 'presenter' } }))
    const presenter = await bundle()
    assert.equal(presenter.success, false)
    assert.match(new TextDecoder().decode(presenter.stderr), /presenter units are not bundled yet: painter/)
  } finally {
    await Deno.remove(app, { recursive: true })
  }
})

// Snapcards' acceptance check mounts the lake's volume (volumes_from), and the
// snapshot drops the lake: an entry left behind made compose refuse the whole
// project, "depends on undefined service", and every release with it.
Deno.test('a dropped service leaves no volumes_from behind', () => {
  const result = snapshotCompose({
    services: {
      'snapcards-lake': { environment: {} },
      'snapcards-check-acceptance': { volumes_from: ['snapcards-lake:ro', 'snapcards-database'] },
      'snapcards-database': { environment: { POSTGRES_DB: 'snapcards' } },
    },
  })
  assert.equal(result.services['snapcards-lake'], undefined)
  assert.deepEqual(result.services['snapcards-check-acceptance'].volumes_from, ['snapcards-database'])
})

Deno.test('clusterPayload swaps seeded flag SQL at a placed flags step', async () => {
  const { clusterPayload } = await import('./cluster-payload.ts')
  const app = await Deno.makeTempDir({ prefix: 'placed-flags-payload-' })
  try {
    await Deno.mkdir(path.join(app, '.pronto/database/migrations'), { recursive: true })
    await Deno.writeTextFile(path.join(app, '001_roles.sql'), 'CREATE ROLE anon;\n')
    await Deno.writeTextFile(path.join(app, '.pronto/database/migrations/020_flags.sql'), '-- tier: container\nALTER TABLE public.pronto_client_flags REPLICA IDENTITY FULL;\n-- tier: any\nSELECT 1;\n')
    await Deno.writeTextFile(path.join(app, '.pronto/cluster.json'), JSON.stringify({
      server: true,
      drains: [],
      steps: { graphile: '060_graphile_worker.sql', airlock: '061_airlock.sql', jobKey: '062_airlock_job_key.sql', flags: '020_flags.sql', note: 'n' },
    }))
    const payload = await clusterPayload(
      app,
      path.join(repo, 'libraries/mecha'),
      { migrations: ['001_roles.sql', '.pronto/database/migrations/020_flags.sql'], tables: [] },
      { clock: 'disabled', flagSql: '-- seeded flags\n' },
    )
    assert.equal(payload.sql[2], '-- seeded flags\n')
  } finally {
    await Deno.remove(app, { recursive: true })
  }
})
