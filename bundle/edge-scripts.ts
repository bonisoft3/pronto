// The scripts a release's database is built from, in the order it applies
// them, and what carries a directory the object kept or an archive forward:
// mecha's tenancy step, the shell's migrations with the effect steps where
// their names sort and mecha's schedule table before its seed, then the
// cluster's pgroll set. A kept directory applies the ones its ledger lacks in
// this same order (pglite-workerd's applyScripts), files before pgroll
// whatever their names, because that is the order a fresh directory ran them
// in and the only order under which a script valid on one is valid on the
// other (docs/schema-change-admission.md). pgdata.ts builds and carries the
// edge's directory from them and bundle.ts the page's database; edge.ts
// writes them as migrations.json; one list, so the names a directory records
// are the names a publish sends.
import * as path from 'node:path'
import { migrationSql } from '../migration-sql.ts'
import { pathToFileURL } from 'node:url'

export interface Script { name: string; sql: string | null }
export interface ReleaseScripts {
  /** The files, each to be applied through the browser tier's fence. */
  files: { name: string; sql: string }[]
  flagStore?: string
  flagStep?: string
  pgroll: Script[]
  /** Both, in the order a directory applies them: what it records, and what a carry is handed. */
  scripts: Script[]
}

export const FLAGS_SCRIPT = '009_flags.sql'
const SCHEDULE_SEED = '801_schedule_seed.sql'

const scripts = (mecha: string) => import(String(pathToFileURL(path.join(mecha, 'packages/pglite-workerd/scripts.ts')))) as Promise<{
  pgrollScripts: (set: unknown) => Script[]
  AIRLOCK_SCRIPT: string
  GRAPHILE_SCRIPT: string
  JOB_KEY_SCRIPT: string
  SCHEDULE_SCRIPT: string
  TENANCY_SCRIPT: string
}>

export async function hasEffects(app: string): Promise<boolean> {
  try {
    const { effects } = JSON.parse(await Deno.readTextFile(path.join(app, '.pronto/airlock/effects.json'))) as { effects?: Record<string, unknown> }
    return effects !== undefined && Object.keys(effects).length > 0
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return false
    throw e
  }
}

/** Where the program places the effect and flag steps (.pronto/cluster.json);
 * a program that places none runs them at their default names. */
export interface Steps { graphile?: string; airlock?: string; jobKey?: string; flags?: string; note?: string }

export async function releaseFiles(app: string, mecha: string, migrations: string[], steps: Steps = {}): Promise<ReleaseScripts['files']> {
  const { AIRLOCK_SCRIPT, GRAPHILE_SCRIPT, JOB_KEY_SCRIPT, SCHEDULE_SCRIPT, TENANCY_SCRIPT } = await scripts(mecha)
  const effects = await hasEffects(app)
  const names = new Set<string>()
  for (const migration of migrations) {
    const name = path.basename(migration)
    if (names.has(name)) throw new Error(`duplicate migration ${name}`)
    names.add(name)
  }
  const tenancy = migrations.find((migration) => path.basename(migration) === TENANCY_SCRIPT)
  const files: { name: string; read: () => Promise<string> }[] = [
    { name: TENANCY_SCRIPT, read: () => Deno.readTextFile(tenancy ? path.join(app, tenancy) : path.join(mecha, 'services/database/rls/rls.sql')) },
  ]
  // Each effect step goes where its name sorts among the app's, as initdb runs them.
  const framework = effects
    ? [
      { name: steps.graphile ?? GRAPHILE_SCRIPT, read: () => Deno.readTextFile(path.join(mecha, 'services/durex/graphile.sql')) },
      {
        name: steps.airlock ?? AIRLOCK_SCRIPT,
        read: async () =>
          `${await Deno.readTextFile(path.join(mecha, 'services/ticker/schedule.sql'))}\n${await Deno.readTextFile(path.join(mecha, 'services/airlock/airlock.sql'))}`,
      },
      { name: steps.jobKey ?? JOB_KEY_SCRIPT, read: () => Deno.readTextFile(path.join(mecha, 'services/airlock/job_key.sql')) },
    ]
    : []
  for (const m of [...migrations].sort((a, b) => path.basename(a) < path.basename(b) ? -1 : path.basename(a) > path.basename(b) ? 1 : 0)) {
    const name = path.basename(m)
    if (name === TENANCY_SCRIPT) continue
    while (framework.length > 0 && name > framework[0].name) files.push(framework.shift()!)
    if (name === SCHEDULE_SEED) files.push({ name: SCHEDULE_SCRIPT, read: () => Deno.readTextFile(path.join(mecha, 'services/ticker/schedule.sql')) })
    files.push({ name, read: () => Deno.readTextFile(path.join(app, m)) })
  }
  files.push(...framework)
  return await Promise.all(files.map(async ({ name, read }) => ({ name, sql: await read() })))
}

export async function releaseScripts(app: string, mecha: string, migrations: string[], pgroll: Record<string, { operations: Record<string, unknown>[] }>, steps: Steps = {}, hasFlags = false): Promise<ReleaseScripts> {
  const files = await releaseFiles(app, mecha, migrations, steps)
  const set = (await scripts(mecha)).pgrollScripts(pgroll)
  if (!hasFlags) return { files, pgroll: set, scripts: [...files, ...set] }
  const store = await Deno.readTextFile(new URL('../flags/store.sql', import.meta.url))
  const { browserTier } = await import(String(pathToFileURL(path.join(mecha, 'packages/mecha-browser/fence.ts'))))
  const flagStep = steps.flags ?? FLAGS_SCRIPT
  const bootstrap = files.find(f => f.name === flagStep)
  // Only the compiler's bootstrap moves outside the immutable ledger. Every retained
  // directory reconciles that same store before applying its pending migrations.
  const generated = [`.pronto/database/migrations/${flagStep}`, `services/database/migrations/${flagStep}`]
  if (!generated.some(file => migrations.includes(file)) || !bootstrap ||
      browserTier(bootstrap.sql) !== migrationSql(`-- tier: any\n${store}\n`)) {
    throw new Error(`${flagStep} differs from the generated flag store: regenerate the app`)
  }
  return { files, flagStore: store, flagStep, pgroll: set, scripts: [...files.filter(f => f !== bootstrap), ...set] }
}

/** The drain table the emitter writes into an app's .pronto/cluster.json,
 * which the page's and the edge's clusters call. A file without one was
 * generated by an earlier pronto. */
export async function clusterDrains(clusterJson: string): Promise<unknown[]> {
  const { drains } = JSON.parse(await Deno.readTextFile(clusterJson)) as { drains?: unknown[] }
  if (drains === undefined) throw new Error(`${clusterJson} lists no drains: generate the app with this pronto`)
  return drains
}

/** The effect steps the emitter writes into an app's .pronto/cluster.json. A
 * placement without the job key's step was generated by an earlier pronto;
 * defaulting it would name the step as no container of the app does. */
export async function clusterSteps(clusterJson: string): Promise<Steps> {
  const { steps } = JSON.parse(await Deno.readTextFile(clusterJson)) as { steps?: Steps }
  if (steps !== undefined && steps.jobKey === undefined) throw new Error(`${clusterJson} places the effect steps without the job key's: generate the app with this pronto`)
  return steps ?? {}
}

/** What the program refuses to the edge release, from the app's facts: what
 * it refuses to every release (pronto's #conversionPlan). */
export async function clusterRefusals(clusterJson: string): Promise<string[]> {
  const { releaseRefusals } = JSON.parse(await Deno.readTextFile(clusterJson)) as { releaseRefusals?: string[] }
  return releaseRefusals ?? []
}

// Conditional comprehensions select optional program subtrees without forming a
// `*x | fallback` disjunction, which CUE's evaluator resolves to the unmarked
// empty struct when `x` carries pattern constraints and nested field defaults
// (as `code.state.mecha.reducers` does).
const optionalCue = (expr: string, fallback: string) =>
  `{if ${expr} != _|_ {v: ${expr}}, if ${expr} == _|_ {v: ${fallback}}}.v`

export const EDGE_CAPABILITIES_CUE = `{assets: ${optionalCue('code.capabilities.seedAssets', 'null')}, seedBlobs: ${optionalCue('code.capabilities.seedBlobs', 'null')}, blobs: ${optionalCue('code.capabilities.blobs', 'false')}, images: ${optionalCue('code.capabilities.edgeImages', 'null')}, signIn: ${optionalCue('cluster.capabilities.signIn', '{}')}, admin: ${optionalCue('cluster.capabilities.admin', 'null')}, recovery: ${optionalCue('cluster.capabilities.recovery', 'null')}, events: code.meta.events != _|_}`

export const EDGE_STATE_CUE = `{reducers: code.state.mecha.reducers, functions: ${optionalCue('code.state.functions', '{}')}, crons: [for n, s in code.state.schedules if !s.suspend {n}]}`
