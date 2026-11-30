// What a connector's settings are ([[CHN737]] D2) and how a secret one is sealed (D3). A definition is data: each setting's name, the environment name it stands for, whether it is secret and whether it is
// required; beside it, one check per setting. The loader, the owner endpoint and `setup` share the checks and the seal pair.
import { isValidPushVar } from './config.js'
import { openToken, sealToken } from './credentials.js'

export interface ConnectorSetting {
  /** The stored row's name. */
  name: string
  /** The Worker variable or secret that sets it when the deployment is the source ([[CHN737]] D4). */
  env: string
  secret: boolean
  required: boolean
}
export interface ConnectorDefinition {
  connector: string
  settings: readonly ConnectorSetting[]
}

export const GMAIL_DEFINITION: ConnectorDefinition = {
  connector: 'gmail',
  settings: [
    { name: 'client_id', env: 'GOOGLE_CLIENT_ID', secret: false, required: true },
    { name: 'client_secret', env: 'GOOGLE_CLIENT_SECRET', secret: true, required: true },
    { name: 'topic_name', env: 'GMAIL_TOPIC_NAME', secret: false, required: false },
    { name: 'push_subscription', env: 'GMAIL_PUSH_SUBSCRIPTION', secret: false, required: false },
    { name: 'push_service_account', env: 'GMAIL_PUSH_SERVICE_ACCOUNT', secret: false, required: false },
  ],
}

/** [[GH442]] item 3: every Google OAuth client ID ends in this. */
export const GOOGLE_CLIENT_ID_SUFFIX = '.apps.googleusercontent.com'
export const looksLikeGoogleClientId = (v: string): boolean => v.trim().endsWith(GOOGLE_CLIENT_ID_SUFFIX)
/** `setup`'s refusal text for a client ID that is not one, or `null`. Names the variable and the file, never the value. */
export const googleClientIdProblem = (name: string, v: string, file: string): string | null =>
  looksLikeGoogleClientId(v)
    ? null
    : `${name} in ${file} does not end in ${GOOGLE_CLIENT_ID_SUFFIX}: it is not a Google OAuth client ID (are the client ID and the client secret swapped?)`

const pushCheck =
  (setting: string, env: Parameters<typeof isValidPushVar>[0], rule: string) =>
  (value: string): string | null =>
    isValidPushVar(env, value) ? null : `${setting}: ${rule}`

/** [[CHN737]] D2's "Check" column, by setting name: what is wrong with a value, as a message that names the setting and never holds the value. */
export const GMAIL_CHECKS: Record<string, (value: string) => string | null> = {
  client_id: (v) =>
    looksLikeGoogleClientId(v)
      ? null
      : `client_id: does not end in ${GOOGLE_CLIENT_ID_SUFFIX}: it is not a Google OAuth client ID (are the client ID and the client secret swapped?)`,
  client_secret: (v) => {
    if (v.trim() === '') return 'client_secret: must not be empty'
    return looksLikeGoogleClientId(v)
      ? 'client_secret: looks like a client ID (are the client ID and the client secret swapped?)'
      : null
  },
  topic_name: pushCheck('topic_name', 'GMAIL_TOPIC_NAME', 'must look like projects/<project>/topics/<topic>'),
  push_subscription: pushCheck(
    'push_subscription',
    'GMAIL_PUSH_SUBSCRIPTION',
    'must look like projects/<project>/subscriptions/<subscription>',
  ),
  push_service_account: pushCheck('push_service_account', 'GMAIL_PUSH_SERVICE_ACCOUNT', 'must be an email address'),
}

export interface SettingProblem {
  setting: string
  message: string
}

/**
 * What stops a write of `values` (the settings it would leave set, an omitted one absent), in the definition's order: each value's own check, a required setting that would not exist (a stored secret is
 * kept, so it exists), and the optional settings, push's three, which go together ([[CHN5]] D87).
 */
export function checkGmailSettings(
  values: Record<string, string | undefined>,
  stored: { secretStored: boolean },
): SettingProblem[] {
  const together = GMAIL_DEFINITION.settings.filter((s) => !s.required)
  const anyTogether = together.some((s) => values[s.name] !== undefined)
  const problems: SettingProblem[] = []
  for (const { name, secret, required } of GMAIL_DEFINITION.settings) {
    const value = values[name]
    let message: string | null = null
    if (value !== undefined) message = GMAIL_CHECKS[name]!(value)
    else if (required) message = secret && stored.secretStored ? null : `${name}: required`
    else if (anyTogether) message = `${name}: the three push settings go together: set all of them or none`
    if (message !== null) problems.push({ setting: name, message })
  }
  return problems
}

/** Seals a secret setting under the credentials key ([[CHN737]] D3: [[CHN5]] D4's format, no associated data): the stored value and the key version beside it. `iv` is 12 fresh random bytes. */
export async function sealSetting(
  key: Uint8Array,
  keyVersion: number,
  plaintext: string,
  iv: Uint8Array,
): Promise<{ value: string; secret: true; keyVersion: number }> {
  return { value: await sealToken(key, plaintext, iv), secret: true, keyVersion }
}

/**
 * The inverse of `sealSetting` under the Worker's current key and version (null: the deployment has none usable). A secret sealed under another version, or that does not open, is a problem that names
 * the setting and holds neither the plaintext nor the sealed text.
 */
export async function openSecret(
  key: Uint8Array | null,
  keyVersion: number | null,
  row: { name: string; value: string; keyVersion: number | null },
): Promise<{ value: string } | { problem: string }> {
  const problem = { problem: `${row.name}: sealed under another key; enter it again` }
  if (key === null || keyVersion === null || row.keyVersion !== keyVersion) return problem
  try {
    return { value: await openToken(key, row.value) }
  } catch {
    return problem
  }
}
