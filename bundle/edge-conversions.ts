// A deployment's --conversions: whether the conversions the program declares
// (meta.ads.buy.conversions) reach Google and Meta from this deployment. Off,
// their effects are not deployed on cloudflare: the object settles each failed
// "not deployed" without a dispatch (mecha's reentry.ts undeployed), as
// release@docker settles them, and the dispatcher holds none of their
// secrets. A sandbox deployment's test orders are not purchases to report.
import * as path from 'node:path'

/** The effects pronto derives for conversions (schema.cue's #conversionState). */
export const CONVERSION_EFFECTS = ['conversion-google-ads', 'conversion-meta']

export type Conversions = 'on' | 'off'

/** A deployment of a program without conversions has none to turn off. */
export const NO_CONVERSIONS = '--conversions off: the program declares no conversions to turn off'

/** The flag's value, `on` where none is given. */
export function conversionsFlag(value: string | undefined): Conversions {
  if (value === undefined) return 'on'
  if (value === 'on' || value === 'off') return value
  throw new Error(`--conversions must be on or off, not ${JSON.stringify(value)}`)
}

/** effects.json as this deployment runs it. */
export function deploymentManifest(manifest: string, conversions: Conversions): string {
  if (conversions === 'on') return manifest
  const parsed = JSON.parse(manifest) as { effects: Record<string, { bridge?: { targets: string[] } }> }
  const declared = CONVERSION_EFFECTS.filter(name => name in parsed.effects)
  if (!declared.length) throw new Error(NO_CONVERSIONS)
  for (const name of declared) {
    const bridge = parsed.effects[name].bridge
    if (!bridge) throw new Error(`effect ${name} names no bridge, so --conversions off cannot leave it undeployed: regenerate the app`)
    bridge.targets = bridge.targets.filter(target => target !== 'cloudflare')
  }
  return JSON.stringify(parsed)
}

/** The app's effects.json as this deployment runs it, or null where the app
 * declares no effects; asked before a build clears anything. */
export async function appManifest(app: string, conversions: Conversions): Promise<string | null> {
  let manifest: string
  try {
    manifest = await Deno.readTextFile(path.join(app, 'services/airlock/effects.json'))
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e
    if (conversions === 'off') throw new Error(NO_CONVERSIONS)
    return null
  }
  return deploymentManifest(manifest, conversions)
}
