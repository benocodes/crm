import { describe, expect, it } from 'vitest'
import { mapGoogleEvent, type MappedEvent } from './mapper.js'
import {
  LEAD,
  OWNER,
  TEAMMATE,
  allDay,
  meetOnly,
  occurrence1,
  occurrence2,
  organizerAbsent,
  privateEvent,
  timed,
  withRoom,
} from './test/events.js'
import type { GoogleEvent } from './types.js'

// [[CHN983]] D8, D9: a Google event to [[CORE980]] D16's input and its participants. A pure function, on the recorded event shapes.
const CONNECTION = '00000000-0000-7000-8000-0000000000c1'
const map = (event: GoogleEvent) => mapGoogleEvent(event, CONNECTION)
const mapped = (event: GoogleEvent): Extract<MappedEvent, { kind: 'event' }> => {
  const out = map(event)
  if (out.kind !== 'event') throw new Error(`expected an event, got a skip: ${out.reason}`)
  return out
}
const fields = (over: Partial<GoogleEvent> = {}) => mapped({ ...timed, ...over }).fields
const participants = (over: Partial<GoogleEvent> = {}) => mapped({ ...timed, ...over }).participants
const addresses = (over: Partial<GoogleEvent> = {}) => participants(over).map((p) => p.address)

describe('the event’s fields (D8)', () => {
  it('maps a timed event whole: instants in UTC milliseconds, no replaces_external_id', () => {
    expect(mapped(timed).fields).toStrictEqual({
      connection_id: CONNECTION,
      external_id: timed.id,
      ical_uid: timed.iCalUID,
      title: 'Intro call',
      start_at: '2026-12-15T10:00:00.000Z',
      end_at: '2026-12-15T10:30:00.000Z',
      all_day: false,
      status: 'confirmed',
      location: 'https://zoom.test/j/123456',
      booked_at: '2026-12-11T09:02:11.000Z',
    })
  })

  it('maps an all-day event to midnight of its first day and of the day after its last', () => {
    expect(mapped(allDay).fields).toMatchObject({
      all_day: true,
      start_at: '2026-12-21T00:00:00.000Z',
      end_at: '2026-12-23T00:00:00.000Z',
    })
  })

  it('an occurrence of a series has its own id and no ical_uid; a single event carries its iCalUID', () => {
    for (const o of [occurrence1, occurrence2]) {
      expect(mapped(o).fields.external_id).toBe(o.id)
      expect(Object.hasOwn(mapped(o).fields, 'ical_uid')).toBe(false)
    }
    expect(occurrence1.iCalUID).toBe(occurrence2.iCalUID)
    expect(fields().ical_uid).toBe(timed.iCalUID)
  })

  it.each(['confirmed', 'tentative', 'cancelled'] as const)('keeps the status %s as it is', (status) => {
    expect(fields({ status }).status).toBe(status)
  })

  it('takes booked_at from created', () => {
    expect(fields({ created: '2026-01-02T03:04:05+02:00' }).booked_at).toBe('2026-01-02T01:04:05.000Z')
  })

  it.each([
    ['trimmed', '  Intro  ', 'Intro'],
    ['empty', '', null],
    ['blank', '   ', null],
    ['absent', undefined, null],
  ])('title %s', (_name, summary, title) => {
    expect(fields({ summary }).title).toBe(title)
  })

  it('cuts the title to 500 and the location to 1,000, never in the middle of a character', () => {
    expect(fields({ summary: `  ${'t'.repeat(501)}` }).title).toBe('t'.repeat(500))
    expect(fields({ summary: 't'.repeat(500) }).title).toBe('t'.repeat(500))
    expect(fields({ summary: `${'t'.repeat(499)}\u{1F600}` }).title).toBe('t'.repeat(499))
    expect(fields({ location: 'l'.repeat(1001) }).location).toBe('l'.repeat(1000))
    expect(fields({ location: 'l'.repeat(1000) }).location).toBe('l'.repeat(1000))
  })

  it.each([
    ['trimmed', '  Room 4  ', undefined, 'Room 4'],
    ['blank with no link', '   ', undefined, null],
    ['absent with no link', undefined, undefined, null],
    ['present beside a link', 'Room 4', 'https://meet.google.com/x', 'Room 4'],
    ['absent with a link', undefined, 'https://meet.google.com/x', 'https://meet.google.com/x'],
    ['blank with a link', '  ', 'https://meet.google.com/x', 'https://meet.google.com/x'],
  ])('location %s', (_name, location, hangoutLink, expected) => {
    expect(fields({ location, hangoutLink }).location).toBe(expected)
  })

  it('uses the hangoutLink of the recorded Meet event', () => {
    expect(mapped(meetOnly).fields.location).toBe('https://meet.google.com/abc-defg-hij')
  })

  it('skips an id of 1,025 characters and maps one of 1,024', () => {
    expect(map({ ...timed, id: 'a'.repeat(1025) })).toEqual({ kind: 'skip', reason: 'id_too_long' })
    expect(fields({ id: 'a'.repeat(1024) }).external_id).toBe('a'.repeat(1024))
  })

  it('leaves out an iCalUID or a created time the sync input would refuse', () => {
    expect(Object.hasOwn(fields({ iCalUID: 'u'.repeat(1001) }), 'ical_uid')).toBe(false)
    expect(fields({ iCalUID: 'u'.repeat(1000) }).ical_uid).toBe('u'.repeat(1000))
    expect(Object.hasOwn(fields({ created: undefined }), 'booked_at')).toBe(false)
    // Google reports year 0 for some imported events.
    expect(Object.hasOwn(fields({ created: 'not a time' }), 'booked_at')).toBe(false)
  })

  it.each([
    ['no start', { start: undefined }],
    ['no end', { end: undefined }],
    ['an empty start', { start: {} }],
    ['an unreadable instant', { start: { dateTime: 'tomorrow' } }],
  ])('skips an event with %s: it has no times to store', (_name, over) => {
    expect(map({ ...timed, ...over })).toEqual({ kind: 'skip', reason: 'no_times' })
  })

  it.each([
    ['private', 'private'],
    ['confidential', 'confidential'],
  ])('carries the visibility %s for the admission rules', (_name, visibility) => {
    expect(mapped({ ...timed, visibility }).visibility).toBe(visibility)
    expect(mapped(privateEvent).visibility).toBe('private')
  })
})

describe('participants (D9)', () => {
  it('takes the attendee marked organizer as the organizer, and everyone else as attendee', () => {
    expect(mapped(timed).participants).toStrictEqual([
      { address: OWNER, role: 'organizer', response: 'accepted', name: 'Olive Owner' },
      { address: LEAD, role: 'attendee', response: 'needs_action', name: 'Lee Lead' },
    ])
  })

  it('takes the attendee marked organizer over event.organizer.email', () => {
    const out = participants({
      organizer: { email: 'calendar@group.calendar.google.com' },
      attendees: [{ email: LEAD, organizer: true, responseStatus: 'declined' }, { email: OWNER }],
    })
    expect(out.map((p) => [p.address, p.role])).toEqual([
      [LEAD, 'organizer'],
      [OWNER, 'attendee'],
    ])
    expect(out[0]!.response).toBe('declined')
  })

  it('takes event.organizer.email, accepted, when the organizer is absent from attendees', () => {
    expect(mapped(organizerAbsent).participants).toStrictEqual([
      { address: 'host@partner.test', role: 'organizer', response: 'accepted', name: 'Hana Host' },
      { address: OWNER, role: 'attendee', response: 'needs_action', name: null },
    ])
  })

  it('marks the attendee holding event.organizer.email as the organizer when none is flagged, keeping their response', () => {
    const out = participants({
      organizer: { email: 'Lead@Prospect.test' },
      attendees: [{ email: OWNER }, { email: LEAD, responseStatus: 'tentative', displayName: 'Lee' }],
    })
    expect(out).toStrictEqual([
      { address: LEAD, role: 'organizer', response: 'tentative', name: 'Lee' },
      { address: OWNER, role: 'attendee', response: 'needs_action', name: null },
    ])
  })

  it('leaves out rooms and resources', () => {
    expect(mapped(withRoom).participants.map((p) => p.address)).toEqual([OWNER, TEAMMATE])
    expect(
      addresses({
        organizer: undefined,
        attendees: [{ email: 'room@resource.calendar.google.com', organizer: true, resource: true }, { email: LEAD }],
      }),
    ).toEqual([LEAD])
  })

  it.each([
    ['needsAction', 'needs_action'],
    ['accepted', 'accepted'],
    ['declined', 'declined'],
    ['tentative', 'tentative'],
    [undefined, 'needs_action'],
  ])('maps the response %s', (responseStatus, response) => {
    const out = participants({
      attendees: [
        { email: OWNER, organizer: true },
        { email: LEAD, responseStatus },
      ],
    })
    expect(out[1]!.response).toBe(response)
  })

  it('normalises each address and leaves out one that does not normalise', () => {
    expect(
      addresses({
        organizer: { email: OWNER },
        attendees: [
          { email: '  Lead@Prospect.TEST ' },
          { email: 'not-an-address' },
          { email: 'jörg@prospect.test' },
          { displayName: 'No address' },
        ],
      }),
    ).toEqual([OWNER, LEAD])
  })

  it('keeps the first of a repeated address', () => {
    expect(
      participants({
        attendees: [
          { email: OWNER, organizer: true, responseStatus: 'accepted' },
          { email: LEAD, responseStatus: 'declined', displayName: 'First' },
          { email: 'LEAD@prospect.test', responseStatus: 'accepted', displayName: 'Second' },
        ],
      }).slice(1),
    ).toStrictEqual([{ address: LEAD, role: 'attendee', response: 'declined', name: 'First' }])
  })

  it('has exactly one organizer even when two attendees are flagged', () => {
    const out = participants({
      attendees: [
        { email: OWNER, organizer: true },
        { email: LEAD, organizer: true },
      ],
    })
    expect(out.map((p) => p.role)).toEqual(['organizer', 'attendee'])
  })

  it('has the organizer alone when the event has no attendees', () => {
    expect(mapped(meetOnly).participants).toStrictEqual([
      { address: OWNER, role: 'organizer', response: 'accepted', name: null },
    ])
  })

  it('keeps a display name trimmed, cut to 500, empty as null', () => {
    const name = (displayName: string) =>
      participants({
        attendees: [
          { email: OWNER, organizer: true },
          { email: LEAD, displayName },
        ],
      })[1]!.name
    expect(name('  Lee  ')).toBe('Lee')
    expect(name('   ')).toBeNull()
    expect(name('n'.repeat(501))).toBe('n'.repeat(500))
  })

  const crowd = (n: number): GoogleEvent => ({
    ...timed,
    attendees: [
      { email: OWNER, organizer: true },
      ...Array.from({ length: n - 1 }, (_, i) => ({ email: `p${i}@prospect.test` })),
    ],
  })

  it('keeps 200 participants whole', () => {
    expect(mapped(crowd(200)).participants).toHaveLength(200)
  })

  it('skips an event of 201 participants, never cutting its list', () => {
    expect(map(crowd(201))).toEqual({ kind: 'skip', reason: 'too_many_participants' })
  })

  it('counts neither rooms nor repeats towards the 200', () => {
    const event = crowd(200)
    event.attendees!.push({ email: 'room@resource.calendar.google.com', resource: true }, { email: 'p0@prospect.test' })
    expect(mapped(event).participants).toHaveLength(200)
  })
})
