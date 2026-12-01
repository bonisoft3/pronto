import * as path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DUCKDB_WASM = 'npm:@duckdb/duckdb-wasm@1.33.1-dev57.0'
const extensions = {
  json: '993b19f7929cc305b2529c548f2842e8e7a5b112d1c88f31c84798b51901ca16',
  icu: 'ecdbbb29331f72103b8eb227db5792f186b191a4f7a359db8dda9919b0a736de',
  parquet: '4845705bbd69fc9ad52878d96a505c73cae4a6c509822079cc2413e5eb437f95',
}
export async function duckdbDistribution() {
  const info = await new Deno.Command(Deno.execPath(), { args: ['info', '--config', fileURLToPath(new URL('./deno.json', import.meta.url)), '--frozen', '--node-modules-dir=none', '--json', DUCKDB_WASM], stdout: 'piped', stderr: 'inherit' }).output()
  if (!info.success) throw new Error('cannot resolve the pinned browser DuckDB')
  const cache = await new Deno.Command(Deno.execPath(), { args: ['info', '--json'], stdout: 'piped', stderr: 'inherit' }).output()
  if (!cache.success) throw new Error('cannot locate the Deno cache')
  return path.join(JSON.parse(new TextDecoder().decode(cache.stdout)).denoDir, 'npm/registry.npmjs.org/@duckdb/duckdb-wasm/1.33.1-dev57.0/dist')
}
export async function duckdbExtension(name: keyof typeof extensions): Promise<Uint8Array<ArrayBuffer>> {
  const response = await fetch(`https://extensions.duckdb.org/v1.5.4/wasm_eh/${name}.duckdb_extension.wasm`)
  if (!response.ok) throw new Error(`${name} extension download failed: ${response.status}`)
  const data = new Uint8Array(await response.arrayBuffer())
  const checksum = [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].map(b => b.toString(16).padStart(2, '0')).join('')
  if (checksum !== extensions[name]) throw new Error(`DuckDB ${name} extension checksum mismatch`)
  return data
}
