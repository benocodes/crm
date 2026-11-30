// What a connector's settings are ([[CHN737]] D2) and how a secret one is sealed (D3). A definition is data: each setting's name, the environment name it stands for, whether it is secret and whether it is
// required. The loader reads it today; the owner endpoint (cycle c) shares it and the seal pair.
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

export const looksLikeGoogleClientId = (_v: string): boolean => false
export const GMAIL_CHECKS: Record<string, (value: string) => string | null> = {}
export function checkGmailSettings(
  _values: Record<string, string | undefined>,
  _stored: { secretStored: boolean },
): Array<{ setting: string; message: string }> {
  return []
}
