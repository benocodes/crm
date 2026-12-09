// [[CHN860]] ([[CHN857]] §E), [[CORE900]] ([[CORE875]] D24): the job runner. Purges (`connection_purges`) and erasures (`erasures`) are ONE queue. One
// call does at most one job's work: it claims the oldest record of either kind that is not `done` (`created_at`, then `id`), drives that kind's engine
// through its two phases within a time budget and, when given one, a call budget, and writes the record's status and events (and a purge's counts).
// DESTRUCTIVE through the engines. Its two callers are the job stage of the minute cron (`railScheduled`, [[CHN868]]) and the kick a purge request
// registers on `waitUntil` ([[CHN870]]; 860.18, pinned by `job-runner-callers.test.ts`).
//
// What it guarantees to the engines (864.17, 864.23 to 864.25, 879.20):
//   - one job at a time in the workspace, of either kind: only the oldest eligible record is worked, and no claim while any record of either table
//     is leased. A job is eligible when it is not `done` and its `retry_at` is null or past ([[CORE929]], [[CORE919]] D10, which supersedes 900.17): a
//     failed job backs off (1 min, doubling, at most 60 min, counted from when its run's lease ends) and the younger jobs of either kind pass it (P1);
//   - one run of it at a time: a claim writes a fresh token and `lease_until`; every later write of the run asserts both unchanged, and the lease
//     is renewed before each engine call (P2). Before each R2 delete call of an objects call the run reads its record and sends nothing unless the
//     token is its own with `JOB_DELETE_MARGIN_MS` left ([[CORE928]] D8): a delete that was sent is over, or lands, before the lease lapses;
//   - an objects phase runs only after the rows phase answered `rows_done`; `progress` is never written here and no job row is deleted (P3).
//
// [[CORE930]]: the claim, the lease units, `leaseCheck`, the failure record, the progress rule and `codeOf` are shared with the dispatcher (`job-dispatch.ts`) and the
// Workflow step (`job-step.ts`); `leaseRun` below is the work under one lease that `runNextJob` and the step both drive (930.4).
//
// The lease is kept, not released, after a failed objects call: its R2 delete may still take effect, and a later run that deleted the same key,
// forgot it and let capture write it again would lose the new object to that late delete. It lapses after `JOB_LEASE_MS`. The failure records the token
// cleared and `lease_until` kept, so claims stay blocked until it lapses and the failure is never also counted as `lapsed` (929.3). A run whose check
// was refused ends `lease_lost` and writes nothing: the lease is another run's, or lapses by itself.
//
// A lease past `lease_until` that still names its token is a run that died, threw while recording or ended `lease_lost`: the claim that finds it records
// one failure with the code `lapsed`, in the unit that also takes the next eligible job (929.4).
import { sql, type SqlBool } from 'kysely'
import {
  StatementFailed,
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
import {
  PURGE_CHUNK_SIZE,
  PURGE_OBJECT_KEYS,
  PurgeRefused,
  runPurge,
  runPurgeObjects,
} from '../connections/purge-engine.js'
import type { ErasureDefinitions } from '../erasures/classify.js'
import { ERASURE_OBJECT_KEYS, ErasureRefused, runErasure, runErasureObjects } from '../erasures/engine.js'
import type { DeleteCheck } from '../connections/captured-removal.js'
import type { ObjectStore } from '../objects/store.js'
import { eventStatement } from '../outbox.js'
import { PURGE_COUNT_NAMES, connectionPurges, type PurgeCounts } from '../resources/connection-purges.js'
import { erasures } from '../resources/erasures.js'
import { afterOf, columnsOf, toRecord } from '../storage/crud.js'
import type { PreparedResource } from '../storage/definition.js'
import { internalEnv, type InternalEnv } from '../storage/internal.js'
import type { BudgetView } from '../webhooks/budget.js'

/** The time budget of one run: no engine call starts after it is spent. A caller may ask for less, never for more. */
export const JOB_RUN_MS = 20_000
/**
 * [[CORE928]] D8: the least lease an objects call must still hold, read from the record immediately before each R2 delete call it sends. A delete
 * is sent only with this much left, so it is over (or lands) before the lease lapses and a later holder can claim; the bound is what the run does after the
 * check, not an invocation's wall limit. The lease (`JOB_LEASE_MS`) outlasts the run's budget plus this margin.
 */
export const JOB_DELETE_MARGIN_MS = 15 * 60_000
/** How long a claim or a renewal holds: longer than the run's budget plus that margin. */
export const JOB_LEASE_MS = 20 * 60_000
/** [[CORE919]] D10: the first back-off, doubled by each further failure in a row, up to the cap. */
export const JOB_BACKOFF_BASE_MS = 60_000
export const JOB_BACKOFF_MAX_MS = 60 * 60_000

/** The wait after the `failures`th failure in a row (1 or more): 1, 2, 4, 8, 16, 32, 60, 60 min. */
export const backoffMs = (failures: number) =>
  Math.min(JOB_BACKOFF_MAX_MS, JOB_BACKOFF_BASE_MS * 2 ** Math.min(Math.max(failures, 1) - 1, 20))

/**
 * What the tick's stage passes to the engines (860.21). A purge chunk's cost does not depend on its size, so it keeps the engine's (an erasure keeps
 * its engine's own); an objects call costs one list per key besides its constant, whatever the keys name ([[CORE928]] D7: one delete call and one
 * forget unit for all of them): at `CRON_TICK_BUDGET` 50 the stage's slice after an idle rail sweep is 21, and a run must fit the claim, the rows-done
 * read, one objects call and the done write in it (`purge-stage.test.ts` and `erasure-stage.test.ts` measure each; the erasure's, with the larger
 * constant, bounds the number).
 */
export const PURGE_TICK_CHUNK_SIZE = PURGE_CHUNK_SIZE
export const JOB_TICK_MAX_KEYS = 5

/**
 * The worst case of each step, in D1 queries (a `batch()` is one) plus R2 calls: what the call budget is asked for before the step starts. An
 * objects call is what comes before its keys and after them, and for each key a list: one delete call after its check, and the unit that forgets every
 * key (a call of more than a thousand objects would take two more for each further thousand; a message has a few versions).
 */
export const COST = { claim: 2, renew: 1, key: 1, finish: 2, release: 1 }
/**
 * Per kind. A purge's rows call is what is next, the chunk's reads, its commit and what is next again. An erasure's, with one chunk, is up to 12
 * queries (893.28, as `engine-driver`'s BATCHES pins); among them the scan for links to removed records, which is one query with no bound on the rows
 * it reads: this table counts D1 queries, not rows. An objects call of a purge costs 7 beside its lists (measured with the real check, `purge-stage.test.ts`): what is next, the pending keys, the
 * lease check (one D1 read), the delete call, the forget unit and what is left. An erasure's costs 8 (`erasure-stage.test.ts`): it also reads the record.
 */
export const STEP_COST = { purge: { rows: 4, objects: 7 }, erasure: { rows: 12, objects: 8 } }

/** The worst case of one objects call over `keys` recorded keys, in D1 queries plus R2 calls: the runner's model, pinned against the measured call. */
export const objectsCallCost = (kind: JobKind, keys: number) => STEP_COST[kind].objects + COST.key * keys

export type JobKind = 'purge' | 'erasure'

/** What `last_error_code` holds: a class, never a message or a key. */
export type JobErrorCode =
  | 'connection_live'
  | 'not_found'
  | 'done'
  | 'drift'
  | 'foreign_key'
  | 'object_store'
  | 'lapsed'
  | 'internal'

export type JobRunResult =
  /**
   * `idle`: no unfinished job. `held`: another run holds a lease, or won the claim. `deferred`: the call budget has no room to claim, so nothing
   * was even read. `backoff`: every unfinished job is waiting out a back-off ([[CORE929]] 929.5). Nothing was written, a `lapsed` record apart.
   */
  | { outcome: 'idle' | 'held' | 'deferred' | 'backoff' }
  /** The oldest job is an erasure and the caller has no definitions to judge it by (900.4): it is not claimed, and nothing was written. */
  | { outcome: 'no_definitions'; kind: 'erasure'; job_id: string }
  /**
   * `running`: the time budget or the call budget was spent with work left. `lease_lost`: the token was replaced, or an objects call's check was
   * refused (the lease lapsed or is nearly spent); the run wrote nothing since.
   */
  | { outcome: 'running' | 'done' | 'lease_lost'; kind: JobKind; job_id: string }
  | { outcome: 'failed'; kind: JobKind; job_id: string; code: JobErrorCode }

export interface JobRunOptions {
  /** The binding whose D1 handle the caller counts. */
  binding: D1Binding
  objects: ObjectStore
  /**
   * The deployment's definitions (built-ins with `extend`, the custom objects), as its registry was built from them: a stand-in would miss a
   * reference. Absent (the attached schema file is invalid): no erasure is claimed.
   */
  definitions?: ErasureDefinitions
  clock?: () => Date
  newId?: () => string
  timeBudgetMs?: number
  /**
   * What the caller has left to spend in D1 queries plus R2 calls, spent by the caller's counting binding and store. Asked before the claim and
   * before each engine call, lease renewal and the done write: a step that does not fit is not started. Absent: no limit.
   */
  budget?: BudgetView
  /** Passed to the purge engine: rows a chunk takes. An erasure chunk keeps its engine's own size. */
  chunkSize?: number
  /** Passed to either engine: recorded keys an objects call takes. */
  maxKeys?: number
}

export interface Lease {
  kind: JobKind
  id: string
  token: string
  until: string
  /** The job's consecutive failures as the claim left them: the count a failure of this run adds to. */
  failures: number
}

class ObjectStoreFailed extends Error {
  override name = 'ObjectStoreFailed'
  constructor(cause: unknown) {
    super('the object store failed', { cause })
  }
}

export const until = (now: Date) => new Date(now.getTime() + JOB_LEASE_MS).toISOString()

const DEFINITIONS: Record<JobKind, PreparedResource> = { purge: connectionPurges, erasure: erasures }
const OTHER_KIND = { purge: 'erasure', erasure: 'purge' } as const

/** The records of one kind. The two tables share every column the runner reads, so the erasures table is typed as the purges one. */
const jobs = (qc: QueryContext, kind: JobKind) =>
  qc.db.selectFrom((kind === 'purge' ? 'connection_purges as job' : 'erasures as job') as 'connection_purges as job')
const publicColumns = (kind: JobKind) => columnsOf(DEFINITIONS[kind]).map((c) => sql.ref(`job.${c}`).as(c))
const exists = (qc: QueryContext, query: ReturnType<typeof jobs>) =>
  assertStep(qc, sql<SqlBool>`exists ${query.select('job.id')}`)
const none = (qc: QueryContext, query: ReturnType<typeof jobs>) =>
  assertStep(qc, sql<SqlBool>`not exists ${query.select('job.id')}`)

/** The one write of a job's row: each table named in the source, for the writer scan (`purge-writers.test.ts`). */
const update = (qc: QueryContext, kind: JobKind, id: string, set: Record<string, unknown>): Step =>
  step(
    kind === 'purge'
      ? qc.db
          .updateTable('connection_purges')
          .set(set as never)
          .where('connection_purges.id', '=', id)
      : qc.db
          .updateTable('erasures')
          .set(set as never)
          .where('erasures.id', '=', id),
  )

/** The record still holds this run's lease: what every write after the claim asserts before it writes. */
const held = (qc: QueryContext, lease: Lease) =>
  jobs(qc, lease.kind)
    .where('job.id', '=', lease.id)
    .where('job.lease_token', '=', lease.token)
    .where('job.lease_until', '=', lease.until)

/** `connection_purge.updated` or `erasure.updated`: the record as it was read, and as stored. */
const statusEvent = (qc: QueryContext, env: InternalEnv, eventId: string, kind: JobKind, before: Row) => {
  const def = DEFINITIONS[kind]
  return step(
    eventStatement(qc, {
      id: eventId,
      at: env.now.toISOString(),
      actorId: before.created_by as string,
      type: `${def.eventName}.updated`,
      resourceType: def.eventName,
      resourceId: before.id as string,
      before: toRecord(def, before) as unknown as Record<string, unknown>,
      after: afterOf(def),
    }),
  )
}

const eventsOf = (eventId: string, kind: JobKind, id: string) => {
  const resource = DEFINITIONS[kind].eventName
  return [{ id: eventId, type: `${resource}.updated`, resourceType: resource, resourceId: id }]
}

export type Claim =
  | { outcome: 'idle' | 'held' | 'backoff' }
  | { outcome: 'no_definitions'; id: string }
  | { outcome: 'claimed'; lease: Lease }

/**
 * P1, P2: the oldest eligible record of either kind, claimed only while no record of either kind is leased. Eligible ([[CORE919]] D10): not `done`,
 * and `retry_at` null or not after now, compared as text as the lease is. A `queued` purge starts `running` in the same unit; an erasure has no such
 * status, so its claim writes the lease alone and emits nothing (900.2).
 *
 * D9, 929.4: a lease past `lease_until` that still names its token is a run that died. The same unit records one `lapsed` failure on it (`failures` + 1,
 * the code and time, `retry_at` from its `lease_until`, token and lease cleared) before it takes the oldest eligible job by the values it has just
 * written: the lapsed job itself only if its back-off is already over. Every row the unit reads and writes is asserted as it was read.
 */
export function claim(env: InternalEnv, erasuresAllowed: boolean): PreparedOperation<Claim> {
  const now = env.now.toISOString()
  const unfinished = (qc: QueryContext, kind: JobKind) => jobs(qc, kind).where('job.status', '<>', 'done')
  // A lease past its time that still names a token (`lease_until` is never null where there is a token, but a null counts as not lapsed).
  const lapsedSql = sql<SqlBool>`("job"."lease_token" is not null and "job"."lease_until" is not null and "job"."lease_until" <= ${now})`
  const claimColumns = (kind: JobKind) => [
    ...publicColumns(kind),
    'job.lease_until' as const,
    'job.lease_token' as const,
    'job.failures' as const,
    'job.retry_at' as const,
  ]
  const oldestEligible = (qc: QueryContext, kind: JobKind) =>
    readMaybe(
      unfinished(qc, kind)
        .select(claimColumns(kind))
        .where(sql<SqlBool>`("job"."retry_at" is null or "job"."retry_at" <= ${now})`)
        .where(sql<SqlBool>`not ${lapsedSql}`)
        .orderBy('job.created_at')
        .orderBy('job.id')
        .limit(1),
    )
  const live = (qc: QueryContext, kind: JobKind) => jobs(qc, kind).where('job.lease_until', '>', now)
  return defineOperation<Claim>({
    name: 'job.claim',
    mutates: true,
    reads: (qc) => ({
      purge: oldestEligible(qc, 'purge'),
      erasure: oldestEligible(qc, 'erasure'),
      lapsedPurge: readMaybe(unfinished(qc, 'purge').select(claimColumns('purge')).where(lapsedSql).limit(1)),
      lapsedErasure: readMaybe(unfinished(qc, 'erasure').select(claimColumns('erasure')).where(lapsedSql).limit(1)),
      anyPurge: readAll(unfinished(qc, 'purge').select('job.id').limit(1)),
      anyErasure: readAll(unfinished(qc, 'erasure').select('job.id').limit(1)),
      leasedPurge: readAll(live(qc, 'purge').select('job.id').limit(1)),
      leasedErasure: readAll(live(qc, 'erasure').select('job.id').limit(1)),
    }),
    build: (found, qc) => {
      const answer = (value: Claim) => unit<Claim>({ steps: [], events: [], decode: () => value })
      if (found.all('anyPurge').length === 0 && found.all('anyErasure').length === 0) return answer({ outcome: 'idle' })
      if (found.all('leasedPurge').length > 0 || found.all('leasedErasure').length > 0)
        return answer({ outcome: 'held' })
      const age = (row: Row) => `${row.created_at as string} ${row.id as string}`
      const read = (name: string, kind: JobKind) => {
        const row = found.maybe(name) as Row | null
        return row ? [{ kind, row }] : []
      }
      // The lapsed records, with the values they write.
      const lapsed = [...read('lapsedPurge', 'purge'), ...read('lapsedErasure', 'erasure')].map(({ kind, row }) => {
        const failures = (row.failures as number) + 1
        const retryAt = new Date(Date.parse(row.lease_until as string) + backoffMs(failures)).toISOString()
        return { kind, row, failures, retryAt }
      })
      type Candidate = { kind: JobKind; row: Row; lapsedHere?: true }
      const candidates: Candidate[] = [
        ...read('purge', 'purge'),
        ...read('erasure', 'erasure'),
        // A lapsed job whose back-off from its lease time is already over, as the unit leaves it.
        ...lapsed
          .filter((l) => l.retryAt <= now)
          .map(
            ({ kind, row, failures, retryAt }): Candidate => ({
              kind,
              row: { ...row, failures, retry_at: retryAt, lease_token: null, lease_until: null } as Row,
              lapsedHere: true,
            }),
          ),
      ]
      const [next] = candidates.sort((a, b) => (age(a.row) < age(b.row) ? -1 : 1))

      /** What the row held when it was read, for the unit's guards. */
      const asRead = (kind: JobKind, row: Row) =>
        jobs(qc, kind)
          .where('job.id', '=', row.id as string)
          .where('job.status', '=', row.status as 'queued' | 'running')
          .where(sql<SqlBool>`"job"."lease_token" is ${row.lease_token}`)
          .where(sql<SqlBool>`"job"."lease_until" is ${row.lease_until}`)
          .where('job.failures', '=', row.failures as number)
          .where(sql<SqlBool>`"job"."retry_at" is ${row.retry_at}`)
      const recordGuards = lapsed.map((l) => exists(qc, asRead(l.kind, l.row)))
      const recordWrites = lapsed.map((l) =>
        update(qc, l.kind, l.row.id as string, {
          failures: l.failures,
          last_error_code: 'lapsed',
          last_error_at: now,
          retry_at: l.retryAt,
          lease_token: null,
          lease_until: null,
        }),
      )
      const recorded = (value: Claim) =>
        lapsed.length === 0
          ? answer(value)
          : unit<Claim>({ steps: [...recordGuards, ...recordWrites], events: [], decode: () => value })
      if (!next) return recorded({ outcome: 'backoff' })
      const { kind, row } = next
      const id = row.id as string
      if (kind === 'erasure' && !erasuresAllowed) return recorded({ outcome: 'no_definitions', id })
      const { lease_until: _until, lease_token: _token, failures: failuresNow, retry_at: _retry, ...before } = row
      const lease: Lease = { kind, id, token: env.newId(), until: until(env.now), failures: failuresNow as number }
      const starts = kind === 'purge' && before.status === 'queued'
      const eventId = env.newId()
      const ownGuard = 'lapsedHere' in next ? [] : [exists(qc, asRead(kind, row))]
      const steps: Step[] = [
        ...ownGuard,
        ...recordGuards,
        none(qc, live(qc, kind).where('job.id', '<>', id)),
        none(qc, live(qc, OTHER_KIND[kind])),
        ...recordWrites,
        update(qc, kind, id, {
          lease_until: lease.until,
          lease_token: lease.token,
          ...(starts ? { status: 'running', updated_at: now } : {}),
        }),
        ...(starts ? [statusEvent(qc, env, eventId, kind, before as Row)] : []),
      ]
      return unit<Claim>({
        steps,
        events: starts ? eventsOf(eventId, kind, id) : [],
        decode: () => ({ outcome: 'claimed', lease }),
      })
    },
  })
}

/** The lease columns of the record as stored, for the check before an R2 delete call. */
export type LeaseView = { token: string | null; until: string | null; failures: number }
/** Takes the record's identity, not a whole lease: a step reads it to learn what lease it holds. */
function leaseView(lease: Pick<Lease, 'kind' | 'id'>): PreparedOperation<LeaseView | null> {
  return defineOperation<LeaseView | null>({
    name: `${lease.kind}.lease_view`,
    mutates: false,
    reads: (qc) => ({
      record: readMaybe(
        jobs(qc, lease.kind)
          .select(['job.lease_token', 'job.lease_until', 'job.failures'])
          .where('job.id', '=', lease.id),
      ),
    }),
    build: (found) =>
      unit({
        steps: [],
        events: [],
        decode: () => {
          const row = found.maybe('record') as Row | null
          return row
            ? {
                token: row.lease_token as string | null,
                until: row.lease_until as string | null,
                failures: row.failures as number,
              }
            : null
        },
      }),
  })
}

/** D8 (a): the record still holds this run's token, with the margin left; one D1 query, asked immediately before each delete call. */
export function leaseCheck(
  binding: D1Binding,
  lease: Pick<Lease, 'kind' | 'id' | 'token'>,
  clock: () => Date,
): DeleteCheck {
  const identity = { kind: 'internal', organizationId: binding.organizationId } as const
  return async () => {
    const view = (await execute(binding, identity, leaseView(lease))).value
    return (
      view !== null &&
      view.token === lease.token &&
      view.until !== null &&
      Date.parse(view.until) - clock().getTime() >= JOB_DELETE_MARGIN_MS
    )
  }
}

export type Machinery = Partial<{
  lease_until: string | null
  lease_token: string | null
  last_error_code: JobErrorCode
  last_error_at: string
  failures: number
  retry_at: string | null
}>

/** A write of the lease, error and back-off columns (machinery: no event, `updated_at` unmoved), under the run's lease. */
export function machinery(lease: Lease, set: Machinery): PreparedOperation<void> {
  return defineOperation<void>({
    name: `${lease.kind}.lease`,
    mutates: true,
    reads: () => ({}),
    build: (_found, qc) =>
      unit({
        steps: [exists(qc, held(qc, lease)), update(qc, lease.kind, lease.id, set)],
        events: [],
        decode: () => undefined,
      }),
  })
}

/**
 * P4: `done`, `finished_at` and the event (a purge's counts from `progress` too), in one unit that also gives the lease up and asserts that
 * `progress` is as it was read. Nothing else of the record is written: an erasure's `progress`, ids and choices are the engine's and the request's.
 */
export function finish(env: InternalEnv, lease: Lease): PreparedOperation<void> {
  const at = env.now.toISOString()
  const { kind, id } = lease
  return defineOperation<void>({
    name: `${kind}.finish`,
    mutates: true,
    reads: (qc) => ({
      record: readMaybe(
        jobs(qc, kind)
          .select([...publicColumns(kind), 'job.progress'])
          .where('job.id', '=', id),
      ),
    }),
    build: (found, qc) => {
      const { progress, ...before } = found.maybe('record') as Row
      const counted = () => {
        const tallies = JSON.parse(progress as string) as Partial<PurgeCounts>
        return JSON.stringify(Object.fromEntries(PURGE_COUNT_NAMES.map((name) => [name, tallies[name] ?? 0])))
      }
      const eventId = env.newId()
      return unit({
        steps: [
          exists(
            qc,
            held(qc, lease)
              .where('job.status', '=', kind === 'purge' ? 'running' : 'queued')
              .where('job.progress', '=', progress as string),
          ),
          update(qc, kind, id, {
            status: 'done',
            ...(kind === 'purge' ? { counts: counted() } : {}),
            finished_at: at,
            updated_at: at,
            lease_until: null,
            lease_token: null,
            failures: 0,
            retry_at: null,
          }),
          statusEvent(qc, env, eventId, kind, before as Row),
        ],
        events: eventsOf(eventId, kind, id),
        decode: () => undefined,
      })
    },
  })
}

/** A refusal is thrown before the objects phase touches the store. */
const refused = (err: unknown) => err instanceof PurgeRefused || err instanceof ErasureRefused

export const codeOf = (err: unknown): JobErrorCode => {
  if (err instanceof PurgeRefused || err instanceof ErasureRefused) return err.code
  if (err instanceof ObjectStoreFailed) return 'object_store'
  // The database's own word for it (900.3).
  if (err instanceof StatementFailed && err.kind === 'foreign_key') return 'foreign_key'
  return err instanceof UnitDriftError ? 'drift' : 'internal'
}

/** The store with its failures marked as the object store's, for the error code. */
export function marked(objects: ObjectStore): ObjectStore {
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

/** What the claim needs of a caller: the binding, the definitions that let it take an erasure, and the call budget it asks first. */
export type ClaimOptions = Pick<JobRunOptions, 'binding' | 'definitions' | 'clock' | 'newId' | 'budget'>

export const executeAs = (binding: D1Binding) => ({ kind: 'internal', organizationId: binding.organizationId }) as const

/**
 * The one claim of a job, shared by `runNextJob` and the dispatcher ([[CORE930]] P3, 930.4): one unit, `COST.claim`, with room kept for `room` more
 * calls after it (the release, or the release and the create). `deferred` when the budget has no room, nothing read.
 */
export async function claimJob(
  options: ClaimOptions,
  room: number,
): Promise<
  | { outcome: 'idle' | 'held' | 'deferred' | 'backoff' }
  | { outcome: 'no_definitions'; id: string }
  | { outcome: 'claimed'; lease: Lease }
> {
  const { binding, newId, definitions } = options
  const clock = options.clock ?? (() => new Date())
  if (options.budget !== undefined && options.budget.remaining() < COST.claim + room) return { outcome: 'deferred' }
  try {
    return (
      await execute(
        binding,
        executeAs(binding),
        claim(internalEnv({ clock, ...(newId ? { newId } : {}) }), definitions !== undefined),
      )
    ).value
  } catch (err) {
    // Another run claimed, or a lease appeared, between the read and the commit.
    if (err instanceof UnitDriftError) return { outcome: 'held' }
    throw err
  }
}

/** Gives a lease up: one write guarded by the token (and `lease_until`) it holds. False, nothing written, when the record is no longer that. */
export async function releaseJobLease(binding: D1Binding, lease: Lease): Promise<boolean> {
  const identity = executeAs(binding)
  try {
    await execute(binding, identity, machinery(lease, { lease_until: null, lease_token: null }))
    return true
  } catch (err) {
    if (err instanceof UnitDriftError) return false
    throw err
  }
}

/**
 * The lease a step holds, read from the record by the token it was given: null when the record is not leased to that token (the lease was released,
 * lapsed and was claimed, or the job is done), and then the step writes nothing.
 */
export async function readLease(binding: D1Binding, kind: JobKind, id: string, token: string): Promise<Lease | null> {
  const view = (await execute(binding, executeAs(binding), leaseView({ kind, id }))).value
  if (view === null || view.token !== token || view.until === null) return null
  return { kind, id, token, until: view.until, failures: view.failures }
}

export interface RunContext {
  binding: D1Binding
  objects: ObjectStore
  definitions?: ErasureDefinitions | undefined
  clock: () => Date
  newId?: (() => string) | undefined
  budget?: BudgetView | undefined
  /** Added to every `fits`: what the caller keeps in hand beyond the model. */
  reserve?: number
  chunkSize?: number | undefined
  maxKeys?: number | undefined
  timeBudgetMs?: number | undefined
  /**
   * [[CORE930]] P1: a throw from a write under the lease itself (renewal, failure record) is not classified but escapes, for the step's retries. The runner
   * keeps today's behaviour: it is classified and recorded like any other failure.
   */
  strictWrites?: boolean
}

export type Drove =
  | { outcome: 'more'; phase: JobPhase }
  | { outcome: 'done' }
  | { outcome: 'lease_lost' }
  | { outcome: 'failed'; code: JobErrorCode }
export type JobPhase = 'rows' | 'objects'

/**
 * What the writes after an engine call must make room for: the write that ends the run or the step (`rows`, after a rows call; `objects`, after an
 * objects call, which may end in the done write), asked with the call's own cost before it starts.
 */
export interface Closing {
  rows: number
  objects: number
}

/**
 * The work under one lease, shared by `runNextJob` and the step ([[CORE930]] P3): the renewal before each engine call (P2), the calls while the time
 * budget and the call budget allow, D10's progress rule, and a failure recorded as data under the lease with D10's back-off. It does not release
 * the lease: the caller ends the run (release) or the step (keeps it) as it needs.
 */
export function leaseRun(cx: RunContext, lease: Lease) {
  const { binding, clock, newId, definitions } = cx
  const identity = executeAs(binding)
  const env = () => internalEnv({ clock, ...(newId ? { newId } : {}) })
  const write = async <T>(op: PreparedOperation<T>) => (await execute(binding, identity, op)).value
  const budget = Math.min(cx.timeBudgetMs ?? JOB_RUN_MS, JOB_RUN_MS)
  const startedAt = clock().getTime()
  const spent = () => clock().getTime() - startedAt >= budget
  const fits = (cost: number) => cx.budget === undefined || cx.budget.remaining() >= cost + (cx.reserve ?? 0)

  /**
   * Progress (929.9, 929.13): an engine call that took the job forward: a rows call that left rows to go, or an objects call that left keys to go. A call
   * that answers `rows_done` is the engine finding nothing left to remove, which every re-run of a job stuck in its objects phase answers too, so it is no
   * progress; counting it would reset the count of a job failing at its objects call on every run.
   */
  let progressed = false
  /** The failure of the last write under the lease that threw (not a drift): `strictWrites` lets it escape unclassified. */
  let writeFailure: unknown = null
  /** A write under the lease; false when it is no longer this run's, and then nothing was written. */
  const under = async (set: Machinery) => {
    // D10: a run that made progress sets the count back in its next write, whichever it is; a failure's own count (below) comes after it.
    const write_: Machinery = { ...set }
    if (progressed) {
      write_.failures ??= 0
      if (!('retry_at' in write_)) write_.retry_at = null
    }
    try {
      await write(machinery(lease, write_))
    } catch (err) {
      if (err instanceof UnitDriftError) return false
      writeFailure = err
      throw err
    }
    if (set.lease_until) lease.until = set.lease_until
    if (write_.failures !== undefined) lease.failures = write_.failures
    return true
  }
  const objects = marked(cx.objects)
  const check = leaseCheck(binding, lease, clock)
  const keys = { check, ...(cx.maxKeys ? { maxKeys: cx.maxKeys } : {}) }
  const engineOptions = { clock, ...(newId ? { newId } : {}), maxChunks: 1 }
  const engine =
    lease.kind === 'purge'
      ? {
          rows: () =>
            runPurge(binding, lease.id, { ...engineOptions, ...(cx.chunkSize ? { chunkSize: cx.chunkSize } : {}) }),
          objects: () => runPurgeObjects(binding, lease.id, objects, keys),
          keys: cx.maxKeys ?? PURGE_OBJECT_KEYS,
        }
      : {
          rows: () => runErasure(binding, lease.id, definitions!, engineOptions),
          objects: () => runErasureObjects(binding, lease.id, definitions!, objects, keys),
          keys: cx.maxKeys ?? ERASURE_OBJECT_KEYS,
        }
  const rowsCost = STEP_COST[lease.kind].rows
  const objectsCost = objectsCallCost(lease.kind, engine.keys)

  /** `onDone` is the write a caller makes when the objects call answers `done`, inside the same failure handling (the runner's done write). */
  async function drive(from: JobPhase, closing: Closing, onDone?: () => Promise<void>): Promise<Drove> {
    let phase = from
    let inObjects = false
    try {
      // The claim takes no erasure without definitions; a step may meet one when the schema file went invalid since.
      if (lease.kind === 'erasure' && definitions === undefined) throw new Error('no definitions')
      while (!spent()) {
        // The renewal, the call, and the write that ends the run or the step after it.
        const next = phase === 'rows' ? rowsCost + closing.rows : objectsCost + closing.objects
        if (!fits(COST.renew + next)) break
        if (!(await under({ lease_until: until(clock()) }))) return { outcome: 'lease_lost' }
        inObjects = phase === 'objects'
        if (phase === 'rows') {
          if ((await engine.rows()).phase === 'rows_done') phase = 'objects'
          else progressed = true
          continue
        }
        const answer = await engine.objects()
        inObjects = false
        // The check was refused: no delete was sent after it, and the lease is not this run's to write under.
        if (answer.phase === 'lease_lost') return { outcome: 'lease_lost' }
        if (answer.phase === 'done') {
          if (onDone) {
            if (!fits(COST.finish)) break
            await onDone()
          }
          return { outcome: 'done' }
        }
        if (answer.phase === 'objects') progressed = true
        else phase = 'rows'
      }
    } catch (err) {
      if (cx.strictWrites && err === writeFailure) throw err
      const code = codeOf(err)
      // Any failure of an objects call but a refusal may leave a delete in flight.
      const keep = inObjects && !refused(err)
      // D10, 929.2: the back-off counts from when this run's lease ends: its time kept after an objects call, the failure's own when it is given up.
      const failures = lease.failures + 1
      const failedAt = clock()
      const retryAt = new Date(
        (keep ? Date.parse(lease.until) : failedAt.getTime()) + backoffMs(failures),
      ).toISOString()
      // A kept lease clears the token and keeps `lease_until`, so the failure is never also `lapsed` (929.3).
      const recorded = await under({
        last_error_code: code,
        last_error_at: failedAt.toISOString(),
        failures,
        retry_at: retryAt,
        lease_token: null,
        ...(keep ? {} : { lease_until: null }),
      })
      return recorded ? { outcome: 'failed', code } : { outcome: 'lease_lost' }
    }
    return { outcome: 'more', phase }
  }
  return {
    drive,
    under,
    env,
    write,
    get progressed() {
      return progressed
    },
  }
}

/**
 * Does at most one job's work. A failure of the engine or of the done write is not thrown: its code is recorded on the record under the lease
 * and answered. A database failure while claiming or while recording is thrown; the lease then lapses by itself.
 */
export async function runNextJob(options: JobRunOptions): Promise<JobRunResult> {
  const clock = options.clock ?? (() => new Date())
  // The claim keeps room to give the lease up again.
  const claimed = await claimJob(options, COST.release)
  if (claimed.outcome === 'no_definitions') return { outcome: 'no_definitions', kind: 'erasure', job_id: claimed.id }
  if (claimed.outcome !== 'claimed') return { outcome: claimed.outcome }
  const lease = claimed.lease
  const job = { kind: lease.kind, job_id: lease.id }
  const run = leaseRun({ ...options, clock }, lease)
  const drove = await run.drive('rows', { rows: COST.release, objects: COST.finish }, () =>
    run.write(finish(run.env(), lease)),
  )
  if (drove.outcome === 'done') return { outcome: 'done', ...job }
  if (drove.outcome === 'lease_lost') return { outcome: 'lease_lost', ...job }
  if (drove.outcome === 'failed') return { outcome: 'failed', ...job, code: drove.code }
  return (await run.under({ lease_until: null, lease_token: null }))
    ? { outcome: 'running', ...job }
    : { outcome: 'lease_lost', ...job }
}
