// deno test --no-config identity/register_test.ts
import assert from 'node:assert/strict'
import { brokeredSettings, registerClients } from './register.ts'

const broker = (registers: boolean, seen: unknown[], endpoint = 'https://id.test/broker-api/register') => (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input)
  if (url.endsWith('/.well-known/openid-configuration')) {
    return Response.json(registers ? { issuer: 'https://id.test/', registration_endpoint: endpoint } : { issuer: 'https://old.test' })
  }
  seen.push(JSON.parse(String(init?.body)))
  return Response.json({ client_id: `c-${seen.length}`, registration_access_token: 'kept-nowhere' }, { status: 201 })
}) as typeof fetch

Deno.test('a release registers a client of its own for each provider signing in through an issuer that registers clients', async () => {
  const seen: Record<string, unknown>[] = []
  const vars = {
    OIDC_PROVIDERS: 'google,email,bluesky',
    OIDC_GOOGLE_ISSUER: 'https://id.test/', OIDC_GOOGLE_CLIENT_ID: 'origin',
    OIDC_EMAIL_ISSUER: 'https://id.test/', OIDC_EMAIL_CLIENT_ID: 'origin',
  }
  const out = await registerClients(vars, 'https://app.test', broker(true, seen))
  assert.deepEqual([out.OIDC_GOOGLE_CLIENT_ID, out.OIDC_EMAIL_CLIENT_ID], ['c-1', 'c-2'])
  assert.deepEqual([out.OIDC_GOOGLE_BROKERED, out.OIDC_EMAIL_BROKERED], ['true', 'true'])

  // Third-party DCR issuers whose registration_endpoint is not Pronto's /broker-api/register must not be marked brokered.
  const externalOut = await registerClients(vars, 'https://app.test', broker(true, [], 'https://id.test/oauth2/register'))
  assert.equal('OIDC_GOOGLE_BROKERED' in externalOut, false)
  assert.equal('OIDC_EMAIL_BROKERED' in externalOut, false)
  // Regression: one client for both callbacks, pairwise, was refused at
  // sign-in by Hydra, which wants a sector document for several callbacks.
  assert.deepEqual(seen.map((s) => s.redirect_uris), [['https://app.test/auth/oidc/google/callback'], ['https://app.test/auth/oidc/email/callback']])
  assert.equal(seen[0].subject_type, 'pairwise')
  assert.equal(seen[0].token_endpoint_auth_method, 'none')
})

Deno.test('an issuer that publishes no registration_endpoint fails loudly instead of keeping origin', async () => {
  const seen: unknown[] = []
  const vars = { OIDC_PROVIDERS: 'google', OIDC_GOOGLE_ISSUER: 'https://old.test', OIDC_GOOGLE_CLIENT_ID: 'origin' }
  await assert.rejects(registerClients(vars, 'https://app.test', broker(false, seen)), /publishes no registration_endpoint/)
  assert.deepEqual(seen, [])
})

Deno.test('a client of its own is never registered, and a registering issuer needs the release\'s domain', async () => {
  const seen: unknown[] = []
  const own = { OIDC_PROVIDERS: 'google', OIDC_GOOGLE_CLIENT_ID: 'c.apps.googleusercontent.com', OIDC_GOOGLE_ISSUER: 'https://accounts.google.com' }
  const ownOut = await registerClients(own, undefined, broker(true, seen))
  assert.deepEqual(ownOut, own)
  assert.equal('OIDC_GOOGLE_BROKERED' in ownOut, false)
  await assert.rejects(registerClients({ OIDC_PROVIDERS: 'email', OIDC_EMAIL_ISSUER: 'https://id.test/', OIDC_EMAIL_CLIENT_ID: 'origin' }, undefined, broker(true, seen)), /--domain/)
  assert.deepEqual(seen, [])
})

Deno.test('registerClients trims whitespace in OIDC_PROVIDERS', async () => {
  const seen: Record<string, unknown>[] = []
  const vars = {
    OIDC_PROVIDERS: 'google, email, bluesky',
    OIDC_GOOGLE_ISSUER: 'https://id.test/', OIDC_GOOGLE_CLIENT_ID: 'origin',
    OIDC_EMAIL_ISSUER: 'https://id.test/', OIDC_EMAIL_CLIENT_ID: 'origin',
  }
  const out = await registerClients(vars, 'https://app.test', broker(true, seen))
  assert.deepEqual([out.OIDC_GOOGLE_CLIENT_ID, out.OIDC_EMAIL_CLIENT_ID], ['c-1', 'c-2'])
  assert.deepEqual([out.OIDC_GOOGLE_BROKERED, out.OIDC_EMAIL_BROKERED], ['true', 'true'])
  assert.equal(seen.length, 2)
})

Deno.test('registerClients attaches sanitized client_name and logo_uri and omits metadata', async () => {
  const seen: Record<string, unknown>[] = []
  const vars = {
    OIDC_PROVIDERS: 'email',
    OIDC_EMAIL_ISSUER: 'https://id.test/', OIDC_EMAIL_CLIENT_ID: 'origin',
  }
  await registerClients(vars, 'https://app.test', broker(true, seen), {
    name: 'App Name',
    logo: '/shell/favicon.svg',
    colors: { accent: '#B45309' },
  })
  assert.equal(seen[0].client_name, 'App Name')
  assert.equal(seen[0].logo_uri, 'https://app.test/shell/favicon.svg')
  // Regression: Hydra open DCR rejects client-supplied `metadata`.
  assert.equal('metadata' in seen[0], false)
})

// Codex on stage 4: the k8s and gcp releases registered against compose's
// settings, before the deployment's broker stood in, so a brokered provider
// kept the origin as its client and auth signed in through no registered one.
Deno.test('a deployment\'s broker stands in before its clients are registered', async () => {
  const seen: Record<string, unknown>[] = []
  const vars = brokeredSettings({ OIDC_PROVIDERS: 'google,bluesky', OIDC_GOOGLE_CLIENT_ID: 'own-google' }, 'https://id.test')
  assert.deepEqual(vars, {
    OIDC_PROVIDERS: 'google,bluesky',
    OIDC_GOOGLE_ISSUER: 'https://id.test', OIDC_GOOGLE_CLIENT_ID: 'origin', OIDC_GOOGLE_SCOPE: 'openid profile email', OIDC_GOOGLE_AUTHORIZE_PARAMS: 'provider=google', OIDC_GOOGLE_BROKERED: 'true',
  })
  assert.equal((await registerClients(vars, 'https://app.test', broker(true, seen))).OIDC_GOOGLE_CLIENT_ID, 'c-1')
  // Codex on stage 5: the replaced broker's internal address was kept, so
  // the auth service discovered the old broker's endpoints for a client the
  // new one registered.
  const replaced = brokeredSettings({
    OIDC_PROVIDERS: 'google', OIDC_GOOGLE_ISSUER: 'https://old.test', OIDC_GOOGLE_CLIENT_ID: 'origin', OIDC_GOOGLE_AUTHORIZE_PARAMS: 'provider=google',
    OIDC_GOOGLE_INTERNAL: 'http://old-broker:4444', OIDC_GOOGLE_CLIENT_SECRET: 'old', OIDC_GOOGLE_CREDENTIAL: 'true',
  }, 'https://id.test')
  assert.deepEqual(replaced, {
    OIDC_PROVIDERS: 'google',
    OIDC_GOOGLE_ISSUER: 'https://id.test', OIDC_GOOGLE_CLIENT_ID: 'origin', OIDC_GOOGLE_SCOPE: 'openid profile email', OIDC_GOOGLE_AUTHORIZE_PARAMS: 'provider=google', OIDC_GOOGLE_BROKERED: 'true',
  })
  // A provider of an issuer and client of its own keeps them.
  const own = { OIDC_PROVIDERS: 'email', OIDC_EMAIL_ISSUER: 'https://mail.test', OIDC_EMAIL_CLIENT_ID: 'registered' }
  assert.deepEqual(brokeredSettings(own, 'https://id.test'), own)
})
