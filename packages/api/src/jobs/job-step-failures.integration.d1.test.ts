import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { spy } from '../test/job-engine-spy.js'
import {
  countedBinding,
  fakeJobs,
  openJobCases,
  type FakeJobs,
  type JobCase,
  type JobCases,
} from '../test/job-workflow-kit.js'
import { makeWorkerdStepShim, type ShimOptions } from '../test/workerd-boundary.js'
import { TickBudget } from '../webhooks/budget.js'
import { dispatchJob, type JobParams } from './job-dispatch.js'
import { JOB_LEASE_MS, type JobKind } from './job-runner.js'
import { runJobWorkflow, type JobWorkflowRuntime } from './workflow-run.js'

vi.mock('../connections/purge-engine.js', async (orig) =>
  (await import('../test/job-engine-spy.js')).wrapPurge(await orig()),
)
vi.mock('../erasures/engine.js', async (orig) => (await import('../test/job-engine-spy.js')).wrapErasure(await orig()))

// [[CORE930]] group 3 ([[CORE919]] D9, [[CORE930]] P1): an engine failure is recorded under the lease as data and the instance ends without throwing; a throw
// from a write under the lease itself is not classified and escapes to the step's retries.
describe.each<JobKind>(['purge', 'erasure'])('failures as data, a %s', (kind) => {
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
  const MIN = 60_000
  const iso = (ms: number) => new Date(ms).toISOString()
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
  const workflow = (shim: ShimOptions = {}, over: Partial<JobWorkflowRuntime> = {}) => {
    const s = makeWorkerdStepShim(shim)
    return { s, done: runJobWorkflow({ payload: params }, s.step, () => runtime(over)) }
  }
  /** Skips the rows phase, so the objects call is the first engine call that does anything. */
  const toObjects = () => {
    spy.answer = (_job, phase) => (phase === 'rows' ? 'rows_done' : undefined)
  }
  const down = (pattern: RegExp) =>
    countedBinding(c.e, new TickBudget(1000), { writes: [] }, (sql) =>
      pattern.test(sql) ? new Error('d1 down') : null,
    )

  it('a failure of a rows call is recorded with the count and retry_at, the lease released, and the instance ends without throwing', async () => {
    spy.before = (_job, phase) => {
      if (phase === 'rows') throw new Error('boom')
    }
    const { s, done } = workflow()
    const out = await done
    expect(out).toMatchObject({ end: 'failed' })
    expect(s.names).toEqual(['run-0'])
    expect(await c.record()).toMatchObject({
      failures: 1,
      retry_at: iso(c.t.now + MIN),
      last_error_code: 'internal',
      lease_token: null,
      lease_until: null,
    })
  })

  it('a failure of an objects call keeps the lease: token cleared, lease_until kept, back-off from the base lease_until', async () => {
    toObjects()
    spy.before = (_job, phase) => {
      if (phase === 'objects') throw new Error('boom')
    }
    expect(await workflow().done).toMatchObject({ end: 'failed' })
    const base = iso(c.t.now + JOB_LEASE_MS)
    expect(await c.record()).toMatchObject({
      failures: 1,
      retry_at: iso(Date.parse(base) + MIN),
      last_error_code: 'internal',
      lease_token: null,
      lease_until: base,
    })
  })

  it('the failure counts up across instances and doubles the wait', async () => {
    spy.before = (_job, phase) => {
      if (phase === 'rows') throw new Error('boom')
    }
    await workflow().done
    c.advance(MIN)
    jobs.created = []
    await dispatchJob({ binding: c.e.binding as D1Binding, jobs, definitions: c.definitions, clock: c.clock })
    params = jobs.created[0]!.params
    await workflow().done
    expect(await c.record()).toMatchObject({ failures: 2, retry_at: iso(c.t.now + 2 * MIN) })
  })

  describe('a throw from a write under the lease itself escapes the step', () => {
    it('the renewal', async () => {
      const binding = down(/^\s*update "(connection_purges|erasures)" set "lease_until"/)
      await expect(workflow({}, { binding }).done).rejects.toThrow(/\.lease: /)
      expect(spy.calls).toEqual([])
      expect((await c.record()).last_error_code).toBeNull()
    })
    it('the failure record: not recorded as internal, not swallowed', async () => {
      spy.before = (_job, phase) => {
        if (phase === 'rows') throw new Error('boom')
      }
      const binding = down(/^\s*update "(connection_purges|erasures)" set "last_error_code"/)
      await expect(workflow({}, { binding }).done).rejects.toThrow(/\.lease: /)
      expect(await c.record()).toMatchObject({ failures: 0, last_error_code: null })
    })
    it('finish', async () => {
      spy.answer = (_job, phase) => (phase === 'rows' ? 'rows_done' : 'done')
      const binding = down(/^\s*update "(connection_purges|erasures)" set "status"/)
      await expect(workflow({}, { binding }).done).rejects.toThrow(/\.finish: /)
      expect((await c.record()).status).not.toBe('done')
    })
    it('and the shim retries it: a write that fails once is retried and the run goes on', async () => {
      spy.answer = (_job, phase) => (phase === 'rows' ? 'rows_done' : 'done')
      let thrown = false
      const binding = countedBinding(c.e, new TickBudget(1000), { writes: [] }, (sql) => {
        if (!thrown && /^\s*update "(connection_purges|erasures)" set "lease_until"/.test(sql)) {
          thrown = true
          return new Error('d1 down')
        }
        return null
      })
      const out = await workflow({ retries: 2 }, { binding }).done
      expect(out).toMatchObject({ end: 'done' })
      expect((await c.record()).status).toBe('done')
    })
  })

  describe('a step retried after its unit committed', () => {
    it('never adds a second failure: the token is cleared, so it answers lease_lost and the record stands', async () => {
      spy.before = (_job, phase) => {
        if (phase === 'rows') throw new Error('boom')
      }
      const out = await workflow({
        retries: 1,
        afterCommit: (name, attempt) => {
          if (name === 'run-0' && attempt === 0) throw new Error('acknowledgement lost')
        },
      }).done
      expect(out).toMatchObject({ end: 'lease_lost' })
      expect(spy.calls).toHaveLength(1)
      expect(await c.record()).toMatchObject({ failures: 1, last_error_code: 'internal' })
    })

    it('never writes finish twice', async () => {
      spy.answer = (_job, phase) => (phase === 'rows' ? 'rows_done' : 'done')
      const events = (await c.events()).length
      const out = await workflow({
        retries: 1,
        afterCommit: (name, attempt) => {
          if (name === 'finish' && attempt === 0) throw new Error('acknowledgement lost')
        },
      }).done
      expect(out).toMatchObject({ end: 'lease_lost' })
      expect(await c.record()).toMatchObject({ status: 'done' })
      expect((await c.events()).length).toBe(events + 1)
    })
  })

  it('an instance killed before a step leaves the lease to lapse; the next dispatch records one lapsed failure', async () => {
    const { done } = workflow({
      beforeStep: (name) => {
        if (name === 'run-0') throw new Error('killed')
      },
    })
    await expect(done).rejects.toThrow('killed')
    expect((await c.record()).lease_token).toBe(params.token)
    c.advance(JOB_LEASE_MS + 1)
    jobs.created = []
    const out = await dispatchJob({
      binding: c.e.binding as D1Binding,
      jobs,
      definitions: c.definitions,
      clock: c.clock,
    })
    expect(out).toEqual({ outcome: 'backoff' })
    expect(jobs.created).toEqual([])
    expect(await c.record()).toMatchObject({ failures: 1, last_error_code: 'lapsed', lease_token: null })
  })
})
