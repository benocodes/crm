// [[CHN983]] D2, D3, D12: the one call Vibase makes of Google Calendar, `events.list` on the primary calendar. Nothing is written to Google
// (developers.google.com/workspace/calendar/api/v3/reference/events/list). An error carries a status and one of Vibase's own words for it: never
// Google's text, the request or the token (D15).
import { retryAfterSeconds } from '../gmail/client.js'
import type { GoogleEvent } from './types.js'

const EVENTS_URL = 'https://www.googleapis.com/calendar/v3/calendars/primary/events'
/** [[CHN983]] D12: Google's default and what Vibase asks of every page. */
const PAGE_SIZE = '250'

/** A full sync names `timeMin`; an incremental one names `syncToken` and may not name a time bound (Google refuses the pair). */
export type CalendarListRequest = ({ timeMin: string } | { syncToken: string }) & { pageToken?: string | null }

/** One page. `nextSyncToken` comes with the last page only, which has no `nextPageToken`. */
export interface CalendarEventsPage {
  items: GoogleEvent[]
  nextPageToken: string | null
  nextSyncToken: string | null
}

export type CalendarFailure =
  /** `410`: the sync token (or page token) is no longer valid; a full sync is needed. */
  | 'sync_expired'
  /** `403`: the grant does not cover the calendar. */
  | 'scope_missing'
  /** `403`: the Google Calendar API is not enabled in the instance's Google Cloud project. */
  | 'api_disabled'
  /** `429`, or the `403` Google sends for a rate or usage limit. */
  | 'rate_limited'
  | 'server_error'
  | 'request_failed'

export class CalendarApiError extends Error {
  override name = 'CalendarApiError'
  constructor(
    readonly status: number,
    readonly failure: CalendarFailure,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(`Google Calendar API error ${status} ${failure}`)
  }
}

const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : [])
const str = (v: unknown): string | null => (typeof v === 'string' && v !== '' ? v : null)

/** A `403`'s reason is in `error.errors[]` (the Calendar error reference's form) and in `error.details[]` (`google.rpc.ErrorInfo`). */
const RATE_REASONS = ['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded']
const SCOPE_REASONS = ['insufficientPermissions', 'ACCESS_TOKEN_SCOPE_INSUFFICIENT']
const DISABLED_REASONS = ['accessNotConfigured', 'SERVICE_DISABLED']

function failureOf(status: number, reasons: readonly string[]): CalendarFailure {
  const has = (set: readonly string[]) => reasons.some((r) => set.includes(r))
  if (status === 410) return 'sync_expired'
  if (status === 429) return 'rate_limited'
  if (status >= 500) return 'server_error'
  if (status !== 403) return 'request_failed'
  if (has(RATE_REASONS)) return 'rate_limited'
  if (has(DISABLED_REASONS)) return 'api_disabled'
  if (has(SCOPE_REASONS)) return 'scope_missing'
  return 'request_failed'
}

async function apiError(res: Response): Promise<CalendarApiError> {
  let reasons: string[] = []
  try {
    const error = obj(obj(await res.json()).error)
    reasons = [...arr(error.errors), ...arr(error.details)].flatMap((x) => str(obj(x).reason) ?? [])
  } catch {
    // not JSON: the status alone decides
  }
  return new CalendarApiError(
    res.status,
    failureOf(res.status, reasons),
    retryAfterSeconds(res.headers.get('retry-after')),
  )
}

export class HttpCalendarClient {
  private readonly accessToken: () => Promise<string>
  private readonly doFetch: typeof fetch

  constructor(options: { accessToken: () => Promise<string>; fetch?: typeof fetch }) {
    this.accessToken = options.accessToken
    this.doFetch = options.fetch ?? ((input, init) => fetch(input, init))
  }

  async listEvents(request: CalendarListRequest): Promise<CalendarEventsPage> {
    const { pageToken, ...from } = request
    const query = new URLSearchParams({ singleEvents: 'true', showDeleted: 'true', maxResults: PAGE_SIZE, ...from })
    if (pageToken) query.set('pageToken', pageToken)
    const res = await this.doFetch(`${EVENTS_URL}?${query}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${await this.accessToken()}` },
    })
    if (!res.ok) throw await apiError(res)
    let body: Record<string, unknown>
    try {
      body = obj(await res.json())
    } catch {
      // A parse error would quote the body.
      throw new CalendarApiError(res.status, 'request_failed')
    }
    return {
      items: arr(body.items).filter((item): item is GoogleEvent => str(obj(item).id) !== null),
      nextPageToken: str(body.nextPageToken),
      nextSyncToken: str(body.nextSyncToken),
    }
  }
}
