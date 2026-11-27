// The PGlite assets a browser-tier cluster boots from, named once for the
// bundlers that ship them and the hosts that open them.
export interface DatabaseAssets {
  wasm: string
  data: string
  initdb: string
  icu: string
  ivm: string
  unaccent: string
}

/** The same assets as bytes: PGlite's wasm, data and initdb as published, the archives as shipped. */
export type DatabaseBytes = Record<keyof DatabaseAssets, ArrayBuffer>

/** Where each asset sits in a published package's dist, and whether the page carries it gzipped. */
export const ASSET_FILES: Record<keyof DatabaseAssets, { file: string; gzip: boolean }> = {
  wasm: { file: 'pglite.wasm', gzip: true },
  data: { file: 'pglite.data', gzip: true },
  initdb: { file: 'initdb.wasm', gzip: true },
  icu: { file: 'icu.76.tgz', gzip: false },
  ivm: { file: 'pg_ivm.tar.gz', gzip: false },
  unaccent: { file: 'unaccent.tar.gz', gzip: false },
}
