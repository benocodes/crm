import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { D1WorkerEnv } from './compose.js'

// [[CHN986]] (986.4): the one sync Workflow class runs the calendar run for `stream: 'calendar'`, and the mail run for anything else.
const ran = vi.hoisted(() => ({ mail: [] as unknown[], calendar: [] as unknown[] }))
vi.mock('cloudflare:workers', () => ({
  WorkflowEntrypoint: class {
    constructor(
      protected ctx: unknown,
      protected env: unknown,
    ) {}
  },
}))
vi.mock('./instance.js', () => ({
  workerFor: () => ({
    runGmailSyncWorkflow: async (event: { payload: unknown }) => {
      ran.mail.push(event.payload)
      return { stream: 'mail' }
    },
    runCalendarSyncWorkflow: async (event: { payload: unknown }) => {
      ran.calendar.push(event.payload)
      return { stream: 'calendar' }
    },
  }),
}))

const run = async (payload: Record<string, unknown>) => {
  const { GmailSyncWorkflow } = await import('./gmail-sync-workflow.js')
  return new GmailSyncWorkflow({}, {} as D1WorkerEnv).run({ payload } as never, {} as never)
}

beforeEach(() => {
  ran.mail = []
  ran.calendar = []
})

describe('GmailSyncWorkflow routes by stream', () => {
  it("runs the calendar run for stream 'calendar'", async () => {
    expect(await run({ connection_id: 'c1', stream: 'calendar' })).toEqual({ stream: 'calendar' })
    expect(ran).toEqual({ mail: [], calendar: [{ connection_id: 'c1', stream: 'calendar' }] })
  })

  it.each<[string, Record<string, unknown>]>([
    ['no stream (an instance created before streams)', { connection_id: 'c1' }],
    ['another stream', { connection_id: 'c1', stream: 'mail' }],
  ])('runs the mail run for %s', async (_name, payload) => {
    expect(await run(payload)).toEqual({ stream: 'mail' })
    expect(ran).toEqual({ mail: [payload], calendar: [] })
  })
})
