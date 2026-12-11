import { beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { FakeGoogle } from '../../test/google.js'
import { CalendarApiError, HttpCalendarClient, type CalendarFailure } from './client.js'
import { FakeCalendar, GOOGLE_TEXT, type FakeCalendarFailure } from './test/fake-calendar.js'
import { occurrence1, occurrence2, timed } from './test/events.js'

// [[CHN983]] D2, D3, D12, D21: the Google Calendar client against the fake: what it asks, and what each answer becomes.
let google: FakeGoogle
beforeAll(async () => {
  google = await FakeGoogle.create()
})

let calendar: FakeCalendar
let asked: Array<{ method: string; url: URL; authorization: string | null }>
let token: string
beforeEach(async () => {
  calendar = new FakeCalendar(google)
  asked = []
  const refresh = google.issueRefreshToken()
  const res = await calendar.fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refresh,
      client_id: google.clientId,
      client_secret: google.clientSecret,
    }).toString(),
  })
  token = ((await res.json()) as { access_token: string }).access_token
})

const client = () =>
  new HttpCalendarClient({
    accessToken: async () => token,
    fetch: async (input, init) => {
      const req = new Request(input as RequestInfo, init)
      asked.push({ method: req.method, url: new URL(req.url), authorization: req.headers.get('authorization') })
      return calendar.fetch(input, init)
    },
  })

const TIME_MIN = '2026-11-11T10:00:00.000Z'

describe('what the client asks (D2, D3, D12)', () => {
  it('a full sync: a GET of events.list on primary with exactly singleEvents, showDeleted, timeMin and maxResults', async () => {
    calendar.put(timed)
    await client().listEvents({ timeMin: TIME_MIN })
    expect(asked).toHaveLength(1)
    expect(asked[0]!.method).toBe('GET')
    expect(`${asked[0]!.url.origin}${asked[0]!.url.pathname}`).toBe(
      'https://www.googleapis.com/calendar/v3/calendars/primary/events',
    )
    expect(asked[0]!.authorization).toBe(`Bearer ${token}`)
    expect(Object.fromEntries(asked[0]!.url.searchParams)).toEqual({
      singleEvents: 'true',
      showDeleted: 'true',
      timeMin: TIME_MIN,
      maxResults: '250',
    })
  })

  it('an incremental sync: the sync token, never timeMin or timeMax', async () => {
    calendar.put(timed)
    const first = await client().listEvents({ timeMin: TIME_MIN })
    calendar.put(occurrence1)
    const next = await client().listEvents({ syncToken: first.nextSyncToken! })
    expect(Object.fromEntries(asked[1]!.url.searchParams)).toEqual({
      syncToken: first.nextSyncToken,
      singleEvents: 'true',
      showDeleted: 'true',
      maxResults: '250',
    })
    expect(next.items.map((e) => e.id)).toEqual([occurrence1.id])
  })

  it('follows nextPageToken, and nextSyncToken comes from the last page only', async () => {
    calendar.pageSize = 1
    calendar.put(timed, occurrence1, occurrence2)
    const seen: string[] = []
    const tokens: Array<string | null> = []
    let pageToken: string | null = null
    do {
      const page: Awaited<ReturnType<HttpCalendarClient['listEvents']>> = await client().listEvents({
        timeMin: TIME_MIN,
        pageToken,
      })
      seen.push(...page.items.map((e) => e.id))
      tokens.push(page.nextSyncToken)
      pageToken = page.nextPageToken
    } while (pageToken !== null)
    expect(seen).toEqual([timed.id, occurrence1.id, occurrence2.id])
    expect(tokens.slice(0, -1)).toEqual([null, null])
    expect(tokens.at(-1)).toEqual(expect.any(String))
    expect(asked.map((a) => a.url.searchParams.get('pageToken'))).toEqual([null, 'p.1.3', 'p.2.3'])
    for (const a of asked) expect(a.url.searchParams.get('timeMin')).toBe(TIME_MIN)
  })

  it('reads an answer leniently: no items is an empty page, an item without an id is left out', async () => {
    const odd = new HttpCalendarClient({
      accessToken: async () => token,
      fetch: async () => new Response(JSON.stringify({ items: [null, {}, { id: 'a' }] })),
    })
    expect(await odd.listEvents({ timeMin: TIME_MIN })).toEqual({
      items: [{ id: 'a' }],
      nextPageToken: null,
      nextSyncToken: null,
    })
    const none = new HttpCalendarClient({ accessToken: async () => token, fetch: async () => new Response('{}') })
    expect(await none.listEvents({ timeMin: TIME_MIN })).toEqual({
      items: [],
      nextPageToken: null,
      nextSyncToken: null,
    })
  })

  it('the fake refuses and records anything but events.list on primary', async () => {
    for (const [method, url] of [
      ['GET', 'https://www.googleapis.com/calendar/v3/users/me/calendarList'],
      ['GET', 'https://www.googleapis.com/calendar/v3/calendars/other@acme.test/events'],
      ['POST', 'https://www.googleapis.com/calendar/v3/calendars/primary/events'],
      ['POST', 'https://www.googleapis.com/calendar/v3/calendars/primary/events/watch'],
    ] as const)
      await expect(calendar.fetch(url, { method })).rejects.toThrow(/only events.list/)
    expect(calendar.violations).toHaveLength(4)
  })
})

describe('what a refusal becomes (D15)', () => {
  const cases: Array<[string, FakeCalendarFailure, CalendarFailure, number, number | null]> = [
    ['410', 'sync_expired', 'sync_expired', 410, null],
    ['403 missing permission', 'scope_missing', 'scope_missing', 403, null],
    ['403 API not enabled', 'api_disabled', 'api_disabled', 403, null],
    ['429 with Retry-After', { status: 429, retryAfter: '120' }, 'rate_limited', 429, 120],
    ['429 without', { status: 429 }, 'rate_limited', 429, null],
    ['403 rate limit', { status: 403, reason: 'userRateLimitExceeded' }, 'rate_limited', 403, null],
    ['403 usage limit', { status: 403, reason: 'quotaExceeded' }, 'rate_limited', 403, null],
    ['500', { status: 500 }, 'server_error', 500, null],
    ['503 with Retry-After', { status: 503, retryAfter: '7' }, 'server_error', 503, 7],
    ['any other 403', { status: 403, reason: 'forbidden' }, 'request_failed', 403, null],
    ['400', { status: 400, reason: 'invalid' }, 'request_failed', 400, null],
  ]
  it.each(cases)('%s', async (_name, failure, expected, status, retryAfter) => {
    calendar.fail(failure)
    const err = await client()
      .listEvents({ timeMin: TIME_MIN })
      .then(
        () => null,
        (e: unknown) => e,
      )
    expect(err).toBeInstanceOf(CalendarApiError)
    expect(err).toMatchObject({ failure: expected, status, retryAfterSeconds: retryAfter })
    for (const text of Object.values(GOOGLE_TEXT)) expect((err as Error).message).not.toContain(text)
  })

  it.each(['ACCESS_TOKEN_SCOPE_INSUFFICIENT', 'SERVICE_DISABLED'])(
    'reads the newer ErrorInfo reason %s when there is no errors[] list',
    async (reason) => {
      const only = new HttpCalendarClient({
        accessToken: async () => token,
        fetch: async () =>
          new Response(JSON.stringify({ error: { code: 403, details: [{ reason }] } }), { status: 403 }),
      })
      await expect(only.listEvents({ timeMin: TIME_MIN })).rejects.toMatchObject({
        failure: reason === 'SERVICE_DISABLED' ? 'api_disabled' : 'scope_missing',
      })
    },
  )
})
