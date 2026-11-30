// The one source of the Gmail configuration ([[CHN737]] D4, D5). Every Gmail path (the connect, sync and delete operations, the OAuth callback, push, the rail's transport, the cron and each Workflow
// step) asks a loader on each use and keeps no copy of its answer.
import {
  gmailConfigNotice,
  gmailUnconfigured,
  parseGmailConfig,
  parsePushConfig,
  type GmailConfig,
  type PushConfig,
} from './config.js'

export interface GmailLoad {
  /** Where the settings came from ([[CHN737]] D4): the deployment's variables, the control database, or nowhere. */
  source: 'deployment' | 'database' | 'none'
  /** What `parseGmailConfig` says: null unless Gmail is configured. */
  config: GmailConfig | null
  /** Missing or malformed names, never a value. */
  problems: readonly string[]
  /** What `parsePushConfig` says: null unless the push settings are complete and well formed. */
  push: PushConfig | null
  pushProblems: readonly string[]
  /** Gmail configured, the `GMAIL_SYNC` binding present and push parsed. */
  pushOn: boolean
  unreadable?: true
}

export type StoredSettings = readonly { name: string; value: string; secret: boolean; keyVersion: number | null }[]

export interface GmailLoader {
  load(): Promise<GmailLoad>
}

/** What one use of the Gmail surface needs of an answer. */
export type GmailUse = Pick<GmailLoad, 'config' | 'push'>

/** [[CHN737]] D4: any of these (D2's table), non-blank, makes the deployment the source. The instance values (the state secret, the credentials key, `PUBLIC_BASE_URL`) do not. */
const DEPLOYMENT_NAMES = [
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GMAIL_TOPIC_NAME',
  'GMAIL_PUSH_SUBSCRIPTION',
  'GMAIL_PUSH_SERVICE_ACCOUNT',
] as const

/** The startup log lines of one load: the names of what is missing or malformed, never a value. Nothing configured at all is simply "off". */
function logNotices(answer: GmailLoad): void {
  if (answer.problems.length > 0 && !gmailUnconfigured(answer.problems))
    console.warn(gmailConfigNotice(answer.problems))
  if (answer.pushProblems.length > 0) console.warn(`[gmail] push is off: set or fix ${answer.pushProblems.join(', ')}`)
  else if (answer.push && !answer.pushOn)
    console.warn(
      `[gmail] push is off: ${answer.config ? 'the GMAIL_SYNC binding is missing' : 'Gmail is not configured'}`,
    )
}

/**
 * The loader over the deployment's variables: computed once, here (so its notices are logged once), and the same object on every call. With none of the source names set, the answer is that of an
 * empty environment.
 */
export function deploymentGmailLoader(
  env: Record<string, string | undefined>,
  options: { syncBound: boolean },
): GmailLoader {
  const deployed = DEPLOYMENT_NAMES.some((name) => (env[name]?.trim() ?? '') !== '')
  const values = deployed ? env : {}
  const gmail = parseGmailConfig(values)
  const push = parsePushConfig(values)
  const answer: GmailLoad = {
    source: deployed ? 'deployment' : 'none',
    config: gmail.config,
    problems: gmail.problems,
    push: push.config,
    pushProblems: push.problems,
    pushOn: gmail.config !== null && options.syncBound && push.config !== null,
  }
  logNotices(answer)
  return { load: async () => answer }
}

/** [[CHN747]] red stub. */
export function createGmailLoader(
  env: Record<string, string | undefined>,
  options: { syncBound: boolean; settings?: { read: () => Promise<StoredSettings>; clock?: () => Date } },
): GmailLoader & { invalidate(): void } {
  return { ...deploymentGmailLoader(env, options), invalidate: () => undefined }
}
