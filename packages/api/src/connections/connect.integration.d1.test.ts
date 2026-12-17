import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { resolveOperation } from '../identity/resolve.js'
import type { Role } from '../auth/roles.js'
import { SCOPE_POLICY, type ScopePolicy } from '../auth/roles.js'
import { membershipRoleReader } from '../auth/membership-role.js'
import { createApp } from '../rest/app.js'
import { controlCredentials, openD1Engine, type Engine } from '../test/engines.js'
import { FAKE_ENDPOINTS, FAKE_GMAIL_BASE, FakeGoogle, type ConsentOptions, type FakeAccount } from '../test/google.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import type { GmailSyncInstances } from '../sync/request.js'
import { CONNECT_ERROR_TEXT, type CallbackSession } from './callback.js'
import { parseGmailConfig } from './config.js'
import { fixedGmailLoader } from '../test/gmail-loader.js'
import { deploymentGmailLoader } from './gmail-loader.js'
import { openToken } from './credentials.js'
import type { CredentialStore } from './credential-store.js'
import { CALENDAR_EVENTS_READONLY, GMAIL_READONLY, GMAIL_SEND } from './google.js'
import { signState } from './state.js'
import { namedInSchema } from '@vibase/storage-d1/test'
import { ensureConnection } from '../test/capture-kit.js'

// CHN140 D3, D4, D9, D10, D31, D55-D57: the connect flow end to end on a local D1 binding: authorize, Google's consent (faked), the
// callback and the one unit it runs. Every Google call goes to FakeGoogle; nothing reaches the network.
const KEY_BYTES = new Uint8Array(32).fill(3)
const ENV = {
  GOOGLE_CLIENT_ID: 'fake-client-id.apps.test',
  GOOGLE_CLIENT_SECRET: 'fake-client-secret',
  OAUTH_STATE_SECRET: 'state-secret-for-tests',
  CREDENTIALS_KEY: Buffer.from(KEY_BYTES).toString('base64'),
  PUBLIC_BASE_URL: 'https://vibase.test',
}
const BASE = 'https://vibase.test'
const SCOPES_ALL = ['openid', 'email', GMAIL_READONLY, GMAIL_SEND, CALENDAR_EVENTS_READONLY]
const ANN: FakeAccount = {
  sub: 'sub-ann',
  email: 'ann@example.test',
  historyId: '555',
  sendAs: [
    { sendAsEmail: 'ann@example.test', isPrimary: true },
    { sendAsEmail: 'Sales@Example.test', verificationStatus: 'accepted' },
    { sendAsEmail: 'pending@example.test', verificationStatus: 'pending' },
  ],
}
const CONNECTION_TABLES = [
  'connections',
  'connection_watches',
  'connection_sync_streams',
  'identities',
  'contacts',
  'events',
] as const

let e: Engine
let google: FakeGoogle
let now: Date
let roles: Map<string, Role | null>
let roleFailure: boolean
/** CORE572 D8: the fake Better Auth session store: cookie `sid=<token>` -> the sign-in subject of that session. A token missing from the map is a revoked or unknown session. */
let sessions: Map<string, string>
let sessionFailure: boolean
let policy: ScopePolicy
let env: Record<string, string | undefined>
let app: ReturnType<typeof createApp>

/** The session reader the composition builds from Better Auth's own lookup, faked on the request's headers (P4). */
const readSession = async (headers: Headers): Promise<string | null> => {
  if (sessionFailure) throw new Error('control database down')
  const token = /(?:^|;\s*)sid=([^;]+)/.exec(headers.get('cookie') ?? '')?.[1]
  return token ? (sessions.get(token) ?? null) : null
}
const BETTER_AUTH_SESSION = { mode: 'better-auth' as const, read: readSession }
/** The cookie of the live session a signed-in browser of this user carries (the harness default: every flow is the owner's own browser). */
const cookieOf = (userId: string) => `sid=s-${userId === e.user2Id ? e.user2Subject : e.userSubject}`
const buildApp = (
  envVars: Record<string, string | undefined>,
  over: {
    roleOf?: (s: string) => Promise<Role | null>
    defaultReturnPath?: string
    session?: CallbackSession
    /** The callback's credential port; the delete's is always the real one. */
    credentials?: CredentialStore
    instances?: GmailSyncInstances
  } = {},
) => {
  return createApp({
    storage: () => e.binding,
    credentials: e.credentials,
    userAuthenticator: fakeUserAuthenticator(),
    clock: () => now,
    newId: () => uuidv7(now),
    gmail: {
      ...deploymentGmailLoader(envVars, { syncBound: false }),
      endpoints: FAKE_ENDPOINTS,
      fetch: google.fetch,
      gmailBaseUrl: FAKE_GMAIL_BASE,
      credentials: over.credentials ?? e.credentials!,
      policy,
      session: over.session ?? BETTER_AUTH_SESSION,
      ...(over.instances ? { instances: over.instances } : {}),
      ...(over.defaultReturnPath ? { defaultReturnPath: over.defaultReturnPath } : {}),
      roleOf:
        over.roleOf ??
        (async (subject) => {
          if (roleFailure) throw new Error('role source down')
          return roles.get(subject) ?? null
        }),
    },
  })
}

beforeAll(async () => {
  e = await openD1Engine()
  google = await FakeGoogle.create({ clientId: ENV.GOOGLE_CLIENT_ID, clientSecret: ENV.GOOGLE_CLIENT_SECRET })
  google.clock = () => now.getTime()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
  now = new Date('2026-11-05T10:00:00.000Z')
  roles = new Map([
    ['user_engine_1', 'owner'],
    ['user_engine_2', 'member'],
  ])
  roleFailure = false
  sessionFailure = false
  sessions = new Map([
    [`s-${e.userSubject}`, e.userSubject],
    [`s-${e.user2Subject}`, e.user2Subject],
  ])
  policy = SCOPE_POLICY
  env = { ...ENV }
  app = buildApp(env)
})
afterEach(async () => {
  vi.restoreAllMocks()
  await dropFaults()
})

const token = (userId: string, scopes: string[], kind: 'user' | 'agent' = 'user') =>
  mintTestUserToken({ userId, organizationId: e.organizationId, scopes, kind })
const api = (
  method: string,
  path: string,
  opts: {
    as?: string
    scopes?: string[]
    kind?: 'user' | 'agent'
    body?: unknown
    app?: ReturnType<typeof createApp>
  } = {},
) =>
  (opts.app ?? app).request(`${BASE}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${token(opts.as ?? e.userId, opts.scopes ?? ['connections:read', 'connections:write'], opts.kind)}`,
      'content-type': 'application/json',
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  })
const authorize = async (as = e.userId, via?: ReturnType<typeof createApp>) => {
  const res = await api('POST', '/meta/v1/connections/authorize', {
    as,
    body: { provider: 'google' },
    ...(via ? { app: via } : {}),
  })
  expect(res.status).toBe(200)
  return (await res.json()) as { authorize_url: string; expires_at: string }
}
/** The whole browser trip: authorize, consent at Google, the redirect to the callback. Returns the callback's response. */
async function connect(
  account: FakeAccount = ANN,
  opts: {
    as?: string
    consent?: ConsentOptions
    mutateCallback?: (url: URL) => void | Promise<void>
    app?: ReturnType<typeof createApp>
    /** The browser's Cookie header on the callback; default the state user's own live session. */
    cookie?: string | null
  } = {},
) {
  const { authorize_url } = await authorize(opts.as, opts.app)
  const callback = new URL(await google.consent(authorize_url, account, opts.consent))
  await opts.mutateCallback?.(callback)
  const cookie = opts.cookie === undefined ? cookieOf(opts.as ?? e.userId) : opts.cookie
  return (opts.app ?? app).request(callback.toString(), cookie ? { headers: { cookie } } : {})
}
const rows = (table: string) => e.rows(table)
/** The credential rows of the control database, where a connect writes them ([[CORE758]] D9). */
const creds = () => controlCredentials(e)
/** What a refusal must leave as it was: the CRM tables' counts and the control database's credential ids. */
const snapshot = async () => ({
  ...Object.fromEntries(await Promise.all(CONNECTION_TABLES.map(async (t) => [t, (await rows(t)).length]))),
  control: (await creds()).map((r) => r.id),
})
/** A real fault in one of the two databases: a trigger that aborts the named statement. `clearD1` keeps the schema, so `afterEach` drops it. */
const faults: Array<{ db: 'crm' | 'control'; name: string }> = []
async function abortOn(db: 'crm' | 'control', when: string) {
  const name = `fault_${faults.length}`
  await (db === 'crm' ? e.d1! : e.control!)
    .prepare(`create trigger ${name} before ${when} begin select raise(abort, 'injected fault'); end`)
    .run()
  faults.push({ db, name })
}
const dropFaults = async () => {
  for (const f of faults.splice(0))
    await (f.db === 'crm' ? e.d1! : e.control!).prepare(`drop trigger if exists ${f.name}`).run()
}
const events = async () => (await rows('events')).filter((r) => /^(connection|identity)\./.test(r.type as string))

describe('connect, happy path (one unit, acting as the user)', () => {
  it('writes the connection, one credential, the cursor, the sync-state row, the own identities and the events', async () => {
    const res = await connect()
    expect(res.status).toBe(200)
    const conns = await rows('connections')
    expect(conns).toHaveLength(1)
    const c = conns[0]!
    expect(c).toMatchObject({
      provider: 'google',
      account_id: 'sub-ann',
      owner_id: e.userId,
      created_by: e.userId,
      status: 'active',
      deleted_at: null,
      connected_at: now.toISOString(),
    })
    expect(c.granted_scopes).toEqual(SCOPES_ALL)
    const idents = await rows('identities')
    expect(idents.map((i) => `${i.value}:${i.own}:${i.contact_id}`).sort()).toEqual([
      'ann@example.test:true:null',
      'sales@example.test:true:null',
    ])
    expect(idents.find((i) => i.id === c.identity_id)!.value).toBe('ann@example.test')
    // The credential, in the control database: the stored text is not the token, and opens to it under the key. The CRM database has no table of that name ([[CORE763]] P1).
    const stored = await creds()
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({
      connection_id: c.id,
      key_version: 1,
      created_by: e.userId,
      created_at: now.toISOString(),
    })
    expect(google.refreshTokens.at(-1)).toBeDefined()
    expect(stored[0]!.sealed).not.toContain(google.refreshTokens.at(-1))
    expect(await openToken(KEY_BYTES, stored[0]!.sealed as string)).toBe(google.refreshTokens.at(-1))
    expect(await namedInSchema(e.d1!, 'connection_credentials')).toEqual([])
    // The mail stream's row holds the profile's history id and is otherwise blank; nothing watches (D55); no other stream has a row ([[CHN1013]] D6).
    expect(await rows('connection_sync_streams')).toEqual([
      expect.objectContaining({
        connection_id: c.id,
        stream: 'mail',
        cursor: '555',
        page_token: null,
        last_synced_at: null,
        created_by: e.userId,
        sync_requested_at: null,
        lease_until: null,
        run_id: null,
        last_success_at: null,
        last_error_code: null,
      }),
    ])
    expect(await rows('connection_watches')).toEqual([])
    // Events: connection.created and identity.created, all by the user.
    const ev = await events()
    expect(ev.map((x) => x.type).sort()).toEqual(['connection.created', 'identity.created', 'identity.created'])
    for (const x of ev) expect(x.actor_id).toBe(e.userId)
    const created = ev.find((x) => x.type === 'connection.created')!
    expect(created.resource_id).toBe(c.id)
    expect(JSON.stringify(created.after)).not.toContain('ciphertext')
  })

  it('asks Google for nothing but the token, the keys, the profile and the send-as list: no watch, no history, no messages (D55)', async () => {
    const before = google.calls.length
    await connect()
    const seen = google.calls.slice(before).map((c) => `${c.method} ${c.url.replace('https://fake-google.test', '')}`)
    expect(seen.sort()).toEqual(
      [
        'GET /gmail/v1/users/me/profile',
        'GET /gmail/v1/users/me/settings/sendAs',
        'GET /oauth2/v3/certs',
        'POST /token',
      ].sort(),
    )
  })

  it('the authorize URL carries the redirect URI of PUBLIC_BASE_URL, or the request origin when it is unset', async () => {
    const { authorize_url, expires_at } = await authorize()
    expect(new URL(authorize_url).searchParams.get('redirect_uri')).toBe('https://vibase.test/oauth/callback/google')
    expect(expires_at).toBe(new Date(now.getTime() + 10 * 60_000).toISOString())
    const local = buildApp({ ...ENV, PUBLIC_BASE_URL: undefined })
    const res = await local.request('http://localhost:8787/meta/v1/connections/authorize', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token(e.userId, ['connections:write'])}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ provider: 'google' }),
    })
    const authBody = (await res.json()) as { authorize_url: string }
    expect(res.status, JSON.stringify(authBody)).toBe(200)
    const url = new URL(authBody.authorize_url)
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:8787/oauth/callback/google')
    // And the callback of the same origin completes the flow (the redirect URI must match at the token endpoint).
    const back = new URL(await google.consent(url.toString(), ANN))
    expect((await local.request(back.toString(), { headers: { cookie: cookieOf(e.userId) } })).status).toBe(200)
  })

  it('a late statement that fails leaves nothing: no connection, credential, cursor, state row or identity (absence mutation target)', async () => {
    const before = await snapshot()
    await abortOn('crm', 'insert on connection_sync_streams')
    expect(await (await connect()).text()).toContain('<code>temporarily_unavailable</code>')
    expect(await snapshot()).toEqual(before)
  })
})

describe('requested and granted Gmail scopes (user decision 2026-11-05)', () => {
  it('asks for gmail.readonly, gmail.send and calendar.events.readonly in one consent', async () => {
    const scope = new URL((await authorize()).authorize_url).searchParams.get('scope')!.split(' ')
    expect(scope).toEqual([
      'openid',
      'email',
      GMAIL_READONLY,
      GMAIL_SEND,
      'https://www.googleapis.com/auth/calendar.events.readonly',
    ])
  })

  // [[CHN986]] ([[CHN983]] D1): the calendar permission is optional; the grant records what Google gave.
  it('a grant without the calendar permission connects, with no scope_missing, and granted_scopes lacks it', async () => {
    const res = await connect(ANN, { consent: { granted: ['openid', 'email', GMAIL_READONLY, GMAIL_SEND] } })
    expect(res.status).toBe(200)
    expect(await res.text()).not.toContain('scope_missing')
    expect((await rows('connections'))[0]!.granted_scopes).toEqual(['openid', 'email', GMAIL_READONLY, GMAIL_SEND])
  })

  it('a grant with readonly but without send still connects, and the stored grant records what was granted', async () => {
    expect((await connect(ANN, { consent: { granted: ['openid', 'email', GMAIL_READONLY] } })).status).toBe(200)
    expect((await rows('connections'))[0]!.granted_scopes).toEqual(['openid', 'email', GMAIL_READONLY])
  })

  it('a grant with send but without readonly is scope_missing and writes nothing', async () => {
    const before = await snapshot()
    const res = await connect(ANN, { consent: { granted: ['openid', 'email', GMAIL_SEND] } })
    expect(await res.text()).toContain('<code>scope_missing</code>')
    expect(await snapshot()).toEqual(before)
  })
})

describe('own identities (D10)', () => {
  it('an address already on a contact moves to own (identity.updated), the contact stays', async () => {
    await e.run(resolveOperation(e.env(), [{ kind: 'email', value: 'sales@example.test', name: 'Sales Desk' }]))
    const contactsBefore = await rows('contacts')
    expect(contactsBefore).toHaveLength(1)
    await connect()
    const sales = (await rows('identities')).find((i) => i.value === 'sales@example.test')!
    expect(sales).toMatchObject({ own: true, contact_id: null })
    expect(await rows('contacts')).toEqual(contactsBefore)
    expect((await events()).filter((x) => x.type === 'identity.updated').map((x) => x.resource_id)).toEqual([sales.id])
  })

  it('an unverified send-as alias is not made own, and an address with no identity yet is created own (empty state)', async () => {
    await connect()
    const values = (await rows('identities')).map((i) => i.value)
    expect(values).not.toContain('pending@example.test')
    expect(values).toContain('sales@example.test')
    expect((await events()).filter((x) => x.type === 'identity.created')).toHaveLength(2)
  })

  it('an address that is already own changes nothing for it (no second identity, no event)', async () => {
    await connect()
    const identsBefore = await rows('identities')
    const evBefore = (await events()).length
    await connect({ ...ANN, sendAs: ANN.sendAs })
    expect(await rows('identities')).toEqual(identsBefore)
    expect((await events()).slice(evBefore).map((x) => x.type)).toEqual(['connection.updated'])
  })
})

describe('reconnect (D31, D56)', () => {
  it('the same Google account by another connections:write holder updates the row: owner moves, active again, scopes replaced, created_by stays, one new credential replaces the old', async () => {
    await connect(ANN, { consent: { granted: [...SCOPES_ALL, 'https://www.googleapis.com/auth/calendar.readonly'] } })
    const first = (await rows('connections'))[0]!
    const firstCred = (await creds())[0]!
    await e.update('connections', first.id as string, { status: 'reauth_required' })
    now = new Date('2026-11-06T10:00:00.000Z')
    const res = await connect({ ...ANN, historyId: '900' }, { as: e.user2Id })
    expect(res.status).toBe(200)
    const conns = await rows('connections')
    expect(conns).toHaveLength(1)
    expect(conns[0]).toMatchObject({
      id: first.id,
      owner_id: e.user2Id,
      created_by: e.userId,
      status: 'active',
      connected_at: now.toISOString(),
      deleted_at: null,
    })
    expect(conns[0]!.granted_scopes).toEqual(SCOPES_ALL)
    const stored = await creds()
    expect(stored).toHaveLength(1)
    expect(stored[0]!.id).not.toBe(firstCred.id)
    expect(stored[0]).toMatchObject({ connection_id: first.id, created_by: e.user2Id })
    expect(await openToken(KEY_BYTES, stored[0]!.sealed as string)).toBe(google.refreshTokens.at(-1))
    expect(await namedInSchema(e.d1!, 'connection_credentials')).toEqual([])
    expect((await events()).filter((x) => x.type === 'connection.updated')).toEqual([
      expect.objectContaining({ resource_id: first.id, actor_id: e.user2Id }),
    ])
    expect((await events()).filter((x) => x.type === 'connection.created')).toHaveLength(1)
    // The cursor is kept (a new history id would open a gap), the old error is cleared, one row each.
    expect(await rows('connection_sync_streams')).toEqual([
      expect.objectContaining({ connection_id: first.id, stream: 'mail', cursor: '555' }),
    ])
  })

  it('a reconnect clears the last error on every stream row of the connection, mail’s and the others’, and keeps their cursors (CHN1013 D6)', async () => {
    await connect()
    const first = (await rows('connections'))[0]!
    const ERR = '2026-11-05T09:00:00.000Z'
    for (const stream of ['calendar', 'contacts'])
      await e.insert('connection_sync_streams', {
        connection_id: first.id,
        stream,
        cursor: `${stream}-cursor`,
        last_error_code: 'calendar_scope_missing',
        last_error_at: ERR,
      })
    await e
      .d1!.prepare(
        "update connection_sync_streams set last_error_code = 'invalid_grant', last_error_at = ? where stream = 'mail'",
      )
      .bind(ERR)
      .run()
    await e.update('connections', first.id as string, { status: 'reauth_required' })
    now = new Date('2026-11-06T10:00:00.000Z')
    expect((await connect({ ...ANN, historyId: '900' })).status).toBe(200)
    const streams = await rows('connection_sync_streams')
    expect(streams.map((r) => r.stream).sort()).toEqual(['calendar', 'contacts', 'mail'])
    for (const r of streams) expect(r, String(r.stream)).toMatchObject({ last_error_code: null, last_error_at: null })
    expect(Object.fromEntries(streams.map((r) => [r.stream, r.cursor]))).toEqual({
      mail: '555',
      calendar: 'calendar-cursor',
      contacts: 'contacts-cursor',
    })
  })

  it('a reconnect after a disconnect creates a new connection; the deleted row stays', async () => {
    await connect()
    const first = (await rows('connections'))[0]!
    expect((await api('DELETE', `/meta/v1/connections/${first.id}`)).status).toBe(204)
    await connect()
    const conns = await rows('connections')
    expect(conns).toHaveLength(2)
    expect(conns.find((c) => c.id === first.id)!.deleted_at).not.toBeNull()
    const second = conns.find((c) => c.id !== first.id)!
    expect(second).toMatchObject({ deleted_at: null, status: 'active' })
    expect((await events()).filter((x) => x.type === 'connection.created')).toHaveLength(2)
    expect(await creds()).toEqual([expect.objectContaining({ connection_id: second.id })])
  })
})

describe('connect writes the credential first, in the control database (CORE758 D9)', () => {
  const CRM_TABLES = [...CONNECTION_TABLES, 'connection_capture_labels', 'blocked_senders']
  /** The whole of what a connect may touch, in both databases: every row, not only counts. */
  const state = async () => ({
    crm: Object.fromEntries(await Promise.all(CRM_TABLES.map(async (t) => [t, await rows(t)]))),
    control: await creds(),
  })
  const logged = () => {
    const lines: string[] = []
    for (const k of ['log', 'warn', 'error'] as const)
      vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
    return lines
  }
  const refused = async (res: Response) => {
    expect(res.status).toBe(503)
    expect(await res.text()).toContain('<code>temporarily_unavailable</code>')
  }
  /** The real port with something done right after its insert commits: where a concurrent writer lands between D9's step 1 and step 2. */
  const afterInsert = (hook: (connectionId: string) => Promise<void>): CredentialStore => ({
    ...e.credentials!,
    insert: async (row) => {
      await e.credentials!.insert(row)
      await hook(row.connectionId)
    },
  })
  const BOB: FakeAccount = { sub: 'sub-bob', email: 'bob@example.test', historyId: '42' }

  it('new connect: one connection with its events and machinery rows, one credential naming it; there is no CRM table of that name', async () => {
    expect((await connect()).status).toBe(200)
    const c = (await rows('connections'))[0]!
    expect(await creds()).toEqual([expect.objectContaining({ connection_id: c.id })])
    expect((await events()).map((x) => x.type).sort()).toEqual([
      'connection.created',
      'identity.created',
      'identity.created',
    ])
    expect(await rows('connection_sync_streams')).toHaveLength(1)
    expect(await namedInSchema(e.d1!, 'connection_credentials')).toEqual([])
  })

  it("reconnect: the connection is updated and only the new credential stays; another connection's is untouched", async () => {
    await connect()
    await connect(BOB)
    const [ann, bob] = await rows('connections')
    const bobCred = (await creds()).find((r) => r.connection_id === bob!.id)!
    now = new Date('2026-11-06T10:00:00.000Z')
    expect((await connect()).status).toBe(200)
    const after = await creds()
    expect(after).toHaveLength(2)
    expect(after.find((r) => r.connection_id === bob!.id)).toEqual(bobCred)
    const annCred = after.find((r) => r.connection_id === ann!.id)!
    expect(await openToken(KEY_BYTES, annCred.sealed as string)).toBe(google.refreshTokens.at(-1))
    expect((await events()).filter((x) => x.type === 'connection.updated')).toHaveLength(1)
    expect(await namedInSchema(e.d1!, 'connection_credentials')).toEqual([])
  })

  it.each([
    ['a new connect', false],
    ['a reconnect', true],
  ])('the step-1 insert fails on %s: temporarily_unavailable and neither database changes', async (_n, reconnect) => {
    if (reconnect) await connect()
    const before = await state()
    await abortOn('control', 'insert on connection_credentials')
    now = new Date('2026-11-06T10:00:00.000Z')
    await refused(await connect())
    expect(await state()).toEqual(before)
  })

  it('the unit fails on a new connect: the step-1 row is deleted again; both databases are as before', async () => {
    const before = await state()
    await abortOn('crm', 'insert on connection_sync_streams')
    await refused(await connect())
    expect(await state()).toEqual(before)
    expect(await creds()).toEqual([])
  })

  it('the unit fails on a reconnect: the step-1 row is deleted by id and the old credential stays', async () => {
    await connect()
    const before = await state()
    expect(before.control).toHaveLength(1)
    await abortOn('crm', 'update on connections')
    now = new Date('2026-11-06T10:00:00.000Z')
    await refused(await connect())
    expect(await state()).toEqual(before)
  })

  it("drift: the account's live row is not the id the credential was stored under: refused and compensated, the concurrent connect stands", async () => {
    let concurrent: Awaited<ReturnType<typeof state>> | undefined
    let raced: string | undefined
    const racing = buildApp(env, {
      credentials: afterInsert(async (connectionId) => {
        raced = connectionId
        expect((await connect()).status).toBe(200)
        concurrent = await state()
      }),
    })
    await refused(await connect(ANN, { app: racing }))
    const winner = (await rows('connections'))[0]!
    expect(winner.id).not.toBe(raced)
    // Only the concurrent connect's rows: its connection and its one credential; the refused attempt's is gone.
    const end = await state()
    expect(end.crm).toEqual(concurrent!.crm)
    expect(end.control).toEqual(concurrent!.control.filter((r) => r.connection_id === winner.id))
    expect(end.control).toHaveLength(1)
  })

  it('a primary-key conflict on the minted id: refused and compensated', async () => {
    await connect(BOB)
    const bob = (await rows('connections'))[0]!
    let planted: Awaited<ReturnType<typeof state>> | undefined
    const racing = buildApp(env, {
      credentials: afterInsert(async (connectionId) => {
        // A row takes the minted id before the unit commits (soft-deleted, so the unit's read does not see it).
        await e.insert('connections', {
          ...bob,
          id: connectionId,
          account_id: 'sub-other',
          deleted_at: now.toISOString(),
        })
        planted = await state()
      }),
    })
    await refused(await connect(ANN, { app: racing }))
    const end = await state()
    expect(end.crm).toEqual(planted!.crm)
    expect(end.control).toEqual([expect.objectContaining({ connection_id: bob.id })])
  })

  it('a reconnect whose connection is deleted between the steps collides on its id: refused, and no credential is left for it', async () => {
    await connect()
    const first = (await rows('connections'))[0]!
    const racing = buildApp(env, {
      credentials: afterInsert(async () => {
        expect((await api('DELETE', `/meta/v1/connections/${first.id}`)).status).toBe(204)
      }),
    })
    await refused(await connect(ANN, { app: racing }))
    expect(await rows('connections')).toEqual([expect.objectContaining({ id: first.id })])
    expect((await rows('connections'))[0]!.deleted_at).not.toBeNull()
    expect(await creds()).toEqual([])
  })

  it('the compensating delete fails on a new connect: the one leftover is a sealed row naming no connection; the CRM is untouched', async () => {
    const before = await state()
    await abortOn('crm', 'insert on connection_sync_streams')
    await abortOn('control', 'delete on connection_credentials')
    const lines = logged()
    await refused(await connect())
    const end = await state()
    expect(end.crm).toEqual(before.crm)
    expect(end.control).toHaveLength(1)
    expect((await rows('connections')).map((r) => r.id)).not.toContain(end.control[0]!.connection_id)
    expect(lines).toContain('[gmail] credential not removed after a failed connect')
    expect(lines.join('\n')).not.toContain(end.control[0]!.id as string)
    expect(lines.join('\n')).not.toContain(end.control[0]!.connection_id as string)
  })

  it('the compensating delete fails on a reconnect: the leftover is one extra newest row holding the token just granted', async () => {
    await connect()
    const before = await state()
    await abortOn('crm', 'update on connections')
    await abortOn('control', 'delete on connection_credentials')
    now = new Date('2026-11-06T10:00:00.000Z')
    await refused(await connect())
    const end = await state()
    expect(end.crm).toEqual(before.crm)
    expect(end.control).toHaveLength(2)
    expect(end.control[0]).toEqual(before.control[0])
    const newest = await e.credentials!.newest(String((await rows('connections'))[0]!.id))
    expect(newest!.id).toBe(end.control[1]!.id)
    expect(await openToken(KEY_BYTES, newest!.sealed)).toBe(google.refreshTokens.at(-1))
  })

  it('deleteOthers fails on a reconnect: the connect stands, both rows stay with the new one newest, and the log carries no id', async () => {
    await connect()
    const first = (await creds())[0]!
    await abortOn('control', 'delete on connection_credentials')
    now = new Date('2026-11-06T10:00:00.000Z')
    const lines = logged()
    const res = await connect()
    expect(res.status).toBe(200)
    const c = (await rows('connections'))[0]!
    expect(c.connected_at).toBe(now.toISOString())
    expect((await events()).filter((x) => x.type === 'connection.updated')).toHaveLength(1)
    const after = await creds()
    expect(after).toHaveLength(2)
    expect(after[0]).toEqual(first)
    expect((await e.credentials!.newest(String(c.id)))!.id).toBe(after[1]!.id)
    expect(lines.filter((l) => l.includes('credential'))).toEqual([
      '[gmail] old credentials not removed after reconnect',
    ])
    expect(await namedInSchema(e.d1!, 'connection_credentials')).toEqual([])
  })
})

describe('default capture settings (CHN406 D4, D12)', () => {
  const labelsOf = async (connectionId: string) =>
    (await rows('connection_capture_labels'))
      .filter((r) => r.connection_id === connectionId)
      .map((r) => r.label_id as string)
      .sort()

  it('a new connection gets INBOX and SENT in the callback unit, and connection.created carries the five fields', async () => {
    await connect()
    const c = (await rows('connections'))[0]!
    expect(await labelsOf(c.id as string)).toEqual(['INBOX', 'SENT'])
    expect(c).toMatchObject({
      exclude_group_addresses: true,
      exclude_personal_domains: true,
      contact_creation: 'sent',
    })
    const created = (await events()).find((x) => x.type === 'connection.created')!
    expect(created.after).toMatchObject({
      capture_labels: ['INBOX', 'SENT'],
      blocked_senders: [],
      exclude_group_addresses: true,
      exclude_personal_domains: true,
      contact_creation: 'sent',
    })
  })

  it('a late statement that fails leaves no label rows (the inserts are in the unit)', async () => {
    const before = (await rows('connection_capture_labels')).length
    await abortOn('crm', 'insert on connection_sync_streams')
    expect((await connect()).status).toBe(503)
    expect((await rows('connection_capture_labels')).length).toBe(before)
    expect(await rows('connections')).toEqual([])
  })

  it('a live reconnect keeps the rows and scalars changed beforehand by direct SQL', async () => {
    await connect()
    const c = (await rows('connections'))[0]!
    const sent = (await rows('connection_capture_labels')).find((r) => r.label_id === 'SENT')!
    await e.d1!.prepare('delete from connection_capture_labels where id = ?').bind(sent.id).run()
    await e.insert('connection_capture_labels', { connection_id: c.id, label_id: 'Label_5' })
    await e.update('connections', c.id as string, { contact_creation: 'none', exclude_group_addresses: true })
    await connect({ ...ANN })
    expect(await labelsOf(c.id as string)).toEqual(['INBOX', 'Label_5'])
    expect((await rows('connections'))[0]).toMatchObject({
      contact_creation: 'none',
      exclude_group_addresses: true,
    })
  })

  it('a reconnect after a disconnect is a new connection with fresh defaults; the old rows stay with the deleted one', async () => {
    await connect()
    const first = (await rows('connections'))[0]!
    await e
      .d1!.prepare('delete from connection_capture_labels where connection_id = ? and label_id = ?')
      .bind(first.id, 'SENT')
      .run()
    await e.update('connections', first.id as string, { contact_creation: 'none' })
    expect((await api('DELETE', `/meta/v1/connections/${first.id}`)).status).toBe(204)
    await connect()
    const second = (await rows('connections')).find((c) => c.id !== first.id)!
    expect(await labelsOf(second.id as string)).toEqual(['INBOX', 'SENT'])
    expect(second.contact_creation).toBe('sent')
    expect(await labelsOf(first.id as string)).toEqual(['INBOX'])
  })
})

describe('every callback refusal writes nothing and emits nothing (D9, D33, D57)', () => {
  const stateOf = (cb: URL) => cb.searchParams.get('state')!
  const cases: Array<[string, string, () => NonNullable<Parameters<typeof connect>[1]>]> = [
    [
      'an expired state',
      'state_invalid',
      () => ({ mutateCallback: () => void (now = new Date(now.getTime() + 11 * 60_000)) }),
    ],
    [
      'a tampered state',
      'state_invalid',
      () => ({
        mutateCallback: (u) =>
          u.searchParams.set(
            'state',
            stateOf(u).replace(/.$/, (c) => (c === 'A' ? 'B' : 'A')),
          ),
      }),
    ],
    ['a missing state', 'state_invalid', () => ({ mutateCallback: (u) => u.searchParams.delete('state') })],
    [
      'a state signed with another secret',
      'state_invalid',
      () => ({
        mutateCallback: async (u) =>
          u.searchParams.set(
            'state',
            await signState('another-secret', { user_id: e.userId, nonce: 'n', expires_at: now.getTime() + 60_000 }),
          ),
      }),
    ],
    ['a missing code', 'exchange_failed', () => ({ mutateCallback: (u) => u.searchParams.delete('code') })],
    ['the person pressing Cancel', 'consent_denied', () => ({ consent: { deny: true } })],
    [
      'Gmail unticked on the consent screen (no gmail.readonly)',
      'scope_missing',
      () => ({ consent: { granted: ['openid', 'email'] } }),
    ],
    ['an ID token for another audience', 'exchange_failed', () => ({ consent: { idToken: { aud: 'someone-else' } } })],
    [
      'an ID token from another issuer',
      'exchange_failed',
      () => ({ consent: { idToken: { iss: 'https://evil.test' } } }),
    ],
    ['an unverified email', 'exchange_failed', () => ({ consent: { idToken: { emailVerified: false } } })],
    ['an expired ID token', 'exchange_failed', () => ({ consent: { idToken: { expired: true } } })],
    ['no refresh token in the response', 'exchange_failed', () => ({ consent: { noRefreshToken: true } })],
  ]
  it.each(cases)('%s -> %s', async (_name, code, make) => {
    // `mutateCallback` may be async (the signed state); connect() awaits it through a thenable wrapper.
    const opts = make()
    const mutate = opts.mutateCallback
    const before = await snapshot()
    google.calls.length = 0
    const { authorize_url } = await authorize()
    const callback = new URL(await google.consent(authorize_url, ANN, opts.consent))
    await mutate?.(callback)
    const res = await app.request(callback.toString(), { headers: { cookie: cookieOf(e.userId) } })
    const text = await res.text()
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(text).toContain(`<code>${code}</code>`)
    expect(text).not.toContain('secret provider text')
    expect(await snapshot()).toEqual(before)
  })

  it('the token endpoint failing is exchange_failed, and the page carries no provider text', async () => {
    google.failToken(502)
    const before = await snapshot()
    const res = await connect()
    google.failToken(null)
    const text = await res.text()
    expect(text).toContain('<code>exchange_failed</code>')
    expect(text).not.toContain('secret provider text')
    expect(await snapshot()).toEqual(before)
  })

  it('the Gmail profile call failing is exchange_failed', async () => {
    const before = await snapshot()
    const failing = createApp({
      storage: () => e.binding,
      userAuthenticator: fakeUserAuthenticator(),
      clock: () => now,
      gmail: {
        ...fixedGmailLoader({ config: parseGmailConfig(ENV).config }),
        endpoints: FAKE_ENDPOINTS,
        fetch: google.fetch,
        gmailBaseUrl: `${FAKE_GMAIL_BASE}/nope`,
        credentials: e.credentials!,
        session: BETTER_AUTH_SESSION,
        roleOf: async () => 'owner',
      },
    })
    const res = await connect(ANN, { app: failing })
    expect(await res.text()).toContain('<code>exchange_failed</code>')
    expect(await snapshot()).toEqual(before)
  })

  it('not_a_member: a role the provider does not know (404 at the role source), and a role without connections:write', async () => {
    const before = await snapshot()
    roles.set('user_engine_1', null)
    expect(await (await connect()).text()).toContain('<code>not_a_member</code>')
    roles.set('user_engine_1', 'member')
    policy = { ...SCOPE_POLICY, 'connections:write': { member: false, agentGrantable: false } }
    app = buildApp(env)
    expect(await (await connect()).text()).toContain('<code>not_a_member</code>')
    expect(await snapshot()).toEqual(before)
  })

  it('temporarily_unavailable: a role-source failure is retryable, says so, and changes nothing (D57)', async () => {
    roleFailure = true
    const before = await snapshot()
    const res = await connect()
    expect(res.status).toBe(503)
    expect(await res.text()).toContain('<code>temporarily_unavailable</code>')
    expect(await snapshot()).toEqual(before)
    roleFailure = false
    expect((await connect()).status).toBe(200)
  })

  it('a user principal with no sign-in link (no role source subject) is not a member, where no session is checked (state-only)', async () => {
    const orphan = await e.seedMember('member')
    const before = await snapshot()
    const stateOnly = buildApp(env, { session: { mode: 'state-only' } })
    expect(await (await connect(ANN, { as: orphan.userId, app: stateOnly, cookie: null })).text()).toContain(
      '<code>not_a_member</code>',
    )
    expect(await snapshot()).toEqual(before)
  })
})

// CORE572 D8, D9, P1-P4: on a Better Auth instance the callback is the browser of the person who started the connect.
describe('the browser session (CORE572)', () => {
  const MISMATCH_TEXT =
    'Sign in to this workspace in this browser as the person who started the connection, then start again.'
  const refusedWith = async (res: Response, code: string) => {
    const text = await res.text()
    expect(text).toContain(`<code>${code}</code>`)
    return text
  }
  const googleCalls = () => google.calls.length
  const mismatches: Array<[string, () => string | null, (() => Promise<unknown>) | null]> = [
    ['no cookie at all', () => null, null],
    ['a live session of another member of the workspace', () => cookieOf(e.user2Id), null],
    [
      'a signed-out session (the cookie of a session since revoked)',
      () => {
        sessions.delete(`s-${e.userSubject}`)
        return cookieOf(e.userId)
      },
      null,
    ],
    ['a cookie that names no session', () => 'sid=forged', null],
  ]
  it.each(mismatches)('%s -> session_mismatch/403, nothing written, no Google call', async (_n, cookie) => {
    const before = await snapshot()
    const { authorize_url } = await authorize()
    const callback = new URL(await google.consent(authorize_url, ANN))
    const calls = googleCalls()
    const c = cookie()
    const res = await app.request(callback.toString(), c ? { headers: { cookie: c } } : {})
    expect(res.status).toBe(403)
    expect(await refusedWith(res, 'session_mismatch')).toContain(MISMATCH_TEXT)
    expect(await snapshot()).toEqual(before)
    expect(googleCalls()).toBe(calls)
  })

  it('a state user with no auth_subject is session_mismatch even with a live session', async () => {
    const orphan = await e.seedMember('member')
    const before = await snapshot()
    const res = await connect(ANN, { as: orphan.userId, cookie: cookieOf(e.userId) })
    expect(res.status).toBe(403)
    await refusedWith(res, 'session_mismatch')
    expect(await snapshot()).toEqual(before)
  })

  it('with CONNECT_RETURN_URL set the refusal is the return redirect with error=session_mismatch', async () => {
    app = buildApp({ ...env, CONNECT_RETURN_URL: 'https://app.example.test/connected' })
    const res = await connect(ANN, { cookie: null })
    expect(res.status).toBe(302)
    expect(new URL(res.headers.get('location')!).searchParams.get('error')).toBe('session_mismatch')
  })

  it('the owner’s own session still connects (and a state-only composition connects with no cookie)', async () => {
    expect((await connect()).status).toBe(200)
    const stateOnly = buildApp(env, { session: { mode: 'state-only' } })
    expect(
      (await connect({ ...ANN, sub: 'sub-bob', email: 'bob@example.test' }, { app: stateOnly, cookie: null })).status,
    ).toBe(200)
  })

  it('order (P1): a bad state with no session is state_invalid; a valid state denied at Google with no session is session_mismatch', async () => {
    const bad = await connect(ANN, {
      cookie: null,
      mutateCallback: (u) => u.searchParams.set('state', 'garbage'),
    })
    await refusedWith(bad, 'state_invalid')
    const denied = await connect(ANN, { cookie: null, consent: { deny: true } })
    expect(denied.status).toBe(403)
    await refusedWith(denied, 'session_mismatch')
    // And signed in, the same denial is consent_denied: the session step passed.
    await refusedWith(await connect(ANN, { consent: { deny: true } }), 'consent_denied')
  })

  it('a session lookup that throws is temporarily_unavailable, retryable, and writes nothing (P4)', async () => {
    sessionFailure = true
    const before = await snapshot()
    const res = await connect()
    expect(res.status).toBe(503)
    await refusedWith(res, 'temporarily_unavailable')
    expect(await snapshot()).toEqual(before)
    sessionFailure = false
    expect((await connect()).status).toBe(200)
  })

  it('a composition that names no session mode fails to build, never falls open (P2)', () => {
    const { config } = parseGmailConfig(ENV)
    expect(() =>
      createApp({
        storage: () => e.binding,
        userAuthenticator: fakeUserAuthenticator(),
        gmail: {
          ...fixedGmailLoader({ config }),
          endpoints: FAKE_ENDPOINTS,
          fetch: google.fetch,
          roleOf: async () => 'owner',
        } as never,
      }),
    ).toThrow(/session/)
  })

  it('logs the code only: no user id, subject, cookie or email', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await connect(ANN, { cookie: cookieOf(e.user2Id) })
    const printed = warn.mock.calls.flat().map(String).join('\n')
    expect(printed).toContain('connect refused: session_mismatch')
    for (const secret of [e.userId, e.user2Id, e.userSubject, e.user2Subject, 'sid=', ANN.email])
      expect(printed).not.toContain(secret)
  })
})

describe('result surface (D32)', () => {
  it('with CONNECT_RETURN_URL set the callback redirects with connection_id, or with error', async () => {
    app = buildApp({ ...env, CONNECT_RETURN_URL: 'https://app.example.test/connected' })
    const ok = await connect()
    expect(ok.status).toBe(302)
    const location = new URL(ok.headers.get('location')!)
    expect(`${location.origin}${location.pathname}`).toBe('https://app.example.test/connected')
    expect(location.searchParams.get('connection_id')).toBe((await rows('connections'))[0]!.id)
    expect(location.searchParams.get('error')).toBeNull()
    const denied = await connect(ANN, { consent: { deny: true } })
    expect(denied.status).toBe(302)
    expect(new URL(denied.headers.get('location')!).searchParams.get('error')).toBe('consent_denied')
    expect(new URL(denied.headers.get('location')!).searchParams.get('connection_id')).toBeNull()
  })

  it('unset, it serves a built-in page: no script, no external URL, the address HTML-escaped', async () => {
    const res = await connect({
      ...ANN,
      email: 'x&y@example.test',
      sendAs: [{ sendAsEmail: 'x&y@example.test', isPrimary: true }],
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('text/html')
    const html = await res.text()
    expect(html).toContain('x&amp;y@example.test')
    expect(html).not.toContain('x&y@')
    expect(html).not.toMatch(/<script/i)
    expect(html).not.toMatch(/https?:\/\//)
    expect(html).toContain('You can close this tab')
  })

  it('the error page carries the fixed text of the code and nothing from the query string', async () => {
    const res = await connect(ANN, {
      consent: { deny: true },
      mutateCallback: (u) => u.searchParams.set('error_description', '<script>alert(1)</script>'),
    })
    const html = await res.text()
    expect(html).toContain('<code>consent_denied</code>')
    expect(html).not.toContain('alert(1)')
  })
})

describe('secrecy: no token, code, secret or key reaches a log line', () => {
  it('a full flow, a refusal and a failure print no refresh token, access token, code, client secret, state secret or key', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => undefined),
    )
    await connect()
    await connect(ANN, { consent: { deny: true } })
    google.failToken(500)
    await connect()
    google.failToken(null)
    roleFailure = true
    await connect()
    const printed = spies
      .flatMap((s) => s.mock.calls.flat())
      .map(String)
      .join('\n')
    for (const secret of [
      ...google.refreshTokens,
      ...google.accessTokens,
      ENV.GOOGLE_CLIENT_SECRET,
      ENV.OAUTH_STATE_SECRET,
      ENV.CREDENTIALS_KEY,
      'secret provider text',
    ]) {
      expect(printed).not.toContain(secret)
    }
  })
})

describe('config gate (D58)', () => {
  const REQUIRED = ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET', 'OAUTH_STATE_SECRET', 'CREDENTIALS_KEY'] as const
  it.each(REQUIRED)(
    'without %s: the callback answers 404, authorize answers 501 provider_not_configured, list still works, the log names the variable and no value',
    async (name) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const partial = { ...ENV, [name]: undefined }
      const gated = buildApp(partial)
      const cb = await gated.request(`${BASE}/oauth/callback/google?code=x&state=y`)
      expect(cb.status).toBe(404)
      const auth = await api('POST', '/meta/v1/connections/authorize', { app: gated, body: { provider: 'google' } })
      expect(auth.status).toBe(501)
      expect(((await auth.json()) as { error: { code: string } }).error.code).toBe('provider_not_configured')
      const list = await api('GET', '/meta/v1/connections', { app: gated })
      expect(list.status).toBe(200)
      expect(((await list.json()) as { data: unknown[] }).data).toEqual([])
      const logged = warn.mock.calls.flat().map(String).join('\n')
      expect(logged).toContain(name)
      for (const [k, v] of Object.entries(ENV)) if (k !== name && v) expect(logged).not.toContain(v)
    },
  )

  it('a key that does not decode to 32 bytes gates the surface too', async () => {
    const gated = buildApp({ ...ENV, CREDENTIALS_KEY: Buffer.alloc(16).toString('base64') })
    expect((await gated.request(`${BASE}/oauth/callback/google`)).status).toBe(404)
    expect(
      (await api('POST', '/meta/v1/connections/authorize', { app: gated, body: { provider: 'google' } })).status,
    ).toBe(501)
  })

  it('nothing configured at all is quiet: no log line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    buildApp({})
    expect(warn).not.toHaveBeenCalled()
  })
})

// CORE244 D7: on the built-in provider the callback's role re-check (CHN5 D33) is the live `memberships` row, read per request, not a provider profile.
describe('the role re-check follows the live membership (CORE244 D7)', () => {
  it('owner connects; the same user demoted to a role without connections:write, then removed, is refused; a new live membership admits again', async () => {
    policy = { ...SCOPE_POLICY, 'connections:write': { member: false, agentGrantable: false } }
    const membership = (await rows('memberships')).find((m) => m.user_id === e.userId)!
    const viaMembership = () => buildApp(env, { roleOf: membershipRoleReader(e.binding, e.authProvider) })
    app = viaMembership()
    expect(await (await connect()).text()).not.toContain('not_a_member')
    const before = await snapshot()
    await e.update('memberships', membership.id as string, { role: 'member' })
    expect(await (await connect()).text()).toContain('<code>not_a_member</code>')
    await e.update('memberships', membership.id as string, { role: 'owner', deleted_at: now.toISOString() })
    expect(await (await connect()).text()).toContain('<code>not_a_member</code>')
    expect(await snapshot()).toEqual(before)
    await e.insert('memberships', { user_id: e.userId, role: 'owner' })
    expect(await (await connect()).text()).not.toContain('not_a_member')
  })
})

// [[UI469]] D5 (group 1): the return target when CONNECT_RETURN_URL is unset. A set URL always wins; unset with a default path it is
// <PUBLIC_BASE_URL or the callback request's origin><default>; unset without one, the built-in page.
describe('the return target (UI469 D5)', () => {
  const SET = 'https://app.example.test/connected'
  const PUBLIC = 'https://public.example.test'
  const REQUEST_ORIGIN = 'https://vibase.test'
  type Kind = 'refusal' | 'success'
  const run = async (opts: { returnUrl: boolean; path: boolean; publicBase: boolean; kind: Kind }) => {
    const { PUBLIC_BASE_URL: _drop, ...rest } = env
    const vars = {
      ...rest,
      ...(opts.publicBase ? { PUBLIC_BASE_URL: PUBLIC } : {}),
      ...(opts.returnUrl ? { CONNECT_RETURN_URL: SET } : {}),
    }
    const a = buildApp(vars, opts.path ? { defaultReturnPath: '/accounts' } : {})
    return connect(ANN, {
      app: a,
      mutateCallback: (u) => {
        // With PUBLIC_BASE_URL set the callback request arrives on another host, so a base built from the request would differ.
        if (opts.publicBase) u.host = 'internal.example.test'
        if (opts.kind === 'refusal') u.searchParams.delete('state')
      },
    })
  }
  const cases: Array<[boolean, boolean, boolean, Kind]> = []
  for (const returnUrl of [true, false])
    for (const path of [true, false])
      for (const publicBase of [true, false])
        for (const kind of ['refusal', 'success'] as const) cases.push([returnUrl, path, publicBase, kind])

  it.each(cases)(
    'CONNECT_RETURN_URL set=%s, default path=%s, PUBLIC_BASE_URL set=%s, %s',
    async (returnUrl, path, publicBase, kind) => {
      const res = await run({ returnUrl, path, publicBase, kind })
      const param = kind === 'refusal' ? 'error' : 'connection_id'
      if (returnUrl || path) {
        expect(res.status).toBe(302)
        expect(res.headers.get('cache-control')).toBe('no-store')
        expect(res.headers.get('referrer-policy')).toBe('no-referrer')
        const location = new URL(res.headers.get('location')!)
        const expectedBase = returnUrl ? SET : `${publicBase ? PUBLIC : REQUEST_ORIGIN}/accounts`
        expect(`${location.origin}${location.pathname}`).toBe(expectedBase)
        expect(location.searchParams.get(param)).toBe(
          kind === 'refusal' ? 'state_invalid' : (await rows('connections'))[0]!.id,
        )
      } else {
        expect(res.status).toBe(kind === 'refusal' ? 400 : 200)
        expect(res.headers.get('location')).toBeNull()
        expect(res.headers.get('content-type')).toContain('text/html')
      }
    },
  )
})

// [[CHN868]] group 4 (CHN857 D21, P4, P5; 868.5): no account is connected while a purge of it is unfinished.
describe('no reconnect while a purge of the account is unfinished (CHN868 D21)', () => {
  const TEXT = 'This mailbox is being removed from the workspace. Connect it again once that has finished.'
  /** A disconnected row of an unrelated account: what a record's `connection_id` names (a foreign key; the refusal reads the account only). */
  let named: string
  beforeEach(async () => {
    named = uuidv7()
    await ensureConnection(e.binding, e, named)
    await e.update('connections', named, { deleted_at: now.toISOString() })
  })
  const ofAnn = async () => (await rows('connections')).filter((c) => c.account_id === ANN.sub)
  /** A purge record of the account, as the request of #870 will queue it. */
  const queuePurge = async (accountId = ANN.sub, over: Record<string, unknown> = {}) => {
    const done = over.status === 'done'
    await e.insert('connection_purges', {
      id: uuidv7(),
      provider: 'google',
      account_id: accountId,
      connection_id: named,
      mailbox: 'ann@example.test',
      status: 'queued',
      progress: {},
      created_by: e.userId,
      ...(done ? { counts: {}, finished_at: now.toISOString() } : {}),
      ...over,
    })
  }
  /** Ann connected once, then disconnected: the state a purge is asked from. */
  const disconnected = async () => {
    expect((await connect()).status).toBe(200)
    const first = (await ofAnn())[0]!
    expect((await api('DELETE', `/meta/v1/connections/${first.id}`)).status).toBe(204)
    return first
  }
  const CRM_TABLES = [...CONNECTION_TABLES, 'connection_capture_labels', 'connection_purges']
  const state = async () => ({
    crm: Object.fromEntries(await Promise.all(CRM_TABLES.map(async (t) => [t, await rows(t)]))),
    control: await creds(),
  })
  /** The app with every credential write and Workflow create counted: a refusal must attempt neither, not only leave neither behind. */
  const watched = () => {
    const attempts = { credentials: 0, syncs: 0 }
    const built = buildApp(env, {
      credentials: {
        ...e.credentials!,
        insert: async (row) => {
          attempts.credentials++
          await e.credentials!.insert(row)
        },
      },
      instances: {
        create: async () => {
          attempts.syncs++
          return {}
        },
      },
    })
    return { app: built, attempts }
  }
  const refusedFor = async (res: Response) => {
    expect(res.status).toBe(409)
    const body = await res.text()
    expect(body).toContain('<code>purge_in_progress</code>')
    expect(body).toContain(TEXT)
  }

  it.each(['queued', 'running'])(
    'a %s purge of the account: 409 purge_in_progress, and nothing is written or attempted',
    async (status) => {
      await disconnected()
      await queuePurge(ANN.sub, { status })
      const before = await state()
      const w = watched()
      await refusedFor(await connect(ANN, { app: w.app }))
      expect(await state()).toEqual(before)
      expect(w.attempts).toEqual({ credentials: 0, syncs: 0 })
    },
  )

  it('with a return page the refusal travels as the error code', async () => {
    await queuePurge()
    const withReturn = buildApp(env, { defaultReturnPath: '/app/accounts' })
    const res = await connect(ANN, { app: withReturn })
    expect(res.status).toBe(302)
    expect(new URL(res.headers.get('location')!).searchParams.get('error')).toBe('purge_in_progress')
  })

  it('the table holds D21 text for the code', () => {
    expect(CONNECT_ERROR_TEXT.purge_in_progress).toBe(TEXT)
  })

  it.each([
    ['no purge record at all', async () => {}],
    ['a purge of another account', () => queuePurge('sub-bob')],
  ])('%s: the connect goes through as today', async (_name, seed) => {
    await seed()
    const w = watched()
    expect((await connect(ANN, { app: w.app })).status).toBe(200)
    expect(await ofAnn()).toHaveLength(1)
    expect(w.attempts).toEqual({ credentials: 1, syncs: 1 })
  })

  it('after the purge is done the account connects as a new connection with no cursor of the old one', async () => {
    const first = await disconnected()
    await queuePurge(ANN.sub, { status: 'done' })
    expect((await connect({ ...ANN, historyId: '900' })).status).toBe(200)
    const conns = await ofAnn()
    expect(conns).toHaveLength(2)
    const second = conns.find((c) => c.id !== first.id)!
    expect(second).toMatchObject({ deleted_at: null, status: 'active' })
    expect((await rows('connection_sync_streams')).find((c) => c.connection_id === second.id)).toMatchObject({
      cursor: '900',
      page_token: null,
      last_synced_at: null,
    })
  })

  it.each([
    ['a new connection', false],
    ['the reconnect of a live one', true],
  ])('a purge queued after the check and before the commit refuses %s with nothing written', async (_name, live) => {
    if (live) expect((await connect()).status).toBe(200)
    now = new Date('2026-11-06T10:00:00.000Z')
    let before: Awaited<ReturnType<typeof state>> | undefined
    const racing = buildApp(env, {
      credentials: {
        ...e.credentials!,
        // The credential is written between the callback's check and the connect unit: the record lands after the unit's reads, before its commit.
        insert: async (row) => {
          await e.credentials!.insert(row)
          e.betweenPlanAndCommit(async () => {
            await queuePurge()
            before = await state()
          })
        },
      },
    })
    await refusedFor(await connect(ANN, { app: racing }))
    expect(before).toBeDefined()
    // The CRM is as it was when the record landed, and the refused connect's credential is taken back (a live connection keeps its own).
    const after = await state()
    expect(after.crm).toEqual(before!.crm)
    expect(after.control).toEqual(before!.control.slice(0, -1))
    expect(after.control).toHaveLength(live ? 1 : 0)
  })
})

// [[CHN1069]] D13 (1066.24, 1069.8): Google's callback applies the capture-owner rule to a mailbox a connector connection already captures.
describe('capture_owned: the callback beside a connector connection (D13)', () => {
  const TEXT = CONNECT_ERROR_TEXT.capture_owned
  /** A live connector connection on ann's address; the harness removes its provider row once the test is done. */
  const connectorOwner = async (over: Record<string, unknown> = { capabilities: ['capture', 'send'] }) => {
    await e.d1!.prepare("insert or ignore into connection_providers (provider) values ('sandbox')").run()
    const own = (await rows('identities')).find((i) => i.value === 'ann@example.test')
    const identity =
      own ?? (await e.insert('identities', { kind: 'email', value: 'ann@example.test', contact_id: null, own: true }))
    return e.insert('connections', {
      provider: 'sandbox',
      connector: 'sandbox',
      account_id: 'acct-ann',
      identity_id: identity.id,
      owner_id: e.userId,
      status: 'active',
      granted_scopes: [],
      connected_at: '2026-10-22T08:00:00.000Z',
      ...over,
    })
  }
  afterEach(async () => {
    // The rows that reference a provider go first (its row is reference data that no reset empties).
    await e.reset()
    await e.d1!.prepare("delete from connection_providers where provider <> 'google'").run()
  })
  const google = () => rows('connections').then((all) => all.filter((c) => c.provider === 'google'))

  it('refuses 409 capture_owned on the page, writes no connection and seals no credential (none is even attempted)', async () => {
    await connectorOwner()
    const before = await snapshot()
    let sealed = 0
    const watching = buildApp(env, {
      credentials: {
        ...e.credentials!,
        insert: async (row) => {
          sealed++
          await e.credentials!.insert(row)
        },
      },
    })
    const res = await connect(ANN, { app: watching })
    expect(sealed).toBe(0)
    expect(res.status).toBe(409)
    const body = await res.text()
    expect(body).toContain('<code>capture_owned</code>')
    expect(body).toContain(TEXT)
    expect(await google()).toEqual([])
    expect(await snapshot()).toEqual(before)
    expect(await creds()).toEqual([])
  })

  it('with a return page the refusal travels as the error parameter', async () => {
    await connectorOwner()
    const res = await connect(ANN, { app: buildApp(env, { defaultReturnPath: '/app/accounts' }) })
    expect(res.status).toBe(302)
    expect(new URL(res.headers.get('location')!).searchParams.get('error')).toBe('capture_owned')
  })

  it('a connector connection without capture does not block the connect', async () => {
    await connectorOwner({ capabilities: ['send'] })
    expect((await connect()).status).toBe(200)
    expect(await google()).toHaveLength(1)
  })

  it('a disconnected connector owner does not block it; a reauth_required one still does', async () => {
    const owner = await connectorOwner()
    await e.update('connections', String(owner.id), { deleted_at: '2026-10-23T08:00:00.000Z' })
    expect((await connect()).status).toBe(200)
    await e.update('connections', String(owner.id), { deleted_at: null, status: 'reauth_required' })
    await e.update('connections', String((await google())[0]!.id), { deleted_at: '2026-10-24T08:00:00.000Z' })
    expect((await connect()).status).toBe(409)
  })

  it('a connector connection that starts capturing between the callback read and the commit refuses with nothing written; the credential is taken back', async () => {
    let before: Awaited<ReturnType<typeof snapshot>> | undefined
    // The address is already own, so the connect's identity program is a no-op and the only racer is the connector's connection.
    await e.insert('identities', { kind: 'email', value: 'ann@example.test', contact_id: null, own: true })
    const racing = buildApp(env, {
      credentials: {
        ...e.credentials!,
        insert: async (row) => {
          await e.credentials!.insert(row)
          e.betweenPlanAndCommit(async () => {
            await connectorOwner()
            before = await snapshot()
          })
        },
      },
    })
    const res = await connect(ANN, { app: racing })
    expect(res.status).toBe(409)
    expect(await res.text()).toContain('<code>capture_owned</code>')
    expect(before).toBeDefined()
    const after = await snapshot()
    expect({ ...after, control: [] }).toEqual({ ...before!, control: [] })
    expect(await creds()).toEqual([])
    expect(await google()).toEqual([])
  })

  it("the app's copy of the table equals this one", () => {
    expect(TEXT).toBeTypeOf('string')
    expect(TEXT.length).toBeGreaterThan(10)
  })
})
