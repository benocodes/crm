import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { ScopeSet } from '@vibase/api'
import { FakeGoogle } from '@vibase/api/test/google'
import { seedGmailConnection } from '@vibase/api/test/gmail-sync'
import { defineConnector, defineProvider } from '@vibase/connector'
import { d1Binding } from '@vibase/storage-d1'
import { type D1WorkerEnv, credentialStoreFor } from './compose.js'
import { readDeployment } from './init-deployment.js'
import { bootstrapD1, NOW, openWorkerD1, type WorkerD1, composeD1Worker } from './test/kit.js'

// [[CHN1072]] group 4 (1072.4): the `*/15` Gmail cron runs no connector. The handler really reaches Gmail's work here (Gmail configured, the GMAIL_SYNC binding stubbed, one due connection, so the line
// `requested 1 sync run(s)` is asserted): the absence of a connector run is the cron's, not a skipped tick.
const KEY = new Uint8Array(32).fill(7)
const GMAIL_ENV = {
  GOOGLE_CLIENT_ID: 'fake-client-id.apps.test',
  GOOGLE_CLIENT_SECRET: 'fake-client-secret',
  OAUTH_STATE_SECRET: 'state-secret',
  CREDENTIALS_KEY: Buffer.from(KEY).toString('base64'),
}
let w: WorkerD1
let google: FakeGoogle
let created: unknown[]
const binding = { create: async (o: unknown) => void created.push(o) }
beforeAll(async () => {
  w = await openWorkerD1()
  google = await FakeGoogle.create({
    clientId: GMAIL_ENV.GOOGLE_CLIENT_ID,
    clientSecret: GMAIL_ENV.GOOGLE_CLIENT_SECRET,
  })
})
afterAll(() => w.dispose())
beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  created = []
})
afterEach(() => vi.restoreAllMocks())

const ran: string[] = []
const ticker = defineConnector({
  id: 'ticker',
  provider: defineProvider({ id: 'ticker-co' }),
  channels: ['email'],
  capabilities: ['capture'],
  connect: async (input) => ({ account_id: input.address, capabilities: input.capabilities }),
  tick: { every_minutes: 1, run: async () => void ran.push('ticker') },
})

async function seedGmail() {
  await bootstrapD1(
    w.d1,
    { organizationName: 'Acme', agentName: 'bot', authOrgId: 'org_acme' },
    { now: NOW, newId: () => uuidv7(NOW) },
  )
  const link = (await readDeployment(w.d1))!
  const owner = uuidv7(NOW)
  await w.d1.batch([
    w.d1
      .prepare('insert into principals (id, kind, created_at) values (?, ?, ?)')
      .bind(owner, 'user', NOW.toISOString()),
    w.d1
      .prepare('insert into users (id, created_at, updated_at, email, email_verified) values (?, ?, ?, ?, 0)')
      .bind(owner, NOW.toISOString(), NOW.toISOString(), 'owner@w.test'),
  ])
  const env0 = {
    actor: { id: owner, kind: 'user' as const },
    organizationId: link.organizationId,
    scopes: ScopeSet.parse([]),
    now: NOW,
    newId: () => uuidv7(NOW),
    randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
  }
  await seedGmailConnection(
    {
      env: () => env0,
      binding: d1Binding(w.d1, link),
      credentials: credentialStoreFor({ CONTROL_DB: w.control }),
      d1: w.d1,
    } as never,
    { key: KEY, refreshToken: google.issueRefreshToken(), historyId: '1000', lastSyncedAt: null },
  )
}

describe('CHN1072 group 4: the */15 cron', () => {
  it('runs Gmail’s work and no connector, at a minute every connector divides', async () => {
    await seedGmail()
    const lines: string[] = []
    for (const k of ['log', 'info', 'warn', 'error'] as const)
      vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
    const env = { DB: w.d1, AUTH_PROVIDER: '', ...GMAIL_ENV, GMAIL_SYNC: binding } as unknown as D1WorkerEnv
    const at = Date.UTC(2026, 11, 18, 10, 0, 0)
    await composeD1Worker(env, { connectors: [ticker] as never }).scheduled({ cron: '*/15 * * * *', scheduledTime: at })
    expect(
      lines.some((l) => l.includes('*/15 * * * *: requested 1 sync run(s)')),
      lines.join('\n'),
    ).toBe(true)
    expect(created).toHaveLength(1)
    expect(ran).toEqual([])
  })
})
