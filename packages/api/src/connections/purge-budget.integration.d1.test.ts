import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { LINK, openD1Engine, type Engine } from '../test/engines.js'
import { all, dump } from '../test/purge-kit.js'
import { purgeWorld, type PurgeWorld, type RunOver } from '../test/job-workflow-kit.js'
import { runPurge } from './purge-engine.js'
import { objectsCallCost } from '../jobs/job-runner.js'
import { JOB_STEP_RESERVE } from '../jobs/job-step.js'

// [[CHN868]] group 2 (P2, 860.21), ported by [[CORE942]] onto `dispatchJob` and the Workflow step: the dispatcher and the step ask their budget view before the
// claim, each engine call and lease renewal, against that call's worst case (the step keeps `JOB_STEP_RESERVE` in hand). A call that does not fit starts
// nothing: the dispatch answers `deferred`, the step ends `more` with the lease kept, and a later step resumes.
type Kind = 'rows' | 'objects'
const engine = vi.hoisted(() => ({
  calls: [] as Kind[],
  after: null as null | ((kind: 'rows' | 'objects', phase: string) => void),
}))
vi.mock('./purge-engine.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./purge-engine.js')>()
  const wrap =
    (kind: 'rows' | 'objects', f: (...args: any[]) => Promise<{ phase: string }>) =>
    async (...args: any[]) => {
      engine.calls.push(kind)
      const out = await f(...args)
      engine.after?.(kind, out.phase)
      return out
    }
  return { ...real, runPurge: wrap('rows', real.runPurge), runPurgeObjects: wrap('objects', real.runPurgeObjects) }
})

/** Each call's worst case in D1 queries (a batch is one) plus R2 calls, with the write that ends the step and the reserve the step keeps in hand. */
const KEYS = 2
/** The claim, the release and the instance's creation. */
const CLAIM = 2 + 1 + 1
const ROWS = 1 + 4 + 1 + JOB_STEP_RESERVE
const OBJECTS = 1 + objectsCallCost('purge', KEYS) + 1 + JOB_STEP_RESERVE

let e: Engine
let w: PurgeWorld
/** The batches that write `connection_purges`: the claim and each lease renewal. */
let purgeWrites: number
let queries: number
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  engine.calls = []
  engine.after = null
  purgeWrites = 0
  queries = 0
  w = await purgeWorld(e)
})

/** The engine's own binding over a D1 that counts what the dispatcher and the step send. */
const counted = (): D1Binding => {
  const sqlOf = new WeakMap<object, string>()
  const real = e.d1!
  const d1: D1Like = {
    prepare(query: string) {
      const p = real.prepare(query)
      return {
        bind: (...values: unknown[]) => {
          const bound = p.bind(...values)
          sqlOf.set(bound, query)
          return bound
        },
        run: () => p.run(),
        all: () => p.all(),
        first: () => p.first(),
      } as D1PreparedLike
    },
    async batch(statements: D1PreparedLike[]) {
      queries++
      if (statements.some((s) => /^\s*update "connection_purges" set "(lease_until|status)"/.test(sqlOf.get(s) ?? '')))
        purgeWrites++
      return real.batch(statements)
    },
  }
  return d1Binding(d1, { organizationId: e.organizationId, authProvider: LINK.authProvider, authOrgId: LINK.authOrgId })
}

/** A budget view the test sets: what `remaining()` answers is what the next call is judged against. */
const view = (start: number) => {
  const v = { allowance: start, remaining: () => v.allowance }
  return v
}
const over = (budget: { remaining(): number }, more: RunOver = {}): RunOver => ({
  binding: counted(),
  budget,
  chunkSize: 2,
  maxKeys: KEYS,
  ...more,
})
const dispatch = (budget: { remaining(): number }) => w.dispatch(over(budget))
const step = (budget: { remaining(): number }, more: RunOver = {}) => w.step(over(budget, more))

/** The step ended with the lease kept for the next step, not released. */
const kept = async () => expect(await w.record()).toMatchObject({ lease_token: w.params().token })
/** A later step, with room, takes it from where it stopped to `done`, and the finish step writes the record. */
const resumes = async () => {
  engine.after = null
  let last: { outcome: string; phase: string } | undefined
  for (let i = 0; i < 60; i++) {
    last = await w.step({ chunkSize: 2, maxKeys: KEYS })
    if (last.outcome === 'done') break
    expect(last.outcome).toBe('more')
  }
  expect(last).toEqual({ outcome: 'done', phase: 'objects' })
  expect(await all(e, 'select * from connection_purge_objects')).toEqual([])
  expect(await w.finish()).toEqual({ outcome: 'done' })
  expect(await w.record()).toMatchObject({ status: 'done' })
}
const rowsDone = async () => {
  await runPurge(e.binding as D1Binding, w.purgeId, { clock: () => new Date(w.now) })
  engine.calls = []
}

describe('claim', () => {
  it('does not fit: nothing is read or written and the dispatch answers deferred', async () => {
    const before = await dump(e)
    expect(await dispatch(view(CLAIM - 1))).toEqual({ outcome: 'deferred' })
    expect(queries).toBe(0)
    expect(engine.calls).toEqual([])
    expect(await dump(e)).toEqual(before)
    expect(w.jobs.created).toEqual([])
    const out = await w.untilDone()
    expect(out.at(-1)).toEqual({ outcome: 'done', kind: 'purge', job_id: w.purgeId })
  })

  it('fits: the record is claimed and its instance created; a step with no room for a call after it keeps the lease', async () => {
    expect(await dispatch(view(CLAIM))).toMatchObject({ outcome: 'started', kind: 'purge', job_id: w.purgeId })
    expect(await w.record()).toMatchObject({ status: 'running' })
    expect(engine.calls).toEqual([])
    // The claim alone.
    expect(purgeWrites).toBe(1)
    expect(await step(view(0))).toEqual({ outcome: 'more', phase: 'rows' })
    expect(purgeWrites).toBe(1)
    await kept()
  })
})

describe('rows chunk', () => {
  it('fits: the call starts under a renewed lease', async () => {
    expect((await dispatch(view(1000))).outcome).toBe('started')
    const budget = view(ROWS)
    engine.after = () => (budget.allowance = 1)
    expect(await step(budget)).toEqual({ outcome: 'more', phase: 'rows' })
    expect(engine.calls).toEqual(['rows'])
    // The claim, the renewal and the one that carries the progress reset.
    expect(purgeWrites).toBe(3)
    expect(JSON.parse((await w.record()).progress as string).messages_removed).toBeGreaterThan(0)
    await kept()
  })

  it('does not fit: no engine call and no renewal', async () => {
    expect((await dispatch(view(1000))).outcome).toBe('started')
    expect(await step(view(ROWS - 1))).toEqual({ outcome: 'more', phase: 'rows' })
    expect(engine.calls).toEqual([])
    expect(purgeWrites).toBe(1)
    expect((await w.record()).progress).toBe('{}')
    await kept()
    await resumes()
  })
})

describe('rows-done read', () => {
  it('fits: the step reads that the rows are done', async () => {
    await rowsDone()
    expect((await dispatch(view(1000))).outcome).toBe('started')
    const budget = view(ROWS)
    engine.after = () => (budget.allowance = 1)
    expect(await step(budget)).toEqual({ outcome: 'more', phase: 'objects' })
    expect(engine.calls).toEqual(['rows'])
    await kept()
  })

  it('does not fit: no engine call and no renewal', async () => {
    await rowsDone()
    expect((await dispatch(view(1000))).outcome).toBe('started')
    expect(await step(view(ROWS - 1))).toEqual({ outcome: 'more', phase: 'rows' })
    expect(engine.calls).toEqual([])
    expect(purgeWrites).toBe(1)
    await kept()
    await resumes()
  })
})

describe('objects call', () => {
  const afterRowsDone = (budget: { allowance: number }, allowance: number) => {
    engine.after = (kind) => {
      budget.allowance = kind === 'rows' ? allowance : 1
    }
  }

  it('fits: the objects call starts under a renewed lease', async () => {
    await rowsDone()
    expect((await dispatch(view(1000))).outcome).toBe('started')
    const budget = view(1000)
    afterRowsDone(budget, OBJECTS)
    expect(await step(budget)).toEqual({ outcome: 'more', phase: 'objects' })
    expect(engine.calls).toEqual(['rows', 'objects'])
    expect(w.store.deletes.length).toBeGreaterThan(0)
    // The claim, the renewals before the rows-done read and before the objects call, and the one that carries the progress reset.
    expect(purgeWrites).toBe(4)
    await kept()
  })

  it('does not fit: nothing is deleted, no call and no renewal for it', async () => {
    await rowsDone()
    expect((await dispatch(view(1000))).outcome).toBe('started')
    const budget = view(1000)
    afterRowsDone(budget, OBJECTS - 1)
    expect(await step(budget)).toEqual({ outcome: 'more', phase: 'objects' })
    expect(engine.calls).toEqual(['rows'])
    expect(w.store.deletes).toEqual([])
    // The claim and the one renewal of the rows call.
    expect(purgeWrites).toBe(2)
    await kept()
    await resumes()
  })
})

// Withdrawn with the runner (CORE942): "done write does not fit: the record stays running with the lease released, and the next run writes done". The done write is the
// orchestrator's `finish` step, with a fresh budget of its own and none asked of it (`finishJob` takes no budget): a step that ends in `done` leaves nothing to fit.
// Counterpart: `job-workflow.integration.d1.test.ts` (runs to done through run-<n> steps and finish) and `job-step.integration.d1.test.ts`.
describe('done write', () => {
  it('the objects call that finds nothing left ends the step as done, and the finish step writes the record whatever the view says', async () => {
    await rowsDone()
    expect((await dispatch(view(1000))).outcome).toBe('started')
    const budget = view(1000)
    engine.after = (kind, phase) => {
      if (kind === 'objects' && phase === 'done') budget.allowance = 0
    }
    expect(await step(budget, { maxKeys: 100 })).toEqual({ outcome: 'done', phase: 'objects' })
    expect(await w.record()).toMatchObject({ status: 'running' })
    expect(await w.finish()).toEqual({ outcome: 'done' })
    expect(await w.record()).toMatchObject({ status: 'done' })
  })
})
