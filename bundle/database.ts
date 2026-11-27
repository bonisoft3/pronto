import { decodeBase64 } from '@std/encoding/base64'
import type { Extension } from '@electric-sql/pglite'
import { createDatabase } from 'mecha-browser/src/database.ts'
import { ASSET_FILES, type DatabaseAssets, type DatabaseBytes } from './database-assets.ts'
export type { DatabaseAssets }

const inflate = (bytes: ArrayBuffer): Promise<ArrayBuffer> =>
  new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()

/** A view's own bytes, as a buffer of exactly its length. */
export const exact = (view: Uint8Array): ArrayBuffer => view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer

// An extension's archive handed over by the host, which serves no file the
// package would fetch it from, unpacked from the .tar.gz its package ships.
const inline = (name: string, archive: ArrayBuffer): Extension => ({
  name,
  setup: async (_db, options) => ({
    emscriptenOpts: { ...options, preRun: [...options.preRun, (module: { pg_extensions: Record<string, Promise<Blob>> }) => {
      module.pg_extensions[name] = Promise.resolve(new Blob([archive]))
    }] },
  }),
})

/** A database from its assets, booted from `dataDir` (a gzipped dump) in place of initdb when given. */
export async function openDatabase(bytes: DatabaseBytes, dataDir?: Blob) {
  return createDatabase({
    ...(dataDir ? { loadDataDir: dataDir } : {}),
    pgliteWasmModule: await WebAssembly.compile(bytes.wasm),
    initdbWasmModule: await WebAssembly.compile(bytes.initdb),
    fsBundle: new Blob([bytes.data]),
    extensions: { pg_ivm: inline('pg_ivm', await inflate(bytes.ivm)), unaccent: inline('unaccent', await inflate(bytes.unaccent)) },
    icuDataDir: new Blob([bytes.icu]),
  })
}

export async function createPageDatabase(assets: DatabaseAssets) {
  const entries = await Promise.all(Object.entries(ASSET_FILES).map(async ([k, { gzip }]) => {
    const raw = exact(decodeBase64(assets[k as keyof DatabaseAssets]))
    return [k, gzip ? await inflate(raw) : raw] as const
  }))
  return openDatabase(Object.fromEntries(entries) as DatabaseBytes)
}
