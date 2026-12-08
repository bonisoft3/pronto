import assert from 'node:assert/strict'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { clusterRefusals, clusterSteps, EDGE_CAPABILITIES_CUE, EDGE_STATE_CUE, releaseFiles, releaseScripts } from './edge-scripts.ts'
import { cue, emitFiles, paymentProgram } from '../effects-fixtures.ts'
import { browserTier } from '../../../libraries/mecha/packages/mecha-browser/fence.ts'

const mecha = fileURLToPath(new URL('../../../libraries/mecha/', import.meta.url))

Deno.test('release files select the explicit tenancy baseline exactly once', async () => {
  const app = await Deno.makeTempDir()
  try {
    const dir = path.join(app, '.pronto/database/migrations')
    await Deno.mkdir(dir, { recursive: true })
    const script = '-- previously applied floor\nSELECT 42;\n'
    const baseline = '.pronto/database/migrations/003_rls.sql'
    await Deno.writeTextFile(path.join(app, baseline), script)
    await Deno.writeTextFile(path.join(dir, '010_machines.sql'), 'SELECT 10;\n')
    await Deno.writeTextFile(path.join(dir, '016_mecha_actors.sql'), 'SELECT 16;\n')
    const ordinary = await releaseFiles(app, mecha, ['.pronto/database/migrations/010_machines.sql'])
    assert.equal(ordinary[0].name, '003_rls.sql')
    assert.equal(ordinary[0].sql, await Deno.readTextFile(path.join(mecha, 'services/database/rls/rls.sql')))
    const explicit = await releaseFiles(app, mecha, ['.pronto/database/migrations/016_mecha_actors.sql', '.pronto/database/migrations/010_machines.sql', baseline])
    assert.deepEqual(explicit.map((file) => file.name), ['003_rls.sql', '010_machines.sql', '016_mecha_actors.sql'])
    assert.equal(explicit[0].sql, script)
    await assert.rejects(() => releaseFiles(app, mecha, [baseline, baseline]), /duplicate migration 003_rls.sql/)
    await assert.rejects(() => releaseFiles(app, mecha, ['.pronto/database/migrations/010_machines.sql', '.pronto/database/migrations/010_machines.sql']), /duplicate migration 010_machines.sql/)
    await Deno.remove(path.join(app, baseline))
    await assert.rejects(() => releaseFiles(app, mecha, [baseline]), Deno.errors.NotFound)
  } finally {
    await Deno.remove(app, { recursive: true })
  }
})

Deno.test('selected baselines keep their ledger digests across a forward release', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const { applyScripts, ChangedScript, recordScripts } = await import('../../../libraries/mecha/packages/pglite-workerd/scripts.ts')
  const app = await Deno.makeTempDir()
  const db = await PGlite.create()
  try {
    const dir = path.join(app, '.pronto/database/migrations')
    await Deno.mkdir(dir, { recursive: true })
    const scripts = [
      ['003_rls.sql', 'CREATE TABLE floor_row (id int);\n'],
      ['010_machines.sql', 'CREATE TABLE machine_row (id int);\n'],
      ['019_cortex.sql', 'CREATE TABLE cortex_row (id int);\n'],
    ] as const
    for (const [name, sql] of scripts) await Deno.writeTextFile(path.join(dir, name), sql)
    const paths = scripts.map(([name]) => `.pronto/database/migrations/${name}`)
    const original = await releaseFiles(app, mecha, paths)
    for (const file of original) await db.exec(file.sql)
    await recordScripts(db, original)
    await Deno.writeTextFile(path.join(dir, '020_forward.sql'), 'CREATE TABLE forward_row (id int);\n')
    const release = await releaseFiles(app, mecha, [...paths, '.pronto/database/migrations/020_forward.sql'])
    assert.deepEqual(await applyScripts(db, release, () => {}), ['020_forward.sql'])
    await Deno.writeTextFile(path.join(dir, '010_machines.sql'), 'CREATE TABLE changed_row (id int);\n')
    await Deno.writeTextFile(path.join(dir, '021_later.sql'), 'CREATE TABLE later_row (id int);\n')
    const changed = await releaseFiles(app, mecha, [...paths, '.pronto/database/migrations/020_forward.sql', '.pronto/database/migrations/021_later.sql'])
    await assert.rejects(() => applyScripts(db, changed, () => {}), (error: Error) => error instanceof ChangedScript && error.message.includes('010_machines.sql'))
    const result = await db.query<{ name: string | null }>("SELECT to_regclass('public.later_row')::text AS name")
    assert.equal(result.rows[0].name, null)
  } finally {
    await db.close()
    await Deno.remove(app, { recursive: true })
  }
})

// The page and the edge run the effect steps where initdb does: at mecha's
// names by default, at the program's when it places them.
Deno.test('release files place the effect steps where their names sort', async () => {
  const app = await Deno.makeTempDir()
  try {
    const dir = path.join(app, '.pronto/database/migrations')
    await Deno.mkdir(path.join(app, '.pronto/airlock'), { recursive: true })
    await Deno.writeTextFile(path.join(app, '.pronto/airlock/effects.json'), JSON.stringify({ effects: { charge: {} } }))
    await Deno.mkdir(dir, { recursive: true })
    const names = ['010_game_days.sql', '011_comment_writes.sql', '062_machines.sql', '900_seed.sql']
    for (const name of names) await Deno.writeTextFile(path.join(dir, name), 'SELECT 1;\n')
    const paths = names.map((name) => `.pronto/database/migrations/${name}`)
    const order = async (steps = {}) => (await releaseFiles(app, mecha, paths, steps)).map((file) => file.name)
    assert.deepEqual(await order(), ['003_rls.sql', '010_game_days.sql', '011_comment_writes.sql', '011_graphile_worker.sql', '012_airlock.sql', '013_airlock_job_key.sql', '062_machines.sql', '900_seed.sql'])
    assert.deepEqual(await order({ graphile: '060_graphile_worker.sql', airlock: '061_airlock.sql', jobKey: '063_airlock_job_key.sql' }), ['003_rls.sql', '010_game_days.sql', '011_comment_writes.sql', '060_graphile_worker.sql', '061_airlock.sql', '062_machines.sql', '063_airlock_job_key.sql', '900_seed.sql'])
  } finally {
    await Deno.remove(app, { recursive: true })
  }
})

// A page or edge directory built from a program that places the effect steps
// runs them where their names sort, and its invoking state claims and enqueues.
Deno.test('placed effect steps build a page database that claims and enqueues', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const files = await emitFiles(paymentProgram() + '\napp: state: steps: {machines: "062", graphile: "060", airlock: "061", jobKey: "063", note: "no payment row is written below 060"}\n')
  const steps = (files['.pronto/cluster.json'] as unknown as { data: { steps: { graphile: string; airlock: string; jobKey: string } } }).data.steps
  const app = await Deno.makeTempDir()
  const db = await PGlite.create()
  try {
    const dir = path.join(app, '.pronto/database/migrations')
    await Deno.mkdir(path.join(app, '.pronto/airlock'), { recursive: true })
    await Deno.mkdir(dir, { recursive: true })
    await Deno.writeTextFile(path.join(app, '.pronto/airlock/effects.json'), JSON.stringify((files['.pronto/airlock/effects.json'] as unknown as { data: unknown }).data))
    await Deno.writeTextFile(path.join(dir, '005_payment.sql'), 'CREATE TABLE payment (id uuid PRIMARY KEY, status text NOT NULL, total numeric(12,2) NOT NULL, failure text);\n')
    await Deno.writeTextFile(path.join(dir, '062_machines.sql'), files['.pronto/database/migrations/062_machines.sql'].text)
    const release = await releaseFiles(app, mecha, ['.pronto/database/migrations/005_payment.sql', '.pronto/database/migrations/062_machines.sql'], steps)
    assert.deepEqual(release.map((f) => f.name), ['003_rls.sql', '005_payment.sql', '060_graphile_worker.sql', '061_airlock.sql', '062_machines.sql', '063_airlock_job_key.sql'])
    await db.exec('CREATE ROLE anon; CREATE ROLE app_user; CREATE ROLE electric; CREATE ROLE service;')
    for (const file of release) await db.exec(browserTier(file.sql))
    const id = '00000000-0000-0000-0000-000000000001'
    await db.exec(`INSERT INTO payment VALUES ('${id}', 'pending', 12.50, NULL); UPDATE payment SET status = 'charging' WHERE id = '${id}';`)
    const counts = await db.query<{ n: string }>('SELECT (SELECT count(*) FROM airlock.external_effect_ledger) || \',\' || (SELECT count(*) FROM graphile_worker.jobs) AS n')
    assert.equal(counts.rows[0].n, '1,1')
  } finally {
    await db.close()
    await Deno.remove(app, { recursive: true })
  }
})

// A carried directory applies what its ledger lacks in this order, so a step
// placed at 060 runs before a pgroll migration named 052, and the reducer
// actors at 063 before the migration named 20261108_seat whose table they
// drive fails as it does on a fresh directory, which runs them in this order.
Deno.test('release scripts are the files then the pgroll set, whatever their names sort as, and a carry applies the lacking ones in that order', async () => {
  const { PGlite } = await import('@electric-sql/pglite')
  const { applyScripts, recordScripts } = await import('../../../libraries/mecha/packages/pglite-workerd/scripts.ts')
  const app = await Deno.makeTempDir()
  const db = await PGlite.create()
  try {
    const dir = path.join(app, '.pronto/database/migrations')
    await Deno.mkdir(dir, { recursive: true })
    await Deno.writeTextFile(path.join(dir, '005_create_tables.sql'), 'CREATE TABLE IF NOT EXISTS seat (id int PRIMARY KEY);\n')
    const migrations = ['.pronto/database/migrations/005_create_tables.sql', '.pronto/database/migrations/063_mecha_actors.sql']
    // A directory built before the program declared effects, reducers and the two migrations.
    const built = await releaseScripts(app, mecha, migrations.slice(0, 1), {}, {})
    await db.exec('CREATE ROLE anon; CREATE ROLE app_user; CREATE ROLE electric; CREATE ROLE service;')
    for (const file of built.scripts) await db.exec(browserTier(file.sql!))
    await recordScripts(db, built.scripts)
    await Deno.mkdir(path.join(app, '.pronto/airlock'), { recursive: true })
    await Deno.writeTextFile(path.join(app, '.pronto/airlock/effects.json'), JSON.stringify({ effects: { charge: {} } }))
    await Deno.writeTextFile(path.join(dir, '063_mecha_actors.sql'), 'CREATE SCHEMA IF NOT EXISTS hybrid_seat;\nCREATE OR REPLACE FUNCTION hybrid_seat.sealed() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;\nCREATE OR REPLACE TRIGGER seat_sealed BEFORE INSERT ON seat FOR EACH ROW EXECUTE FUNCTION hybrid_seat.sealed();\n')
    const steps = { graphile: '060_graphile_worker.sql', airlock: '061_airlock.sql', jobKey: '062_airlock_job_key.sql' }
    const pgroll = {
      '20261108_seat': { operations: [{ sql: { up: 'CREATE TABLE IF NOT EXISTS seat (id int PRIMARY KEY)' } }] },
      '052_jobs': { operations: [{ sql: { up: 'CREATE VIEW jobs AS SELECT count(*) FROM graphile_worker.jobs' } }] },
    }
    const release = await releaseScripts(app, mecha, migrations, pgroll, steps)
    assert.deepEqual(release.scripts.map((s) => s.name), ['003_rls.sql', '005_create_tables.sql', '060_graphile_worker.sql', '061_airlock.sql', '062_airlock_job_key.sql', '063_mecha_actors.sql', '052_jobs', '20261108_seat'])
    assert.deepEqual(release.scripts, [...release.files, ...release.pgroll])
    assert.deepEqual(await applyScripts(db, release.scripts, () => {}), ['060_graphile_worker.sql', '061_airlock.sql', '062_airlock_job_key.sql', '063_mecha_actors.sql', '052_jobs', '20261108_seat'])
    assert.equal((await db.query<{ n: string }>('SELECT count::text AS n FROM jobs')).rows[0].n, '0')
    assert.deepEqual(await applyScripts(db, release.scripts, () => {}), [])
  } finally {
    await db.close()
    await Deno.remove(app, { recursive: true })
  }
})

Deno.test('a placement written before the job key step is refused, not defaulted', async () => {
  const dir = await Deno.makeTempDir()
  try {
    const file = path.join(dir, 'cluster.json')
    await Deno.writeTextFile(file, JSON.stringify({ steps: { graphile: '060_graphile_worker.sql', airlock: '061_airlock.sql', note: 'n' } }))
    await assert.rejects(() => clusterSteps(file), /generate the app with this pronto/)
    await Deno.writeTextFile(file, JSON.stringify({ steps: { graphile: '060_graphile_worker.sql', airlock: '061_airlock.sql', jobKey: '064_airlock_job_key.sql', flags: '020_flags.sql', note: 'n' } }))
    const loaded = await clusterSteps(file)
    assert.equal(loaded.jobKey, '064_airlock_job_key.sql')
    assert.equal(loaded.flags, '020_flags.sql')
    await Deno.writeTextFile(file, JSON.stringify({}))
    assert.deepEqual(await clusterSteps(file), {})
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
})

Deno.test('placed flags move outside the immutable ledger at their placed digits', async () => {
  const { migrationSql } = await import('../migration-sql.ts')
  const app = await Deno.makeTempDir()
  try {
    const store = await Deno.readTextFile(new URL('../flags/store.sql', import.meta.url))
    const flagPath = '.pronto/database/migrations/020_flags.sql'
    await Deno.mkdir(path.join(app, '.pronto/database/migrations'), { recursive: true })
    await Deno.writeTextFile(path.join(app, '001_roles.sql'), 'CREATE ROLE anon;\n')
    await Deno.writeTextFile(path.join(app, flagPath), migrationSql(`-- tier: any\n${store}\n-- tier: container\nALTER TABLE public.pronto_client_flags REPLICA IDENTITY FULL;\n-- tier: any\n`))
    const steps = { graphile: '060_graphile_worker.sql', airlock: '061_airlock.sql', jobKey: '062_airlock_job_key.sql', flags: '020_flags.sql', note: 'n' }
    const release = await releaseScripts(app, mecha, ['001_roles.sql', flagPath], {}, steps, true)
    assert.equal(release.flagStep, '020_flags.sql')
    assert.deepEqual(release.scripts.map((s) => s.name), ['003_rls.sql', '001_roles.sql'])
  } finally {
    await Deno.remove(app, { recursive: true })
  }
})

// Regression: `*code.state.mecha.reducers | {}` collapsed to `{}` under CUE
// v0.18 because `reducers` carries a pattern constraint and nested defaults on
// `#Reducer`, stripping `src/machines.js` from edge releases (`pgl_step: no machine`).
Deno.test('edge CUE queries preserve mecha reducers, functions, and optional capabilities without default disjunctions', async () => {
  const base = paymentProgram() + '\ncode: app\ncluster: _cluster\n'
  const emptyState = await cue(['export', '-', '-e', EDGE_STATE_CUE, '--out', 'json'], base)
  assert.equal(emptyState.success, true, emptyState.stderr)
  assert.deepEqual(JSON.parse(emptyState.stdout), { reducers: {}, functions: {}, crons: [] })

  const emptyCaps = await cue(['export', '-', '-e', EDGE_CAPABILITIES_CUE, '--out', 'json'], base)
  assert.equal(emptyCaps.success, true, emptyCaps.stderr)
  assert.deepEqual(JSON.parse(emptyCaps.stdout), { assets: null, seedBlobs: null, blobs: false, images: null, signIn: {}, admin: null, recovery: null, events: false })
  const evented = await cue(['export', '-', '-e', EDGE_CAPABILITIES_CUE, '--out', 'json'], base + 'app: meta: events: {}\napp: capabilities: auth: {required: false, service: "/auth"}\n')
  assert.equal(evented.success, true, evented.stderr)
  assert.equal(JSON.parse(evented.stdout).events, true)

  const populated = base + `
app: state: mecha: reducers: presence: {
  rules: "machines/presence.js"
  machine: {
    config: {initial: "ready", states: ready: {}}
    setup: {
      version: 1
      types: {
        context: {type: "object", fields: {}}
        view: {type: "object", fields: {}}
        events: {}
      }
    }
  }
}
app: state: functions: normalize: {rules: "functions/normalize.js", fuel: 1000, note: "normalize payload"}
`
  const fullState = await cue(['export', '-', '-e', EDGE_STATE_CUE, '--out', 'json'], populated)
  assert.equal(fullState.success, true, fullState.stderr)
  const parsedState = JSON.parse(fullState.stdout) as { reducers: Record<string, { reducer: { name: string; version: number; fuel: number } }>; functions: Record<string, unknown> }
  assert.deepEqual(Object.keys(parsedState.reducers), ['presence'])
  assert.equal(parsedState.reducers.presence.reducer.name, 'presence')
  assert.equal(typeof parsedState.reducers.presence.reducer.fuel, 'number')
  assert.deepEqual(Object.keys(parsedState.functions), ['normalize'])
})

Deno.test('the refusals a release carries are the facts\' own, none where they name none', async () => {
  const dir = await Deno.makeTempDir()
  try {
    const file = path.join(dir, 'cluster.json')
    await Deno.writeTextFile(file, JSON.stringify({ server: true }))
    assert.deepEqual(await clusterRefusals(file), [])
    await Deno.writeTextFile(file, JSON.stringify({ server: true, releaseRefusals: ['x is "0"'] }))
    assert.deepEqual(await clusterRefusals(file), ['x is "0"'])
  } finally {
    await Deno.remove(dir, { recursive: true })
  }
})
