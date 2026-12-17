// Compute coordinators run this machine directly in JavaScript outside SQL.
import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { declaredMachine, MECHA_NAME } from '../mecha-spec.ts'
import { mechaXStateSource } from '../mecha-xstate.ts'
import { mechaProtocol } from '../mecha-reducer.ts'

// What plv8 hardens with SES the object freezes: through the descriptors, as
// SES walks them, so an accessor the runtime plants to refuse a read is frozen,
// never read.
export const HARDEN = `const harden = (value, seen = new WeakSet()) => {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function') || seen.has(value)) return value
  seen.add(value)
  Object.freeze(value)
  for (const d of Object.values(Object.getOwnPropertyDescriptors(value))) for (const v of [d.value, d.get, d.set]) harden(v, seen)
  return value
}`

export type Reducers = Record<string, { reducer: Record<string, unknown> & { name: string; version: number; fuel: number }; rules: string }>

export async function renderComputeMachines(app: string, appDir: string, omnishell: string, reducers: Reducers): Promise<string> {
  const { instrument } = await import(pathToFileURL(path.join(omnishell, 'instrument.ts')).href) as { instrument: (source: string) => string }
  const runtime = (await Deno.readTextFile(new URL('../mecha-runtime.js', import.meta.url))).trim()
  const machines: string[] = []
  for (const name of Object.keys(reducers).sort()) {
    const { reducer, rules } = reducers[name]
    if (reducer.name !== name || !MECHA_NAME.test(name)) throw new Error(`machine ${name} is declared as ${reducer.name}`)
    if (path.isAbsolute(rules) || rules.split(/[\\/]/).includes('..')) throw new Error(`machine ${name}: unsafe rules path ${rules}`)
    const source = (await Deno.readTextFile(path.join(appDir, rules))).trim()
    machines.push(`  ${name}: machine(${JSON.stringify(declaredMachine(reducer))}, ${reducer.fuel}, ${JSON.stringify(mechaProtocol(reducer))}, (__fuel) => (${instrument(`(() => { ${source}\n })()`)})),`)
  }
  return `// Compute steps for ${app}.
${HARDEN}
const runtime = ((harden) => (${runtime}))(harden)
const xstate = (${mechaXStateSource})
// Each step starts with its whole fuel budget.
const machine = (spec, fuel, protocol, rules) => {
  harden(spec)
  return { protocol, execute: (input) => {
    let spent = 0
    const meter = () => { if (++spent > fuel) throw new RangeError('mecha fuel exhausted') }
    const execute = runtime(spec, harden(rules(meter)), xstate.Statechart)
    const answer = execute(input)
    meter()
    return answer
  } }
}
export default {
${machines.join('\n')}
}
`
}
