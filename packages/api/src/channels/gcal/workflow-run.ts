// [[CHN985]] ([[CHN983]] D14): one connection's calendar run, the Node-safe orchestrator (the `runGmailSyncWorkflow` shape). The composition builds its
// runtime; `dispatch.ts` starts it, through the sync Workflow class's `stream: 'calendar'` branch ([[CHN986]]).
//
// Rules this file keeps (`cloudflare-workflows`): the run id is captured by the `seed` step; every step re-resolves its runtime (a fresh call budget
// with it), passes the migration gate and returns plain data; a business failure crosses the step boundary as a return value. Step names are unique per
// instance: `seed`, `claim`, `page-<n>`, then `wait` if Google asked for one, and `finish` or `release`.
//
// A page that does not fit one step's budget takes several (985.2). A run ends only at a page boundary (985.3): after `CALENDAR_MAX_PAGES` pages, or
// once it has taken `CALENDAR_RUN_STEPS` page steps; the next run resumes from the stored cursor.
import type { Role, ScopePolicy } from '../../auth/roles.js'
import {
  ownerAdmitted,
  type StepConfig,
  type WorkflowEventLike,
  type WorkflowStepLike,
} from '../../sync/workflow-run.js'
import type { BudgetView } from '../../webhooks/budget.js'
import { markConnectionStatus } from '../gmail/sync.js'
import { claimCalendarLease, loadCalendarConnection, releaseCalendarLease } from './state.js'
import {
  calendarSyncStep,
  type CalendarStepResult,
  type CalendarSyncDeps,
  type PageContinuation,
  type StepCounts,
} from './sync.js'

export interface CalendarSyncParams {
  connection_id: string
}
/** What every step re-resolves; none of it is ever returned from a step. */
export interface CalendarSyncRuntime {
  sync: CalendarSyncDeps
  /** Throws retryably while the database is `behind`. */
  gate: () => Promise<void>
  /** As the mail run's ([[CHN5]] D33). */
  roleOf: ((authSubject: string) => Promise<Role | null>) | null
  policy: ScopePolicy
  declaredScopes: readonly string[]
  /** What this step may still spend, in storage calls and outbound requests. Absent: a step takes a whole page. */
  budget?: BudgetView
}
export type CalendarSyncEnd =
  | 'complete'
  /** Stopped at a page boundary with pages left. */
  | 'capped'
  | 'held'
  | 'inactive'
  | 'suspended'
  | 'reauth'
  | 'lease_lost'
  | 'failed'
export interface CalendarSyncSummary extends StepCounts {
  end: CalendarSyncEnd
  /** Pages completed. */
  pages: number
  /** The code recorded, when `end` is `failed`. */
  code?: string
}

export const CALENDAR_MAX_PAGES = 10
/** Page steps after which a run starts no further page: a page of crowded events takes many. */
export const CALENDAR_RUN_STEPS = 150
/**
 * The most page steps an instance takes, whatever the pages hold. With `seed`, `claim`, one sleep and the terminal step, each retried at most its
 * limit, that is under the 1,024 steps of a Free instance.
 */
export const CALENDAR_MAX_PAGE_STEPS = 240
/** Shorter than the lease, so a step that outlives its timeout cannot outlive its lease. */
export const CALENDAR_STEP = {
  retries: { limit: 3, delay: '10 seconds', backoff: 'exponential' as const },
  timeout: '4 minutes',
} satisfies StepConfig

type Claim = { claimed: true } | { claimed: false; reason: 'held' | 'inactive' | 'suspended' }

/** The connection must still be one that syncs its calendar, its owner admitted (else `suspended`, one event), and the lease free. */
async function claim(rt: CalendarSyncRuntime, connectionId: string, runId: string): Promise<Claim> {
  const connection = await loadCalendarConnection(rt.sync, connectionId)
  if (!connection?.eligible) return { claimed: false, reason: 'inactive' }
  if (!(await ownerAdmitted(rt, rt.sync, connection.ownerId))) {
    await markConnectionStatus(rt.sync, connectionId, connection.ownerId, 'suspended', 'owner_not_admitted', {
      onMailState: false,
    })
    return { claimed: false, reason: 'suspended' }
  }
  if (!(await claimCalendarLease(rt.sync, connectionId, connection.ownerId, runId)))
    return { claimed: false, reason: 'held' }
  return { claimed: true }
}

export async function runCalendarSyncWorkflow(
  event: WorkflowEventLike<CalendarSyncParams>,
  step: WorkflowStepLike,
  resolve: () => Promise<CalendarSyncRuntime> | CalendarSyncRuntime,
  /** Overrides `CALENDAR_RUN_STEPS`, for tests. */
  options: { runSteps?: number } = {},
): Promise<CalendarSyncSummary> {
  const connectionId = event.payload.connection_id
  const runSteps = options.runSteps ?? CALENDAR_RUN_STEPS
  const gated = async (): Promise<CalendarSyncRuntime> => {
    const rt = await resolve()
    await rt.gate()
    return rt
  }
  const summary: CalendarSyncSummary = { end: 'complete', pages: 0, taken: 0, updated: 0, unchanged: 0, failed: 0 }

  const { run_id: runId } = await step.do('seed', CALENDAR_STEP, async () => ({ run_id: (await gated()).sync.newId() }))
  const claimed = await step.do('claim', CALENDAR_STEP, async () => claim(await gated(), connectionId, runId))
  if (!claimed.claimed) return { ...summary, end: claimed.reason }

  const end = async (name: 'finish' | 'release', how: Partial<CalendarSyncSummary>): Promise<CalendarSyncSummary> => {
    await step.do(name, CALENDAR_STEP, async () => {
      await releaseCalendarLease((await gated()).sync, connectionId, runId, name === 'finish')
      return { released: true }
    })
    return { ...summary, ...how }
  }
  const add = (counts: StepCounts) => {
    summary.taken += counts.taken
    summary.updated += counts.updated
    summary.unchanged += counts.unchanged
    summary.failed += counts.failed
  }

  // Both are rebuilt from the steps' returns on a replay.
  let from: PageContinuation | null = null
  let expiredBefore = false
  for (let n = 1; ; n++) {
    const r: CalendarStepResult = await step.do(`page-${n}`, CALENDAR_STEP, async () => {
      const rt = await gated()
      return calendarSyncStep(rt.sync, rt.budget, { connectionId, runId, from, expiredBefore })
    })
    switch (r.outcome) {
      case 'partial':
        add(r.counts)
        from = r.next
        // Unreachable with pages of `CALENDAR_RUN_STEPS` or fewer steps; it moves no cursor.
        if (n >= CALENDAR_MAX_PAGE_STEPS) return end('finish', { end: 'capped' })
        break
      case 'page':
        add(r.counts)
        summary.pages++
        from = null
        if (!r.more) return end('finish', { end: 'complete' })
        if (summary.pages >= CALENDAR_MAX_PAGES || n >= runSteps) return end('finish', { end: 'capped' })
        break
      case 'expired':
        from = null
        expiredBefore = true
        break
      case 'failed':
        // The lease is held through the wait, so no run starts before Google's time is up.
        if (r.wait_seconds > 0) await step.sleep('wait', `${r.wait_seconds} seconds`)
        return end('release', { end: 'failed', code: r.code })
      case 'reauth':
      case 'inactive':
        return end('release', { end: r.outcome })
      case 'lease_lost':
        return { ...summary, end: 'lease_lost' }
    }
  }
}
