import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineConnector, defineProvider } from '@vibase/connector'
import sandbox from '@vibase/connector-sandbox'
import { uuidv7, type D1Binding } from '@vibase/storage'
import { createConnectorHost } from '../connectors/host.js'
import { memoryObjectStore } from '../objects/store.js'
import { createApp } from '../rest/app.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { jobDriver } from '../test/job-workflow-kit.js'
import { nodeStreams } from '../test/streams.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'

// [[CHN1071]] D22's purge and disconnected half (group 7): a connector connection is disconnected and purged like a mailbox, and the connector is told after the unit, never inside it.
let e: Engine
let objects: ReturnType<typeof memoryObjectStore> & { list(prefix: string): Promise<string[]> }
let app: ReturnType<typeof createApp>
const now = new Date('2026-12-04T10:00:00.000Z')
const told = vi.fn<(connection: unknown, atCall: unknown) => void>()
let failTelling = false
// The sandbox, under another id and provider, told when a connection goes.
const watched = defineConnector({
  ...sandbox,
  id: 'watched',
  provider: defineProvider({ id: 'watched' }),
  disconnected: async (connection) => {
    const row = (await e.rows('connections')).find((r) => r.id === connection.id)
    told(connection, row ? { deleted_at: row.deleted_at } : null)
    if (failTelling) throw new Error('the connector failed with a secret')
  },
})
const connectors = [sandbox, watched]

beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  await e.reset()
  await e.d1!.prepare("delete from connection_providers where provider <> 'google'").run()
  objects = memoryObjectStore() as typeof objects
  told.mockReset()
  failTelling = false
  const ports = { settings: async () => ({}), credential: async () => null, storeCredential: async () => undefined }
  app = createApp({
    storage: () => e.binding as D1Binding,
    credentials: e.credentials,
    userAuthenticator: fakeUserAuthenticator(),
    clock: () => now,
    newId: () => uuidv7(now),
    objects,
    connectors,
    connectorHost: (c) =>
      createConnectorHost(
        {
          binding: e.binding,
          organizationId: e.organizationId,
          objects,
          streams: nodeStreams(),
          clock: () => now,
          newId: () => uuidv7(now),
          randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
          ports,
        },
        c,
      ),
  })
})
afterEach(() => vi.restoreAllMocks())

const SCOPES = ['connections:read', 'connections:write', 'messages:read', 'messages:write']
const call = async (method: string, path: string, body?: unknown) => {
  const res = await app.request(`https://vibase.test${path}`, {
    method,
    headers: {
      authorization: `Bearer ${mintTestUserToken({ userId: e.userId, organizationId: e.organizationId, scopes: SCOPES })}`,
      'content-type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const text = res.status === 204 ? '' : await res.text()
  return { status: res.status, body: text ? JSON.parse(text) : null }
}
const connect = async (connector: string, address: string) => {
  const out = await call('POST', '/meta/v1/connections', { connector, address })
  expect(out.status, JSON.stringify(out.body)).toBe(201)
  return out.body.id as string
}
const inject = async (connection: string, over: Record<string, unknown> = {}) => {
  const out = await call('POST', '/api/v1/messages/inject', {
    connection_id: connection,
    from: { address: 'ann@example.test' },
    to: ['own@sandbox.test'],
    subject: 'Hello',
    text: 'hello',
    ...over,
  })
  expect(out.status, JSON.stringify(out.body)).toBe(201)
  return out.body as { message_id: string; thread_id: string }
}

describe('group 7: disconnect and purge a connector connection', () => {
  it('connections.delete disconnects it and tells the connector once, after the unit has committed', async () => {
    const connection = await connect('watched', 'own@watched.test')
    const out = await call('DELETE', `/meta/v1/connections/${connection}`)
    expect(out.status).toBe(204)
    expect((await e.rows('connections'))[0]!.deleted_at).not.toBeNull()
    expect(told).toHaveBeenCalledTimes(1)
    expect(told.mock.calls[0]![0]).toEqual({
      id: connection,
      account_id: 'own@watched.test',
      capabilities: ['capture', 'send'],
    })
    // The connection was already deleted when the connector was told: it was called after the unit, not inside it.
    expect(told.mock.calls[0]![1]).toMatchObject({ deleted_at: expect.any(String) })
  })
  it('a throwing disconnected is logged by connector name and never undoes the delete', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    failTelling = true
    const connection = await connect('watched', 'own@watched.test')
    const out = await call('DELETE', `/meta/v1/connections/${connection}`)
    expect(out.status).toBe(204)
    expect((await e.rows('connections'))[0]!.deleted_at).not.toBeNull()
    const lines = log.mock.calls.map((c) => c.join(' ')).join('\n')
    expect(lines).toContain('watched')
    expect(lines).not.toContain('secret')
  })
  it('a connection of a built-in provider is deleted as before and no connector is told', async () => {
    const identity = await e.insert('identities', {
      kind: 'email',
      value: 'g@example.test',
      contact_id: null,
      own: true,
    })
    const row = await e.insert('connections', {
      provider: 'google',
      account_id: 'g-sub',
      identity_id: identity.id,
      owner_id: e.userId,
      status: 'active',
      granted_scopes: [],
      connected_at: '2026-10-22T08:00:00.000Z',
    })
    expect((await call('DELETE', `/meta/v1/connections/${row.id}`)).status).toBe(204)
    expect(told).not.toHaveBeenCalled()
  })
  it('connections.purge answers a record with provider sandbox and, once its job has run, removes the mail only it brought and keeps identities and contacts', async () => {
    const mine = await connect('sandbox', 'own@sandbox.test')
    const other = await connect('sandbox', 'other@sandbox.test')
    const first = await inject(mine)
    await inject(mine, { in_reply_to_message_id: first.message_id })
    const kept = await inject(other, { to: ['other@sandbox.test'], from: { address: 'bob@example.test' } })
    const contact = await e.insert('contacts', {})
    await e.d1!.prepare("update identities set contact_id = ? where value = 'ann@example.test'").bind(contact.id).run()
    const objectsBefore = (await objects.list('')).length

    const res = await call('POST', `/meta/v1/connections/${mine}/purge`, { confirm: 'own@sandbox.test' })
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    expect(res.body).toMatchObject({ provider: 'sandbox', account_id: 'own@sandbox.test', status: 'queued' })
    expect(await jobDriver(e, objects, { now: Date.now() }).run()).toEqual({
      outcome: 'done',
      kind: 'purge',
      job_id: res.body.id,
    })
    const messages = (await e.rows('messages')).map((m) => m.id)
    expect(messages).toEqual([kept.message_id])
    expect((await e.rows('threads')).map((t) => t.id)).toEqual([kept.thread_id])
    expect((await objects.list('')).length).toBeLessThan(objectsBefore)
    expect((await objects.list('')).length).toBeGreaterThan(0)
    expect((await e.rows('identities')).find((r) => r.value === 'ann@example.test')!.contact_id).toBe(contact.id)
    expect((await e.rows('contacts')).filter((r) => r.id === contact.id).length).toBe(1)
    expect((await e.rows('connections')).find((r) => r.id === mine)!.deleted_at).not.toBeNull()
  })
  it('a purge request tells the connector once too', async () => {
    const connection = await connect('watched', 'own@watched.test')
    await inject(connection)
    const res = await call('POST', `/meta/v1/connections/${connection}/purge`, { confirm: 'own@watched.test' })
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    expect(res.body.provider).toBe('watched')
    expect(told).toHaveBeenCalledTimes(1)
  })
})
