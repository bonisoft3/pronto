/// <reference lib="dom" />
// The ICE servers an edge release's terminal config carries, read as a page
// reads them: the entry served at `/` maps shell.json to its address, and the
// config there holds the list (distribution's #IceServers). edge.ts holds its
// build to the target's list, publish-edge.ts the deployment to the build.
import * as path from 'node:path'
import { parseHTML } from 'npm:linkedom@0.18.4'

/** Answers a path of the release as text, or throws. */
export type Read = (url: string) => Promise<string>

/** A built release's `public/`, read off disk. */
export const builtRelease = (publicDir: string): Read => (url) =>
  Deno.readTextFile(path.join(publicDir, url === '/' ? 'index.html' : decodeURIComponent(url)))

/** A deployed release, read through its origin. */
export const deployedRelease = (origin: string, fetcher?: typeof fetch): Read => async (url) => {
  for (let attempt = 0; ; attempt++) {
    const res = await (fetcher ?? fetch)(new URL(url, origin), { headers: url === '/' ? { accept: 'text/html' } : {} })
    const text = await res.text()
    if (res.ok) return text
    if (![404, 502, 503, 504].includes(res.status) || attempt === 11) {
      throw new Error(`${new URL(url, origin)} answered ${res.status}`)
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(1000 * 2 ** attempt, 5000)))
  }
}

/** Extracts the `#pronto-assets` importmap entries from an entry HTML document, or null when absent. */
export function extractImportMap(html: string): Record<string, string> | null {
  const { document } = parseHTML(html)
  const map = (document.getElementById('pronto-assets') ?? document.querySelector('#pronto-assets, script[type="importmap"]'))?.textContent
    ?? /<script\b[^>]*\bid="pronto-assets"[^>]*>([\s\S]*?)<\/script>/i.exec(html)?.[1]
  if (!map) return null
  return (JSON.parse(map) as { imports?: Record<string, string> }).imports ?? {}
}

/** Waits until `origin` consistently serves this build's `/` importmap and new immutable assets. */
export async function settledRelease(
  built: Read,
  origin: string,
  fetcher: typeof fetch = fetch,
  options: { delayMs?: number; timeoutMs?: number; streak?: number } = {},
): Promise<void> {
  const delayMs = options.delayMs ?? 2000
  const timeoutMs = options.timeoutMs ?? 120_000
  const streak = options.streak ?? 3
  const builtImports = extractImportMap(await built('/'))
  if (!builtImports || !builtImports['/shell/shell.json']) {
    throw new Error('the built entry at / carries no /shell/shell.json in #pronto-assets')
  }
  const probes = [...new Set(
    [builtImports['/shell/shell.json'], builtImports['/omnishell/interpreter/shell.js'], builtImports['/robots.txt']]
      .filter((p): p is string => typeof p === 'string' && p.includes('_immutable-')),
  )]
  let hits = 0
  let lastReason = 'no response'
  const t0 = Date.now()
  while (true) {
    let reason: string | undefined
    try {
      const entry = await fetcher(new URL('/', origin), { headers: { accept: 'text/html', 'cache-control': 'no-cache' } })
      const html = await entry.text()
      if (!entry.ok) {
        reason = `/ answered ${entry.status}`
      } else {
        const liveImports = extractImportMap(html)
        if (!liveImports) {
          reason = '/ carries no #pronto-assets import map'
        } else if (liveImports['/shell/shell.json'] !== builtImports['/shell/shell.json']) {
          reason = `/ serves /shell/shell.json=${liveImports['/shell/shell.json']}, expected ${builtImports['/shell/shell.json']}`
        } else {
          for (const [key, value] of Object.entries(builtImports)) {
            if (value.includes('_immutable-') && key in liveImports && liveImports[key] !== value) {
              reason = `/ serves ${key}=${liveImports[key]}, expected ${value}`
              break
            }
          }
        }
      }
      if (!reason) {
        for (const p of probes) {
          const asset = await fetcher(new URL(p, origin), { headers: { 'cache-control': 'no-cache' } })
          await asset.body?.cancel().catch(() => {})
          if (!asset.ok) {
            reason = `${p} answered ${asset.status}`
            break
          }
        }
      }
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error)
    }
    if (!reason) {
      if (++hits >= streak) return
    } else {
      hits = 0
      lastReason = reason
      if (Date.now() - t0 > timeoutMs) {
        throw new Error(`${origin} did not settle on this release: ${lastReason}`)
      }
    }
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs))
  }
}

export async function releasedIceServers(read: Read, options: { delayMs?: number } = {}): Promise<unknown> {
  const delayMs = options.delayMs
  for (let attempt = 0; ; attempt++) {
    const html = await read('/')
    const imports = extractImportMap(html)
    if (imports) {
      const url = imports['/shell/shell.json']
      if (!url) throw new Error('the entry\'s import map names no /shell/shell.json')
      try {
        const cfg = JSON.parse(await read(url)) as { iceServers?: unknown }
        return cfg.iceServers ?? null
      } catch (error) {
        if (attempt >= 20) throw error
      }
    }
    if (attempt >= 20) throw new Error('the entry at / carries no import map')
    await new Promise((r) => setTimeout(r, delayMs ?? 1000 * (attempt + 1)))
  }
}

/** Throws unless the release's terminal config carries exactly `expected`. */
export async function holdIceServers(read: Read, expected: unknown, where: string): Promise<void> {
  const carried = await releasedIceServers(read)
  if (JSON.stringify(carried) !== JSON.stringify(expected)) {
    throw new Error(`${where} carries ICE servers ${JSON.stringify(carried)}, not ${JSON.stringify(expected)}`)
  }
}
