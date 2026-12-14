// [[CHN983]] D6, D12, D14, D15: what one Workflow step of the calendar run does: fetch a page of what changed, capture as much of it as the step's call
// budget allows, and move the cursor when the page is done. A plain async function returning plain data; `workflow-run.ts` strings the steps together.
//
// The cursor (the calendar row of `connection_sync_streams`):
//  - `cursor`: Google's, from the last page of the last sync that finished.
//  - `page_token`: a sync stopped between pages, as JSON `{ page, time_min?, digest? }`. With `time_min` it is a full sync, which resumes with the same
//    `time_min` and finishes under the settings `digest` it began with; without, an incremental one from the `cursor`.
//  - `full_sync_at` and `settings_digest`: written when a full sync finishes.
import type { GmailConfig } from '../../connections/config.js'
import { GoogleRefreshError } from '../../connections/google.js'
import { backoffSeconds } from '../../sync/workflow-run.js'
import type { BudgetView } from '../../webhooks/budget.js'
import { markConnectionStatus, type GmailSyncDeps } from '../gmail/sync.js'
import { gmailAccessToken } from '../gmail/token.js'
import type { AdmissionSettings } from './admission.js'
import { captureCalendarPage } from './capture.js'
import { CalendarApiError, HttpCalendarClient, type CalendarEventsPage, type CalendarFailure } from './client.js'
import {
  loadCalendarConnection,
  recordCalendarError,
  renewCalendarLease,
  storeCalendarCursor,
  type CalendarConnection,
} from './state.js'
import type { GoogleEvent } from './types.js'

export type CalendarSyncDeps = Pick<
  GmailSyncDeps,
  'binding' | 'credentials' | 'organizationId' | 'clock' | 'newId' | 'randomBytes' | 'endpoints' | 'fetch'
> & { config: Pick<GmailConfig, 'clientId' | 'clientSecret' | 'credentialsKey' | 'keyVersion'> }

const DAY_MS = 86_400_000
/** [[CHN983]] D12: how far back a full sync reads, how often one runs, and how far ahead an event may start to be admitted. */
const BACK_MS = 30 * DAY_MS
const FULL_SYNC_EVERY_MS = DAY_MS
const AHEAD_MS = 365 * DAY_MS
/** How often a page may come back different from one step to the next before the run gives up on it. */
const MAX_PAGE_RESTARTS = 2
/**
 * What a step keeps in hand beyond the event it is about to write (985.2): the reads the composition makes before the budget starts counting, the write
 * that ends the step, and a unit run again on drift.
 */
export const CALENDAR_STEP_RESERVE = 10

/** One `events.list` request of a sync, as plain data: the steps of a page repeat it exactly. */
export type PageRequest = { pageToken: string | null } & (
  | { kind: 'full'; timeMin: string; digest: string }
  | { kind: 'incremental'; syncToken: string }
)

/** Where the next step of an unfinished page starts. */
export interface PageContinuation {
  request: PageRequest
  offset: number
  /** The ids the page listed: a re-fetch that lists others starts the page over. */
  fingerprint: string
  restarts: number
}

export interface StepCounts {
  taken: number
  updated: number
  unchanged: number
  failed: number
}

export type CalendarErrorCode =
  | 'invalid_grant'
  | 'calendar_scope_missing'
  | 'calendar_api_disabled'
  | 'calendar_rate_limited'
  | 'calendar_server_error'
  | 'calendar_request_failed'
  | 'calendar_sync_expired'
  | 'calendar_page_changed'

const CODES: Record<CalendarFailure, CalendarErrorCode> = {
  scope_missing: 'calendar_scope_missing',
  api_disabled: 'calendar_api_disabled',
  rate_limited: 'calendar_rate_limited',
  server_error: 'calendar_server_error',
  request_failed: 'calendar_request_failed',
  sync_expired: 'calendar_sync_expired',
}

export type CalendarStepResult =
  | { outcome: 'partial'; next: PageContinuation; counts: StepCounts }
  | { outcome: 'page'; more: boolean; counts: StepCounts }
  /** `410`: the cursor was dropped; the next step starts a full sync. */
  | { outcome: 'expired' }
  | { outcome: 'failed'; code: CalendarErrorCode; wait_seconds: number }
  | { outcome: 'reauth' }
  | { outcome: 'inactive' }
  | { outcome: 'lease_lost' }

/** [[CHN983]] D6: the three settings a full sync ran under. */
const settingsDigest = (s: AdmissionSettings): string =>
  `private=${+s.capture_private_events},internal=${+s.capture_internal_events},without_contact=${+s.capture_events_without_contact}`

interface SavedPage {
  page: string
  time_min?: string
  digest?: string
}

/**
 * What to ask next ([[CHN983]] D12): the rest of a full sync under way, unless the settings changed since it began; else a new full sync when there is
 * no sync token, the settings changed or a day has passed since the last one; else what changed since the token.
 */
function nextRequest(c: CalendarConnection, now: number): PageRequest {
  const digest = settingsDigest(c.settings)
  const saved = c.pageToken === null ? null : (JSON.parse(c.pageToken) as SavedPage)
  const fresh: PageRequest = { kind: 'full', timeMin: new Date(now - BACK_MS).toISOString(), digest, pageToken: null }
  if (saved?.time_min !== undefined)
    return saved.digest === digest ? { kind: 'full', timeMin: saved.time_min, digest, pageToken: saved.page } : fresh
  const due = c.fullSyncAt === null || now - Date.parse(c.fullSyncAt) >= FULL_SYNC_EVERY_MS
  if (c.syncToken === null || c.settingsDigest !== digest || due) return fresh
  return { kind: 'incremental', syncToken: c.syncToken, pageToken: saved?.page ?? null }
}

async function fingerprintOf(items: readonly GoogleEvent[]): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(items.map((e) => e.id).join('\n')))
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * One step: renew the lease (a run that lost it writes nothing), fetch the page, capture from where the last step stopped, and either hand on where to
 * continue or move the cursor. `budget` is the step's own; `expiredBefore` is whether this run already saw a `410`.
 */
export async function calendarSyncStep(
  deps: CalendarSyncDeps,
  budget: BudgetView | undefined,
  run: { connectionId: string; runId: string; from: PageContinuation | null; expiredBefore: boolean },
): Promise<CalendarStepResult> {
  const { connectionId, runId, from } = run
  if (!(await renewCalendarLease(deps, connectionId, runId))) return { outcome: 'lease_lost' }
  const connection = await loadCalendarConnection(deps, connectionId)
  if (!connection?.eligible) return { outcome: 'inactive' }
  const now = deps.clock().getTime()
  const request = from?.request ?? nextRequest(connection, now)

  const failed = async (code: CalendarErrorCode, waitSeconds = 0): Promise<CalendarStepResult> =>
    (await recordCalendarError(deps, connectionId, runId, code, waitSeconds))
      ? { outcome: 'failed', code, wait_seconds: waitSeconds }
      : { outcome: 'lease_lost' }

  const client = new HttpCalendarClient({
    accessToken: gmailAccessToken({
      credentials: deps.credentials,
      connectionId,
      ownerId: connection.ownerId,
      ...deps.config,
      ...(deps.endpoints ? { endpoints: deps.endpoints } : {}),
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      clock: deps.clock,
      newId: deps.newId,
      randomBytes: deps.randomBytes,
    }),
    ...(deps.fetch ? { fetch: deps.fetch } : {}),
  })
  let page: CalendarEventsPage
  try {
    page = await client.listEvents({
      ...(request.kind === 'full' ? { timeMin: request.timeMin } : { syncToken: request.syncToken }),
      pageToken: request.pageToken,
    })
  } catch (err) {
    if (err instanceof GoogleRefreshError && err.code === 'invalid_grant') {
      // The calendar's record first: the status change ends the connection's eligibility, so a step retried after it would not come back here.
      if (!(await recordCalendarError(deps, connectionId, runId, 'invalid_grant'))) return { outcome: 'lease_lost' }
      await markConnectionStatus(deps, connectionId, connection.ownerId, 'reauth_required', 'invalid_grant', {
        onMailState: false,
      })
      return { outcome: 'reauth' }
    }
    if (!(err instanceof CalendarApiError)) throw err
    if (err.failure === 'sync_expired' && !run.expiredBefore)
      return (await storeCalendarCursor(deps, connectionId, runId, { cursor: null, page_token: null }))
        ? { outcome: 'expired' }
        : { outcome: 'lease_lost' }
    // [[CHN983]] D15: a throttle or Google's own failure is waited out as the mail run does; a refusal is not.
    const wait = err.failure === 'rate_limited' || err.failure === 'server_error'
    return failed(CODES[err.failure], wait ? backoffSeconds(1, err.retryAfterSeconds) : 0)
  }

  const fingerprint = await fingerprintOf(page.items)
  const changed = from !== null && from.fingerprint !== fingerprint
  const restarts = (from?.restarts ?? 0) + (changed ? 1 : 0)
  if (restarts > MAX_PAGE_RESTARTS) return failed('calendar_page_changed')
  const result = await captureCalendarPage(deps, connectionId, page.items, {
    from: changed ? 0 : (from?.offset ?? 0),
    startsBefore: new Date(now + AHEAD_MS).toISOString(),
    ...(budget ? { fits: (calls: number) => budget.remaining() >= calls + CALENDAR_STEP_RESERVE } : {}),
  })
  if (result.outcome === 'inactive') return { outcome: 'inactive' }
  const { taken, updated, unchanged, failed: lost } = result
  const counts = { taken, updated, unchanged, failed: lost }
  if (result.stopped_at !== undefined)
    return { outcome: 'partial', next: { request, offset: result.stopped_at, fingerprint, restarts }, counts }

  const more = page.nextPageToken !== null
  const stored = await storeCalendarCursor(
    deps,
    connectionId,
    runId,
    more
      ? {
          page_token: JSON.stringify({
            page: page.nextPageToken,
            ...(request.kind === 'full' ? { time_min: request.timeMin, digest: request.digest } : {}),
          }),
        }
      : {
          cursor: page.nextSyncToken,
          page_token: null,
          ...(request.kind === 'full'
            ? { full_sync_at: deps.clock().toISOString(), settings_digest: request.digest }
            : {}),
        },
  )
  return stored ? { outcome: 'page', more, counts } : { outcome: 'lease_lost' }
}
