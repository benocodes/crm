import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { SCOPE_POLICY } from '../auth/roles.js'
import { createApp } from '../rest/app.js'
import { controlCredentials, openD1Engine, type Engine } from '../test/engines.js'
import { fixedGmailLoader } from '../test/gmail-loader.js'
import { FAKE_ENDPOINTS, FAKE_GMAIL_BASE, FakeGoogle, type FakeAccount } from '../test/google.js'
import { PUSH } from '../test/push.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import type { GmailSyncInstances } from '../sync/request.js'
import { parseGmailConfig, parsePushConfig } from './config.js'
import type { CredentialStore } from './credential-store.js'

// [[CORE758]] D10, [[CORE762]] P1, P2: `connections.delete` commits its CRM unit first and removes the connection's credentials from the control database in its `after` stage, beside the watch stop.
// Both databases are real; a fault is a trigger or a renamed column in the one that is to fail. Nothing reaches the network.
const KEY = new Uint8Array(32).fill(3)
const ENV = {
  GOOGLE_CLIENT_ID: 'fake-client-id.apps.test',
  GOOGLE_CLIENT_SECRET: 'fake-client-secret',
  OAUTH_STATE_SECRET: 'state-secret-for-tests',
  CREDENTIALS_KEY: Buffer.from(KEY).toString('base64'),
  PUBLIC_BASE_URL: PUSH.publicBaseUrl,
}
const PUSH_ENV = {
  GMAIL_TOPIC_NAME: PUSH.topicName,
  GMAIL_PUSH_SUBSCRIPTION: PUSH.subscription,
  GMAIL_PUSH_SERVICE_ACCOUNT: PUSH.serviceAccount,
}
const ANN: FakeAccount = { sub: 'sub-ann', email: 'ann@example.test', historyId: '555' }
const BOB: FakeAccount = { sub: 'sub-bob', email: 'bob@example.test', historyId: '42' }
const NOT_DELETED = '[connections] credentials not deleted after a connection delete'

let e: Engine
let google: FakeGoogle
let now: Date
beforeAll(async () => {
  e = await openD1Engine()
  google = await FakeGoogle.create({ clientId: ENV.GOOGLE_CLIENT_ID, clientSecret: ENV.GOOGLE_CLIENT_SECRET })
})
afterAll(() => e.close())
const faults: Array<{ db: 'crm' | 'control'; name: string }> = []
let renamed = false
beforeEach(async () => {
  await e.reset()
  now = new Date('2026-11-05T10:00:00.000Z')
  google.clock = () => now.getTime()
  google.failStop(null)
  google.stopRequests.length = 0
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const f of faults.splice(0))
    await (f.db === 'crm' ? e.d1! : e.control!).prepare(`drop trigger if exists ${f.name}`).run()
  if (renamed) await e.control!.prepare('alter table connection_credentials rename column gone to sealed').run()
  renamed = false
})
async function abortOn(db: 'crm' | 'control', when: string) {
  const name = `fault_${faults.length}`
  await (db === 'crm' ? e.d1! : e.control!)
    .prepare(`create trigger ${name} before ${when} begin select raise(abort, 'injected fault'); end`)
    .run()
  faults.push({ db, name })
}

type Mode = 'push on' | 'push off' | 'Gmail unconfigured'
const instances: GmailSyncInstances = { create: async () => {} }
/** The app of one composition. `store: null` is a composition with no control store handed to the registry (P1). */
const buildApp = (mode: Mode, store: CredentialStore | null = e.credentials!) => {
  const vars: Record<string, string | undefined> = mode === 'push off' ? ENV : { ...ENV, ...PUSH_ENV }
  const config = mode === 'Gmail unconfigured' ? null : parseGmailConfig(vars).config
  return createApp({
    storage: () => e.binding,
    userAuthenticator: fakeUserAuthenticator(),
    clock: () => now,
    newId: () => uuidv7(now),
    ...(store ? { credentials: store } : {}),
    gmail: {
      session: { mode: 'state-only' },
      ...fixedGmailLoader({ config, push: config ? parsePushConfig(vars).config : null }),
      credentials: e.credentials!,
      instances,
      endpoints: FAKE_ENDPOINTS,
      fetch: google.fetch,
      gmailBaseUrl: FAKE_GMAIL_BASE,
      policy: SCOPE_POLICY,
      roleOf: async () => 'owner',
    },
  })
}
type App = ReturnType<typeof buildApp>
const authorization = () => ({
  authorization: `Bearer ${mintTestUserToken({ userId: e.userId, organizationId: e.organizationId, scopes: ['connections:read', 'connections:write'], kind: 'user' })}`,
})
async function connect(account: FakeAccount): Promise<{ id: string; refreshToken: string }> {
  const app = buildApp('push on')
  const res = await app.request('https://vibase.test/meta/v1/connections/authorize', {
    method: 'POST',
    headers: { ...authorization(), 'content-type': 'application/json' },
    body: JSON.stringify({ provider: 'google' }),
  })
  const { authorize_url } = (await res.json()) as { authorize_url: string }
  expect((await app.request(await google.consent(authorize_url, account))).status).toBe(200)
  const row = (await e.rows('connections')).find((c) => c.account_id === account.sub && c.deleted_at === null)!
  return { id: String(row.id), refreshToken: google.refreshTokens.at(-1)! }
}
const del = (app: App, id: string) =>
  app.request(`https://vibase.test/meta/v1/connections/${id}`, { method: 'DELETE', headers: authorization() })
const credentialsOf = async (id: string) => (await controlCredentials(e)).filter((r) => r.connection_id === id)
const deletedAt = async (id: string) => (await e.rows('connections')).find((c) => c.id === id)!.deleted_at
const logged = () => {
  const lines: string[] = []
  for (const k of ['log', 'warn', 'error'] as const)
    vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
  return lines
}
/** Two connections; a second, older row for the first stands for a leftover the delete must take too. */
async function two() {
  const ann = await connect(ANN)
  const bob = await connect(BOB)
  await e.credentials!.insert({
    id: uuidv7(),
    connectionId: ann.id,
    sealed: 'older-sealed',
    keyVersion: 1,
    createdBy: e.userId,
    createdAt: '2026-11-01T00:00:00.000Z',
  })
  return { ann, bob }
}

describe('connections.delete removes the credentials after its unit commits (D10, P1)', () => {
  it.each([
    ['push on', 1],
    ['push off', 0],
    ['Gmail unconfigured', 0],
  ] as const)(
    '%s: every credential of the connection goes, the other connection keeps its row',
    async (mode, stops) => {
      const { ann, bob } = await two()
      const bobs = await credentialsOf(bob.id)
      expect(await credentialsOf(ann.id)).toHaveLength(2)
      expect((await del(buildApp(mode), ann.id)).status).toBe(204)
      expect(await credentialsOf(ann.id)).toEqual([])
      expect(await credentialsOf(bob.id)).toEqual(bobs)
      expect(await deletedAt(ann.id)).not.toBeNull()
      expect(google.stopRequests).toHaveLength(stops)
      if (stops) expect(google.refreshRequests.at(-1)!.refresh_token).toBe(ann.refreshToken)
    },
  )

  it('a CRM unit that fails leaves every credential in place and stops no watch', async () => {
    const { ann } = await two()
    const before = await controlCredentials(e)
    await abortOn('crm', 'update on connections')
    logged()
    expect((await del(buildApp('push on'), ann.id)).status).toBe(500)
    expect(await controlCredentials(e)).toEqual(before)
    expect(await deletedAt(ann.id)).toBeNull()
    expect(google.stopRequests).toEqual([])
  })

  it('a unit that drifts (409) leaves every credential in place', async () => {
    const { ann } = await two()
    const before = await controlCredentials(e)
    e.betweenPlanAndCommit(async () => {
      await e
        .d1!.prepare("update connections set updated_at = '2026-11-05T10:00:01.000Z' where id = ?")
        .bind(ann.id)
        .run()
    })
    expect((await del(buildApp('push on'), ann.id)).status).toBe(409)
    expect(await controlCredentials(e)).toEqual(before)
  })

  it('deleting an unknown connection is 404 and touches no credential', async () => {
    await two()
    const before = await controlCredentials(e)
    expect((await del(buildApp('push on'), uuidv7(now))).status).toBe(404)
    expect(await controlCredentials(e)).toEqual(before)
  })

  it('a deleteAll failure is logged, without an id, and the 204 stands', async () => {
    const { ann } = await two()
    const before = await controlCredentials(e)
    await abortOn('control', 'delete on connection_credentials')
    const lines = logged()
    expect((await del(buildApp('push on'), ann.id)).status).toBe(204)
    expect(await deletedAt(ann.id)).not.toBeNull()
    expect(await controlCredentials(e)).toEqual(before)
    // The watch stop ran first and is not skipped by the failure after it (P2).
    expect(google.stopRequests).toHaveLength(1)
    expect(lines.filter((l) => l.includes('credential'))).toEqual([NOT_DELETED])
  })

  it('a watch stop that fails does not skip the delete of the credentials (P2)', async () => {
    const { ann } = await two()
    const lines = logged()
    google.failStop(500)
    expect((await del(buildApp('push on'), ann.id)).status).toBe(204)
    expect(google.stopRequests).toHaveLength(1)
    expect(await credentialsOf(ann.id)).toEqual([])
    expect(lines.some((l) => l.startsWith(`[watch] stop failed for deleted connection ${ann.id}`))).toBe(true)
  })

  it('a credential that cannot be read for the watch stop is logged; the connection and its credentials still go (P2)', async () => {
    const { ann } = await two()
    // `newest` selects `sealed`, `deleteAll` does not name it: only the read fails.
    await e.control!.prepare('alter table connection_credentials rename column sealed to gone').run()
    renamed = true
    const lines = logged()
    expect((await del(buildApp('push on'), ann.id)).status).toBe(204)
    expect(await deletedAt(ann.id)).not.toBeNull()
    const left = await e
      .control!.prepare('select id from connection_credentials where connection_id = ?')
      .bind(ann.id)
      .all()
    expect(left.results).toEqual([])
    expect(google.stopRequests).toEqual([])
    expect(lines.some((l) => l.startsWith(`[watch] stop failed for deleted connection ${ann.id}`))).toBe(true)
  })

  it('a connection with no credential at all is a 204, with no stop call and nothing logged', async () => {
    const ann = await connect(ANN)
    await e.credentials!.deleteAll(ann.id)
    const lines = logged()
    expect((await del(buildApp('push on'), ann.id)).status).toBe(204)
    expect(await controlCredentials(e)).toEqual([])
    expect(google.stopRequests).toEqual([])
    expect(lines).toEqual([])
  })

  it('a composition that hands the registry no store deletes the connection and does nothing about credentials (P1)', async () => {
    const { ann } = await two()
    const before = await controlCredentials(e)
    const lines = logged()
    expect((await del(buildApp('push on', null), ann.id)).status).toBe(204)
    expect(await deletedAt(ann.id)).not.toBeNull()
    expect(await controlCredentials(e)).toEqual(before)
    expect(google.stopRequests).toEqual([])
    expect(lines).toEqual([])
  })
})

// [[CHN870]] D20: `connections.purge` disconnects with the delete's own writes and the delete's own cleanup, not a copy of them.
describe('connections.purge runs the delete’s cleanup after its unit commits (CHN857 D20)', () => {
  const purge = (app: App, id: string, confirm: string) =>
    app.request(`https://vibase.test/meta/v1/connections/${id}/purge`, {
      method: 'POST',
      headers: { ...authorization(), 'content-type': 'application/json' },
      body: JSON.stringify({ confirm }),
    })

  it.each([
    ['push on', 1],
    ['push off', 0],
  ] as const)(
    '%s: every credential of the connection goes and the watch stops, the other keeps its row',
    async (mode, stops) => {
      const { ann, bob } = await two()
      const bobs = await credentialsOf(bob.id)
      expect((await purge(buildApp(mode), ann.id, ANN.email)).status).toBe(202)
      expect(await credentialsOf(ann.id)).toEqual([])
      expect(await credentialsOf(bob.id)).toEqual(bobs)
      expect(google.stopRequests).toHaveLength(stops)
      if (stops) expect(google.refreshRequests.at(-1)!.refresh_token).toBe(ann.refreshToken)
    },
  )

  it('a CRM unit that fails leaves every credential in place and stops no watch', async () => {
    const { ann } = await two()
    const before = await controlCredentials(e)
    await abortOn('crm', 'insert on connection_purges')
    logged()
    expect((await purge(buildApp('push on'), ann.id, ANN.email)).status).toBe(500)
    expect(await controlCredentials(e)).toEqual(before)
    expect(await deletedAt(ann.id)).toBeNull()
    expect(google.stopRequests).toEqual([])
  })

  it('a refused request reads no credential and stops no watch', async () => {
    const { ann } = await two()
    const before = await controlCredentials(e)
    expect((await purge(buildApp('push on'), ann.id, 'someone@else.test')).status).toBe(400)
    expect(await controlCredentials(e)).toEqual(before)
    expect(google.stopRequests).toEqual([])
  })

  it('a deleteAll failure is logged, without an id, and the 202 stands', async () => {
    const { ann } = await two()
    await abortOn('control', 'delete on connection_credentials')
    const lines = logged()
    expect((await purge(buildApp('push on'), ann.id, ANN.email)).status).toBe(202)
    expect(await deletedAt(ann.id)).not.toBeNull()
    expect(lines.filter((l) => l.includes('credential'))).toEqual([NOT_DELETED])
  })
})
