// A deno release: the page's cluster served by Deno, which another process
// reads and writes through the same door the page does.
import assert from 'node:assert/strict'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DENO_IMAGE, dockerfile } from './deno.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const repo = path.resolve(here, '../../..')

Deno.test('the base image is the Deno pronto pins', async () => {
  const pin = /"github:denoland\/deno" = "v([^"]+)"/.exec(await Deno.readTextFile(path.join(here, '../.mise.toml')))
  assert.ok(pin, '.mise.toml pins no deno')
  assert.match(DENO_IMAGE, new RegExp(`^denoland/deno:distroless-${pin[1].replaceAll('.', '\\.')}@sha256:[0-9a-f]{64}$`))
})

Deno.test({ name: 'a deno release serves its cluster and its page from one database', sanitizeResources: false, sanitizeOps: false }, async () => {
  const app = await Deno.makeTempDir({ prefix: 'deno-release-test-' })
  const write = async (p: string, text: string) => {
    await Deno.mkdir(path.dirname(path.join(app, p)), { recursive: true })
    await Deno.writeTextFile(path.join(app, p), text)
  }
  const servers: Deno.ChildProcess[] = []
  try {
    await write('shell/shell.json', JSON.stringify({
      routes: [{ files: { css: 'shell/screens/home.css' } }],
      migrations: ['m/001.sql', 'm/009_flags.sql', 'm/900_seed.sql'], tables: ['tally', 'pronto_client_flags', 'flag_read'], flags: ['banner'],
      schema: { tally: { durability: 'live' } },
    }))
    for (const p of ['shell/shell.css', 'shell/design.css', 'shell/screens/home.css']) await write(p, '')
    await write('shell/index.html', '<!doctype html><html><head>\n<link rel="stylesheet" href="./shell.css">\n<link rel="stylesheet" href="./design.css">\n</head><body><div id="app"></div>\n<script type="module" src="./boot.js"></script>\n</body></html>')
    await write('m/001.sql', [
      'CREATE TABLE app_user (id uuid PRIMARY KEY, handle text NOT NULL);',
      "CREATE TABLE tally (id text PRIMARY KEY, n int NOT NULL, scope_id text GENERATED ALWAYS AS ('public:') STORED);",
      'CREATE ROLE service BYPASSRLS; CREATE TABLE fired (id text PRIMARY KEY, schedule text, tick_at timestamptz, late boolean, caller text); GRANT INSERT, SELECT ON fired TO service;',
      await Deno.readTextFile(path.join(repo, 'libraries/mecha/services/ticker/schedule.sql')),
      `CREATE FUNCTION arm_tally() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
        BEGIN INSERT INTO schedule(name, due_at, emits_entity) VALUES (NEW.id, current_setting('mecha.clock')::timestamptz + interval '5 seconds', 'fired'); RETURN NULL; END $$;
        CREATE TRIGGER arm AFTER INSERT ON tally FOR EACH ROW WHEN (NEW.id = 'timed') EXECUTE FUNCTION arm_tally();`,
      // The role the door writes as, which an emitted app's migrations create.
      'CREATE ROLE anon NOLOGIN; CREATE ROLE app_user NOLOGIN; GRANT USAGE ON SCHEMA public TO app_user; GRANT SELECT, INSERT ON tally TO app_user;',
    ].join('\n'))
    await write('m/009_flags.sql', await Deno.readTextFile(path.join(here, '../flags/store.sql')))
    await write('flags.flagd.json', JSON.stringify({ flags: {
      banner: { state: 'ENABLED', variants: { on: true, off: false }, defaultVariant: 'off', metadata: { flagSetId: 'client' } },
      internal: { state: 'ENABLED', variants: { privateVariant: 'private value' }, defaultVariant: 'privateVariant' },
    } }))
    await write('config.json', JSON.stringify({ deployments: {
      demo: { target: 'deno', flags: { banner: 'on', internal: 'privateVariant' } },
      alternate: { target: 'deno', flags: { banner: 'off', internal: 'privateVariant' } },
    } }))
    await write('m/900_seed.sql', "INSERT INTO tally VALUES ('seeded', 1); CREATE TABLE flag_read (id text PRIMARY KEY, scope_id text GENERATED ALWAYS AS ('public:') STORED, value jsonb DEFAULT pronto_flags.value('banner')); GRANT INSERT, SELECT ON flag_read TO app_user;")
    await write('.pronto/cluster.json', JSON.stringify({ server: true, computations: [], drains: [] }))

    const out = path.join(app, 'dist/deno')
    const built = await new Deno.Command(Deno.execPath(), {
      env: { DENO_NO_PACKAGE_JSON: '1' },
      args: ['run', '-A', '--config', path.join(here, 'deno.json'), path.join(here, 'deno.ts'), app,
        '--omnishell', path.join(repo, 'plugins/omnishell'), '--mecha', path.join(repo, 'libraries/mecha')],
      stdout: 'inherit',
      stderr: 'inherit',
    }).output()
    assert.equal(built.success, true, 'deno.ts failed')
    assert.equal(await Deno.readTextFile(path.join(out, 'Dockerfile')), dockerfile(true))
    // Booting from initdb and the migrations held a fake's PGlite at 635 MB and
    // 2.7 s; from the data directory the release dumps, 430 MB and 0.8 s. The
    // migrations ran at release, so the server carries none.
    assert.deepEqual(JSON.parse(await Deno.readTextFile(path.join(out, 'payload.json'))).sql, [])
    assert.ok((await Deno.stat(path.join(out, 'snapshot.tar.gz'))).size > 0)
    const plan = path.join(app, 'plan.json'), traceFile = path.join(app, 'trace.json')
    const at = (seconds: string) => `2030-01-01T00:00:${seconds}.000Z`
    await Deno.writeTextFile(plan, JSON.stringify({
      start: at('00'), observe: ['tally', 'schedule', 'fired'],
      steps: [{ post: 'tally', body: { id: 'timed', n: 9 } }, { advanceTo: at('04') }, { advanceTo: at('05') }],
    }))
    const run = async (...args: string[]) => {
      const r = await new Deno.Command(Deno.execPath(), { args: ['run', '-A', '--no-config', path.join(out, 'server.js'), ...args],
        env: { PRONTO_DEPLOYMENT: 'demo' } }).output()
      return { code: r.code, output: new TextDecoder().decode(r.stdout), error: new TextDecoder().decode(r.stderr) }
    }
    const recorded = await run('--record', plan, traceFile)
    assert.equal(recorded.code, 0, recorded.error)
    const trace = JSON.parse(await Deno.readTextFile(traceFile))
    const [posted, early, due] = trace.receipts
    assert.equal(posted.status, 201)
    assert.deepEqual(posted.commits.map((tx: { table: string }[]) => tx.map(r => r.table)), [['tally', 'schedule']])
    assert.equal(JSON.parse(posted.commits[0][0].after).n, 9)
    assert.deepEqual(early.commits, [])
    assert.deepEqual(due.commits.map((tx: { table: string }[]) => tx.map(r => r.table)), [['fired'], ['schedule']])
    assert.equal(Date.parse(JSON.parse(due.commits[0][0].after).tick_at), Date.parse(at('05')))
    const prefix = await run('--replay', traceFile, '--through=2')
    assert.equal(prefix.code, 0, prefix.error)
    assert.deepEqual(JSON.parse(prefix.output).receipts, [posted, early])
    const replayed = await run('--replay', traceFile)
    assert.equal(replayed.code, 0, replayed.error)
    const tickImage = due.commits[0][0].after
    due.commits[0][0].after = JSON.stringify({ ...JSON.parse(tickImage), late: true })
    await Deno.writeTextFile(traceFile, JSON.stringify(trace))
    const wrongValue = await run('--replay', traceFile)
    assert.notEqual(wrongValue.code, 0)
    assert.match(wrongValue.error, /replay diverged at step 3/)
    due.commits[0][0].after = tickImage
    due.commits = [due.commits.flat()]
    await Deno.writeTextFile(traceFile, JSON.stringify(trace))
    const divergent = await run('--replay', traceFile)
    assert.notEqual(divergent.code, 0)
    assert.match(divergent.error, /replay diverged at step 3/)
    const html = await Deno.readTextFile(path.join(out, 'public/index.html'))
    // The page boots no cluster of its own: its door is the server's.
    const payload = JSON.parse(atob(/id="pronto-payload">([^<]+)</.exec(html)![1]))
    assert.equal(payload.cluster, undefined, 'the page must boot no database of its own')

    // The server runs as the image's CMD does, its /app being this directory
    // and its /tls the test certificate's.
    const serve = async (env: Record<string, string>) => {
      const cmd = (JSON.parse(/^CMD (.+)$/m.exec(dockerfile(true))![1]) as string[]).map((a) => a.replaceAll('/app', out).replaceAll('/tls', path.join(here, 'testdata')))
      const port = 18000 + Math.floor(Math.random() * 2000)
      const child = new Deno.Command(Deno.execPath(), { args: cmd, env: { PORT: String(port), HOST: '127.0.0.1', ...env }, stdout: 'null', stderr: 'piped' }).spawn()
      servers.push(child)
      const reader = child.stderr.pipeThrough(new TextDecoderStream()).getReader()
      let log = ''
      while (!/serve: https?:\/\/127\.0\.0\.1:\d+/.test(log)) {
        const { value, done } = await reader.read()
        if (done) assert.fail(`server exited before listening:\n${log}`)
        log += value
      }
      reader.releaseLock()
      return port
    }

    const base = `http://127.0.0.1:${await serve({ PRONTO_DEPLOYMENT: 'demo' })}`
    const flagRequest = { method: 'POST', headers: { 'content-type': 'application/json', prefer: 'return=representation' }, body: JSON.stringify({ id: 'check' }) }
    const flag = await fetch(`${base}/crud/flag_read?select=value`, flagRequest)
    assert.deepEqual(await flag.json(), [{ id: 'check', scope_id: 'public:', value: true }])
    const visible = await fetch(`${base}/crud/pronto_client_flags?select=id`)
    assert.deepEqual(await visible.json(), [{ id: 'banner' }])
    const rows = async () => (await (await fetch(`${base}/crud/tally?select=id,n&order=id`)).json()) as { id: string; n: number }[]
    assert.deepEqual(await rows(), [{ id: 'seeded', n: 1 }])
    const created = await fetch(`${base}/crud/tally`, {
      method: 'POST', headers: { 'content-type': 'application/json', prefer: 'return=representation' }, body: JSON.stringify({ id: 'posted', n: 2 }),
    })
    assert.equal(created.status, 201, await created.clone().text())
    await created.body?.cancel()
    assert.deepEqual(await rows(), [{ id: 'posted', n: 2 }, { id: 'seeded', n: 1 }])
    // A deep link is the page, which routes itself.
    const deep = await fetch(`${base}/some/route`)
    assert.equal(deep.headers.get('content-type'), 'text/html; charset=utf-8')
    assert.equal(await deep.text(), html)

    // Over HTTP/1.1 a page's long polls, one per live table, took the six
    // connections a browser allows an origin: Truco's writes queued behind
    // them and no hand was ever dealt. Given a certificate the door speaks
    // HTTP/2, and a client allowed nothing else still reaches it.
    const tlsPort = await serve({ PRONTO_DEPLOYMENT: 'alternate', TLS_CERT_FILE: path.join(here, 'testdata/localhost.crt'), TLS_KEY_FILE: path.join(here, 'testdata/localhost.key') })
    const client = Deno.createHttpClient({ caCerts: [await Deno.readTextFile(path.join(here, 'testdata/ca.crt'))], http1: false, http2: true })
    const h2 = await fetch(`https://127.0.0.1:${tlsPort}/crud/tally?select=id&order=id`, { client })
    // A fresh process boots from the migrations and seed alone: a fake is ephemeral.
    assert.deepEqual(await h2.json(), [{ id: 'seeded' }])
    const alternate = await fetch(`https://127.0.0.1:${tlsPort}/crud/flag_read?select=value`, { ...flagRequest, client })
    assert.deepEqual(await alternate.json(), [{ id: 'check', scope_id: 'public:', value: false }])
    client.close()

    // Enriched OTLP JSONL + PGlite WAL file sinks join cleanly on txid under the generated image CMD.
    const telemetryDir = path.join(app, 'ledger')
    await Deno.mkdir(telemetryDir, { recursive: true })
    const otlpFile = path.join(telemetryDir, 'traces.otlp.jsonl')
    const walFile = path.join(telemetryDir, 'wal.ndjson')
    const otlpPort = 18000 + Math.floor(Math.random() * 2000)
    const cmd = (JSON.parse(/^CMD (.+)$/m.exec(dockerfile(true))![1]) as string[]).map((a) =>
      a.replaceAll('/app', out).replaceAll('/tls', path.join(here, 'testdata')).replaceAll('/ledger', telemetryDir),
    )
    const traced = new Deno.Command(Deno.execPath(), {
      args: cmd,
      env: {
        PORT: String(otlpPort),
        HOST: '127.0.0.1',
        PRONTO_DEPLOYMENT: 'demo',
        OTEL_EXPORTER_OTLP_ENDPOINT: new URL(`file://${otlpFile}`).href,
        PRONTO_WAL: walFile,
        PRONTO_CLOCK_HELD: '1700000000000',
        PRONTO_SEED: 'deno-test-seed',
      },
      stdout: 'null',
      stderr: 'piped',
    }).spawn()
    servers.push(traced)
    const rdr = traced.stderr.pipeThrough(new TextDecoderStream()).getReader()
    let tlog = ''
    while (!/serve: https?:\/\/127\.0\.0\.1:\d+/.test(tlog)) {
      const { value, done } = await rdr.read()
      if (done) assert.fail(`traced server exited before listening:\n${tlog}`)
      tlog += value
    }
    rdr.releaseLock()
    const tp = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01'
    const postRes = await fetch(`http://127.0.0.1:${otlpPort}/crud/tally`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', prefer: 'return=representation', traceparent: tp },
      body: JSON.stringify({ id: 'traced', n: 9 }),
    })
    assert.equal(postRes.status, 201)
    const postTxid = Number(postRes.headers.get('x-txid'))
    await postRes.body?.cancel()
    traced.kill('SIGTERM')
    servers.pop()
    await traced.status

    const walTxs = (await Deno.readTextFile(walFile)).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { txid: number; txid8: string; source: string; clock_ms: number })
    const otlpLines = (await Deno.readTextFile(otlpFile)).trim().split('\n').filter(Boolean).map((l) => JSON.parse(l) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Array<{ traceId: string; attributes: Array<{ key: string; value: { stringValue?: string; intValue?: string } }> }> }> }> })
    const otlpSpans = otlpLines.flatMap((l) => l.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans)))
    const walPost = walTxs.find((w) => w.txid === postTxid)
    assert.ok(walPost, 'expected WAL transaction matching x-txid')
    assert.equal(walPost.clock_ms, 1700000000000)
    const otlpCommit = otlpSpans.find((s) => s.attributes.some((a) => a.key === 'pronto.kind' && a.value.stringValue === 'tx.commit') && s.attributes.some((a) => a.key === 'pronto.txid8' && a.value.stringValue === walPost.txid8))
    assert.ok(otlpCommit, 'expected OTLP tx.commit span matching WAL txid8')
    assert.equal(otlpCommit.traceId, '0af7651916cd43dd8448eb211c80319c')
  } finally {
    for (const server of servers) {
      server.kill('SIGTERM')
      await server.status
    }
    await Deno.remove(app, { recursive: true })
  }
})
