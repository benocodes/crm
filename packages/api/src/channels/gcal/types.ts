// [[CHN983]]: the fields of Google Calendar's `Event` resource that Vibase reads, as `events.list` returns them
// (developers.google.com/workspace/calendar/api/v3/reference/events). Only `id` is guaranteed on a cancelled event of a sync.

/** `date` for an all-day event (`end.date` is exclusive), else `dateTime` (RFC 3339 with an offset). */
export interface GoogleEventTime {
  date?: string
  dateTime?: string
  timeZone?: string
}

export interface GooglePerson {
  email?: string
  displayName?: string
  self?: boolean
}

export interface GoogleEventAttendee extends GooglePerson {
  organizer?: boolean
  /** A room or a piece of equipment. */
  resource?: boolean
  optional?: boolean
  /** `needsAction`, `declined`, `tentative` or `accepted`. */
  responseStatus?: string
}

export interface GoogleEvent {
  kind?: string
  etag?: string
  id: string
  /** `confirmed` (the default), `tentative` or `cancelled`. */
  status?: string
  htmlLink?: string
  created?: string
  updated?: string
  eventType?: string
  summary?: string
  location?: string
  /** `default`, `public`, `private` or `confidential`. */
  visibility?: string
  iCalUID?: string
  creator?: GooglePerson
  organizer?: GooglePerson
  start?: GoogleEventTime
  end?: GoogleEventTime
  /** On an occurrence of a recurring series: the series' id. */
  recurringEventId?: string
  originalStartTime?: GoogleEventTime
  hangoutLink?: string
  attendees?: GoogleEventAttendee[]
}
