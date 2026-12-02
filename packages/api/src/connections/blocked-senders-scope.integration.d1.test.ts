import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../rest/app.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { SEED_AT } from '../test/insert.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'

// [[CORE817]] D22 (817.2 to 817.9, 796.37, 796.38): one blocked-senders table, a mailbox's entries are rows with a connection_id, authorised per row.
// Fixtures are direct inserts: setup bypasses the code under test.
let e: Engine
let app: ReturnType<typeof createApp>
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
  app = createApp({ storage: () => e.binding, userAuthenticator: fakeUserAuthenticator() })
})

const OWNER_SCOPES = ['blocked_senders:read', 'blocked_senders:write', 'connections:read', 'connections:write']
const MEMBER_SCOPES = ['blocked_senders:read', 'connections:read', 'connections:write']
type Caller = { user: 'user1' | 'user2' | 'agent'; scopes: string[] }
// user1 owns the connection A seeded below; user2 does not.
const CALLERS: Record<string, Caller> = {
  ownerOwnsA: { user: 'user1', scopes: OWNER_SCOPES },
  ownerNotOwn: { user: 'user2', scopes: OWNER_SCOPES },
  memberOwnsA: { user: 'user1', scopes: MEMBER_SCOPES },
  memberNotOwn: { user: 'user2', scopes: MEMBER_SCOPES },
  agent: { user: 'agent', scopes: OWNER_SCOPES },
}
const token = (c: Caller) =>
  mintTestUserToken({
    userId: c.user === 'agent' ? e.agentId : c.user === 'user2' ? e.user2Id : e.userId,
    organizationId: e.organizationId,
    scopes: c.scopes,
    kind: c.user === 'agent' ? 'agent' : 'user',
  })
const call = async (c: Caller, method: string, path: string, body?: unknown) => {
  const res = await app.request(`https://vibase.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token(c)}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
}
const PATH = '/meta/v1/blocked-senders'
const create = (c: Caller, body: unknown) => call(c, 'POST', PATH, body)
const del = (c: Caller, id: string) => call(c, 'DELETE', `${PATH}/${id}`)
const patch = (c: Caller, id: string, body: unknown) => call(c, 'PATCH', `/meta/v1/connections/${id}`, body)
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]
const bsEvents = async (type?: string) =>
  (await e.events()).filter((x: any) => (type ? x.type === type : String(x.type).startsWith('blocked_sender.')))

let n = 0
async function seedConnection(over: Record<string, unknown> = {}) {
  n++
  const identity = await e.insert('identities', {
    kind: 'email',
    value: `own-${n}@vibase.test`,
    contact_id: null,
    own: true,
  })
  const c = await e.insert('connections', {
    provider: 'google',
    account_id: `sub-${n}`,
    identity_id: identity.id,
    owner_id: e.userId,
    status: 'active',
    granted_scopes: ['openid'],
    connected_at: SEED_AT,
    ...over,
  })
  for (const l of ['INBOX', 'SENT']) await e.insert('connection_capture_labels', { connection_id: c.id, label_id: l })
  return c.id as string
}
const entry = (kind: 'address' | 'domain', value: string, connection_id: string | null = null) =>
  e.insert('blocked_senders', { kind, value, connection_id })

describe('authority per row (796.37): the matrix', () => {
  // [caller, expected status, expected code] for each action
  const CREATE_NULL: Array<[string, number, string | undefined]> = [
    ['ownerOwnsA', 201, undefined],
    ['ownerNotOwn', 201, undefined],
    ['memberOwnsA', 403, 'insufficient_scope'],
    ['memberNotOwn', 403, 'insufficient_scope'],
    ['agent', 403, 'user_required'],
  ]
  const CREATE_A: Array<[string, number, string | undefined]> = [
    ['ownerOwnsA', 201, undefined],
    ['ownerNotOwn', 403, 'not_connection_owner'],
    ['memberOwnsA', 201, undefined],
    ['memberNotOwn', 403, 'not_connection_owner'],
    ['agent', 403, 'user_required'],
  ]
  const DELETE_NULL: Array<[string, number, string | undefined]> = [
    ['ownerOwnsA', 204, undefined],
    ['ownerNotOwn', 204, undefined],
    ['memberOwnsA', 403, 'insufficient_scope'],
    ['memberNotOwn', 403, 'insufficient_scope'],
    ['agent', 403, 'user_required'],
  ]
  const DELETE_A: Array<[string, number, string | undefined]> = [
    ['ownerOwnsA', 204, undefined],
    ['ownerNotOwn', 403, 'not_connection_owner'],
    ['memberOwnsA', 204, undefined],
    ['memberNotOwn', 403, 'not_connection_owner'],
    ['agent', 403, 'user_required'],
  ]

  it.each(CREATE_NULL)('create with no connection_id: %s -> %i %s', async (who, status, code) => {
    const r = await create(CALLERS[who]!, { kind: 'domain', value: 'spam.example' })
    expect([r.status, r.body?.error?.code]).toEqual([status, code])
    if (status === 201) expect(r.body.connection_id).toBeNull()
    expect(await bsEvents()).toHaveLength(status === 201 ? 1 : 0)
  })

  it.each(CREATE_A)('create on connection A: %s -> %i %s', async (who, status, code) => {
    const a = await seedConnection()
    const r = await create(CALLERS[who]!, { kind: 'domain', value: 'spam.example', connection_id: a })
    expect([r.status, r.body?.error?.code]).toEqual([status, code])
    if (status === 201) expect(r.body).toMatchObject({ connection_id: a, created_by: e.userId })
    expect(await bsEvents()).toHaveLength(status === 201 ? 1 : 0)
  })

  it.each(DELETE_NULL)('delete a null row: %s -> %i %s', async (who, status, code) => {
    const row = await entry('domain', 'spam.example')
    const r = await del(CALLERS[who]!, row.id as string)
    expect([r.status, r.body?.error?.code]).toEqual([status, code])
    const stored = (await e.rows('blocked_senders')).find((x) => x.id === row.id)
    expect(stored?.deleted_at === null).toBe(status !== 204)
  })

  it.each(DELETE_A)('delete an A row: %s -> %i %s', async (who, status, code) => {
    const a = await seedConnection()
    const row = await entry('domain', 'spam.example', a)
    const r = await del(CALLERS[who]!, row.id as string)
    expect([r.status, r.body?.error?.code]).toEqual([status, code])
    const stored = (await e.rows('blocked_senders')).find((x) => x.id === row.id)
    expect(stored?.deleted_at === null).toBe(status !== 204)
  })

  it('refusal order on create: user_required, then the body, then scope / connection', async () => {
    const a = await seedConnection()
    expect(refusal(await create(CALLERS.agent!, { kind: 'nope', connection_id: a }))).toEqual([403, 'user_required'])
    expect(refusal(await create(CALLERS.memberNotOwn!, { kind: 'nope', value: 'x', connection_id: a }))).toEqual([
      400,
      'validation_error',
    ])
    expect(
      refusal(await create(CALLERS.memberOwnsA!, { kind: 'domain', value: 'x.example', connection_id: 'nope' })),
    ).toEqual([400, 'validation_error'])
  })

  it('create on an unknown or disconnected connection is 404; its owner can still lift its entries after disconnect', async () => {
    const a = await seedConnection()
    const row = await entry('domain', 'spam.example', a)
    expect(
      refusal(
        await create(CALLERS.ownerOwnsA!, {
          kind: 'domain',
          value: 'x.example',
          connection_id: '0190b2c4-0000-7000-8000-00000000dead',
        }),
      ),
    ).toEqual([404, 'not_found'])
    await e.update('connections', a, { deleted_at: SEED_AT })
    expect(
      refusal(await create(CALLERS.ownerOwnsA!, { kind: 'domain', value: 'y.example', connection_id: a })),
    ).toEqual([404, 'not_found'])
    expect(refusal(await del(CALLERS.memberNotOwn!, row.id as string))).toEqual([403, 'not_connection_owner'])
    expect((await del(CALLERS.memberOwnsA!, row.id as string)).status).toBe(204)
    expect(refusal(await del(CALLERS.memberOwnsA!, row.id as string))).toEqual([404, 'not_found'])
  })

  it('a caller with neither scope is refused at the gate; either scope is enough to pass it', async () => {
    const none: Caller = { user: 'user1', scopes: ['blocked_senders:read'] }
    expect(refusal(await create(none, { kind: 'domain', value: 'x.example' }))).toEqual([403, 'insufficient_scope'])
    const onlyBlocked: Caller = { user: 'user1', scopes: ['blocked_senders:read', 'blocked_senders:write'] }
    const a = await seedConnection()
    // blocked_senders:write without connections:write cannot touch a mailbox's entries
    expect(refusal(await create(onlyBlocked, { kind: 'domain', value: 'x.example', connection_id: a }))).toEqual([
      403,
      'insufficient_scope',
    ])
    expect((await create(onlyBlocked, { kind: 'domain', value: 'x.example' })).status).toBe(201)
  })

  it('duplicates are per scope: the same value instance-wide, on A and on B are three live rows; a second in one scope is 409; a lifted row frees its slot', async () => {
    const a = await seedConnection()
    const b = await seedConnection()
    const mk = (connection_id?: string) =>
      create(CALLERS.ownerOwnsA!, {
        kind: 'domain',
        value: 'spam.example',
        ...(connection_id ? { connection_id } : {}),
      })
    const g = await mk()
    const ra = await mk(a)
    const rb = await mk(b)
    expect([g.status, ra.status, rb.status]).toEqual([201, 201, 201])
    for (const scope of [undefined, a, b]) expect(refusal(await mk(scope))).toEqual([409, 'blocked_sender_exists'])
    expect((await e.rows('blocked_senders')).filter((r) => r.deleted_at === null)).toHaveLength(3)
    expect((await del(CALLERS.ownerOwnsA!, ra.body.id)).status).toBe(204)
    expect((await mk(a)).status).toBe(201)
  })

  it('MCP: the member who owns A creates an A entry through blocked_senders_create, and sees both tools without blocked_senders:write', async () => {
    const a = await seedConnection()
    const rpc = async (method: string, params: unknown = {}) =>
      (await (
        await app.request('/mcp', {
          method: 'POST',
          headers: { authorization: `Bearer ${token(CALLERS.memberOwnsA!)}`, 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
      ).json()) as any
    const tools = (await rpc('tools/list')).result.tools.map((t: any) => t.name)
    expect(tools).toContain('blocked_senders_create')
    expect(tools).toContain('blocked_senders_delete')
    const made = await rpc('tools/call', {
      name: 'blocked_senders_create',
      arguments: { kind: 'domain', value: 'mcp.example', connection_id: a },
    })
    expect(made.result.isError, JSON.stringify(made)).not.toBe(true)
    expect(JSON.stringify(made)).toContain(a)
    const denied = await rpc('tools/call', {
      name: 'blocked_senders_create',
      arguments: { kind: 'domain', value: 'mcp2.example' },
    })
    expect(denied.result.isError).toBe(true)
    expect(JSON.stringify(denied)).toContain('insufficient_scope')
  })
})

describe("the connection's list is a diff through blocked_senders (817.9)", () => {
  it('keeps one entry (same id, no event), soft-deletes one (event), adds one (event, created_by the actor); connection.updated as before; the record lists only live rows', async () => {
    const a = await seedConnection()
    const keep = await entry('domain', 'keep.example', a)
    const drop = await entry('domain', 'drop.example', a)
    const mark = (await e.events()).length
    const r = await patch(CALLERS.memberOwnsA!, a, {
      blocked_senders: [
        { kind: 'domain', value: 'keep.example' },
        { kind: 'address', value: 'new@add.example' },
      ],
    })
    expect(r.status).toBe(200)
    expect(r.body.blocked_senders).toEqual([
      { kind: 'address', value: 'new@add.example' },
      { kind: 'domain', value: 'keep.example' },
    ])
    const rows = await e.rows('blocked_senders')
    expect(rows.find((x) => x.id === keep.id)?.deleted_at).toBeNull()
    expect(rows.find((x) => x.id === drop.id)?.deleted_at).not.toBeNull()
    const added = rows.find((x) => x.value === 'new@add.example')!
    expect(added).toMatchObject({ connection_id: a, created_by: e.userId, kind: 'address' })
    expect(added.deleted_at).toBeNull()
    const fresh = (await e.events()).slice(mark)
    const types = fresh.map((x: any) => x.type).sort()
    expect(types).toEqual(['blocked_sender.created', 'blocked_sender.deleted', 'connection.updated'])
    const deleted = fresh.find((x: any) => x.type === 'blocked_sender.deleted')!
    expect(deleted.resource_id).toBe(drop.id)
    expect(deleted.after).toBeNull()
    const created = fresh.find((x: any) => x.type === 'blocked_sender.created')!
    expect(created.resource_id).toBe(added.id)
    expect(created.actor_id).toBe(e.userId)
    expect(fresh.some((x: any) => x.resource_id === keep.id)).toBe(false)
    // the connection read shows the live rows only
    const got = (await call(CALLERS.memberOwnsA!, 'GET', `/meta/v1/connections/${a}`)).body
    expect(got.blocked_senders).toHaveLength(2)
  })

  it('does not touch instance-wide rows or another mailbox’s rows; an empty list lifts all of its own', async () => {
    const a = await seedConnection()
    const b = await seedConnection()
    const g = await entry('domain', 'same.example')
    const other = await entry('domain', 'same.example', b)
    await entry('domain', 'same.example', a)
    expect((await patch(CALLERS.ownerOwnsA!, a, { blocked_senders: [] })).status).toBe(200)
    const live = (await e.rows('blocked_senders')).filter((x) => x.deleted_at === null).map((x) => x.id)
    expect(live.sort()).toEqual([g.id, other.id].sort())
  })

  it('a refused update (not the owner) writes no row and no event', async () => {
    const a = await seedConnection()
    await entry('domain', 'keep.example', a)
    const before = await e.rows('blocked_senders')
    const mark = (await e.events()).length
    const r = await patch(CALLERS.memberNotOwn!, a, { blocked_senders: [{ kind: 'domain', value: 'x.example' }] })
    expect(refusal(r)).toEqual([403, 'not_connection_owner'])
    expect(await e.rows('blocked_senders')).toEqual(before)
    expect((await e.events()).length).toBe(mark)
  })
})

describe('read side (796.38)', () => {
  it('a member and an agent holding blocked_senders:read list and get a mailbox entry with its connection_id; the feed shows both events from the connection path only under blocked_senders:read', async () => {
    const a = await seedConnection()
    const old = await entry('domain', 'old.example', a)
    await patch(CALLERS.ownerOwnsA!, a, { blocked_senders: [{ kind: 'domain', value: 'new.example' }] })
    const readers: Caller[] = [
      { user: 'user2', scopes: ['blocked_senders:read'] },
      { user: 'agent', scopes: ['blocked_senders:read'] },
    ]
    for (const c of readers) {
      const list = await call(c, 'GET', PATH)
      expect(list.status).toBe(200)
      const added = list.body.data.find((x: any) => x.value === 'new.example')
      expect(added.connection_id).toBe(a)
      expect((await call(c, 'GET', `${PATH}/${added.id}`)).body.connection_id).toBe(a)
    }
    expect((await call(readers[0]!, 'GET', `${PATH}/${old.id}`)).status).toBe(404)
    const feed = async (scopes: string[]) =>
      ((await call({ user: 'user1', scopes }, 'GET', '/api/v1/events?limit=200')).body.data as { type: string }[])
        .map((x) => x.type)
        .filter((t) => t.startsWith('blocked_sender.'))
        .sort()
    expect(await feed(['events:read', 'blocked_senders:read'])).toEqual([
      'blocked_sender.created',
      'blocked_sender.deleted',
    ])
    expect(await feed(['events:read', 'tags:read'])).toEqual([])
  })
})
