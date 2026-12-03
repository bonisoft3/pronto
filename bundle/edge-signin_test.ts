import assert from 'node:assert/strict'
import { oidcSecrets, recoveryVars, signInVars } from './edge-signin.ts'

const env = (vars: Record<string, string>) => (name: string) => vars[name]

// The release put the deployment's broker in each brokered provider's
// settings, a second reading of config.json's identity beside the auth
// service's; the object reads the broker itself (mecha's providersFrom,
// whose tests hold its substitution), so the vars are the program's alone.
Deno.test('the Worker\'s vars are the program\'s settings of each provider its deployment offers, whatever its broker', () => {
  const signIn = {
    google: { issuer: 'https://program-broker.test', client: 'origin', scope: 'openid profile email', params: 'provider=google' },
    email: { issuer: 'https://id.bonisoft3.com', client: 'origin', scope: 'openid profile email' },
    owned: { issuer: 'https://auth.test/', client: 'c-123', scope: 'openid profile email' },
    bluesky: {},
  }
  const identity = { providers: Object.keys(signIn), broker: 'https://deployment-broker.test' }
  const vars = signInVars(signIn, identity, env({}))
  assert.equal('OIDC_PROVIDERS' in vars, false)
  assert.deepEqual([vars.OIDC_GOOGLE_ISSUER, vars.OIDC_GOOGLE_CLIENT_ID], ['https://program-broker.test', 'origin'])
  assert.deepEqual([vars.OIDC_EMAIL_ISSUER, vars.OIDC_EMAIL_CLIENT_ID], ['https://id.bonisoft3.com', 'origin'])
  assert.deepEqual([vars.OIDC_OWNED_ISSUER, vars.OIDC_OWNED_CLIENT_ID], ['https://auth.test/', 'c-123'])
  assert.deepEqual(Object.keys(vars).filter((k) => k.startsWith('OIDC_BLUESKY_')), [])
})

Deno.test('the program\'s settings stand under a deployment\'s own variables', () => {
  const signIn = { google: { client: 'c.apps.googleusercontent.com', credential: true } }
  const all = { providers: ['google'] }
  assert.deepEqual(signInVars(signIn, all, env({})), { OIDC_GOOGLE_CLIENT_ID: 'c.apps.googleusercontent.com', OIDC_GOOGLE_CREDENTIAL: 'true' })
  assert.deepEqual(signInVars(signIn, all, env({ OIDC_GOOGLE_CLIENT_ID: 'other' })).OIDC_GOOGLE_CLIENT_ID, 'other')
  assert.deepEqual(signInVars({}, undefined, env({})), {})
  assert.throws(() => signInVars(signIn, undefined, env({})), /no identity/)
})

Deno.test('a deployment\'s providers narrow the declared ones and refuse undeclared ones', () => {
  const signIn = {
    google: { client: 'c.apps.googleusercontent.com', credential: true },
    email: { issuer: 'https://id.bonisoft3.com', client: 'origin', scope: 'openid profile email' },
  }
  assert.deepEqual(signInVars(signIn, { providers: ['email'] }, env({})), {
    OIDC_EMAIL_ISSUER: 'https://id.bonisoft3.com',
    OIDC_EMAIL_CLIENT_ID: 'origin',
    OIDC_EMAIL_SCOPE: 'openid profile email',
  })
  assert.throws(() => signInVars(signIn, { providers: ['apple'] }, env({})), /does not declare/)
})

// Final review: the publisher uploaded every OIDC_* variable as a Worker
// secret, so an operator's leftover OIDC_PROVIDERS shadowed the deployment's.
Deno.test('the publish refuses providers or a broker in its environment, and uploads the other sign-in settings', () => {
  assert.deepEqual(oidcSecrets({ OIDC_GOOGLE_CLIENT_SECRET: 's', OIDC_APPLE_CLIENT_SECRET: ' ', PATH: '/bin' }), { OIDC_GOOGLE_CLIENT_SECRET: 's' })
  for (const name of ['OIDC_PROVIDERS', 'OIDC_BROKER']) {
    assert.throws(() => oidcSecrets({ [name]: 'x', OIDC_GOOGLE_CLIENT_SECRET: 's' }), new RegExp(`${name}.*deployment's identity`))
  }
})

Deno.test('recoveryVars forwards valid https SECURITY_NOTIFY_URL, omits empty, and refuses insecure URLs', () => {
  assert.deepEqual(recoveryVars(env({})), {})
  assert.deepEqual(recoveryVars(env({ SECURITY_NOTIFY_URL: '  ' })), {})
  assert.deepEqual(recoveryVars(env({ SECURITY_NOTIFY_URL: 'https://notify.example.com/events' })), {
    SECURITY_NOTIFY_URL: 'https://notify.example.com/events',
  })
  assert.throws(() => recoveryVars(env({ SECURITY_NOTIFY_URL: 'http://notify.example.com/events' })), /not an https URL/)
  assert.throws(() => recoveryVars(env({ SECURITY_NOTIFY_URL: 'not-a-url' })), /not an https URL/)
})
