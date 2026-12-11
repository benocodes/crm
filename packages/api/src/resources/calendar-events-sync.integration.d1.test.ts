import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { UnitDriftError, uuidv7 } from '@vibase/storage'
import { ensureConnection } from '../test/capture-kit.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { syncCalendarEvent } from './calendar-events.js'

// [[CORE980]] D7, D15, D16: `syncCalendarEvent`, the one writer of calendar events, over a local D1. Every state is read back from the database.

// The connection ids are chosen so that their order is the reverse of the order they report in: sources are ordered by when they attached, not by id.
const CAL = '00000000-0000-7000-8000-0000000000c2'
const GOOGLE = '00000000-0000-7000-8000-0000000000c1'
// Identity ids in a known order.
const ANN = '00000000-0000-7000-8000-0000000000a1'
const BOB = '00000000-0000-7000-8000-0000000000a2'
const CID = '00000000-0000-7000-8000-0000000000a3'
const T1 = new Date('2026-12-11T10:00:00.000Z')
const T2 = new Date('2026-12-11T11:00:00.000Z')
const T3 = new Date('2026-12-11T12:00:00.000Z')

let e: Engine
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  await e.reset()
  await ensureConnection(e.binding, e, CAL)
  await ensureConnection(e.binding, e, GOOGLE)
  for (const [id, value] of [
    [ANN, 'ann@person.test'],
    [BOB, 'bob@other.test'],
    [CID, 'cid@other.test'],
  ] as const)
    await e.insert('identities', { id, kind: 'email', value })
})

const ann = { identity_id: ANN, role: 'organizer', response: 'accepted', name: 'Ann' }
const bob = { identity_id: BOB, role: 'attendee', response: 'needs_action', name: null }
const cid = { identity_id: CID, role: 'attendee', response: 'declined', name: 'Cid' }

const meeting = (over: Record<string, unknown> = {}) => ({
  connection_id: CAL,
  external_id: 'bk-1',
  title: 'Intro call',
  start_at: '2026-12-15T10:00:00.000Z',
  end_at: '2026-12-15T10:30:00.000Z',
  all_day: false,
  status: 'confirmed',
  location: 'https://meet.test/intro',
  attendees: [ann, bob],
  ...over,
})

type Who = 'user' | 'agent'
const sync = async (input: unknown, at: Date = T1, as: Who = 'user') =>
  (await e.run(syncCalendarEvent(e.env({ now: at, as }), input), as)).value

const events = async () => (await e.rows('calendar_events')) as Record<string, any>[]
const attendeeRows = async () => (await e.rows('calendar_event_attendees')) as Record<string, any>[]
const sourceRows = async () => (await e.rows('calendar_event_sources')) as Record<string, any>[]
const emitted = async () => (await e.events()).filter((x) => x.resource_type === 'calendar_event')
const only = async () => {
  const rows = await events()
  expect(rows).toHaveLength(1)
  return rows[0]!
}
const sourcesOf = async (eventId: string) =>
  (await sourceRows()).filter((s) => s.event_id === eventId).map((s) => [s.connection_id, s.external_id])
const attendeesOf = async (eventId: string) =>
  (await attendeeRows())
    .filter((a) => a.event_id === eventId)
    .map((a) => ({ identity_id: a.identity_id, role: a.role, response: a.response, name: a.name }))
    .sort((a, b) => a.identity_id.localeCompare(b.identity_id))
const counts = async () => ({
  events: (await events()).length,
  attendees: (await attendeeRows()).length,
  sources: (await sourceRows()).length,
  emitted: (await emitted()).length,
})
const NOTHING = { events: 0, attendees: 0, sources: 0, emitted: 0 }

describe('sync creates and matches (D16)', () => {
  it('creates the event, its attendees and one source', async () => {
    const result = await sync(meeting({ ical_uid: 'uid-1', booked_at: '2026-12-10T08:00:00.000Z' }))
    expect(result.outcome).toBe('created')
    const row = await only()
    expect(row).toEqual({
      id: result.event.id,
      title: 'Intro call',
      start_at: '2026-12-15T10:00:00.000Z',
      end_at: '2026-12-15T10:30:00.000Z',
      all_day: false,
      status: 'confirmed',
      location: 'https://meet.test/intro',
      ical_uid: 'uid-1',
      booked_at: '2026-12-10T08:00:00.000Z',
      created_by: e.userId,
      created_at: T1.toISOString(),
      updated_at: T1.toISOString(),
    })
    expect(await attendeesOf(row.id)).toEqual([ann, bob])
    expect((await attendeeRows()).map((a) => [a.created_by, a.created_at])).toEqual([
      [e.userId, T1.toISOString()],
      [e.userId, T1.toISOString()],
    ])
    expect(await sourcesOf(row.id)).toEqual([[CAL, 'bk-1']])
  })

  // [[CHN983]] (983.22): a Google event id reaches 1,024 characters.
  it('takes an external_id of 1,024 characters and finds the event by it again', async () => {
    const long = 'x'.repeat(1024)
    const first = await sync(meeting({ external_id: long }))
    expect(first.outcome).toBe('created')
    expect((await sync(meeting({ external_id: long }), T2)).outcome).toBe('unchanged')
    expect(await sourcesOf(first.event.id)).toEqual([[CAL, long]])
  })

  it('creates an event with no attendee, no title and no location', async () => {
    const result = await sync(meeting({ title: null, location: null, attendees: [] }))
    expect(result.outcome).toBe('created')
    const row = await only()
    expect([row.title, row.location, row.ical_uid]).toEqual([null, null, null])
    expect(await counts()).toEqual({ events: 1, attendees: 0, sources: 1, emitted: 1 })
  })

  it('stores timestamps as UTC milliseconds whatever offset they came with, and ids lowercase', async () => {
    await sync(
      meeting({
        connection_id: CAL.toUpperCase(),
        start_at: '2026-12-15T12:00:00+02:00',
        end_at: '2026-12-15T12:30:00+02:00',
        booked_at: '2026-12-10T08:00:00Z',
        attendees: [{ ...ann, identity_id: ANN.toUpperCase() }],
      }),
    )
    const row = await only()
    expect([row.start_at, row.end_at, row.booked_at]).toEqual([
      '2026-12-15T10:00:00.000Z',
      '2026-12-15T10:30:00.000Z',
      '2026-12-10T08:00:00.000Z',
    ])
    expect(await attendeesOf(row.id)).toEqual([ann])
    expect(await sourcesOf(row.id)).toEqual([[CAL, 'bk-1']])
  })

  it('a second sync of the same connection and id updates that row', async () => {
    const first = await sync(meeting())
    const second = await sync(meeting({ title: 'Renamed' }), T2)
    expect(second.outcome).toBe('updated')
    expect(second.event.id).toBe(first.event.id)
    expect((await only()).title).toBe('Renamed')
    expect(await sourcesOf(first.event.id)).toEqual([[CAL, 'bk-1']])
  })

  it('replaces_external_id moves the same event and re-keys its source', async () => {
    const first = await sync(meeting())
    const source = (await sourceRows())[0]!
    const moved = await sync(
      meeting({
        external_id: 'bk-2',
        replaces_external_id: 'bk-1',
        start_at: '2026-12-16T10:00:00.000Z',
        end_at: '2026-12-16T10:30:00.000Z',
      }),
      T2,
    )
    expect(moved.outcome).toBe('updated')
    expect(moved.event.id).toBe(first.event.id)
    expect((await only()).start_at).toBe('2026-12-16T10:00:00.000Z')
    expect((await sourceRows()).map((s) => [s.id, s.event_id, s.external_id])).toEqual([
      [source.id, first.event.id, 'bk-2'],
    ])
  })

  it('a re-keyed event with nothing else changed is still an update', async () => {
    await sync(meeting())
    expect((await sync(meeting({ external_id: 'bk-2', replaces_external_id: 'bk-1' }), T2)).outcome).toBe('updated')
    expect((await sourceRows()).map((s) => s.external_id)).toEqual(['bk-2'])
  })

  it('another connection with the same ical_uid attaches a second source to the same event', async () => {
    const first = await sync(meeting({ ical_uid: 'uid-1' }))
    const second = await sync(meeting({ connection_id: GOOGLE, external_id: 'g-1', ical_uid: 'uid-1' }), T2)
    expect(second.outcome).toBe('updated')
    expect(second.event.id).toBe(first.event.id)
    await only()
    expect(await sourcesOf(first.event.id)).toEqual([
      [CAL, 'bk-1'],
      [GOOGLE, 'g-1'],
    ])
  })

  it('the same id on another connection with no ical_uid is another meeting', async () => {
    await sync(meeting())
    expect((await sync(meeting({ connection_id: GOOGLE }), T2)).outcome).toBe('created')
    expect(await counts()).toMatchObject({ events: 2, sources: 2 })
  })

  it('matches the source before the ical_uid', async () => {
    const a = await sync(meeting({ ical_uid: 'uid-a' }))
    const b = await sync(meeting({ external_id: 'bk-b', ical_uid: 'uid-b' }))
    const again = await sync(meeting({ ical_uid: 'uid-b', title: 'A again' }), T2)
    expect(again.event.id).toBe(a.event.id)
    const rows = await events()
    expect(rows.map((r) => [r.id, r.title, r.ical_uid])).toEqual([
      // The UID is the other event's, so this one keeps its own.
      [a.event.id, 'A again', 'uid-a'],
      [b.event.id, 'Intro call', 'uid-b'],
    ])
    expect(await sourceRows()).toHaveLength(2)
  })

  it('matches replaces_external_id before the ical_uid', async () => {
    const a = await sync(meeting())
    const b = await sync(meeting({ external_id: 'bk-b', ical_uid: 'uid-b' }))
    const moved = await sync(meeting({ external_id: 'bk-2', replaces_external_id: 'bk-1', ical_uid: 'uid-b' }), T2)
    expect(moved.event.id).toBe(a.event.id)
    expect(await sourcesOf(a.event.id)).toEqual([[CAL, 'bk-2']])
    expect(await sourcesOf(b.event.id)).toEqual([[CAL, 'bk-b']])
    expect((await events()).map((r) => r.ical_uid)).toEqual([null, 'uid-b'])
  })

  it('the source of external_id wins over replaces_external_id, whose source is left alone', async () => {
    const a = await sync(meeting())
    const b = await sync(meeting({ external_id: 'bk-2', title: 'B' }))
    const again = await sync(meeting({ external_id: 'bk-2', replaces_external_id: 'bk-1', title: 'B2' }), T2)
    expect(again.event.id).toBe(b.event.id)
    expect(await sourcesOf(a.event.id)).toEqual([[CAL, 'bk-1']])
    expect(await sourcesOf(b.event.id)).toEqual([[CAL, 'bk-2']])
  })

  it('a replaces_external_id nobody holds falls through: the ical_uid, else a new event', async () => {
    const a = await sync(meeting({ ical_uid: 'uid-1' }))
    const attached = await sync(
      meeting({ connection_id: GOOGLE, external_id: 'g-2', replaces_external_id: 'g-1', ical_uid: 'uid-1' }),
      T2,
    )
    expect(attached.event.id).toBe(a.event.id)
    const created = await sync(meeting({ external_id: 'bk-9', replaces_external_id: 'bk-8' }), T3)
    expect(created.outcome).toBe('created')
    expect(await sourcesOf(created.event.id)).toEqual([[CAL, 'bk-9']])
  })

  it('an ical_uid learnt later is stored, and a report without one keeps it', async () => {
    await sync(meeting())
    await sync(meeting({ ical_uid: 'uid-late' }), T2)
    expect((await only()).ical_uid).toBe('uid-late')
    await sync(meeting({ title: 'No uid in this report' }), T3)
    expect((await only()).ical_uid).toBe('uid-late')
  })
})

describe('update semantics (D7, D16)', () => {
  it('every field follows the latest input: reschedule, cancel, and cancelled back to confirmed', async () => {
    await sync(meeting())
    await sync(meeting({ start_at: '2026-12-17T09:00:00.000Z', end_at: '2026-12-17T09:45:00.000Z' }), T2)
    expect(await only()).toMatchObject({
      start_at: '2026-12-17T09:00:00.000Z',
      end_at: '2026-12-17T09:45:00.000Z',
      updated_at: T2.toISOString(),
      created_at: T1.toISOString(),
    })
    await sync(meeting({ status: 'cancelled' }), T2)
    expect((await only()).status).toBe('cancelled')
    await sync(meeting({ status: 'confirmed' }), T3)
    expect((await only()).status).toBe('confirmed')
    await sync(meeting({ title: null, location: null, all_day: true, status: 'tentative' }), T3)
    expect(await only()).toMatchObject({ title: null, location: null, all_day: true, status: 'tentative' })
  })

  it('replaces the attendee list: a joiner, a leaver, a changed response', async () => {
    const { event } = await sync(meeting())
    await sync(meeting({ attendees: [ann, bob, cid] }), T2)
    expect(await attendeesOf(event.id)).toEqual([ann, bob, cid])
    await sync(meeting({ attendees: [ann, cid] }), T2)
    expect(await attendeesOf(event.id)).toEqual([ann, cid])
    await sync(meeting({ attendees: [ann, { ...cid, response: 'accepted' }] }), T3)
    expect(await attendeesOf(event.id)).toEqual([ann, { ...cid, response: 'accepted' }])
    await sync(meeting({ attendees: [] }), T3)
    expect(await attendeesOf(event.id)).toEqual([])
  })

  it('moves the organizer from one attendee to another', async () => {
    const { event } = await sync(meeting())
    const swapped = [
      { ...ann, role: 'attendee' },
      { ...bob, role: 'organizer' },
    ]
    await sync(meeting({ attendees: swapped }), T2)
    expect(await attendeesOf(event.id)).toEqual(swapped)
  })

  it('booked_at moves earlier and never later', async () => {
    await sync(meeting({ booked_at: '2026-12-10T08:00:00.000Z' }))
    await sync(meeting({ booked_at: '2026-12-10T09:00:00.000Z' }), T2)
    expect((await only()).booked_at).toBe('2026-12-10T08:00:00.000Z')
    await sync(meeting({ booked_at: '2026-12-09T08:00:00.000Z' }), T3)
    expect((await only()).booked_at).toBe('2026-12-09T08:00:00.000Z')
    await sync(meeting({ title: 'no booked_at in this report' }), T3)
    expect((await only()).booked_at).toBe('2026-12-09T08:00:00.000Z')
  })

  it("with no booked_at in any report it is the first sync's time", async () => {
    await sync(meeting())
    await sync(meeting({ title: 'later' }), T2)
    expect((await only()).booked_at).toBe(T1.toISOString())
  })

  it('a later report of a creation time after the first sync does not move it', async () => {
    await sync(meeting())
    expect((await sync(meeting({ booked_at: T2.toISOString() }), T3)).outcome).toBe('unchanged')
    expect((await only()).booked_at).toBe(T1.toISOString())
    await sync(meeting({ booked_at: '2026-12-01T00:00:00.000Z' }), T3)
    expect((await only()).booked_at).toBe('2026-12-01T00:00:00.000Z')
  })

  it.each<[string, Record<string, unknown>]>([
    ['the same input', {}],
    ['the attendees in another order', { attendees: [bob, ann] }],
    ['an ical_uid left out', { ical_uid: undefined }],
    ['a later booked_at', { booked_at: '2026-12-10T09:00:00.000Z' }],
    ['no booked_at', { booked_at: undefined }],
    [
      'the same instants with an offset',
      { start_at: '2026-12-15T12:00:00+02:00', end_at: '2026-12-15T12:30:00+02:00' },
    ],
    ['an upper-case identity id', { attendees: [{ ...ann, identity_id: ANN.toUpperCase() }, bob] }],
    ['a replaces_external_id that no longer matters', { replaces_external_id: 'bk-0' }],
  ])('an identical repeat (%s) writes nothing and emits nothing', async (_name, over) => {
    const base = meeting({ ical_uid: 'uid-1', booked_at: '2026-12-10T08:00:00.000Z' })
    const first = await sync(base)
    expect(first.outcome).toBe('created')
    const before = { events: await events(), attendees: await attendeeRows(), sources: await sourceRows() }
    const log = await emitted()
    const repeat = await sync({ ...base, ...over }, T2)
    expect(repeat.outcome).toBe('unchanged')
    expect(repeat.event).toEqual(first.event)
    expect({ events: await events(), attendees: await attendeeRows(), sources: await sourceRows() }).toEqual(before)
    expect(await emitted()).toEqual(log)
  })
})

describe('refusals write nothing (D6, D16)', () => {
  const many = async (n: number) => {
    const ids = Array.from({ length: n }, () => uuidv7())
    for (const [i, id] of ids.entries()) await e.insert('identities', { id, kind: 'email', value: `p${i}@many.test` })
    return ids.map((identity_id) => ({ identity_id, role: 'attendee', response: 'accepted', name: null }))
  }
  const refusedWith = async (input: unknown, code: string) => {
    await expect(sync(input)).rejects.toMatchObject({ status: 400, code })
    expect(await counts()).toEqual(NOTHING)
  }

  it('a disconnected connection: invalid_reference', async () => {
    await e.update('connections', CAL, { deleted_at: T1.toISOString() })
    await refusedWith(meeting(), 'invalid_reference')
  })

  it('an unknown connection: invalid_reference', async () => {
    await refusedWith(meeting({ connection_id: uuidv7() }), 'invalid_reference')
  })

  it('an unknown identity: invalid_reference', async () => {
    await refusedWith(meeting({ attendees: [ann, { ...bob, identity_id: uuidv7() }] }), 'invalid_reference')
  })

  it('a deleted identity: invalid_reference', async () => {
    await e.update('identities', BOB, { deleted_at: T1.toISOString() })
    await refusedWith(meeting(), 'invalid_reference')
  })

  it('201 attendees: validation_error; 200 are accepted', async () => {
    const attendees = await many(201)
    await refusedWith(meeting({ attendees }), 'validation_error')
    expect((await sync(meeting({ attendees: attendees.slice(0, 200) }))).outcome).toBe('created')
    expect(await counts()).toMatchObject({ events: 1, attendees: 200 })
  })

  it.each<[string, Record<string, unknown>]>([
    ['two organizers', { attendees: [ann, { ...bob, role: 'organizer' }] }],
    ['one identity twice', { attendees: [ann, { ...bob, identity_id: ANN }] }],
    ['an end before the start', { end_at: '2026-12-15T09:00:00.000Z' }],
    ['an unknown status', { status: 'completed' }],
    ['an unknown role', { attendees: [{ ...ann, role: 'host' }] }],
    ['an unknown response', { attendees: [{ ...ann, response: 'delegated' }] }],
    ['a title of 501', { title: 'x'.repeat(501) }],
    ['an empty title', { title: '' }],
    ['a location of 1001', { location: 'x'.repeat(1001) }],
    ['an ical_uid of 1001', { ical_uid: 'x'.repeat(1001) }],
    ['a name of 501', { attendees: [{ ...ann, name: 'x'.repeat(501) }] }],
    ['an external_id of 1025', { external_id: 'x'.repeat(1025) }],
    ['an empty external_id', { external_id: '' }],
    ['a start that is not a timestamp', { start_at: 'tomorrow' }],
    ['a start with no zone', { start_at: '2026-12-15T10:00:00' }],
    ['a start outside four-digit years', { start_at: '0000-01-01T00:00:00+01:00' }],
    ['a connection id that is not a UUID', { connection_id: 'nope' }],
    ['no start', { start_at: undefined }],
    ['a description, which is not a field', { description: 'notes' }],
  ])('%s: validation_error', async (_name, over) => {
    await refusedWith(meeting(over), 'validation_error')
  })

  it('a refused sync of an existing event leaves it as it was', async () => {
    await sync(meeting())
    const before = { events: await events(), attendees: await attendeeRows(), sources: await sourceRows() }
    await expect(
      sync(meeting({ title: 'x', attendees: [{ ...ann, identity_id: uuidv7() }] }), T2),
    ).rejects.toMatchObject({ code: 'invalid_reference' })
    await e.update('connections', CAL, { deleted_at: T1.toISOString() })
    await expect(sync(meeting({ title: 'x' }), T2)).rejects.toMatchObject({ code: 'invalid_reference' })
    expect({ events: await events(), attendees: await attendeeRows(), sources: await sourceRows() }).toEqual(before)
    expect(await emitted()).toHaveLength(1)
  })
})

describe('events (D15)', () => {
  /** The record shape, written out: attendees by role then identity id, sources in the order they attached. */
  const record = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    title: 'Intro call',
    start_at: '2026-12-15T10:00:00.000Z',
    end_at: '2026-12-15T10:30:00.000Z',
    all_day: false,
    status: 'confirmed',
    location: 'https://meet.test/intro',
    ical_uid: 'uid-1',
    booked_at: '2026-12-10T08:00:00.000Z',
    attendees: [
      { identity_id: BOB, role: 'attendee', response: 'needs_action', name: null },
      { identity_id: ANN, role: 'organizer', response: 'accepted', name: 'Ann' },
    ],
    sources: [{ connection_id: CAL, external_id: 'bk-1' }],
    created_by: e.userId,
    created_at: T1.toISOString(),
    updated_at: T1.toISOString(),
    ...over,
  })
  const base = (over: Record<string, unknown> = {}) =>
    meeting({ ical_uid: 'uid-1', booked_at: '2026-12-10T08:00:00.000Z', ...over })

  it('emits calendar_event.created with the record after, and answers with it', async () => {
    const { event } = await sync(base())
    expect(event).toEqual(record(event.id))
    const log = await emitted()
    expect(log).toHaveLength(1)
    expect(log[0]).toMatchObject({
      type: 'calendar_event.created',
      resource_type: 'calendar_event',
      resource_id: event.id,
      actor_id: e.userId,
      before: null,
      after: record(event.id),
      created_at: T1.toISOString(),
    })
    // The record shape is exactly these keys (events render columns before embeds, as for every resource).
    expect(Object.keys(log[0]!.after).sort()).toEqual(Object.keys(record(event.id)).sort())
  })

  it('orders attendees by role and then identity id, whatever order they came in', async () => {
    const { event } = await sync(base({ attendees: [cid, ann, bob] }))
    expect((event as any).attendees.map((a: any) => a.identity_id)).toEqual([BOB, CID, ANN])
    expect((await emitted())[0]!.after.attendees.map((a: any) => a.identity_id)).toEqual([BOB, CID, ANN])
  })

  it('attributes the row and the event to the caller, and a later change to its caller', async () => {
    const { event } = await sync(base(), T1, 'agent')
    expect((await only()).created_by).toBe(e.agentId)
    await sync(base({ title: 'changed by the user' }), T2, 'user')
    expect((await emitted()).map((x) => x.actor_id)).toEqual([e.agentId, e.userId])
    expect((await only()).created_by).toBe(e.agentId)
    expect((await only()).id).toBe(event.id)
  })

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    [
      'a reschedule',
      { start_at: '2026-12-16T10:00:00.000Z', end_at: '2026-12-16T10:30:00.000Z' },
      { start_at: '2026-12-16T10:00:00.000Z', end_at: '2026-12-16T10:30:00.000Z' },
    ],
    ['a longer end', { end_at: '2026-12-15T11:00:00.000Z' }, { end_at: '2026-12-15T11:00:00.000Z' }],
    ['a cancellation', { status: 'cancelled' }, { status: 'cancelled' }],
    ['a new title', { title: 'Renamed' }, { title: 'Renamed' }],
    ['a cleared title', { title: null }, { title: null }],
    ['a new location', { location: 'Room 2' }, { location: 'Room 2' }],
    ['all day', { all_day: true }, { all_day: true }],
    ['a new ical_uid', { ical_uid: 'uid-2' }, { ical_uid: 'uid-2' }],
    ['an earlier booked_at', { booked_at: '2026-12-01T00:00:00.000Z' }, { booked_at: '2026-12-01T00:00:00.000Z' }],
    [
      'a joiner',
      { attendees: [ann, bob, cid] },
      {
        attendees: [
          { identity_id: BOB, role: 'attendee', response: 'needs_action', name: null },
          { identity_id: CID, role: 'attendee', response: 'declined', name: 'Cid' },
          { identity_id: ANN, role: 'organizer', response: 'accepted', name: 'Ann' },
        ],
      },
    ],
    ['a leaver', { attendees: [ann] }, { attendees: [{ ...ann }] }],
    [
      'a response',
      { attendees: [ann, { ...bob, response: 'accepted' }] },
      { attendees: [{ ...bob, response: 'accepted' }, { ...ann }] },
    ],
    ['a name', { attendees: [ann, { ...bob, name: 'Bobby' }] }, { attendees: [{ ...bob, name: 'Bobby' }, { ...ann }] }],
    [
      'a role',
      {
        attendees: [
          { ...ann, role: 'attendee' },
          { ...bob, role: 'organizer' },
        ],
      },
      {
        attendees: [
          { ...ann, role: 'attendee' },
          { ...bob, role: 'organizer' },
        ],
      },
    ],
    [
      'an attached source',
      { connection_id: GOOGLE, external_id: 'g-1' },
      {
        sources: [
          { connection_id: CAL, external_id: 'bk-1' },
          { connection_id: GOOGLE, external_id: 'g-1' },
        ],
      },
    ],
    [
      'a re-keyed source',
      { external_id: 'bk-2', replaces_external_id: 'bk-1' },
      { sources: [{ connection_id: CAL, external_id: 'bk-2' }] },
    ],
  ])('emits calendar_event.updated with before and after for %s', async (_name, over, changed) => {
    const { event } = await sync(base())
    const result = await sync(base(over), T2)
    expect(result.outcome).toBe('updated')
    const expected = record(event.id, { ...changed, updated_at: T2.toISOString() })
    expect(result.event).toEqual(expected)
    const log = await emitted()
    expect(log.map((x) => x.type)).toEqual(['calendar_event.created', 'calendar_event.updated'])
    expect(log[1]).toMatchObject({ resource_id: event.id, actor_id: e.userId, created_at: T2.toISOString() })
    expect(log[1]!.before).toEqual(record(event.id))
    expect(log[1]!.after).toEqual(expected)
  })

  const broken = async <T>(run: () => Promise<T>) => {
    await e
      .d1!.prepare("create trigger no_events before insert on events begin select raise(abort, 'no events'); end")
      .run()
    try {
      return await run()
    } finally {
      await e.d1!.prepare('drop trigger no_events').run()
    }
  }

  it('is one unit: when the event cannot be written, a create leaves no row', async () => {
    await broken(() => expect(sync(base())).rejects.toThrow(/calendar_events\.sync/))
    expect(await counts()).toEqual(NOTHING)
  })

  it('is one unit: when the event cannot be written, an update changes nothing', async () => {
    await sync(base())
    const before = { events: await events(), attendees: await attendeeRows(), sources: await sourceRows() }
    await broken(() =>
      expect(sync(base({ title: 'x', attendees: [cid], connection_id: GOOGLE, external_id: 'g' }), T2)).rejects.toThrow(
        /calendar_events\.sync/,
      ),
    )
    expect({ events: await events(), attendees: await attendeeRows(), sources: await sourceRows() }).toEqual(before)
    expect(await emitted()).toHaveLength(1)
  })
})

describe('drift: state changed between the read and the write', () => {
  /** Runs `input` with `racer` committing after its reads. The unit refuses as drift, and what the racer left is all there is. */
  const raced = async (input: unknown, racer: () => Promise<unknown>) => {
    let after: unknown
    e.betweenPlanAndCommit(async () => {
      await racer()
      after = await snapshot()
    })
    await expect(sync(input, T3)).rejects.toBeInstanceOf(UnitDriftError)
    expect(after).toBeDefined()
    expect(await snapshot()).toEqual(after)
  }
  const snapshot = async () => ({
    events: await events(),
    attendees: await attendeeRows(),
    sources: await sourceRows(),
    emitted: await emitted(),
  })
  const bareEvent = (over: Record<string, unknown> = {}) =>
    e.insert('calendar_events', {
      start_at: '2026-12-15T10:00:00.000Z',
      end_at: '2026-12-15T10:30:00.000Z',
      all_day: false,
      status: 'confirmed',
      booked_at: T1.toISOString(),
      ...over,
    })

  it('another sync created the same meeting: no second event; running again finds it', async () => {
    await raced(meeting({ ical_uid: 'uid-1' }), () => sync(meeting({ ical_uid: 'uid-1' }), T2))
    expect(await counts()).toMatchObject({ events: 1, sources: 1, emitted: 1 })
    expect((await sync(meeting({ ical_uid: 'uid-1' }), T3)).outcome).toBe('unchanged')
  })

  it('another writer took the source (connection, external_id) of a new meeting', async () => {
    await raced(meeting(), async () => {
      const other = await bareEvent()
      await e.insert('calendar_event_sources', { event_id: other.id, connection_id: CAL, external_id: 'bk-1' })
    })
    expect(await counts()).toMatchObject({ events: 1, sources: 1 })
  })

  it('another sync claimed the ical_uid of a new meeting; running again attaches to it', async () => {
    await raced(meeting({ ical_uid: 'uid-1' }), () =>
      sync(meeting({ connection_id: GOOGLE, external_id: 'g-1', ical_uid: 'uid-1' }), T2),
    )
    await sync(meeting({ ical_uid: 'uid-1' }), T3)
    expect(await counts()).toMatchObject({ events: 1, sources: 2 })
  })

  it('the replaced id appeared after the read: no second meeting; running again re-keys it', async () => {
    const moved = meeting({ external_id: 'bk-2', replaces_external_id: 'bk-1' })
    await raced(moved, () => sync(meeting(), T2))
    await sync(moved, T3)
    expect(await counts()).toMatchObject({ events: 1, sources: 1 })
    expect((await sourceRows())[0]!.external_id).toBe('bk-2')
  })

  it('the replaced id appeared after the read of a meeting matched by ical_uid', async () => {
    await sync(meeting({ connection_id: GOOGLE, external_id: 'g-1', ical_uid: 'uid-1' }))
    const moved = meeting({ external_id: 'bk-2', replaces_external_id: 'bk-1', ical_uid: 'uid-1' })
    await raced(moved, async () => {
      const other = await bareEvent()
      await e.insert('calendar_event_sources', { event_id: other.id, connection_id: CAL, external_id: 'bk-1' })
    })
  })

  it('the connection was disconnected: nothing is written; running again is invalid_reference', async () => {
    await raced(meeting(), () => e.update('connections', CAL, { deleted_at: T2.toISOString() }))
    expect(await counts()).toEqual(NOTHING)
    await expect(sync(meeting(), T3)).rejects.toMatchObject({ code: 'invalid_reference' })
  })

  it('the connection was disconnected before an update', async () => {
    await sync(meeting())
    await raced(meeting({ title: 'x' }), () => e.update('connections', CAL, { deleted_at: T2.toISOString() }))
    expect((await only()).title).toBe('Intro call')
  })

  it('an attendee identity was deleted', async () => {
    await raced(meeting(), () => e.update('identities', BOB, { deleted_at: T2.toISOString() }))
    expect(await counts()).toEqual(NOTHING)
  })

  it('the row changed: the newer state stays', async () => {
    const { event } = await sync(meeting())
    await raced(meeting({ title: 'mine' }), () =>
      e.update('calendar_events', event.id, { title: 'theirs', updated_at: T2.toISOString() }),
    )
    expect((await only()).title).toBe('theirs')
  })

  it('another writer took the source this sync would attach', async () => {
    const { event } = await sync(meeting({ ical_uid: 'uid-1' }))
    // The source alone, without touching the event row, so only the source's own guard can see it.
    await raced(meeting({ connection_id: GOOGLE, external_id: 'g-1', ical_uid: 'uid-1' }), () =>
      e.insert('calendar_event_sources', { event_id: event.id, connection_id: GOOGLE, external_id: 'g-1' }),
    )
    expect(await sourceRows()).toHaveLength(2)
  })

  it('another writer took the id this sync would re-key to', async () => {
    await sync(meeting())
    await raced(meeting({ external_id: 'bk-2', replaces_external_id: 'bk-1' }), async () => {
      const other = await bareEvent()
      await e.insert('calendar_event_sources', { event_id: other.id, connection_id: CAL, external_id: 'bk-2' })
    })
    expect((await sourceRows()).map((s) => s.external_id).sort()).toEqual(['bk-1', 'bk-2'])
  })

  it('another event claimed the ical_uid an update would take; running again keeps the stored one', async () => {
    const { event } = await sync(meeting())
    await raced(meeting({ ical_uid: 'uid-1', title: 'new' }), () => bareEvent({ ical_uid: 'uid-1' }))
    await sync(meeting({ ical_uid: 'uid-1', title: 'new' }), T3)
    expect((await events()).find((r) => r.id === event.id)).toMatchObject({ title: 'new', ical_uid: null })
  })
})
