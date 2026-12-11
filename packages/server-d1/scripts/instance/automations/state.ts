// `automations/deployed.json` ([[DX992]] D5): the ids of what each automation's deploy made. Committed by the author: no secret, no time, keys
// sorted, two-space JSON with a final newline, so a deploy that changes nothing leaves it byte-identical.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { InstanceRefusal } from '../types.js'

export const STATE_FILE = 'automations/deployed.json'

export interface StateEntry {
  agent_id: string
  api_key_id?: string
  webhook_id?: string
  /** The Worker's and the Workflow's name. */
  worker: string
  url: string
}
export type State = Record<string, StateEntry>

const REQUIRED = ['agent_id', 'worker', 'url']
const KEYS = [...REQUIRED, 'api_key_id', 'webhook_id']
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export function readState(folderDir: string): State {
  const path = join(folderDir, STATE_FILE)
  if (!existsSync(path)) return {}
  const refuse = (problem: string): never => {
    throw new InstanceRefusal(`${path}: ${problem}`)
  }
  let json: unknown
  try {
    json = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return refuse('not readable JSON')
  }
  if (!isObject(json)) return refuse('must be a JSON object, one entry per automation')
  for (const [name, entry] of Object.entries(json)) {
    if (!isObject(entry)) return refuse(`${name} must be an object`)
    for (const [k, v] of Object.entries(entry)) {
      if (!KEYS.includes(k)) refuse(`unknown key "${name}.${k}"`)
      if (typeof v !== 'string' || v === '') refuse(`${name}.${k} must be a non-empty string`)
    }
    for (const k of REQUIRED) if (entry[k] === undefined) refuse(`${name}.${k} is missing`)
  }
  return json as unknown as State
}

const sorted = <T>(o: Record<string, T>): Record<string, T> =>
  Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)))

/** Writes only when the bytes differ, through a temp file, so a stopped run never leaves half a file. */
export function writeState(folderDir: string, state: State): void {
  const path = join(folderDir, STATE_FILE)
  const text = `${JSON.stringify(sorted(Object.fromEntries(Object.entries(state).map(([n, e]) => [n, sorted({ ...e })]))), null, 2)}\n`
  if (existsSync(path) && readFileSync(path, 'utf8') === text) return
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(`${path}.tmp`, text)
  renameSync(`${path}.tmp`, path)
}
