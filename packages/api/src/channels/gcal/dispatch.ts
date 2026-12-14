// [[CHN986]] ([[CHN983]] D11, D15; 986.2, 986.3): the calendar stage of the one-minute tick. It only dispatches (invariant 11): for each due
// connection it stamps the calendar row's `last_started_at` (`connection_sync_streams`) in its own unit, so an instance that is still queued is not dispatched again, then
// creates one instance of the sync Workflow. The run itself is `workflow-run.ts`'s. Machinery: no event (invariant 5).
import { defineOperation, execute, readAll, step, unit, type StorageBinding } from '@vibase/storage'
import { CALENDAR_EVENTS_READONLY } from '../../connections/google.js'
import type { GmailSyncInstances } from '../../sync/request.js'
import { CALENDAR_STREAM } from '../../sync/streams.js'
import type { BudgetView } from '../../webhooks/budget.js'

/** The least time between two starts of one connection's run ([[CHN983]] D11). */
export const CALENDAR_MIN_INTERVAL_MS = 55_000
/** How often a deployment whose Google project has the Calendar API off is tried again ([[CHN983]] D15). */
export const CALENDAR_API_DISABLED_RETRY_MS = 60 * 60_000
export const calendarInstanceId = (connectionId: string, uuid: string): string =>
  `calendar-sync-${connectionId}-${uuid}`

/** In calls of the tick's budget: the read of what is due, and per connection the stamp and the create. */
const DUE_COST = 1
const CONNECTION_COST = 2

export interface CalendarDispatchDeps {
  binding: StorageBinding
  organizationId: string
  clock: () => Date
  newId: () => string
  instances: GmailSyncInstances
  /** What the stage may still spend, asked before each unit of work. The caller counts the calls. Absent: no limit. */
  budget?: BudgetView
  /** Whether a run could start at all (Google configured), asked only when something is due. */
  ready?: () => Promise<boolean>
  /** One line per connection that could not be started: its id and the error's kind, never a message. */
  log?: (line: string) => void
}
export interface DueCalendarConnection {
  id: string
  ownerId: string
}

const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v))

/**
 * Active, live Google connections that granted the calendar, with no live calendar lease, not started in the last 55 s, and not held back by their last
 * error: `calendar_scope_missing` parks one until a reconnect stamps `connected_at` past it, `calendar_api_disabled` lets it try once an hour. Those
 * never started come first, then the longest waiting, so a tick that cannot take them all leaves none behind for good.
 */
export async function dueCalendarConnections(
  d: Pick<CalendarDispatchDeps, 'binding' | 'organizationId' | 'clock'>,
): Promise<DueCalendarConnection[]> {
  const now = d.clock().getTime()
  const at = new Date(now).toISOString()
  const startedBefore = new Date(now - CALENDAR_MIN_INTERVAL_MS).toISOString()
  const disabledBefore = new Date(now - CALENDAR_API_DISABLED_RETRY_MS).toISOString()
  const op = defineOperation<DueCalendarConnection[]>({
    name: 'gcal.due_connections',
    mutates: false,
    reads: (qc) => ({
      connections: readAll(
        qc.db
          .selectFrom('connections')
          .leftJoin('connection_sync_streams', (join) =>
            join
              .onRef('connection_sync_streams.connection_id', '=', 'connections.id')
              .on('connection_sync_streams.stream', '=', CALENDAR_STREAM),
          )
          .select([
            'connections.id',
            'connections.owner_id',
            'connections.granted_scopes',
            'connections.connected_at',
            'connection_sync_streams.lease_until',
            'connection_sync_streams.last_started_at',
            'connection_sync_streams.last_error_code',
            'connection_sync_streams.last_error_at',
          ])
          .where('connections.provider', '=', 'google')
          .where('connections.status', '=', 'active')
          .where('connections.deleted_at', 'is', null),
      ),
    }),
    build: (found) =>
      unit({
        steps: [],
        events: [],
        decode: () =>
          found
            .all('connections')
            .filter((r) => {
              const scopes = (
                typeof r.granted_scopes === 'string' ? JSON.parse(r.granted_scopes) : r.granted_scopes
              ) as string[]
              if (!scopes.includes(CALENDAR_EVENTS_READONLY)) return false
              const lease = text(r.lease_until)
              if (lease !== null && lease >= at) return false
              const started = text(r.last_started_at)
              if (started !== null && started > startedBefore) return false
              const code = text(r.last_error_code)
              const failedAt = text(r.last_error_at) ?? ''
              if (code === 'calendar_scope_missing' && String(r.connected_at) <= failedAt) return false
              return !(code === 'calendar_api_disabled' && failedAt > disabledBefore)
            })
            .map((r) => ({ id: String(r.id), ownerId: String(r.owner_id), started: text(r.last_started_at) ?? '' }))
            .sort((a, b) => a.started.localeCompare(b.started) || a.id.localeCompare(b.id))
            .map(({ id, ownerId }) => ({ id, ownerId })),
      }),
  })
  return (await execute(d.binding, { kind: 'internal', organizationId: d.organizationId }, op)).value
}

/** `last_started_at = at`, creating the row (the connection owner's) on the connection's first dispatch. */
async function markStarted(d: CalendarDispatchDeps, connection: DueCalendarConnection): Promise<void> {
  const at = d.clock().toISOString()
  const op = defineOperation<void>({
    name: 'gcal.mark_started',
    mutates: true,
    reads: () => ({}),
    build: (_found, qc) =>
      unit({
        steps: [
          step(
            qc.db
              .insertInto('connection_sync_streams')
              .values({
                connection_id: connection.id,
                stream: CALENDAR_STREAM,
                created_by: connection.ownerId,
                created_at: at,
                last_started_at: at,
              })
              .onConflict((oc) => oc.columns(['connection_id', 'stream']).doUpdateSet({ last_started_at: at })),
          ),
        ],
        events: [],
        decode: () => undefined,
      }),
  })
  await execute(d.binding, { kind: 'internal', organizationId: d.organizationId }, op)
}

/** Starts a run for every due connection the budget holds. One connection failing does not stop the others. */
export async function dispatchCalendarSyncs(d: CalendarDispatchDeps): Promise<{ started: string[]; failed: number }> {
  const out = { started: [] as string[], failed: 0 }
  const fits = (calls: number) => d.budget === undefined || d.budget.remaining() >= calls
  if (!fits(DUE_COST + CONNECTION_COST)) return out
  const due = await dueCalendarConnections(d)
  if (due.length === 0 || (d.ready && !(await d.ready()))) return out
  for (const connection of due) {
    if (!fits(CONNECTION_COST)) break
    try {
      await markStarted(d, connection)
      await d.instances.create({
        id: calendarInstanceId(connection.id, d.newId()),
        params: { connection_id: connection.id, stream: CALENDAR_STREAM },
      })
      out.started.push(connection.id)
    } catch (err) {
      out.failed++
      d.log?.(`calendar run for ${connection.id} not started: ${err instanceof Error ? err.name : 'error'}`)
    }
  }
  return out
}
