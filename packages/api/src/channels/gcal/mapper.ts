// [[CHN983]] D8, D9: one Google Calendar event to [[CORE980]] D16's sync input and the people on it. Pure.
import { cutText } from '../../identity/resolve.js'
import { normalizeIdentityValue } from '../../identity/normalize.js'
import {
  ATTENDEES_MAX,
  EXTERNAL_ID_MAX,
  ICAL_UID_MAX,
  LOCATION_MAX,
  NAME_MAX,
  TITLE_MAX,
  storedInstant,
  type CalendarSyncInput,
} from '../../resources/calendar-events.js'
import type { GoogleEvent, GoogleEventAttendee, GoogleEventTime } from './types.js'

/** Someone on the event, by normalised address; the capture turns the address into an identity. */
export interface CalendarParticipant {
  address: string
  role: 'organizer' | 'attendee'
  response: 'needs_action' | 'accepted' | 'declined' | 'tentative'
  name: string | null
}

export type MappedEvent =
  | {
      kind: 'event'
      /** The sync input without its attendees, which need identity ids. */
      fields: Omit<CalendarSyncInput, 'attendees'>
      participants: CalendarParticipant[]
      /** Google's `visibility`, for the admission rules. */
      visibility?: string
    }
  /** An event that cannot be stored whole is left out, never cut. */
  | { kind: 'skip'; reason: 'id_too_long' | 'no_times' | 'too_many_participants' }

const RESPONSES: Record<string, CalendarParticipant['response']> = {
  needsAction: 'needs_action',
  accepted: 'accepted',
  declined: 'declined',
  tentative: 'tentative',
}

/** The address as identities store it, or null when it does not normalise. */
function addressOf(email: string | undefined): string | null {
  if (!email) return null
  try {
    return normalizeIdentityValue('email', email)
  } catch {
    return null
  }
}

/** A date is midnight UTC ([[CORE980]] D3: Google's `end.date` is already the day after the last). */
function instantOf(time: GoogleEventTime | undefined, allDay: boolean): string | null {
  if (allDay) return time?.date ? storedInstant(`${time.date}T00:00:00.000Z`) : null
  return time?.dateTime ? storedInstant(time.dateTime) : null
}

/**
 * The organizer first, then the other attendees in Google's order; rooms and resources are not people. The organizer is the attendee marked so, else
 * whoever `event.organizer` names: their attendee entry when there is one, else themselves, accepted. The same address twice keeps its first.
 */
function participantsOf(event: GoogleEvent): CalendarParticipant[] {
  const attendees = event.attendees ?? []
  const named = addressOf(event.organizer?.email)
  const organizer: GoogleEventAttendee | undefined =
    attendees.find((a) => a.organizer === true) ??
    (named === null ? undefined : attendees.find((a) => addressOf(a.email) === named)) ??
    (event.organizer === undefined ? undefined : { ...event.organizer, responseStatus: 'accepted' })
  const people = new Map<string, CalendarParticipant>()
  const add = (a: GoogleEventAttendee, role: CalendarParticipant['role']) => {
    const address = addressOf(a.email)
    if (a.resource === true || address === null || people.has(address)) return
    people.set(address, {
      address,
      role,
      response: RESPONSES[a.responseStatus ?? ''] ?? 'needs_action',
      name: cutText(a.displayName, NAME_MAX) ?? null,
    })
  }
  if (organizer) add(organizer, 'organizer')
  for (const a of attendees) if (a !== organizer) add(a, 'attendee')
  return [...people.values()]
}

export function mapGoogleEvent(event: GoogleEvent, connectionId: string): MappedEvent {
  if (event.id.length > EXTERNAL_ID_MAX) return { kind: 'skip', reason: 'id_too_long' }
  const allDay = event.start?.date !== undefined
  const start = instantOf(event.start, allDay)
  const end = instantOf(event.end, allDay)
  if (start === null || end === null) return { kind: 'skip', reason: 'no_times' }
  const participants = participantsOf(event)
  if (participants.length > ATTENDEES_MAX) return { kind: 'skip', reason: 'too_many_participants' }
  // Every occurrence of a series carries the series' UID, and the sync would fold them all into one event (983.23).
  const uid = event.recurringEventId === undefined ? event.iCalUID : undefined
  const booked = event.created === undefined ? null : storedInstant(event.created)
  return {
    kind: 'event',
    fields: {
      connection_id: connectionId,
      external_id: event.id,
      ...(uid && uid.length <= ICAL_UID_MAX ? { ical_uid: uid } : {}),
      title: cutText(event.summary, TITLE_MAX) ?? null,
      start_at: start,
      end_at: end,
      all_day: allDay,
      status: event.status === 'tentative' || event.status === 'cancelled' ? event.status : 'confirmed',
      location: cutText(event.location, LOCATION_MAX) ?? cutText(event.hangoutLink, LOCATION_MAX) ?? null,
      ...(booked === null ? {} : { booked_at: booked }),
    },
    participants,
    visibility: event.visibility,
  }
}
