import plotlyLicense from 'npm:plotly.js-basic-dist-min@4.3.1/LICENSE' with { type: 'text' }
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { AdminQueries } from './edge-admin-queries.ts'

/** The page that draws Admin's results; it holds no engine and no query. */
export async function writeEdgeAdmin(publicDir: string, flags = false) {
  const source = fileURLToPath(new URL('../admin/', import.meta.url))
  const dest = path.join(publicDir, 'admin')
  await Deno.mkdir(dest, { recursive: true })
  const headers = [
    "/admin/*\n  Cache-Control: no-store\n  X-Content-Type-Options: nosniff\n",
    ...['/admin', '/admin/', '/admin/index', '/admin/index.html'].map(route => `${route}\n  X-Frame-Options: DENY\n  Content-Security-Policy: frame-ancestors 'none'\n  Cache-Control: no-store\n`),
    ...['/admin/chart', '/admin/chart.html'].map(route => `${route}\n  Content-Security-Policy: sandbox allow-scripts; frame-ancestors 'self'\n`),
  ].join('\n')
  await Deno.writeTextFile(path.join(publicDir, '_headers'), '\n' + headers, { append: true })
  const index = await Deno.readTextFile(path.join(source, 'index.html'))
  await Deno.writeTextFile(path.join(dest, 'index.html'), flags ? index.replace('<body>', '<body data-flags>') : index)
  await Deno.copyFile(path.join(source, 'admin.css'), path.join(dest, 'admin.css'))
  await Deno.writeTextFile(path.join(dest, 'plotly-LICENSE.txt'), plotlyLicense)
  for (const file of ['main.js', 'chart.js']) {
    const result = await new Deno.Command(Deno.execPath(), { args: ['bundle', '--platform', 'browser', '--format', file === 'chart.js' ? 'iife' : 'esm', '--config', fileURLToPath(new URL('./deno.json', import.meta.url)), '--frozen', '--output', path.join(dest, file), path.join(source, file)], stdout: 'inherit', stderr: 'inherit' }).output()
    if (!result.success) throw new Error(`Admin bundle failed: ${file}`)
  }
  const script = (await Deno.readTextFile(path.join(dest, 'chart.js'))).replace(/<\/script/gi, '<\\/script')
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(script)))
  const hash = btoa(String.fromCharCode(...digest))
  const document = (await Deno.readTextFile(path.join(source, 'chart.html'))).replace('CHART_SCRIPT_HASH', hash).replace('<!-- chart-script -->', () => `<script>${script}</script>`)
  await Deno.writeTextFile(path.join(dest, 'chart.html'), document)
  await Deno.remove(path.join(dest, 'chart.js'))
}

/** The compiler's dedup and funnel SQL (.pronto/rill/models) the query Worker runs. */
export async function adminQueries(app: string, columns: string): Promise<AdminQueries> {
  const models = path.join(app, '.pronto/rill/models')
  const dedup = await Deno.readTextFile(path.join(models, 'events_dedup.sql'))
  const funnels: Record<string, string> = {}
  for await (const file of Deno.readDir(models)) if (file.isFile && /^funnel_.+\.sql$/.test(file.name)) funnels[file.name.slice(7, -4)] = await Deno.readTextFile(path.join(models, file.name))
  return { columns, dedup, funnels: Object.fromEntries(Object.entries(funnels).sort(([a], [b]) => a.localeCompare(b))) }
}
