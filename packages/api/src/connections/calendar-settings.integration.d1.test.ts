import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createApp } from '../rest/app.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { SEED_AT } from '../test/insert.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'

// [[CHN983]] D4, D16: the three calendar capture settings through `connections.update`, and the connection record's answer shape. Fixtures are direct
// inserts: setup bypasses the code under test.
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

type Who = 'owner' | 'other' | 'agent'
const call = async (method: string, path: string, body?: unknown, who: Who = 'owner') => {
  const token = mintTestUserToken({
    userId: who === 'agent' ? e.agentId : who === 'other' ? e.user2Id : e.userId,
    organizationId: e.organizationId,
    scopes: ['connections:read', 'connections:write'],
    kind: who === 'agent' ? 'agent' : 'user',
  })
  const res = await app.request(`https://vibase.test${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, body: text ? (JSON.parse(text) as any) : null }
}
const patch = (id: string, body: unknown, who: Who = 'owner') => call('PATCH', `/meta/v1/connections/${id}`, body, who)
const get = async (id: string) => (await call('GET', `/meta/v1/connections/${id}`)).body
const list = async () => (await call('GET', '/meta/v1/connections')).body.data as any[]

let n = 0
async function seedConnection() {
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
  })
  return c.id as string
}
const updatedEvents = async () => (await e.events()).filter((x: any) => x.type === 'connection.updated')
const refusal = (r: { status: number; body: any }) => [r.status, r.body?.error?.code]

const SETTINGS = ['capture_private_events', 'capture_internal_events', 'capture_events_without_contact'] as const
const stored = async (id: string) => (await e.rows('connections')).find((r) => r.id === id)!

describe('the calendar settings through connections.update (D4)', () => {
  it.each(SETTINGS)('%s: the owner sets it and reads it back as a boolean, with connection.updated', async (field) => {
    const id = await seedConnection()
    for (const [i, value] of [true, false].entries()) {
      const res = await patch(id, { [field]: value })
      expect(res.status).toBe(200)
      expect(res.body[field]).toBe(value)
      expect((await get(id))[field]).toBe(value)
      const events = await updatedEvents()
      expect(events).toHaveLength(i + 1)
      const event = events.at(-1)!
      expect([event.resource_id, event.actor_id]).toEqual([id, e.userId])
      expect([event.before[field], event.after[field]]).toEqual([!value, value])
    }
  })

  it('each changes only itself, and leaves the mail settings as they were', async () => {
    const id = await seedConnection()
    let prev = await get(id)
    for (const field of SETTINGS) {
      expect((await patch(id, { [field]: true })).status).toBe(200)
      const now = await get(id)
      for (const k of Object.keys(prev).filter((k) => !['updated_at', field].includes(k)))
        expect(now[k], `${field} left ${k}`).toEqual(prev[k])
      prev = now
    }
  })

  it.each(SETTINGS)('%s: refused for an agent, for another human and as a non-boolean', async (field) => {
    const id = await seedConnection()
    expect(refusal(await patch(id, { [field]: true }, 'agent'))).toEqual([403, 'user_required'])
    expect(refusal(await patch(id, { [field]: true }, 'other'))).toEqual([403, 'not_connection_owner'])
    for (const bad of ['true', 1, null]) {
      const res = await patch(id, { [field]: bad })
      expect(refusal(res), JSON.stringify(bad)).toEqual([400, 'validation_error'])
      expect(res.body.error.message).toContain(field)
    }
    expect((await stored(id))[field]).toBe(false)
    expect(await updatedEvents()).toEqual([])
  })
})

describe('the connection record (D4, D16)', () => {
  const DEFAULTS = {
    capture_private_events: false,
    capture_internal_events: false,
    capture_events_without_contact: false,
    calendar_last_synced_at: null,
    calendar_last_error_code: null,
  }
  const FIELDS = Object.keys(DEFAULTS)
  const pick = (r: Record<string, unknown>) => {
    for (const f of FIELDS) expect(Object.hasOwn(r, f), f).toBe(true)
    return Object.fromEntries(FIELDS.map((f) => [f, r[f]]))
  }

  it('get and list carry the settings off and the derived fields null with no calendar stream row', async () => {
    const id = await seedConnection()
    expect(pick(await get(id))).toEqual(DEFAULTS)
    expect((await list()).map(pick)).toEqual([DEFAULTS])
  })

  it('the derived fields are the values of the connection’s own calendar stream row', async () => {
    const a = await seedConnection()
    const b = await seedConnection()
    await e.insert('connection_sync_streams', {
      connection_id: a,
      stream: 'calendar',
      last_started_at: '2026-12-11T10:05:00.000Z',
      last_success_at: '2026-12-11T10:00:00.000Z',
      last_error_code: 'calendar_api_disabled',
      last_error_at: '2026-12-11T10:05:00.000Z',
    })
    const expected = {
      ...DEFAULTS,
      calendar_last_synced_at: '2026-12-11T10:00:00.000Z',
      calendar_last_error_code: 'calendar_api_disabled',
    }
    expect(pick(await get(a))).toEqual(expected)
    expect(pick(await get(b))).toEqual(DEFAULTS)
    const byId = Object.fromEntries((await list()).map((r) => [r.id, pick(r)]))
    expect(byId).toEqual({ [a]: expected, [b]: DEFAULTS })
    // The mail run's fields are its own: a calendar failure is not a mail failure.
    expect(await get(a)).toMatchObject({ last_synced_at: null, last_error_code: null })
  })

  it('each of the five derived fields reads its own stream: a value planted on the other stream’s row does not show (CHN1013 D9)', async () => {
    const id = await seedConnection()
    const future = new Date(Date.now() + 60_000).toISOString()
    const stamp = (n: number) => `2026-12-11T10:0${n}:00.000Z`
    // Mail's row: its own synced-at, error code and nothing leased; calendar-only columns planted with other values.
    await e.insert('connection_sync_streams', {
      connection_id: id,
      stream: 'mail',
      cursor: '1',
      last_synced_at: stamp(1),
      last_success_at: stamp(2),
      last_error_code: 'invalid_grant',
      last_error_at: stamp(3),
    })
    // Calendar's row: other values in every column the mail fields read, and a lease that must not make the connection `syncing`.
    await e.insert('connection_sync_streams', {
      connection_id: id,
      stream: 'calendar',
      last_synced_at: stamp(4),
      last_success_at: stamp(5),
      last_error_code: 'calendar_api_disabled',
      last_error_at: stamp(6),
      lease_until: future,
      run_id: 'cal-run',
    })
    const fields = (r: Record<string, unknown>) => ({
      last_synced_at: r.last_synced_at,
      last_error_code: r.last_error_code,
      syncing: r.syncing,
      calendar_last_synced_at: r.calendar_last_synced_at,
      calendar_last_error_code: r.calendar_last_error_code,
    })
    const expected = {
      last_synced_at: stamp(1),
      last_error_code: 'invalid_grant',
      syncing: false,
      calendar_last_synced_at: stamp(5),
      calendar_last_error_code: 'calendar_api_disabled',
    }
    expect(fields(await get(id))).toEqual(expected)
    expect((await list()).map(fields)).toEqual([expected])
    // `syncing` is mail's lease: holding it turns the field on.
    await e
      .d1!.prepare("update connection_sync_streams set lease_until = ?, run_id = 'mail-run' where stream = 'mail'")
      .bind(future)
      .run()
    expect((await get(id)).syncing).toBe(true)
  })

  it('schema discovery describes the settings and the derived fields, and does not list connection_sync_streams', async () => {
    const token = mintTestUserToken({
      userId: e.userId,
      organizationId: e.organizationId,
      scopes: ['schema:read'],
      kind: 'user',
    })
    const res = await app.request('https://vibase.test/meta/v1/schema', {
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.status).toBe(200)
    const schema = (await res.json()) as { tables: Array<{ name: string; columns: any[]; derived: any[] }> }
    // The machinery stays hidden, the three old names and the new one alike ([[CHN1013]] D11).
    for (const hidden of [
      'connection_sync_streams',
      'connection_sync_state',
      'connection_sync_cursors',
      'calendar_sync_state',
    ])
      expect(
        schema.tables.map((t) => t.name),
        hidden,
      ).not.toContain(hidden)
    const connections = schema.tables.find((t) => t.name === 'connections')!
    const stated = [...connections.columns, ...connections.derived]
    for (const field of FIELDS) {
      const entry = stated.find((c) => c.name === field)
      expect(entry, field).toBeDefined()
      expect(entry.description, field).toMatch(/Google Calendar/)
    }
  })
})
