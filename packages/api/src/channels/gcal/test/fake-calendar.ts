// Test-only ([[CHN983]] D21). A fake Google Calendar behind one injectable `fetch`: `events.list` on the primary calendar, with full and incremental
// syncs, paging, `nextSyncToken` on the last page, and the failures Google answers with. The token endpoint is passed on to `FakeGoogle`, so a refused
// refresh (`invalid_grant`) is `google.revoke(refreshToken)`. Anything else asked of it is recorded in `violations` and fails (D2, D3: Vibase only
// ever lists the primary calendar's events). Web APIs only: a workerd harness may bundle it. Not in the production barrel.
//
// Shapes: `events.list` and its error reference (developers.google.com/workspace/calendar/api/v3/reference/events/list,
// developers.google.com/workspace/calendar/api/guides/errors) and `google.rpc.ErrorInfo`'s `SERVICE_DISABLED` and
// `ACCESS_TOKEN_SCOPE_INSUFFICIENT` (googleapis `google/api/error_reason.proto`).
import { FAKE_GOOGLE_ORIGIN, type FakeGoogle } from '../../../test/google.js'
import type { GoogleEvent } from '../types.js'

export const CALENDAR_ORIGIN = 'https://www.googleapis.com'
export const EVENTS_PATH = '/calendar/v3/calendars/primary/events'

/** What `fail` makes the next `events.list` answer. */
export type FakeCalendarFailure =
  | 'scope_missing'
  | 'api_disabled'
  | 'sync_expired'
  | { status: number; reason?: string; retryAfter?: string }

/** Google's own words, so a test can assert that none of them is stored or logged. */
export const GOOGLE_TEXT = {
  scope_missing: 'Request had insufficient authentication scopes.',
  api_disabled: 'Google Calendar API has not been used in project 123456789012 before or it is disabled.',
  sync_expired: 'Sync token is no longer valid, a full sync is required.',
  rate_limited: 'Rate Limit Exceeded',
  backend: 'Backend Error',
}

const errorBody = (code: number, reason: string, message: string, extra: Record<string, unknown> = {}) => ({
  error: { code, message, errors: [{ domain: 'global', reason, message }], ...extra },
})
const errorInfo = (reason: string) => ({
  status: 'PERMISSION_DENIED',
  details: [
    {
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason,
      domain: 'googleapis.com',
      metadata: { service: 'calendar-json.googleapis.com', consumer: 'projects/123456789012' },
    },
  ],
})

export class FakeCalendar {
  /** The query of every `events.list` served or refused, in order. */
  readonly requests: Array<Record<string, string>> = []
  /** Requests that were not a `GET` of the primary calendar's events (or of the token endpoint). */
  readonly violations: string[] = []
  /** The most events one page holds, whatever `maxResults` asks (Google may return fewer). */
  pageSize = 2500
  /** Changes a page's items as they are served: a calendar edited between two fetches of the same page. */
  intercept: ((items: GoogleEvent[], request: Record<string, string>) => GoogleEvent[]) | null = null
  private readonly changes: Array<{ seq: number; event: GoogleEvent }> = []
  private seq = 0
  private epoch = 1
  private readonly failures: FakeCalendarFailure[] = []

  constructor(private readonly google: FakeGoogle) {}

  /** Adds or replaces events: a full sync lists the latest of each, an incremental sync those put since its token. */
  put(...events: GoogleEvent[]): void {
    for (const event of events) this.changes.push({ seq: ++this.seq, event })
  }
  /** Every sync token given out so far now answers `410`. */
  expireSyncTokens(): void {
    this.epoch++
  }
  /** The next `times` `events.list` requests answer this failure. */
  fail(failure: FakeCalendarFailure, times = 1): void {
    for (let i = 0; i < times; i++) this.failures.push(failure)
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const req = new Request(input as RequestInfo, init)
    const url = new URL(req.url)
    if (
      (url.origin === 'https://oauth2.googleapis.com' || url.origin === FAKE_GOOGLE_ORIGIN) &&
      url.pathname === '/token'
    )
      return this.google.fetch(`${FAKE_GOOGLE_ORIGIN}/token`, {
        method: req.method,
        headers: req.headers,
        body: await req.text(),
      })
    if (req.method !== 'GET' || url.origin !== CALENDAR_ORIGIN || url.pathname !== EVENTS_PATH) {
      this.violations.push(`${req.method} ${url.origin}${url.pathname}`)
      throw new Error(`FakeCalendar: only events.list on primary is served (${req.method} ${url.pathname})`)
    }
    const auth = req.headers.get('authorization') ?? ''
    if (!auth.startsWith('Bearer ') || !this.google.isAccessToken(auth.slice(7)))
      return json(errorBody(401, 'authError', 'Invalid Credentials'), 401)
    return this.list(Object.fromEntries(url.searchParams))
  }

  private list(q: Record<string, string>): Response {
    this.requests.push(q)
    const failure = this.failures.shift()
    if (failure !== undefined) return this.answer(failure)
    const syncToken = q.syncToken
    if (
      syncToken !== undefined &&
      (['timeMin', 'timeMax', 'updatedMin', 'q', 'orderBy', 'iCalUID'].some((name) => name in q) ||
        q.showDeleted === 'false')
    )
      return json(errorBody(400, 'invalid', 'Sync token cannot be used with these parameters.'), 400)
    let since = 0
    if (syncToken !== undefined) {
      const [, epoch, seq] = syncToken.split('.')
      if (Number(epoch) !== this.epoch) return this.answer('sync_expired')
      since = Number(seq)
    }
    const [, offsetText, snapshotText] = q.pageToken?.split('.') ?? []
    const offset = offsetText === undefined ? 0 : Number(offsetText)
    const snapshot = snapshotText === undefined ? this.seq : Number(snapshotText)
    const latest = new Map<string, { seq: number; event: GoogleEvent }>()
    for (const change of this.changes) if (change.seq <= snapshot) latest.set(change.event.id, change)
    const matching = [...latest.values()]
      .filter((c) => (syncToken !== undefined ? c.seq > since : endsAfter(c.event, q.timeMin)))
      .map((c) => c.event)
    const size = Math.min(Number(q.maxResults ?? 250), this.pageSize)
    const items = matching.slice(offset, offset + size)
    const more = offset + size < matching.length
    return json({
      kind: 'calendar#events',
      summary: 'owner@acme.test',
      timeZone: 'Europe/Berlin',
      items: this.intercept ? this.intercept(items, q) : items,
      ...(more
        ? { nextPageToken: `p.${offset + size}.${snapshot}` }
        : { nextSyncToken: `s.${this.epoch}.${snapshot}` }),
    })
  }

  private answer(failure: FakeCalendarFailure): Response {
    if (failure === 'scope_missing')
      return json(
        errorBody(
          403,
          'insufficientPermissions',
          GOOGLE_TEXT.scope_missing,
          errorInfo('ACCESS_TOKEN_SCOPE_INSUFFICIENT'),
        ),
        403,
      )
    if (failure === 'api_disabled')
      return json(errorBody(403, 'accessNotConfigured', GOOGLE_TEXT.api_disabled, errorInfo('SERVICE_DISABLED')), 403)
    if (failure === 'sync_expired') return json(errorBody(410, 'fullSyncRequired', GOOGLE_TEXT.sync_expired), 410)
    const rate = failure.status === 429 || failure.status === 403
    return json(
      errorBody(
        failure.status,
        failure.reason ?? (rate ? 'rateLimitExceeded' : 'backendError'),
        rate ? GOOGLE_TEXT.rate_limited : GOOGLE_TEXT.backend,
      ),
      failure.status,
      failure.retryAfter === undefined ? {} : { 'retry-after': failure.retryAfter },
    )
  }
}

/** `timeMin` is a lower bound on an event's end; a cancelled stub has no times and is listed. */
function endsAfter(event: GoogleEvent, timeMin: string | undefined): boolean {
  const end = event.end?.dateTime ?? event.end?.date
  return timeMin === undefined || end === undefined || Date.parse(end) > Date.parse(timeMin)
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}
