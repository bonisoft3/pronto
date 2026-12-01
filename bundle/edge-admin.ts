import plotlyLicense from 'npm:plotly.js-basic-dist-min@4.3.1/LICENSE' with { type: 'text' }
import { duckdbDistribution, duckdbExtension } from './duckdb-assets.ts'
import * as path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export async function writeEdgeAdmin(publicDir: string, app: string, omnishell: string, columns: string) {
  const source = fileURLToPath(new URL('../admin/', import.meta.url))
  const dest = path.join(publicDir, 'admin')
  await Deno.mkdir(dest, { recursive: true })
  const headers = [
    "/admin/*\n  Cache-Control: no-store\n  X-Content-Type-Options: nosniff\n",
    ...['/admin', '/admin/', '/admin/index', '/admin/index.html'].map(route => `${route}\n  X-Frame-Options: DENY\n  Content-Security-Policy: frame-ancestors 'none'\n  Cache-Control: no-store\n`),
    ...['/admin/chart', '/admin/chart.html'].map(route => `${route}\n  Content-Security-Policy: sandbox allow-scripts; frame-ancestors 'self'\n`),
  ].join('\n')
  await Deno.writeTextFile(path.join(publicDir, '_headers'), '\n' + headers, { append: true })
  for (const file of ['index.html', 'admin.css']) await Deno.copyFile(path.join(source, file), path.join(dest, file))
  await Deno.writeTextFile(path.join(dest, 'plotly-LICENSE.txt'), plotlyLicense)
  const work = await Deno.makeTempDir({ prefix: 'admin-bundle-' })
  try {
    const entry = (await Deno.readTextFile(path.join(source, 'main.js'))).replace('../../omnishell/interpreter/signin.js', pathToFileURL(path.join(omnishell, 'interpreter/signin.js')).href)
    await Deno.writeTextFile(path.join(work, 'main.js'), entry)
    for (const file of ['main.js', 'analytics.js', 'chart.js']) {
      const result = await new Deno.Command(Deno.execPath(), { args: ['bundle', '--platform', 'browser', '--format', file === 'chart.js' ? 'iife' : 'esm', '--config', fileURLToPath(new URL('./deno.json', import.meta.url)), '--frozen', '--output', path.join(dest, file), path.join(file === 'main.js' ? work : source, file)], stdout: 'inherit', stderr: 'inherit' }).output()
      if (!result.success) throw new Error(`Admin bundle failed: ${file}`)
    }
  } finally { await Deno.remove(work, { recursive: true }) }
  const script = (await Deno.readTextFile(path.join(dest, 'chart.js'))).replace(/<\/script/gi, '<\\/script')
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(script)))
  const hash = btoa(String.fromCharCode(...digest))
  const document = (await Deno.readTextFile(path.join(source, 'chart.html'))).replace('CHART_SCRIPT_HASH', hash).replace('<!-- chart-script -->', () => `<script>${script}</script>`)
  await Deno.writeTextFile(path.join(dest, 'chart.html'), document)
  await Deno.remove(path.join(dest, 'chart.js'))
  const dist = await duckdbDistribution()
  await Deno.copyFile(path.join(dist, 'duckdb-browser-eh.worker.js'), path.join(dest, 'duckdb-browser-eh.worker.js'))
  const wasm = await Deno.readFile(path.join(dist, 'duckdb-eh.wasm'))
  const compressed = await new Response(new Blob([wasm]).stream().pipeThrough(new CompressionStream('gzip'))).bytes()
  await Deno.writeFile(path.join(dest, 'duckdb-eh.wasm.gz'), compressed)
  for (const name of ['json', 'icu', 'parquet'] as const) await Deno.writeFile(path.join(dest, `${name}.duckdb_extension.wasm`), await duckdbExtension(name))
  const models = path.join(app, 'rill/models')
  const dedup = await Deno.readTextFile(path.join(models, 'events_dedup.sql'))
  const funnels: Record<string, string> = {}
  for await (const file of Deno.readDir(models)) if (file.isFile && /^funnel_.+\.sql$/.test(file.name)) funnels[file.name.slice(7, -4)] = await Deno.readTextFile(path.join(models, file.name))
  await Deno.writeTextFile(path.join(dest, 'queries.json'), JSON.stringify({ columns, dedup, funnels }))
}
