import { assertEquals } from 'jsr:@std/assert@1.0.11'
import { cue, emitFiles, paymentProgram } from './effects-fixtures.ts'

const programWithRecovery = (recoveryDecl = 'recovery: {delay: "30m", codes: true}') =>
  paymentProgram().replace(
    'capabilities: {hatches: {},',
    `capabilities: {
  auth: {required: false, service: "/auth", ${recoveryDecl}}
  hatches: {},`,
  )

Deno.test('capabilities.auth.recovery validates durations, emits cluster AUTH_RECOVERY_* vars, and forwards shell auth.recovery', async () => {
  for (const [delay, expectedSeconds] of [
    ['45s', 45],
    ['30m', 1800],
    ['24h', 86400],
    ['2d', 172800],
  ] as const) {
    const prog = programWithRecovery(`recovery: {delay: "${delay}", codes: true}`)
    const capRes = await cue(['export', '-', '-e', '_cluster.capabilities.recovery', '--out', 'json'], prog)
    assertEquals(capRes.success, true, capRes.stderr)
    assertEquals(JSON.parse(capRes.stdout), { delaySeconds: expectedSeconds, codes: true })

    const envRes = await cue(['export', '-', '-e', '_cluster.surface.targets.auth.entrypoint.env', '--out', 'json'], prog)
    assertEquals(envRes.success, true, envRes.stderr)
    const authEnv = JSON.parse(envRes.stdout)
    assertEquals(authEnv.AUTH_RECOVERY_DELAY_S, String(expectedSeconds))
    assertEquals(authEnv.AUTH_RECOVERY_CODES, 'true')
    assertEquals(authEnv.SECURITY_NOTIFY_URL, '${SECURITY_NOTIFY_URL:-}')
    assertEquals(authEnv.SECURITY_NOTIFY_SECRET, '${SECURITY_NOTIFY_SECRET:-}')
    assertEquals(authEnv.RECOVERY_CODE_SECRET, '${RECOVERY_CODE_SECRET:-}')
  }

  const noCodesProg = programWithRecovery('recovery: {delay: "1h", codes: false}')
  const noCodesCap = await cue(['export', '-', '-e', '_cluster.capabilities.recovery', '--out', 'json'], noCodesProg)
  assertEquals(noCodesCap.success, true, noCodesCap.stderr)
  assertEquals(JSON.parse(noCodesCap.stdout), { delaySeconds: 3600, codes: false })
  const noCodesEnv = await cue(['export', '-', '-e', '_cluster.surface.targets.auth.entrypoint.env.AUTH_RECOVERY_CODES', '--out', 'text'], noCodesProg)
  assertEquals(noCodesEnv.success, true, noCodesEnv.stderr)
  assertEquals(noCodesEnv.stdout.trim(), 'false')

  const files = await emitFiles(programWithRecovery('recovery: {delay: "2h", codes: true}'))
  const shellJson = files['shell/shell.json'].data as { auth: { recovery: unknown } }
  assertEquals(shellJson.auth.recovery, { delay: '2h', codes: true })

  for (const badDelay of ['"0s"', '"bad"', '"-5m"', '"1w"']) {
    const res = await cue(['vet', '-'], programWithRecovery(`recovery: {delay: ${badDelay}}`))
    assertEquals(res.success, false, `expected vet failure for delay=${badDelay}`)
  }
})
