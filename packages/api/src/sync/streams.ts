// [[CHN1013]] D2: the sync streams of a connection. `connection_sync_streams.stream` is free text owned by code: this constant is the one place its
// values are named, so a new stream is a new value here and nothing in the schema. A stream over one of several provider objects would be
// `<kind>:<provider id>` (a second calendar: `calendar:<calendar id>`), decided by the spec that adds it.
export const MAIL_STREAM = 'mail'
export const CALENDAR_STREAM = 'calendar'
export const SYNC_STREAMS = [MAIL_STREAM, CALENDAR_STREAM] as const
export type SyncStream = (typeof SYNC_STREAMS)[number]
