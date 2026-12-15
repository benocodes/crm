// The instance-key half of the `upgrade`/`redeploy` runner ([[CHN737]] D12, [[CHN750]] P2, P3): which of the two keys the Worker lacks, where each comes from, and the one atomic append of the generated
// ones to the secrets file. The plan reads only; a key it could not put safely is a refusal before any remote write.
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { dirname } from 'node:path'
import {
  assigned,
  heldInstanceKeys,
  heldKeyProblem,
  INSTANCE_KEY_NAMES,
  type InstanceKeyName,
} from '../setup/instance-keys.js'
import { InstanceRefusal } from './types.js'

/** One key the Worker lacks. `held`: the secrets file's value; `undefined`: it is generated into the file. */
export interface DueKey {
  name: InstanceKeyName
  held: string | undefined
}

/** `file` is `null` when the run has no secrets file ([[OPS1044]] D5): a generated key goes straight into the Worker. */
export const keyPlanLines = (due: readonly DueKey[], file: string | null): string[] =>
  due.map(
    (k) =>
      `instance key to put: ${k.name} (${file === null ? 'generated into the Worker' : `${k.held === undefined ? 'generated into' : 'from'} ${file}`})`,
  )

/** [[OPS1044]] D5 (b): with no secrets file (a build, a button clone) every key the Worker lacks is generated into the Worker alone: nothing to read or write on disk. */
export const planWorkerKeys = (present: readonly string[]): DueKey[] =>
  INSTANCE_KEY_NAMES.filter((n) => !present.includes(n)).map((name) => ({ name, held: undefined }))

/** Why `path` cannot take an append: a read-only file is honoured although the write replaces it by rename, which only the folder's mode would stop. */
function checkWritable(path: string): void {
  if (existsSync(path)) {
    const target = realpathSync(path)
    accessSync(target, constants.W_OK)
    accessSync(dirname(target), constants.W_OK)
    return
  }
  let folder = dirname(path)
  while (!existsSync(folder) && folder !== dirname(folder)) folder = dirname(folder)
  accessSync(folder, constants.W_OK)
}

/** What the run will put, from the Worker's secret names and the secrets file's text. A present key is never due, so it is never replaced. */
export function planInstanceKeys(present: readonly string[], secretsText: string, file: string): DueKey[] {
  const held = heldInstanceKeys(secretsText)
  const due = INSTANCE_KEY_NAMES.filter((n) => !present.includes(n)).map((name) => ({ name, held: held[name] }))
  for (const k of due) {
    const problem = k.held === undefined ? null : heldKeyProblem(k.name, k.held, file)
    if (problem) throw new InstanceRefusal(problem)
  }
  const toGenerate = due.filter((k) => k.held === undefined).map((k) => k.name)
  if (toGenerate.length === 0) return due
  for (const name of toGenerate)
    if (assigned(secretsText, name))
      throw new InstanceRefusal(
        `${name} is already set in ${file} to a blank value, so a generated one cannot be added: remove that line`,
      )
  try {
    checkWritable(file)
  } catch {
    throw new InstanceRefusal(
      `${file} cannot be written, and ${toGenerate.join(', ')} must be generated into it: make it writable (mode 600)`,
    )
  }
  return due
}

/** Appends `NAME=value` lines in one atomic replacement at mode 600: the bytes already there are kept, a link stays a link, and a name already assigned is never overwritten. */
export function appendSecrets(path: string, entries: readonly (readonly [string, string])[]): void {
  checkWritable(path)
  const exists = existsSync(path)
  const target = exists ? realpathSync(path) : path
  const before = exists ? readFileSync(target) : Buffer.alloc(0)
  for (const [name] of entries)
    if (assigned(before.toString('utf8'), name)) throw new Error(`${name} is already set in ${path}`)
  const gap = before.length === 0 || before[before.length - 1] === 0x0a ? '' : '\n'
  const added = `${gap}${entries.map(([n, v]) => `${n}=${v}\n`).join('')}`
  if (!exists) mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const tmp = `${target}.${process.pid}.tmp`
  try {
    writeFileSync(tmp, Buffer.concat([before, Buffer.from(added)]), { mode: 0o600, flag: 'wx' })
    chmodSync(tmp, 0o600)
    renameSync(tmp, target)
  } catch (e) {
    rmSync(tmp, { force: true })
    throw e
  }
}
