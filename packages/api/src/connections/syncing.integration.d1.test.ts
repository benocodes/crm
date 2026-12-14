import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { createVibaseRegistry } from '../operations.js'
import { createApp } from '../rest/app.js'
import { claimLease, finishPass, LEASE_MS, releaseLease } from '../sync/lease.js'
import { markRequested, requestSync } from '../sync/request.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { seedGmailConnection } from '../test/gmail-sync.js'
import { SEED_AT } from '../test/insert.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'

// [[UI827]] D1-D5: the derived `syncing` field of a connection record. The expression compares with D1's real clock (D3), so every stamp here is
// relative to `Date.now()`, never the engine's fixed fixture time.
const DESCRIPTION =
  'Whether a sync of this mailbox is running or about to start: a run holds the sync lease, or a request made in the last 5 minutes is waiting for one. A run that stopped without finishing can leave this true for up to 5 minutes. Derived, read-only.'
const registry = createVibaseRegistry()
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
  app = createApp({
    storage: () => e.binding,
    registry,
    credentials: e.credentials,
    userAuthenticator: fakeUserAuthenticator(),
  })
})

const token = () =>
  mintTestUserToken({
    userId: e.userId,
    organizationId: e.organizationId,
    scopes: registry.declaredScopes(),
    kind: 'user',
  })
const get = async (path: string) => {
  const res = await app.request(`https://vibase.test${path}`, { headers: { authorization: `Bearer ${token()}` } })
  return { status: res.status, body: (await res.json()) as any }
}
const mcp = async (name: string, args: unknown) =>
  (await (
    await app.request('https://vibase.test/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${token()}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    })
  ).json()) as any

/** `syncing` of one connection, from `connections.get` and from `connections.list`: the two must agree. */
async function syncingOf(id: string): Promise<unknown> {
  const one = await get(`/meta/v1/connections/${id}`)
  expect(one.status, JSON.stringify(one.body)).toBe(200)
  const list = await get('/meta/v1/connections?limit=200')
  expect(list.status, JSON.stringify(list.body)).toBe(200)
  const row = list.body.data.find((c: any) => c.id === id)
  expect(row, 'listed').toBeDefined()
  expect(row.syncing).toBe(one.body.syncing)
  return one.body.syncing
}

let n = 0
async function seedConnection(status = 'active'): Promise<string> {
  n++
  const identity = await e.insert('identities', {
    kind: 'email',
    value: `syncing-${n}@vibase.test`,
    contact_id: null,
    own: true,
  })
  const c = await e.insert('connections', {
    provider: 'google',
    account_id: `sub-syncing-${n}`,
    identity_id: identity.id,
    owner_id: e.userId,
    status,
    granted_scopes: ['openid'],
    connected_at: SEED_AT,
  })
  return c.id as string
}

/** An offset from now in ms (negative: in the past) as the stored ISO form. */
const at = (offset: number): string => new Date(Date.now() + offset).toISOString()
type State = Partial<
  Record<'lease_until' | 'sync_requested_at' | 'last_success_at' | 'last_error_at', number | undefined>
>
async function withState(state: State, status = 'active'): Promise<string> {
  const id = await seedConnection(status)
  // One `now` for the row, so equal offsets give equal stamps.
  const now = Date.now()
  await e.insert('connection_sync_streams', {
    connection_id: id,
    stream: 'mail',
    ...Object.fromEntries(
      Object.entries(state).map(([k, offset]) => [k, new Date(now + (offset as number)).toISOString()]),
    ),
  })
  return id
}

const MIN = 60_000
describe('the truth table (D2-D5)', () => {
  const table: Array<[string, State, boolean]> = [
    ['an empty state row', {}, false],
    ['a lease a minute ahead', { lease_until: MIN }, true],
    ['a lease a second behind', { lease_until: -1000 }, false],
    [
      'a lease ahead although the last request was served',
      { lease_until: MIN, sync_requested_at: -2 * MIN, last_success_at: -MIN },
      true,
    ],
    ['a request a minute ago, never succeeded or failed', { sync_requested_at: -MIN }, true],
    ['a request just inside the lease window', { sync_requested_at: -(LEASE_MS - 10_000) }, true],
    ['a request just outside the lease window', { sync_requested_at: -(LEASE_MS + 10_000) }, false],
    ['a request after the last success', { sync_requested_at: -MIN, last_success_at: -2 * MIN }, true],
    ['a request before the last success', { sync_requested_at: -2 * MIN, last_success_at: -MIN }, false],
    ['a request at the last success', { sync_requested_at: -MIN, last_success_at: -MIN }, false],
    ['a request after the last error', { sync_requested_at: -MIN, last_error_at: -2 * MIN }, true],
    ['a request before the last error', { sync_requested_at: -2 * MIN, last_error_at: -MIN }, false],
    ['a request at the last error', { sync_requested_at: -MIN, last_error_at: -MIN }, false],
  ]
  it.each(table)('%s', async (_name, state, expected) => {
    const id = await withState(state)
    expect(await syncingOf(id)).toBe(expected)
  })

  it('a connection with no state row is false, not null', async () => {
    const id = await seedConnection()
    expect(await syncingOf(id)).toBe(false)
  })

  it.each(['reauth_required', 'suspended'])('a %s connection is never syncing', async (status) => {
    const id = await withState({ lease_until: MIN, sync_requested_at: -MIN }, status)
    expect(await syncingOf(id)).toBe(false)
  })
})

describe('the real writers drive it', () => {
  const deps = (now: number) => ({
    binding: e.binding,
    organizationId: e.organizationId,
    clock: () => new Date(now),
  })
  const connect = () => seedGmailConnection(e, { key: new Uint8Array(32).fill(3), refreshToken: 'refresh' })

  it('a connect records no request; markRequested turns it on, a finished pass turns it off', async () => {
    const id = await connect()
    expect(await syncingOf(id)).toBe(false)
    const base = Date.now() - 3000
    await markRequested(deps(base), id, at(-3000))
    expect(await syncingOf(id)).toBe(true)
    expect(await claimLease(deps(base + 1000), id, 'mail', e.userId, 'run-1')).toBe(true)
    expect(await syncingOf(id)).toBe(true)
    await finishPass(deps(base + 2000), id, 'mail', 'run-1', new Date(base + 1000).toISOString(), true)
    expect(await syncingOf(id)).toBe(false)
  })

  it('requestSync with an instance binding turns it on', async () => {
    const id = await connect()
    const created: unknown[] = []
    await requestSync(
      { ...deps(Date.now()), newId: uuidv7, instances: { create: async (o) => void created.push(o) } },
      id,
    )
    expect(created).toHaveLength(1)
    expect(await syncingOf(id)).toBe(true)
  })

  it('claimLease alone turns it on; releaseLease with no pending request turns it off', async () => {
    const id = await connect()
    expect(await claimLease(deps(Date.now()), id, 'mail', e.userId, 'run-1')).toBe(true)
    expect(await syncingOf(id)).toBe(true)
    await releaseLease(deps(Date.now()), id, 'mail', 'run-1')
    expect(await syncingOf(id)).toBe(false)
  })

  it('releaseLease leaves a pending request waiting', async () => {
    const id = await connect()
    await markRequested(deps(Date.now()), id, at(0))
    await claimLease(deps(Date.now()), id, 'mail', e.userId, 'run-1')
    await releaseLease(deps(Date.now()), id, 'mail', 'run-1')
    expect(await syncingOf(id)).toBe(true)
  })
})

describe('read-only and described (D1)', () => {
  it('schema.get lists syncing as a boolean derived field with its description, and the summary names it', async () => {
    const r = await get('/meta/v1/schema')
    expect(r.status).toBe(200)
    const table = r.body.tables.find((t: any) => t.name === 'connections')
    expect(table.derived.find((d: any) => d.name === 'syncing')).toMatchObject({
      kind: 'boolean',
      description: DESCRIPTION,
      writable: false,
      sortable: false,
      filters: [],
    })
    expect(table.description).toContain('syncing, last_synced_at and last_error_code')
  })

  it('the OpenAPI record schema describes it with the same text', async () => {
    const doc = (await (await app.request('/meta/v1/openapi.json')).json()) as any
    const found = JSON.stringify(doc).includes(
      `"syncing":{"type":"boolean","description":${JSON.stringify(DESCRIPTION)}}`,
    )
    expect(found).toBe(true)
  })

  // The same refusal a field that is neither sortable nor filterable gets today.
  it.each([
    ['sort', (f: string) => `sort=${f}`],
    ['filter', (f: string) => `${f}=true`],
  ])('connections.list refuses a %s on syncing like on any other such field', async (_what, query) => {
    await seedConnection()
    const mine = await get(`/meta/v1/connections?${query('syncing')}`)
    const other = await get(`/meta/v1/connections?${query('last_error_code')}`)
    expect(mine.status).toBe(400)
    expect(mine.status).toBe(other.status)
    expect(JSON.stringify(mine.body.error).replaceAll('syncing', 'FIELD')).toBe(
      JSON.stringify(other.body.error).replaceAll('last_error_code', 'FIELD'),
    )
  })

  it('MCP connections_get and connections_list carry it', async () => {
    const id = await withState({ lease_until: MIN })
    const one = await mcp('connections_get', { id })
    expect(one.result.isError ?? false, JSON.stringify(one)).toBe(false)
    expect(one.result.structuredContent.syncing).toBe(true)
    const list = await mcp('connections_list', {})
    expect(list.result.structuredContent.data.map((c: any) => [c.id, c.syncing])).toEqual([[id, true]])
  })
})
