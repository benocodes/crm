import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { spy } from '../test/job-engine-spy.js'
import {
  countedBinding,
  countedStore,
  fakeJobs,
  openJobCases,
  type JobCase,
  type JobCases,
} from '../test/job-workflow-kit.js'
import { makeWorkerdStepShim } from '../test/workerd-boundary.js'
import { DEFAULT_TICK_BUDGET, TickBudget } from '../webhooks/budget.js'
import { dispatchJob, type JobParams } from './job-dispatch.js'
import { JOB_RUN_MS, type JobKind } from './job-runner.js'
import { JOB_STEP_MAX_KEYS, JOB_STEP_RESERVE, jobStepCost, runJobStep, type JobStepRuntime } from './job-step.js'
import { JOB_STEPS_PER_INSTANCE, JOB_STEP_CONFIG, runJobWorkflow } from './workflow-run.js'

vi.mock('../connections/purge-engine.js', async (orig) =>
  (await import('../test/job-engine-spy.js')).wrapPurge(await orig()),
)
vi.mock('../erasures/engine.js', async (orig) => (await import('../test/job-engine-spy.js')).wrapErasure(await orig()))

// [[CORE930]] group 5 (P2, 930.3; 928.13's lesson): the sizes, measured with the real lease check on a counted binding, never a stub.
const FREE_STEP_CAP = 1024
// The smallest CRON_TICK_BUDGET an operator can set (`webhooks/budget.ts`).
const FLOOR = DEFAULT_TICK_BUDGET
/** What the step reads before it asks anything: its lease. */
const READ = 1

describe('the sizes of a step', () => {
  it('maxKeys is the most keys one objects call may take at the floor of the budget: the erasure bounds it', () => {
    for (const kind of ['purge', 'erasure'] as const)
      expect(READ + jobStepCost(kind, 'objects', JOB_STEP_MAX_KEYS) + JOB_STEP_RESERVE).toBeLessThanOrEqual(FLOOR)
    expect(READ + jobStepCost('erasure', 'objects', JOB_STEP_MAX_KEYS + 1) + JOB_STEP_RESERVE).toBeGreaterThan(FLOOR)
    expect(JOB_STEP_MAX_KEYS).toBeGreaterThanOrEqual(35)
    expect(JOB_STEP_MAX_KEYS).toBeLessThanOrEqual(37)
  })

  it('the instance stays under the 1,024 steps of Free: its run steps plus the finish or chain, every one retried at most its limit', () => {
    expect((JOB_STEPS_PER_INSTANCE + 1) * (JOB_STEP_CONFIG.retries.limit + 1)).toBeLessThan(FREE_STEP_CAP)
  })

  it('an instance that never finishes takes JOB_STEPS_PER_INSTANCE run steps and one chain step, and ends', async () => {
    const e = await openJobCases('purge')
    const c = await e.reset()
    const jobs = fakeJobs()
    await dispatchJob({ binding: c.e.binding as D1Binding, jobs, definitions: c.definitions, clock: c.clock })
    spy.reset()
    spy.answer = () => 'rows'
    const shim = makeWorkerdStepShim()
    const out = await runJobWorkflow({ payload: jobs.created[0]!.params }, shim.step, () => ({
      binding: c.e.binding as D1Binding,
      objects: c.store,
      definitions: c.definitions,
      clock: c.clock,
      jobs,
      timeBudgetMs: 0,
    }))
    expect(out).toMatchObject({ end: 'chained' })
    expect(shim.names).toHaveLength(JOB_STEPS_PER_INSTANCE + 1)
    expect(shim.names.length).toBeLessThan(FREE_STEP_CAP)
    await e.close()
  })
})

describe.each<JobKind>(['purge', 'erasure'])('a step at the floor of the budget, a %s', (kind) => {
  let cases: JobCases
  let c: JobCase
  let params: JobParams
  beforeAll(async () => {
    cases = await openJobCases(kind)
  })
  afterAll(() => cases.close())
  beforeEach(async () => {
    spy.reset()
    c = await cases.reset()
    const jobs = fakeJobs()
    await dispatchJob({ binding: c.e.binding as D1Binding, jobs, definitions: c.definitions, clock: c.clock })
    params = jobs.created[0]!.params
    // The rows phase to its end, so the next call is the first of the objects phase.
    spy.after = (_job, phase, out) => {
      if (phase === 'rows' && out.phase === 'rows_done') c.advance(JOB_RUN_MS)
    }
    let phase: 'rows' | 'objects' = 'rows'
    while (phase === 'rows')
      phase = (
        await runJobStep(
          {
            binding: c.e.binding as D1Binding,
            objects: c.store,
            definitions: c.definitions,
            clock: c.clock,
            chunkSize: 2,
            maxKeys: 2,
          },
          params,
          'rows',
        )
      ).phase
    spy.reset()
  })
  const measured = async (maxKeys: number, limit = FLOOR) => {
    const budget = new TickBudget(limit)
    const rt: JobStepRuntime = {
      binding: countedBinding(c.e, budget),
      objects: countedStore(c.store, budget),
      definitions: c.definitions,
      clock: c.clock,
      budget,
      maxKeys,
    }
    // One objects call ends the step.
    spy.after = () => c.advance(JOB_RUN_MS)
    const out = await runJobStep(rt, params, 'objects')
    return { out, budget, calls: spy.calls.length }
  }

  it('one renewal, one objects call and the closing write fit at maxKeys: the real call costs no more than the model', async () => {
    const keys = 2
    const { budget, calls } = await measured(keys)
    expect(calls).toBe(1)
    expect(budget.used).toBeLessThanOrEqual(READ + jobStepCost(kind, 'objects', keys))
  })

  it('at a budget of 50 the call at maxKeys starts', async () => {
    const { calls } = await measured(JOB_STEP_MAX_KEYS)
    expect(calls).toBe(1)
  })

  if (kind === 'erasure')
    it('and maxKeys + 1 does not: the pin turns red on it', async () => {
      const { calls, budget } = await measured(JOB_STEP_MAX_KEYS + 1)
      expect(calls).toBe(0)
      expect(budget.used).toBe(READ)
    })
})
