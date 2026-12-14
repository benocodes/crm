// The sync lease on `connection_sync_streams`, keyed by `(connection_id, stream)` ([[CHN5]] D11, [[CHN1013]] D7): one set of primitives for every stream, so a new stream gets
// its lease without new SQL. Every function is one internal unit of one conditional write plus a `result` select of the row
// as the same batch left it, so "did I get it" is a database fact (D1 runs the batch atomically) and no drift handling is needed. The lease is
// machinery, not a resource: no event (invariant 5, [[CHN5]] D22).
import { sql, type SqlBool } from 'kysely'
import { defineOperation, execute, step, unit, type StorageBinding } from '@vibase/storage'

export interface LeaseDeps {
  binding: StorageBinding
  organizationId: string
  clock: () => Date
}
/** A lease outlives a page by a wide margin; each page step extends it. */
export const LEASE_MS = 5 * 60_000

export type LeaseRow = { run_id: string | null; lease_until: string | null; sync_requested_at: string | null }
const text = (v: unknown): string | null => (v === null || v === undefined ? null : String(v))

type Qc = Parameters<NonNullable<Parameters<typeof defineOperation>[0]['build']>>[1]

/** Runs `writes` (statements on the stream's row) and reads the row back in the same unit. `stream` is a free-text value ([[CHN1013]] D2). */
export async function leaseUnit(
  d: LeaseDeps,
  name: string,
  connectionId: string,
  stream: string,
  writes: (qc: Qc) => ReturnType<typeof step> | ReturnType<typeof step>[],
): Promise<LeaseRow | null> {
  const op = defineOperation<LeaseRow | null>({
    name,
    mutates: true,
    reads: () => ({}),
    build: (_found, qc) =>
      unit({
        steps: [
          ...[writes(qc)].flat(),
          step(
            qc.db
              .selectFrom('connection_sync_streams')
              .select([
                'connection_sync_streams.run_id',
                'connection_sync_streams.lease_until',
                'connection_sync_streams.sync_requested_at',
              ])
              .where('connection_sync_streams.connection_id', '=', connectionId)
              .where('connection_sync_streams.stream', '=', stream),
            'result',
          ),
        ],
        events: [],
        decode: (rows) =>
          rows[0]
            ? {
                run_id: text(rows[0].run_id),
                lease_until: text(rows[0].lease_until),
                sync_requested_at: text(rows[0].sync_requested_at),
              }
            : null,
      }),
  })
  return (await execute(d.binding, { kind: 'internal', organizationId: d.organizationId }, op)).value
}

const iso = (ms: number): string => new Date(ms).toISOString()

/**
 * Takes the stream's lease when it is free, expired, or already this run's (a claim step retried after its unit committed takes its own lease back),
 * creating the row (`createdBy`: the connection's owner) when the stream has none yet. False when another run holds an unexpired lease; nothing is
 * written then. Stamps `last_started_at`.
 */
export async function claimLease(
  d: LeaseDeps,
  connectionId: string,
  stream: string,
  createdBy: string,
  runId: string,
): Promise<boolean> {
  const now = d.clock().getTime()
  const row = await leaseUnit(d, 'sync.claim_lease', connectionId, stream, (qc) => [
    step(
      qc.db
        .insertInto('connection_sync_streams')
        .values({ connection_id: connectionId, stream, created_by: createdBy, created_at: iso(now) })
        .onConflict((oc) => oc.columns(['connection_id', 'stream']).doNothing()),
    ),
    step(
      qc.db
        .updateTable('connection_sync_streams')
        .set({ lease_until: iso(now + LEASE_MS), run_id: runId, last_started_at: iso(now) })
        .where('connection_id', '=', connectionId)
        .where('stream', '=', stream)
        .where(sql<SqlBool>`("lease_until" is null or "lease_until" < ${iso(now)} or "run_id" = ${runId})`),
    ),
  ])
  return row?.run_id === runId
}

/** Writes `patch` on the stream's row for the run that holds its lease; false (and nothing written) when the lease is no longer this run's. */
export async function writeUnderLease(
  d: LeaseDeps,
  name: string,
  connectionId: string,
  stream: string,
  runId: string,
  patch: LeasePatch,
): Promise<boolean> {
  const row = await leaseUnit(d, name, connectionId, stream, (qc) =>
    step(
      qc.db
        .updateTable('connection_sync_streams')
        .set(patch)
        .where('connection_id', '=', connectionId)
        .where('stream', '=', stream)
        .where('run_id', '=', runId),
    ),
  )
  return row?.run_id === runId
}

/** What a run writes under its lease: a cursor move, an error stamp, a lease end. Every column is one a stream's run already used. */
export interface LeasePatch {
  cursor?: string | null
  page_token?: string | null
  full_sync_at?: string
  settings_digest?: string
  lease_until?: string | null
  run_id?: null
  last_success_at?: string
  last_error_code?: string | null
  last_error_at?: string | null
}

/** Pushes the lease out for the run that holds it; false (and nothing written) when the lease is no longer this run's. */
export const extendLease = (d: LeaseDeps, connectionId: string, stream: string, runId: string): Promise<boolean> =>
  writeUnderLease(d, 'sync.extend_lease', connectionId, stream, runId, {
    lease_until: iso(d.clock().getTime() + LEASE_MS),
  })

/**
 * Releases the lease when it is this run's; anything else is left alone. A run that `succeeded` also stamps `last_success_at` and clears the last
 * error; a failure path leaves both.
 */
export async function releaseLease(
  d: LeaseDeps,
  connectionId: string,
  stream: string,
  runId: string,
  succeeded = false,
): Promise<void> {
  await writeUnderLease(d, 'sync.release_lease', connectionId, stream, runId, {
    lease_until: null,
    run_id: null,
    ...(succeeded ? { last_success_at: d.clock().toISOString(), last_error_code: null, last_error_at: null } : {}),
  })
}

/**
 * Ends a pass the run holds the lease for: stamps `last_success_at`, and either keeps the lease (`keep` and a request later than `passStart`: the run
 * does another pass) or releases it, in one batch with the read of `sync_requested_at`, so a request made before the batch is seen and one made after it
 * finds a free lease. `requested` is whether a request later than the pass start exists, kept or not (the caller chains a new instance when it could not keep).
 */
export async function finishPass(
  d: LeaseDeps,
  connectionId: string,
  stream: string,
  runId: string,
  passStart: string,
  keep: boolean,
): Promise<{ again: boolean; requested: boolean; at: string }> {
  const at = d.clock().toISOString()
  const wants = sql<SqlBool>`("sync_requested_at" is not null and "sync_requested_at" > ${passStart})`
  const row = await leaseUnit(d, 'sync.finish_pass', connectionId, stream, (qc) =>
    step(
      qc.db
        .updateTable('connection_sync_streams')
        .set({
          last_success_at: at,
          lease_until: sql<
            string | null
          >`case when ${keep ? 1 : 0} = 1 and ${wants} then ${iso(d.clock().getTime() + LEASE_MS)} else null end` as never,
          run_id: sql<string | null>`case when ${keep ? 1 : 0} = 1 and ${wants} then "run_id" else null end` as never,
        })
        .where('connection_id', '=', connectionId)
        .where('stream', '=', stream)
        .where('run_id', '=', runId),
    ),
  )
  const requested = row?.sync_requested_at != null && row.sync_requested_at > passStart
  return { again: keep && row?.run_id === runId && requested, requested, at }
}
