// What a browser-tier cluster boots with, wherever it is hosted: the
// migrations and RLS the edge's data directory is built from, the derived rows
// after them, the drains it calls, and where its PGlite assets sit in the
// pinned packages. The page carries them in its document (bundle.ts); a deno
// release beside its server (deno.ts).
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { seedBlobInliner } from './edge-blobs.ts'
import { clusterDrains, clusterSteps, FLAGS_SCRIPT, releaseFiles } from './edge-scripts.ts'
import { ASSET_FILES, type DatabaseAssets } from './database-assets.ts'

export interface ClusterPayload {
  sql: string[]
  tables: string[]
  drains: Awaited<ReturnType<typeof clusterDrains>>
  clock: 'ticker' | 'disabled'
}

export const clusterPins = (mecha: string) => path.join(mecha, 'packages/mecha-browser/cluster.deno.json')
export const clusterLock = (mecha: string) => path.join(mecha, 'packages/mecha-browser/deno.lock')
export const pins = (file: string) => (JSON.parse(Deno.readTextFileSync(file)) as { imports: Record<string, string> }).imports

// The publisher loads Airlock's HPKE dependencies. Adding them to the page
// or Deno server import map would invalidate both of Mecha's frozen locks.
export const bundlePins = (file: string) =>
  Object.fromEntries(Object.entries(pins(file)).filter(([name]) => !name.startsWith('@hpke/')))

export async function clusterPayload(
  app: string,
  mecha: string,
  shell: { migrations: string[]; tables: string[]; seedBlobs?: { dir: string } },
  opts: { derived?: string; clock: 'ticker' | 'disabled'; flagSql?: string },
): Promise<ClusterPayload> {
  // The scripts the edge's data directory is built from, so this database is
  // the same: mecha's schedule table before the seed among them.
  const placed = await clusterSteps(path.join(app, '.pronto/cluster.json'))
  const scripts = await releaseFiles(app, mecha, shell.migrations, placed)
  const flagStep = placed.flags ?? FLAGS_SCRIPT
  const steps = [...scripts.map((f) => f.name), ...(opts.derived ? [opts.derived] : [])]
  // No blob storage stands behind this cluster, so a seed object's URL is its bytes.
  const seedInlined = shell.seedBlobs && scripts.length > 0 ? await seedBlobInliner(path.join(app, shell.seedBlobs.dir)) : (text: string) => text
  const sql = [...scripts.map((f) => opts.flagSql && f.name === flagStep ? opts.flagSql : f.sql), ...(opts.derived ? [await Deno.readTextFile(path.resolve(opts.derived))] : [])].map(seedInlined)
  // A publication and a replica identity are a WAL reader's, which this tier
  // has none of: the cluster skips them by the fence the emitter and an author
  // write, read here by the cluster's own grammar, so one outside a fence is refused.
  const { browserTier } = (await import(String(pathToFileURL(path.join(mecha, 'packages/mecha-browser/fence.ts'))))) as { browserTier: (sql: string) => string }
  for (const [i, text] of sql.entries()) {
    if (/\bPUBLICATION\b|REPLICA IDENTITY/.test(browserTier(text))) throw new Error(`${steps[i]} names a publication or a replica identity outside a container-tier fence`)
  }
  return { sql, tables: shell.tables, drains: await clusterDrains(path.join(app, '.pronto/cluster.json')), clock: opts.clock }
}

/** Each PGlite asset's path in Deno's npm cache, at the versions the module's
 * own map resolves, so the assets are those of the PGlite it bundles. */
export function assetPaths(imports: Record<string, string>): Record<keyof DatabaseAssets, string> {
  const pinned = (name: string) => {
    const m = /^npm:(@electric-sql\/[^@]+)@(.+)$/.exec(imports[name] ?? '')
    if (!m) throw new Error(`the module's map pins no ${name}`)
    return m
  }
  const info = new Deno.Command(Deno.execPath(), { args: ['info', '--json'], stdout: 'piped' }).outputSync()
  if (!info.success) throw new Error('deno info failed')
  const denoDir = (JSON.parse(new TextDecoder().decode(info.stdout)) as { denoDir: string }).denoDir
  const dist = (name: string) => {
    const [, pkg, version] = pinned(name)
    return path.join(denoDir, 'npm/registry.npmjs.org', pkg, version, 'dist')
  }
  const pglite = dist('@electric-sql/pglite')
  return {
    wasm: path.join(pglite, ASSET_FILES.wasm.file),
    data: path.join(pglite, ASSET_FILES.data.file),
    initdb: path.join(pglite, ASSET_FILES.initdb.file),
    icu: path.join(dist('@electric-sql/pglite-icu-full'), ASSET_FILES.icu.file),
    ivm: path.join(dist('@electric-sql/pglite-pg_ivm'), ASSET_FILES.ivm.file),
    unaccent: path.join(pglite, ASSET_FILES.unaccent.file),
  }
}
