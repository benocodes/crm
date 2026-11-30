import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { sealSetting } from './connector-settings.js'
import { parseGmailConfig, parsePushConfig } from './config.js'
import { createGmailLoader, deploymentGmailLoader, type GmailLoad, type StoredSettings } from './gmail-loader.js'

// [[CHN737]] D4, D5 ([[CHN747]] group 4, P3-P5): the database source behind the loader, source by stored state, judged against today's parsers over the merged record; and the 30 s cache.
const KEY = new Uint8Array(32).fill(7)
const INSTANCE = {
  OAUTH_STATE_SECRET: 'state-secret',
  CREDENTIALS_KEY: Buffer.from(KEY).toString('base64'),
  PUBLIC_BASE_URL: 'https://w.test',
}
const DB_CLIENT = { id: 'db-client.apps.googleusercontent.com', secret: 'db-secret' }
const DB_PUSH = {
  topic_name: 'projects/db/topics/gmail.watch',
  push_subscription: 'projects/db/subscriptions/gmail.push',
  push_service_account: 'push@db.iam.gserviceaccount.com',
}
const UNREADABLE = 'connector_settings unreadable'
const MISMATCH = 'client_secret: sealed under another key; enter it again'

type Row = StoredSettings[number]
const plain = (name: string, value: string): Row => ({ name, value, secret: false, keyVersion: null })
let secretRow: Row, otherKeySecretRow: Row
beforeAll(async () => {
  const iv = new Uint8Array(12).fill(2)
  secretRow = { name: 'client_secret', ...(await sealSetting(KEY, 1, DB_CLIENT.secret, iv)) }
  otherKeySecretRow = { name: 'client_secret', ...(await sealSetting(new Uint8Array(32).fill(9), 1, 'x', iv)) }
})
const pair = () => [plain('client_id', DB_CLIENT.id), secretRow]
const completePush = () => Object.entries(DB_PUSH).map(([n, v]) => plain(n, v))

/** What the parsers and the `pushOn` rule give for a named record. */
const parsed = (record: Record<string, string>, syncBound = true) => {
  const gmail = parseGmailConfig(record)
  const push = parsePushConfig(record)
  return {
    config: gmail.config,
    problems: gmail.problems,
    push: push.config,
    pushProblems: push.problems,
    pushOn: gmail.config !== null && syncBound && push.config !== null,
  }
}
const withPair = () => ({ ...INSTANCE, GOOGLE_CLIENT_ID: DB_CLIENT.id, GOOGLE_CLIENT_SECRET: DB_CLIENT.secret })
const PUSH_RECORD = {
  GMAIL_TOPIC_NAME: DB_PUSH.topic_name,
  GMAIL_PUSH_SUBSCRIPTION: DB_PUSH.push_subscription,
  GMAIL_PUSH_SERVICE_ACCOUNT: DB_PUSH.push_service_account,
}

interface State {
  rows: () => StoredSettings
  expected: () => Omit<GmailLoad, 'source'>
  configured: boolean
}
const STATES: Record<string, State> = {
  'no rows': { rows: () => [], expected: () => parsed({}), configured: false },
  'the client pair only': { rows: pair, expected: () => parsed(withPair()), configured: true },
  'the pair and complete push': {
    rows: () => [...pair(), ...completePush()],
    expected: () => parsed({ ...withPair(), ...PUSH_RECORD }),
    configured: true,
  },
  'incomplete push': {
    rows: () => [...pair(), plain('topic_name', DB_PUSH.topic_name)],
    expected: () => parsed({ ...withPair(), GMAIL_TOPIC_NAME: DB_PUSH.topic_name }),
    configured: true,
  },
  'a mismatched-key secret': {
    rows: () => [plain('client_id', DB_CLIENT.id), otherKeySecretRow],
    expected: () => {
      const base = parsed({ ...INSTANCE, GOOGLE_CLIENT_ID: DB_CLIENT.id })
      return { ...base, problems: [...base.problems, MISMATCH] }
    },
    configured: false,
  },
  'an unknown row beside the pair': {
    rows: () => [...pair(), plain('colour', 'UNKNOWN_VALUE_CANARY')],
    expected: () => parsed(withPair()),
    configured: true,
  },
  'a secret stored plain': {
    rows: () => [plain('client_id', DB_CLIENT.id), plain('client_secret', 'PLAIN_STORED_CANARY')],
    expected: () => {
      const base = parsed({ ...INSTANCE, GOOGLE_CLIENT_ID: DB_CLIENT.id })
      return { ...base, problems: [...base.problems, 'client_secret: stored unsealed; enter it again'] }
    },
    configured: false,
  },
}
const DEPLOYMENT_NAMES = [
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GMAIL_TOPIC_NAME',
  'GMAIL_PUSH_SUBSCRIPTION',
  'GMAIL_PUSH_SERVICE_ACCOUNT',
]

let lines: string[]
const spy = () => {
  lines = []
  for (const k of ['log', 'info', 'warn', 'error'] as const)
    vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
}
afterEach(() => vi.restoreAllMocks())

describe.each(Object.entries(STATES))('stored: %s', (_name, state) => {
  it('no deployment name: the database answer is the parsers’ over the merged record, one read', async () => {
    spy()
    const read = vi.fn(async () => state.rows())
    const answer = await createGmailLoader(INSTANCE, { syncBound: true, settings: { read } }).load()
    expect(answer).toEqual({ source: 'database', ...state.expected() })
    expect(answer.config !== null).toBe(state.configured)
    expect(read).toHaveBeenCalledTimes(1)
    expect(lines.join('\n')).not.toMatch(/CANARY|db-secret/)
  })

  it.each(DEPLOYMENT_NAMES)('%s alone: the deployment’s answer, and no control query', async (name) => {
    spy()
    const env = { ...INSTANCE, [name]: 'x' }
    const read = vi.fn(async () => state.rows())
    const loader = createGmailLoader(env, { syncBound: true, settings: { read } })
    const answer = await loader.load()
    await loader.load()
    loader.invalidate()
    expect(await loader.load()).toEqual(answer)
    expect(answer).toEqual({ source: 'deployment', ...parsed(env) })
    expect(answer).toEqual(await deploymentGmailLoader(env, { syncBound: true }).load())
    expect(read).not.toHaveBeenCalled()
  })
})

describe('the database source (D5, P3, P4)', () => {
  const load = (rows: StoredSettings, env: Record<string, string> = INSTANCE, syncBound = true) =>
    createGmailLoader(env, { syncBound, settings: { read: async () => rows } }).load()

  it('with no settings source the answer stays source none (P3)', async () => {
    expect((await createGmailLoader(INSTANCE, { syncBound: true }).load()).source).toBe('none')
  })

  it('zero rows: the problems of an empty record, and no notice', async () => {
    spy()
    const answer = await load([])
    expect(answer.problems).toEqual([
      'GOOGLE_CLIENT_ID',
      'GOOGLE_CLIENT_SECRET',
      'OAUTH_STATE_SECRET',
      'CREDENTIALS_KEY',
    ])
    expect(lines).toEqual([])
  })

  it('instance values come only from the environment, never from rows; unknown rows are logged by name', async () => {
    spy()
    const rows = [
      ...pair(),
      plain('OAUTH_STATE_SECRET', 'ROW_STATE_CANARY'),
      plain('public_base_url', 'https://row.example.test'),
    ]
    const answer = await load(rows)
    expect(answer.config).toMatchObject({ stateSecret: 'state-secret', publicBaseUrl: 'https://w.test' })
    expect(lines).toEqual([
      '[gmail] ignoring an unknown connector setting: OAUTH_STATE_SECRET',
      '[gmail] ignoring an unknown connector setting: public_base_url',
    ])
    const without = await load(pair(), { CREDENTIALS_KEY: INSTANCE.CREDENTIALS_KEY })
    expect(without.config).toBeNull()
    expect(without.problems).toEqual(['OAUTH_STATE_SECRET'])
  })

  it('every instance value reaches the parsers from the environment', async () => {
    const env = {
      ...INSTANCE,
      CREDENTIALS_KEY_VERSION: '1',
      CONNECT_RETURN_URL: 'https://app.test/back',
      GMAIL_BACKFILL_DAYS: '7',
      ATTACHMENT_MAX_BYTES: '1000',
    }
    expect((await load(pair(), env)).config).toMatchObject({
      keyVersion: 1,
      returnUrl: 'https://app.test/back',
      backfillDays: 7,
      attachmentMaxBytes: 1000,
    })
  })

  it('a plain setting stored sealed is a named problem for that setting, its text unused', async () => {
    const rows = [{ ...plain('client_id', 'SEALED_CANARY'), secret: true, keyVersion: 1 }, secretRow]
    const answer = await load(rows)
    expect(answer.config).toBeNull()
    expect(answer.problems).toContain('client_id: stored sealed; enter it again')
    expect(JSON.stringify(answer)).not.toContain('SEALED_CANARY')
  })

  it('a mis-stored push setting leaves Gmail configured and names itself among the push problems', async () => {
    const rows = [
      ...pair(),
      { ...plain('topic_name', 'SEALED_CANARY'), secret: true, keyVersion: 1 },
      plain('push_subscription', DB_PUSH.push_subscription),
      plain('push_service_account', DB_PUSH.push_service_account),
    ]
    const answer = await load(rows)
    expect(answer.config).not.toBeNull()
    expect(answer.problems).toEqual([])
    expect(answer.push).toBeNull()
    expect(answer.pushProblems).toEqual(['GMAIL_TOPIC_NAME', 'topic_name: stored sealed; enter it again'])
  })

  it('complete push without the GMAIL_SYNC binding: pushOn false', async () => {
    const answer = await load([...pair(), ...completePush()], INSTANCE, false)
    expect(answer.push).not.toBeNull()
    expect(answer.pushOn).toBe(false)
  })
})

describe('the cache (P5)', () => {
  const T0 = Date.parse('2026-12-01T10:00:00.000Z')
  function harness(readRows: () => Promise<StoredSettings>) {
    let ms = T0
    const read = vi.fn(readRows)
    const loader = createGmailLoader(INSTANCE, {
      syncBound: true,
      settings: { read, clock: () => new Date(ms) },
    })
    return { loader, read, at: (n: number) => (ms = T0 + n) }
  }

  it('a second call inside 30 s makes no query and logs nothing; at 30 s it reads again', async () => {
    spy()
    let rows: StoredSettings = [plain('client_id', DB_CLIENT.id)]
    const h = harness(async () => rows)
    const first = await h.loader.load()
    expect(first.config).toBeNull()
    const logged = lines.length
    expect(logged).toBeGreaterThan(0)
    rows = pair()
    h.at(29_999)
    expect(await h.loader.load()).toBe(first)
    expect(h.read).toHaveBeenCalledTimes(1)
    expect(lines).toHaveLength(logged)
    h.at(30_000)
    expect((await h.loader.load()).config).not.toBeNull()
    expect(h.read).toHaveBeenCalledTimes(2)
  })

  it('each real read logs its notices once', async () => {
    spy()
    const h = harness(async () => [plain('client_id', DB_CLIENT.id)])
    await h.loader.load()
    await h.loader.load()
    h.at(30_000)
    await h.loader.load()
    await h.loader.load()
    expect(lines).toEqual(Array(2).fill('[gmail] Gmail connections are not available: set or fix GOOGLE_CLIENT_SECRET'))
  })

  it('the 30 s run from the read’s completion, not its start', async () => {
    let ms = T0
    const read = vi.fn(async () => {
      ms += 20_000
      return pair()
    })
    const loader = createGmailLoader(INSTANCE, { syncBound: true, settings: { read, clock: () => new Date(ms) } })
    await loader.load()
    ms = T0 + 49_999
    await loader.load()
    expect(read).toHaveBeenCalledTimes(1)
    ms = T0 + 50_000
    await loader.load()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('invalidate() forces the next call to read', async () => {
    let rows: StoredSettings = []
    const h = harness(async () => rows)
    expect((await h.loader.load()).config).toBeNull()
    rows = pair()
    h.loader.invalidate()
    expect((await h.loader.load()).config).not.toBeNull()
    expect(h.read).toHaveBeenCalledTimes(2)
  })

  it('invalidate() during a read: that read’s answer is not kept', async () => {
    let release!: (rows: StoredSettings) => void
    let calls = 0
    const h = harness(() =>
      ++calls === 1 ? new Promise<StoredSettings>((r) => (release = r)) : Promise.resolve(pair()),
    )
    const stale = h.loader.load()
    h.loader.invalidate()
    release([])
    expect((await stale).config).toBeNull()
    expect((await h.loader.load()).config).not.toBeNull()
    expect(h.read).toHaveBeenCalledTimes(2)
  })

  it('a failed read answers unreadable, logs its name only, is not kept, and the next call reads', async () => {
    spy()
    let fail = true
    const h = harness(async () => {
      if (fail) throw new RangeError('ERROR_TEXT_CANARY')
      return pair()
    })
    expect(await h.loader.load()).toEqual({
      source: 'database',
      config: null,
      problems: [UNREADABLE],
      push: null,
      pushProblems: [],
      pushOn: false,
      unreadable: true,
    })
    expect(lines).toEqual([`[gmail] ${UNREADABLE}: RangeError`])
    expect((await h.loader.load()).unreadable).toBe(true)
    expect(h.read).toHaveBeenCalledTimes(2)
    fail = false
    const good = await h.loader.load()
    expect(good.config).not.toBeNull()
    expect(good).not.toHaveProperty('unreadable')
    expect(h.read).toHaveBeenCalledTimes(3)
  })

  it('a readable "not configured" carries no unreadable marker', async () => {
    expect(await harness(async () => []).loader.load()).not.toHaveProperty('unreadable')
  })
})
