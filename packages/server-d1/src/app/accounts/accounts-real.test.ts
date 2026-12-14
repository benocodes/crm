import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { ScopeSet, sealToken } from '@vibase/api'
import { connectMailbox } from '../../../../api/src/connections/connect-mailbox.js'
import { clerkUser, mintClerkToken } from '@vibase/api/test/clerk'
import { d1Binding } from '@vibase/storage-d1'
import { bootstrapD1, clerkKit, composeD1Worker, openWorkerD1, type ClerkKit, type WorkerD1 } from '../../test/kit.js'
import { createApi } from '../session/api.js'
import { buildAccountsView, purgeRefusal } from './view-model.js'
import { buildUpdate, saveAction, valuesFromRecord } from './settings-model.js'
import { credentialStoreFor } from '../../compose.js'
import { claimLease } from '../../../../api/src/sync/lease.js'

// [[UI467]] group 6 (D2, D10, D12): the page's API client and view model over the REAL composed Worker on D1, as the owner and as a member, with two owners' mailboxes seeded through the connect operation.
const KEY = new Uint8Array(32).fill(5)
const NOW = new Date('2026-11-18T12:00:00.000Z')
let w: WorkerD1
let ck: ClerkKit
let org: string
let worker: ReturnType<typeof composeD1Worker>
const tokens: Record<string, string> = {}

beforeAll(async () => {
  w = await openWorkerD1()
  ck = await clerkKit()
})
afterAll(() => w.dispose())

const callerApi = (who: 'owner' | 'member', target: () => ReturnType<typeof composeD1Worker> = () => worker) =>
  createApi({
    origin: 'https://vibase.test',
    getToken: async () => tokens[who]!,
    fetch: ((input: RequestInfo | URL, init?: RequestInit) =>
      target().fetch(new Request(input as string, init), { waitUntil: () => {} } as never)) as typeof fetch,
  })

const connect = async (actor: string, mailbox: string) => {
  const binding = d1Binding(w.d1, { organizationId: org, authProvider: 'clerk', authOrgId: ck.issuer.issuer })
  const env = {
    actor: { id: actor, kind: 'user' as const },
    organizationId: org,
    scopes: ScopeSet.parse([]),
    now: NOW,
    newId: uuidv7,
    randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
  }
  const out = await connectMailbox(
    { binding: binding, credentials: credentialStoreFor({ CONTROL_DB: w.control }) },
    env,
    {
      google_sub: `sub-${mailbox}`,
      mailbox,
      own_addresses: [mailbox],
      granted_scopes: ['openid', 'email', 'https://www.googleapis.com/auth/gmail.readonly'],
      sealed: await sealToken(KEY, 'refresh', crypto.getRandomValues(new Uint8Array(12))),
      key_version: 1,
      cursor: '1',
    },
  )
  return out.connection_id
}

let ownerId: string
let memberId: string
let ownerConn: string
let memberConn: string
beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  worker = composeD1Worker({ ...ck.env, DB: w.d1 } as never, { fetch: ck.fetch })
  const boot = await bootstrapD1(w.d1, { organizationName: 'Acme', agentName: 'bot', authOrgId: ck.issuer.issuer })
  org = boot.organizationId
  for (const [who, sub, role] of [
    ['owner', 'user_acc_owner', 'owner'],
    ['member', 'user_acc_member', 'member'],
  ] as const) {
    tokens[who] = await mintClerkToken(ck.issuer, { sub, extra: { vibase_role: role } })
    ck.profiles.set(sub, clerkUser({ id: sub, email: `${who}@vibase.test`, role }))
  }
  ownerId = (await callerApi('owner').me()).body!.user!.id
  memberId = (await callerApi('member').me()).body!.user!.id
  ownerConn = await connect(ownerId, 'own-mailbox@vibase.test')
  memberConn = await connect(memberId, 'a-member-mailbox@vibase.test')
  await w.d1.prepare("update connections set status = 'reauth_required' where id = ?").bind(memberConn).run()
  await w.d1
    .prepare(
      "update connection_sync_streams set last_error_code = 'invalid_grant' where connection_id = ? and stream = 'mail'",
    )
    .bind(memberConn)
    .run()
})

async function viewAs(who: 'owner' | 'member') {
  const api = callerApi(who)
  const me = (await api.me()).body!
  const list = await api.connections()
  expect(list.status).toBe(200)
  const addresses: Record<string, string | null> = {}
  for (const c of list.body!) addresses[c.id] = (await api.identityAddress(c.identity_id)).body
  return {
    me,
    list: list.body!,
    view: buildAccountsView({
      scopes: me.active_organization!.scopes,
      userId: me.user!.id,
      workspaceRole: me.active_organization!.role!,
      connections: list.body!,
      purges: [],
      addresses,
      now: NOW,
    }),
  }
}

// [[UI827]] D1, D2: the derived `syncing` field over the composed Worker. The lease is compared with D1's real clock (D3), so the claim uses it, not `NOW`.
describe('syncing over real responses', () => {
  it("connections.list shows a held lease as syncing and the owner's other mailbox as not", async () => {
    const idle = await connect(ownerId, 'idle-mailbox@vibase.test')
    const binding = d1Binding(w.d1, { organizationId: org, authProvider: 'clerk', authOrgId: ck.issuer.issuer })
    expect(
      await claimLease({ binding, organizationId: org, clock: () => new Date() }, ownerConn, 'mail', ownerId, 'run-1'),
    ).toBe(true)
    const list = await callerApi('owner').connections()
    expect(list.status).toBe(200)
    const syncing = Object.fromEntries(
      (list.body as unknown as Array<{ id: string; syncing: unknown }>).map((c) => [c.id, c.syncing]),
    )
    expect(syncing[ownerConn]).toBe(true)
    expect(syncing[idle]).toBe(false)
  })

  // [[UI832]] ([[UI827]] D7): the same real list through the page's view model.
  it('the view shows Syncing… on the mailbox whose lease is held and Not synced yet on the idle one', async () => {
    const idle = await connect(ownerId, 'idle-mailbox@vibase.test')
    const binding = d1Binding(w.d1, { organizationId: org, authProvider: 'clerk', authOrgId: ck.issuer.issuer })
    expect(
      await claimLease({ binding, organizationId: org, clock: () => new Date() }, ownerConn, 'mail', ownerId, 'run-1'),
    ).toBe(true)
    const { view } = await viewAs('owner')
    const meta = Object.fromEntries(view.yours.map((r) => [r.id, r.meta]))
    expect(meta).toEqual({ [ownerConn]: ['Syncing…'], [idle]: ['Not synced yet'] })
  })
})

describe('the view model over real responses', () => {
  it("as the owner: own mailbox in Your accounts, the member's reauth_required one in Other members' accounts with Settings, Disconnect and Remove", async () => {
    const { view, list } = await viewAs('owner')
    expect(list.map((c) => c.id).sort()).toEqual([ownerConn, memberConn].sort())
    expect(view.access).toBe(true)
    expect(view.canConnect).toBe(true)
    expect(view.yours).toEqual([
      expect.objectContaining({
        id: ownerConn,
        title: 'own-mailbox@vibase.test',
        status: { text: 'Connected', tone: 'neutral' },
        actions: ['settings', 'sync', 'disconnect', 'purge'],
      }),
    ])
    expect(view.others).toEqual([
      expect.objectContaining({
        id: memberConn,
        title: 'a-member-mailbox@vibase.test',
        status: { text: 'Needs reconnect', tone: 'warning' },
        actions: ['settings', 'disconnect', 'purge'],
        meta: [
          "Another member's mailbox",
          'Not synced yet',
          'Google no longer accepts this connection. Reconnect to resume syncing. (invalid_grant)',
        ],
      }),
    ])
  })

  it('as a member: the same two rows with the sides swapped, and Reconnect on their own reauth_required row', async () => {
    const { view } = await viewAs('member')
    expect(view.yours).toEqual([
      expect.objectContaining({
        id: memberConn,
        title: 'a-member-mailbox@vibase.test',
        actions: ['settings', 'reconnect', 'disconnect', 'purge'],
      }),
    ])
    expect(view.others).toEqual([
      expect.objectContaining({
        id: ownerConn,
        title: 'own-mailbox@vibase.test',
        actions: ['settings', 'sync', 'disconnect'],
      }),
    ])
  })

  it('me.get gives the user id the split is made on, and it is the real owner_id', async () => {
    const { me, list } = await viewAs('owner')
    expect(me.user!.id).toBe(ownerId)
    expect(list.find((c) => c.id === ownerConn)!.owner_id).toBe(ownerId)
    expect(list.find((c) => c.id === memberConn)!.owner_id).toBe(memberId)
  })
})

// [[UI468]] group 6 (D6 to D9): the new client methods against the same Worker. Unconfigured, `connections.sync` answers 501 (the Worker refuses before it reads the connection); configured with Google and a GMAIL_SYNC binding it answers 409 on a reauth_required row and 202 on an active one.
describe('settings, sync and disconnect over real responses', () => {
  const created: unknown[] = []
  const configured = () =>
    composeD1Worker(
      {
        ...ck.env,
        DB: w.d1,
        GOOGLE_CLIENT_ID: 'fake-client-id.apps.test',
        GOOGLE_CLIENT_SECRET: 'fake-client-secret',
        OAUTH_STATE_SECRET: 'state-secret',
        CREDENTIALS_KEY: Buffer.from(KEY).toString('base64'),
        GMAIL_SYNC: { create: async (o: unknown) => void created.push(o) },
      } as never,
      { fetch: ck.fetch },
    )

  it("connections.get as the member reads the owner's record, and the form model reads it", async () => {
    const r = await callerApi('member').connection(ownerConn)
    expect(r.status).toBe(200)
    expect(r.body).toMatchObject({ id: ownerConn, owner_id: ownerId })
    const values = valuesFromRecord(r.body as never)
    expect(values.labels.concat(values.otherLabels).sort()).toEqual(
      [...(r.body as { capture_labels: string[] }).capture_labels].sort(),
    )
    expect(values.contactCreation).toBe('sent')
  })

  it('connections.update as the owner with a P3 body answers 200 and the record the form model reads back', async () => {
    const api = callerApi('owner')
    const initial = valuesFromRecord((await api.connection(ownerConn)).body as never)
    const plan = buildUpdate(initial, {
      ...initial,
      otherLabels: ['Label_1'],
      blocked: ['Spam@Example.com', 'bulk.example.org'],
      contactCreation: 'none',
      excludeGroupAddresses: true,
    })
    expect(plan.kind).toBe('changes')
    if (plan.kind !== 'changes') return
    const r = await api.updateConnection(ownerConn, plan.body)
    expect(r.status).toBe(200)
    expect(saveAction(r)).toBe('saved')
    const back = valuesFromRecord(r.body as never)
    expect(back.blocked.sort()).toEqual(['bulk.example.org', 'spam@example.com'])
    expect(back.otherLabels).toEqual(['Label_1'])
    expect(back.contactCreation).toBe('none')
    expect(back.excludeGroupAddresses).toBe(true)
    expect(buildUpdate(back, back)).toEqual({ kind: 'unchanged' })
    // A bad value is the server's 400 with its message, which the page shows.
    const bad = await api.updateConnection(ownerConn, { blocked_senders: [{ kind: 'address', value: 'nope@' }] })
    expect(bad.status).toBe(400)
    expect(saveAction(bad)).toBe('invalid')
    expect(bad.message).toMatch(/blocked_senders\[0\]/)
  })

  it("connections.update as the member on the owner's mailbox answers 403 not_connection_owner, which the view model maps to a reload", async () => {
    const r = await callerApi('member').updateConnection(ownerConn, { contact_creation: 'none' })
    expect(r.status).toBe(403)
    expect(r.code).toBe('not_connection_owner')
    expect(saveAction(r)).toBe('reload')
  })

  it('connections.sync: 501 without Google or GMAIL_SYNC; 409 on reauth_required and 202 on an active row once configured', async () => {
    const plain = await callerApi('owner').syncConnection(ownerConn)
    expect(plain.status).toBe(501)
    expect(plain.code).toBe('provider_not_configured')
    const withGoogle = (who: 'owner' | 'member') => callerApi(who, configured)
    const inactive = await withGoogle('member').syncConnection(memberConn)
    expect(inactive.status).toBe(409)
    expect(inactive.code).toBe('connection_inactive')
    const accepted = await withGoogle('owner').syncConnection(ownerConn)
    expect(accepted.status).toBe(202)
    expect(created).toHaveLength(1)
  })

  it('connections.delete answers 204, then connections.get 404; captured rows are not touched', async () => {
    const api = callerApi('owner')
    const count = async () => ((await w.d1.prepare('select count(*) as n from messages').first()) as { n: number }).n
    const before = await count()
    expect((await api.deleteConnection(ownerConn)).status).toBe(204)
    const gone = await api.connection(ownerConn)
    expect(gone.status).toBe(404)
    expect(await count()).toBe(before)
    expect((await api.deleteConnection(ownerConn)).status).toBe(404)
  })
})

// [[CHN861]] group 4: the purge calls the page makes, and the view model over their real answers.
describe('purge over real responses', () => {
  const rows = async (who: 'owner' | 'member') => {
    const api = callerApi(who)
    const me = (await api.me()).body!
    const live = await api.connections()
    const gone = await api.disconnectedConnections()
    const purges = await api.connectionPurges()
    expect([live.status, gone.status, purges.status]).toEqual([200, 200, 200])
    const addresses: Record<string, string | null> = {}
    for (const c of [...live.body!, ...gone.body!]) addresses[c.id] = (await api.identityAddress(c.identity_id)).body
    return {
      live: live.body!,
      gone: gone.body!,
      purges: purges.body!,
      view: buildAccountsView({
        scopes: me.active_organization!.scopes,
        userId: me.user!.id,
        workspaceRole: me.active_organization!.role!,
        connections: [...live.body!, ...gone.body!],
        purges: purges.body!,
        addresses,
        now: new Date(),
      }),
    }
  }

  it('the owner purges: 202 with the record the page reads; the row is under Disconnected with status active, and get and list carry what the page reads', async () => {
    const before = await rows('owner')
    expect(before.view.yours[0]!.actions).toContain('purge')
    expect(before.view.others[0]!.actions).toContain('purge')
    expect(before.view.disconnected).toEqual([])
    expect(before.purges).toEqual([])

    const api = callerApi('owner')
    const r = await api.purgeConnection(ownerConn, 'OWN-Mailbox@vibase.test')
    expect(r.status).toBe(202)
    expect(r.body).toMatchObject({
      provider: 'google',
      account_id: 'sub-own-mailbox@vibase.test',
      status: 'queued',
      counts: null,
      finished_at: null,
    })

    const after = await rows('owner')
    expect(after.live.map((c) => c.id)).toEqual([memberConn])
    expect(after.gone).toEqual([
      expect.objectContaining({
        id: ownerConn,
        provider: 'google',
        account_id: 'sub-own-mailbox@vibase.test',
        status: 'active',
        disconnected_at: expect.stringMatching(/^\d{4}-/),
        created_at: expect.stringMatching(/^\d{4}-/),
      }),
    ])
    expect(after.view.yours).toEqual([])
    expect(after.view.disconnected).toEqual([
      expect.objectContaining({
        id: ownerConn,
        title: 'own-mailbox@vibase.test',
        status: { text: 'Removing…', tone: 'warning' },
        actions: [],
        pollPurgeId: r.body!.id,
      }),
    ])
    const record = {
      id: r.body!.id,
      provider: 'google',
      account_id: 'sub-own-mailbox@vibase.test',
      status: 'queued',
      counts: null,
      created_at: expect.stringMatching(/^\d{4}-/),
      finished_at: null,
    }
    expect(after.purges).toEqual([expect.objectContaining(record)])
    const one = await api.connectionPurge(r.body!.id)
    expect(one.status).toBe(200)
    expect(one.body).toMatchObject(record)

    // [[CORE932]] D12: the machinery columns as the job's failure writes them (the writer is proven in the api package); the page's row says so, from get and list.
    await w.d1
      .prepare(
        "update connection_purges set failures = 1, last_error_code = 'drift', last_error_at = ?, retry_at = ? where id = ?",
      )
      .bind('2026-12-05T10:00:00.000Z', '2026-12-05T10:01:00.000Z', r.body!.id)
      .run()
    expect((await api.connectionPurge(r.body!.id)).body!.failure).toEqual({
      code: 'drift',
      at: '2026-12-05T10:00:00.000Z',
      attempts: 1,
      retry_at: '2026-12-05T10:01:00.000Z',
    })
    const failing = await rows('owner')
    expect(failing.view.disconnected[0]).toMatchObject({ status: { text: 'Removing…' } })
    expect(failing.view.disconnected[0]!.meta).toContain('The last attempt failed. Vibase retries automatically.')

    // A finished record, as the runner leaves it: the page reads the counts from get and list.
    const counts = {
      messages_removed: 2,
      messages_detached: 0,
      threads_removed: 2,
      interactions_removed: 2,
      files_removed: 0,
      objects_deleted: 4,
      events_scrubbed: 6,
      links_removed: 0,
      requests_detached: 0,
    }
    await w.d1
      .prepare("update connection_purges set status = 'done', counts = ?, finished_at = ? where id = ?")
      .bind(JSON.stringify(counts), new Date(Date.now() + 1000).toISOString(), r.body!.id)
      .run()
    expect((await api.connectionPurge(r.body!.id)).body).toMatchObject({ status: 'done', counts })
    const finished = await rows('owner')
    expect(finished.view.disconnected[0]).toMatchObject({ status: { text: 'Removed' }, actions: [] })
    expect(finished.view.disconnected[0]!.meta).toContain('Deleted 2 messages, 2 threads and 0 attachments.')
  })

  it("a member gets no action on the owner's mailbox, and a request for it is 403 not_connection_owner with the page's words", async () => {
    const { view } = await rows('member')
    expect(view.others[0]!.actions).not.toContain('purge')
    expect(view.yours[0]!.actions).toContain('purge')
    const r = await callerApi('member').purgeConnection(ownerConn, 'own-mailbox@vibase.test')
    expect([r.status, r.code]).toEqual([403, 'not_connection_owner'])
    expect(purgeRefusal(r, 'own-mailbox@vibase.test')).toBe(
      "Only the mailbox's owner or a workspace owner can remove this mailbox. (not_connection_owner)",
    )
    expect((await callerApi('member').connectionPurges()).body).toEqual([])
  })

  it('a wrong address is 400 confirmation_mismatch and queues nothing', async () => {
    const r = await callerApi('owner').purgeConnection(ownerConn, 'own-mailbox@vibase.test ')
    expect([r.status, r.code]).toEqual([400, 'confirmation_mismatch'])
    expect((await callerApi('owner').connectionPurges()).body).toEqual([])
  })
})

// [[CHN986]] ([[CHN983]] D17): the Calendar group's model over the real record and the real update.
describe('the calendar settings over the real Worker', () => {
  it('the owner turns one on with a mail setting in one update, and the next read keeps it', async () => {
    const api = callerApi('owner')
    const record = (await api.connection(ownerConn)).body!
    expect(record).toMatchObject({
      provider: 'google',
      granted_scopes: ['openid', 'email', 'https://www.googleapis.com/auth/gmail.readonly'],
      capture_private_events: false,
      capture_internal_events: false,
      capture_events_without_contact: false,
      calendar_last_error_code: null,
    })
    const before = valuesFromRecord(record)
    const plan = buildUpdate(before, { ...before, capturePrivateEvents: true, contactCreation: 'none' })
    expect(plan).toEqual({ kind: 'changes', body: { contact_creation: 'none', capture_private_events: true } })

    const r = await api.updateConnection(ownerConn, (plan as { body: object }).body)

    expect(saveAction(r)).toBe('saved')
    expect(valuesFromRecord((await api.connection(ownerConn)).body!)).toMatchObject({
      capturePrivateEvents: true,
      captureInternalEvents: false,
      contactCreation: 'none',
    })
  })

  it('carries the calendar error code the run recorded', async () => {
    await w.d1
      .prepare(
        "insert into connection_sync_streams (connection_id, stream, last_error_code, created_by, created_at) values (?, 'calendar', ?, ?, ?)",
      )
      .bind(ownerConn, 'calendar_api_disabled', ownerId, NOW.toISOString())
      .run()
    expect((await callerApi('owner').connection(ownerConn)).body).toMatchObject({
      calendar_last_error_code: 'calendar_api_disabled',
    })
  })
})
