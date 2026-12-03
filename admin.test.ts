import { PGlite } from 'npm:@electric-sql/pglite@0.5.17'
import { assertEquals, assertRejects, assertStringIncludes } from 'jsr:@std/assert@1.0.11'
import { cue, emitFiles, paymentProgram } from './effects-fixtures.ts'

export const adminProgram = () => paymentProgram().replace('capabilities: {hatches: {},', `capabilities: {
  admin: {emails: ["operator@example.test"]}
  auth: {required: false, service: "/auth", providers: ["email"], provider: email: {issuer: "https://id.example.test", client: "origin", scope: "openid profile email"}}
  hatches: {},`) + '\napp: meta: events: {}\n'

Deno.test('Admin compiles one service-written membership list and a private auth policy', async () => {
  const program = adminProgram()
  const result = await cue(['export', '-', '-e', '_cluster.capabilities.admin', '--out', 'json'], program)
  assertEquals(result.success, true, result.stderr)
  assertEquals(JSON.parse(result.stdout), { emails: ['operator@example.test'], membership: { table: 'pronto_admin_member', group: 'group_id', user: 'user_id' }, conversions: false })
  const files = await emitFiles(program)
  const db = await PGlite.create()
  try {
    await db.exec('CREATE DOMAIN portable_decimal_12_2 AS numeric(12,2)')
    await db.exec(files['services/database/migrations/005_create_tables.sql'].text)
    const id = crypto.randomUUID()
    await db.query("INSERT INTO app_user(id,handle) VALUES ($1,'operator')", [id])
    await db.query("INSERT INTO pronto_admin_member(group_id,user_id) VALUES ('pronto/app/admin',$1)", [id])
    await assertRejects(() => db.query("INSERT INTO pronto_admin_member(group_id,user_id) VALUES ('pronto/app/admin',$1)", [id]))
    await db.query('DELETE FROM app_user WHERE id=$1', [id])
    assertEquals((await db.query('SELECT * FROM pronto_admin_member')).rows, [])
  } finally { await db.close() }
  assertStringIncludes(files['services/database/migrations/006_policies.sql'].text, 'pronto_admin_member')
  const auth = await cue(['export', '-', '-e', '_cluster.surface.targets.auth.entrypoint.env.ADMIN_POLICY', '--out', 'text'], program)
  assertEquals(auth.success, true, auth.stderr)
  assertStringIncludes(auth.stdout, 'operator@example.test')
  for (const bad of [program.replace('app: meta: events: {}', ''), program.replace('operator@example.test', 'not-an-email')]) {
    assertEquals((await cue(['vet', '-'], bad)).success, false)
  }
})

Deno.test('Admin operators verify their address by the email broker or by whoever signs Google in', async () => {
  const signIn = (provider: string, settings: string) => adminProgram().replace('providers: ["email"], provider: email: {issuer: "https://id.example.test", client: "origin", scope: "openid profile email"}', `providers: ["${provider}"], provider: ${provider}: {${settings}}`)
  for (const settings of [
    'client: "origin"',
    // identity.#Signin's broker in Google's place.
    'issuer: "https://id.example.test", client: "origin", scope: "openid profile email", params: "provider=google"',
  ]) {
    const result = await cue(['vet', '-'], signIn('google', settings))
    assertEquals(result.success, true, result.stderr)
  }
  // Each leaves no issuer that hands the auth service a verified address, so
  // no operator could ever be eligible.
  for (const [provider, settings] of [
    ['apple', 'client: "origin"'],
    ['google', 'client: "origin", scope: "openid profile"'],
    // No preset names the email provider's scope: the auth service asks for openid alone.
    ['email', 'issuer: "https://id.example.test", client: "origin"'],
  ]) {
    const refused = await cue(['vet', '-'], signIn(provider, settings))
    assertEquals(refused.success, false, `${provider} {${settings}}`)
    assertStringIncludes(refused.stderr, 'Admin needs email-code or Google sign-in whose scope asks for email')
  }
})

Deno.test('Admin custom membership validates provisioning types and SQL identifiers', async () => {
  const custom = adminProgram().replace('admin: {emails:', 'admin: {membership: "Operators", emails:') + `
app: state: entities: Operators: {
  table: "operators"
  durability: "server"
  access: {scope: "group", group: "team", user: "account"}
  fields: [{name: "id", type: "uuid", pk: true, default: "gen_random_uuid()"}, {name: "team", type: "string"}, {name: "account", type: "uuid"}]
}`
  const result = await cue(['export', '-', '-e', '_cluster.capabilities.admin', '--out', 'json'], custom)
  assertEquals(result.success, true, result.stderr)
  assertEquals(JSON.parse(result.stdout).membership, { table: 'operators', group: 'team', user: 'account' })
  for (const bad of [custom.replace('name: "account", type: "uuid"', 'name: "account", type: "string"'), custom.replace('table: "operators"', 'table: "bad-table"'), custom.replace('name: "id", type: "uuid", pk: true, default: "gen_random_uuid()"', 'name: "id", type: "uuid", pk: true')]) {
    assertEquals((await cue(['vet', '-'], bad)).success, false)
  }
})

// Regression: CUE 0.18 flagged a structural cycle in apps/snapcards when #App
// unified #adminPolicy with {code: A} while #DefaultCluster concatenated terminal statics
// and state.migrations was non-empty.
Deno.test('Admin avoids CUE 0.18 structural cycle with statics concatenation and state.migrations', async () => {
  const withStaticsAndMigrations = adminProgram()
    .replace('import "bonisoft.org/plugins/pronto"', 'import "list"\nimport "bonisoft.org/plugins/pronto"')
    .replace('state: {', 'state: { migrations: "20261129_noop": {operations: [{sql: {up: "SELECT 1", onComplete: true}}]},')
    .replace('_cluster: (pronto.#DefaultCluster & {code: app, statics: []}).out', '_cluster: (pronto.#DefaultCluster & {code: app, statics: list.Concat([_terminal.surface.statics, []])}).out')
  const result = await cue(['export', '-', '-e', '_cluster.capabilities.admin', '--out', 'json'], withStaticsAndMigrations)
  assertEquals(result.success, true, result.stderr)
  assertEquals(JSON.parse(result.stdout).membership.table, 'pronto_admin_member')
})
