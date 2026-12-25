import { replaySteps } from './replay-steps.ts'
import { observe, table } from './recording-observer.ts'
import { isDeepStrictEqual } from 'node:util'
import { createCluster, type Cluster, type ClusterConfig } from 'mecha-browser/cluster.ts'
import { ASSET_FILES } from './database-assets.ts'
import { HELD_MACHINE_CLOCK } from './held-clock.ts'

type Step = { post: string; body: Record<string, unknown> } | { advanceTo: string }
type Plan = { start: string; observe: string[]; steps: Step[] }
type Receipt = { status: number | null; commits: unknown[][] }
type Trace = { version: 1; release: string[]; guest: string; plan: Plan; receipts: Receipt[] }

function instant(value: string) {
  const ms = Date.parse(value)
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== value) throw new Error('expected a UTC instant with milliseconds')
  return ms
}

function heldTime(start: number) {
  let now = start
  const waits = new Map<() => void, number>()
  return {
    now: () => now,
    after(ms: number, fire: () => void) {
      waits.set(fire, now + ms)
      return () => { waits.delete(fire) }
    },
    async advance(target: number, settle: () => Promise<void>) {
      if (target < now) throw new Error('clock cannot go backwards')
      for (let n = 0; ; n++) {
        const next = [...waits].sort((a, b) => a[1] - b[1])[0]
        if (!next || next[1] > target) break
        if (n === 10000) throw new Error('timer did not converge within 10000 firings')
        now = next[1]
        waits.delete(next[0])
        next[0]()
        await settle()
      }
      now = target
    },
  }
}

async function execute(cluster: Cluster, time: ReturnType<typeof heldTime>, step: Step, settle: () => Promise<void>) {
  if ('advanceTo' in step && !('post' in step)) {
    await time.advance(instant(step.advanceTo), settle)
    return null
  }
  if (!('post' in step) || 'advanceTo' in step || !step.body || Array.isArray(step.body) || typeof step.body !== 'object') throw new Error('expected a POST row or clock advance')
  const res = await cluster.handle(new Request(`http://cluster.local/crud/${table(step.post)}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(step.body),
  }))
  const body = await res.text()
  if (!res.ok) throw new Error(`POST ${step.post} returned ${res.status}: ${body}`)
  return res.status
}

export async function runRecording(config: ClusterConfig, root: URL, args: string[], flags: boolean) {
  const record = args[0] === '--record'
  const prefix = !record && args.length === 3 ? /^--through=(0|[1-9][0-9]*)$/.exec(args[2]) : null
  if (args.length !== (record || prefix ? 3 : 2)) throw new Error('expected --record PLAN TRACE or --replay TRACE [--through=N]')
  const input = JSON.parse(await Deno.readTextFile(args[1]))
  const trace: Trace | undefined = record ? undefined : input
  const plan: Plan = record ? input : input.plan
  if (!record && (trace?.version !== 1 || typeof trace.guest !== 'string' || trace.receipts.length !== plan.steps.length)) throw new Error('invalid recording')
  if (!Array.isArray(plan.steps)) throw new Error('expected an array of steps')
  const through = prefix ? Number(prefix[1]) : plan.steps.length
  if (through > plan.steps.length) throw new Error('prefix exceeds recorded steps')
  const files = ['server.js', 'payload.json', 'snapshot.tar.gz', ...Object.values(ASSET_FILES).map(a => 'assets/' + a.file)]
  if (flags) files.push('config.json')
  const release = []
  for (const file of files) {
    const hash = await crypto.subtle.digest('SHA-256', await Deno.readFile(new URL(file, root)))
    release.push(Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join(''))
  }
  if (flags) release.push(Deno.env.get('PRONTO_DEPLOYMENT') ?? '')
  if (trace && !isDeepStrictEqual(trace.release, release)) throw new Error('release differs from recording')
  const time = heldTime(instant(plan.start))
  const guest = trace?.guest ?? crypto.randomUUID()
  const { db } = config
  if ((await db.query<{ clock: string | null }>("SELECT to_regprocedure('public.machine_clock()') AS clock")).rows[0].clock) await db.exec(HELD_MACHINE_CLOCK)
  const errors: string[] = []
  const cluster = await createCluster({ ...config, guestId: guest, time, log: line => errors.push(line), fail: e => errors.push(e.message) })
  let receipts: Receipt[]
  async function settle() {
    await cluster.swept()
    await cluster.drains.settled()
    if (errors.length) throw new Error(errors.join('\n'))
  }
  try {
    await settle()
    await observe(db, plan.observe)
    receipts = await replaySteps(plan.steps, async step => {
      const status = await execute(cluster, time, step, settle)
      await settle()
      const { rows } = await db.query<{ changes: unknown[] }>(`SELECT jsonb_agg(change ORDER BY seq) AS changes
        FROM pronto_recording.events GROUP BY xid ORDER BY min(seq)`)
      const receipt = { status, commits: rows.map(r => r.changes) }
      await db.exec('DELETE FROM pronto_recording.events')
      return receipt
    }, trace?.receipts, through)
  } finally {
    await cluster.stop()
  }
  if (!record) console.log(JSON.stringify({ through, receipts }))
  if (record) await Deno.writeTextFile(args[2], JSON.stringify({ version: 1, release, guest, plan, receipts }, null, 2) + '\n', { createNew: true })
}
