import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { dispatchCalendarSyncs, dueCalendarConnections } from '../channels/gcal/dispatch.js'
import { renewWatches, type WatchDeps } from '../channels/gmail/watch.js'
import { createApp } from '../rest/app.js'
import { dueConnections, type GmailSyncInstances } from '../sync/request.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { fixedGmailLoader } from '../test/gmail-loader.js'
import { seedGmailConnection } from '../test/gmail-sync.js'
import { FAKE_ENDPOINTS, FAKE_GMAIL_BASE, FakeGoogle } from '../test/google.js'
import { PUSH } from '../test/push.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import { parseGmailConfig } from './config.js'
import { CALENDAR_EVENTS_READONLY, GMAIL_READONLY } from './google.js'

// [[CHN1069]] (D11, 1066.22): Gmail's machinery leaves a connector connection alone. One case per path: the cron's sync selection, the watch renewal, the calendar dispatch and
// `connections.sync`. Each connection carries stray machinery rows, so the case holds on the provider filter and not only on the connector having no such rows.
const KEY = new Uint8Array(32).fill(3)
const ENV = {
  GOOGLE_CLIENT_ID: 'fake-client-id.apps.test',
  GOOGLE_CLIENT_SECRET: 'fake-client-secret',
  OAUTH_STATE_SECRET: 'state-secret-for-tests',
  CREDENTIALS_KEY: Buffer.from(KEY).toString('base64'),
  PUBLIC_BASE_URL: PUSH.publicBaseUrl,
}
const SCOPES = ['openid', 'email', GMAIL_READONLY, CALENDAR_EVENTS_READONLY]
const NOW = new Date('2026-12-11T10:00:00.000Z')

let e: Engine
let google: FakeGoogle
beforeAll(async () => {
  e = await openD1Engine()
  google = await FakeGoogle.create({ clientId: ENV.GOOGLE_CLIENT_ID, clientSecret: ENV.GOOGLE_CLIENT_SECRET })
  google.clock = () => NOW.getTime()
})
afterAll(() => e.close())
beforeEach(async () => {
  await e.reset()
})
afterEach(async () => {
  await e.reset()
  await e.d1!.prepare("delete from connection_providers where provider <> 'google'").run()
})

/** A live google connection (the control) and a live connector connection with stray stream, watch and calendar rows. */
async function seedBoth() {
  const googleId = await seedGmailConnection(e, {
    key: KEY,
    refreshToken: google.issueRefreshToken(),
    mailbox: 'g@vibase.test',
  })
  await e.update('connections', googleId, { granted_scopes: SCOPES, connected_at: '2026-12-11T08:00:00.000Z' })
  await e.d1!.prepare("insert or ignore into connection_providers (provider) values ('sandbox')").run()
  const identity = await e.insert('identities', { kind: 'email', value: 'c@vibase.test', contact_id: null, own: true })
  const connector = await e.insert('connections', {
    provider: 'sandbox',
    connector: 'sandbox',
    capabilities: ['capture', 'send'],
    account_id: 'acct-1',
    identity_id: identity.id,
    owner_id: e.userId,
    status: 'active',
    granted_scopes: SCOPES,
    connected_at: '2026-12-11T08:00:00.000Z',
  })
  const connectorId = String(connector.id)
  await e.insert('connection_sync_streams', { connection_id: connectorId, stream: 'mail', cursor: '1' })
  return { googleId, connectorId }
}

describe('Gmail machinery skips a connector connection (1066.22)', () => {
  it('the cron selects the google connection for a sync and never the connector one', async () => {
    const { googleId } = await seedBoth()
    expect(await dueConnections({ binding: e.binding, organizationId: e.organizationId }, NOW)).toEqual([googleId])
  })

  it('the watch renewal attempts the google connection only', async () => {
    await seedBoth()
    const deps: WatchDeps = {
      binding: e.binding,
      credentials: e.credentials!,
      organizationId: e.organizationId,
      clock: () => NOW,
      newId: () => uuidv7(NOW),
      randomBytes: (k) => crypto.getRandomValues(new Uint8Array(k)),
      config: {
        clientId: ENV.GOOGLE_CLIENT_ID,
        clientSecret: ENV.GOOGLE_CLIENT_SECRET,
        credentialsKey: KEY,
        keyVersion: 1,
      },
      topicName: PUSH.topicName,
      endpoints: FAKE_ENDPOINTS,
      fetch: google.fetch,
      gmailBaseUrl: FAKE_GMAIL_BASE,
    }
    google.signedInAs({ sub: 'x', email: 'x@vibase.test', historyId: '900' })
    const out = await renewWatches(deps)
    expect(out.attempted).toBe(1)
    expect((await e.rows('connection_watches')).map((w) => w.address)).toEqual(['g@vibase.test'])
  })

  it('the calendar dispatch selects the google connection only', async () => {
    const { googleId } = await seedBoth()
    const due = await dueCalendarConnections({ binding: e.binding, organizationId: e.organizationId, clock: () => NOW })
    expect(due.map((c) => c.id)).toEqual([googleId])
    const created: string[] = []
    await dispatchCalendarSyncs({
      binding: e.binding,
      organizationId: e.organizationId,
      clock: () => NOW,
      newId: () => uuidv7(NOW),
      instances: { create: async (o) => void created.push(String(o.params.connection_id)) },
    })
    expect(created).toEqual([googleId])
  })

  describe('connections.sync', () => {
    const { config } = parseGmailConfig(ENV)
    const made: Array<{ id: string }> = []
    const instances: GmailSyncInstances = { create: async (o) => void made.push(o) }
    beforeEach(() => void (made.length = 0))
    const post = async (id: string) => {
      const app = createApp({
        storage: () => e.binding,
        userAuthenticator: fakeUserAuthenticator(),
        clock: () => NOW,
        newId: () => uuidv7(NOW),
        gmail: {
          session: { mode: 'state-only' },
          credentials: e.credentials!,
          ...fixedGmailLoader({ config }),
          endpoints: FAKE_ENDPOINTS,
          fetch: google.fetch,
          gmailBaseUrl: FAKE_GMAIL_BASE,
          instances,
        },
      })
      const token = mintTestUserToken({
        userId: e.userId,
        organizationId: e.organizationId,
        scopes: ['connections:write'],
        kind: 'user',
      })
      const res = await app.request(`https://vibase.test/meta/v1/connections/${id}/sync`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
      })
      const text = await res.text()
      return { status: res.status, body: text ? JSON.parse(text) : null }
    }

    it('answers a named refusal for a connector connection, requests nothing and starts no instance', async () => {
      const { connectorId } = await seedBoth()
      const res = await post(connectorId)
      expect([res.status, res.body.error.code]).toEqual([409, 'connection_not_syncable'])
      const stream = (await e.rows('connection_sync_streams')).find((r) => r.connection_id === connectorId)!
      expect(stream.sync_requested_at).toBeNull()
      expect(made).toEqual([])
    })

    it('still serves a google connection', async () => {
      const { googleId } = await seedBoth()
      expect((await post(googleId)).status).toBe(202)
      expect(made).toHaveLength(1)
    })
  })
})
