import assert from 'node:assert/strict'
import { PGlite } from 'npm:@electric-sql/pglite@0.5.17'
import { pageDefaults, pageFlagSql } from './pages-flags.ts'

Deno.test('a Pages reader gets only the selected public defaults for its deployment, including in SQL', async () => {
  const flags = {
    banner: { metadata: { flagSetId: 'client' }, variants: { release: { text: "it's ready" }, alternate: 'unused canary' }, targeting: { if: [true, 'alternate', 'release'] } },
    private: { variants: { secret: 'private canary' } },
  }
  const section = { target: 'pages', flags: { banner: 'release', private: 'secret' } }
  const deployments = { production: section, preview: { ...section, flags: { ...section.flags, banner: 'alternate' } } }
  const defaults = pageDefaults(flags, deployments, 'production')
  assert.deepEqual(pageDefaults(flags, deployments, 'preview'), { values: { banner: 'unused canary' }, variants: { banner: 'alternate' } })
  assert.deepEqual(defaults, { values: { banner: { text: "it's ready" } }, variants: { banner: 'release' } })
  assert.throws(() => pageDefaults(flags, { production: section }, 'pages'), /no flag defaults/)
  const db = await PGlite.create()
  try {
    await db.exec(pageFlagSql(defaults.values))
    assert.deepEqual((await db.query("SELECT pronto_flags.value('banner') AS value")).rows, [{ value: { text: "it's ready" } }])
    await assert.rejects(db.query("SELECT pronto_flags.value('private')"), /FLAG_NOT_FOUND/)
    assert.deepEqual((await db.query("SELECT to_regclass('pronto_flags.definitions') AS overrides, to_regclass('public.pronto_client_flags') AS sync")).rows, [{ overrides: null, sync: null }])
  } finally { await db.close() }
})
