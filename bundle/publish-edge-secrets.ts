export function validateJwtMode(keepJwtSecret: boolean, reset: boolean, temporary: boolean): void {
  if (keepJwtSecret && (reset || temporary)) {
    throw new Error('--keep-jwt-secret cannot be combined with --reset or --temporary')
  }
}

export async function keptJwtSecrets(
  config: string,
  runWrangler: (args: string[]) => Promise<string>,
): Promise<Record<string, string>> {
  const listing: unknown = JSON.parse(await runWrangler(['secret', 'list', '--config', config]))
  if (!Array.isArray(listing)) throw new Error('wrangler secret list returned no secret list')
  const jwt = listing.filter((secret) => secret?.name === 'JWT_SECRET')
  if (jwt.length !== 1 || jwt[0].type !== 'secret_text') {
    throw new Error(`${config}: --keep-jwt-secret requires an existing JWT_SECRET secret_text binding`)
  }
  // Pinned Wrangler retains unspecified secret bindings in the deployed version.
  return {}
}

/** The operator's own Cloudflare login and the account it releases into: the
 * Worker admits /import/* for that account's administrators (mecha's
 * docs/decisions/2026-12-01-cloudflare-operator-imports.md). */
export async function operatorCredential(
  runWrangler: (args: string[]) => Promise<string>,
  chosen: string | undefined,
): Promise<{ token: string; account: string }> {
  const { token } = JSON.parse(await runWrangler(['auth', 'token', '--json'])) as { token?: string }
  if (!token) throw new Error('wrangler auth token named no token: run `wrangler login`')
  const { accounts = [] } = JSON.parse(await runWrangler(['whoami', '--json'])) as { accounts?: { id: string }[] }
  const ids = accounts.map((a) => a.id)
  if (chosen) {
    if (!ids.includes(chosen)) throw new Error(`CLOUDFLARE_ACCOUNT_ID ${chosen} is not among this login's accounts: ${ids.join(', ')}`)
    return { token, account: chosen }
  }
  if (ids.length !== 1) throw new Error(`this login reaches ${ids.length} accounts (${ids.join(', ')}): set CLOUDFLARE_ACCOUNT_ID`)
  return { token, account: ids[0] }
}

/** A deploy keeps the secrets it does not name: the per-release IMPORT_TOKEN
 * of earlier releases goes once the account decides who imports. */
export async function dropImportToken(config: string, runWrangler: (args: string[]) => Promise<string>): Promise<boolean> {
  const listing = JSON.parse(await runWrangler(['secret', 'list', '--config', config])) as { name: string }[]
  if (!listing.some((secret) => secret.name === 'IMPORT_TOKEN')) return false
  await runWrangler(['secret', 'delete', 'IMPORT_TOKEN', '--config', config])
  return true
}

/** The key groups the selected routes read, for the AI settings this publish
 * carries. A setting held on the dispatcher alone is unreadable here, so its
 * route's key is the call's to refuse (mecha's resolveCallSpec).
 * The value is never echoed. */
export function selectedRouteKeys(routes: Record<string, Record<string, string[][]>>, carried: (name: string) => string | undefined): string[][] {
  return Object.entries(routes).flatMap(([setting, byRoute]) => {
    const value = carried(setting)
    if (!value) return []
    if (!Object.hasOwn(byRoute, value)) throw new Error(`${setting} is not one of ${Object.keys(byRoute).join(', ')}`)
    return byRoute[value]
  })
}

/** The names the dispatcher's secrets file carries, each where `carried`
 * holds it: the required, the references' defaulted ones, the providers'
 * keys and those of the routes the deployment selects. */
export function dispatcherUploads(
  airlock: { secrets: string[]; optional: string[]; providers: string[][]; routes: Record<string, Record<string, string[][]>> },
  carried: (name: string) => string | undefined,
): string[] {
  return [...airlock.secrets, ...airlock.optional, ...airlock.providers.flat(), ...selectedRouteKeys(airlock.routes, carried).flat()]
}

/** The dispatcher's secrets (edge-dispatcher.ts's airlock.json) neither this
 * publish carries nor the deployed dispatcher holds, a provider's as the
 * names any one of which serves; `held` is asked only when one is absent. */
export async function missingDispatcherSecrets(
  airlock: { secrets: string[]; providers: string[][]; routes: Record<string, Record<string, string[][]>> },
  carried: (name: string) => string | undefined,
  held: () => Promise<string[]>,
): Promise<string[]> {
  const absent = airlock.secrets.filter(name => !carried(name))
  const unkeyed = [...airlock.providers, ...selectedRouteKeys(airlock.routes, carried)].filter(names => !names.some(name => carried(name)))
  if (!absent.length && !unkeyed.length) return []
  const names = await held()
  return [...absent.filter(name => !names.includes(name)), ...unkeyed.filter(group => !group.some(name => names.includes(name))).map(group => group.join(' or '))]
}

/** What the program refuses to this release and the local stack accepts
 * (pronto's #conversionPlan and #eventsPlan), as edge.ts carried it into <out>. */
export async function releaseRefusals(out: string): Promise<string[]> {
  try {
    return JSON.parse(await Deno.readTextFile(`${out}/refusals.json`)) as string[]
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) throw new Error(`${out} carries no refusals.json: rebuild it with this pronto's edge.ts`)
    throw error
  }
}

/** Collects and validates recovery webhook/code secrets for the auth Worker before deploy. */
export async function recoverySecrets(opts: {
  notifyUrl?: string
  env: (name: string) => string | undefined
  deployedBefore: boolean
  held: () => Promise<string[]>
}): Promise<Record<string, string>> {
  const bundledUrl = opts.notifyUrl?.trim() ?? ''
  const envUrl = opts.env('SECURITY_NOTIFY_URL')?.trim() ?? ''
  if (envUrl && envUrl !== bundledUrl) {
    throw new Error('SECURITY_NOTIFY_URL differs from the built bundle: rebuild with edge.ts with SECURITY_NOTIFY_URL set')
  }
  if (bundledUrl) {
    const parsed = URL.parse(bundledUrl)
    if (!parsed || parsed.protocol !== 'https:') {
      throw new Error(`SECURITY_NOTIFY_URL is ${JSON.stringify(bundledUrl)}, not an https URL`)
    }
  }
  const notifySecret = opts.env('SECURITY_NOTIFY_SECRET')?.trim() ?? ''
  const codeSecret = opts.env('RECOVERY_CODE_SECRET')?.trim() ?? ''
  if (bundledUrl && !notifySecret) {
    if (!opts.deployedBefore || !(await opts.held()).includes('SECURITY_NOTIFY_SECRET')) {
      throw new Error('SECURITY_NOTIFY_SECRET is required when SECURITY_NOTIFY_URL is configured (set it in the publish environment or on the deployed auth Worker)')
    }
  }
  return {
    ...(notifySecret ? { SECURITY_NOTIFY_SECRET: notifySecret } : {}),
    ...(codeSecret ? { RECOVERY_CODE_SECRET: codeSecret } : {}),
  }
}
