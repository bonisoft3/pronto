// `sayt rill@cloudflare`: Rill over the events an edge release lands in Basin,
// for an operator. Rill reads DuckLake and no Iceberg REST catalog, so the
// DuckDB CLI the app pins copies Basin's `lake.events` into a DuckLake on this
// machine, its catalog a DuckDB file and its data Parquet under
// .pronto/development (git-ignored), and the app's rill image (mecha's rill
// target) runs over that copy as compose's runs over the writer's lake:
// attached READ_ONLY, published on loopback alone.
//
// Nothing here writes to Cloudflare: the token reads the catalog and the
// events bucket alone, the Iceberg catalog is attached READ_ONLY, and every
// write lands in the local copy, which a run replaces only once its copy is
// whole. Rows are copied, not metadata:
// iceberg_to_ducklake refuses a DuckLake 1.0 catalog and would leave the files
// on R2, where Rill holds no key.
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse } from '@std/yaml'
import { streamSchema } from './edge-events.ts'

/** Where Basin's catalog for a Worker's events lives (edge-events.ts names the bucket). */
export function basinCatalog(account: string, bucket: string): { endpoint: string; warehouse: string } {
  return { endpoint: `https://catalog.cloudflarestorage.com/${account}/${bucket}`, warehouse: `${account}_${bucket}` }
}

const literal = (text: string) => `'${text.replaceAll("'", "''")}'`

/** Extensions are installed beside the copy, at the CLI's version and signed,
 * then loaded by name with autoloading off. */
const EXTENSIONS = ['httpfs', 'avro', 'iceberg', 'ducklake']

/** The copy as one DuckDB script: Basin's table read through Iceberg REST,
 * written into a fresh local DuckLake whose `events` is the writer's
 * (EVENTS_COLUMNS), every row flushed to Parquet, the catalog checkpointed by
 * the DETACH so Rill opens a file without a WAL. */
export function copySql(o: { endpoint: string; warehouse: string; token: string; extensions: string; catalog: string; data: string; columns: string }): string {
  return [
    `SET extension_directory = ${literal(o.extensions)};`,
    'SET autoinstall_known_extensions = false;',
    'SET autoload_known_extensions = false;',
    ...EXTENSIONS.map((e) => `INSTALL ${e};`),
    ...EXTENSIONS.map((e) => `LOAD ${e};`),
    `CREATE TEMPORARY SECRET basin (TYPE ICEBERG, TOKEN ${literal(o.token)});`,
    `ATTACH ${literal(o.warehouse)} AS basin (TYPE ICEBERG, ENDPOINT ${literal(o.endpoint)}, SECRET basin, READ_ONLY);`,
    `ATTACH ${literal(`ducklake:${o.catalog}`)} AS lake (DATA_PATH ${literal(`${o.data}/`)}, DATA_INLINING_ROW_LIMIT 0);`,
    `CREATE TABLE lake.events (${o.columns});`,
    `INSERT INTO lake.events SELECT ${streamSchema(o.columns).fields.map((f) => `"${f.name}"`).join(', ')} FROM basin.lake.events;`,
    "SELECT 'events ' || count(*) FROM lake.events;",
    'DETACH lake;',
    '',
  ].join('\n')
}

/** The rill service bayt wrote for the app's cluster (.bayt/compose.rill.yaml). */
export type RillService = { service: string; context: string; dockerfile: string; target: string; platform: string; syntax: string }

export function rillService(app: string, composeYaml: string): RillService {
  const { services } = parse(composeYaml) as { services: Record<string, { build?: { context: string; dockerfile: string; target: string; args?: Record<string, string> }; platform?: string }> }
  const found = Object.entries(services).filter(([, s]) => s.build?.target === 'rill')
  if (found.length !== 1) throw new Error(`.bayt/compose.rill.yaml holds ${found.length} services built from the rill target, not one`)
  const [[service, s]] = found
  const build = s.build!
  const syntax = build.args?.BUILDKIT_SYNTAX
  if (!syntax) throw new Error(`${service} pins no BUILDKIT_SYNTAX`)
  if (!s.platform) throw new Error(`${service} names no platform`)
  const context = path.resolve(app, '.bayt', build.context)
  return { service, context, dockerfile: path.resolve(context, build.dockerfile), target: build.target, platform: s.platform, syntax }
}

async function run(cmd: string, args: string[], { stdin, secret }: { stdin?: string; secret?: string } = {}): Promise<string> {
  const child = new Deno.Command(cmd, { args, stdin: stdin === undefined ? 'null' : 'piped', stdout: 'piped', stderr: 'piped' }).spawn()
  // A child that exits before reading its input breaks the pipe: its exit says why, and the
  // pipe's error is the failure only when the child succeeded.
  const fed = stdin === undefined ? undefined : (async () => {
    const writer = child.stdin.getWriter()
    await writer.write(new TextEncoder().encode(stdin))
    await writer.close()
  })().then(() => undefined, (e: unknown) => ({ e }))
  const [feeding, res] = await Promise.all([fed, child.output()])
  const text = (bytes: Uint8Array) => {
    const t = new TextDecoder().decode(bytes)
    return secret ? t.replaceAll(secret, '<BASIN_READ_TOKEN>').replaceAll(secret.replaceAll("'", "''"), '<BASIN_READ_TOKEN>') : t
  }
  if (!res.success) throw new Error(`${cmd} ${args[0]} exited ${res.code}: ${text(res.stderr).trim() || text(res.stdout).trim()}`)
  if (feeding) throw feeding.e
  return text(res.stdout)
}

const absentOk = (e: unknown) => { if (!(e instanceof Deno.errors.NotFound)) throw e }

/** Opens `dir`'s tree to every reader, whatever the umask DuckDB wrote under. */
async function readable(dir: string): Promise<void> {
  await Deno.chmod(dir, 0o755)
  for await (const e of Deno.readDir(dir)) {
    const at = path.join(dir, e.name)
    if (e.isDirectory) await readable(at)
    else await Deno.chmod(at, 0o644)
  }
}

/** Holds `<dir>/lock` until the file is closed or this process exits: a run
 * removes every other run's copy, the one another run's Rill has mounted. */
export async function holdRuns(dir: string): Promise<Deno.FsFile> {
  await Deno.mkdir(dir, { recursive: true })
  const lock = await Deno.open(path.join(dir, 'lock'), { write: true, create: true })
  if (await lock.tryLock(true)) return lock
  lock.close()
  throw new Error(`another sayt rill@cloudflare is running over ${dir}: stop it first, since this run would remove the copy its Rill reads`)
}

/** Copies Basin's events into a new run under `<dir>/runs/` and, once it is
 * whole, points `<dir>/current` at it and removes the older runs; a failed
 * copy leaves `current` and its run as they were. DuckLake records its data
 * path in the catalog and refuses another, so a run never moves: Rill mounts
 * it at its own path. Returns the run's directory and row count. */
export async function copyEvents(dir: string, o: { endpoint: string; warehouse: string; token: string; columns: string }): Promise<{ lake: string; events: number }> {
  const runs = path.join(dir, 'runs')
  await Deno.mkdir(runs, { recursive: true })
  // Every event is in a run, so only the operator passes `dir`. Rill runs as
  // its image's user, whose uid need not be the operator's: it is handed the
  // run alone, mounted at its own path, so the run itself is readable to it.
  const posix = Deno.build.os !== 'windows'
  if (posix) await Deno.chmod(dir, 0o700)
  const lake = await Deno.makeTempDir({ dir: runs, prefix: `${Date.now()}-` })
  let events: number
  try {
    await Deno.mkdir(path.join(lake, 'data'))
    const sql = copySql({ ...o, extensions: path.join(dir, 'extensions'), catalog: path.join(lake, 'catalog.ducklake'), data: path.join(lake, 'data') })
    const out = await run('duckdb', ['-bail', '-list', '-noheader'], { stdin: sql, secret: o.token })
    const counted = out.match(/^events (\d+)$/m)
    if (!counted) throw new Error(`duckdb reported no count of the copy: ${out}`)
    events = Number(counted[1])
    if (posix) await readable(lake)
  } catch (e) {
    await Deno.remove(lake, { recursive: true }).catch((cleanup) => {
      throw new AggregateError([e, cleanup], `the copy into ${lake} failed, and removing that run failed too: remove it by hand`)
    })
    throw e
  }
  const current = path.join(dir, 'current'), next = path.join(dir, 'current.next')
  await Deno.remove(next).catch(absentOk)
  await Deno.symlink(path.join('runs', path.basename(lake)), next)
  await Deno.rename(next, current)
  for await (const e of Deno.readDir(runs)) if (e.name !== path.basename(lake)) await Deno.remove(path.join(runs, e.name), { recursive: true })
  return { lake, events }
}

/** The container a run's Rill is, which outlives a run killed without it. */
export const rillContainer = (r: RillService) => `${r.service}-cloudflare`

/** Refuses while a Rill from an earlier run is up: this run would remove the
 * copy it has mounted. */
export async function refuseSurvivor(name: string): Promise<void> {
  const inspected = await new Deno.Command('docker', { args: ['container', 'inspect', '--format', '{{.State.Status}}', name], stdin: 'null', stdout: 'piped', stderr: 'piped' }).output()
  if (inspected.success) throw new Error(`the Rill of an earlier run, the container ${name}, is ${new TextDecoder().decode(inspected.stdout).trim()}: stop it (docker rm -f ${name}) and run again`)
  const stderr = new TextDecoder().decode(inspected.stderr)
  if (!/no such (container|object)/i.test(stderr)) throw new Error(`docker container inspect ${name} exited ${inspected.code}: ${stderr.trim()}`)
}

/** Refuses a copy directory whose path holds a quote, before anything is
 * copied: Rill's connector puts the run's paths in SQL literals unescaped. */
export function refuseQuoted(dir: string): void {
  if (dir.includes("'")) throw new Error(`the copy's directory ${dir} holds a quote, which Rill's connector cannot attach: run from a checkout whose path has none`)
}

/** The docker commands that build the app's rill image and run it over the
 * local copy, mounted read-only at its own path. */
export function rillCommands(r: RillService, lake: string, port: number): { build: string[]; run: string[] } {
  const image = `${r.service}:cloudflare`
  return {
    build: ['buildx', 'build', '--load', '--platform', r.platform, '--target', r.target, '--build-arg', `BUILDKIT_SYNTAX=${r.syntax}`, '-f', r.dockerfile, '-t', image, r.context],
    run: [
      'run', '--rm', '--name', rillContainer(r), '--platform', r.platform, '-p', `127.0.0.1:${port}:9009`,
      '--mount', `type=bind,src=${lake},dst=${lake},readonly`, '-e', `LAKE_CATALOG=${lake}/catalog.ducklake`, '-e', `LAKE_DATA=${lake}/data`, image,
    ],
  }
}

const usage = 'usage: rill-cloudflare.ts <app> --mecha <dir> --name <worker> [--catalog <uri> --warehouse <name>] [--port <port>]'

if (import.meta.main) {
  const args = Deno.args.slice()
  const fail = (msg: string): never => {
    console.error(msg)
    Deno.exit(1)
  }
  const app = path.resolve(args.shift() ?? fail(usage))
  // `--flag value` or `--flag=value`, the last given winning: sayt appends
  // the verb's own arguments after the ones its rule reads from them.
  const flags: Record<string, string> = {}
  while (args.length) {
    const arg = args.shift()!
    const [flag, joined] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined]
    if (!['--mecha', '--name', '--catalog', '--warehouse', '--port'].includes(flag)) fail(`unknown argument ${arg}\n${usage}`)
    flags[flag.slice(2)] = joined ?? args.shift() ?? fail(`${flag} takes a value\n${usage}`)
  }
  if (!flags.mecha) fail(usage)
  if (!flags.name) fail(`${usage}\nthe Worker's name is the release's --name`)
  if (('catalog' in flags) !== ('warehouse' in flags)) fail('--catalog and --warehouse name one catalog: give both or neither')
  const token = Deno.env.get('BASIN_READ_TOKEN') ||
    fail(`BASIN_READ_TOKEN is unset: a Cloudflare API token with Workers R2 Data Catalog Read (account-wide; the permission takes no bucket) and Workers R2 Storage Bucket Item Read on ${flags.name}-events`)
  const bucket = `${flags.name}-events`
  const { endpoint, warehouse } = flags.catalog
    ? { endpoint: flags.catalog, warehouse: flags.warehouse }
    : basinCatalog(Deno.env.get('CLOUDFLARE_ACCOUNT_ID') || fail(`CLOUDFLARE_ACCOUNT_ID is unset: the account that holds ${bucket}`), bucket)
  const port = Number(flags.port ?? '9009')
  if (!Number.isInteger(port) || port <= 0 || port > 65535) fail(`--port ${flags.port} is no TCP port`)

  const ignored = path.join(app, '.pronto/development')
  const absent = (msg: string) => (e: unknown) => e instanceof Deno.errors.NotFound ? fail(msg) : Promise.reject(e)
  await Deno.stat(path.join(ignored, '.gitignore')).catch(absent(`${ignored}/.gitignore is missing: run generate, which keeps the local copy out of git`))
  const r = rillService(app, await Deno.readTextFile(path.join(app, '.bayt/compose.rill.yaml')).catch(absent(`${app} has no .bayt/compose.rill.yaml: the app declares no meta.events, or generate has not run`)))
  const { EVENTS_COLUMNS } = await import(String(pathToFileURL(path.join(path.resolve(flags.mecha), 'services/lake/event.ts'))))
  const dir = path.join(ignored, 'rill-cloudflare')
  try { refuseQuoted(dir) } catch (e) { fail((e as Error).message) }
  // Held until this process exits, past the Rill it runs.
  await holdRuns(dir).catch((e: Error) => fail(e.message))
  await refuseSurvivor(rillContainer(r)).catch((e: Error) => fail(e.message))
  const { lake, events } = await copyEvents(dir, { endpoint, warehouse, token, columns: EVENTS_COLUMNS })
  console.error(`copied ${events} events from ${warehouse} into ${lake}`)
  const docker = rillCommands(r, lake, port)
  await run('docker', docker.build)
  console.error(`Rill on http://127.0.0.1:${port}`)
  const child = new Deno.Command('docker', { args: docker.run, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' }).spawn()
  // docker run hands a signal on to its container, so a run stopped by
  // SIGTERM stops its Rill before it lets the lock go; Ctrl-C reaches docker
  // with the terminal's process group.
  if (Deno.build.os !== 'windows') Deno.addSignalListener('SIGTERM', () => child.kill('SIGTERM'))
  const rill = await child.status
  if (!rill.success) Deno.exit(rill.code)
}
