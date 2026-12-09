import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openD1Engine, type Engine } from '../test/engines.js'
import { all } from '../test/purge-kit.js'
import { purgeWorld, type PurgeWorld } from '../test/job-workflow-kit.js'
import type { ObjectStore } from '../objects/store.js'
import { JOB_DELETE_MARGIN_MS, JOB_LEASE_MS } from './job-runner.js'

// [[CORE928]] group 2 (D8), ported by [[CORE942]] onto the Workflow step: through the step, no R2 delete is sent unless the record still holds this run's token with the margin of lease left,
// checked from the record immediately before each delete call.
let e: Engine
let w: PurgeWorld
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(async () => {
  w = await purgeWorld(e)
})

/** The step's store, with `act` run once just before the n-th call of `op`, and every delete call counted. */
function interfering(op: 'list' | 'delete', n: number, act: () => Promise<void>) {
  const calls = { list: 0, delete: 0 }
  const store: ObjectStore = {
    ...w.store,
    async list(prefix) {
      if (op === 'list' && ++calls.list === n) await act()
      else if (op !== 'list') calls.list++
      return w.store.list(prefix)
    },
    async delete(keys) {
      calls.delete++
      if (op === 'delete' && calls.delete === n) await act()
      await w.store.delete(keys)
    },
  }
  return { store, calls }
}
const pendingRows = async () => (await all(e, 'select count(*) as n from connection_purge_objects'))[0]!.n as number
/** More than 1,000 objects under every message prefix, so one objects call needs two delete calls. */
const lengthen = async () => {
  for (const p of Object.values(w.fx.parts))
    if (p.contentKey) for (let i = 0; i < 1100; i++) await w.store.put(`${p.contentKey}/v3/${i}`, 'x')
}

describe('the lease is read before each delete call', () => {
  const iso = (ms: number) => new Date(ms).toISOString()
  it.each([
    ['the token was replaced', () => ({ lease_token: 'taken-over' }), { lease_token: 'taken-over' }],
    ['the lease lapsed', () => ({ lease_until: iso(w.now - 1) }), {}],
    ['the lease has less than the margin left', () => ({ lease_until: iso(w.now + JOB_DELETE_MARGIN_MS - 1) }), {}],
  ])(
    '%s: no delete is sent, nothing is forgotten and the step ends lease_lost writing nothing',
    async (_n, patch, held) => {
      const interfered = interfering('list', 1, () => e.update('connection_purges', w.purgeId, patch() as never))
      expect(await w.run({ objects: interfered.store })).toEqual({
        outcome: 'lease_lost',
        kind: 'purge',
        job_id: w.purgeId,
      })
      expect(interfered.calls.delete).toBe(0)
      expect(w.store.deletes).toEqual([])
      expect(await pendingRows()).toBeGreaterThan(0)
      const record = await w.record()
      expect(record).toMatchObject({ last_error_code: null, ...held })
      expect(JSON.parse(record.progress as string).objects_deleted).toBeUndefined()
    },
  )

  it('a lease with exactly the margin left still sends its delete', async () => {
    const interfered = interfering('list', 1, () =>
      e.update('connection_purges', w.purgeId, { lease_until: iso(w.now + JOB_DELETE_MARGIN_MS) }),
    )
    // The write that follows asserts the lease it renewed, which the test replaced: the step ends lease_lost after the delete.
    await w.run({ objects: interfered.store })
    expect(interfered.calls.delete).toBe(1)
  })

  it('a refusal before the second delete call of one objects call leaves the first sent and nothing forgotten', async () => {
    await lengthen()
    const replaced = interfering('delete', 2, () =>
      e.update('connection_purges', w.purgeId, { lease_token: 'taken-over' }),
    )
    expect(await w.run({ objects: replaced.store, maxKeys: 100 })).toEqual({
      outcome: 'lease_lost',
      kind: 'purge',
      job_id: w.purgeId,
    })
    expect(replaced.calls.delete).toBe(2)
    expect(await pendingRows()).toBeGreaterThan(0)
    expect(await w.record()).toMatchObject({ lease_token: 'taken-over', last_error_code: null })
  })
})

describe('a delete that fails in the middle of one objects call', () => {
  it('keeps the lease and every row, and the next run after the lease lapses finishes with every object gone', async () => {
    await lengthen()
    let calls = 0
    const failing: ObjectStore = {
      ...w.store,
      async delete(keys) {
        if (++calls === 2) throw new Error('R2 down')
        await w.store.delete(keys)
      },
    }
    const out = await w.run({ objects: failing, maxKeys: 100 })
    expect(out).toEqual({ outcome: 'failed', kind: 'purge', job_id: w.purgeId, code: 'object_store' })
    expect(await pendingRows()).toBeGreaterThan(0)
    expect(await w.record()).toMatchObject({ last_error_code: 'object_store' })
    // [[CORE929]] P2: the kept lease's token is cleared and its time kept; the job backs off 1 min from when it lapses.
    expect(await w.record()).toMatchObject({ lease_token: null, failures: 1 })
    expect((await w.record()).lease_until).not.toBeNull()
    w.advance(JOB_LEASE_MS + 2 * 60_000)
    await w.untilDone({ maxKeys: 100 })
    expect(await pendingRows()).toBe(0)
    expect(await w.record()).toMatchObject({ status: 'done' })
  })
})
