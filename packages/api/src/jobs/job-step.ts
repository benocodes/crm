// [[CORE930]] ([[CORE919]] D4, D5, D9, D10): the body of one Workflow step. It runs under the lease the dispatcher claimed (the token comes in the
// instance's params), renews it before each engine call and makes calls while the step's call budget (the caller's budget view, less
// `JOB_STEP_RESERVE`) and `JOB_RUN_MS` allow, each asked for before it starts. It returns plain data only. The work itself, the progress rule and the
// failure record are `leaseRun`'s in `job-runner.ts`, which only the step drives; the dispatcher shares the claim (`claimJob`) alone (930.4).
//
//  - `more`: the budget or the time ran out with work left; the lease is kept for the next step (a step that made progress renews once more, so D10's
//    reset reaches the record). `phase` is where the next step starts.
//  - `done`: the objects call found nothing left; `finishJob` (the orchestrator's `finish` step) writes the done record.
//  - `failed`: an engine failure, recorded under the lease with D10's back-off (kept lease after an objects call, released otherwise), as data. A throw
//    from a write under the lease itself is not classified: it escapes to the step's retries (930.2).
//  - `lease_lost`: the record is not leased to this token (the lease was released, taken, or the job is done), or a renewal or an objects call's check
//    found it so; nothing is written. A step retried after its failure record or finish committed lands here, and the record stands: that is by design,
//    not a second write to add.
import { UnitDriftError, execute, type D1Binding } from '@vibase/storage'
import type { ErasureDefinitions } from '../erasures/classify.js'
import type { ObjectStore } from '../objects/store.js'
import { internalEnv } from '../storage/internal.js'
import type { BudgetView } from '../webhooks/budget.js'
import type { JobParams } from './job-dispatch.js'
import {
  COST,
  STEP_COST,
  executeAs,
  finish,
  leaseRun,
  objectsCallCost,
  readLease,
  until,
  type JobErrorCode,
  type JobKind,
  type JobPhase,
} from './job-runner.js'

export type { JobPhase }

/**
 * What a step keeps in hand beyond its model: the runtime's own reads while it resolves, and slack against a call that costs a query more than its
 * measured shape. Taken off the step's budget view before any call is asked for.
 */
export const JOB_STEP_RESERVE = 3
/**
 * The most recorded keys one objects call takes, sized at the floor of `CRON_TICK_BUDGET` (50, `webhooks/budget.ts`, 930.3): the step's lease read (1),
 * the renewal (1), the call (the erasure's 8 beside a list per key) and the write that ends the step (1) within 50 less `JOB_STEP_RESERVE`: the erasure
 * bounds it at 36. A larger budget runs more calls in a step, not bigger ones.
 */
export const JOB_STEP_MAX_KEYS = 36
/** The one write that ends a step: the renewal that carries a progress reset. */
const CLOSING = 1

export interface JobStepRuntime {
  binding: D1Binding
  objects: ObjectStore
  /** Absent: an erasure step records a failure (`internal`) and the job backs off. */
  definitions?: ErasureDefinitions | undefined
  clock?: () => Date
  newId?: () => string
  /** What this step has left, fresh for each step: the composition's counting binding and store spend it. */
  budget?: BudgetView | undefined
  timeBudgetMs?: number | undefined
  chunkSize?: number | undefined
  maxKeys?: number | undefined
}

export interface JobStepResult {
  outcome: 'more' | 'done' | 'failed' | 'lease_lost'
  phase: JobPhase
  code?: JobErrorCode
}

/** What a step asks for before a call of this phase: the renewal, the call (an objects call over `keys` recorded keys) and the write that ends the step. */
export const jobStepCost = (kind: JobKind, phase: JobPhase, keys: number): number =>
  COST.renew + (phase === 'rows' ? STEP_COST[kind].rows : objectsCallCost(kind, keys)) + CLOSING

export async function runJobStep(rt: JobStepRuntime, params: JobParams, phase: JobPhase): Promise<JobStepResult> {
  const clock = rt.clock ?? (() => new Date())
  const lease = await readLease(rt.binding, params.kind, params.job_id, params.token)
  if (lease === null) return { outcome: 'lease_lost', phase }
  const run = leaseRun({ ...rt, clock, reserve: JOB_STEP_RESERVE, maxKeys: rt.maxKeys ?? JOB_STEP_MAX_KEYS }, lease)
  const drove = await run.drive(phase, { rows: CLOSING, objects: CLOSING })
  switch (drove.outcome) {
    case 'done':
      return { outcome: 'done', phase: 'objects' }
    case 'lease_lost':
      return { outcome: 'lease_lost', phase }
    case 'failed':
      return { outcome: 'failed', phase, code: drove.code }
    case 'more':
      // The write that carries D10's reset when the step ended right after progress.
      if (run.progressed && !(await run.under({ lease_until: until(clock()) })))
        return { outcome: 'lease_lost', phase: drove.phase }
      return { outcome: 'more', phase: drove.phase }
  }
}

/** The done write (the existing finish unit) of the instance's `finish` step. A retry after it committed finds the token cleared and writes nothing. */
export async function finishJob(rt: JobStepRuntime, params: JobParams): Promise<{ outcome: 'done' | 'lease_lost' }> {
  const clock = rt.clock ?? (() => new Date())
  const lease = await readLease(rt.binding, params.kind, params.job_id, params.token)
  if (lease === null) return { outcome: 'lease_lost' }
  try {
    await execute(
      rt.binding,
      executeAs(rt.binding),
      finish(internalEnv({ clock, ...(rt.newId ? { newId: rt.newId } : {}) }), lease),
    )
  } catch (err) {
    if (err instanceof UnitDriftError) return { outcome: 'lease_lost' }
    throw err
  }
  return { outcome: 'done' }
}
