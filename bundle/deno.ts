// Builds a deno release: the browser tier's cluster served by Deno, as an
// image in three layers by how often each changes — Deno, PGlite's assets at
// the versions mecha pins, and the app (server, payload, data directory, page).
//
//   deno run -A --config bundle/deno.json bundle/deno.ts <appDir> --omnishell <dir> --mecha <dir> [--derived <file>] [--out <dir>] [--clock ticker|disabled]
//
// The page is bundle.ts's without a cluster, so its /crud, /auth and /electric
// reach this server, and the server is serve.ts bundled with the page's map
// and the cluster's frozen lock: one database behind the page and every other
// caller.
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assetPaths, clusterLock, clusterPayload, clusterPins, pins } from './cluster-payload.ts'
import { computationPackages } from './compute.ts'
import { ASSET_FILES, type DatabaseAssets } from './database-assets.ts'
import { loadShell } from '../load-shell.ts'

/** The base layer, at the Deno pronto's mise.toml pins; deno_test.ts holds the two together. */
export const DENO_IMAGE = 'denoland/deno:distroless-2.9.7@sha256:16583ef81ce73d6fdf806174fbda68bf4c57e914659ffe6b1c2b600ac2327962'

function fail(msg: string): never {
  console.error(`deno: ${msg}`)
  Deno.exit(1)
}

if (import.meta.main) {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const args = Deno.args.slice()
  const usage = 'usage: deno.ts <appDir> --omnishell <dir> --mecha <dir> [--derived <file>] [--out <dir>] [--clock ticker|disabled]'
  const app = path.resolve(args.shift() ?? fail(usage))
  const flags: Record<string, string> = {}
  while (args.length) {
    const flag = args.shift()!
    flags[flag] = args.shift() ?? fail(`${flag} takes a value`)
  }
  for (const flag of Object.keys(flags)) if (!['--omnishell', '--mecha', '--derived', '--out', '--clock'].includes(flag)) fail(`unknown flag ${flag}`)
  const omnishell = path.resolve(flags['--omnishell'] ?? fail('--omnishell names the interpreter root'))
  const mecha = path.resolve(flags['--mecha'] ?? fail('--mecha names the mecha root'))
  const out = path.resolve(flags['--out'] ?? path.join(app, 'dist/deno'))
  const clock = flags['--clock'] ?? 'ticker'
  if (clock !== 'ticker' && clock !== 'disabled') fail('--clock must be ticker or disabled')

  const shell = await loadShell(app, { inlineSeed: false }) as {
    flags?: string[]; migrations: string[]; tables: string[]; schema?: Record<string, unknown>; seedBlobs?: { dir: string }
  }
  if (shell.migrations.length === 0) fail('a deno release serves a cluster, and this app has no migration')
  if ((await computationPackages(app, mecha)).length) fail('a deno release runs no computations yet; release the app to pages or cloudflare')

  await Deno.remove(out, { recursive: true }).catch((e) => { if (!(e instanceof Deno.errors.NotFound)) throw e })
  await Deno.mkdir(path.join(out, 'assets'), { recursive: true })

  const page = await new Deno.Command(Deno.execPath(), {
    args: ['run', '-A', '--config', path.join(here, 'deno.json'), path.join(here, 'bundle.ts'), app, '--omnishell', omnishell, '--mecha', mecha, '--out', path.join(out, 'public'), '--external-cluster'],
    stdout: 'inherit',
    stderr: 'inherit',
  }).output()
  if (!page.success) fail('bundle.ts failed')

  const cluster = await clusterPayload(app, mecha, shell, { derived: flags['--derived'], clock })
  const payload = { ...cluster, schema: shell.schema ?? {}, ...(shell.flags && {
    flagDocument: JSON.parse(await Deno.readTextFile(path.join(app, 'flags.flagd.json'))),
  }) }
  if (shell.flags) await Deno.copyFile(path.join(app, 'config.json'), path.join(out, 'config.json'))
  await Deno.writeTextFile(path.join(out, 'payload.json'), JSON.stringify(payload))
  // The page's map, for Deno instead of a browser: the cluster's pins rebased
  // from where they are written, the bundler's own, and mecha's browser package.
  const rebase = (file: string, imports: Record<string, string>) =>
    Object.fromEntries(Object.entries(imports).map(([k, v]) => [
      k.startsWith('.') ? String(pathToFileURL(path.resolve(path.dirname(file), k))) : k,
      v.startsWith('.') ? String(pathToFileURL(path.resolve(path.dirname(file), v))) : v,
    ]))
  const map = {
    imports: {
      ...rebase(clusterPins(mecha), pins(clusterPins(mecha))),
      ...rebase(path.join(here, 'deno.json'), pins(path.join(here, 'deno.json'))),
      'mecha-airlock/config.ts': pathToFileURL(path.join(mecha, 'services/airlock/config.ts')).href,
      'mecha-edge/machines.ts': pathToFileURL(path.join(mecha, 'packages/mecha-edge/src/machines.ts')).href,
      'mecha-flagd/host.ts': pathToFileURL(path.join(mecha, 'packages/flagd/host.ts')).href,
      'mecha-browser/': String(pathToFileURL(path.join(mecha, 'packages/mecha-browser') + '/')),
    },
  }
  const assets = assetPaths(map.imports)
  const work = await Deno.makeTempDir({ prefix: 'deno-release-' })
  try {
    if (shell.flags) {
      const workerd = path.join(mecha, 'packages/pglite-workerd')
      const dist = path.join(work, 'pglite')
      const pull = await new Deno.Command('docker', {
        args: ['buildx', 'bake', `--allow=fs.read=${workerd}`, `--allow=fs.write=${work}`, '-f', 'compose.yaml', '--set', `pull.output=type=local,dest=${dist}`, 'pull'],
        cwd: path.join(workerd, '.bayt'), stdout: 'inherit', stderr: 'inherit',
      }).output()
      if (!pull.success) fail('could not export the pinned PGlite host for SQL flags')
      Object.assign(map.imports, { '@electric-sql/pglite': String(pathToFileURL(path.join(dist, 'index.js'))) })
      for (const k of ['wasm', 'data', 'initdb'] as const) assets[k] = path.join(dist, ASSET_FILES[k].file)
    }
    for (const k of Object.keys(ASSET_FILES) as (keyof DatabaseAssets)[]) await Deno.copyFile(assets[k], path.join(out, 'assets', ASSET_FILES[k].file))
    const mapFile = path.join(work, 'imports.json')
    await Deno.writeTextFile(mapFile, JSON.stringify(map))
    const bundled = await new Deno.Command(Deno.execPath(), {
      args: [
        'bundle', '--no-config', '--node-modules-dir=none', '--platform', 'deno', '--format', 'esm', '--packages', 'bundle',
        '--import-map', mapFile, '--lock', clusterLock(mecha), '--frozen', '--output', path.join(out, 'server.js'), path.join(here, 'serve.ts'),
      ],
      stdout: 'inherit',
      stderr: 'inherit',
    }).output()
    if (!bundled.success) fail('deno bundle failed')
  } finally {
    await Deno.remove(work, { recursive: true })
  }

  // The data directory every boot loads: initdb and the migrations run here,
  // once, by the server itself, and the migrations leave the payload.
  const dumped = await new Deno.Command(Deno.execPath(), {
    args: ['run', '-A', path.join(out, 'server.js'), '--dump', path.join(out, 'snapshot.tar.gz')],
    stdout: 'inherit',
    stderr: 'inherit',
  }).output()
  if (!dumped.success) fail('the server could not dump its data directory')
  await Deno.writeTextFile(path.join(out, 'payload.json'), JSON.stringify({ ...payload, sql: [] }))

  await Deno.writeTextFile(path.join(out, 'Dockerfile'), dockerfile(!!shell.flags))
  console.error(`deno: ${out}, ${cluster.sql.length} sql${flags['--derived'] ? ', derived rows last' : ''}`)
}

/** Layers by how often they change: Deno, then the pinned assets, then the app. */
export function dockerfile(flags = false): string {
  return [
    `FROM ${DENO_IMAGE}`,
    'WORKDIR /app',
    'COPY assets/ assets/',
    `COPY server.js payload.json snapshot.tar.gz${flags ? ' config.json' : ''} ./`,
    'COPY public/ public/',
    'ENV PORT=8080',
    'EXPOSE 8080',
    // A certificate mounted at /tls makes the door HTTP/2 (serve.ts).
    'CMD ["run", "--allow-net", "--allow-env=PORT,HOST,TLS_CERT_FILE,TLS_KEY_FILE,PRONTO_DEPLOYMENT", "--allow-read=/app,/tls", "/app/server.js"]',
    '',
  ].join('\n')
}
