import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  GMAIL_CHECKS,
  GMAIL_DEFINITION,
  checkGmailSettings,
  looksLikeGoogleClientId,
  openSecret,
  sealSetting,
} from './connector-settings.js'
import { createGmailLoader } from './gmail-loader.js'
import { openToken } from './credentials.js'

// [[CHN737]] D2, D3 ([[CHN747]] group 3, P2): Gmail's definition and the one seal/open pair for a secret setting.
const KEY = new Uint8Array(32).fill(7)
const OTHER_KEY = new Uint8Array(32).fill(8)
const SECRET = 'PLAINTEXT_CANARY_client_secret'
const IV = new Uint8Array(12).fill(1)
const NAMED = 'client_secret: sealed under another key; enter it again'
const ENV = (over: Record<string, string> = {}) => ({
  OAUTH_STATE_SECRET: 'state-secret',
  CREDENTIALS_KEY: Buffer.from(KEY).toString('base64'),
  ...over,
})

afterEach(() => vi.restoreAllMocks())

describe('Gmail’s definition (D2)', () => {
  it('declares the five settings with environment names, secrecy and requiredness', () => {
    expect(GMAIL_DEFINITION).toEqual({
      connector: 'gmail',
      settings: [
        { name: 'client_id', env: 'GOOGLE_CLIENT_ID', secret: false, required: true },
        { name: 'client_secret', env: 'GOOGLE_CLIENT_SECRET', secret: true, required: true },
        { name: 'topic_name', env: 'GMAIL_TOPIC_NAME', secret: false, required: false },
        { name: 'push_subscription', env: 'GMAIL_PUSH_SUBSCRIPTION', secret: false, required: false },
        { name: 'push_service_account', env: 'GMAIL_PUSH_SERVICE_ACCOUNT', secret: false, required: false },
      ],
    })
  })
})

describe('sealing (D3)', () => {
  const sealed = async (version: number) => ({
    name: 'client_secret',
    ...(await sealSetting(KEY, version, SECRET, IV)),
  })

  it('stores sealToken’s text with the key version, and round-trips under the same key and version', async () => {
    const row = await sealed(3)
    expect(row).toMatchObject({ secret: true, keyVersion: 3 })
    expect(row.value).not.toContain(SECRET)
    expect(await openToken(KEY, row.value)).toBe(SECRET)
    expect(await openSecret(KEY, 3, row)).toEqual({ value: SECRET })
  })

  it.each([
    ['another key version, the same key', KEY, 4],
    ['another key, the same version', OTHER_KEY, 3],
    ['no usable key', null, 3],
    ['no usable key version', KEY, null],
  ])('%s: the named problem, holding neither text', async (_label, key, version) => {
    const row = await sealed(3)
    const out = await openSecret(key, version, row)
    expect(out).toEqual({ problem: NAMED })
    expect(JSON.stringify(out)).not.toContain(row.value)
    expect(JSON.stringify(out)).not.toContain(SECRET)
  })

  it('a damaged text is the same named problem', async () => {
    expect(await openSecret(KEY, 3, { ...(await sealed(3)), value: 'bm90IGEgc2VhbGVkIHRleHQ' })).toEqual({
      problem: NAMED,
    })
  })

  it.each<[string, Record<string, string>, number, Uint8Array]>([
    ['another CREDENTIALS_KEY_VERSION', { CREDENTIALS_KEY_VERSION: '2' }, 1, KEY],
    ['another key, the same version', { CREDENTIALS_KEY: Buffer.from(OTHER_KEY).toString('base64') }, 1, KEY],
  ])('%s: Gmail is not configured, and no log or answer holds either text', async (_label, over, version, key) => {
    const lines: string[] = []
    for (const k of ['log', 'info', 'warn', 'error'] as const)
      vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
    const secret = await sealSetting(key, version, SECRET, IV)
    const rows = [
      { name: 'client_id', value: 'fake.apps.googleusercontent.com', secret: false, keyVersion: null },
      { name: 'client_secret', ...secret },
    ]
    const answer = await createGmailLoader(ENV(over), {
      syncBound: true,
      settings: { read: async () => rows },
    }).load()
    expect(answer.source).toBe('database')
    expect(answer.config).toBeNull()
    expect(answer.problems).toContain(NAMED)
    const everything = JSON.stringify(answer) + lines.join('\n')
    expect(everything).not.toContain(SECRET)
    expect(everything).not.toContain(secret.value)
    expect(lines.some((l) => l.includes(NAMED))).toBe(true)
  })

  it('the version that sealed it configures Gmail with the plaintext', async () => {
    const rows = [
      { name: 'client_id', value: 'fake.apps.googleusercontent.com', secret: false, keyVersion: null },
      { name: 'client_secret', ...(await sealSetting(KEY, 2, SECRET, IV)) },
    ]
    const answer = await createGmailLoader(ENV({ CREDENTIALS_KEY_VERSION: '2' }), {
      syncBound: true,
      settings: { read: async () => rows },
    }).load()
    expect(answer.config).toMatchObject({ clientSecret: SECRET, keyVersion: 2 })
    expect(answer.problems).toEqual([])
  })
})

// [[CHN737]] D2's "Check" column, one function per setting (737.45, [[CHN748]] group 2). A message names the setting and never holds the value.
describe('Gmail’s checks (D2)', () => {
  const GOOD = {
    client_id: 'abc.apps.googleusercontent.com',
    client_secret: 'GOCSPX-fine',
    topic_name: 'projects/p/topics/t',
    push_subscription: 'projects/p/subscriptions/s',
    push_service_account: 'push@p.iam.gserviceaccount.com',
  }

  it('has one check per defined setting, and each accepts a good value', () => {
    expect(Object.keys(GMAIL_CHECKS)).toEqual(GMAIL_DEFINITION.settings.map((s) => s.name))
    for (const [name, value] of Object.entries(GOOD)) expect(GMAIL_CHECKS[name]!(value), name).toBeNull()
  })

  it.each([
    ['client_id', 'SUBMITTED-id', 'client_id: does not end in .apps.googleusercontent.com'],
    ['client_secret', '', 'client_secret: must not be empty'],
    ['client_secret', 'SUBMITTED.apps.googleusercontent.com', 'client_secret: looks like a client ID'],
    ['topic_name', 'SUBMITTED', 'topic_name: must look like projects/<project>/topics/<topic>'],
    [
      'push_subscription',
      'projects/p/topics/t',
      'push_subscription: must look like projects/<project>/subscriptions/<subscription>',
    ],
    ['push_service_account', 'SUBMITTED', 'push_service_account: must be an email address'],
  ])('%s refuses a bad value, naming the setting and not the value', (name, value, message) => {
    const out = GMAIL_CHECKS[name]!(value)
    expect(out).toContain(message)
    if (value) expect(out).not.toContain(value)
  })

  it('a whole write: required settings, a kept secret, and the push trio all or none', () => {
    const settings = { client_id: GOOD.client_id }
    expect(checkGmailSettings(GOOD, { secretStored: false })).toEqual([])
    expect(checkGmailSettings(settings, { secretStored: true })).toEqual([])
    expect(checkGmailSettings({}, { secretStored: false }).map((p) => p.setting)).toEqual([
      'client_id',
      'client_secret',
    ])
    const partial = checkGmailSettings(
      { ...settings, push_subscription: GOOD.push_subscription },
      { secretStored: true },
    )
    expect(partial.map((p) => p.setting)).toEqual(['topic_name', 'push_service_account'])
    for (const p of partial)
      expect(p.message).toBe(`${p.setting}: the three push settings go together: set all of them or none`)
  })

  it('the client id rule setup shares', () => {
    expect([looksLikeGoogleClientId(' x.apps.googleusercontent.com '), looksLikeGoogleClientId('x')]).toEqual([
      true,
      false,
    ])
  })
})
