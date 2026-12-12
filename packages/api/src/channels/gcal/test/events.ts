// Test-only ([[CHN983]] D21). Google Calendar `Event` resources as `events.list` returns them, shaped from Google's reference
// (developers.google.com/workspace/calendar/api/v3/reference/events). The fake calendar of [[CHN985]] serves the same objects.
// The dates are literal on purpose: the mapping is a pure function of them, and nothing measures them against the real clock.
import type { GoogleEvent } from '../types.js'

/** The connected mailbox of the fixtures: the owner of the calendar. */
export const OWNER = 'owner@acme.test'
export const LEAD = 'lead@prospect.test'
export const TEAMMATE = 'sam@acme.test'

const common = (id: string): Pick<GoogleEvent, 'kind' | 'etag' | 'id' | 'htmlLink' | 'updated' | 'eventType'> => ({
  kind: 'calendar#event',
  etag: '"3400000000000000"',
  id,
  htmlLink: `https://www.google.com/calendar/event?eid=${id}`,
  updated: '2026-12-11T09:30:00.000Z',
  eventType: 'default',
})

/** A timed meeting a lead booked: a UTC offset, a location, the owner as organizer and the lead as attendee. */
export const timed: GoogleEvent = {
  ...common('4k1c2v9q7r8s5t6u3d0e1f2g3h'),
  status: 'confirmed',
  created: '2026-12-11T09:02:11.000Z',
  summary: 'Intro call',
  location: 'https://zoom.test/j/123456',
  iCalUID: '4k1c2v9q7r8s5t6u3d0e1f2g3h@google.com',
  creator: { email: OWNER, self: true },
  organizer: { email: OWNER, displayName: 'Olive Owner', self: true },
  start: { dateTime: '2026-12-15T11:00:00+01:00', timeZone: 'Europe/Berlin' },
  end: { dateTime: '2026-12-15T11:30:00+01:00', timeZone: 'Europe/Berlin' },
  attendees: [
    { email: OWNER, displayName: 'Olive Owner', organizer: true, self: true, responseStatus: 'accepted' },
    { email: LEAD, displayName: 'Lee Lead', responseStatus: 'needsAction' },
  ],
}

/** A two-day all-day event: `end.date` is exclusive. */
export const allDay: GoogleEvent = {
  ...common('6a7b8c9d0e1f2g3h4i5j6k7l8m'),
  status: 'confirmed',
  created: '2026-12-01T08:00:00.000Z',
  summary: 'Onsite at Prospect',
  iCalUID: '6a7b8c9d0e1f2g3h4i5j6k7l8m@google.com',
  organizer: { email: OWNER, self: true },
  start: { date: '2026-12-21' },
  end: { date: '2026-12-23' },
  attendees: [
    { email: OWNER, organizer: true, self: true, responseStatus: 'accepted' },
    { email: LEAD, responseStatus: 'accepted' },
  ],
}

/** One occurrence of a weekly series (`singleEvents=true`): its own id, the series' id and the series' `iCalUID`. */
const occurrence = (day: string): GoogleEvent => ({
  ...common(`series00weekly0sync_${day.replaceAll('-', '')}T090000Z`),
  status: 'confirmed',
  created: '2026-11-02T10:00:00.000Z',
  summary: 'Weekly sync',
  iCalUID: 'series00weekly0sync@google.com',
  recurringEventId: 'series00weekly0sync',
  originalStartTime: { dateTime: `${day}T09:00:00Z`, timeZone: 'UTC' },
  organizer: { email: LEAD, displayName: 'Lee Lead' },
  start: { dateTime: `${day}T09:00:00Z`, timeZone: 'UTC' },
  end: { dateTime: `${day}T09:45:00Z`, timeZone: 'UTC' },
  attendees: [
    { email: LEAD, displayName: 'Lee Lead', organizer: true, responseStatus: 'accepted' },
    { email: OWNER, self: true, responseStatus: 'tentative' },
  ],
})
export const occurrence1: GoogleEvent = occurrence('2026-12-14')
export const occurrence2: GoogleEvent = occurrence('2026-12-21')

/** A deleted event in an incremental sync: only the id is guaranteed. */
export const deletedStub: GoogleEvent = {
  kind: 'calendar#event',
  etag: '"3400000000000002"',
  id: timed.id,
  status: 'cancelled',
}

/** A cancelled occurrence of a series: id, `recurringEventId` and `originalStartTime`, no times. */
export const cancelledOccurrence: GoogleEvent = {
  kind: 'calendar#event',
  etag: '"3400000000000004"',
  id: occurrence2.id,
  status: 'cancelled',
  recurringEventId: 'series00weekly0sync',
  originalStartTime: { dateTime: '2026-12-21T09:00:00Z', timeZone: 'UTC' },
}

/** Marked private on the calendar. */
export const privateEvent: GoogleEvent = {
  ...common('7p8r9i0v1a2t3e4e5v6e7n8t90'),
  status: 'confirmed',
  visibility: 'private',
  created: '2026-12-09T14:00:00.000Z',
  summary: 'Contract talk',
  iCalUID: '7p8r9i0v1a2t3e4e5v6e7n8t90@google.com',
  organizer: { email: OWNER, self: true },
  start: { dateTime: '2026-12-16T15:00:00Z' },
  end: { dateTime: '2026-12-16T16:00:00Z' },
  attendees: [
    { email: OWNER, organizer: true, self: true, responseStatus: 'accepted' },
    { email: LEAD, responseStatus: 'accepted' },
  ],
}

/** A teammate and a booked room: the room is an attendee with `resource: true`, on a resource calendar domain. */
export const withRoom: GoogleEvent = {
  ...common('8r9o0o1m2e3v4e5n6t7a8b9c0d'),
  status: 'confirmed',
  created: '2026-12-08T10:00:00.000Z',
  summary: 'Planning',
  location: 'HQ-2-Boardroom (8)',
  iCalUID: '8r9o0o1m2e3v4e5n6t7a8b9c0d@google.com',
  organizer: { email: OWNER, self: true },
  start: { dateTime: '2026-12-17T10:00:00Z' },
  end: { dateTime: '2026-12-17T11:00:00Z' },
  attendees: [
    { email: OWNER, organizer: true, self: true, responseStatus: 'accepted' },
    { email: TEAMMATE, displayName: 'Sam', responseStatus: 'declined' },
    {
      email: 'acme.test_3837@resource.calendar.google.com',
      displayName: 'HQ-2-Boardroom (8)',
      resource: true,
      responseStatus: 'accepted',
    },
  ],
}

/** The organizer is not among the attendees (an invitation from a calendar the organizer does not attend with). */
export const organizerAbsent: GoogleEvent = {
  ...common('9o0r1g2a3n4i5z6e7r8a9b0s1e'),
  status: 'tentative',
  created: '2026-12-10T12:00:00.000Z',
  summary: 'Demo',
  iCalUID: '9o0r1g2a3n4i5z6e7r8a9b0s1e@google.com',
  organizer: { email: 'host@partner.test', displayName: 'Hana Host' },
  start: { dateTime: '2026-12-18T09:00:00-05:00', timeZone: 'America/New_York' },
  end: { dateTime: '2026-12-18T09:30:00-05:00', timeZone: 'America/New_York' },
  attendees: [{ email: OWNER, self: true, responseStatus: 'needsAction' }],
}

/** A Google Meet link and no location, and no attendees at all. */
export const meetOnly: GoogleEvent = {
  ...common('0m1e2e3t4o5n6l7y8e9v0e1n2t'),
  status: 'confirmed',
  created: '2026-12-10T13:00:00.000Z',
  summary: 'Focus call',
  hangoutLink: 'https://meet.google.com/abc-defg-hij',
  iCalUID: '0m1e2e3t4o5n6l7y8e9v0e1n2t@google.com',
  organizer: { email: OWNER, self: true },
  start: { dateTime: '2026-12-19T09:00:00Z' },
  end: { dateTime: '2026-12-19T09:30:00Z' },
}
