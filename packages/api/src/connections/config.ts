// The Gmail surface's configuration ([[CHN5]] D58, "Configuration"). The surface is configured when the four required values are set and
// `CREDENTIALS_KEY` decodes (base64) to exactly 32 bytes; anything else is a problem NAMED here, never a value (the notice is logged).

import { ATTACHMENT_MAX_BYTES } from '../messaging/store-content.js'
import { PUSH_PATH } from '../channels/gmail/push.js'

export interface GmailConfig {
  clientId: string
  clientSecret: string
  stateSecret: string
  /** The AES-256 key, decoded. */
  credentialsKey: Uint8Array
  /** `CREDENTIALS_KEY_VERSION`, default 1: stored beside each ciphertext so a key can rotate. */
  keyVersion: number
  /** `PUBLIC_BASE_URL` without a trailing slash; null when unset (the redirect URI then uses the request's origin). */
  publicBaseUrl: string | null
  /** `CONNECT_RETURN_URL`: where the callback redirects; null shows the built-in page ([[CHN5]] D32). */
  returnUrl: string | null
  /** `GMAIL_BACKFILL_DAYS`, default 30 ([[CHN5]] D71). */
  backfillDays: number
  /** `ATTACHMENT_MAX_BYTES`, default 50 MiB ([[CORE25]] D38). */
  attachmentMaxBytes: number
}

const REQUIRED = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'OAUTH_STATE_SECRET', 'CREDENTIALS_KEY'] as const

const present = (v: string | undefined): v is string => typeof v === 'string' && v.trim() !== ''

/** base64 (standard alphabet, padded) to bytes; null when it is not base64. */
export function decodeBase64(text: string): Uint8Array | null {
  const t = text.trim()
  if (t.length === 0 || t.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(t)) return null
  try {
    return Uint8Array.from(atob(t), (c) => c.charCodeAt(0))
  } catch {
    return null
  }
}

/** The sealing key and its version as the Worker's variables give them: `key` is null unless `CREDENTIALS_KEY` decodes to 32 bytes, `keyVersion` (default 1) null when `CREDENTIALS_KEY_VERSION` is malformed. */
export function credentialsKeyOf(env: Record<string, string | undefined>): {
  key: Uint8Array | null
  keyVersion: number | null
} {
  const decoded = present(env.CREDENTIALS_KEY) ? decodeBase64(env.CREDENTIALS_KEY) : null
  const version = env.CREDENTIALS_KEY_VERSION?.trim()
  return {
    key: decoded?.length === 32 ? decoded : null,
    keyVersion: version === undefined ? 1 : /^[1-9]\d{0,8}$/.test(version) ? Number(version) : null,
  }
}

/** Reads the Gmail configuration from the Worker's variables. `config` is null unless every required value is set and well formed. */
export function parseGmailConfig(env: Record<string, string | undefined>): {
  config: GmailConfig | null
  problems: string[]
} {
  const problems: string[] = REQUIRED.filter((name) => !present(env[name]))
  const { key, keyVersion } = credentialsKeyOf(env)
  if (present(env.CREDENTIALS_KEY) && key === null) problems.push('CREDENTIALS_KEY')
  if (keyVersion === null) problems.push('CREDENTIALS_KEY_VERSION')
  const positive = (name: 'GMAIL_BACKFILL_DAYS' | 'ATTACHMENT_MAX_BYTES', fallback: number): number => {
    const raw = env[name]
    if (raw === undefined) return fallback
    const t = raw.trim()
    if (!/^[1-9]\d{0,8}$/.test(t)) {
      problems.push(name)
      return fallback
    }
    return Number(t)
  }
  const backfillDays = positive('GMAIL_BACKFILL_DAYS', 30)
  const attachmentMaxBytes = positive('ATTACHMENT_MAX_BYTES', ATTACHMENT_MAX_BYTES)
  if (problems.length > 0) return { config: null, problems: [...new Set(problems)] }
  return {
    config: {
      clientId: env.GOOGLE_CLIENT_ID!.trim(),
      clientSecret: env.GOOGLE_CLIENT_SECRET!,
      stateSecret: env.OAUTH_STATE_SECRET!,
      credentialsKey: key!,
      keyVersion: keyVersion!,
      publicBaseUrl: present(env.PUBLIC_BASE_URL) ? env.PUBLIC_BASE_URL.trim().replace(/\/+$/, '') : null,
      returnUrl: present(env.CONNECT_RETURN_URL) ? env.CONNECT_RETURN_URL.trim() : null,
      backfillDays,
      attachmentMaxBytes,
    },
    problems: [],
  }
}

/** The startup log line: the names of the missing or malformed variables, never a value. */
export function gmailConfigNotice(problems: readonly string[]): string {
  return `[gmail] Gmail connections are not available: set or fix ${problems.join(', ')}`
}

/** True when none of the required values is set at all: Gmail is simply off, which is not worth a log line. */
export const gmailUnconfigured = (problems: readonly string[]): boolean =>
  REQUIRED.every((name) => problems.includes(name))

/** What push needs beyond Gmail itself ([[CHN5]] D87). */
export interface PushConfig {
  topicName: string
  subscription: string
  /** Lowercase. */
  serviceAccount: string
  /** `PUBLIC_BASE_URL` without a trailing slash. */
  publicBaseUrl: string
  /** The OIDC `aud` Pub/Sub puts in its token: `<publicBaseUrl>${PUSH_PATH}`. */
  audience: string
}
export const PUSH_VARS = [
  'GMAIL_TOPIC_NAME',
  'GMAIL_PUSH_SUBSCRIPTION',
  'GMAIL_PUSH_SERVICE_ACCOUNT',
  'PUBLIC_BASE_URL',
] as const

const PUSH_RULES: Record<(typeof PUSH_VARS)[number], (v: string) => boolean> = {
  GMAIL_TOPIC_NAME: (v) => /^projects\/[^/\s]+\/topics\/[^/\s]+$/.test(v),
  GMAIL_PUSH_SUBSCRIPTION: (v) => /^projects\/[^/\s]+\/subscriptions\/[^/\s]+$/.test(v),
  GMAIL_PUSH_SERVICE_ACCOUNT: (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v),
  // `https`, or `http://localhost` for local development; a trailing slash is dropped; no path, query or fragment: the audience is `<base>${PUSH_PATH}` exactly.
  PUBLIC_BASE_URL: (v) => {
    try {
      const u = new URL(v)
      const originOnly =
        u.pathname.replace(/\/+$/, '') === '' &&
        u.search === '' &&
        u.hash === '' &&
        u.username === '' &&
        u.password === ''
      return originOnly && (u.protocol === 'https:' || (u.protocol === 'http:' && u.hostname === 'localhost'))
    } catch {
      return false
    }
  },
}
/** Whether one push variable's value is well formed: the one rule `parsePushConfig` and `setup:remote` share ([[CHN5]] D87, D71's rule). */
export const isValidPushVar = (name: (typeof PUSH_VARS)[number], value: string): boolean =>
  PUSH_RULES[name](value.trim())

/**
 * Reads the push configuration ([[CHN5]] D87). Push is *configured* when any of the three `GMAIL_*` values is set (`PUBLIC_BASE_URL` alone is the redirect
 * base, not push). A configured set with a value missing or malformed is a problem NAMED here, never a value; `config` is non-null only for a complete,
 * well formed set. Whether push is *on* also needs Gmail itself and the `GMAIL_SYNC` binding: the composition decides that.
 */
export function parsePushConfig(env: Record<string, string | undefined>): {
  config: PushConfig | null
  configured: boolean
  problems: string[]
} {
  const configured = PUSH_VARS.slice(0, 3).some((n) => present(env[n]))
  if (!configured) return { config: null, configured: false, problems: [] }
  const problems = PUSH_VARS.filter((n) => !present(env[n]) || !isValidPushVar(n, env[n]!))
  if (problems.length > 0) return { config: null, configured: true, problems }
  const base = env.PUBLIC_BASE_URL!.trim().replace(/\/+$/, '')
  return {
    config: {
      topicName: env.GMAIL_TOPIC_NAME!.trim(),
      subscription: env.GMAIL_PUSH_SUBSCRIPTION!.trim(),
      serviceAccount: env.GMAIL_PUSH_SERVICE_ACCOUNT!.trim().toLowerCase(),
      publicBaseUrl: base,
      audience: `${base}${PUSH_PATH}`,
    },
    configured: true,
    problems: [],
  }
}
