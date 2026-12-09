// The Workflow of one job's run ([[CORE919]] D1, [[CORE931]]). It imports `cloudflare:workers`, so only the Worker bundle loads it; the orchestrator itself is
// `runJobWorkflow` in `@vibase/api` (Node-safe, tested with the workerd step shim), reached through the composition. Like `GmailSyncWorkflow`, it loads the
// composition inside `run()`; the runtime is resolved by the composition only inside each step (931 P1, `cloudflare-workflows` Anti-patterns).
import { WorkflowEntrypoint } from 'cloudflare:workers'
import type { JobParams, JobWorkflowSummary, WorkflowEventLike, WorkflowStepLike } from '@vibase/api'
import type { D1WorkerEnv } from './compose.js'

export class JobWorkflow extends WorkflowEntrypoint<D1WorkerEnv, JobParams> {
  async run(event: WorkflowEventLike<JobParams>, step: WorkflowStepLike): Promise<JobWorkflowSummary> {
    const { workerFor } = await import('./instance.js')
    return workerFor(this.env).runJobWorkflow(event, step)
  }
}
