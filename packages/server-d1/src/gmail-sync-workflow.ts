// The Workflow of one sync run ([[CHN5]] D11, D34): a mail run, or with `stream: 'calendar'` a calendar run ([[CHN986]] 986.4; an instance with no
// stream is a mail run). It imports `cloudflare:workers`, so only the Worker bundle loads it; the orchestrators are `runGmailSyncWorkflow` and
// `runCalendarSyncWorkflow` in `@vibase/api` (Node-safe, tested with the workerd step shim), reached through the composition.
import { WorkflowEntrypoint } from 'cloudflare:workers'
import { CALENDAR_STREAM } from '@vibase/api'
import type {
  CalendarSyncSummary,
  GmailSyncParams,
  GmailSyncSummary,
  WorkflowEventLike,
  WorkflowStepLike,
} from '@vibase/api'
import type { D1WorkerEnv } from './compose.js'

export class GmailSyncWorkflow extends WorkflowEntrypoint<D1WorkerEnv, GmailSyncParams> {
  async run(
    event: WorkflowEventLike<GmailSyncParams>,
    step: WorkflowStepLike,
  ): Promise<GmailSyncSummary | CalendarSyncSummary> {
    const { workerFor } = await import('./instance.js')
    const worker = workerFor(this.env)
    return event.payload.stream === CALENDAR_STREAM
      ? worker.runCalendarSyncWorkflow(event, step)
      : worker.runGmailSyncWorkflow(event, step)
  }
}
