import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { createVibaseRegistry } from '../operations.js'
import type { TenantOperation } from '../registry.js'
import { createApp } from '../rest/app.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'

// [[CORE897]] ([[CORE875]] D19, 897.1 to 897.3): the erasure record on the wire is D19's fields and nothing more, in records, filters, sorts, `schema.get`
// and the event feed. Rows are seeded, so every machinery column can hold something.
const registry = createVibaseRegistry()
let e: Engine
let app: ReturnType<typeof createApp>
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())

const AT = '2026-12-05T10:00:00.000Z'
const DONE_AT = '2026-12-05T10:05:00.000Z'
const WIRE = [
  'contact_ids',
  'created_at',
  'created_by',
  'erased_from_review',
  'finished_at',
  'id',
  'identity_ids',
  'kept',
  'status',
  'updated_at',
]
const MACHINERY = ['contact_id', 'progress', 'lease_until', 'lease_token', 'last_error_code', 'last_error_at']

const NAMED = '0190b2c4-0000-7000-8000-00000000c001'
const MERGED = '0190b2c4-0000-7000-8000-00000000c002'
const IDENTITY = '0190b2c4-0000-7000-8000-00000000d001'
const KEPT = [{ type: 'threads', id: '0190b2c4-0000-7000-8000-00000000e001' }]
const FROM_REVIEW = [{ type: 'projects__c', id: '0190b2c4-0000-7000-8000-00000000e002' }]

let queuedId: string
let doneId: string
beforeEach(async () => {
  await e.reset()
  app = createApp({ registry, storage: () => e.binding, userAuthenticator: fakeUserAuthenticator() })
  const queued = await e.insert('erasures', {
    contact_id: NAMED,
    contact_ids: [NAMED, MERGED],
    identity_ids: [IDENTITY],
    status: 'queued',
    kept: KEPT,
    erased_from_review: FROM_REVIEW,
    // Every machinery column holds something, so a leak would show.
    progress: { secret_progress: 1 },
    lease_until: '2026-12-05T10:20:00.000Z',
    lease_token: 'secret-token',
    last_error_code: 'secret_error',
    last_error_at: AT,
    created_at: AT,
    updated_at: AT,
  })
  queuedId = queued.id as string
  const done = await e.insert('erasures', {
    contact_id: MERGED,
    contact_ids: [MERGED],
    identity_ids: [],
    status: 'done',
    progress: { secret_progress: 2 },
    last_error_code: 'secret_error',
    last_error_at: AT,
    finished_at: DONE_AT,
    created_at: DONE_AT,
    updated_at: DONE_AT,
  })
  doneId = done.id as string
})

const expectedQueued = () => ({
  id: queuedId,
  contact_ids: [NAMED, MERGED],
  identity_ids: [IDENTITY],
  status: 'queued',
  kept: KEPT,
  erased_from_review: FROM_REVIEW,
  created_by: e.userId,
  created_at: AT,
  updated_at: AT,
  finished_at: null,
})
const expectedDone = () => ({
  id: doneId,
  contact_ids: [MERGED],
  identity_ids: [],
  status: 'done',
  kept: [],
  erased_from_review: [],
  created_by: e.userId,
  created_at: DONE_AT,
  updated_at: DONE_AT,
  finished_at: DONE_AT,
})

const request = (path: string, scopes: string[], init: RequestInit = {}) =>
  app.request(path, {
    ...init,
    headers: {
      authorization: `Bearer ${mintTestUserToken({ userId: e.userId, organizationId: e.organizationId, scopes, kind: 'user' })}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
  })
const rest = async (path: string, scopes = ['contacts:read']) => {
  const res = await request(path, scopes)
  return { status: res.status, body: (await res.json()) as any }
}
const mcp = async (name: string, args: Record<string, unknown>, scopes = ['contacts:read']) => {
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
/** Keys named as columns, and the values seeded into them. */
const noMachinery = (value: unknown) => {
  const keys = (v: unknown): string[] =>
    v && typeof v === 'object' ? Object.entries(v).flatMap(([k, x]) => [k, ...keys(x)]) : []
  expect(keys(value).filter((k) => MACHINERY.includes(k))).toEqual([])
  expect(JSON.stringify(value)).not.toMatch(/secret[-_]/)
}

describe('the erasure record (D19)', () => {
  it('REST list and get answer exactly D19’s fields, the named contact first, kept and erased_from_review as {type, id}', async () => {
    const list = await rest('/meta/v1/erasures')
    expect(list.status, JSON.stringify(list.body)).toBe(200)
    const byId = Object.fromEntries(list.body.data.map((r: any) => [r.id, r]))
    expect(byId).toEqual({ [queuedId]: expectedQueued(), [doneId]: expectedDone() })
    for (const row of list.body.data) expect(Object.keys(row).sort()).toEqual(WIRE)
    expect(byId[queuedId].contact_ids[0]).toBe(NAMED)
    noMachinery(list.body)
    for (const [id, expected] of [
      [queuedId, expectedQueued()],
      [doneId, expectedDone()],
    ] as const) {
      const get = await rest(`/meta/v1/erasures/${id}`)
      expect(get.status).toBe(200)
      expect(get.body).toEqual(expected)
      noMachinery(get.body)
    }
  })

  it('MCP list and get answer the same records', async () => {
    const list = await mcp('erasures_list', {})
    expect(list.isError ?? false, JSON.stringify(list)).toBe(false)
    expect(list.structuredContent.data).toHaveLength(2)
    expect(list.structuredContent.data).toEqual(expect.arrayContaining([expectedQueued(), expectedDone()]))
    noMachinery(list)
    const get = await mcp('erasures_get', { id: queuedId })
    expect(get.structuredContent).toEqual(expectedQueued())
    noMachinery(get)
  })

  it('has no write route of its own, filters by status, and refuses a filter or sort on a column that is not the record’s', async () => {
    // The one POST is `erasures.create`'s request, never a record write; there is nothing to change or remove.
    for (const method of ['PATCH', 'DELETE']) {
      const res = await request(`/meta/v1/erasures/${queuedId}`, ['contacts:read', 'contacts:write'], {
        method,
        body: '{}',
      })
      expect(res.status, method).toBe(404)
    }
    for (const [status, id] of [
      ['queued', queuedId],
      ['done', doneId],
    ]) {
      const res = await rest(`/meta/v1/erasures?status=eq.${status}`)
      expect(res.body.data.map((r: any) => r.id)).toEqual([id])
    }
    for (const column of MACHINERY) {
      expect((await rest(`/meta/v1/erasures?${column}=eq.x`)).status, column).toBe(400)
      expect((await rest(`/meta/v1/erasures?sort=${column}`)).status, `sort ${column}`).toBe(400)
    }
  })

  it('the registry has erasures.list and get beside the preview and the request, reads under contacts:read, neither sessionOnly nor proposable', () => {
    const ops = registry.operations().filter((o) => o.name.startsWith('erasures.')) as TenantOperation[]
    expect(ops.map((o) => o.name).sort()).toEqual([
      'erasures.create',
      'erasures.get',
      'erasures.list',
      'erasures.preview',
    ])
    for (const op of ops.filter((o) => ['erasures.get', 'erasures.list'].includes(o.name))) {
      expect(op.method).toBe('get')
      expect(op.scope).toEqual({ resource: 'contacts', action: 'read' })
      expect(op.sessionOnly).toBeUndefined()
      expect(op.proposal?.eligible ?? false).toBe(false)
      expect(op.surface).toBe('meta')
    }
  })

  it('schema.get lists erasures as a resource with D19’s fields exposed, machinery not, and still hides erasure_objects', async () => {
    const doc = (
      await e.run(
        await (registry.get('schema.get') as TenantOperation).prepare(e.env(), {
          params: {},
          query: {},
          body: undefined,
        }),
      )
    ).value as any
    const table = doc.tables.find((t: any) => t.name === 'erasures')
    expect(table, 'erasures is listed').toBeDefined()
    expect(table.resource).toMatchObject({ name: 'erasures', read_scope: 'contacts:read' })
    expect(table.resource.operations).toEqual(['erasures.list', 'erasures.get'])
    expect(
      table.columns
        .filter((c: any) => c.exposed)
        .map((c: any) => c.name)
        .sort(),
    ).toEqual(WIRE)
    expect(
      table.columns
        .filter((c: any) => !c.exposed)
        .map((c: any) => c.name)
        .sort(),
    ).toEqual([...MACHINERY].sort())
    const named = [...table.resource.filters.map((f: any) => f.name), ...table.resource.sorts.map((s: any) => s.name)]
    expect(named.filter((n: string) => MACHINERY.includes(n))).toEqual([])
    expect(doc.tables.map((t: any) => t.name)).not.toContain('erasure_objects')
  })

  it('an erasure.updated event is on the feed with events:read and contacts:read, and not with events:read alone', async () => {
    const id = uuidv7()
    await e
      .d1!.prepare(
        'INSERT INTO events (id, created_at, type, resource_type, resource_id, actor_id, before, after) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(id, DONE_AT, 'erasure.updated', 'erasure', doneId, e.userId, null, JSON.stringify(expectedDone()))
      .run()
    const full = ['events:read', 'contacts:read']
    const list = await rest('/api/v1/events', full)
    expect(list.body.data.map((x: any) => x.id)).toEqual([id])
    expect(list.body.data[0].after).toEqual(expectedDone())
    expect(Object.keys(list.body.data[0].after).sort()).toEqual(WIRE)
    const get = await rest(`/api/v1/events/${id}`, full)
    expect(get.status).toBe(200)
    expect(get.body.after).toEqual(expectedDone())
    expect((await rest('/api/v1/events', ['events:read'])).body.data).toEqual([])
    expect((await rest(`/api/v1/events/${id}`, ['events:read'])).status).toBe(404)
  })
})
