import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createVibaseRegistry } from '../operations.js'
import { createApp } from '../rest/app.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import { CONN1, SEEDED_AT, purgeKit, type PurgeKit } from '../test/purge-kit.js'

// [[CHN860]] group 1 ([[CHN857]] D18, the read half): `connection_purges` on REST and MCP answers D18's fields exactly and none of the record's
// machinery columns, under `connections:read`.
let e: Engine
let kit: PurgeKit
let purgeId: string
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())

const WIRE = [
  'account_id',
  'connection_id',
  'counts',
  'created_at',
  'created_by',
  'failure',
  'finished_at',
  'id',
  'mailbox',
  'provider',
  'status',
  'updated_at',
]
const MACHINERY = ['progress', 'lease_until', 'lease_token', 'last_error_code', 'last_error_at', 'failures', 'retry_at']
const COUNTS = {
  messages_removed: 1,
  messages_detached: 2,
  threads_removed: 3,
  interactions_removed: 4,
  files_removed: 5,
  objects_deleted: 6,
  events_scrubbed: 7,
  links_removed: 8,
  requests_detached: 9,
  calendar_events_removed: 10,
  calendar_events_detached: 11,
}

beforeEach(async () => {
  await e.reset()
  kit = await purgeKit(e)
  await kit.disconnect()
  // Every machinery column holds something, so a leak would show.
  purgeId = await kit.queue({
    status: 'done',
    counts: COUNTS,
    finished_at: '2026-12-04T13:00:00.000Z',
    progress: { messages_removed: 1 },
    lease_until: '2026-12-04T12:20:00.000Z',
    lease_token: 'secret-token',
    last_error_code: 'drift',
    last_error_at: SEEDED_AT,
  })
})

const request = (path: string, scopes: string[], init: RequestInit = {}) =>
  createApp({
    registry: createVibaseRegistry(),
    userAuthenticator: fakeUserAuthenticator(),
    storage: () => e.binding,
  }).request(path, {
    ...init,
    headers: {
      authorization: `Bearer ${mintTestUserToken({ userId: e.userId, organizationId: e.organizationId, scopes, kind: 'user' })}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
  })
const rest = async (path: string, scopes = ['connections:read']) => {
  const res = await request(path, scopes)
  return { status: res.status, body: (await res.json()) as any }
}
const mcp = async (name: string, args: Record<string, unknown>, scopes = ['connections:read']) => {
  const res = await request('/mcp', scopes, {
    method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  const text = await res.text()
  const data = text.startsWith('{')
    ? text
    : text
        .split('\n')
        .find((l) => l.startsWith('data: '))!
        .slice(6)
  return (JSON.parse(data) as any).result
}

const expected = () => ({
  id: purgeId,
  provider: 'google',
  account_id: expect.any(String),
  connection_id: CONN1,
  mailbox: 'owner@vibase.test',
  status: 'done',
  counts: COUNTS,
  created_by: e.userId,
  created_at: SEEDED_AT,
  updated_at: SEEDED_AT,
  finished_at: '2026-12-04T13:00:00.000Z',
  failure: null, // [[CORE932]]: failures is 0 on the seeded row
})
const noMachinery = (value: unknown) => {
  const text = JSON.stringify(value)
  for (const column of MACHINERY) expect(text, column).not.toContain(column)
  expect(text).not.toContain('secret-token')
}

describe('connection_purges read resource (D18)', () => {
  it('REST list and get answer exactly the wire fields', async () => {
    const list = await rest('/meta/v1/connection-purges')
    expect(list.status).toBe(200)
    expect(list.body.data).toEqual([expected()])
    expect(Object.keys(list.body.data[0]).sort()).toEqual(WIRE)
    noMachinery(list.body)
    const get = await rest(`/meta/v1/connection-purges/${purgeId}`)
    expect(get.status).toBe(200)
    expect(get.body).toEqual(expected())
    noMachinery(get.body)
  })

  it('MCP list and get answer the same record', async () => {
    const list = await mcp('connection_purges_list', {})
    expect(list.isError ?? false).toBe(false)
    expect(list.structuredContent.data).toEqual([expected()])
    noMachinery(list)
    const get = await mcp('connection_purges_get', { id: purgeId })
    expect(get.structuredContent).toEqual(expected())
    noMachinery(get)
  })

  // [[CORE982]]: a purge that finished before meetings were counted has no such names stored, and still reads.
  it('a record finished before meetings were counted reads without the two names', async () => {
    const { calendar_events_removed: _r, calendar_events_detached: _d, ...old } = COUNTS
    await e.d1!.prepare('update connection_purges set counts = ? where id = ?').bind(JSON.stringify(old), purgeId).run()
    expect((await rest(`/meta/v1/connection-purges/${purgeId}`)).body.counts).toEqual(old)
    expect((await mcp('connection_purges_get', { id: purgeId })).structuredContent.counts).toEqual(old)
  })

  it('describes the meetings counts in the record schema', () => {
    const op = createVibaseRegistry().get('connection_purges.get') as any
    const schema = JSON.stringify(z.toJSONSchema(op.response.schema))
    expect(schema).toContain('Meetings removed: only this mailbox reported them.')
    expect(schema).toContain('Meetings kept because another connection also reports them.')
  })

  it('a queued record reads with null counts and finished_at', async () => {
    await e.reset()
    kit = await purgeKit(e)
    await kit.disconnect()
    const id = await kit.queue()
    const get = await rest(`/meta/v1/connection-purges/${id}`)
    expect(get.body).toMatchObject({ status: 'queued', counts: null, finished_at: null })
  })

  it('needs connections:read: 403 on REST and a refused MCP tool call without', async () => {
    for (const path of ['/meta/v1/connection-purges', `/meta/v1/connection-purges/${purgeId}`]) {
      const res = await rest(path, ['connections:write', 'messages:read'])
      expect(res.status, path).toBe(403)
      expect(res.body.error.code).toBe('insufficient_scope')
    }
    const refused = await mcp('connection_purges_list', {}, ['connections:write'])
    expect(refused.isError).toBe(true)
    expect(JSON.stringify(refused)).toContain('insufficient_scope')
  })

  it('get of an unknown id is 404', async () => {
    const res = await rest('/meta/v1/connection-purges/0190b2c4-0000-7000-8000-00000000dead')
    expect(res.status).toBe(404)
    expect(res.body.error.code).toBe('not_found')
  })

  it('has no write route and no filter or sort on a machinery column', async () => {
    const res = await request('/meta/v1/connection-purges', ['connections:read', 'connections:write'], {
      method: 'POST',
      body: '{}',
    })
    expect(res.status).toBe(404)
    for (const query of [...MACHINERY.map((c) => `${c}=eq.x`), 'sort=lease_until'])
      expect((await rest(`/meta/v1/connection-purges?${query}`)).status, query).toBe(400)
    expect((await rest('/meta/v1/connection-purges?status=eq.done')).body.data).toHaveLength(1)
    expect((await rest('/meta/v1/connection-purges?status=eq.queued')).body.data).toHaveLength(0)
  })

  it('the registry has list and get only', () => {
    const names = createVibaseRegistry()
      .operations()
      .map((o) => o.name)
      .filter((n) => n.startsWith('connection_purges.'))
    expect(names).toEqual(['connection_purges.list', 'connection_purges.get'])
  })
})
