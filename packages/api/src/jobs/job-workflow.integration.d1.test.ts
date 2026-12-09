import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { spy } from '../test/job-engine-spy.js'
import { fakeJobs, openJobCases, type FakeJobs, type JobCase, type JobCases } from '../test/job-workflow-kit.js'
import { makeWorkerdStepShim, type StepShim } from '../test/workerd-boundary.js'
import { dispatchJob, jobInstanceId, type JobParams } from './job-dispatch.js'
import { JOB_RUN_MS, type JobKind } from './job-runner.js'
import { runJobWorkflow, type JobWorkflowRuntime } from './workflow-run.js'

vi.mock('../connections/purge-engine.js', async (orig) =>
  (await import('../test/job-engine-spy.js')).wrapPurge(await orig()),
)
vi.mock('../erasures/engine.js', async (orig) => (await import('../test/job-engine-spy.js')).wrapErasure(await orig()))

// [[CORE930]] group 4 ([[CORE919]] D1, D6): the orchestrator runs a job to `done` through `run-<n>` steps and `finish`, and hands over to a new instance
// with the same token after `JOB_STEPS_PER_INSTANCE` steps.
describe.each<JobKind>(['purge', 'erasure'])('runJobWorkflow, a %s', (kind) => {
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
  const runtime = (over: Partial<JobWorkflowRuntime> = {}): JobWorkflowRuntime => ({
    binding: c.e.binding as D1Binding,
    objects: c.store,
    definitions: c.definitions,
    clock: c.clock,
    jobs,
    chunkSize: 2,
    maxKeys: 2,
    ...over,
  })
  /** Every engine call that works uses up the step's time budget, so a step is one call. */
  const oneCallPerStep = () => {
    spy.after = (_job, phase, out) => {
      if (!(phase === 'rows' && out.phase === 'rows_done')) c.advance(JOB_RUN_MS)
    }
  }
  const instance = (p: JobParams, options: { stepsPerInstance?: number } = {}) => {
    const shim = makeWorkerdStepShim()
    return { shim, done: runJobWorkflow({ payload: p }, shim.step, () => runtime(), options) }
  }
  const unique = (shim: StepShim) => expect(new Set(shim.names).size).toBe(shim.names.length)

  it('runs to done through run-<n> steps and finish: step names unique, every return passes the clone walk', async () => {
    oneCallPerStep()
    const { shim, done } = instance(params)
    const out = await done
    expect(out).toMatchObject({ end: 'done' })
    expect(shim.names[0]).toBe('run-0')
    expect(shim.names.at(-1)).toBe('finish')
    expect(shim.names.length).toBeGreaterThan(5)
    unique(shim)
    expect(shim.names.slice(0, -1).every((n) => /^run-\d+$/.test(n))).toBe(true)
    expect(await c.record()).toMatchObject({ status: 'done', lease_token: null, lease_until: null, failures: 0 })
    expect(
      await c.e
        .d1!.prepare(`select count(*) as n from ${kind === 'purge' ? 'connection_purge_objects' : 'erasure_objects'}`)
        .first(),
    ).toMatchObject({ n: 0 })
    expect(jobs.created).toHaveLength(1)
  })

  describe('across a chain', () => {
    const chainTo = (p: JobParams) => jobInstanceId(p.token, p.seq + 1)
    it('after the steps of an instance a chain step creates the next instance with the same token and ends, the lease held', async () => {
      oneCallPerStep()
      const { shim, done } = instance(params, { stepsPerInstance: 2 })
      expect(await done).toMatchObject({ end: 'chained' })
      expect(shim.names).toEqual(['run-0', 'run-1', 'chain'])
      expect(jobs.created.at(-1)).toEqual({
        id: chainTo(params),
        params: { kind, job_id: c.id, token: params.token, seq: 1 },
      })
      expect((await c.record()).lease_token).toBe(params.token)
      unique(shim)
    })

    it('a dispatch during the hand-over answers held', async () => {
      oneCallPerStep()
      await instance(params, { stepsPerInstance: 1 }).done
      const out = await dispatchJob({
        binding: c.e.binding as D1Binding,
        jobs,
        definitions: c.definitions,
        clock: c.clock,
      })
      expect(out).toEqual({ outcome: 'held' })
    })

    it('the next instance renews on its first step and continues to done', async () => {
      oneCallPerStep()
      let p = params
      let instances = 0
      for (;;) {
        const { shim, done } = instance(p, { stepsPerInstance: 3 })
        const out = await done
        instances++
        expect(instances).toBeLessThan(40)
        unique(shim)
        if (out.end === 'done') break
        expect(out.end).toBe('chained')
        p = jobs.created.at(-1)!.params
        expect(p.token).toBe(params.token)
      }
      expect(instances).toBeGreaterThan(1)
      expect(await c.record()).toMatchObject({ status: 'done', lease_token: null })
    })

    it('"already exists" on the chain create is success', async () => {
      oneCallPerStep()
      jobs.failCreate = new Error('instance already exists')
      const { done } = instance(params, { stepsPerInstance: 1 })
      expect(await done).toMatchObject({ end: 'chained' })
    })

    it('another create failure on the chain step is thrown to the step retries, and the lease lapses by itself', async () => {
      oneCallPerStep()
      jobs.failCreate = new Error('down')
      await expect(instance(params, { stepsPerInstance: 1 }).done).rejects.toThrow('down')
    })
  })
})
