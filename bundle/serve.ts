// The deno release's entry: the cluster a page boots in its tab, booted under
// Deno.serve instead, so a process outside the browser reaches the same door.
// Beside it deno.ts writes payload.json, the PGlite assets in assets/ and the
// cluster-less page in public/, whose /crud, /auth and /electric fall past its
// shim to this server.
//
// `server.js --dump <file>` is the release's own step: it applies the
// migrations as createCluster does and writes the data directory, which every
// boot then loads instead of running initdb and the migrations again.
import { deploymentNamed, parseConfig } from 'mecha-airlock/config.ts'
import { installEngines, installHostStep } from 'mecha-edge/machines.ts'
import { flagHost } from 'mecha-flagd/host.ts'
import { createCluster } from 'mecha-browser/cluster.ts'
import { browserTier } from 'mecha-browser/fence.ts'
import { exact, openDatabase } from './database.ts'
import { ASSET_FILES, type DatabaseBytes } from './database-assets.ts'
import type { ClusterPayload } from './cluster-payload.ts'

const root = new URL('.', import.meta.url)
const payload = JSON.parse(await Deno.readTextFile(new URL('payload.json', root))) as ClusterPayload & { flagDocument?: { flags: Record<string, unknown> }; schema: Record<string, { durability?: string }> }
const bytes = Object.fromEntries(await Promise.all(Object.entries(ASSET_FILES).map(async ([k, { file }]) =>
  [k, exact(await Deno.readFile(new URL(`assets/${file}`, root)))]))) as DatabaseBytes

if (payload.flagDocument) installHostStep({}, {}, flagHost())
const dump = Deno.args[0] === '--dump' ? Deno.args[1] ?? (() => { throw new Error('--dump names the file to write') })() : undefined
if (dump) {
  const db = await openDatabase(bytes)
  for (const sql of payload.sql) await db.exec(browserTier(sql))
  if (payload.flagDocument) await installEngines(db, {}, [], true)
  await Deno.writeFile(dump, new Uint8Array(await (await db.dumpDataDir('gzip')).arrayBuffer()))
  await db.close()
  Deno.exit(0)
}

// A change the cluster lost leaves a table no read can trust again, so the
// server dies of it rather than answer from it.
const db = await openDatabase(bytes, new Blob([await Deno.readFile(new URL('snapshot.tar.gz', root))]))
if (payload.flagDocument) {
  const config = parseConfig(await Deno.readTextFile(new URL('config.json', root)), 'config.json')
  const deployment = deploymentNamed(config, Deno.env.get('PRONTO_DEPLOYMENT'), 'deno')
  await db.query('SELECT pronto_flags.seed($1,$2,$3)', [deployment.name, payload.flagDocument, deployment.section.flags])
}
const cluster = await createCluster({
  db, sql: [], tables: payload.tables, schema: payload.schema, drains: payload.drains, clock: payload.clock,
  log: console.error,
  fail: (e) => {
    console.error(`serve: ${e.message}`)
    Deno.exit(1)
  },
})

const MIME: Record<string, string> = { html: 'text/html; charset=utf-8', css: 'text/css', js: 'text/javascript', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', webp: 'image/webp', woff2: 'font/woff2' }
// The page and the CSS assets the bundler copied beside it; any other path is
// a deep link the page routes itself.
const files = new Map<string, Uint8Array<ArrayBuffer>>()
const walk = async (dir: URL, prefix: string) => {
  for await (const entry of Deno.readDir(dir)) {
    if (entry.isDirectory) await walk(new URL(`${entry.name}/`, dir), `${prefix}${entry.name}/`)
    else files.set(`${prefix}${entry.name}`, await Deno.readFile(new URL(entry.name, dir)))
  }
}
await walk(new URL('public/', root), '/')
const page = files.get('/index.html') ?? (() => { throw new Error('public/index.html is missing') })()
const respond = (path: string, body: Uint8Array<ArrayBuffer>) => new Response(body, { headers: { 'content-type': MIME[path.split('.').pop() ?? ''] ?? 'application/octet-stream' } })

// A page holds one long poll per live table, which over HTTP/1.1 exhausts a
// browser's six connections to an origin and queues its writes behind them:
// given a certificate, the server speaks HTTP/2, as the container's door does.
const cert = Deno.env.get('TLS_CERT_FILE'), key = Deno.env.get('TLS_KEY_FILE')
if (!cert !== !key) throw new Error('TLS_CERT_FILE and TLS_KEY_FILE are set together')
const tls = cert && key ? { cert: await Deno.readTextFile(cert), key: await Deno.readTextFile(key) } : {}
Deno.serve({
  port: Number(Deno.env.get('PORT') ?? '8080'),
  hostname: Deno.env.get('HOST') ?? '0.0.0.0',
  ...tls,
  onListen: ({ hostname, port }) => console.error(`serve: ${cert ? 'https' : 'http'}://${hostname}:${port}`),
}, (req) => {
  const url = new URL(req.url)
  if (/^\/(crud|auth|electric)(\/|$)/.test(url.pathname)) return cluster.handle(new Request(`http://cluster.local${url.pathname}${url.search}`, req))
  const file = files.get(url.pathname)
  return file ? respond(url.pathname, file) : respond('/index.html', page)
})
