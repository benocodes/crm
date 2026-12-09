import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { TickBudget } from '../webhooks/budget.js'
import {
  countedBinding,
  fakeJobs,
  openJobCases,
  type FakeJobs,
  type JobCase,
  type JobCases,
} from '../test/job-workflow-kit.js'
import { dispatchJob, jobInstanceId, type JobDispatchOptions } from './job-dispatch.js'
import type { JobKind } from './job-runner.js'

// [[CORE930]] group 1 ([[CORE919]] D2): `dispatchJob` claims the next job under the existing lease and starts one Workflow instance for it. Matrix: the
// claim's outcome x the kind of the job.
describe.each<JobKind>(['purge', 'erasure'])('dispatchJob, a %s', (kind) => {
  let cases: JobCases
  let c: JobCase
  let jobs: FakeJobs
  let logs: string[]
  beforeAll(async () => {
    cases = await openJobCases(kind)
  })
  afterAll(() => cases.close())
  beforeEach(async () => {
    c = await cases.reset()
    jobs = fakeJobs()
    logs = []
  })
  const dispatch = (over: Partial<JobDispatchOptions> = {}) =>
    dispatchJob({
      binding: c.e.binding as D1Binding,
      jobs,
      definitions: c.definitions,
      clock: c.clock,
      log: (line) => logs.push(line),
      ...over,
    })
  const MIN = 60_000
  const iso = (ms: number) => new Date(ms).toISOString()

  it('a claimed job starts exactly one instance, job-<token>-0, with plain-data params', async () => {
    const out = await dispatch()
    const record = await c.record()
    const token = record.lease_token as string
    expect(token).toBeTruthy()
    expect(out).toEqual({ outcome: 'started', kind, job_id: c.id, instance_id: `job-${token}-0` })
    expect(jobs.created).toEqual([{ id: jobInstanceId(token, 0), params: { kind, job_id: c.id, token, seq: 0 } }])
    expect(JSON.parse(JSON.stringify(jobs.created[0]!.params))).toEqual(jobs.created[0]!.params)
    // The lease stays held for the instance.
    expect(Date.parse(record.lease_until as string)).toBeGreaterThan(c.t.now)
  })

  it('idle: no unfinished job starts nothing and writes nothing', async () => {
    await c.markDone()
    const before = await c.snapshot()
    expect(await dispatch()).toEqual({ outcome: 'idle' })
    expect(jobs.created).toEqual([])
    expect(await c.snapshot()).toEqual(before)
  })

  it('held: a live lease starts nothing and writes nothing', async () => {
    await c.set({ lease_token: 'someone', lease_until: iso(c.t.now + 5 * MIN) })
    const before = await c.snapshot()
    expect(await dispatch()).toEqual({ outcome: 'held' })
    expect(jobs.created).toEqual([])
    expect(await c.snapshot()).toEqual(before)
  })

  it('back-off: every job waiting out a back-off starts nothing and writes nothing', async () => {
    await c.set({ failures: 1, retry_at: iso(c.t.now + MIN) })
    const before = await c.snapshot()
    expect(await dispatch()).toEqual({ outcome: 'backoff' })
    expect(jobs.created).toEqual([])
    expect(await c.snapshot()).toEqual(before)
  })

  it('back-off after a lapsed lease: the lapsed record is the only write, and nothing starts', async () => {
    await c.set({ lease_token: 'dead', lease_until: iso(c.t.now - 1), failures: 0 })
    expect(await dispatch()).toEqual({ outcome: 'backoff' })
    expect(jobs.created).toEqual([])
    expect(await c.record()).toMatchObject({
      failures: 1,
      last_error_code: 'lapsed',
      lease_token: null,
      lease_until: null,
    })
  })

  it('deferred: no room for the claim, the release and the create reads nothing and starts nothing', async () => {
    const budget = new TickBudget(3)
    const before = await c.snapshot()
    expect(await dispatch({ binding: countedBinding(c.e, budget), budget })).toEqual({ outcome: 'deferred' })
    expect(budget.used).toBe(0)
    expect(jobs.created).toEqual([])
    expect(await c.snapshot()).toEqual(before)
  })

  if (kind === 'erasure')
    it('no definitions: the erasure is not claimed, nothing starts and nothing is written', async () => {
      const before = await c.snapshot()
      expect(await dispatch({ definitions: undefined })).toEqual({ outcome: 'no_definitions', kind, job_id: c.id })
      expect(jobs.created).toEqual([])
      expect(await c.snapshot()).toEqual(before)
    })

  describe('a failed create', () => {
    it('releases the lease in one write and logs the code only', async () => {
      jobs.failCreate = new Error('secret message with key mailbox/abc and address pat@person.test')
      expect(await dispatch()).toEqual({ outcome: 'create_failed', kind, job_id: c.id })
      expect(await c.record()).toMatchObject({ lease_token: null, lease_until: null })
      expect(logs).toHaveLength(1)
      expect(logs[0]).not.toMatch(/secret|mailbox|pat@/)
      expect(logs[0]).toMatch(/Error/)
      // The next dispatch takes the job again.
      jobs.failCreate = null
      expect((await dispatch()).outcome).toBe('started')
    })

    it('logs the error code when it has one, never its message', async () => {
      jobs.failCreate = Object.assign(new Error('key mailbox/abc'), { code: 'E_WORKFLOW_DOWN' })
      await dispatch()
      expect(logs).toEqual(['job dispatch: the instance was not created (E_WORKFLOW_DOWN)'])
    })

    it('drift: a lease changed between the claim and the release is left as it is', async () => {
      jobs.failCreate = new Error('down')
      jobs.during = () => c.set({ lease_token: 'taken-over' })
      expect((await dispatch()).outcome).toBe('create_failed')
      expect(await c.record()).toMatchObject({ lease_token: 'taken-over' })
      expect((await c.record()).lease_until).not.toBeNull()
    })
  })

  describe('an instance that already exists', () => {
    it('"already exists" is success: the lease stays held', async () => {
      jobs.failCreate = new Error('workflow.instance_already_exists: instance with this id already exists')
      const out = await dispatch()
      expect(out.outcome).toBe('started')
      expect((await c.record()).lease_token).not.toBeNull()
      expect(logs).toEqual([])
    })

    it('any other error with an instance that get() finds is success too', async () => {
      jobs.failCreate = new Error('internal error')
      jobs.during = async () => {
        jobs.existing.add(jobInstanceId((await c.record()).lease_token as string, 0))
      }
      expect((await dispatch()).outcome).toBe('started')
      expect((await c.record()).lease_token).not.toBeNull()
    })
  })

  describe('worst-case cost, measured through the real claim on the counted binding', () => {
    it('a start costs at most 4, and a failed create with its release 4 when the budget holds no fallback get', async () => {
      let budget = new TickBudget(50)
      jobs = fakeJobs(budget)
      expect((await dispatch({ binding: countedBinding(c.e, budget), budget })).outcome).toBe('started')
      expect(budget.used).toBeLessThanOrEqual(4)

      c = await cases.reset()
      budget = new TickBudget(4)
      jobs = fakeJobs(budget)
      jobs.failCreate = new Error('down')
      expect((await dispatch({ binding: countedBinding(c.e, budget), budget })).outcome).toBe('create_failed')
      expect(budget.used).toBe(4)
      expect(await c.record()).toMatchObject({ lease_token: null })
    })

    it('exactly 4 of budget is enough to start, and the room for the release is kept', async () => {
      const budget = new TickBudget(4)
      jobs = fakeJobs(budget)
      jobs.failCreate = new Error('down')
      expect((await dispatch({ binding: countedBinding(c.e, budget), budget })).outcome).toBe('create_failed')
      expect(await c.record()).toMatchObject({ lease_token: null })
    })
  })
})
