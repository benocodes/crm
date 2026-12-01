// The two instance keys every instance gets, Gmail or not ([[CHN737]] D12, [[CHN750]]): what `init`, both `setup` front-ends and the `upgrade`/`redeploy` runner share about them. They belong to the
// deployment, so they are Worker secrets whatever the connectors' source. Nothing here puts a value in a message: refusals and lines name the key and the file.
import { randomBytes } from 'node:crypto'
import { parseEnv } from 'node:util'
import { credentialsKeyOf } from '@vibase/api'
import { RemoteRefusal } from '../remote.js'
import type { EnvFileProbe } from './types.js'

export const INSTANCE_KEY_NAMES = ['OAUTH_STATE_SECRET', 'CREDENTIALS_KEY'] as const
export type InstanceKeyName = (typeof INSTANCE_KEY_NAMES)[number]
/** Never replaced, even with `--rotate-secrets`: stored credentials are encrypted under it ([[CHN5]] D4 owns rotation). */
export const NEVER_REPLACED = 'CREDENTIALS_KEY'
export const CREDENTIALS_KEY_RULE =
  'must be standard-alphabet, padded base64 that decodes to exactly 32 bytes (what the Worker accepts)'

/** A new value of either key: 32 random bytes, base64. */
export const newInstanceKey = (): string => randomBytes(32).toString('base64')

/** Why the Worker would reject a held `CREDENTIALS_KEY` (its own parser judges), or `null`. */
export const heldKeyProblem = (name: InstanceKeyName, value: string, file: string): string | null =>
  name === NEVER_REPLACED && credentialsKeyOf({ CREDENTIALS_KEY: value }).key === null
    ? `${name} in ${file} ${CREDENTIALS_KEY_RULE}`
    : null

/** The keys a secrets file's text holds with a non-blank value. */
export function heldInstanceKeys(text: string): Partial<Record<InstanceKeyName, string>> {
  const parsed = parseEnv(text)
  const held: Partial<Record<InstanceKeyName, string>> = {}
  for (const name of INSTANCE_KEY_NAMES) {
    const value = parsed[name]?.trim()
    if (value) held[name] = value
  }
  return held
}

export interface InstanceKeys {
  held: Partial<Record<InstanceKeyName, string>>
  /** The file as shown to the owner. */
  file: string
}

/** `setup`'s reading of the keys, before any command: a `CREDENTIALS_KEY` the Worker would reject is refused here, as the Gmail group's is. */
export function loadInstanceKeys(probe: EnvFileProbe): InstanceKeys {
  const held = heldInstanceKeys(probe.status === 'ok' ? (probe.text ?? '') : '')
  for (const name of INSTANCE_KEY_NAMES) {
    const problem = held[name] === undefined ? null : heldKeyProblem(name, held[name], probe.display)
    if (problem) throw new RemoteRefusal(problem)
  }
  return { held, file: probe.display }
}

export const isInstanceKey = (name: string): name is InstanceKeyName =>
  (INSTANCE_KEY_NAMES as readonly string[]).includes(name)

/** Whether `setup` puts an instance key: when the Worker lacks it, or on `--rotate-secrets` when the file holds a value and the key may be replaced ([[CHN750]] P1). */
export const instanceKeyDue = (name: InstanceKeyName, onWorker: boolean, inFile: boolean, rotate: boolean): boolean =>
  !onWorker || (rotate && inFile && name !== NEVER_REPLACED)

/** Whether `text` assigns `name`, to anything (a blank value included). */
export const assigned = (text: string, name: string): boolean =>
  new RegExp(`^\\s*(export\\s+)?${name}=`, 'm').test(text)

/** Said after a failed put: the file holds the only copy of a generated value, and the next run puts it. */
export const keptInFile = (names: readonly string[], file: string): string =>
  `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} in ${file}, the next run puts ${names.length === 1 ? 'it' : 'them'}`

/** The backup line, said when `CREDENTIALS_KEY` was generated. */
export const backupLine = (file: string): string =>
  `back up ${file}: losing CREDENTIALS_KEY makes stored credentials unreadable (connected mailboxes, webhook secrets)`
