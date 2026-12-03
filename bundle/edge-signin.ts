// The auth service's provider settings an edge release gives its Worker
// (OIDC_<NAME>_<SETTING>): those of each provider its deployment offers
// (config.json's identity, which the object reads itself), the program's
// under the deployment's environment. The deployment's broker stands in where
// the object reads it (mecha's providersFrom).
export type SignInSetting = { issuer?: string; client?: string; scope?: string; params?: string; credential?: boolean };

/** What a deployment's section says of sign-in, its broker expanded and held
 * to an https origin (mecha's services/airlock/config.ts identityOf). */
export type Identity = { providers: string[]; broker?: string };

export function signInVars(
  signIn: Record<string, SignInSetting | undefined>,
  identity: Identity | undefined,
  env: (name: string) => string | undefined,
): Record<string, string> {
  const declared = Object.keys(signIn)
  if (declared.length === 0) return {}
  if (identity === undefined) throw new Error('config.json gives this deployment no identity, and the program declares sign-in: generate the app')
  for (const p of identity.providers) {
    if (!declared.includes(p)) throw new Error(`the deployment offers sign-in through ${p}, which this app does not declare`)
  }
  const vars: Record<string, string> = {}
  for (const p of identity.providers) {
    const upper = p.toUpperCase()
    const own = signIn[p] ?? {}
    // Bluesky's client is the origin; a deployment may name its entryway and AppView.
    const settings = p === 'bluesky'
      ? [['ENTRYWAY', undefined], ['APPVIEW', undefined]] as const
      : [['ISSUER', own.issuer], ['CLIENT_ID', own.client], ['SCOPE', own.scope], ['AUTHORIZE_PARAMS', own.params], ['CREDENTIAL', own.credential ? 'true' : undefined]] as const
    for (const [setting, value] of settings) {
      const set = env(`OIDC_${upper}_${setting}`) || value
      if (set) vars[`OIDC_${upper}_${setting}`] = set
    }
  }
  return vars
}

/** The release environment's OIDC_* settings the publish uploads as Worker
 * secrets, which outrank the Worker's vars: providers and broker are the
 * deployment's identity's, so the environment naming either is refused. */
export function oidcSecrets(env: Record<string, string>): Record<string, string> {
  for (const name of ['OIDC_PROVIDERS', 'OIDC_BROKER']) {
    if (env[name]?.trim()) throw new Error(`${name} is set in the release environment; the deployment's identity decides it: unset it`)
  }
  return Object.fromEntries(Object.entries(env).filter(([k, v]) => /^OIDC_[A-Z0-9_]+$/.test(k) && v.trim()))
}

/** Validates and forwards the opt-in security notification webhook URL for edge bundles. */
export function recoveryVars(env: (name: string) => string | undefined): Record<string, string> {
  const notifyUrl = env('SECURITY_NOTIFY_URL')?.trim() ?? ''
  if (!notifyUrl) return {}
  const parsed = URL.parse(notifyUrl)
  if (!parsed || parsed.protocol !== 'https:') {
    throw new Error(`SECURITY_NOTIFY_URL is ${JSON.stringify(notifyUrl)}, not an https URL`)
  }
  return { SECURITY_NOTIFY_URL: notifyUrl }
}
