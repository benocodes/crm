import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { LINK, openD1Engine, type Engine } from '../test/engines.js'
import { dump } from '../test/purge-kit.js'
import { runnerWorld, type RunnerWorld } from '../test/purge-runner-kit.js'
import { runPurge } from './purge-engine.js'
import { objectsCallCost, type JobRunOptions } from '../jobs/job-runner.js'

// [[CHN868]] group 2 (P2, 860.21): the runner asks its budget view before each engine call and lease renewal, against that step's worst case. A step
// that does not fit starts nothing, ends the run as `running` with the lease released (`deferred` before the claim), and a later run resumes.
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

/** Each step's worst case in D1 queries (a batch is one) plus R2 calls, with the reserve the step keeps for the write that ends the run. */
const KEYS = 2
const CLAIM = 2 + 1
const ROWS = 1 + 4 + 1
const OBJECTS = 1 + objectsCallCost('purge', KEYS) + 2
const FINISH = 2

let e: Engine
let w: RunnerWorld
/** The batches of the run that write `connection_purges`: the claim, each lease renewal, the release, the done write. */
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
  w = await runnerWorld(e)
})

/** The engine's own binding over a D1 that counts what the runner sends. */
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

/** A budget view the test sets: what `remaining()` answers is what the next step is judged against. */
const view = (start: number) => {
  const v = { allowance: start, remaining: () => v.allowance }
  return v
}
const run = (budget: { remaining(): number }, over: Partial<JobRunOptions> = {}) =>
  w.run({ binding: counted(), budget, chunkSize: 2, maxKeys: KEYS, ...over })

const released = async () => expect(await w.record()).toMatchObject({ lease_token: null, lease_until: null })
/** The next tick, with room, takes it from where it stopped to `done`. */
const resumes = async () => {
  engine.after = null
  const out = await w.untilDone()
  expect(out.at(-1)).toEqual({ outcome: 'done', kind: 'purge', job_id: w.purgeId })
  expect(await w.record()).toMatchObject({ status: 'done' })
}
const rowsDone = async () => {
  await runPurge(e.binding as D1Binding, w.purgeId, { clock: () => new Date(w.now) })
  engine.calls = []
}

describe('claim', () => {
  it('does not fit: nothing is read or written and the run answers deferred', async () => {
    const before = await dump(e)
    expect(await run(view(CLAIM - 1))).toEqual({ outcome: 'deferred' })
    expect(queries).toBe(0)
    expect(engine.calls).toEqual([])
    expect(await dump(e)).toEqual(before)
    await resumes()
  })

  it('fits: the record is claimed; with no room for a call after it, the run ends running with the lease released', async () => {
    expect(await run(view(CLAIM))).toEqual({ outcome: 'running', kind: 'purge', job_id: w.purgeId })
    expect(await w.record()).toMatchObject({ status: 'running' })
    expect(engine.calls).toEqual([])
    // The claim and the release.
    expect(purgeWrites).toBe(2)
    await released()
  })
})

describe('rows chunk', () => {
  it('fits: the call starts under a renewed lease', async () => {
    const budget = view(ROWS)
    engine.after = () => (budget.allowance = 1)
    expect(await run(budget)).toEqual({ outcome: 'running', kind: 'purge', job_id: w.purgeId })
    expect(engine.calls).toEqual(['rows'])
    // The claim, the renewal and the release.
    expect(purgeWrites).toBe(3)
    expect(JSON.parse((await w.record()).progress as string).messages_removed).toBeGreaterThan(0)
    await released()
  })

  it('does not fit: no engine call and no renewal', async () => {
    expect(await run(view(ROWS - 1))).toEqual({ outcome: 'running', kind: 'purge', job_id: w.purgeId })
    expect(engine.calls).toEqual([])
    expect(purgeWrites).toBe(2)
    expect((await w.record()).progress).toBe('{}')
    await released()
    await resumes()
  })
})

describe('rows-done read', () => {
  it('fits: the run reads that the rows are done', async () => {
    await rowsDone()
    const budget = view(ROWS)
    engine.after = () => (budget.allowance = 1)
    expect(await run(budget)).toEqual({ outcome: 'running', kind: 'purge', job_id: w.purgeId })
    expect(engine.calls).toEqual(['rows'])
    await released()
  })

  it('does not fit: no engine call and no renewal', async () => {
    await rowsDone()
    expect(await run(view(ROWS - 1))).toEqual({ outcome: 'running', kind: 'purge', job_id: w.purgeId })
    expect(engine.calls).toEqual([])
    expect(purgeWrites).toBe(2)
    await released()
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
    const budget = view(1000)
    afterRowsDone(budget, OBJECTS)
    expect(await run(budget)).toEqual({ outcome: 'running', kind: 'purge', job_id: w.purgeId })
    expect(engine.calls).toEqual(['rows', 'objects'])
    expect(w.store.deletes.length).toBeGreaterThan(0)
    expect(purgeWrites).toBe(4)
    await released()
  })

  it('does not fit: nothing is deleted, no call and no renewal for it', async () => {
    await rowsDone()
    const budget = view(1000)
    afterRowsDone(budget, OBJECTS - 1)
    expect(await run(budget)).toEqual({ outcome: 'running', kind: 'purge', job_id: w.purgeId })
    expect(engine.calls).toEqual(['rows'])
    expect(w.store.deletes).toEqual([])
    // The claim, the one renewal of the rows call, and the release.
    expect(purgeWrites).toBe(3)
    await released()
    await resumes()
  })
})

describe('done write', () => {
  const afterObjects = (budget: { allowance: number }, allowance: number) => {
    engine.after = (kind, phase) => {
      if (kind === 'objects' && phase === 'done') budget.allowance = allowance
    }
  }

  it('fits: the record is done', async () => {
    await rowsDone()
    const budget = view(1000)
    afterObjects(budget, FINISH)
    expect(await run(budget, { maxKeys: 100 })).toEqual({ outcome: 'done', kind: 'purge', job_id: w.purgeId })
    expect(await w.record()).toMatchObject({ status: 'done' })
  })

  it('does not fit: the record stays running with the lease released, and the next run writes done', async () => {
    await rowsDone()
    const budget = view(1000)
    afterObjects(budget, FINISH - 1)
    expect(await run(budget, { maxKeys: 100 })).toEqual({ outcome: 'running', kind: 'purge', job_id: w.purgeId })
    expect(await w.record()).toMatchObject({ status: 'running', counts: null })
    await released()
    await resumes()
  })
})
