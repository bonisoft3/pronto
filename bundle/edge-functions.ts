import * as path from 'node:path'
import { pathToFileURL } from 'node:url'
import { compileFunctionEngine } from '../database-functions.ts'
import { compileMechaReducer, mechaProtocol, type MechaReducerMachine, type Terminal } from '../mecha-reducer.ts'
import type { Reducers } from './edge-machines.ts'

export type Functions = Record<string, { fuel: number; rules: string; endowments?: string[] }>

async function terminal(omnishell: string): Promise<Terminal> {
  const { instrument } = await import(pathToFileURL(path.join(omnishell, 'instrument.ts')).href)
  return { instrument, ses: await Deno.readTextFile(path.join(omnishell, 'interpreter/vendor/ses.umd.min.js')) }
}

async function source(appDir: string, rules: string) {
  if (path.isAbsolute(rules) || rules.split(/[\\/]/).includes('..')) throw new Error(`unsafe rules path ${rules}`)
  return await Deno.readTextFile(path.join(appDir, rules))
}

export async function renderFunctions(appDir: string, omnishell: string, functions: Functions): Promise<string> {
  const host = await terminal(omnishell)
  const engines: Record<string, string> = {}
  for (const name of Object.keys(functions).sort()) {
    const { fuel, rules, endowments } = functions[name]
    engines[name] = compileFunctionEngine({ name, fuel, endowments }, await source(appDir, rules), host)
  }
  return `export default ${JSON.stringify(engines)}\n`
}

export async function renderMachines(appDir: string, omnishell: string, reducers: Reducers): Promise<string> {
  const host = await terminal(omnishell)
  const engines: Record<string, { protocol: string; sql: string }> = {}
  for (const name of Object.keys(reducers).sort()) {
    const { reducer, rules } = reducers[name]
    if (reducer.name !== name) throw new Error(`machine ${name} is declared as ${reducer.name}`)
    const compiled = await compileMechaReducer(reducer as MechaReducerMachine, await source(appDir, rules), host)
    engines[name] = { protocol: mechaProtocol(reducer), sql: compiled.upgrade }
  }
  return `export default ${JSON.stringify(engines)}\n`
}
