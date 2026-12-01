import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { openToken } from '@vibase/api'
import { clerkUser, mintClerkToken } from '@vibase/api/test/clerk'
import { FakeGmail } from '@vibase/api/test/gmail'
import { gmailFixture } from '@vibase/api/test/gmail-fixtures'
import { FAKE_ENDPOINTS, FAKE_GOOGLE_ORIGIN, FakeGoogle } from '@vibase/api/test/google'
import { fakeR2Bucket } from '@vibase/api/test/objects'
import { nodeStreams } from '@vibase/api/test/streams'
import { makeWorkerdStepShim } from '@vibase/api/test/workerd-boundary'
import { bootstrapD1, clerkKit, composeD1Worker, openWorkerD1, type ClerkKit, type WorkerD1 } from './test/kit.js'
import { namedInSchema } from '@vibase/storage-d1/test'

// [[CORE758]] D8-D11, [[CORE762]] group 4: through the composed Worker, over a real CRM and a real control database, a connect, a token rotation and a connection delete act on the control database's
// `connection_credentials`; the CRM database has no table of that name ([[CORE763]] P1). Google, Gmail and Clerk are faked at the `fetch` seam.
const KEY = new Uint8Array(32).fill(7)
const GMAIL_ENV = {
  GOOGLE_CLIENT_ID: 'fake-client-id.apps.test',
  GOOGLE_CLIENT_SECRET: 'fake-client-secret',
  OAUTH_STATE_SECRET: 'state-secret',
  CREDENTIALS_KEY: Buffer.from(KEY).toString('base64'),
}
const BASE = 'https://w.test'
const ANN = { sub: 'sub-ann', email: 'ann@example.test', historyId: '1000' }

let w: WorkerD1
let ck: ClerkKit
let google: FakeGoogle
beforeAll(async () => {
  w = await openWorkerD1()
  ck = await clerkKit()
  google = await FakeGoogle.create({
    clientId: GMAIL_ENV.GOOGLE_CLIENT_ID,
    clientSecret: GMAIL_ENV.GOOGLE_CLIENT_SECRET,
  })
}, 30_000)
afterAll(() => w.dispose())
beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  google.rotateRefreshTokens(false)
})

const rows = async (db: WorkerD1['d1'], sql: string) =>
  ((await db.prepare(sql).all()).results ?? []) as Array<Record<string, unknown>>
const controlRows = () => rows(w.control, 'select * from connection_credentials order by rowid')
const crmTable = () => namedInSchema(w.d1, 'connection_credentials')

it('connect, a rotation in the sync run and a delete act on the control table; there is no CRM table of that name', async () => {
  const boot = await bootstrapD1(w.d1, { organizationName: 'Acme', agentName: 'bot', authOrgId: ck.issuer.issuer })
  ck.profiles.set('user_switch_owner', clerkUser({ id: 'user_switch_owner', email: 'owner@w.test', role: 'owner' }))
  const token = await mintClerkToken(ck.issuer, { sub: 'user_switch_owner', extra: { vibase_role: 'owner' } })
  const mail = new FakeGmail([gmailFixture('plain', (s) => ({ ...s, internalDate: Date.now() - 3_600_000 }))], {
    profile: { emailAddress: ANN.email, historyId: ANN.historyId },
  })
  let syncing = false
  const fetchFake = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as RequestInfo, init)
    const url = new URL(req.url)
    // The connect reads the profile and the send-as list from FakeGoogle (it knows the consent's account); the sync reads mail from FakeGmail.
    if (url.origin === 'https://gmail.googleapis.com' && syncing)
      return mail.handle(req, (t) => google.isAccessToken(t))
    if (/(^|\.)googleapis\.com$/.test(url.hostname))
      return google.fetch(`${FAKE_GOOGLE_ORIGIN}${url.pathname}${url.search}`, {
        method: req.method,
        headers: req.headers,
        body: req.method === 'POST' ? await req.text() : undefined,
      })
    return ck.fetch(input, init)
  }) as typeof fetch
  const wk = composeD1Worker(
    {
      ...ck.env,
      DB: w.d1,
      BODIES: fakeR2Bucket(),
      GMAIL_SYNC: { create: async () => {} },
      ...GMAIL_ENV,
    },
    { fetch: fetchFake, streams: nodeStreams() },
  )
  const api = (method: string, path: string, body?: unknown) =>
    wk.fetch(
      new Request(`${BASE}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    )

  // Connect, through the real authorize route and callback.
  const authorized = await api('POST', '/meta/v1/connections/authorize', { provider: 'google' })
  expect(authorized.status, await authorized.clone().text()).toBe(200)
  const { authorize_url } = (await authorized.json()) as { authorize_url: string }
  // The Worker names Google's real consent page; the fake answers the same query on its own.
  const consent = `${FAKE_ENDPOINTS.authorizeUrl}${new URL(authorize_url).search}`
  const callback = await wk.fetch(new Request(await google.consent(consent, ANN)))
  expect(callback.status, await callback.clone().text()).toBe(200)
  const connection = (await rows(w.d1, 'select id from connections'))[0]!.id as string
  const connected = await controlRows()
  expect(connected).toEqual([
    expect.objectContaining({ connection_id: connection, organization_id: boot.organizationId, key_version: 1 }),
  ])
  const first = google.refreshTokens.at(-1)!
  expect(await openToken(KEY, connected[0]!.sealed as string)).toBe(first)
  expect(await crmTable()).toEqual([])

  // A rotation, in the composed Workflow run.
  syncing = true
  google.rotateRefreshTokens(true)
  const out = await wk.runGmailSyncWorkflow({ payload: { connection_id: connection } }, makeWorkerdStepShim().step)
  expect(out).toEqual({ end: 'complete', passes: 1 })
  const rotated = await controlRows()
  expect(rotated).toHaveLength(1)
  expect(rotated[0]!.id).not.toBe(connected[0]!.id)
  expect(rotated[0]).toMatchObject({ connection_id: connection, organization_id: boot.organizationId })
  expect(await openToken(KEY, rotated[0]!.sealed as string)).toBe(google.refreshTokens.at(-1))
  expect(google.refreshTokens.at(-1)).not.toBe(first)
  expect(await crmTable()).toEqual([])

  // Delete, through the composed route: another connection's row (planted, no connection behind it) stays.
  const other = uuidv7()
  await w.control
    .prepare(
      'insert into connection_credentials (id, created_at, organization_id, created_by, connection_id, sealed, key_version) select ?, created_at, organization_id, created_by, ?, sealed, key_version from connection_credentials',
    )
    .bind(uuidv7(), other)
    .run()
  expect((await api('DELETE', `/meta/v1/connections/${connection}`)).status).toBe(204)
  expect((await controlRows()).map((r) => r.connection_id)).toEqual([other])
  expect(await crmTable()).toEqual([])
})
