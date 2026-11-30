import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { fakeR2Bucket } from '@vibase/api/test/objects'
import { type D1WorkerEnv } from './compose.js'
import { bootstrapD1, composeD1Worker, NOW, openWorkerD1, type WorkerD1 } from './test/kit.js'

// [[CHN737]] charter group 4 (P4): the Gmail startup notices come from the loader, once per isolate for the deployment source, however many apps one composed Worker builds
// (with recording on, the connect callback gets an app of its own).
const BASE = 'https://w.test'
const GMAIL_ENV = {
  GOOGLE_CLIENT_ID: 'fake-client-id.apps.test',
  GOOGLE_CLIENT_SECRET: 'fake-client-secret',
  OAUTH_STATE_SECRET: 'state-secret',
  CREDENTIALS_KEY: Buffer.from(new Uint8Array(32).fill(7)).toString('base64'),
}
const AHEAD = new Date(NOW.getTime() + 86_400_000).toISOString()

let w: WorkerD1
beforeAll(async () => {
  w = await openWorkerD1()
}, 30_000)
afterAll(() => w?.dispose())
beforeEach(async () => {
  await w.reset()
  await bootstrapD1(
    w.d1,
    { organizationName: 'Acme', agentName: 'bot', authOrgId: 'org_acme' },
    { now: NOW, newId: () => uuidv7(NOW) },
  )
})
afterEach(() => vi.restoreAllMocks())

/** Several requests, both crons and two recorded callbacks on one composed Worker; every `[gmail]` configuration line it logged. */
async function use(extra: Partial<D1WorkerEnv>): Promise<string[]> {
  const lines: string[] = []
  for (const k of ['log', 'info', 'warn', 'error'] as const)
    vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
  const wk = composeD1Worker(
    { DB: w.d1, AUTH_PROVIDER: '', BODIES: fakeR2Bucket(), GOOGLE_RECORDING_UNTIL: AHEAD, ...extra },
    { clock: () => NOW },
  )
  const get = (path: string) => wk.fetch(new Request(`${BASE}${path}`))
  await get('/meta/v1/me')
  await get('/meta/v1/connections')
  expect((await wk.fetch(new Request(`${BASE}/inbound/gmail`, { method: 'POST', body: '{}' }))).status).toBe(404)
  await wk.scheduled({ cron: '*/15 * * * *', scheduledTime: NOW.getTime() })
  await get('/oauth/callback/google')
  await get('/oauth/callback/google')
  await wk.scheduled({ cron: '* * * * *', scheduledTime: NOW.getTime() })
  return lines.filter((l) => l.startsWith('[gmail] Gmail connections') || l.startsWith('[gmail] push is off'))
}

describe('one composed Worker logs each Gmail notice once (P4)', () => {
  it('a malformed Gmail environment: the config notice exactly once, naming no value', async () => {
    expect(await use({ ...GMAIL_ENV, CREDENTIALS_KEY: 'not-a-key' })).toEqual([
      '[gmail] Gmail connections are not available: set or fix CREDENTIALS_KEY',
    ])
  })
  it('partial push: its "push is off" line once', async () => {
    expect(await use({ ...GMAIL_ENV, GMAIL_TOPIC_NAME: 'projects/p/topics/t' })).toEqual([
      '[gmail] push is off: set or fix GMAIL_PUSH_SUBSCRIPTION, GMAIL_PUSH_SERVICE_ACCOUNT, PUBLIC_BASE_URL',
    ])
  })
  it('complete push without the GMAIL_SYNC binding: the reason once', async () => {
    expect(
      await use({
        ...GMAIL_ENV,
        GMAIL_TOPIC_NAME: 'projects/p/topics/t',
        GMAIL_PUSH_SUBSCRIPTION: 'projects/p/subscriptions/s',
        GMAIL_PUSH_SERVICE_ACCOUNT: 'push@p.iam.gserviceaccount.com',
        PUBLIC_BASE_URL: BASE,
      }),
    ).toEqual(['[gmail] push is off: the GMAIL_SYNC binding is missing'])
  })
  it('an unconfigured environment logs neither', async () => {
    expect(await use({})).toEqual([])
  })
})
