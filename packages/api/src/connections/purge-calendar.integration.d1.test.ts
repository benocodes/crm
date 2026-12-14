import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { UnitDriftError, uuidv7 } from '@vibase/storage'
import { syncCalendarEvent } from '../resources/calendar-events.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import {
  CAPTURED_AT,
  CONN1,
  CONN2,
  OTHER,
  PURGE_AT,
  SEEDED_AT,
  all,
  dump,
  progressOf,
  purgeKit,
  row1,
  type PurgeKit,
} from '../test/purge-kit.js'

// [[CORE982]] group 4 ([[CORE980]] D17, D17a): a mailbox purge removes the meetings only that mailbox reports and takes its source off the others.
let e: Engine
let kit: PurgeKit
let ann: string
let bob: string
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  await e.reset()
  kit = await purgeKit(e)
  const person = async (value: string) => {
    const contact = kit.id()
    await e.insert('contacts', { id: contact, name: value })
    const id = kit.id()
    await e.insert('identities', { id, kind: 'email', value, contact_id: contact })
    return id
  }
  ann = await person('ann@person.test')
  bob = await person('bob@person.test')
})

let n = 0
const attendee = (identity_id: string, name: string | null = null) => ({
  identity_id,
  role: 'attendee',
  response: 'accepted',
  name,
})
const input = (connection_id: string, over: Record<string, unknown> = {}) => ({
  connection_id,
  external_id: `ext-${++n}`,
  title: 'Intro call',
  start_at: '2026-12-15T10:00:00.000Z',
  end_at: '2026-12-15T10:30:00.000Z',
  all_day: false,
  status: 'confirmed',
  location: null,
  attendees: [attendee(ann, 'Ann')],
  ...over,
})
const sync = async (value: ReturnType<typeof input>) =>
  (await e.run(syncCalendarEvent(e.env({ now: CAPTURED_AT, newId: () => uuidv7() }), value))).value.event.id
/** One meeting reported by each of these connections, each under its own id. */
const meeting = async (connections: string[], over: Record<string, unknown> = {}) => {
  const uid = `uid-${++n}`
  let id = ''
  for (const connection of connections) id = await sync(input(connection, { ical_uid: uid, ...over }))
  return { id, uid }
}

const count = async (table: string, where = '1', ...params: unknown[]) =>
  Number((await all(e, `select count(*) as n from "${table}" where ${where}`, ...params))[0]!.n)
const partsOf = async (id: string) => ({
  event: await count('calendar_events', 'id = ?', id),
  attendees: await count('calendar_event_attendees', 'event_id = ?', id),
  sources: (await all(e, 'select connection_id from calendar_event_sources where event_id = ? order by rowid', id)).map(
    (s) => s.connection_id,
  ),
})
const GONE = { event: 0, attendees: 0, sources: [] }
const eventsOf = (id: string) => all(e, 'select * from events where resource_id = ? order by seq', id)

const link = async (type: string, a: string, b: string) => {
  const id = kit.id()
  await e.insert('associations', { id, a_type: 'calendar_events', a_id: a, b_type: type, b_id: b })
  return id
}
const note = async () => {
  const id = kit.id()
  await e.insert('notes', { id, title: 'A note', content: 'kept' })
  return id
}
const queued = async () => {
  await kit.disconnect()
  return kit.queue()
}

/** Meetings of the mailbox alone, of both its rows, shared with another account, and of the other account alone, each linked to a note. */
async function world() {
  const only = await meeting([CONN1])
  const bothRows = await meeting([CONN1, CONN2])
  const shared = await meeting([CONN1, OTHER], { attendees: [attendee(ann, 'Ann'), attendee(bob, 'Bob')] })
  const theirs = await meeting([OTHER])
  const target = await note()
  const links = {
    only: await link('notes', only.id, target),
    shared: await link('notes', shared.id, target),
  }
  return { only, bothRows, shared, theirs, links }
}

describe('a purge removes and detaches meetings (D17, D17a)', () => {
  it('removes what only the mailbox reports, with attendees, sources, links and the content of its events', async () => {
    const w = await world()
    const purgeId = await queued()
    expect((await eventsOf(w.only.id)).length).toBeGreaterThan(0)
    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })

    expect(await partsOf(w.only.id)).toEqual(GONE)
    expect(await partsOf(w.bothRows.id)).toEqual(GONE)
    for (const id of [w.only.id, w.bothRows.id])
      for (const row of await eventsOf(id))
        expect([row.before, row.after, row.scrubbed_at]).toEqual([null, null, PURGE_AT])

    const [gone] = await all(e, 'select deleted_at from associations where id = ?', w.links.only)
    expect(gone!.deleted_at).toBe(PURGE_AT)
    expect((await eventsOf(w.links.only)).map((x) => x.type)).toEqual(['association.deleted'])
    const [kept] = await all(e, 'select deleted_at from associations where id = ?', w.links.shared)
    expect(kept!.deleted_at).toBeNull()
  })

  it('keeps a meeting another account reports, less the source, with one calendar_event.updated', async () => {
    const w = await world()
    const purgeId = await queued()
    const earlier = await eventsOf(w.shared.id)
    const untouched = { parts: await partsOf(w.theirs.id), events: await eventsOf(w.theirs.id) }
    await kit.run(purgeId)

    expect(await partsOf(w.shared.id)).toEqual({ event: 1, attendees: 2, sources: [OTHER] })
    const events = await eventsOf(w.shared.id)
    // D17a: its earlier events are left as they were.
    expect(events.slice(0, -1)).toEqual(earlier)
    const added = events.at(-1)!
    expect([added.type, added.actor_id]).toEqual(['calendar_event.updated', e.userId.toLowerCase()])
    const before = JSON.parse(added.before as string)
    const after = JSON.parse(added.after as string)
    expect(before.sources.map((s: any) => s.connection_id)).toEqual([CONN1, OTHER])
    expect(after.sources.map((s: any) => s.connection_id)).toEqual([OTHER])
    expect(after.attendees).toEqual(before.attendees)
    const [row] = await all(e, 'select updated_at from calendar_events where id = ?', w.shared.id)
    expect([row!.updated_at, after.updated_at]).toEqual([PURGE_AT, PURGE_AT])

    expect({ parts: await partsOf(w.theirs.id), events: await eventsOf(w.theirs.id) }).toEqual(untouched)
  })

  it('tallies exactly and keeps the contacts and identities', async () => {
    const w = await world()
    const purgeId = await queued()
    const people = await dump(e, ['contacts', 'identities'])
    const scrubbed = (await eventsOf(w.only.id)).length + (await eventsOf(w.bothRows.id)).length
    await kit.run(purgeId)
    expect(await progressOf(e, purgeId)).toMatchObject({
      calendar_events_removed: 2,
      calendar_events_detached: 1,
      events_scrubbed: scrubbed,
      links_removed: 1,
      messages_removed: 0,
    })
    expect(await dump(e, ['contacts', 'identities'])).toEqual(people)
    expect(await count('purge_staged')).toBe(0)
  })

  it('takes more meetings than one chunk, resuming from what is left, and is not done while a source remains', async () => {
    const removed: string[] = []
    for (let i = 0; i < 5; i++) removed.push((await meeting([CONN1])).id)
    const detached: string[] = []
    for (let i = 0; i < 3; i++) detached.push((await meeting([CONN2, OTHER])).id)
    const purgeId = await queued()
    // One chunk of two at a time: the engine says where it stopped, and nothing but what is left says where to go on.
    const phases: string[] = []
    for (let i = 0; i < 10; i++) {
      const { phase } = await kit.run(purgeId, { chunkSize: 2, maxChunks: 1 })
      phases.push(phase)
      if (phase === 'rows_done') break
      expect(await count('calendar_event_sources', 'connection_id in (?, ?)', CONN1, CONN2)).toBeGreaterThan(0)
    }
    expect(phases).toEqual(['calendar_events', 'calendar_events', 'calendar_events', 'rows_done'])
    expect(await count('calendar_event_sources', 'connection_id in (?, ?)', CONN1, CONN2)).toBe(0)
    for (const id of removed) expect(await partsOf(id)).toEqual(GONE)
    for (const id of detached) {
      expect(await partsOf(id)).toEqual({ event: 1, attendees: 1, sources: [OTHER] })
      expect((await eventsOf(id)).filter((x) => x.type === 'calendar_event.updated')).toHaveLength(2)
    }
    expect(await progressOf(e, purgeId)).toMatchObject({ calendar_events_removed: 5, calendar_events_detached: 3 })
  })

  it('runs after the mail: a mailbox with both loses both', async () => {
    await kit.capture(kit.message('m1'), row1)
    const { id } = await meeting([CONN1])
    const purgeId = await queued()
    expect(await kit.run(purgeId, { maxChunks: 1 })).toEqual({ phase: 'threads' })
    expect(await kit.run(purgeId, { maxChunks: 1 })).toEqual({ phase: 'calendar_events' })
    expect(await partsOf(id)).toMatchObject({ event: 1 })
    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
    expect(await partsOf(id)).toEqual(GONE)
    expect(await count('messages')).toBe(0)
  })
})

describe('the commit guards of the calendar chunk', () => {
  /** A run's first unit is the read of what is left, its second the chunk: `drift` lands between the chunk's reads and its commit. */
  const insideChunk = (drift: () => Promise<unknown>) => {
    const state = { before: null as Awaited<ReturnType<typeof dump>> | null }
    e.betweenPlanAndCommit(async () =>
      e.betweenPlanAndCommit(async () => {
        await drift()
        state.before = await dump(e, TABLES)
      }),
    )
    return state
  }
  const TABLES = [
    'calendar_events',
    'calendar_event_attendees',
    'calendar_event_sources',
    'associations',
    'connection_purges',
    'purge_staged',
    'events',
  ]
  const refused = async (purgeId: string, state: ReturnType<typeof insideChunk>) => {
    await expect(kit.run(purgeId)).rejects.toBeInstanceOf(UnitDriftError)
    expect(state.before, 'the drift ran').not.toBeNull()
    expect(await dump(e, TABLES)).toEqual(state.before)
  }
  const rawSource = (eventId: string) =>
    e.insert('calendar_event_sources', {
      id: uuidv7(),
      event_id: eventId,
      connection_id: OTHER,
      external_id: `raw-${++n}`,
    })
  const rawAttendee = (eventId: string) =>
    e.insert('calendar_event_attendees', {
      id: uuidv7(),
      event_id: eventId,
      identity_id: bob,
      role: 'attendee',
      response: 'accepted',
      name: null,
    })

  it('a sync that attaches a source to a meeting about to go: nothing is removed, and the rerun detaches it', async () => {
    const m = await meeting([CONN1])
    const purgeId = await queued()
    await refused(
      purgeId,
      insideChunk(() => sync(input(OTHER, { ical_uid: m.uid }))),
    )
    await kit.run(purgeId)
    expect(await partsOf(m.id)).toEqual({ event: 1, attendees: 1, sources: [OTHER] })
    expect(await progressOf(e, purgeId)).toMatchObject({ calendar_events_removed: 0, calendar_events_detached: 1 })
  })

  it('a sync that adds an attendee to a meeting about to be detached: the rerun reports the true before', async () => {
    const m = await meeting([CONN1, OTHER])
    const [theirs] = await all(e, 'select external_id from calendar_event_sources where connection_id = ?', OTHER)
    const purgeId = await queued()
    await refused(
      purgeId,
      insideChunk(() =>
        sync(
          input(OTHER, {
            external_id: theirs!.external_id,
            ical_uid: m.uid,
            attendees: [attendee(ann, 'Ann'), attendee(bob, 'Bob')],
          }),
        ),
      ),
    )
    await kit.run(purgeId)
    const added = (await eventsOf(m.id)).at(-1)!
    expect(JSON.parse(added.before as string).attendees).toHaveLength(2)
    expect(JSON.parse(added.after as string).sources).toHaveLength(1)
  })

  // Each guard alone: a write that touches only what it watches, with no event and no change of the meeting's stamp.
  it.each<[string, (id: string) => Promise<unknown>]>([
    ['a source appears', rawSource],
    ['an attendee appears', rawAttendee],
    [
      'the meeting changes',
      (id) => e.d1!.prepare('update calendar_events set title = ? where id = ?').bind('Other', id).run(),
    ],
    ['a link appears', async (id) => link('notes', id, await note())],
    [
      'an event of the meeting appears',
      (id) =>
        e.insert('events', {
          id: uuidv7(),
          type: 'calendar_event.updated',
          resource_type: 'calendar_event',
          resource_id: id,
          actor_id: e.userId,
          created_at: SEEDED_AT,
          before: null,
          after: null,
        }),
    ],
  ])('%s: UnitDriftError, nothing written, and the rerun finishes', async (_name, drift) => {
    const { id } = await meeting([CONN1])
    const purgeId = await queued()
    await refused(
      purgeId,
      insideChunk(() => drift(id)),
    )
    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
    expect(await count('calendar_event_sources', 'connection_id = ?', CONN1)).toBe(0)
  })
})

// [[CHN986]] ([[CHN983]] D19): the calendar run's machinery row goes with the mailbox; it is not a resource, so no event names it.
describe('a purge removes the sync streams of its connections (CHN983 D19, CHN1013 D10)', () => {
  const state = (connection_id: string, stream = 'calendar') =>
    e.insert('connection_sync_streams', {
      connection_id,
      stream,
      cursor: `token-${connection_id}`,
      created_by: e.userId,
      created_at: SEEDED_AT,
    })
  const states = async () =>
    (await all(e, 'select connection_id from connection_sync_streams order by connection_id')).map(
      (r) => r.connection_id,
    )

  it('deletes the rows of both rows of the mailbox and leaves another account’s', async () => {
    await world()
    for (const c of [CONN1, CONN2, OTHER]) await state(c)
    const purgeId = await queued()

    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })

    expect(await states()).toEqual([OTHER])
  })

  it('deletes the row of every stream, a row a racing run recreated after the disconnect included, and leaves another account’s', async () => {
    await world()
    for (const stream of ['mail', 'calendar', 'contacts']) await state(CONN1, stream)
    await state(OTHER, 'mail')
    const purgeId = await queued()

    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })

    expect(await states()).toEqual([OTHER])
  })

  it('deletes the row of a mailbox with nothing captured, and emits no event for it', async () => {
    await state(CONN1)
    const purgeId = await queued()
    const before = await all(e, 'select * from events order by seq')

    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })

    expect(await states()).toEqual([])
    expect(await all(e, 'select * from events order by seq')).toEqual(before)
  })

  it('has not deleted it while the connection is live: the purge refuses first', async () => {
    await state(CONN1)
    await kit.disconnect()
    const purgeId = await kit.queue()
    await e.update('connections', CONN1, { deleted_at: null })

    await expect(kit.run(purgeId)).rejects.toThrow('connection_live')

    expect(await states()).toEqual([CONN1])
  })
})
