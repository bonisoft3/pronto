import assert from 'node:assert/strict'
import { PGlite } from '@electric-sql/pglite'
import { load } from '../../../libraries/mecha/packages/pglite-workerd/load.ts'
import { recordScripts } from '../../../libraries/mecha/packages/pglite-workerd/scripts.ts'
import { startWorker } from '../../../libraries/mecha/packages/pglite-workerd/wrangler-dev.ts'
import { migrationSql } from '../migration-sql.ts'
import { releaseScripts } from './edge-scripts.ts'
import { migrateKeptDirectory } from './publish-edge-state.ts'
import { seed } from '../../../libraries/mecha/packages/mecha-edge/test/seed.ts'

Deno.test({ name: 'edge upgrades recover pending audits, reject conflicting overrides and seed flags before dependent migrations', sanitizeResources: false, sanitizeOps: false }, async () => {
  const fixture = new URL('../../../libraries/mecha/packages/mecha-edge/test/wrangler.jsonc', import.meta.url)
  const store = await Deno.readTextFile(new URL('../flags/store.sql', import.meta.url))
  const tmp = await Deno.makeTempDir({ prefix: 'edge-flags-' })
  try {
    const flag = { state: 'ENABLED', defaultVariant: 'blue', variants: { blue: 'blue', reader: 'targeted' },
      targeting: { if: [{ '==': [{ var: 'targetingKey' }, 'reader'] }, 'reader', null] } }
    const path = '.pronto/database/migrations/009_flags.sql'
    await Deno.mkdir(tmp + '/.pronto/database/migrations', { recursive: true })
    const sql = migrationSql(`-- tier: any\n${store}\n-- tier: container\nSELECT 1;\n-- tier: any\n`)
    await Deno.writeTextFile(tmp + '/' + path, sql)
    await Deno.writeTextFile(tmp + '/new.sql', `CREATE TABLE accepted AS SELECT pronto_flags.value('banner') AS value;
      SET request.jwt.claims = '{"sub":"reader"}';
      ALTER TABLE accepted ADD COLUMN targeted jsonb;
      UPDATE accepted SET targeted = pronto_flags.value('banner');
      RESET request.jwt.claims;`)
    const scripts = () => releaseScripts(tmp, new URL('../../../libraries/mecha', import.meta.url).pathname, [path, 'new.sql'], {}, {}, true)
    const release = await scripts()
    const legacy = 'services/database/migrations/009_flags.sql'
    await Deno.mkdir(tmp + '/services/database/migrations', { recursive: true })
    await Deno.copyFile(tmp + '/' + path, tmp + '/' + legacy)
    assert.deepEqual(await releaseScripts(tmp, new URL('../../../libraries/mecha', import.meta.url).pathname, [legacy, 'new.sql'], {}, {}, true), release)
    await Deno.writeTextFile(tmp + '/' + path, sql + 'SELECT 2;')
    await assert.rejects(scripts, /differs from the generated flag store/)
    await Deno.writeTextFile(tmp + '/' + path, sql)
    await seed(tmp + '/pgdata')
    const db = await PGlite.create({ dataDir: tmp + '/pgdata' })
    try {
      await recordScripts(db, [release.files[0], { name: '009_flags.sql', sql: '-- previous bootstrap\n' + sql }])
      await db.exec('CREATE ROLE service NOLOGIN BYPASSRLS; GRANT USAGE ON SCHEMA public TO service;')
      await db.exec(await Deno.readTextFile(new URL('../../../libraries/mecha/services/ticker/schedule.sql', import.meta.url)))
      await db.exec('CREATE TABLE tick (id uuid PRIMARY KEY, schedule text, tick_at timestamptz, late boolean, caller text); GRANT ALL ON tick TO service;')
      await db.exec(store)
      await db.query('SELECT pronto_flags.seed($1,$2,$3)', ['old', { flags: { banner: { ...flag, variants: { ...flag.variants, red: 'red' } }, legacy: flag } }, { banner: 'blue', legacy: 'blue' }])
      await db.exec("INSERT INTO pronto_flags.pending_events VALUES ('00000000-0000-4000-8000-000000000001', '{\"name\":\"flag_override\"}');")
      await db.exec("UPDATE pronto_flags.definitions SET override_variant='red' WHERE key='banner'; CHECKPOINT")
    } finally { await db.close() }

    const mecha = new URL('../../../libraries/mecha/', import.meta.url)
    await Deno.mkdir(tmp + '/.pronto/shell')
    await Deno.writeTextFile(tmp + '/.pronto/shell/index.json', JSON.stringify({ flags: [], migrations: [path, 'new.sql'] }))
    await Deno.writeTextFile(tmp + '/.pronto/cluster.json', '{}')
    await Deno.writeTextFile(tmp + '/.pronto/flags-release', 'archive-upgrade')
    await Deno.writeTextFile(tmp + '/pgroll.json', '{}')
    await Deno.writeTextFile(tmp + '/config.json', JSON.stringify({ deployments: { test: { flags: { banner: 'blue' } } } }))
    await Deno.writeTextFile(tmp + '/flags.flagd.json', JSON.stringify({ flags: { banner: { ...flag, variants: { ...flag.variants, red: 'red' } } } }))
    const buildDirectory = async (dest: string, ...args: string[]) => {
      const result = await new Deno.Command(Deno.execPath(), {
        args: ['run', '-A', '--no-config', '--import-map', new URL('packages/mecha-browser/cluster.deno.json', mecha).pathname,
          '--lock', new URL('packages/mecha-browser/deno.lock', mecha).pathname, '--frozen', new URL('pgdata.ts', import.meta.url).pathname,
          tmp, '--mecha', mecha.pathname, '--pglite', new URL('packages/pglite-workerd/dist', mecha).pathname, '--out', dest, '--pgroll', tmp + '/pgroll.json', '--deployment', 'test', ...args],
        env: { DENO_NO_PACKAGE_JSON: '1' }, stdout: 'piped', stderr: 'piped',
      }).output()
      assert(result.success, new TextDecoder().decode(result.stderr))
    }
    await buildDirectory(tmp + '/carried', '--from', tmp + '/pgdata')
    const carried = await PGlite.create({ dataDir: tmp + '/carried' })
    try {
      assert.deepEqual((await carried.query("SELECT override_variant FROM pronto_flags.definitions WHERE key='banner'")).rows, [{ override_variant: 'red' }])
      assert.deepEqual((await carried.query("SELECT removed_in FROM pronto_flags.definitions WHERE key='legacy'")).rows, [{ removed_in: 'archive-upgrade' }])
      assert.deepEqual((await carried.query("SELECT * FROM accepted")).rows, [{ value: 'red', targeted: 'targeted' }])
    } finally { await carried.close() }

    await Deno.writeTextFile(tmp + '/001_roles.sql', 'CREATE ROLE anon; CREATE ROLE app_user;')
    const placedPath = '.pronto/database/migrations/020_flags.sql'
    await Deno.copyFile(tmp + '/' + path, tmp + '/' + placedPath)
    await Deno.writeTextFile(tmp + '/.pronto/cluster.json', JSON.stringify({ steps: { graphile: '060_graphile_worker.sql', airlock: '061_airlock.sql', jobKey: '062_airlock_job_key.sql', flags: '020_flags.sql', note: 'n' } }))
    await Deno.writeTextFile(tmp + '/.pronto/shell/index.json', JSON.stringify({ flags: [], migrations: ['001_roles.sql', placedPath, 'new.sql'] }))
    await buildDirectory(tmp + '/cold')
    const cold = await PGlite.create({ dataDir: tmp + '/cold' })
    try {
      assert.deepEqual((await cold.query('SELECT * FROM accepted')).rows, [{ value: 'blue', targeted: 'targeted' }])
    } finally { await cold.close() }

    const packages = new URL('../../', fixture).pathname
    const config = JSON.parse(await Deno.readTextFile(fixture))
    delete config.assets
    config.alias = Object.fromEntries(Object.entries(config.alias).map(([k,v]) => [k, new URL(String(v), fixture).pathname]))
    await Deno.writeTextFile(tmp + '/wrangler.json', JSON.stringify(config))
    await Deno.writeTextFile(tmp + '/worker.ts', `
import { edgeObject } from '${packages}mecha-edge/src/object.ts'
import { edgeWorker } from '${packages}mecha-edge/src/worker.ts'
import pgliteWasm from '${packages}pglite-workerd/dist/pglite.wasm'
import initdbWasm from '${packages}pglite-workerd/dist/initdb.wasm'
import pgliteData from '${packages}pglite-workerd/dist/pglite.data'
import icu from '${packages}pglite-workerd/dist/icu-root.tgz'
const delivered = []
let refuseAudit = true
const Base = edgeObject({ tables: ['board', 'pronto_client_flags', 'tick', 'schedule'],
  admin: {emails: [], membership: {table:'membership', group:'group_id', user:'user_id'}, flags: true}, clock: 'ticker', assets: { pgliteWasm, initdbWasm, pgliteData, icu },
  config: {deployments: {test: {target:'cloudflare', flags:{banner:'blue'}}}},
  flags: ${JSON.stringify({ store, declaration: { flags: { banner: flag } } })} })
export class Cluster extends Base {
  constructor(ctx, env) {
    super(ctx, {...env, EVENTS: {send: async rows => { if (refuseAudit) throw new Error('audit offline'); delivered.push(...rows) }}})
  }
  async fetch(req) {
    const path = new URL(req.url).pathname
    if (path === '/test/audit-recovery') {
      const db = await this.booted()
      const armed = await this.ctx.storage.getAlarm() !== null
      await db.exec("INSERT INTO schedule (name, due_at, emits_entity) VALUES ('during-audit-outage', now(), 'tick')")
      let error
      try { await this.alarm() } catch (e) { error = e.message }
      const ticks = (await db.query("SELECT schedule FROM tick")).rows
      await db.exec('REVOKE SELECT ON schedule FROM service')
      refuseAudit = false
      let tickerError
      try { await this.alarm() } catch (e) { tickerError = e.message }
      await db.exec('GRANT SELECT ON schedule TO service')
      return Response.json({ armed, error, ticks, tickerError, names: delivered.map(e => e.name), pending: (await db.query('SELECT id FROM pronto_flags.pending_events')).rows })
    }
    if (path === '/test/clear') {
      await (await this.booted()).exec('UPDATE pronto_flags.definitions SET override_variant=NULL')
      return new Response()
    }
    if (path === '/test/accepted') return Response.json((await (await this.booted()).query('SELECT * FROM accepted')).rows)
    if (path === '/test/legacy') return Response.json((await (await this.booted()).query("SELECT removed_in FROM pronto_flags.definitions WHERE key='legacy'")).rows)
    if (path === '/test/value') return Response.json((await (await this.booted()).query("SELECT pronto_flags.value('banner') AS value, to_regclass('accepted') IS NOT NULL AS migrated")).rows)
    return super.fetch(req)
  }
}
export default { fetch(req,env,ctx) {
  return new URL(req.url).pathname.startsWith('/test/') ? env.CLUSTER.get(env.CLUSTER.idFromName('cluster')).fetch(req) : edgeWorker.fetch(req,env,ctx)
} }`)
    const worker = await startWorker(new URL('file://' + tmp + '/wrangler.json'), tmp + '/state')
    try {
      const headers = { 'x-pronto-flag-release': 'candidate', authorization: 'Bearer test-import', 'content-type': 'application/json' }
      await load(tmp + '/pgdata', (route, init) => fetch(worker.origin + '/import/' + route, { ...init, headers }), { log: () => {} })
      const { tickerError, ...audit } = await (await fetch(worker.origin + '/test/audit-recovery')).json()
      assert.match(tickerError, /schedule/)
      assert.deepEqual(audit, { armed: true, error: 'audit offline', ticks: [{ schedule: 'during-audit-outage' }], names: ['flag_override'], pending: [] })
      const migrate = (candidate = 'candidate') => fetch(worker.origin + '/import/migrate', { method: 'POST', headers: { ...headers, 'x-pronto-flag-release': candidate }, body: JSON.stringify(release.scripts) })
      const rejected = await migrate()
      assert.equal(rejected.status, 422)
      assert.match(await rejected.text(), /banner still overrides removed variant red/)
      const read = async () => await (await fetch(worker.origin + '/test/value')).json()
      assert.deepEqual(await read(), [{ value: 'red', migrated: false }])
      const clear = await fetch(worker.origin + '/test/clear', { method: 'POST' })
      assert.equal(clear.status, 200)
      await clear.body?.cancel()
      assert.deepEqual(await (await migrate()).json(), { applied: ['new.sql'] })
      assert.deepEqual(await read(), [{ value: 'blue', migrated: true }])
      assert.deepEqual(await (await fetch(worker.origin + '/test/accepted')).json(), [{ value: 'blue', targeted: 'targeted' }])
      const legacy = async () => await (await fetch(worker.origin + '/test/legacy')).json()
      assert.deepEqual(await legacy(), [{ removed_in: 'candidate' }])
      assert.equal((await migrate()).status, 200)
      assert.deepEqual(await legacy(), [{ removed_in: 'candidate' }])
      assert.equal((await migrate('next-release')).status, 200)
      assert.deepEqual(await legacy(), [])
    } finally { await worker.stop() }
    const restored = await startWorker(new URL('file://' + tmp + '/wrangler.json'), tmp + '/archive-state')
    try {
      const headers = { 'x-pronto-flag-release': 'archive-upgrade', authorization: 'Bearer test-import' }
      await load(tmp + '/carried', (route, init) => fetch(restored.origin + '/import/' + route, { ...init, headers }), { log: () => {} })
      assert.deepEqual(await (await fetch(restored.origin + '/test/value')).json(), [{ value: 'red', migrated: true }])
      assert.deepEqual(await (await fetch(restored.origin + '/test/accepted')).json(), [{ value: 'red', targeted: 'targeted' }])
    } finally { await restored.stop() }
    await seed(tmp + '/before-flags')
    const initial = await PGlite.create({ dataDir: tmp + '/before-flags' })
    try { await recordScripts(initial, []) } finally { await initial.close() }
    const fresh = await startWorker(new URL('file://' + tmp + '/wrangler.json'), tmp + '/fresh-state')
    try {
      const headers = { 'x-pronto-flag-release': 'first', authorization: 'Bearer test-import', 'content-type': 'application/json' }
      await load(tmp + '/before-flags', (route, init) => fetch(fresh.origin + '/import/' + route, { ...init, headers }), { log: () => {} })
      const shape = await fetch(fresh.origin + '/auth/shape', { method: 'POST', headers, body: '{}' })
      assert.equal(shape.status, 503)
      assert.match(await shape.text(), /flags are being seeded/)
      assert.equal((await fetch(fresh.origin + '/crud/board')).status, 503)
      const seeded = await migrateKeptDirectory(() => fetch(fresh.origin + '/import/migrate', {
        method: 'POST', headers, body: JSON.stringify([{ name: 'new.sql', sql: "CREATE TABLE accepted AS SELECT pronto_flags.value('banner') AS value" }]),
      }), () => new Promise(resolve => setTimeout(resolve, 200)), console.error)
      assert.equal(seeded.status, 200, seeded.answer)
      assert.deepEqual(await (await fetch(fresh.origin + '/test/value')).json(), [{ value: 'blue', migrated: true }])
    } finally { await fresh.stop() }
  } finally { await Deno.remove(tmp, { recursive: true }) }
})
