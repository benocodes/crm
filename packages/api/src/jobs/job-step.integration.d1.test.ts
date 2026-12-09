import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { spy } from '../test/job-engine-spy.js'
import { fakeJobs, openJobCases, type FakeJobs, type JobCase, type JobCases } from '../test/job-workflow-kit.js'
import { dispatchJob, type JobParams } from './job-dispatch.js'
import { JOB_LEASE_MS, JOB_RUN_MS, type JobKind } from './job-runner.js'
import { JOB_STEP_RESERVE, finishJob, jobStepCost, runJobStep, type JobStepRuntime } from './job-step.js'

vi.mock('../connections/purge-engine.js', async (orig) =>
  (await import('../test/job-engine-spy.js')).wrapPurge(await orig()),
)
vi.mock('../erasures/engine.js', async (orig) => (await import('../test/job-engine-spy.js')).wrapErasure(await orig()))

// [[CORE930]] group 2 ([[CORE919]] D5, D4, D10 at the step seam): the step renews the lease before each engine call, starts none its call budget or time
// budget cannot hold, ends `lease_lost` with nothing written when the lease is not its own, and keeps the progress rule.
describe.each<JobKind>(['purge', 'erasure'])('runJobStep, a %s', (kind) => {
  let cases: JobCases
  let c: JobCase
  let jobs: FakeJobs
  let params: JobParams
  beforeAll(async () => {
    cases = await openJobCases(kind)
  })
  afterAll(() => cases.close())
  beforeEach(async () => {
    spy.reset()
    c = await cases.reset()
    jobs = fakeJobs()
    await dispatchJob({ binding: c.e.binding as D1Binding, jobs, definitions: c.definitions, clock: c.clock })
    params = jobs.created[0]!.params
  })
  const KEYS = 2
  const runtime = (over: Partial<JobStepRuntime> = {}): JobStepRuntime => ({
    binding: c.e.binding as D1Binding,
    objects: c.store,
    definitions: c.definitions,
    clock: c.clock,
    chunkSize: 2,
    maxKeys: KEYS,
    ...over,
  })
  const iso = (ms: number) => new Date(ms).toISOString()
  /** Ends the step after the engine call that is running: the time budget is spent. */
  const spendTime = () => c.advance(JOB_RUN_MS)

  it('renews the lease before every engine call', async () => {
    c.advance(1000)
    const renewed: boolean[] = []
    spy.before = async () => {
      renewed.push((await c.record()).lease_until === iso(c.t.now + JOB_LEASE_MS))
      c.advance(1000)
    }
    spy.after = () => {
      if (spy.calls.length >= 3) spendTime()
    }
    const out = await runJobStep(runtime(), params, 'rows')
    expect(out.outcome).toBe('more')
    expect(spy.calls).toHaveLength(3)
    expect(renewed).toEqual([true, true, true])
  })

  describe('the call budget', () => {
    const rows = () => RESERVE + jobStepCost(kind, 'rows', KEYS)
    const RESERVE = JOB_STEP_RESERVE
    it('starts no call that does not fit: nothing is renewed, called or written', async () => {
      const before = await c.snapshot()
      const out = await runJobStep(runtime({ budget: { remaining: () => rows() - 1 } }), params, 'rows')
      expect(out).toEqual({ outcome: 'more', phase: 'rows' })
      expect(spy.calls).toEqual([])
      expect(await c.snapshot()).toEqual(before)
    })
    it('starts one that fits, and asks again before the next', async () => {
      const budget = { left: rows(), remaining: () => budget.left }
      spy.answer = () => 'rows'
      spy.after = () => {
        budget.left = rows() - 1
      }
      const out = await runJobStep(runtime({ budget }), params, 'rows')
      expect(out).toEqual({ outcome: 'more', phase: 'rows' })
      expect(spy.calls).toHaveLength(1)
    })
    it('asks for an objects call by its own cost, which grows with the keys it may take', async () => {
      const need = (keys: number) => RESERVE + jobStepCost(kind, 'objects', keys)
      expect(need(KEYS + 1)).toBe(need(KEYS) + 1)
      spy.answer = () => 'objects'
      await runJobStep(runtime({ budget: { remaining: () => need(KEYS) - 1 } }), params, 'objects')
      expect(spy.calls).toEqual([])
      spy.after = spendTime
      await runJobStep(runtime({ budget: { remaining: () => need(KEYS) } }), params, 'objects')
      expect(spy.calls).toEqual([{ job: kind, phase: 'objects' }])
    })
  })

  describe('the time budget', () => {
    it('no call starts once it is spent', async () => {
      const out = await runJobStep(runtime({ timeBudgetMs: 0 }), params, 'rows')
      expect(out).toEqual({ outcome: 'more', phase: 'rows' })
      expect(spy.calls).toEqual([])
    })
    it('a caller may ask for less than JOB_RUN_MS, never for more', async () => {
      spy.answer = () => 'rows'
      spy.after = spendTime
      const out = await runJobStep(runtime({ timeBudgetMs: 100 * JOB_RUN_MS }), params, 'rows')
      expect(out.outcome).toBe('more')
      expect(spy.calls).toHaveLength(1)
    })
  })

  describe('a lease that is not its own (D4)', () => {
    it('another token: no call, nothing written, lease_lost', async () => {
      const before = await c.snapshot()
      const out = await runJobStep(runtime(), { ...params, token: 'another' }, 'rows')
      expect(out).toEqual({ outcome: 'lease_lost', phase: 'rows' })
      expect(spy.calls).toEqual([])
      expect(await c.snapshot()).toEqual(before)
    })
    it('taken after a call: the next renewal finds it, nothing more is written', async () => {
      spy.answer = () => 'rows'
      spy.after = async () => {
        if (spy.calls.length === 1) await c.set({ lease_token: 'taken' })
      }
      const out = await runJobStep(runtime(), params, 'rows')
      expect(out.outcome).toBe('lease_lost')
      expect(await c.record()).toMatchObject({ lease_token: 'taken', last_error_code: null, failures: 0 })
    })
  })

  describe('progress (929.9, 929.13)', () => {
    beforeEach(async () => {
      await c.set({ failures: 2, retry_at: iso(c.t.now - 1) })
      spy.after = spendTime
    })
    const back = async () => {
      const r = await c.record()
      return { failures: r.failures, retry_at: r.retry_at }
    }
    it('a rows_done answer is not progress: failures and retry_at stay', async () => {
      spy.answer = () => 'rows_done'
      expect(await runJobStep(runtime(), params, 'rows')).toEqual({ outcome: 'more', phase: 'objects' })
      expect(await back()).toEqual({ failures: 2, retry_at: iso(c.t.now - JOB_RUN_MS - 1) })
    })
    it('a rows call leaving rows resets them', async () => {
      spy.answer = () => 'rows'
      expect(await runJobStep(runtime(), params, 'rows')).toEqual({ outcome: 'more', phase: 'rows' })
      expect(await back()).toEqual({ failures: 0, retry_at: null })
    })
    it('an objects call leaving keys resets them', async () => {
      spy.answer = () => 'objects'
      expect(await runJobStep(runtime(), params, 'objects')).toEqual({ outcome: 'more', phase: 'objects' })
      expect(await back()).toEqual({ failures: 0, retry_at: null })
    })
    it('the done write resets them: the objects call answers done, finish writes it', async () => {
      spy.answer = () => 'done'
      expect(await runJobStep(runtime(), params, 'objects')).toEqual({ outcome: 'done', phase: 'objects' })
      expect((await back()).failures).toBe(2)
      expect(await finishJob(runtime(), params)).toEqual({ outcome: 'done' })
      expect(await c.record()).toMatchObject({
        status: 'done',
        failures: 0,
        retry_at: null,
        lease_token: null,
        lease_until: null,
      })
    })
  })
})
