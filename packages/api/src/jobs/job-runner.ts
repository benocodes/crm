// [[CHN860]] ([[CHN857]] §E), [[CORE900]] ([[CORE875]] D24): the job runner. Purges (`connection_purges`) and erasures (`erasures`) are ONE queue. One
// call does at most one job's work: it claims the oldest record of either kind that is not `done` (`created_at`, then `id`), drives that kind's engine
// through its two phases within a time budget and, when given one, a call budget, and writes the record's status and events (and a purge's counts).
// DESTRUCTIVE through the engines. Its two callers are the job stage of the minute cron (`railScheduled`, [[CHN868]]) and the kick a purge request
// registers on `waitUntil` ([[CHN870]]; 860.18, pinned by `job-runner-callers.test.ts`).
//
// What it guarantees to the engines (864.17, 864.23 to 864.25, 879.20):
//   - one job at a time in the workspace, of either kind: only the oldest unfinished record is worked, and no claim while any record of either table
//     is leased. A failed or unfinished job stays the oldest and blocks every younger one (P1);
//   - one run of it at a time: a claim writes a fresh token and `lease_until`; every later write of the run asserts both unchanged, and the lease
//     is renewed before each engine call (P2). Before each R2 delete call of an objects call the run reads its record and sends nothing unless the
//     token is its own with `JOB_DELETE_MARGIN_MS` left ([[CORE928]] D8): a delete that was sent is over, or lands, before the lease lapses;
//   - an objects phase runs only after the rows phase answered `rows_done`; `progress` is never written here and no job row is deleted (P3).
//
// The lease is kept, not released, after a failed objects call: its R2 delete may still take effect, and a later run that deleted the same key,
// forgot it and let capture write it again would lose the new object to that late delete. It lapses after `JOB_LEASE_MS`. A run whose check was
// refused ends `lease_lost` and writes nothing: the lease is another run's, or lapses by itself.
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
const COST = { claim: 2, renew: 1, key: 1, finish: 2, release: 1 }
/**
 * Per kind. A purge's rows call is what is next, the chunk's reads, its commit and what is next again. An erasure's, with one chunk, is up to 12
 * queries (893.28, as `engine-driver`'s BATCHES pins); among them the scan for links to removed records, which is one query with no bound on the rows
 * it reads: this table counts D1 queries, not rows. An objects call of a purge costs 7 beside its lists (measured with the real check, `purge-stage.test.ts`): what is next, the pending keys, the
 * lease check (one D1 read), the delete call, the forget unit and what is left. An erasure's costs 8 (`erasure-stage.test.ts`): it also reads the record.
 */
const STEP_COST = { purge: { rows: 4, objects: 7 }, erasure: { rows: 12, objects: 8 } }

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
  | 'internal'

export type JobRunResult =
  /**
   * `idle`: no unfinished job. `held`: another run holds a lease, or won the claim. `deferred`: the call budget has no room to claim, so nothing
   * was even read. Nothing was written.
   */
  | { outcome: 'idle' | 'held' | 'deferred' }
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

interface Lease {
  kind: JobKind
  id: string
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

type Claim =
  | { outcome: 'idle' | 'held' }
  | { outcome: 'no_definitions'; id: string }
  | { outcome: 'claimed'; lease: Lease }

/**
 * P1, P2: the oldest unfinished record of either kind, claimed only while no record of either kind is leased. A `queued` purge starts `running` in
 * the same unit; an erasure has no such status, so its claim writes the lease alone and emits nothing (900.2).
 */
function claim(env: InternalEnv, erasuresAllowed: boolean): PreparedOperation<Claim> {
  const now = env.now.toISOString()
  const oldest = (qc: QueryContext, kind: JobKind) =>
    readMaybe(
      jobs(qc, kind)
        .select([...publicColumns(kind), 'job.lease_until', 'job.lease_token'])
        .where('job.status', '<>', 'done')
        .orderBy('job.created_at')
        .orderBy('job.id')
        .limit(1),
    )
  const live = (qc: QueryContext, kind: JobKind) => jobs(qc, kind).where('job.lease_until', '>', now)
  return defineOperation<Claim>({
    name: 'job.claim',
    mutates: true,
    reads: (qc) => ({
      purge: oldest(qc, 'purge'),
      erasure: oldest(qc, 'erasure'),
      leasedPurge: readAll(live(qc, 'purge').select('job.id').limit(1)),
      leasedErasure: readAll(live(qc, 'erasure').select('job.id').limit(1)),
    }),
    build: (found, qc) => {
      const answer = (value: Claim) => unit<Claim>({ steps: [], events: [], decode: () => value })
      const age = (row: Row) => `${row.created_at as string} ${row.id as string}`
      const [next] = (['purge', 'erasure'] as const)
        .flatMap((kind) => {
          const row = found.maybe(kind) as Row | null
          return row ? [{ kind, row }] : []
        })
        .sort((a, b) => (age(a.row) < age(b.row) ? -1 : 1))
      if (!next) return answer({ outcome: 'idle' })
      if (found.all('leasedPurge').length > 0 || found.all('leasedErasure').length > 0)
        return answer({ outcome: 'held' })
      const { kind, row } = next
      const { lease_until: readUntil, lease_token: readToken, ...before } = row
      const id = before.id as string
      if (kind === 'erasure' && !erasuresAllowed) return answer({ outcome: 'no_definitions', id })
      const lease: Lease = { kind, id, token: env.newId(), until: until(env.now) }
      const starts = kind === 'purge' && before.status === 'queued'
      const eventId = env.newId()
      const asRead = jobs(qc, kind)
        .where('job.id', '=', id)
        .where('job.status', '=', before.status as 'queued' | 'running')
        .where(sql<SqlBool>`"job"."lease_token" is ${readToken}`)
        .where(sql<SqlBool>`"job"."lease_until" is ${readUntil}`)
      const steps: Step[] = [
        exists(qc, asRead),
        none(qc, live(qc, kind).where('job.id', '<>', id)),
        none(qc, live(qc, OTHER_KIND[kind])),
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
function leaseView(lease: Lease): PreparedOperation<{ token: string | null; until: string | null } | null> {
  return defineOperation<{ token: string | null; until: string | null } | null>({
    name: `${lease.kind}.lease_view`,
    mutates: false,
    reads: (qc) => ({
      record: readMaybe(
        jobs(qc, lease.kind).select(['job.lease_token', 'job.lease_until']).where('job.id', '=', lease.id),
      ),
    }),
    build: (found) =>
      unit({
        steps: [],
        events: [],
        decode: () => {
          const row = found.maybe('record') as Row | null
          return row ? { token: row.lease_token as string | null, until: row.lease_until as string | null } : null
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
    const view = (await execute(binding, identity, leaseView(lease as Lease))).value
    return (
      view !== null &&
      view.token === lease.token &&
      view.until !== null &&
      Date.parse(view.until) - clock().getTime() >= JOB_DELETE_MARGIN_MS
    )
  }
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
function finish(env: InternalEnv, lease: Lease): PreparedOperation<void> {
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

const codeOf = (err: unknown): JobErrorCode => {
  if (err instanceof PurgeRefused || err instanceof ErasureRefused) return err.code
  if (err instanceof ObjectStoreFailed) return 'object_store'
  // The database's own word for it (900.3).
  if (err instanceof StatementFailed && err.kind === 'foreign_key') return 'foreign_key'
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
 * Does at most one job's work. A failure of the engine or of the done write is not thrown: its code is recorded on the record under the lease
 * and answered. A database failure while claiming or while recording is thrown; the lease then lapses by itself.
 */
export async function runNextJob(options: JobRunOptions): Promise<JobRunResult> {
  const { binding, chunkSize, maxKeys, newId, definitions } = options
  const clock = options.clock ?? (() => new Date())
  const identity = { kind: 'internal', organizationId: binding.organizationId } as const
  const env = () => internalEnv({ clock, ...(newId ? { newId } : {}) })
  const write = async <T>(op: PreparedOperation<T>) => (await execute(binding, identity, op)).value
  const budget = Math.min(options.timeBudgetMs ?? JOB_RUN_MS, JOB_RUN_MS)
  const startedAt = clock().getTime()
  const spent = () => clock().getTime() - startedAt >= budget
  const fits = (cost: number) => options.budget === undefined || options.budget.remaining() >= cost

  // The claim keeps room to give the lease up again.
  if (!fits(COST.claim + COST.release)) return { outcome: 'deferred' }
  let claimed: Claim
  try {
    claimed = await write(claim(env(), definitions !== undefined))
  } catch (err) {
    // Another run claimed, or a lease appeared, between the read and the commit.
    if (err instanceof UnitDriftError) return { outcome: 'held' }
    throw err
  }
  if (claimed.outcome === 'no_definitions') return { outcome: 'no_definitions', kind: 'erasure', job_id: claimed.id }
  if (claimed.outcome !== 'claimed') return { outcome: claimed.outcome }
  const lease = claimed.lease
  const job = { kind: lease.kind, job_id: lease.id }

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
  const engineOptions = { clock, ...(newId ? { newId } : {}), maxChunks: 1 }
  const objects = marked(options.objects)
  const check = leaseCheck(binding, lease, clock)
  const keys = { check, ...(maxKeys ? { maxKeys } : {}) }
  const engine =
    lease.kind === 'purge'
      ? {
          rows: () => runPurge(binding, lease.id, { ...engineOptions, ...(chunkSize ? { chunkSize } : {}) }),
          objects: () => runPurgeObjects(binding, lease.id, objects, keys),
          keys: maxKeys ?? PURGE_OBJECT_KEYS,
        }
      : {
          // The claim takes no erasure without definitions.
          rows: () => runErasure(binding, lease.id, definitions!, engineOptions),
          objects: () => runErasureObjects(binding, lease.id, definitions!, objects, keys),
          keys: maxKeys ?? ERASURE_OBJECT_KEYS,
        }
  const rowsCost = STEP_COST[lease.kind].rows
  const objectsCost = objectsCallCost(lease.kind, engine.keys)

  let phase: 'rows' | 'objects' = 'rows'
  let inObjects = false
  try {
    while (!spent()) {
      // The renewal, the call, and the write that ends the run after it (an objects call may end in the done write).
      const next = phase === 'rows' ? rowsCost + COST.release : objectsCost + COST.finish
      if (!fits(COST.renew + next)) break
      if (!(await under({ lease_until: until(clock()) }))) return { outcome: 'lease_lost', ...job }
      inObjects = phase === 'objects'
      if (phase === 'rows') {
        if ((await engine.rows()).phase === 'rows_done') phase = 'objects'
        continue
      }
      const answer = await engine.objects()
      inObjects = false
      // The check was refused: no delete was sent after it, and the lease is not this run's to write under.
      if (answer.phase === 'lease_lost') return { outcome: 'lease_lost', ...job }
      if (answer.phase === 'done') {
        if (!fits(COST.finish)) break
        await write(finish(env(), lease))
        return { outcome: 'done', ...job }
      }
      if (answer.phase !== 'objects') phase = 'rows'
    }
  } catch (err) {
    const code = codeOf(err)
    // Any failure of an objects call but a refusal may leave a delete in flight.
    const keep = inObjects && !refused(err)
    const recorded = await under({
      last_error_code: code,
      last_error_at: clock().toISOString(),
      ...(keep ? {} : release),
    })
    return recorded ? { outcome: 'failed', ...job, code } : { outcome: 'lease_lost', ...job }
  }
  return (await under(release)) ? { outcome: 'running', ...job } : { outcome: 'lease_lost', ...job }
}
