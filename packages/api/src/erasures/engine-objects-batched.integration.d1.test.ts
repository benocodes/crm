import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { fileBlobKey } from '../messaging/r2-keys.js'
import { r2ObjectStore } from '../objects/store.js'
import { batchedObjectsCases, type BatchedAdapter } from '../test/batched-objects-cases.js'
import type { ErasureKit } from '../test/erasure-kit.js'
import { erase, openEngineKit, world } from '../test/erasure-engine-kit.js'
import { fakeR2Bucket } from '../test/objects.js'
import { runErasureObjects } from './engine.js'

// [[CORE928]] groups 1 to 3 on the erasure engine, the same cases as the purge's.
let kit: ErasureKit
let id: string
beforeAll(async () => {
  kit = await openEngineKit()
})
afterAll(() => kit.close())

const adapter: BatchedAdapter = {
  get e() {
    return kit.e
  },
  table: 'erasure_objects',
  guarded: false,
  async setup() {
    const w = await world(kit)
    const bucket = fakeR2Bucket({ listPageSize: 2 })
    const store = r2ObjectStore(bucket)
    for (const m of await kit.all('select content_key from messages'))
      for (const k of ['v1/body.md', 'v1/original.eml', 'v2/body.md'])
        await store.put(`${m.content_key as string}/${k}`, 'x')
    for (const f of await kit.all('select storage_key from files'))
      await store.put(fileBlobKey(f.storage_key as string), 'x')
    id = await w.queue()
    expect(await erase(kit, id)).toEqual({ phase: 'rows_done' })
    return bucket
  },
  run: (binding, store, options) => runErasureObjects(binding, id, kit.definitions, store, options),
  pending: async () =>
    (await kit.all('select "key", kind from erasure_objects order by "key"')) as { key: string; kind: string }[],
  deleted: async () => undefined,
}

batchedObjectsCases(adapter, 'erasure')

describe('erasure only', () => {
  it('a call without the check does not compile', async () => {
    // @ts-expect-error the check is required
    const call = runErasureObjects(kit.e.binding as D1Binding, id, kit.definitions, r2ObjectStore(fakeR2Bucket()), {})
    await call.catch(() => undefined)
  })
})
