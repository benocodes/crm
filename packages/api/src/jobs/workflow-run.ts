// [[CORE930]] stub (red commit): replaced by the implementation.
import type { WorkflowEventLike, WorkflowStepLike } from '../sync/workflow-run.js'
import type { JobInstances, JobParams } from './job-dispatch.js'
import type { JobStepRuntime } from './job-step.js'

export const JOB_STEPS_PER_INSTANCE = 200
export const JOB_STEP_CONFIG = { retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' as const } }
export interface JobWorkflowRuntime extends JobStepRuntime {
  jobs: JobInstances
  stepsPerInstance?: number
}
export interface JobWorkflowSummary {
  end: 'done' | 'failed' | 'lease_lost' | 'chained'
  steps: number
}
export async function runJobWorkflow(
  _event: WorkflowEventLike<JobParams>,
  _step: WorkflowStepLike,
  _resolve: () => Promise<JobWorkflowRuntime> | JobWorkflowRuntime,
): Promise<JobWorkflowSummary> {
  throw new Error('not implemented')
}
