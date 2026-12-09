import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { UnitDriftError, type D1Binding } from '@vibase/storage'
import { fileBlobKey } from '../messaging/r2-keys.js'
import { r2ObjectStore } from '../objects/store.js'
import { batchedObjectsCases, spyStore, type BatchedAdapter } from '../test/batched-objects-cases.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { fakeR2Bucket } from '../test/objects.js'
import { all, anchor, populate, progressOf, purgeKit } from '../test/purge-kit.js'
import { runPurgeObjects } from './purge-engine.js'

// [[CORE928]] groups 1 to 3 on the purge engine: the objects call deletes what it listed in one R2 call per 1,000 objects, after the caller's check,
// and forgets it in one unit.
let e: Engine
let purgeId: string
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())

const adapter: BatchedAdapter = {
  get e() {
    return e
  },
  table: 'connection_purge_objects',
  guarded: true,
  async setup() {
    await e.reset()
    const kit = await purgeKit(e)
    const fx = await populate(kit)
    await anchor(kit, fx)
    const bucket = fakeR2Bucket({ listPageSize: 2 })
    const store = r2ObjectStore(bucket)
    for (const p of Object.values(fx.parts)) {
      if (p.contentKey)
        for (const k of ['v1/body.md', 'v1/original.eml', 'v2/body.md']) await store.put(`${p.contentKey}/${k}`, 'x')
      for (const k of p.keys) await store.put(fileBlobKey(k), 'x')
    }
    await kit.disconnect()
    purgeId = await kit.queue()
    expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
    return bucket
  },
  run: (binding, store, options) => runPurgeObjects(binding, purgeId, store, options),
  pending: async () =>
    (await all(e, 'select "key", kind from connection_purge_objects order by "key"')) as {
      key: string
      kind: string
    }[],
  deleted: async () => (await progressOf(e, purgeId)).objects_deleted,
}

batchedObjectsCases(adapter, 'purge')

describe('purge only', () => {
  it('a call without the check does not compile', async () => {
    // @ts-expect-error the check is required
    const call = runPurgeObjects(e.binding as D1Binding, purgeId, r2ObjectStore(fakeR2Bucket()), {})
    await call.catch(() => undefined)
  })

  it("a tally written between the forget unit's read and its commit is not overwritten: every row is left", async () => {
    const bucket = await adapter.setup()
    const rows = await adapter.pending()
    // The units before the forget are what is left and the pending keys: the hook fires on the third.
    e.betweenPlanAndCommit(async () =>
      e.betweenPlanAndCommit(async () =>
        e.betweenPlanAndCommit(() => e.update('connection_purges', purgeId, { progress: { objects_deleted: 100 } })),
      ),
    )
    const spy = spyStore(r2ObjectStore(bucket))
    await expect(
      runPurgeObjects(e.binding as D1Binding, purgeId, spy.store, { check: async () => true }),
    ).rejects.toBeInstanceOf(UnitDriftError)
    expect(await adapter.pending()).toEqual(rows)
    expect(await progressOf(e, purgeId)).toEqual({ objects_deleted: 100 })
  })
})
