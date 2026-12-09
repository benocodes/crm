// [[CORE930]] ([[CORE919]] D1, D6): the Node-safe orchestrator of one job's Workflow instance (the `runGmailSyncWorkflow` shape). The workerd class that
// calls it, its `worker.ts` export and the composition's `runJobWorkflow` are [[CORE931]]'s; tests pass the workerd step shim.
//
// Rules this file keeps (`cloudflare-workflows`): every step re-resolves its runtime from `resolve()` (a fresh call budget with it) and reads the clock
// inside the step; every return is plain data (outcomes, a phase, a count); a business failure crosses the step boundary as a return value, never as an
// error class. Step names are unique per instance: `run-<n>`, then `finish` or `chain`.
//
// The instance works a job it was handed: the lease belongs to `params.token`, taken by the dispatcher (or the previous instance of the chain) and kept
// across instances. After `JOB_STEPS_PER_INSTANCE` run steps a `chain` step creates `job-<token>-<seq + 1>` with the same token and ends, the lease held.
import type { WorkflowEventLike, WorkflowStepLike, StepConfig } from '../sync/workflow-run.js'
import { createInstance, type JobInstances, type JobParams } from './job-dispatch.js'
import { finishJob, runJobStep, type JobPhase, type JobStepResult, type JobStepRuntime } from './job-step.js'

/**
 * Run steps one instance takes before it hands over (930.11, 930.22). Every step an instance can take is under Free's 1,024 with each retried at most its limit:
 * `(JOB_STEPS_PER_INSTANCE + 1) * (retries + 1)` (the `+ 1` is the one `finish` or `chain` step; a failure is recorded inside a run step), pinned.
 */
export const JOB_STEPS_PER_INSTANCE = 200

/** A step is a few engine calls (up to `JOB_RUN_MS`); a database blip is retried, a business failure is data. */
export const JOB_STEP_CONFIG = {
  retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' as const },
  timeout: '2 minutes',
} satisfies StepConfig & { retries: { limit: number; delay: string; backoff: 'exponential' } }

export interface JobWorkflowRuntime extends JobStepRuntime {
  jobs: JobInstances
}
export interface JobWorkflowSummary {
  end: 'done' | 'failed' | 'lease_lost' | 'chained'
  /** The steps this instance ran, `finish` or `chain` included. */
  steps: number
}

export async function runJobWorkflow(
  event: WorkflowEventLike<JobParams>,
  step: WorkflowStepLike,
  resolve: () => Promise<JobWorkflowRuntime> | JobWorkflowRuntime,
  /** Overrides `JOB_STEPS_PER_INSTANCE`, for tests that chain. An argument, so `resolve()` is only ever called inside a step (a replay re-runs what is outside). */
  options: { stepsPerInstance?: number } = {},
): Promise<JobWorkflowSummary> {
  const params = event.payload
  const limit = options.stepsPerInstance ?? JOB_STEPS_PER_INSTANCE
  // 941.1: a chained instance resumes at the phase its predecessor ended in; one the dispatcher created has none and starts at the rows.
  let phase: JobPhase = params.phase ?? 'rows'
  let steps = 0
  for (let n = 0; n < limit; n++) {
    const answer: JobStepResult = await step.do(`run-${n}`, JOB_STEP_CONFIG, async () =>
      runJobStep(await resolve(), params, phase),
    )
    steps++
    phase = answer.phase
    if (answer.outcome === 'failed' || answer.outcome === 'lease_lost') return { end: answer.outcome, steps }
    if (answer.outcome === 'done') {
      const finished = await step.do('finish', JOB_STEP_CONFIG, async () => finishJob(await resolve(), params))
      return { end: finished.outcome === 'done' ? 'done' : 'lease_lost', steps: steps + 1 }
    }
  }
  const next: JobParams = { ...params, seq: params.seq + 1, phase }
  await step.do('chain', JOB_STEP_CONFIG, async () => {
    await createInstance((await resolve()).jobs, next)
    return { id: next.seq }
  })
  return { end: 'chained', steps: steps + 1 }
}
