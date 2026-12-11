import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { isAgentGrantable, scopesForRole } from '../auth/roles.js'
import { createVibaseRegistry } from '../operations.js'
import { createApp } from '../rest/app.js'
import { ensureConnection } from '../test/capture-kit.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { fakeUserAuthenticator, mintTestUserToken } from '../test/user-auth.js'
import { checkEventTypes } from '../webhooks/operations.js'
import { syncCalendarEvent } from './calendar-events.js'

// [[CORE982]] groups 1 to 3 ([[CORE980]] D11 to D14): reading meetings over REST and MCP on D1. Meetings are written by the one writer there is,
// `syncCalendarEvent`.
const registry = createVibaseRegistry()
const ALL = registry.declaredScopes()
const WITHOUT = ALL.filter((s) => s !== 'calendar_events:read')

const CAL = '00000000-0000-7000-8000-0000000000c2'
const GOOGLE = '00000000-0000-7000-8000-0000000000c1'
const T1 = new Date('2026-12-11T10:00:00.000Z')
const T2 = new Date('2026-12-11T11:00:00.000Z')

let e: Engine
let app: ReturnType<typeof createApp>
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  await e.reset()
  app = createApp({ registry, storage: () => e.binding, userAuthenticator: fakeUserAuthenticator() })
  await ensureConnection(e.binding, e, CAL)
  await ensureConnection(e.binding, e, GOOGLE)
})

const call = async (path: string, init: { method?: string; body?: unknown; scopes?: readonly string[] } = {}) => {
  const token = mintTestUserToken({
    userId: e.userId,
    organizationId: e.organizationId,
    scopes: [...(init.scopes ?? ALL)],
    kind: 'user',
  })
  const res = await app.request(path, {
    method: init.method ?? 'GET',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  })
  const text = await res.text()
  let body: any = null
  try {
    body = text ? JSON.parse(text) : null
  } catch {
    body = text
  }
  return { status: res.status, text, body }
}
const post = async (path: string, body: unknown) => {
  const r = await call(path, { method: 'POST', body })
  expect(r.status, `POST ${path}: ${r.text}`).toBeLessThan(300)
  return r.body
}

const person = async (value: string, contactId: string | null = null) => {
  const id = uuidv7()
  await e.insert('identities', { id, kind: 'email', value, contact_id: contactId })
  return id
}
const contact = async (name: string) => (await post('/api/v1/contacts', { name })).id as string
const attendee = (identity_id: string, over: Record<string, unknown> = {}) => ({
  identity_id,
  role: 'attendee',
  response: 'needs_action',
  name: null,
  ...over,
})
let n = 0
const meeting = (over: Record<string, unknown> = {}) => ({
  connection_id: CAL,
  external_id: `ext-${++n}`,
  title: 'Intro call',
  start_at: '2026-12-15T10:00:00.000Z',
  end_at: '2026-12-15T10:30:00.000Z',
  all_day: false,
  status: 'confirmed',
  location: 'https://meet.test/intro',
  attendees: [],
  ...over,
})
const sync = async (input: unknown, at: Date = T1) =>
  (await e.run(syncCalendarEvent(e.env({ now: at }), input))).value.event

const list = async (query = '') => {
  const r = await call(`/api/v1/calendar-events${query ? `?${query}` : ''}`)
  expect(r.status, `${query}: ${r.text}`).toBe(200)
  return r.body as { data: any[]; next_cursor: string | null }
}
const ids = async (query: string) => (await list(query)).data.map((x) => x.id).sort()
const sorted = (...records: { id: string }[]) => records.map((r) => r.id).sort()

describe('reads and the record (D11, D13, D14)', () => {
  it('get answers exactly the after of the latest calendar_event event, attendees and sources in the order of the record', async () => {
    const ann = await person('ann@person.test')
    const bob = await person('bob@other.test')
    const cid = await person('cid@other.test')
    const first = await sync(
      meeting({
        ical_uid: 'uid-1',
        attendees: [attendee(ann, { role: 'organizer', response: 'accepted', name: 'Ann' }), attendee(cid)],
      }),
    )
    // A second connection reports it and a third person joins: the record changes and so does the latest event.
    await sync(
      meeting({
        connection_id: GOOGLE,
        external_id: 'g-1',
        ical_uid: 'uid-1',
        attendees: [
          attendee(ann, { role: 'organizer', response: 'accepted', name: 'Ann' }),
          attendee(cid),
          attendee(bob),
        ],
      }),
      T2,
    )
    const emitted = (await e.events()).filter((x) => x.resource_type === 'calendar_event')
    expect(emitted.map((x) => x.type)).toEqual(['calendar_event.created', 'calendar_event.updated'])

    const got = await call(`/api/v1/calendar-events/${first.id}`)
    expect(got.status, got.text).toBe(200)
    expect(got.body).toEqual(emitted.at(-1)!.after)
    // 980.37: by role then identity id, so attendees precede the organizer; sources in the order they attached.
    expect(got.body.attendees.map((a: any) => [a.role, a.identity_id])).toEqual([
      ...[bob, cid].sort().map((i) => ['attendee', i]),
      ['organizer', ann],
    ])
    expect(got.body.sources.map((s: any) => s.connection_id)).toEqual([CAL, GOOGLE])
    expect((await list()).data).toEqual([got.body])
  })

  it('MCP get and list answer the same record', async () => {
    const made = await sync(meeting({ attendees: [attendee(await person('ann@person.test'))] }))
    const tool = async (name: string, args: Record<string, unknown>) =>
      (
        await call('/mcp', {
          method: 'POST',
          body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
        })
      ).body.result
    const one = await tool('calendar_events_get', { id: made.id })
    expect(one.isError, JSON.stringify(one)).not.toBe(true)
    expect(one.structuredContent).toEqual(made)
    expect((await tool('calendar_events_list', {})).structuredContent.data).toEqual([made])
  })

  it('list pages', async () => {
    const made = [await sync(meeting()), await sync(meeting()), await sync(meeting())]
    const seen: string[] = []
    let cursor: string | null = null
    for (let page = 0; page < 3; page++) {
      const r: { data: any[]; next_cursor: string | null } = await list(`limit=1${cursor ? `&after=${cursor}` : ''}`)
      expect(r.data).toHaveLength(1)
      seen.push(r.data[0].id)
      cursor = r.next_cursor
    }
    expect(cursor).toBeNull()
    expect([...seen].sort()).toEqual(sorted(...made))
  })

  it('an unknown id is 404 not_found', async () => {
    const r = await call(`/api/v1/calendar-events/${uuidv7()}`)
    expect([r.status, r.body.error.code]).toEqual([404, 'not_found'])
  })

  it('has no write and no proposal operation', async () => {
    const operations = registry.operations().filter((o) => o.name.startsWith('calendar_events.'))
    expect(operations.map((o) => o.name).sort()).toEqual(['calendar_events.get', 'calendar_events.list'])
    expect(ALL.filter((s) => s.startsWith('calendar_events:'))).toEqual(['calendar_events:read'])
    const made = await sync(meeting())
    for (const [method, path] of [
      ['POST', '/api/v1/calendar-events'],
      ['PATCH', `/api/v1/calendar-events/${made.id}`],
      ['DELETE', `/api/v1/calendar-events/${made.id}`],
    ] as const)
      expect([404, 405], `${method} ${path}`).toContain((await call(path, { method, body: {} })).status)
  })

  it('is linked to a deal, a company and a note, and cannot be tagged', async () => {
    const made = await sync(meeting())
    const pipeline = await post('/meta/v1/pipelines', { name: 'Sales' })
    const stage = await post('/meta/v1/pipeline-stages', {
      pipeline_id: pipeline.id,
      name: 'New',
      kind: 'open',
      position: 1,
    })
    const targets = {
      deals: (await post('/api/v1/deals', { name: 'Deal', stage_id: stage.id })).id,
      companies: (await post('/api/v1/companies', { name: 'Acme' })).id,
      notes: (await post('/api/v1/notes', { title: 'Minutes', content: 'text' })).id,
    }
    for (const [type, id] of Object.entries(targets))
      await post('/api/v1/associations', { a_type: 'calendar_events', a_id: made.id, b_type: type, b_id: id })
    const linked = await call(`/api/v1/associations?type=calendar_events&id=${made.id}`)
    expect(linked.status, linked.text).toBe(200)
    expect(linked.body.data.map((x: any) => [x.neighbour_type, x.neighbour_id]).sort()).toEqual(
      Object.entries(targets).sort(),
    )

    const tag = await post('/api/v1/tags', { name: 'vip' })
    const tagged = await call('/api/v1/associations', {
      method: 'POST',
      body: { a_type: 'calendar_events', a_id: made.id, b_type: 'tags', b_id: tag.id },
    })
    expect([tagged.status, tagged.body.error.code]).toEqual([400, 'validation_error'])
  })
})

describe('the scope (D11)', () => {
  it('without calendar_events:read list and get are 403 naming it; with it alone they answer', async () => {
    const made = await sync(meeting())
    for (const path of ['/api/v1/calendar-events', `/api/v1/calendar-events/${made.id}`]) {
      const refused = await call(path, { scopes: WITHOUT })
      expect([refused.status, refused.body.error.code], path).toEqual([403, 'insufficient_scope'])
      expect(refused.body.error.message).toContain('calendar_events:read')
      expect((await call(path, { scopes: ['calendar_events:read'] })).status, path).toBe(200)
    }
  })

  it('is declared, held by members and grantable to agents', () => {
    expect(ALL).toContain('calendar_events:read')
    expect(isAgentGrantable('calendar_events:read')).toBe(true)
    expect(scopesForRole('member', ALL).has({ resource: 'calendar_events', action: 'read' })).toBe(true)
  })

  it('lets an agent holding it subscribe a webhook to calendar events, and no other', () => {
    const agent = (scopes: string[]) => ({ id: uuidv7(), scopes })
    const types = ['calendar_event.created', 'calendar_event.updated']
    expect(() => checkEventTypes(registry, agent(['calendar_events:read']), types)).not.toThrow()
    expect(() => checkEventTypes(registry, agent([...WITHOUT]), types)).toThrow(/cannot read calendar_event.created/)
  })

  it("sync's events are in the feed under the scope and not without it", async () => {
    await sync(meeting())
    await sync(meeting({ external_id: `ext-${n}`, title: 'Moved' }), T2)
    const feed = async (scopes: readonly string[]) => {
      const r = await call('/api/v1/events?limit=200', { scopes })
      expect(r.status, r.text).toBe(200)
      return r.body.data.map((x: any) => x.type).filter((t: string) => t.startsWith('calendar_event.'))
    }
    expect(await feed(['events:read', 'calendar_events:read'])).toEqual([
      'calendar_event.created',
      'calendar_event.updated',
    ])
    expect(await feed(WITHOUT)).toEqual([])
  })
})

describe('filters (D12)', () => {
  /** Three meetings that differ in every filterable column. */
  const seed = async () => {
    const a = await sync(
      meeting({
        title: 'Alpha',
        start_at: '2026-12-01T09:00:00.000Z',
        end_at: '2026-12-01T10:00:00.000Z',
        status: 'confirmed',
        location: 'Room A',
        ical_uid: 'uid-a',
        booked_at: '2026-11-01T00:00:00.000Z',
      }),
      new Date('2026-11-02T00:00:00.000Z'),
    )
    const b = await sync(
      meeting({
        title: 'Beta',
        start_at: '2026-12-02T00:00:00.000Z',
        end_at: '2026-12-03T00:00:00.000Z',
        all_day: true,
        status: 'tentative',
        location: null,
        ical_uid: 'uid-b',
        booked_at: '2026-11-10T00:00:00.000Z',
      }),
      new Date('2026-11-11T00:00:00.000Z'),
    )
    const c = await sync(
      meeting({
        connection_id: GOOGLE,
        title: null,
        start_at: '2026-12-05T09:00:00.000Z',
        end_at: '2026-12-05T10:00:00.000Z',
        status: 'cancelled',
        location: 'Room C',
        booked_at: '2026-11-20T00:00:00.000Z',
      }),
      new Date('2026-11-21T00:00:00.000Z'),
    )
    return { a, b, c }
  }

  it.each<[string, (m: Awaited<ReturnType<typeof seed>>) => [string, { id: string }[]]]>([
    ['id', ({ a }) => [`id=${a.id}`, [a]]],
    ['title', ({ b }) => ['title=Beta', [b]]],
    ['start_at', ({ b, c }) => ['start_at=gte.2026-12-02', [b, c]]],
    ['end_at', ({ a }) => ['end_at=lt.2026-12-02', [a]]],
    ['all_day', ({ b }) => ['all_day=true', [b]]],
    ['status', ({ a, b }) => ['status=neq.cancelled', [a, b]]],
    ['location', ({ b }) => ['location=is.null', [b]]],
    ['ical_uid', ({ a }) => ['ical_uid=uid-a', [a]]],
    ['booked_at', ({ c }) => ['booked_at=gte.2026-11-20T00:00:00Z', [c]]],
    ['created_at', ({ a }) => ['created_at=lt.2026-11-03', [a]]],
    ['updated_at', ({ c }) => ['updated_at=gt.2026-11-12', [c]]],
    ['created_by', ({ a, b, c }) => [`created_by=${e.userId}`, [a, b, c]]],
    ['connection_id', ({ c }) => [`connection_id=${GOOGLE}`, [c]]],
  ])('%s', async (_name, expected) => {
    const seeded = await seed()
    const [query, matches] = expected(seeded)
    expect(await ids(query)).toEqual(sorted(...matches))
  })

  it('identity_id names the meetings an identity attends', async () => {
    const ann = await person('ann@person.test')
    const bob = await person('bob@other.test')
    const both = await sync(meeting({ attendees: [attendee(ann), attendee(bob)] }))
    const one = await sync(meeting({ attendees: [attendee(ann)] }))
    await sync(meeting())
    expect(await ids(`identity_id=${ann}`)).toEqual(sorted(both, one))
    expect(await ids(`identity_id=${bob.toUpperCase()}`)).toEqual(sorted(both))
  })

  it('connection_id follows every source of a meeting', async () => {
    const shared = await sync(meeting({ ical_uid: 'uid-1' }))
    await sync(meeting({ connection_id: GOOGLE, ical_uid: 'uid-1' }), T2)
    for (const connection of [CAL, GOOGLE]) expect(await ids(`connection_id=${connection}`)).toEqual(sorted(shared))
  })

  it('contact_id follows live identities: a deleted one drops the meeting, a moved one takes it along', async () => {
    const ann = await contact('Ann')
    const bob = await contact('Bob')
    const work = await person('ann@work.test', ann)
    const home = await person('ann@home.test', ann)
    const atWork = await sync(meeting({ attendees: [attendee(work)] }))
    const atHome = await sync(meeting({ attendees: [attendee(home)] }))
    expect(await ids(`contact_id=${ann}`)).toEqual(sorted(atWork, atHome))
    // The empty state: a contact with no identities.
    expect(await list(`contact_id=${bob}`)).toEqual({ data: [], next_cursor: null })

    const moved = await call(`/api/v1/identities/${home}`, { method: 'PATCH', body: { contact_id: bob } })
    expect(moved.status, moved.text).toBe(200)
    expect(await ids(`contact_id=${ann}`)).toEqual(sorted(atWork))
    expect(await ids(`contact_id=${bob}`)).toEqual(sorted(atHome))

    expect((await call(`/api/v1/identities/${work}`, { method: 'DELETE' })).status).toBeLessThan(300)
    expect(await list(`contact_id=${ann}`)).toEqual({ data: [], next_cursor: null })
  })

  it('the automation asks one call: which meetings has this contact booked since T', async () => {
    const lead = await contact('Lead')
    const other = await contact('Other')
    const mine = await person('lead@person.test', lead)
    const theirs = await person('other@person.test', other)
    const T = '2026-12-10T12:00:00.000Z'
    const make = (booked_at: string, who: string, status = 'confirmed') =>
      sync(meeting({ booked_at, status, attendees: [attendee(who)] }))
    await make('2026-12-10T11:59:59.999Z', mine)
    const atT = await make(T, mine)
    const later = await make('2026-12-10T13:00:00.000Z', mine, 'tentative')
    const cancelled = await make('2026-12-10T14:00:00.000Z', mine, 'cancelled')
    await make('2026-12-10T15:00:00.000Z', theirs)
    expect(await ids(`contact_id=${lead}&booked_at=gte.${T}`)).toEqual(sorted(atT, later, cancelled))
    expect(await ids(`contact_id=${lead}&booked_at=gte.${T}&status=neq.cancelled`)).toEqual(sorted(atT, later))
  })
})

describe('sorts (D12)', () => {
  it.each(['start_at', 'booked_at'])('%s pages stably across ties, both ways', async (field) => {
    const early = { start_at: '2026-12-01T09:00:00.000Z', booked_at: '2026-11-01T00:00:00.000Z' }
    const late = { start_at: '2026-12-09T09:00:00.000Z', booked_at: '2026-11-09T00:00:00.000Z' }
    const made = []
    for (const at of [late, early, late, early, late])
      made.push(await sync(meeting({ ...at, end_at: '2026-12-31T00:00:00.000Z' })))
    for (const order of ['asc', 'desc'] as const) {
      const seen: any[] = []
      let cursor: string | null = null
      do {
        const r: { data: any[]; next_cursor: string | null } = await list(
          `sort=${field}&order=${order}&limit=2${cursor ? `&after=${encodeURIComponent(cursor)}` : ''}`,
        )
        seen.push(...r.data)
        cursor = r.next_cursor
      } while (cursor)
      const key = (m: any) => `${m[field]}|${m.id}`
      const expected = [...made].sort((a, b) => (key(a) < key(b) ? -1 : 1))
      if (order === 'desc') expected.reverse()
      expect(
        seen.map((m) => m.id),
        `${field} ${order}`,
      ).toEqual(expected.map((m) => m.id))
    }
  })
})
