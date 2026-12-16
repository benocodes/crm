// Shared by the example's suites: a run of an automation class against a fake Vibase, with the workerd step shim.
import { makeWorkerdStepShim } from '@vibase/api/test/workerd-boundary'
import { vi } from 'vitest'
import { API_KEY, eventRecord, makeEnv } from '../../automation/test/helpers.js'
import '../src/worker.js' // registers both automations, as the Worker's entry does at module evaluation
import { FakeVibase, IDS } from './fake-vibase.js'

export { API_KEY, eventRecord, FakeVibase, IDS, makeEnv }

/** The event a Gmail capture produces: an `interaction.created` for the fake's inbound message. */
export const interactionEvent = (overrides: Record<string, unknown> = {}) =>
  eventRecord({
    type: 'interaction.created',
    resource_type: 'interaction',
    resource_id: IDS.interaction,
    actor_id: IDS.agent,
    after: {
      id: IDS.interaction,
      kind: 'message',
      direction: 'inbound',
      thread_id: IDS.thread,
      message_id: IDS.message,
    },
    ...overrides,
  })

type RunnableClass = new (ctx: any, env: any) => { run(event: any, step: any): Promise<unknown> }

/** Runs `Automation` once over `payload` with the fake Vibase installed as the global `fetch` (the client of `automation.client(env)` reads it). */
export function setup(
  Automation: RunnableClass,
  payload: unknown,
  shimOptions: Parameters<typeof makeWorkerdStepShim>[0] = {},
) {
  const vibase = new FakeVibase(API_KEY)
  vi.stubGlobal('fetch', vibase.fetch)
  const shim = makeWorkerdStepShim({ retries: 0, ...shimOptions })
  const { env } = makeEnv('deal-stage', 'reply-to-inbound')
  const run = (): Promise<any> =>
    new Automation({}, { ...env, VIBASE_URL: 'http://vibase.test' }).run({ payload }, shim.step)
  return { vibase, shim, run }
}

export const proposals = (v: FakeVibase) =>
  v.requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/action-requests')
