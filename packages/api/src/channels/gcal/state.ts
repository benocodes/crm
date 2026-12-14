// [[CHN983]] D13, D14, [[CHN1013]] D8: the calendar run's row of `connection_sync_streams` (`stream = 'calendar'`): its lease, cursor and last error. Machinery, not a
// resource: its writes emit no event (invariant 5). The lease is the shared one (`sync/lease.ts`); every write but the claim is guarded by the run that holds it.
import { defineOperation, execute, readMaybe, unit } from '@vibase/storage'
import { CALENDAR_EVENTS_READONLY } from '../../connections/google.js'
import { claimLease, extendLease, LEASE_MS, releaseLease, writeUnderLease, type LeaseDeps } from '../../sync/lease.js'
import { CALENDAR_STREAM } from '../../sync/streams.js'
import type { AdmissionSettings } from './admission.js'

/** What a step reads before it acts: the connection, and its calendar cursor if it has a row. */
export interface CalendarConnection {
  ownerId: string
  /** Live, active, Google, and the calendar permission granted ([[CHN983]] D1). */
  eligible: boolean
  settings: AdmissionSettings
  syncToken: string | null
  pageToken: string | null
  fullSyncAt: string | null
  settingsDigest: string | null
}

const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v))
const flag = (v: unknown): boolean => v === true || v === 1

export async function loadCalendarConnection(d: LeaseDeps, connectionId: string): Promise<CalendarConnection | null> {
  const op = defineOperation<CalendarConnection | null>({
    name: 'gcal.sync_state',
    mutates: false,
    reads: (qc) => ({
      connection: readMaybe(
        qc.db
          .selectFrom('connections')
          .leftJoin('connection_sync_streams', (join) =>
            join
              .onRef('connection_sync_streams.connection_id', '=', 'connections.id')
              .on('connection_sync_streams.stream', '=', CALENDAR_STREAM),
          )
          .select([
            'connections.owner_id',
            'connections.provider',
            'connections.status',
            'connections.deleted_at',
            'connections.granted_scopes',
            'connections.capture_private_events',
            'connections.capture_internal_events',
            'connections.capture_events_without_contact',
            'connection_sync_streams.cursor',
            'connection_sync_streams.page_token',
            'connection_sync_streams.full_sync_at',
            'connection_sync_streams.settings_digest',
          ])
          .where('connections.id', '=', connectionId),
      ),
    }),
    build: (found) =>
      unit({
        steps: [],
        events: [],
        decode: () => {
          const r = found.maybe('connection')
          if (!r) return null
          const scopes = (
            typeof r.granted_scopes === 'string' ? JSON.parse(r.granted_scopes) : r.granted_scopes
          ) as string[]
          return {
            ownerId: String(r.owner_id),
            eligible:
              r.provider === 'google' &&
              r.status === 'active' &&
              text(r.deleted_at) === null &&
              scopes.includes(CALENDAR_EVENTS_READONLY),
            settings: {
              capture_private_events: flag(r.capture_private_events),
              capture_internal_events: flag(r.capture_internal_events),
              capture_events_without_contact: flag(r.capture_events_without_contact),
            },
            syncToken: text(r.cursor),
            pageToken: text(r.page_token),
            fullSyncAt: text(r.full_sync_at),
            settingsDigest: text(r.settings_digest),
          }
        },
      }),
  })
  return (await execute(d.binding, { kind: 'internal', organizationId: d.organizationId }, op)).value
}

const iso = (ms: number): string => new Date(ms).toISOString()

// The calendar run's lease on its stream's row, through the shared primitives ([[CHN1013]] D7, D8): only the stream and each write's patch are its own.
const patchOf = (
  d: LeaseDeps,
  name: string,
  connectionId: string,
  runId: string,
  patch: Parameters<typeof writeUnderLease>[5],
) => writeUnderLease(d, name, connectionId, CALENDAR_STREAM, runId, patch)

/** Takes the calendar lease (creating the row on the connection's first run); false when another run holds it. */
export const claimCalendarLease = (
  d: LeaseDeps,
  connectionId: string,
  ownerId: string,
  runId: string,
): Promise<boolean> => claimLease(d, connectionId, CALENDAR_STREAM, ownerId, runId)

export const renewCalendarLease = (d: LeaseDeps, connectionId: string, runId: string): Promise<boolean> =>
  extendLease(d, connectionId, CALENDAR_STREAM, runId)

/** Moves the cursor (or drops it, after a `410`). */
export const storeCalendarCursor = (
  d: LeaseDeps,
  connectionId: string,
  runId: string,
  cursor: { cursor?: string | null; page_token?: string | null; full_sync_at?: string; settings_digest?: string },
): Promise<boolean> => patchOf(d, 'gcal.store_cursor', connectionId, runId, cursor)

/** Records why a run failed, keeping the lease past the wait the run is about to sleep through. */
export const recordCalendarError = (
  d: LeaseDeps,
  connectionId: string,
  runId: string,
  code: string,
  waitSeconds = 0,
): Promise<boolean> => {
  const now = d.clock().getTime()
  return patchOf(d, 'gcal.record_error', connectionId, runId, {
    last_error_code: code,
    last_error_at: iso(now),
    lease_until: iso(now + waitSeconds * 1000 + LEASE_MS),
  })
}

/** Gives the lease back. A run that succeeded stamps `last_success_at` and clears the last error. */
export const releaseCalendarLease = (
  d: LeaseDeps,
  connectionId: string,
  runId: string,
  succeeded: boolean,
): Promise<void> => releaseLease(d, connectionId, CALENDAR_STREAM, runId, succeeded)
