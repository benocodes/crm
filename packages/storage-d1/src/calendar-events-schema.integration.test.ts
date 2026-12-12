import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { clearD1, openLocalD1, type LocalD1 } from './test/index.js'
import { seedDeployment, seedPrincipal } from './test/seed.js'

// [[CORE980]] D2, D5, D6, D8, D9, D10: what the database itself refuses once `0007` is applied, one case per guard, each beside the accepted edge. Raw SQL is
// the permitted exception: these guards are the backstop under `syncCalendarEvent`.
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const AT = '2026-12-11T09:00:00.000Z'
const LATER = '2026-12-11T10:00:00.000Z'
const id = (n: number) => `0190b2c4-0000-7000-8000-${String(n).padStart(12, '0')}`
const IDENTITY = id(1)
const IDENTITY_2 = id(2)
const IDENTITY_3 = id(3)
const CONNECTION = id(11)
const CONNECTION_2 = id(12)
const EVENT = id(21)
const EVENT_2 = id(22)
const STRANGER = id(999_999)

let local: LocalD1
let d1: D1Like
beforeAll(async () => {
  local = await openLocalD1(['CALENDAR'])
  d1 = local.bindings.CALENDAR!
})
afterAll(() => local.dispose())

const stmt = (text: string, ...binds: unknown[]) => d1.prepare(text).bind(...binds)
const insert = (table: string, row: Record<string, unknown>) => {
  const cols = Object.keys(row)
  return stmt(
    `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
    ...Object.values(row),
  )
    .run()
    .then(() => null)
    .catch((e: Error) => e.message)
}
const all = async (text: string, ...binds: unknown[]) =>
  ((await stmt(text, ...binds).all()).results ?? []) as Record<string, unknown>[]

let n = 100
const base = { created_by: USER, created_at: AT }
const event = (over: Record<string, unknown> = {}) => ({
  id: id(++n),
  title: null,
  start_at: AT,
  end_at: LATER,
  all_day: 0,
  status: 'confirmed',
  location: null,
  ical_uid: null,
  booked_at: AT,
  ...base,
  updated_at: AT,
  ...over,
})
const attendee = (over: Record<string, unknown> = {}) => ({
  id: id(++n),
  event_id: EVENT,
  identity_id: IDENTITY,
  role: 'attendee',
  response: 'accepted',
  name: null,
  ...base,
  ...over,
})
const source = (over: Record<string, unknown> = {}) => ({
  id: id(++n),
  event_id: EVENT,
  connection_id: CONNECTION,
  external_id: `ext-${n}`,
  ...base,
  ...over,
})

beforeEach(async () => {
  await clearD1(d1)
  await seedDeployment(d1, { organizationId: ORG })
  await seedPrincipal(d1, { id: USER, kind: 'user' })
  for (const [i, identity] of [IDENTITY, IDENTITY_2, IDENTITY_3].entries())
    expect(
      await insert('identities', { id: identity, kind: 'email', value: `p${i}@x.test`, ...base, updated_at: AT }),
    ).toBeNull()
  for (const [i, connection] of [CONNECTION, CONNECTION_2].entries())
    expect(
      await insert('connections', {
        id: connection,
        provider: 'google',
        identity_id: IDENTITY,
        owner_id: USER,
        account_id: `acct-${i}`,
        status: 'active',
        granted_scopes: '[]',
        connected_at: AT,
        ...base,
        updated_at: AT,
      }),
    ).toBeNull()
  expect(await insert('calendar_events', event({ id: EVENT }))).toBeNull()
  expect(await insert('calendar_events', event({ id: EVENT_2 }))).toBeNull()
})

describe('the columns (D2, D4, D6, D8)', () => {
  const columns = async (table: string) =>
    (await all(`SELECT name FROM pragma_table_info('${table}')`)).map((c) => c.name)
  it('are exactly these: no description, notes or conference column, no deleted_at, no additional_props', async () => {
    expect((await columns('calendar_events')).sort()).toEqual(
      [
        'id',
        'title',
        'start_at',
        'end_at',
        'all_day',
        'status',
        'location',
        'ical_uid',
        'booked_at',
        'created_by',
        'created_at',
        'updated_at',
      ].sort(),
    )
    expect((await columns('calendar_event_attendees')).sort()).toEqual(
      ['id', 'event_id', 'identity_id', 'role', 'response', 'name', 'created_by', 'created_at'].sort(),
    )
    expect((await columns('calendar_event_sources')).sort()).toEqual(
      ['id', 'event_id', 'connection_id', 'external_id', 'created_by', 'created_at'].sort(),
    )
  })
  it('all_day defaults to 0', async () => {
    const { all_day: _, ...row } = event()
    expect(await insert('calendar_events', row)).toBeNull()
    expect(await all('SELECT all_day FROM calendar_events WHERE id = ?', row.id)).toEqual([{ all_day: 0 }])
  })
})

type Case = [name: string, table: string, row: () => Record<string, unknown>, refusal: RegExp]
const long = (length: number) => 'x'.repeat(length)

const REFUSED: Case[] = [
  [
    'end_at before start_at',
    'calendar_events',
    () => event({ start_at: LATER, end_at: AT }),
    /calendar_events_end_after_start/,
  ],
  ['all_day 2', 'calendar_events', () => event({ all_day: 2 }), /calendar_events_all_day/],
  ['an empty title', 'calendar_events', () => event({ title: '' }), /calendar_events_title_length/],
  ['a title of 501', 'calendar_events', () => event({ title: long(501) }), /calendar_events_title_length/],
  ['an empty location', 'calendar_events', () => event({ location: '' }), /calendar_events_location_length/],
  ['a location of 1001', 'calendar_events', () => event({ location: long(1001) }), /calendar_events_location_length/],
  ['an empty ical_uid', 'calendar_events', () => event({ ical_uid: '' }), /calendar_events_ical_uid_length/],
  ['an ical_uid of 1001', 'calendar_events', () => event({ ical_uid: long(1001) }), /calendar_events_ical_uid_length/],
  ['an unknown status', 'calendar_events', () => event({ status: 'completed' }), /calendar_events_status/],
  ['no status', 'calendar_events', () => event({ status: null }), /NOT NULL constraint failed: calendar_events.status/],
  [
    'no start_at',
    'calendar_events',
    () => event({ start_at: null }),
    /NOT NULL constraint failed: calendar_events.start_at/,
  ],
  [
    'no booked_at',
    'calendar_events',
    () => event({ booked_at: null }),
    /NOT NULL constraint failed: calendar_events.booked_at/,
  ],
  [
    'a date as start_at',
    'calendar_events',
    () => event({ start_at: '2026-12-11' }),
    /calendar_events_start_at_timestamp/,
  ],
  ['a date as end_at', 'calendar_events', () => event({ end_at: '2026-12-12' }), /calendar_events_end_at_timestamp/],
  [
    'a date as booked_at',
    'calendar_events',
    () => event({ booked_at: '2026-12-11' }),
    /calendar_events_booked_at_timestamp/,
  ],
  ['an id that is not a UUID', 'calendar_events', () => event({ id: 'nope' }), /calendar_events_id_uuid/],
  ['an unknown role', 'calendar_event_attendees', () => attendee({ role: 'host' }), /calendar_event_attendees_role/],
  [
    'an unknown response',
    'calendar_event_attendees',
    () => attendee({ response: 'delegated' }),
    /calendar_event_attendees_response/,
  ],
  [
    'no response',
    'calendar_event_attendees',
    () => attendee({ response: null }),
    /NOT NULL constraint failed: calendar_event_attendees.response/,
  ],
  [
    'no identity',
    'calendar_event_attendees',
    () => attendee({ identity_id: null }),
    /NOT NULL constraint failed: calendar_event_attendees.identity_id/,
  ],
  ['an empty name', 'calendar_event_attendees', () => attendee({ name: '' }), /calendar_event_attendees_name_length/],
  [
    'a name of 501',
    'calendar_event_attendees',
    () => attendee({ name: long(501) }),
    /calendar_event_attendees_name_length/,
  ],
  [
    'an attendee id that is not a UUID',
    'calendar_event_attendees',
    () => attendee({ id: 'nope' }),
    /calendar_event_attendees_id_uuid/,
  ],
  ['a dangling identity', 'calendar_event_attendees', () => attendee({ identity_id: STRANGER }), /FOREIGN KEY/],
  ['an attendee of no event', 'calendar_event_attendees', () => attendee({ event_id: STRANGER }), /FOREIGN KEY/],
  [
    'an empty external_id',
    'calendar_event_sources',
    () => source({ external_id: '' }),
    /calendar_event_sources_external_id_length/,
  ],
  [
    'an external_id of 1025',
    'calendar_event_sources',
    () => source({ external_id: long(1025) }),
    /calendar_event_sources_external_id_length/,
  ],
  [
    'a source id that is not a UUID',
    'calendar_event_sources',
    () => source({ id: 'nope' }),
    /calendar_event_sources_id_uuid/,
  ],
  ['a dangling connection', 'calendar_event_sources', () => source({ connection_id: STRANGER }), /FOREIGN KEY/],
  [
    'no connection',
    'calendar_event_sources',
    () => source({ connection_id: null }),
    /NOT NULL constraint failed: calendar_event_sources.connection_id/,
  ],
  ['a source of no event', 'calendar_event_sources', () => source({ event_id: STRANGER }), /FOREIGN KEY/],
]

const ACCEPTED: [name: string, table: string, row: () => Record<string, unknown>][] = [
  ['end_at equal to start_at', 'calendar_events', () => event({ start_at: AT, end_at: AT })],
  ['all_day 1', 'calendar_events', () => event({ all_day: 1 })],
  ['a title of 1', 'calendar_events', () => event({ title: 'x' })],
  ['a title of 500', 'calendar_events', () => event({ title: long(500) })],
  ['a location of 1000', 'calendar_events', () => event({ location: long(1000) })],
  ['an ical_uid of 1000', 'calendar_events', () => event({ ical_uid: long(1000) })],
  ['status tentative', 'calendar_events', () => event({ status: 'tentative' })],
  ['status cancelled', 'calendar_events', () => event({ status: 'cancelled' })],
  ['role organizer', 'calendar_event_attendees', () => attendee({ role: 'organizer' })],
  ['response needs_action', 'calendar_event_attendees', () => attendee({ response: 'needs_action' })],
  ['response declined', 'calendar_event_attendees', () => attendee({ response: 'declined' })],
  ['response tentative', 'calendar_event_attendees', () => attendee({ response: 'tentative' })],
  ['a name of 500', 'calendar_event_attendees', () => attendee({ name: long(500) })],
  ['an external_id of 1024', 'calendar_event_sources', () => source({ external_id: long(1024) })],
]

describe('the CHECKs, NOT NULLs and foreign keys', () => {
  it.each(REFUSED)('refuses %s', async (_name, table, row, refusal) => {
    expect(await insert(table, row())).toMatch(refusal)
  })
  it.each(ACCEPTED)('accepts %s', async (_name, table, row) => {
    expect(await insert(table, row())).toBeNull()
  })
})

describe('the unique indexes (D6, D8, D9)', () => {
  it('one organizer per event; two attendees, and an organizer on another event, are fine', async () => {
    expect(await insert('calendar_event_attendees', attendee({ role: 'organizer' }))).toBeNull()
    expect(await insert('calendar_event_attendees', attendee({ role: 'organizer', identity_id: IDENTITY_2 }))).toMatch(
      /UNIQUE constraint failed: calendar_event_attendees.event_id/,
    )
    expect(await insert('calendar_event_attendees', attendee({ identity_id: IDENTITY_2 }))).toBeNull()
    expect(await insert('calendar_event_attendees', attendee({ identity_id: IDENTITY_3 }))).toBeNull()
    expect(await insert('calendar_event_attendees', attendee({ role: 'organizer', event_id: EVENT_2 }))).toBeNull()
  })

  it('an identity attends an event once; the same identity attends another', async () => {
    expect(await insert('calendar_event_attendees', attendee())).toBeNull()
    expect(await insert('calendar_event_attendees', attendee())).toMatch(
      /UNIQUE constraint failed: calendar_event_attendees.event_id, calendar_event_attendees.identity_id/,
    )
    expect(await insert('calendar_event_attendees', attendee({ event_id: EVENT_2 }))).toBeNull()
  })

  it('an ical_uid names one event; any number of events have none', async () => {
    expect(await insert('calendar_events', event({ ical_uid: 'uid-1' }))).toBeNull()
    expect(await insert('calendar_events', event({ ical_uid: 'uid-1' }))).toMatch(
      /UNIQUE constraint failed: calendar_events.ical_uid/,
    )
    expect(await insert('calendar_events', event({ ical_uid: 'uid-2' }))).toBeNull()
    expect(await insert('calendar_events', event({ ical_uid: null }))).toBeNull()
    expect(await insert('calendar_events', event({ ical_uid: null }))).toBeNull()
  })

  it('a (connection, external id) names one source; the same id on another connection is another', async () => {
    expect(await insert('calendar_event_sources', source({ external_id: 'a' }))).toBeNull()
    expect(await insert('calendar_event_sources', source({ external_id: 'a', event_id: EVENT_2 }))).toMatch(
      /UNIQUE constraint failed: calendar_event_sources.connection_id, calendar_event_sources.external_id/,
    )
    expect(await insert('calendar_event_sources', source({ external_id: 'a', connection_id: CONNECTION_2 }))).toBeNull()
    expect(await insert('calendar_event_sources', source({ external_id: 'b' }))).toBeNull()
  })
})

describe('the indexes (D10)', () => {
  const indexColumns = async (name: string) =>
    (await all(`SELECT name FROM pragma_index_info('${name}') ORDER BY seqno`)).map((r) => r.name)
  it.each([
    ['idx_calendar_events_start', ['start_at', 'id']],
    ['idx_calendar_events_booked', ['booked_at', 'id']],
    ['idx_calendar_events_ical_uid_unique', ['ical_uid']],
    ['idx_calendar_event_attendees_unique', ['event_id', 'identity_id']],
    ['idx_calendar_event_attendees_identity', ['identity_id', 'event_id']],
    ['idx_calendar_event_attendees_organizer_unique', ['event_id']],
    ['idx_calendar_event_sources_external_unique', ['connection_id', 'external_id']],
    ['idx_calendar_event_sources_event', ['event_id']],
  ])('%s covers %j', async (name, columns) => {
    expect(await indexColumns(name)).toEqual(columns)
  })
})
