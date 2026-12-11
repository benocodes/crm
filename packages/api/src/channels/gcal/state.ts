// [[CHN983]] D13, D14: `calendar_sync_state`, one row per connection: the calendar run's lease, cursor and last error. Machinery, not a resource: its
// writes emit no event (invariant 5). The lease works as the mail run's (`sync/lease.ts`): every write is one unit of conditional writes plus a
// `result` select of the row as the same batch left it, and every write but the claim is guarded by the run that holds the lease.
import { sql, type SqlBool } from 'kysely'
import { defineOperation, execute, readMaybe, step, unit, type QueryContext, type Step } from '@vibase/storage'
import { CALENDAR_EVENTS_READONLY } from '../../connections/google.js'
import { LEASE_MS, type LeaseDeps } from '../../sync/lease.js'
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
          .leftJoin('calendar_sync_state', 'calendar_sync_state.connection_id', 'connections.id')
          .select([
            'connections.owner_id',
            'connections.provider',
            'connections.status',
            'connections.deleted_at',
            'connections.granted_scopes',
            'connections.capture_private_events',
            'connections.capture_internal_events',
            'connections.capture_events_without_contact',
            'calendar_sync_state.sync_token',
            'calendar_sync_state.page_token',
            'calendar_sync_state.full_sync_at',
            'calendar_sync_state.settings_digest',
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
            syncToken: text(r.sync_token),
            pageToken: text(r.page_token),
            fullSyncAt: text(r.full_sync_at),
            settingsDigest: text(r.settings_digest),
          }
        },
      }),
  })
  return (await execute(d.binding, { kind: 'internal', organizationId: d.organizationId }, op)).value
}

/** Runs the writes and answers who holds the lease after them. */
async function stateUnit(
  d: LeaseDeps,
  name: string,
  connectionId: string,
  writes: (qc: QueryContext) => Step[],
): Promise<string | null> {
  const op = defineOperation<string | null>({
    name,
    mutates: true,
    reads: () => ({}),
    build: (_found, qc) =>
      unit({
        steps: [
          ...writes(qc),
          step(
            qc.db
              .selectFrom('calendar_sync_state')
              .select('calendar_sync_state.run_id')
              .where('calendar_sync_state.connection_id', '=', connectionId),
            'result',
          ),
        ],
        events: [],
        decode: (rows) => text(rows[0]?.run_id),
      }),
  })
  return (await execute(d.binding, { kind: 'internal', organizationId: d.organizationId }, op)).value
}

const iso = (ms: number): string => new Date(ms).toISOString()

interface Patch {
  sync_token?: string | null
  page_token?: string | null
  full_sync_at?: string
  settings_digest?: string
  lease_until?: string | null
  run_id?: null
  last_success_at?: string
  last_error_code?: string | null
  last_error_at?: string | null
}
const held = (qc: QueryContext, connectionId: string, runId: string, patch: Patch): Step =>
  step(
    qc.db
      .updateTable('calendar_sync_state')
      .set(patch)
      .where('connection_id', '=', connectionId)
      .where('run_id', '=', runId),
  )

/**
 * Takes the lease when it is free, expired, or already this run's (a claim step retried after its unit committed takes its own lease back), creating
 * the row on the connection's first run. False when another run holds an unexpired lease; nothing is written then.
 */
export async function claimCalendarLease(
  d: LeaseDeps,
  connectionId: string,
  ownerId: string,
  runId: string,
): Promise<boolean> {
  const now = d.clock().getTime()
  const holder = await stateUnit(d, 'gcal.claim_lease', connectionId, (qc) => [
    step(
      qc.db
        .insertInto('calendar_sync_state')
        .values({ connection_id: connectionId, created_by: ownerId, created_at: iso(now) })
        .onConflict((oc) => oc.column('connection_id').doNothing()),
    ),
    step(
      qc.db
        .updateTable('calendar_sync_state')
        .set({ lease_until: iso(now + LEASE_MS), run_id: runId, last_started_at: iso(now) })
        .where('connection_id', '=', connectionId)
        .where(sql<SqlBool>`("lease_until" is null or "lease_until" < ${iso(now)} or "run_id" = ${runId})`),
    ),
  ])
  return holder === runId
}

/** Writes `patch` for the run that holds the lease; false (and nothing written) when the lease is no longer this run's. */
async function underLease(d: LeaseDeps, name: string, connectionId: string, runId: string, patch: Patch) {
  return (await stateUnit(d, name, connectionId, (qc) => [held(qc, connectionId, runId, patch)])) === runId
}

export const renewCalendarLease = (d: LeaseDeps, connectionId: string, runId: string): Promise<boolean> =>
  underLease(d, 'gcal.renew_lease', connectionId, runId, { lease_until: iso(d.clock().getTime() + LEASE_MS) })

/** Moves the cursor (or drops it, after a `410`). */
export const storeCalendarCursor = (
  d: LeaseDeps,
  connectionId: string,
  runId: string,
  cursor: Pick<Patch, 'sync_token' | 'page_token' | 'full_sync_at' | 'settings_digest'>,
): Promise<boolean> => underLease(d, 'gcal.store_cursor', connectionId, runId, cursor)

/** Records why a run failed, keeping the lease past the wait the run is about to sleep through. */
export const recordCalendarError = (
  d: LeaseDeps,
  connectionId: string,
  runId: string,
  code: string,
  waitSeconds = 0,
): Promise<boolean> => {
  const now = d.clock().getTime()
  return underLease(d, 'gcal.record_error', connectionId, runId, {
    last_error_code: code,
    last_error_at: iso(now),
    lease_until: iso(now + waitSeconds * 1000 + LEASE_MS),
  })
}

/** Gives the lease back. A run that succeeded stamps `last_success_at` and clears the last error. */
export async function releaseCalendarLease(
  d: LeaseDeps,
  connectionId: string,
  runId: string,
  succeeded: boolean,
): Promise<void> {
  await stateUnit(d, 'gcal.release_lease', connectionId, (qc) => [
    held(qc, connectionId, runId, {
      lease_until: null,
      run_id: null,
      ...(succeeded ? { last_success_at: d.clock().toISOString(), last_error_code: null, last_error_at: null } : {}),
    }),
  ])
}
