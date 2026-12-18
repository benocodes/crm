// Requesting a sync ([[CHN5]] D11, D74): `sync_requested_at` in its own unit, then one Workflow instance. The row is committed before the instance
// exists, so a run that finishes sees a request that arrived while it ran; an instance that cannot be created leaves the request for the cron.
import { sql } from 'kysely'
import { defineOperation, execute, readSet, step, unit, type StorageBinding } from '@vibase/storage'
import { CALENDAR_STREAM, MAIL_STREAM } from './streams.js'

export interface GmailSyncParams {
  connection_id: string
  /** `'calendar'` runs the connection's calendar run instead of the mail run ([[CHN986]] 986.4). Mail requests carry none. */
  stream?: typeof CALENDAR_STREAM
}
/** The Workflow binding's surface the vault uses: `GMAIL_SYNC.create`. */
export interface GmailSyncInstances {
  create(options: { id: string; params: GmailSyncParams }): Promise<unknown>
}
export interface RequestDeps {
  binding: StorageBinding
  organizationId: string
  clock: () => Date
  newId: () => string
  instances: GmailSyncInstances
}
export const instanceId = (connectionId: string, uuid: string): string => `gmail-sync-${connectionId}-${uuid}`
/** The cron's staleness bound ([[CHN5]] D14). */
export const STALE_MS = 15 * 60_000

/** `sync_requested_at = at` for the connection's mail stream, in its own unit. Machinery, no event ([[CHN5]] D22). */
export async function markRequested(
  d: Pick<RequestDeps, 'binding' | 'organizationId'>,
  connectionId: string,
  at: string,
): Promise<void> {
  const op = defineOperation<void>({
    name: 'sync.mark_requested',
    mutates: true,
    reads: () => ({}),
    build: (_found, qc) =>
      unit({
        steps: [
          step(
            qc.db
              .updateTable('connection_sync_streams')
              .set({ sync_requested_at: at })
              .where('connection_id', '=', connectionId)
              .where('stream', '=', MAIL_STREAM),
          ),
        ],
        events: [],
        decode: () => undefined,
      }),
  })
  await execute(d.binding, { kind: 'internal', organizationId: d.organizationId }, op)
}

/** The one function every trigger uses. Throws when the instance cannot be created (the request stays recorded). */
export async function requestSync(
  d: RequestDeps,
  connectionId: string,
): Promise<{ requested_at: string; instance_id: string }> {
  const requested_at = d.clock().toISOString()
  await markRequested(d, connectionId, requested_at)
  const id = instanceId(connectionId, d.newId())
  await d.instances.create({ id, params: { connection_id: connectionId } })
  return { requested_at, instance_id: id }
}

/** Active, live Google connections ([[CHN1069]]: a connector's is never synced here) the cron should request: never synced, stale (15 minutes), expired lease or a recorded request not yet served; never a held lease. */
export async function dueConnections(d: Pick<RequestDeps, 'binding' | 'organizationId'>, now: Date): Promise<string[]> {
  const at = now.toISOString()
  const stale = new Date(now.getTime() - STALE_MS).toISOString()
  const op = defineOperation<string[]>({
    name: 'sync.due_connections',
    mutates: false,
    reads: (qc) => ({
      due: readSet(
        sql`select c.id as id from connections c
          join connection_sync_streams s on s.connection_id = c.id and s.stream = ${MAIL_STREAM}
          where c.provider = 'google' and c.deleted_at is null and c.status = 'active'
            and not (s.lease_until is not null and s.lease_until >= ${at})
            and (s.last_success_at is null or s.last_success_at <= ${stale} or (s.lease_until is not null and s.lease_until < ${at})
              or (s.sync_requested_at is not null and (s.last_success_at is null or s.sync_requested_at > s.last_success_at)))
          order by c.id`.compile(qc.db),
      ),
    }),
    build: (found) => unit({ steps: [], events: [], decode: () => found.all('due').map((r) => String(r.id)) }),
  })
  return (await execute(d.binding, { kind: 'internal', organizationId: d.organizationId }, op)).value
}
