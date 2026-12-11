import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7, type StorageBinding } from '@vibase/storage'
import { openD1Engine, type Engine } from '../../test/engines.js'
import { SEED_AT } from '../../test/insert.js'
import { captureCalendarPage, type CalendarCaptureDeps, type CalendarPageResult } from './capture.js'
import {
  LEAD,
  OWNER,
  TEAMMATE,
  allDay,
  cancelledOccurrence,
  deletedStub,
  meetOnly,
  occurrence1,
  occurrence2,
  privateEvent,
  timed,
  withRoom,
} from './test/events.js'
import type { GoogleEvent } from './types.js'

// [[CHN983]] D6, D7, D10, D14: one page of Google events into calendar events, over a local D1. Every state is read back from the database.
const NOW = new Date('2026-12-11T10:00:00.000Z')
const LATER = new Date('2026-12-11T10:01:00.000Z')

let e: Engine
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())

let connectionId: string
let leadContact: string
/** The connection's owner is the second user, so an attribution to "some user" does not pass for the owner's. */
const owner = () => e.user2Id

beforeEach(async () => {
  await e.reset()
  connectionId = await connection()
  leadContact = await contact('Lee Lead')
  await identity(LEAD, { contact_id: leadContact })
})

async function connection(over: Record<string, unknown> = {}, mailbox = OWNER): Promise<string> {
  const own = await identity(mailbox, { own: true })
  const row = await e.insert('connections', {
    provider: 'google',
    account_id: `sub-${own}`,
    identity_id: own,
    owner_id: owner(),
    status: 'active',
    granted_scopes: ['openid'],
    connected_at: SEED_AT,
    ...over,
  })
  return row.id as string
}
async function identity(value: string, over: Record<string, unknown> = {}): Promise<string> {
  const row = await e.insert('identities', { kind: 'email', value, contact_id: null, own: false, ...over })
  return row.id as string
}
async function contact(name: string, over: Record<string, unknown> = {}): Promise<string> {
  const row = await e.insert('contacts', { name, ...over })
  return row.id as string
}

const deps = (over: Partial<CalendarCaptureDeps> = {}): CalendarCaptureDeps => ({
  binding: e.binding,
  organizationId: e.organizationId,
  clock: () => NOW,
  newId: () => uuidv7(),
  randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
  ...over,
})
type Page = Extract<CalendarPageResult, { outcome: 'page' }>
const capture = async (events: GoogleEvent[], over: Partial<CalendarCaptureDeps> = {}): Promise<Page> => {
  const result = await captureCalendarPage(deps(over), connectionId, events)
  if (result.outcome !== 'page') throw new Error(`expected a page, got ${result.outcome}`)
  return result
}
const counts = (over: Partial<Omit<Page, 'outcome'>> = {}): Page => ({
  outcome: 'page',
  taken: 0,
  updated: 0,
  unchanged: 0,
  failed: 0,
  skipped: {},
  ...over,
})
const setting = (patch: Record<string, boolean>) => e.update('connections', connectionId, patch)

const rows = (table: string) => e.rows(table)
const calendar = async () => (await rows('calendar_events')) as Record<string, any>[]
const sources = async () => (await rows('calendar_event_sources')) as Record<string, any>[]
const identities = async () => (await rows('identities')) as Record<string, any>[]
const identityOf = async (value: string) => (await identities()).find((i) => i.value === value && i.deleted_at === null)
/** address -> [role, response, name] of the event holding the source `externalId`. */
const attendeesOf = async (externalId: string) => {
  const source = (await sources()).find((s) => s.external_id === externalId)
  if (!source) throw new Error(`no source ${externalId}`)
  const byId = new Map((await identities()).map((i) => [i.id, i.value as string]))
  return Object.fromEntries(
    ((await rows('calendar_event_attendees')) as Record<string, any>[])
      .filter((a) => a.event_id === source.event_id)
      .map((a) => [byId.get(a.identity_id), [a.role, a.response, a.name]]),
  )
}
const eventOf = async (externalId: string) => {
  const source = (await sources()).find((s) => s.external_id === externalId)
  return (await calendar()).find((c) => c.id === source?.event_id)
}
const emitted = async () => (await e.events()) as Record<string, any>[]
/** Everything a capture can write. */
const written = async () => ({
  events: (await calendar()).length,
  sources: (await sources()).length,
  attendees: (await rows('calendar_event_attendees')).length,
  identities: (await identities()).length,
  contacts: (await rows('contacts')).length,
  emitted: (await emitted()).length,
})

describe('a new admitted event (D14)', () => {
  it('creates the event, its source and its attendees as the connection’s owner, and emits calendar_event.created', async () => {
    expect(await capture([timed])).toEqual(counts({ taken: 1 }))

    expect(await calendar()).toHaveLength(1)
    expect(await eventOf(timed.id)).toMatchObject({
      title: 'Intro call',
      start_at: '2026-12-15T10:00:00.000Z',
      end_at: '2026-12-15T10:30:00.000Z',
      all_day: false,
      status: 'confirmed',
      location: 'https://zoom.test/j/123456',
      ical_uid: timed.iCalUID,
      booked_at: '2026-12-11T09:02:11.000Z',
      created_by: owner(),
    })
    expect(await sources()).toEqual([
      expect.objectContaining({ connection_id: connectionId, external_id: timed.id, created_by: owner() }),
    ])
    expect(await attendeesOf(timed.id)).toEqual({
      [OWNER]: ['organizer', 'accepted', 'Olive Owner'],
      [LEAD]: ['attendee', 'needs_action', 'Lee Lead'],
    })
    const created = (await emitted()).filter((x) => x.type === 'calendar_event.created')
    expect(created).toHaveLength(1)
    expect(created[0]).toMatchObject({ actor_id: owner(), resource_id: (await eventOf(timed.id))!.id })
    for (const x of await emitted()) expect(x.actor_id).toBe(owner())
  })

  it('captures two occurrences of one series as two events', async () => {
    expect(await capture([occurrence1, occurrence2])).toEqual(counts({ taken: 2 }))
    expect((await calendar()).map((c) => [c.ical_uid, c.start_at]).sort()).toEqual([
      [null, '2026-12-14T09:00:00.000Z'],
      [null, '2026-12-21T09:00:00.000Z'],
    ])
  })

  it('on a connection with no sources and no identities: nothing under the defaults, the event with the contact rule off', async () => {
    await e.reset()
    // The connection's own address is the one identity a connection cannot be without; it is deleted, so no read finds it.
    const own = await identity(OWNER, { own: true, deleted_at: SEED_AT })
    const row = await e.insert('connections', {
      provider: 'google',
      account_id: 'sub-empty',
      identity_id: own,
      owner_id: owner(),
      status: 'active',
      granted_scopes: ['openid'],
      connected_at: SEED_AT,
    })
    connectionId = row.id as string

    expect(await capture([timed, meetOnly])).toEqual(counts({ skipped: { no_contact: 1, internal_only: 1 } }))
    expect(await written()).toEqual({ events: 0, sources: 0, attendees: 0, identities: 1, contacts: 0, emitted: 0 })

    await setting({ capture_events_without_contact: true })
    expect(await capture([timed])).toEqual(counts({ taken: 1 }))
    expect(await written()).toMatchObject({ events: 1, sources: 1, attendees: 2, contacts: 0 })
  })

  it('an empty page writes nothing', async () => {
    const before = await written()
    expect(await capture([])).toEqual(counts())
    expect(await written()).toEqual(before)
  })

  it('writes an event of 200 participants whole', async () => {
    const crowd: GoogleEvent = {
      ...timed,
      attendees: [
        { email: OWNER, organizer: true },
        { email: LEAD },
        ...Array.from({ length: 198 }, (_, i) => ({ email: `p${i}@prospect.test` })),
      ],
    }
    expect(await capture([crowd])).toEqual(counts({ taken: 1 }))
    expect(Object.keys(await attendeesOf(timed.id))).toHaveLength(200)
  })

  it('finds every source and identity of a page larger than one read set', async () => {
    const many = Array.from(
      { length: 120 },
      (_, i): GoogleEvent => ({
        ...timed,
        id: `event-${i}`,
        iCalUID: `event-${i}@google.com`,
        attendees: [{ email: OWNER, organizer: true }, { email: LEAD }, { email: `p${i}@prospect.test` }],
      }),
    )
    expect(await capture(many)).toEqual(counts({ taken: 120 }))
    // The lead's contact is gone, so a source the read missed would now be refused instead of found.
    await e.update('contacts', leadContact, { deleted_at: SEED_AT })
    expect(await capture(many)).toEqual(counts({ unchanged: 120 }))
  })
})

describe('an event already captured (D6)', () => {
  it('re-read unchanged writes and emits nothing', async () => {
    await capture([timed, allDay])
    const before = { counts: await written(), calendar: await calendar(), identities: await identities() }
    expect(await capture([timed, allDay], { clock: () => LATER })).toEqual(counts({ unchanged: 2 }))
    expect({ counts: await written(), calendar: await calendar(), identities: await identities() }).toEqual(before)
  })

  it('follows a change: moved and renamed', async () => {
    await capture([timed])
    const moved = {
      ...timed,
      summary: 'Moved call',
      start: { dateTime: '2026-12-16T10:00:00Z' },
      end: { dateTime: '2026-12-16T10:30:00Z' },
    }
    expect(await capture([moved], { clock: () => LATER })).toEqual(counts({ updated: 1 }))
    expect(await eventOf(timed.id)).toMatchObject({ title: 'Moved call', start_at: '2026-12-16T10:00:00.000Z' })
    expect((await emitted()).filter((x) => x.type === 'calendar_event.updated')).toHaveLength(1)
  })

  it('is still updated when it is made private', async () => {
    await capture([timed])
    expect(await capture([{ ...timed, visibility: 'private', summary: 'Secret now' }])).toEqual(counts({ updated: 1 }))
    expect((await eventOf(timed.id))!.title).toBe('Secret now')
  })

  it('is still updated when the contact is gone', async () => {
    await capture([timed])
    await e.update('contacts', leadContact, { deleted_at: SEED_AT })
    expect(await capture([{ ...timed, summary: 'Still ours' }])).toEqual(counts({ updated: 1 }))
    expect((await eventOf(timed.id))!.title).toBe('Still ours')
  })

  it('is still updated when everyone external has left', async () => {
    await capture([timed])
    const alone = { ...timed, attendees: [timed.attendees![0]!] }
    expect(await capture([alone])).toEqual(counts({ updated: 1 }))
    expect(Object.keys(await attendeesOf(timed.id))).toEqual([OWNER])
  })

  it('is judged per connection: another connection’s capture does not admit it for this one', async () => {
    await capture([timed])
    const second = await connection({ owner_id: e.userId }, 'other@acme.test')
    await e.update('contacts', leadContact, { deleted_at: SEED_AT })
    expect(await captureCalendarPage(deps(), second, [timed])).toEqual(counts({ skipped: { no_contact: 1 } }))
    expect(await sources()).toHaveLength(1)
  })
})

describe('cancellations (D10)', () => {
  it('a deleted stub with a source marks the event cancelled, keeping its stored times and attendees', async () => {
    await capture([timed])
    const before = (await eventOf(timed.id))!
    const attendees = await attendeesOf(timed.id)

    expect(await capture([deletedStub], { clock: () => LATER })).toEqual(counts({ updated: 1 }))

    expect(await eventOf(timed.id)).toEqual({ ...before, status: 'cancelled', updated_at: LATER.toISOString() })
    expect(await attendeesOf(timed.id)).toEqual(attendees)
    const updated = (await emitted()).filter((x) => x.type === 'calendar_event.updated')
    expect(updated).toHaveLength(1)
    expect(updated[0]).toMatchObject({ actor_id: owner() })
    expect(await capture([deletedStub])).toEqual(counts({ unchanged: 1 }))
  })

  it('a cancelled occurrence cancels that occurrence only', async () => {
    await capture([occurrence1, occurrence2])
    expect(await capture([cancelledOccurrence])).toEqual(counts({ updated: 1 }))
    expect((await eventOf(occurrence1.id))!.status).toBe('confirmed')
    expect((await eventOf(occurrence2.id))!.status).toBe('cancelled')
  })

  it('a cancelled event that still carries fields keeps the stored ones', async () => {
    await capture([timed])
    await capture([{ ...timed, status: 'cancelled', summary: 'Cancelled: Intro call', attendees: [] }])
    expect(await eventOf(timed.id)).toMatchObject({ status: 'cancelled', title: 'Intro call' })
    expect(Object.keys(await attendeesOf(timed.id))).toHaveLength(2)
  })

  it('a stub without a source writes nothing', async () => {
    const before = await written()
    expect(await capture([deletedStub, cancelledOccurrence, { ...allDay, status: 'cancelled' }])).toEqual(
      counts({ skipped: { cancelled_unknown: 3 } }),
    )
    expect(await written()).toEqual(before)
  })

  it('captured and deleted within one page ends cancelled', async () => {
    expect(await capture([timed, deletedStub])).toEqual(counts({ taken: 1, updated: 1 }))
    expect((await eventOf(timed.id))!.status).toBe('cancelled')
  })

  it('still cancels when an attendee’s identity has since been deleted, without reviving it', async () => {
    await capture([timed])
    await e.update('identities', (await identityOf(LEAD))!.id, { deleted_at: SEED_AT })
    const before = (await identities()).length
    expect(await capture([deletedStub])).toEqual(counts({ updated: 1 }))
    expect((await eventOf(timed.id))!.status).toBe('cancelled')
    expect((await identities()).length).toBe(before)
  })
})

describe('an event the rules refuse writes nothing, not even an identity (D5)', () => {
  const stranger: GoogleEvent = {
    ...timed,
    id: 'stranger-1',
    attendees: [
      { email: OWNER, organizer: true },
      { email: 'new@stranger.test', displayName: 'New Person' },
    ],
  }

  it('private, internal-only and without a contact', async () => {
    const before = await written()
    expect(await capture([privateEvent, withRoom, stranger])).toEqual(
      counts({ skipped: { private: 1, internal_only: 1, no_contact: 1 } }),
    )
    expect(await written()).toEqual(before)
  })

  it('each setting lets its event through', async () => {
    await setting({ capture_private_events: true })
    expect(await capture([privateEvent])).toEqual(counts({ taken: 1 }))
    await setting({ capture_events_without_contact: true })
    expect(await capture([stranger])).toEqual(counts({ taken: 1 }))
    await setting({ capture_internal_events: true })
    expect(await capture([withRoom])).toEqual(counts({ taken: 1 }))
    expect(Object.keys(await attendeesOf(withRoom.id)).sort()).toEqual([OWNER, TEAMMATE])
  })

  it('an unattached identity or a soft-deleted contact does not meet the contact rule', async () => {
    await identity('new@stranger.test')
    expect(await capture([stranger])).toEqual(counts({ skipped: { no_contact: 1 } }))
    await e.update('contacts', leadContact, { deleted_at: SEED_AT })
    expect(await capture([timed])).toEqual(counts({ skipped: { no_contact: 1 } }))
    expect(await calendar()).toEqual([])
  })

  it('counts what it cannot map, and writes nothing for it', async () => {
    const before = await written()
    const crowd: GoogleEvent = {
      ...timed,
      id: 'crowd',
      attendees: Array.from({ length: 201 }, (_, i) => ({ email: `p${i}@prospect.test` })),
    }
    expect(await capture([{ ...timed, id: 'x'.repeat(1025) }, crowd, { ...timed, start: undefined }])).toEqual(
      counts({ skipped: { id_too_long: 1, too_many_participants: 1, no_times: 1 } }),
    )
    expect(await written()).toEqual(before)
  })
})

describe('one event’s unit fails alone (D14)', () => {
  // An end before its start: `syncCalendarEvent` refuses it.
  const broken: GoogleEvent = {
    ...allDay,
    start: { date: '2026-12-23' },
    end: { date: '2026-12-21' },
  }

  it('leaves the page’s other events written, counts it, and logs a code without content', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await capture([timed, broken, occurrence1])).toEqual(counts({ taken: 2, failed: 1 }))
    expect((await sources()).map((s) => s.external_id).sort()).toEqual([timed.id, occurrence1.id].sort())
    expect(warn.mock.calls).toEqual([['[gcal] an event was not captured: validation_error']])
    warn.mockRestore()
  })

  /** Runs `hook` between the plan reads and the commit of the first unit named `name`: a concurrent writer. */
  const racing = (name: string, hook: () => Promise<void>): StorageBinding => {
    let armed = true
    return {
      ...e.binding,
      runtime: {
        ...e.binding.runtime,
        execute: (who, op) => {
          if (armed && op.name === name) {
            armed = false
            e.betweenPlanAndCommit(hook)
          }
          return e.binding.runtime.execute(who, op)
        },
      },
    }
  }

  it('runs a unit again when a concurrent writer created the identity first', async () => {
    await setting({ capture_events_without_contact: true })
    const binding = racing('identities.resolve', async () => void (await identity('new@stranger.test')))
    const event = {
      ...timed,
      attendees: [{ email: OWNER, organizer: true }, { email: 'new@stranger.test' }],
    }
    expect(await capture([event], { binding })).toEqual(counts({ taken: 1 }))
    expect((await identities()).filter((i) => i.value === 'new@stranger.test')).toHaveLength(1)
  })

  it('runs the sync again when the connection’s calendar rows moved under it', async () => {
    await capture([timed])
    const target = (await eventOf(timed.id))!.id
    const binding = racing('calendar_events.sync', () =>
      e.update('calendar_events', target, { updated_at: '2026-12-11T09:59:00.000Z' }),
    )
    expect(await capture([{ ...timed, summary: 'Renamed' }], { binding })).toEqual(counts({ updated: 1 }))
    expect((await eventOf(timed.id))!.title).toBe('Renamed')
  })
})

describe('a connection that is not capturing', () => {
  it.each([
    ['disconnected', { deleted_at: SEED_AT }],
    ['waiting for a reconnect', { status: 'reauth_required' }],
    ['suspended', { status: 'suspended' }],
  ])('%s: writes nothing', async (_name, patch) => {
    await e.update('connections', connectionId, patch)
    const before = await written()
    expect(await captureCalendarPage(deps(), connectionId, [timed])).toEqual({ outcome: 'inactive' })
    expect(await written()).toEqual(before)
  })

  it('unknown: writes nothing', async () => {
    expect(await captureCalendarPage(deps(), uuidv7(), [timed])).toEqual({ outcome: 'inactive' })
  })
})

describe('no contact is created or changed (D7)', () => {
  const people: GoogleEvent = {
    ...timed,
    attendees: [
      { email: OWNER, displayName: 'Renamed Owner', organizer: true },
      { email: LEAD, displayName: 'Not Lee At All' },
      { email: 'unattached@prospect.test', displayName: 'Una' },
      { email: 'unknown@prospect.test', displayName: 'Uno' },
      { email: 'alias@second.test' },
    ],
  }

  it('leaves every contact as it was and creates none; each address keeps what it was', async () => {
    const unattached = await identity('unattached@prospect.test')
    const alias = await identity('alias@second.test', { own: true })
    const lead = (await identityOf(LEAD))!
    const own = (await identityOf(OWNER))!
    const contacts = await rows('contacts')

    expect(await capture([people])).toEqual(counts({ taken: 1 }))

    expect(await rows('contacts')).toEqual(contacts)
    expect((await emitted()).filter((x) => x.resource_type === 'contact')).toEqual([])
    expect(await identityOf(LEAD)).toEqual(lead)
    expect(await identityOf(OWNER)).toEqual(own)
    expect(await identityOf('unattached@prospect.test')).toMatchObject({ id: unattached, contact_id: null, own: false })
    expect(await identityOf('alias@second.test')).toMatchObject({ id: alias, contact_id: null, own: true })
    expect(await identityOf('unknown@prospect.test')).toMatchObject({
      contact_id: null,
      own: false,
      created_by: owner(),
    })
    // The display name is the attendee row's only.
    expect(await attendeesOf(people.id)).toMatchObject({
      [LEAD]: ['attendee', 'needs_action', 'Not Lee At All'],
      'unknown@prospect.test': ['attendee', 'needs_action', 'Uno'],
    })
  })

  it('does not apply the blocklist', async () => {
    await e.insert('blocked_senders', { kind: 'address', value: LEAD })
    await e.insert('blocked_senders', { kind: 'domain', value: 'prospect.test' })
    await e.insert('blocked_senders', { kind: 'domain', value: 'acme.test', connection_id: connectionId })
    expect(await capture([timed])).toEqual(counts({ taken: 1 }))
    expect(Object.keys(await attendeesOf(timed.id)).sort()).toEqual([LEAD, OWNER].sort())
  })
})
