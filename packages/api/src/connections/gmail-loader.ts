// The one source of the Gmail configuration ([[CHN737]] D4, D5). Every Gmail path (the connect, sync and delete operations, the OAuth callback, push, the rail's transport, the cron and each Workflow
// step) asks a loader on each use and keeps no copy of its answer.
import {
  credentialsKeyOf,
  gmailConfigNotice,
  gmailUnconfigured,
  parseGmailConfig,
  parsePushConfig,
  type GmailConfig,
  type PushConfig,
} from './config.js'
import { GMAIL_DEFINITION, openSecret } from './connector-settings.js'

export interface GmailLoad {
  /** Where the settings came from ([[CHN737]] D4): the deployment's variables, the control database, or nowhere (a loader with no settings source). */
  source: 'deployment' | 'database' | 'none'
  /** What `parseGmailConfig` says: null unless Gmail is configured. */
  config: GmailConfig | null
  /** Missing or malformed names (and a stored setting's own problem), never a value. */
  problems: readonly string[]
  /** What `parsePushConfig` says: null unless the push settings are complete and well formed. */
  push: PushConfig | null
  pushProblems: readonly string[]
  /** Gmail configured, the `GMAIL_SYNC` binding present and push parsed. */
  pushOn: boolean
  /** The stored settings could not be read: nothing is known, which is not "not configured". No path may end work for good on it ([[CHN737]] D5, review 737.52). */
  unreadable?: true
}

export interface GmailLoader {
  load(): Promise<GmailLoad>
}

/** What one use of the Gmail surface needs of an answer. */
export type GmailUse = Pick<GmailLoad, 'config' | 'push' | 'unreadable'>

/** A connector's stored rows as the control store returns them: a secret's `value` is its sealed text. */
export type StoredSettings = readonly {
  name: string
  value: string
  secret: boolean
  keyVersion: number | null
}[]

/** [[CHN737]] D4: any of these (D2's table), non-blank, makes the deployment the source. The instance values (the state secret, the credentials key, `PUBLIC_BASE_URL`) do not. */
const DEPLOYMENT_NAMES = GMAIL_DEFINITION.settings.map((s) => s.env)

/** [[CHN737]] D2: these stay the Worker's own values whatever the source; the database never holds them. */
const INSTANCE_NAMES = [
  'CREDENTIALS_KEY',
  'CREDENTIALS_KEY_VERSION',
  'OAUTH_STATE_SECRET',
  'PUBLIC_BASE_URL',
  'CONNECT_RETURN_URL',
  'GMAIL_BACKFILL_DAYS',
  'ATTACHMENT_MAX_BYTES',
] as const

/** How long one isolate keeps what it read from the database ([[CHN737]] D5). */
const DATABASE_TTL_MS = 30_000
const UNREADABLE = 'connector_settings unreadable'

/** [[CHN737]] D4: whether the deployment's variables are Gmail's source. */
export const deploys = (env: Record<string, string | undefined>): boolean =>
  DEPLOYMENT_NAMES.some((name) => (env[name]?.trim() ?? '') !== '')

/** The log lines of one load: the names of what is missing or malformed, never a value. Nothing configured at all is simply "off". */
function logNotices(answer: GmailLoad): void {
  if (answer.problems.length > 0 && !gmailUnconfigured(answer.problems))
    console.warn(gmailConfigNotice(answer.problems))
  if (answer.pushProblems.length > 0) console.warn(`[gmail] push is off: set or fix ${answer.pushProblems.join(', ')}`)
  else if (answer.push && !answer.pushOn)
    console.warn(
      `[gmail] push is off: ${answer.config ? 'the GMAIL_SYNC binding is missing' : 'Gmail is not configured'}`,
    )
}

/** What the parsers and the `pushOn` rule say of a named record, plus the problems of stored settings that could not go into it. */
function judge(
  source: GmailLoad['source'],
  record: Record<string, string | undefined>,
  syncBound: boolean,
  stored: { problems: readonly string[]; pushProblems: readonly string[] } = { problems: [], pushProblems: [] },
): GmailLoad {
  const gmail = parseGmailConfig(record)
  const push = parsePushConfig(record)
  return {
    source,
    config: gmail.config,
    problems: [...gmail.problems, ...stored.problems],
    push: push.config,
    pushProblems: [...push.problems, ...stored.pushProblems],
    pushOn: gmail.config !== null && syncBound && push.config !== null,
  }
}

/**
 * The loader over the deployment's variables: computed once, here (so its notices are logged once), and the same object on every call. With none of the source names set, the answer is that of an
 * empty environment.
 */
export function deploymentGmailLoader(
  env: Record<string, string | undefined>,
  options: { syncBound: boolean },
): GmailLoader {
  const deployed = deploys(env)
  const answer = judge(deployed ? 'deployment' : 'none', deployed ? env : {}, options.syncBound)
  logNotices(answer)
  return { load: async () => answer }
}

/**
 * The database source's answer to one read: the definition's rows, secrets opened, merged with the instance values from the environment into the named record. A row the definition does not know is
 * ignored; one that cannot be used (stored with the wrong secrecy, or sealed under another key) leaves its name out of the record and states why, among the push problems for an optional setting. With
 * no row of the definition at all the record is empty, so an instance nobody has set up logs no notice, unless `instanceAlways` asks for the instance values anyway.
 */
async function fromRows(
  env: Record<string, string | undefined>,
  rows: StoredSettings,
  syncBound: boolean,
  instanceAlways = false,
): Promise<GmailLoad> {
  const { key, keyVersion } = credentialsKeyOf(env)
  const record: Record<string, string | undefined> = {}
  const problems: string[] = []
  const pushProblems: string[] = []
  let known = 0
  for (const row of rows) {
    const setting = GMAIL_DEFINITION.settings.find((s) => s.name === row.name)
    if (!setting) {
      console.warn(`[gmail] ignoring an unknown connector setting: ${row.name}`)
      continue
    }
    known++
    const refused = setting.required ? problems : pushProblems
    if (row.secret !== setting.secret) {
      refused.push(`${setting.name}: stored ${setting.secret ? 'unsealed' : 'sealed'}; enter it again`)
      continue
    }
    const opened = setting.secret ? await openSecret(key, keyVersion, row) : { value: row.value }
    if ('problem' in opened) refused.push(opened.problem)
    else record[setting.env] = opened.value
  }
  if (known > 0 || instanceAlways)
    for (const name of INSTANCE_NAMES) if (env[name] !== undefined) record[name] = env[name]
  return judge('database', record, syncBound, { problems, pushProblems })
}

/**
 * What one source says right now, for the owner's view ([[CHN737]] D8): judged from what the caller has just read, never from a loader's kept answer, and logging no notice. For the stored settings the
 * instance values are always merged, so an instance with no row names only what the owner can set.
 */
export function judgeGmailSource(
  env: Record<string, string | undefined>,
  source: { kind: 'deployment' } | { kind: 'database'; rows: StoredSettings },
  options: { syncBound: boolean },
): Promise<GmailLoad> {
  return source.kind === 'deployment'
    ? Promise.resolve(judge('deployment', env, options.syncBound))
    : fromRows(env, source.rows, options.syncBound, true)
}

/**
 * The loader over the stored settings ([[CHN737]] D5): read on first need and kept for the isolate for 30 seconds from the read's completion. A read that fails is not kept and answers `unreadable`.
 * `invalidate()` drops the copy, a read already under way included: whoever writes the settings calls it. No promise is shared between calls, because one request may not await another's I/O in workerd.
 */
function databaseGmailLoader(
  env: Record<string, string | undefined>,
  options: { syncBound: boolean },
  settings: GmailSettingsSource,
): InvalidatableGmailLoader {
  const clock = settings.clock ?? (() => new Date())
  let kept: { answer: GmailLoad; at: number } | undefined
  let generation = 0
  return {
    invalidate() {
      generation++
      kept = undefined
    },
    async load() {
      if (kept && clock().getTime() - kept.at < DATABASE_TTL_MS) return kept.answer
      const started = generation
      let rows: StoredSettings
      try {
        rows = await settings.read()
      } catch (err) {
        console.warn(`[gmail] ${UNREADABLE}: ${err instanceof Error ? err.name : 'error'}`)
        return {
          source: 'database',
          config: null,
          problems: [UNREADABLE],
          push: null,
          pushProblems: [],
          pushOn: false,
          unreadable: true,
        }
      }
      const answer = await fromRows(env, rows, options.syncBound)
      logNotices(answer)
      if (started === generation) kept = { answer, at: clock().getTime() }
      return answer
    },
  }
}

export interface GmailSettingsSource {
  /** Gmail's stored rows: one read of the control database, handed in as a function so this package names no control handle. */
  read: () => Promise<StoredSettings>
  clock?: () => Date
}
export interface InvalidatableGmailLoader extends GmailLoader {
  /** Drops what is kept, so the next call asks the source again. */
  invalidate(): void
}

/**
 * The loader a deployment is composed with ([[CHN737]] D4): the deployment's variables when they name Gmail (no database read, ever), else the stored settings when there is a source of them, else
 * nothing (`none`).
 */
export function createGmailLoader(
  env: Record<string, string | undefined>,
  options: { syncBound: boolean; settings?: GmailSettingsSource },
): InvalidatableGmailLoader {
  if (!deploys(env) && options.settings) return databaseGmailLoader(env, options, options.settings)
  return { ...deploymentGmailLoader(env, options), invalidate: () => undefined }
}
