import assert from 'node:assert/strict'
import { dropImportToken, keptJwtSecrets, operatorCredential, recoverySecrets, releaseRefusals, selectedRouteKeys, validateJwtMode } from './publish-edge-secrets.ts'

Deno.test('kept JWT preflight only lists the auth Worker and sets no secret', async () => {
  for (const config of ['/release/wrangler.jsonc', '/release/database.jsonc']) {
    const commands: string[][] = []
    const secrets = await keptJwtSecrets(config, async (args) => {
      commands.push(args)
      return JSON.stringify([{ name: 'JWT_SECRET', type: 'secret_text' }])
    })
    assert.deepEqual(commands, [['secret', 'list', '--config', config]])
    assert.deepEqual(secrets, {})
  }
})

Deno.test('the operator releases as their own login, into its one account or the one they chose', async () => {
  const wrangler = (accounts: string[]) => async (args: string[]) =>
    args[0] === 'auth' ? JSON.stringify({ type: 'oauth', token: 'login-token' }) : JSON.stringify({ accounts: accounts.map((id) => ({ id })) })
  assert.deepEqual(await operatorCredential(wrangler(['acct-1']), undefined), { token: 'login-token', account: 'acct-1' })
  assert.deepEqual(await operatorCredential(wrangler(['acct-1', 'acct-2']), 'acct-2'), { token: 'login-token', account: 'acct-2' })
  await assert.rejects(() => operatorCredential(wrangler(['acct-1', 'acct-2']), undefined), /set CLOUDFLARE_ACCOUNT_ID/)
  await assert.rejects(() => operatorCredential(wrangler(['acct-1']), 'acct-9'), /not among this login's accounts/)
  await assert.rejects(() => operatorCredential(async (args) => args[0] === 'auth' ? '{}' : '{"accounts":[]}', undefined), /wrangler login/)
})

// A deploy keeps unnamed secrets, so a Worker released before the account
// decided who imports still carries the token every release used to mint.
Deno.test('a left-over import token is deleted once, and nothing else', async () => {
  const commands: string[][] = []
  const held = [{ name: 'IMPORT_TOKEN' }, { name: 'JWT_SECRET' }]
  const wrangler = async (args: string[]) => {
    commands.push(args)
    if (args[1] === 'delete') held.splice(held.findIndex((s) => s.name === args[2]), 1)
    return JSON.stringify(held)
  }
  assert.equal(await dropImportToken('/release/wrangler.jsonc', wrangler), true)
  assert.equal(await dropImportToken('/release/wrangler.jsonc', wrangler), false)
  assert.deepEqual(commands, [['secret', 'list', '--config', '/release/wrangler.jsonc'], ['secret', 'delete', 'IMPORT_TOKEN', '--config', '/release/wrangler.jsonc'], ['secret', 'list', '--config', '/release/wrangler.jsonc']])
  assert.deepEqual(held, [{ name: 'JWT_SECRET' }])
})

Deno.test('kept JWT preflight refuses absent, mismatched and unreadable bindings', async () => {
  for (const listing of [[], [{ name: 'OTHER', type: 'secret_text' }], [{ name: 'JWT_SECRET', type: 'plain_text' }], [{ name: 'JWT_SECRET' }]]) {
    await assert.rejects(() => keptJwtSecrets('/release/database.jsonc', async () => JSON.stringify(listing)), /existing JWT_SECRET secret_text binding/)
  }
  await assert.rejects(() => keptJwtSecrets('/release/database.jsonc', async () => '{}'), /no secret list/)
  await assert.rejects(() => keptJwtSecrets('/release/database.jsonc', async () => { throw new Error('secret listing failed') }), /secret listing failed/)
})

Deno.test('kept JWT mode cannot reset data or deploy a temporary Worker', () => {
  validateJwtMode(true, false, false)
  validateJwtMode(false, true, true)
  assert.throws(() => validateJwtMode(true, true, false), /cannot be combined/)
  assert.throws(() => validateJwtMode(true, false, true), /cannot be combined/)
})

// A Gemini key required of every publish would have put production's key on
// staging: a carried setting requires and carries only its route's keys, and
// one held on the dispatcher alone is the dispatcher's to check at each run.
Deno.test('a carried AI setting requires its route\'s keys, refuses an undeclared route, and never echoes it', () => {
  const routes = { AI_IMAGE_HEAVY: { cloudflare: [], google: [['GEMINI_API_KEY', 'GOOGLE_API_KEY']] } }
  const env = (vars: Record<string, string>) => (name: string) => vars[name]
  assert.deepEqual(selectedRouteKeys(routes, env({ AI_IMAGE_HEAVY: 'google' })), [['GEMINI_API_KEY', 'GOOGLE_API_KEY']])
  assert.deepEqual(selectedRouteKeys(routes, env({ AI_IMAGE_HEAVY: 'cloudflare', GEMINI_API_KEY: 'k' })), [])
  assert.deepEqual(selectedRouteKeys(routes, env({})), [])
  assert.throws(() => selectedRouteKeys(routes, env({ AI_IMAGE_HEAVY: 'AIzaLeaked' })), (e: Error) => /AI_IMAGE_HEAVY is not one of cloudflare, google/.test(e.message) && !e.message.includes('AIzaLeaked'))
})

// Once per key: a conversion reported to a placeholder destination is never
// reported again, so the publish refuses what the local stack accepts; a
// build that wrote no refusals is an older edge.ts's, not one with none.
Deno.test('a publish reads the refusals its build carried, and a build without them is refused', async () => {
  const out = await Deno.makeTempDir()
  try {
    await assert.rejects(() => releaseRefusals(out), /rebuild/)
    await Deno.writeTextFile(`${out}/refusals.json`, JSON.stringify([]))
    assert.deepEqual(await releaseRefusals(out), [])
    await Deno.writeTextFile(`${out}/refusals.json`, JSON.stringify(['ads.buy.meta.pixel is "0", a placeholder']))
    assert.deepEqual(await releaseRefusals(out), ['ads.buy.meta.pixel is "0", a placeholder'])
  } finally {
    await Deno.remove(out, { recursive: true })
  }
})

Deno.test('recoverySecrets forwards recovery secrets, accepts held webhook secret on redeploy, and rejects incomplete webhook config', async () => {
  const from = (vars: Record<string, string>) => (name: string) => vars[name]
  assert.deepEqual(
    await recoverySecrets({
      notifyUrl: 'https://notify.example.com/hook',
      env: from({ SECURITY_NOTIFY_URL: 'https://notify.example.com/hook', SECURITY_NOTIFY_SECRET: 's1', RECOVERY_CODE_SECRET: 'c1' }),
      deployedBefore: false,
      held: async () => [],
    }),
    { SECURITY_NOTIFY_SECRET: 's1', RECOVERY_CODE_SECRET: 'c1' },
  )
  assert.deepEqual(
    await recoverySecrets({
      notifyUrl: 'https://notify.example.com/hook',
      env: from({}),
      deployedBefore: true,
      held: async () => ['SECURITY_NOTIFY_SECRET'],
    }),
    {},
  )
  await assert.rejects(
    () => recoverySecrets({ notifyUrl: 'https://notify.example.com/hook', env: from({}), deployedBefore: false, held: async () => [] }),
    /SECURITY_NOTIFY_SECRET is required/,
  )
  await assert.rejects(
    () => recoverySecrets({ notifyUrl: 'https://notify.example.com/hook', env: from({}), deployedBefore: true, held: async () => [] }),
    /SECURITY_NOTIFY_SECRET is required/,
  )
  await assert.rejects(
    () => recoverySecrets({ notifyUrl: 'http://notify.example.com/hook', env: from({ SECURITY_NOTIFY_SECRET: 's1' }), deployedBefore: false, held: async () => [] }),
    /not an https URL/,
  )
  await assert.rejects(
    () => recoverySecrets({ notifyUrl: undefined, env: from({ SECURITY_NOTIFY_URL: 'https://notify.example.com/hook', SECURITY_NOTIFY_SECRET: 's1' }), deployedBefore: false, held: async () => [] }),
    /differs from the built bundle/,
  )
})
