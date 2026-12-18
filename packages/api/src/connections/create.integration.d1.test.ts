import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import { uuidv7 } from '@vibase/storage'
import { createApp } from '../rest/app.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'

// [[CHN1069]] D11, D12, D13, D10's connect half (1066.22-1066.24, 1069.4-1069.8): `connections.create` on a local D1 binding, with fixture connectors built by the kit.
// The unit's own guards are proven by drift (a writer between the plan and the commit); the matrix is one case per refusal code.
let e: Engine
let now: Date
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
  now = new Date('2026-11-05T10:00:00.000Z')
  connect.mockReset()
  connect.mockImplementation(answerFor())
})
afterEach(async () => {
  await dropFaults()
  // A reference row a test made must not reach the next suite on this database (invariant 2).
  await e.reset()
  await e.d1!.prepare("delete from connection_providers where provider <> 'google'").run()
})

const BASE = 'https://vibase.test'
const ADDRESS = 'ann@example.test'
const provider = defineProvider({ id: 'sandbox' })
/** The connector's `connect`, spied. The kit types a handler's first argument as the host; core calls it with `{ address, capabilities }` (1069.3). */
const connect = vi.fn<(input: unknown) => unknown>()
const answerFor =
  (over: Record<string, unknown> = {}) =>
  async (input: unknown) => {
    const asked = input as { address: string; capabilities: string[] }
    return { account_id: `acct-${asked.address}`, capabilities: asked.capabilities, ...over }
  }
const sandbox = () =>
  defineConnector({
    id: 'sandbox',
    provider,
    channels: ['email'],
    capabilities: ['capture', 'send'],
    connect: ((input: unknown) => connect(input)) as never, // tests feed the runtime parse answers the kit's type refuses
  })
const app = (connectors = [sandbox()]) =>
  createApp({
    storage: () => e.binding,
    userAuthenticator: fakeUserAuthenticator(),
    clock: () => now,
    newId: () => uuidv7(now),
    connectors,
  })

const call = async (
  body: unknown,
  opts: { kind?: 'user' | 'agent'; scopes?: string[]; via?: ReturnType<typeof createApp> } = {},
) => {
  const kind = opts.kind ?? 'user'
  const token = mintTestUserToken({
    userId: kind === 'agent' ? e.agentId : e.userId,
    organizationId: e.organizationId,
    scopes: opts.scopes ?? ['connections:read', 'connections:write'],
    kind,
  })
  const res = await (opts.via ?? app()).request(`${BASE}/meta/v1/connections`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
}
const create = (over: Record<string, unknown> = {}, opts = {}) =>
  call({ connector: 'sandbox', address: ADDRESS, ...over }, opts)

const TABLES = [
  'connections',
  'identities',
  'contacts',
  'events',
  'connection_sync_streams',
  'connection_watches',
] as const
const providers = async () =>
  (
    (await e.d1!.prepare('select provider from connection_providers order by provider').all()).results as {
      provider: string
    }[]
  ).map((r) => r.provider)
const snapshot = async () => ({
  ...Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, (await e.rows(t)).length]))),
  providers: await providers(),
})
const ownIdentity = (value = ADDRESS) => e.insert('identities', { kind: 'email', value, contact_id: null, own: true })
const seedConnection = async (over: Record<string, unknown> = {}) => {
  const identity = (over.identity as { id: string } | undefined) ?? (await ownIdentity())
  const { identity: _unused, ...rest } = over
  return e.insert('connections', {
    provider: 'google',
    account_id: `seed-${Math.random().toString(36).slice(2)}`,
    identity_id: identity.id,
    owner_id: e.userId,
    status: 'active',
    granted_scopes: [],
    connected_at: '2026-10-22T08:00:00.000Z',
    ...rest,
  })
}
const seedConnectorProvider = () =>
  e.d1!.prepare("insert or ignore into connection_providers (provider) values ('sandbox')").run()
const faults: string[] = []
async function abortOn(when: string) {
  const name = `fault_${faults.length}`
  await e.d1!.prepare(`create trigger ${name} before ${when} begin select raise(abort, 'injected fault'); end`).run()
  faults.push(name)
}
const dropFaults = async () => {
  for (const name of faults.splice(0)) await e.d1!.prepare(`drop trigger if exists ${name}`).run()
}

describe('connections.create: the connect unit (D11, D12)', () => {
  it('writes the own identity, the connection with every column, the provider row and exactly one connection.created', async () => {
    const before = await e.rows('events')
    const res = await create()
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({
      provider: 'sandbox',
      connector: 'sandbox',
      capabilities: ['capture', 'send'],
      status: 'active',
      owner_id: e.userId,
      granted_scopes: [],
      account_id: `acct-${ADDRESS}`,
    })
    const [identity] = await e.rows('identities')
    expect(identity).toMatchObject({ kind: 'email', value: ADDRESS, own: true, contact_id: null })
    const [conn] = await e.rows('connections')
    expect(conn).toMatchObject({
      id: res.body.id,
      provider: 'sandbox',
      connector: 'sandbox',
      capabilities: ['capture', 'send'],
      account_id: `acct-${ADDRESS}`,
      identity_id: identity!.id,
      owner_id: e.userId,
      created_by: e.userId,
      status: 'active',
      granted_scopes: [],
      connected_at: now.toISOString(),
      exclude_group_addresses: true,
      exclude_personal_domains: true,
      contact_creation: 'sent',
      deleted_at: null,
    })
    expect(await providers()).toEqual(['google', 'sandbox'])
    const added = (await e.rows('events')).slice(before.length)
    const created = added.filter((r) => r.type === 'connection.created')
    expect(created).toHaveLength(1)
    expect(created[0]!.resource_id).toBe(res.body.id)
    expect((created[0]!.after as any).connector).toBe('sandbox')
    expect((created[0]!.after as any).capabilities).toEqual(['capture', 'send'])
    // The provider row is a reference row: nothing in the log names it.
    expect(added.filter((r) => !/^(connection|identity)\./.test(String(r.type)))).toEqual([])
    // A connector connection has no Gmail machinery (stream, watch, cursor).
    expect(await e.rows('connection_sync_streams')).toEqual([])
    expect(await e.rows('connection_watches')).toEqual([])
    expect(connect).toHaveBeenCalledWith({ address: ADDRESS, capabilities: ['capture', 'send'] })
  })

  it('reuses an own identity the address already has, and writes no second one', async () => {
    const own = await ownIdentity()
    const res = await create()
    expect(res.status).toBe(201)
    expect(await e.rows('identities')).toHaveLength(1)
    expect(res.body.identity_id).toBe(own.id)
  })

  it('a requested subset is what is stored; the connector is asked for that subset', async () => {
    const res = await create({ capabilities: ['send'] })
    expect(res.status).toBe(201)
    expect(res.body.capabilities).toEqual(['send'])
    expect(connect).toHaveBeenCalledWith({ address: ADDRESS, capabilities: ['send'] })
  })

  it('a second connect of the same provider leaves one provider row', async () => {
    expect((await create()).status).toBe(201)
    expect((await create({ address: 'bo@example.test', capabilities: ['send'] })).status).toBe(201)
    expect(await providers()).toEqual(['google', 'sandbox'])
    expect(await e.rows('connections')).toHaveLength(2)
  })

  it('a failing step leaves no row in any table, the provider row included, and the next connect is served', async () => {
    const before = await snapshot()
    await abortOn('insert on connections')
    const res = await create()
    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(await snapshot()).toEqual(before)
    await dropFaults()
    expect((await create()).status).toBe(201)
  })

  describe('drift: a writer between the plan and the commit', () => {
    it('stale identity: the contact-held identity the plan read changes meanwhile; the second plan moves it to own and one identity exists', async () => {
      const contact = await e.insert('contacts', { name: 'Ann' })
      const held = await e.insert('identities', { kind: 'email', value: ADDRESS, contact_id: contact.id, own: false })
      e.betweenPlanAndCommit(
        async () => void (await e.update('identities', String(held.id), { updated_at: '2026-10-30T08:00:00.000Z' })),
      )
      const res = await create()
      expect(res.status).toBe(201)
      expect(connect).toHaveBeenCalledTimes(2)
      const identities = await e.rows('identities')
      expect(identities).toHaveLength(1)
      expect(identities[0]).toMatchObject({ id: held.id, own: true })
      expect((await e.rows('connections'))[0]!.identity_id).toBe(held.id)
    })

    it('an identity inserted meanwhile for the address is a unique-index race of the identity program: 409 conflict and nothing is written', async () => {
      const before = await snapshot()
      e.betweenPlanAndCommit(async () => void (await ownIdentity()))
      const res = await create()
      expect([res.status, res.body.error.code]).toEqual([409, 'conflict'])
      expect((await snapshot()).connections).toBe(before.connections)
      expect(await providers()).toEqual(before.providers)
    })

    it('provider row: the provider appears meanwhile; ON CONFLICT leaves one row and the connect commits', async () => {
      e.betweenPlanAndCommit(async () => void (await seedConnectorProvider()))
      const res = await create()
      expect(res.status).toBe(201)
      expect(await providers()).toEqual(['google', 'sandbox'])
    })

    it('capture guard: a google connection starts capturing the address meanwhile; refused 409 capture_owned and nothing is left', async () => {
      const own = await ownIdentity()
      const before = await snapshot()
      e.betweenPlanAndCommit(async () => void (await seedConnection({ account_id: 'sub-race', identity: own })))
      const res = await create()
      expect([res.status, res.body.error.code]).toEqual([409, 'capture_owned'])
      const after = await snapshot()
      expect(after.connections).toBe(before.connections + 1)
      expect(after.providers).toEqual(before.providers)
      expect((await e.rows('connections')).filter((c) => c.provider === 'sandbox')).toEqual([])
    })

    it('purge guard: a purge of the account is queued meanwhile; refused 409 purge_in_progress and nothing is left', async () => {
      await seedConnectorProvider()
      const other = await ownIdentity('other@example.test')
      const before = await snapshot()
      e.betweenPlanAndCommit(async () => {
        const gone = await seedConnection({
          provider: 'sandbox',
          connector: 'sandbox',
          capabilities: ['send'],
          account_id: `acct-${ADDRESS}`,
          deleted_at: '2026-10-23T08:00:00.000Z',
          identity: other,
        })
        await e.insert('connection_purges', {
          connection_id: gone.id,
          provider: 'sandbox',
          account_id: `acct-${ADDRESS}`,
          mailbox: ADDRESS,
          status: 'queued',
        })
      })
      const res = await create()
      expect([res.status, res.body.error.code]).toEqual([409, 'purge_in_progress'])
      expect((await snapshot()).identities).toBe(before.identities)
      expect((await e.rows('connections')).filter((c) => c.deleted_at === null && c.provider === 'sandbox')).toEqual([])
    })

    it('live-account uniqueness: the same account connects meanwhile; refused 409 already_connected', async () => {
      await seedConnectorProvider()
      e.betweenPlanAndCommit(
        async () =>
          void (await seedConnection({
            provider: 'sandbox',
            connector: 'sandbox',
            capabilities: ['send'],
            account_id: `acct-${ADDRESS}`,
            identity: await ownIdentity('other@example.test'),
          })),
      )
      const res = await create()
      expect([res.status, res.body.error.code]).toEqual([409, 'already_connected'])
      expect((await e.rows('connections')).filter((c) => c.provider === 'sandbox')).toHaveLength(1)
    })
  })
})

describe('connections.create: refusals and the connector answer (D12, D10 connect half; 1069.4-1069.7)', () => {
  type Case = {
    name: string
    status: number
    code: string
    body?: Record<string, unknown>
    opts?: { kind?: 'user' | 'agent'; scopes?: string[]; via?: () => ReturnType<typeof createApp> }
    answer?: () => unknown
    setup?: () => Promise<void>
    /** Whether the connector's `connect` is called at all. */
    called: boolean
  }
  const refuse = (code: string, message = 'refused by the connector') => ({ refused: { code, message } })
  const cases: Case[] = [
    {
      name: 'an agent holding the scope: 403 user_required, before connect is called',
      status: 403,
      code: 'user_required',
      opts: { kind: 'agent', scopes: ['connections:write'] },
      called: false,
    },
    {
      name: 'a caller without connections:write: 403 insufficient_scope',
      status: 403,
      code: 'insufficient_scope',
      opts: { scopes: ['connections:read'] },
      called: false,
    },
    {
      name: 'an unknown connector: 404 connector_not_installed',
      status: 404,
      code: 'connector_not_installed',
      body: { connector: 'nope' },
      called: false,
    },
    {
      name: 'no connector installed at all: 404 connector_not_installed',
      status: 404,
      code: 'connector_not_installed',
      opts: { via: () => app([]) },
      called: false,
    },
    {
      name: 'a capability the connector does not offer: 422 capability_not_offered',
      status: 422,
      code: 'capability_not_offered',
      body: { capabilities: ['bulk_send'] },
      called: false,
    },
    {
      name: "the connector's own refusal: 422 with its code",
      status: 422,
      code: 'address_unknown',
      answer: () => refuse('address_unknown'),
      called: true,
    },
    {
      name: 'a credential in the answer: 502 connector_failed',
      status: 502,
      code: 'connector_failed',
      answer: () => ({ account_id: 'a1', capabilities: ['capture'], credential: { token: 'x' } }),
      called: true,
    },
    {
      name: 'connect throws: 502 connector_failed',
      status: 502,
      code: 'connector_failed',
      answer: () => Promise.reject(new Error('provider down')),
      called: true,
    },
    {
      name: 'a non-object answer (string): 502 connector_failed',
      status: 502,
      code: 'connector_failed',
      answer: () => 'ok',
      called: true,
    },
    {
      name: 'a null answer: 502 connector_failed',
      status: 502,
      code: 'connector_failed',
      answer: () => null,
      called: true,
    },
    {
      name: 'an array answer: 502 connector_failed',
      status: 502,
      code: 'connector_failed',
      answer: () => [],
      called: true,
    },
    {
      name: 'an empty capability list: 502 connector_failed',
      status: 502,
      code: 'connector_failed',
      answer: () => ({ account_id: 'a1', capabilities: [] }),
      called: true,
    },
    {
      name: 'a capability that was not requested: 502 connector_failed',
      status: 502,
      code: 'connector_failed',
      body: { capabilities: ['send'] },
      answer: () => ({ account_id: 'a1', capabilities: ['capture'] }),
      called: true,
    },
    {
      name: 'a capability list that is not strings: 502 connector_failed',
      status: 502,
      code: 'connector_failed',
      answer: () => ({ account_id: 'a1', capabilities: [1] }),
      called: true,
    },
    {
      name: 'no account_id: 502 connector_failed',
      status: 502,
      code: 'connector_failed',
      answer: () => ({ capabilities: ['capture'] }),
      called: true,
    },
    {
      name: 'an empty account_id: 502 connector_failed',
      status: 502,
      code: 'connector_failed',
      answer: () => ({ account_id: '', capabilities: ['capture'] }),
      called: true,
    },
    {
      name: 'a display_name that is not text: 502 connector_failed',
      status: 502,
      code: 'connector_failed',
      answer: () => ({ account_id: 'a1', capabilities: ['capture'], display_name: 5 }),
      called: true,
    },
    {
      name: 'a refusal code outside the rule (upper case): 502 connector_failed',
      status: 502,
      code: 'connector_failed',
      answer: () => refuse('Bad Code'),
      called: true,
    },
    {
      name: 'an empty refusal code: 502 connector_failed',
      status: 502,
      code: 'connector_failed',
      answer: () => refuse(''),
      called: true,
    },
    {
      name: 'a refusal code over 64 characters: 502 connector_failed',
      status: 502,
      code: 'connector_failed',
      answer: () => refuse(`a${'b'.repeat(64)}`),
      called: true,
    },
    {
      name: 'a refusal with no message: 502 connector_failed',
      status: 502,
      code: 'connector_failed',
      answer: () => ({ refused: { code: 'nope' } }),
      called: true,
    },
    {
      name: 'a refusal with an extra success field: 502 connector_failed',
      status: 502,
      code: 'connector_failed',
      answer: () => ({ refused: { code: 'nope', message: 'm' }, account_id: 'a1' }),
      called: true,
    },
    {
      name: 'a live connection on the same (provider, account_id): 409 already_connected naming it',
      status: 409,
      code: 'already_connected',
      called: true,
      setup: async () => {
        await seedConnectorProvider()
        await seedConnection({
          provider: 'sandbox',
          connector: 'sandbox',
          capabilities: ['send'],
          account_id: `acct-${ADDRESS}`,
          identity: await ownIdentity('other@example.test'),
        })
      },
    },
    {
      name: 'a purge of that account that is not done: 409 purge_in_progress',
      status: 409,
      code: 'purge_in_progress',
      called: true,
      setup: async () => {
        await seedConnectorProvider()
        const gone = await seedConnection({
          provider: 'sandbox',
          connector: 'sandbox',
          capabilities: ['send'],
          account_id: `acct-${ADDRESS}`,
          deleted_at: '2026-10-23T08:00:00.000Z',
          identity: await ownIdentity('other@example.test'),
        })
        await e.insert('connection_purges', {
          connection_id: gone.id,
          provider: 'sandbox',
          account_id: `acct-${ADDRESS}`,
          mailbox: ADDRESS,
          status: 'queued',
        })
      },
    },
    {
      name: 'an address that is not an address: 400 validation_error',
      status: 400,
      code: 'validation_error',
      body: { address: 'not an address' },
      called: false,
    },
    {
      name: 'an unknown body field: 400 validation_error',
      status: 400,
      code: 'validation_error',
      body: { colour: 'red' },
      called: false,
    },
    {
      name: 'an empty capabilities list in the request: 400 validation_error',
      status: 400,
      code: 'validation_error',
      body: { capabilities: [] },
      called: false,
    },
  ]

  it.each(cases)('$name', async (c) => {
    if (c.setup) await c.setup()
    if (c.answer) connect.mockImplementation(async () => c.answer!())
    const before = await snapshot()
    const rowsBefore = (await e.rows('events')).length
    const res = await create(c.body ?? {}, { ...c.opts, via: c.opts?.via?.() })
    expect([res.status, res.body.error.code]).toEqual([c.status, c.code])
    expect(connect.mock.calls.length > 0).toBe(c.called)
    expect(await snapshot()).toEqual(before)
    expect(await e.rows('events')).toHaveLength(rowsBefore)
    // The next request is served normally.
    connect.mockImplementation(answerFor({ account_id: 'fresh-account' }))
    await e.d1!.prepare('delete from connection_purges').run()
    const ok = await create({ address: 'next@example.test' })
    expect(ok.status).toBe(201)
  })

  it("the connector's refusal carries its message to the caller", async () => {
    connect.mockImplementation(async () => refuse('address_unknown', 'no such mailbox at the provider'))
    const res = await create()
    expect(res.body.error.message).toBe('no such mailbox at the provider')
  })

  it('already_connected names the live connection', async () => {
    await seedConnectorProvider()
    const live = await seedConnection({
      provider: 'sandbox',
      connector: 'sandbox',
      capabilities: ['send'],
      account_id: `acct-${ADDRESS}`,
      identity: await ownIdentity('other@example.test'),
    })
    const res = await create()
    expect(res.body.error.message).toContain(String(live.id))
  })

  it('a connect after the live connection was disconnected is served (the unique index is over live rows)', async () => {
    await seedConnectorProvider()
    await seedConnection({
      provider: 'sandbox',
      connector: 'sandbox',
      capabilities: ['send'],
      account_id: `acct-${ADDRESS}`,
      deleted_at: '2026-10-23T08:00:00.000Z',
      identity: await ownIdentity('other@example.test'),
    })
    expect((await create()).status).toBe(201)
  })
})

describe('connections.create: capture has one owner per account (D13, 1069.8)', () => {
  const ownerRows = {
    google: () => seedConnection({ account_id: 'sub-owner' }),
    connector: async () => {
      await seedConnectorProvider()
      return seedConnection({
        provider: 'sandbox',
        connector: 'sandbox',
        capabilities: ['capture'],
        account_id: 'acct-other',
      })
    },
  }
  for (const [kind, seedOwner] of Object.entries(ownerRows)) {
    describe(`beside a live ${kind} connection that captures the address`, () => {
      it('refuses a connect with capture: 409 capture_owned, naming that connection, nothing written', async () => {
        await seedOwner()
        const before = await snapshot()
        const res = await create({ capabilities: ['capture'] })
        expect([res.status, res.body.error.code]).toEqual([409, 'capture_owned'])
        expect(res.body.error.message).toContain(kind === 'google' ? 'google' : 'sandbox')
        expect(res.body.error.message).toMatch(/without capture/)
        expect(await snapshot()).toEqual(before)
      })

      it('accepts a connect without capture', async () => {
        await seedOwner()
        const res = await create({ capabilities: ['send'] })
        expect(res.status).toBe(201)
        expect(res.body.capabilities).toEqual(['send'])
      })

      it('accepts a connect with capture once the earlier owner is disconnected (deleted_at set)', async () => {
        const owner = await seedOwner()
        await e.update('connections', String(owner.id), { deleted_at: '2026-10-23T08:00:00.000Z' })
        expect((await create({ capabilities: ['capture'] })).status).toBe(201)
      })

      for (const status of ['reauth_required', 'suspended']) {
        it(`still refuses while the earlier owner is ${status} (a live row is any row not deleted)`, async () => {
          const owner = await seedOwner()
          await e.update('connections', String(owner.id), { status })
          const res = await create({ capabilities: ['capture'] })
          expect([res.status, res.body.error.code]).toEqual([409, 'capture_owned'])
        })
      }
    })
  }

  it('a connector connection without capture does not own it: a second connect with capture is accepted', async () => {
    await seedConnectorProvider()
    await seedConnection({
      provider: 'sandbox',
      connector: 'sandbox',
      capabilities: ['send'],
      account_id: 'acct-other',
    })
    expect((await create({ capabilities: ['capture'] })).status).toBe(201)
  })

  it('an empty state (no connection on the identity) accepts a connect with capture', async () => {
    const res = await create({ capabilities: ['capture'] })
    expect(res.status).toBe(201)
  })

  it('a connection on another address does not own this one', async () => {
    await seedConnection({ account_id: 'sub-else', identity: await ownIdentity('else@example.test') })
    expect((await create({ capabilities: ['capture'] })).status).toBe(201)
  })

  it('two connects planned against the same state, committed in turn: the second is refused capture_owned and leaves nothing', async () => {
    const second = defineConnector({
      id: 'sandbox',
      provider,
      channels: ['email'],
      capabilities: ['capture', 'send'],
      connect: async (input: unknown) => ({ account_id: 'acct-second', capabilities: (input as any).capabilities }),
    })
    // The first connect is planned with nothing owning the address; before it commits, the second runs to completion and owns it.
    connect.mockImplementation(async (input: unknown) => ({
      account_id: 'acct-first',
      capabilities: (input as any).capabilities,
    }))
    await ownIdentity()
    let other: Awaited<ReturnType<typeof create>> | undefined
    e.betweenPlanAndCommit(async () => {
      other = await create({ capabilities: ['capture'] }, { via: app([second]) })
    })
    const res = await create({ capabilities: ['capture'] })
    expect(other?.status).toBe(201)
    expect([res.status, res.body.error.code]).toEqual([409, 'capture_owned'])
    const mine = (await e.rows('connections')).filter((c) => c.provider === 'sandbox')
    expect(mine.map((c) => c.account_id)).toEqual(['acct-second'])
    expect((await e.rows('events')).filter((r) => r.type === 'connection.created')).toHaveLength(1)
  })
})
