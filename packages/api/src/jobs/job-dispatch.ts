// [[CORE930]] ([[CORE919]] D2): the dispatcher. It claims the next purge or erasure under the existing lease (the same claim the runner makes, one unit,
// `COST.claim`) and starts one Workflow instance for it, `job-<token>-0`, on a binding it is given. The instance works the job under that lease
// (`runJobWorkflow`); the dispatcher itself never runs an engine call. Called by the tick's job stage and by the after-commit dispatch of the two requests ([[CORE941]]).
//
// Outcomes: `started` (an instance exists for the claimed job, a new one or the one that was already there), `create_failed` (the lease was released by
// one write guarded by the token it minted; a lease changed since is left alone), and the claim's own `idle`, `held`, `deferred`, `backoff` and
// `no_definitions`, which start nothing and write nothing beyond a `lapsed` record the claim made (900.4, 929.4).
import type { D1Binding } from '@vibase/storage'
import type { ErasureDefinitions } from '../erasures/classify.js'
import type { BudgetView } from '../webhooks/budget.js'
import { COST, claimJob, releaseJobLease, type JobKind, type JobPhase } from './job-runner.js'

/** What an instance is started with: plain data, never a row, a client or a secret beyond the lease token the instance must present. */
export interface JobParams {
  kind: JobKind
  job_id: string
  token: string
  seq: number
  /** [[CORE941]] 941.1: where the chain's last step ended; absent (an instance the dispatcher created) means `rows`. */
  phase?: JobPhase
}
/** The Workflow binding (`JOBS`), as far as the jobs need it: `create`, and `get` for the fallback of `createInstance`. */
export interface JobInstances {
  create(options: { id: string; params: JobParams }): Promise<unknown>
  get(id: string): Promise<unknown>
}

/** One instance per (token, seq): the id is the dedupe key (`cloudflare-workflows`, "Instance id as the dedupe key"). */
export const jobInstanceId = (token: string, seq: number) => `job-${token}-${seq}`

export type JobDispatchResult =
  | { outcome: 'idle' | 'held' | 'deferred' | 'backoff' }
  | { outcome: 'no_definitions'; kind: 'erasure'; job_id: string }
  | { outcome: 'started'; kind: JobKind; job_id: string; instance_id: string }
  | { outcome: 'create_failed'; kind: JobKind; job_id: string }

export interface JobDispatchOptions {
  binding: D1Binding
  /** The binding the caller counts: a create is one of its budget. */
  jobs: JobInstances
  /** Absent (the attached schema file is invalid): no erasure is claimed. */
  definitions?: ErasureDefinitions | undefined
  clock?: () => Date
  newId?: () => string
  /** What the caller has left in D1 queries plus Workflow and R2 calls: asked before the claim, for the claim, the create and the release. */
  budget?: BudgetView | undefined
  /** One line, never a message, a key or an address: the code of what failed. */
  log?: (line: string) => void
}

/**
 * Creates the instance. "Already exists" is success: by a loose message match, and, for any other error, by `get(id)` finding the instance (it exists, so
 * the work is started; `get` throwing means it is not). Miniflare accepts a duplicate id and never throws it. `canGet` (asked after the create failed) false skips the extra call:
 * the error is the original one.
 */
export async function createInstance(
  jobs: JobInstances,
  params: JobParams,
  canGet: boolean | (() => boolean) = true,
): Promise<void> {
  const id = jobInstanceId(params.token, params.seq)
  try {
    await jobs.create({ id, params })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (/already[ _.-]*exist/i.test(message)) return
    if (typeof canGet === 'function' ? canGet() : canGet) {
      try {
        await jobs.get(id)
        return
      } catch {
        // Not there: the create failed.
      }
    }
    throw err
  }
}

export async function dispatchJob(options: JobDispatchOptions): Promise<JobDispatchResult> {
  // The claim keeps room for the create and for giving the lease up again.
  const claimed = await claimJob(options, COST.release + 1)
  if (claimed.outcome === 'no_definitions') return { outcome: 'no_definitions', kind: 'erasure', job_id: claimed.id }
  if (claimed.outcome !== 'claimed') return { outcome: claimed.outcome }
  const { lease } = claimed
  const job = { kind: lease.kind, job_id: lease.id }
  const params: JobParams = { ...job, token: lease.token, seq: 0 }
  try {
    // The fallback `get` is one more call, made (after the create failed) only when the budget holds it and the release still.
    const room = () => options.budget === undefined || options.budget.remaining() >= 1 + COST.release
    await createInstance(options.jobs, params, room)
    return { outcome: 'started', ...job, instance_id: jobInstanceId(lease.token, 0) }
  } catch (err) {
    // The code of the error, never its message (which may carry a key or an address).
    const code =
      typeof (err as { code?: unknown })?.code === 'string'
        ? (err as { code: string }).code
        : err instanceof Error
          ? err.name
          : 'unknown'
    options.log?.(`job dispatch: the instance was not created (${code.replace(/[^\w.:-]/g, '_').slice(0, 64)})`)
    // One write guarded by the token this dispatch minted: a lease changed since is left as it is.
    await releaseJobLease(options.binding, lease)
    return { outcome: 'create_failed', ...job }
  }
}
