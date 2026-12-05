// [[CHN860]] ([[CHN857]] §E): the purge runner. One call does at most one purge's work: it claims the oldest record not `done`, drives the engine's
// two phases within a time budget and, when given one, a call budget, and writes the record's status, counts and events. DESTRUCTIVE through the
// engine. Its two callers are the purge stage of the minute cron (`railScheduled`, [[CHN868]]) and the kick a purge request registers on `waitUntil`
// ([[CHN870]]; 860.18, pinned by `job-runner-callers.test.ts`).
//
// What it guarantees to the engine (864.17, 864.23 to 864.25):
//   - one purge at a time in the workspace: only the oldest unfinished record is worked, and no claim while any record is leased (P1);
//   - one run of it at a time: a claim writes a fresh token and `lease_until`; every later write of the run asserts both unchanged, and the lease
//     is renewed before each engine call, so it covers every R2 delete that call starts (P2);
//   - `runPurgeObjects` only after `runPurge` answered `rows_done`; `progress` is never written here and no purge row is deleted (P3).
//
// The lease is kept, not released, after a failed objects call: its R2 delete may still take effect, and a later run that deleted the same key,
// forgot it and let capture write it again would lose the new object to that late delete. It lapses after `JOB_LEASE_MS`.
import { sql, type SqlBool } from 'kysely'
import {
  UnitDriftError,
  assertStep,
  defineOperation,
  execute,
  readAll,
  readMaybe,
  step,
  unit,
  type D1Binding,
  type PreparedOperation,
  type QueryContext,
  type Row,
  type Step,
} from '@vibase/storage'
import type { ErasureDefinitions } from '../erasures/classify.js'
import type { ObjectStore } from '../objects/store.js'
import { eventStatement } from '../outbox.js'
import type { BudgetView } from '../webhooks/budget.js'
import { PURGE_COUNT_NAMES, connectionPurges, type PurgeCounts } from '../resources/connection-purges.js'
import { afterOf, columnsOf, toRecord } from '../storage/crud.js'
import { internalEnv, type InternalEnv } from '../storage/internal.js'
import {
  PURGE_CHUNK_SIZE,
  PURGE_OBJECT_KEYS,
  PurgeRefused,
  runPurge,
  runPurgeObjects,
} from '../connections/purge-engine.js'

/** The time budget of one run: no engine call starts after it is spent. A caller may ask for less, never for more. */
export const JOB_RUN_MS = 20_000
/**
 * The margin for an R2 delete still in flight from an invocation that was killed or lost: the longest a Workers cron invocation can live (15
 * minutes of wall time), so no caller of such a delete outlives it.
 */
export const JOB_DELETE_MARGIN_MS = 15 * 60_000
/** How long a claim or a renewal holds: longer than the run's budget plus that margin. */
export const JOB_LEASE_MS = 20 * 60_000

/**
 * What the tick's stage passes to the engine (860.21). A chunk's cost does not depend on its size, so it keeps the engine's; an objects call costs
 * up to four per key, so it takes few: at `CRON_TICK_BUDGET` 50 the stage's slice after an idle rail sweep is 21, and a run must fit the claim, the
 * rows-done read and one objects call in it (`purge-stage.test.ts` measures each).
 */
export const PURGE_TICK_CHUNK_SIZE = PURGE_CHUNK_SIZE
export const JOB_TICK_MAX_KEYS = 2

/**
 * The worst case of each step, in D1 queries (a `batch()` is one) plus R2 calls: what the call budget is asked for before the step starts. A rows
 * call is what is next, the chunk's reads, its commit and what is next again. An objects call is what is next, the pending keys twice and, for each
 * key, a list, a delete and the unit that forgets it (a prefix of more than a thousand objects would take more; a message has a few versions).
 */
const COST = { claim: 2, renew: 1, rows: 4, objects: 3, key: 4, finish: 2, release: 1 }

/** What `last_error_code` holds: a class, never a message or a key. */
export type JobErrorCode = 'connection_live' | 'not_found' | 'drift' | 'object_store' | 'internal'

export type JobRunResult =
  /**
   * `idle`: no unfinished purge. `held`: another run holds a lease, or won the claim. `deferred`: the call budget has no room to claim, so nothing
   * was even read. Nothing was written.
   */
  | { outcome: 'idle' | 'held' | 'deferred' }
  /** `running`: the time budget or the call budget was spent with work left. `lease_lost`: the token was replaced; the run wrote nothing since. */
  | { outcome: 'running' | 'done' | 'lease_lost'; kind: 'purge'; job_id: string }
  | { outcome: 'failed'; kind: 'purge'; job_id: string; code: JobErrorCode }

export interface JobRunOptions {
  /** The binding whose D1 handle the caller counts. */
  binding: D1Binding
  objects: ObjectStore
  /** The deployment's definitions (built-ins with `extend`, the custom objects), as its registry was built from them. */
  definitions?: ErasureDefinitions
  clock?: () => Date
  newId?: () => string
  timeBudgetMs?: number
  /**
   * What the caller has left to spend in D1 queries plus R2 calls, spent by the caller's counting binding and store. Asked before the claim and
   * before each engine call, lease renewal and the done write: a step that does not fit is not started. Absent: no limit.
   */
  budget?: BudgetView
  /** Passed to the engine: rows a chunk takes, and recorded keys an objects call takes. */
  chunkSize?: number
  maxKeys?: number
}

interface Lease {
  purgeId: string
  token: string
  until: string
}

class ObjectStoreFailed extends Error {
  override name = 'ObjectStoreFailed'
  constructor(cause: unknown) {
    super('the object store failed', { cause })
  }
}

const until = (now: Date) => new Date(now.getTime() + JOB_LEASE_MS).toISOString()

const records = (qc: QueryContext) => qc.db.selectFrom('connection_purges')
const publicColumns = () => columnsOf(connectionPurges).map((c) => sql.ref(`connection_purges.${c}`).as(c))
const exists = (qc: QueryContext, query: ReturnType<typeof records>) =>
  assertStep(qc, sql<SqlBool>`exists ${query.select('connection_purges.id')}`)

/** The record still holds this run's lease: what every write after the claim asserts before it writes. */
const held = (qc: QueryContext, lease: Lease) =>
  records(qc)
    .where('connection_purges.id', '=', lease.purgeId)
    .where('connection_purges.lease_token', '=', lease.token)
    .where('connection_purges.lease_until', '=', lease.until)

const statusEvent = (qc: QueryContext, env: InternalEnv, eventId: string, before: Row) =>
  step(
    eventStatement(qc, {
      id: eventId,
      at: env.now.toISOString(),
      actorId: before.created_by as string,
      type: 'connection_purge.updated',
      resourceType: 'connection_purge',
      resourceId: before.id as string,
      before: toRecord(connectionPurges, before) as unknown as Record<string, unknown>,
      after: afterOf(connectionPurges),
    }),
  )

const eventsOf = (eventId: string, purgeId: string) => [
  { id: eventId, type: 'connection_purge.updated', resourceType: 'connection_purge', resourceId: purgeId },
]

type Claim = { outcome: 'idle' | 'held' } | { outcome: 'claimed'; lease: Lease }

/** P1, P2: the oldest unfinished record, claimed only while no record is leased. A `queued` one starts `running` in the same unit. */
function claim(env: InternalEnv): PreparedOperation<Claim> {
  const now = env.now.toISOString()
  return defineOperation<Claim>({
    name: 'purge.claim',
    mutates: true,
    reads: (qc) => ({
      next: readMaybe(
        records(qc)
          .select([...publicColumns(), 'connection_purges.lease_until', 'connection_purges.lease_token'])
          .where('connection_purges.status', '<>', 'done')
          .orderBy('connection_purges.created_at')
          .orderBy('connection_purges.id')
          .limit(1),
      ),
      leased: readAll(
        records(qc).select('connection_purges.id').where('connection_purges.lease_until', '>', now).limit(1),
      ),
    }),
    build: (found, qc) => {
      const none = (outcome: 'idle' | 'held') => unit<Claim>({ steps: [], events: [], decode: () => ({ outcome }) })
      const row = found.maybe('next')
      if (!row) return none('idle')
      if (found.all('leased').length > 0) return none('held')
      const { lease_until: readUntil, lease_token: readToken, ...before } = row as Row
      const lease: Lease = { purgeId: before.id as string, token: env.newId(), until: until(env.now) }
      const starts = before.status === 'queued'
      const eventId = env.newId()
      const asRead = records(qc)
        .where('connection_purges.id', '=', lease.purgeId)
        .where('connection_purges.status', '=', before.status as 'queued' | 'running')
        .where(sql<SqlBool>`"connection_purges"."lease_token" is ${readToken}`)
        .where(sql<SqlBool>`"connection_purges"."lease_until" is ${readUntil}`)
      const others = records(qc)
        .select('connection_purges.id')
        .where('connection_purges.id', '<>', lease.purgeId)
        .where('connection_purges.lease_until', '>', now)
      const steps: Step[] = [
        exists(qc, asRead),
        assertStep(qc, sql<SqlBool>`not exists ${others}`),
        step(
          qc.db
            .updateTable('connection_purges')
            .set({
              lease_until: lease.until,
              lease_token: lease.token,
              ...(starts ? { status: 'running' as const, updated_at: now } : {}),
            })
            .where('connection_purges.id', '=', lease.purgeId),
        ),
        ...(starts ? [statusEvent(qc, env, eventId, before as Row)] : []),
      ]
      return unit<Claim>({
        steps,
        events: starts ? eventsOf(eventId, lease.purgeId) : [],
        decode: () => ({ outcome: 'claimed', lease }),
      })
    },
  })
}

type Machinery = Partial<{
  lease_until: string | null
  lease_token: string | null
  last_error_code: JobErrorCode
  last_error_at: string
}>

/** A write of the lease and error columns (machinery: no event, `updated_at` unmoved), under the run's lease. */
function machinery(lease: Lease, set: Machinery): PreparedOperation<void> {
  return defineOperation<void>({
    name: 'purge.lease',
    mutates: true,
    reads: () => ({}),
    build: (_found, qc) =>
      unit({
        steps: [
          exists(qc, held(qc, lease)),
          step(qc.db.updateTable('connection_purges').set(set).where('connection_purges.id', '=', lease.purgeId)),
        ],
        events: [],
        decode: () => undefined,
      }),
  })
}

/** P4: `done`, the counts from `progress`, `finished_at` and the event, in one unit that also gives the lease up. */
function finish(env: InternalEnv, lease: Lease): PreparedOperation<void> {
  const at = env.now.toISOString()
  return defineOperation<void>({
    name: 'purge.finish',
    mutates: true,
    reads: (qc) => ({
      record: readMaybe(
        records(qc)
          .select([...publicColumns(), 'connection_purges.progress'])
          .where('connection_purges.id', '=', lease.purgeId),
      ),
    }),
    build: (found, qc) => {
      const { progress, ...before } = found.maybe('record') as Row
      const tallies = JSON.parse(progress as string) as Partial<PurgeCounts>
      const counts = Object.fromEntries(PURGE_COUNT_NAMES.map((name) => [name, tallies[name] ?? 0]))
      const eventId = env.newId()
      return unit({
        steps: [
          exists(
            qc,
            held(qc, lease)
              .where('connection_purges.status', '=', 'running')
              .where('connection_purges.progress', '=', progress as string),
          ),
          step(
            qc.db
              .updateTable('connection_purges')
              .set({
                status: 'done',
                counts: JSON.stringify(counts),
                finished_at: at,
                updated_at: at,
                lease_until: null,
                lease_token: null,
              })
              .where('connection_purges.id', '=', lease.purgeId),
          ),
          statusEvent(qc, env, eventId, before as Row),
        ],
        events: eventsOf(eventId, lease.purgeId),
        decode: () => undefined,
      })
    },
  })
}

const codeOf = (err: unknown): JobErrorCode => {
  if (err instanceof PurgeRefused) return err.code
  if (err instanceof ObjectStoreFailed) return 'object_store'
  return err instanceof UnitDriftError ? 'drift' : 'internal'
}

/** The store with its failures marked as the object store's, for the error code. */
function marked(objects: ObjectStore): ObjectStore {
  const mark = async <T>(work: Promise<T>): Promise<T> => {
    try {
      return await work
    } catch (err) {
      throw new ObjectStoreFailed(err)
    }
  }
  return Object.assign(Object.create(objects) as ObjectStore, {
    list: (prefix: string) => mark(objects.list(prefix)),
    delete: (keys: string | readonly string[]) => mark(objects.delete(keys)),
  })
}

/**
 * Does at most one purge's work. A failure of the engine or of the done write is not thrown: its code is recorded on the record under the lease
 * and answered. A database failure while claiming or while recording is thrown; the lease then lapses by itself.
 */
export async function runNextJob(options: JobRunOptions): Promise<JobRunResult> {
  const { binding, chunkSize, maxKeys, newId } = options
  const clock = options.clock ?? (() => new Date())
  const identity = { kind: 'internal', organizationId: binding.organizationId } as const
  const env = () => internalEnv({ clock, ...(newId ? { newId } : {}) })
  const write = async <T>(op: PreparedOperation<T>) => (await execute(binding, identity, op)).value
  const budget = Math.min(options.timeBudgetMs ?? JOB_RUN_MS, JOB_RUN_MS)
  const startedAt = clock().getTime()
  const spent = () => clock().getTime() - startedAt >= budget
  const fits = (cost: number) => options.budget === undefined || options.budget.remaining() >= cost
  const objectsCost = COST.objects + COST.key * (maxKeys ?? PURGE_OBJECT_KEYS)

  // The claim keeps room to give the lease up again.
  if (!fits(COST.claim + COST.release)) return { outcome: 'deferred' }
  let claimed: Claim
  try {
    claimed = await write(claim(env()))
  } catch (err) {
    // Another run claimed, or a lease appeared, between the read and the commit.
    if (err instanceof UnitDriftError) return { outcome: 'held' }
    throw err
  }
  if (claimed.outcome !== 'claimed') return { outcome: claimed.outcome }
  const lease = claimed.lease
  const job = { kind: 'purge' as const, job_id: lease.purgeId }
  const purge_id = lease.purgeId

  /** A write under the lease; false when it is no longer this run's, and then nothing was written. */
  const under = async (set: Machinery) => {
    try {
      await write(machinery(lease, set))
    } catch (err) {
      if (err instanceof UnitDriftError) return false
      throw err
    }
    if (set.lease_until) lease.until = set.lease_until
    return true
  }
  const release = { lease_until: null, lease_token: null }
  const engineOptions = { clock, ...(newId ? { newId } : {}) }
  const objects = marked(options.objects)

  let phase: 'rows' | 'objects' = 'rows'
  let inObjects = false
  try {
    while (!spent()) {
      // The renewal, the call, and the write that ends the run after it (an objects call may end in the done write).
      const step = phase === 'rows' ? COST.rows + COST.release : objectsCost + COST.finish
      if (!fits(COST.renew + step)) break
      if (!(await under({ lease_until: until(clock()) }))) return { outcome: 'lease_lost', ...job }
      inObjects = phase === 'objects'
      if (phase === 'rows') {
        const rows = await runPurge(binding, purge_id, {
          ...engineOptions,
          ...(chunkSize ? { chunkSize } : {}),
          maxChunks: 1,
        })
        if (rows.phase === 'rows_done') phase = 'objects'
        continue
      }
      const answer = await runPurgeObjects(binding, purge_id, objects, maxKeys ? { maxKeys } : {})
      inObjects = false
      if (answer.phase === 'done') {
        if (!fits(COST.finish)) break
        await write(finish(env(), lease))
        return { outcome: 'done', ...job }
      }
      if (answer.phase !== 'objects') phase = 'rows'
    }
  } catch (err) {
    const code = codeOf(err)
    // A refusal is thrown before the objects phase touches the store; any other failure there may leave a delete in flight.
    const keep = inObjects && !(err instanceof PurgeRefused)
    const recorded = await under({
      last_error_code: code,
      last_error_at: clock().toISOString(),
      ...(keep ? {} : release),
    })
    return recorded ? { outcome: 'failed', ...job, code } : { outcome: 'lease_lost', ...job }
  }
  return (await under(release)) ? { outcome: 'running', ...job } : { outcome: 'lease_lost', ...job }
}
