import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { UnitDriftError, type D1Binding } from '@vibase/storage'
import { fileBlobKey } from '../messaging/r2-keys.js'
import { r2ObjectStore, type ObjectStore } from '../objects/store.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { allowDeletes, fakeR2Bucket, type FakeR2Bucket } from '../test/objects.js'
import {
  CONN2,
  POPULATED_PROGRESS,
  SEEDED_AT,
  all,
  anchor,
  dump,
  populate,
  progressOf,
  purgeKit,
  type Populated,
  type PurgeKit,
} from '../test/purge-kit.js'
import { PurgeRefused, runPurgeObjects } from './purge-engine.js'

// [[CHN864]] group 2 ([[CHN857]] D16, P3): the objects phase. The store is the R2 adapter over a fake bucket that lists two keys a page, so every
// message prefix (three objects) needs a second page.
let e: Engine
let kit: PurgeKit
let fx: Populated
let purgeId: string
let bucket: FakeR2Bucket
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())

const prefixObjects = (contentKey: string) => [
  `${contentKey}/v1/body.md`,
  `${contentKey}/v1/original.eml`,
  `${contentKey}/v2/body.md`,
]
/** An object beside m1's prefix that only a listing without the slash would take. */
const sibling = () => `${fx.parts.m1.contentKey}0/v1/body.md`

beforeEach(async () => {
  await e.reset()
  kit = await purgeKit(e)
  fx = await populate(kit)
  await anchor(kit, fx)
  bucket = fakeR2Bucket({ listPageSize: 2 })
  const store = r2ObjectStore(bucket)
  for (const p of Object.values(fx.parts)) {
    if (p.contentKey) for (const k of prefixObjects(p.contentKey)) await store.put(k, 'x')
    for (const k of p.keys) await store.put(fileBlobKey(k), 'x')
  }
  await store.put(sibling(), 'x')
  await kit.disconnect()
  purgeId = await kit.queue()
})

const run = (objects: ObjectStore, options: { maxKeys?: number } = {}, id = purgeId) =>
  runPurgeObjects(e.binding as D1Binding, id, objects, { check: allowDeletes, ...options })
const rows = async () =>
  (await all(e, 'select "key", kind from connection_purge_objects order by "key"')) as { key: string; kind: string }[]
const stored = () => [...bucket.objects.keys()].sort()
const removed = () => ['m1', 'm2', 'm4', 'm7', 'm8'].map((k) => fx.parts[k as keyof Populated['parts']].contentKey!)
const unshared = () => [fx.parts.m1.keys[0]!, fx.parts.m1.keys[1]!]
/** What stays: the kept and detached messages' objects, the two blobs a kept `files` row uses, and the sibling. */
const survivors = () =>
  [
    ...['m3', 'm5', 'm6'].flatMap((k) => prefixObjects(fx.parts[k as keyof Populated['parts']].contentKey!)),
    fileBlobKey(fx.parts.m3.keys[0]!),
    fileBlobKey(fx.parts.m6.keys[0]!),
    sibling(),
  ].sort()
/** 3 per removed message prefix, 1 per unshared blob. */
const DELETED = 5 * 3 + 2
const rowsDone = async () => {
  expect(await kit.run(purgeId)).toEqual({ phase: 'rows_done' })
  expect((await rows()).map((r) => r.key)).toEqual([...removed(), ...unshared()].sort())
}

describe('the objects phase', () => {
  it('deletes every object under each removed prefix, past one listing page, and each unshared blob; the rest stays', async () => {
    await rowsDone()
    expect(await run(r2ObjectStore(bucket))).toEqual({ phase: 'done' })
    expect(stored()).toEqual(survivors())
    expect(await rows()).toEqual([])
    expect(await progressOf(e, purgeId)).toEqual({ ...POPULATED_PROGRESS, objects_deleted: DELETED })
  })

  it('writes only the pending rows and progress: no event, nothing else of the database', async () => {
    await rowsDone()
    const before = await dump(e)
    await run(r2ObjectStore(bucket))
    const after = await dump(e)
    const [record] = before.connection_purges!
    expect(after).toEqual({
      ...before,
      connection_purge_objects: [],
      connection_purges: [{ ...record, progress: after.connection_purges![0]!.progress }],
    })
  })

  it('removes each row only after its delete has resolved', async () => {
    await rowsDone()
    const inner = r2ObjectStore(bucket)
    const seen: { key: string; rowPresent: boolean }[] = []
    const watching: ObjectStore = {
      ...inner,
      async delete(keys) {
        await inner.delete(keys)
        // The delete has taken effect but its promise has not resolved: the rows must all still be there.
        const pending = (await rows()).map((r) => r.key)
        for (const k of typeof keys === 'string' ? [keys] : keys)
          seen.push({ key: k, rowPresent: pending.some((p) => k.startsWith(`${p}/`)) })
      },
    }
    await run(watching)
    expect(seen).toHaveLength(DELETED)
    expect(seen.filter((s) => !s.rowPresent)).toEqual([])
  })

  it.each([
    ['a prefix delete', () => removed()[0]!, 'delete'],
    ['a prefix listing', () => removed()[0]!, 'list'],
    ['a blob delete', () => unshared()[0]!, 'delete'],
  ])(
    '%s that fails leaves its row and objects_deleted; the next call deletes it and removes the row',
    async (_n, key, op) => {
      await rowsDone()
      const failing = key()
      const inner = r2ObjectStore(bucket)
      const broken: ObjectStore = {
        ...inner,
        async delete(keys) {
          if (op === 'delete' && [keys].flat().some((k) => k.startsWith(`${failing}/`))) throw new Error('R2 down')
          await inner.delete(keys)
        },
        async list(prefix) {
          if (op === 'list' && prefix === `${failing}/`) throw new Error('R2 down')
          return inner.list(prefix)
        },
      }
      await expect(run(broken)).rejects.toThrow('R2 down')
      const left = (await rows()).map((r) => r.key)
      expect(left).toContain(failing)
      // What was counted is exactly the rows that went: 3 for each prefix, 1 for each blob.
      const goneRows = [...removed(), ...unshared()].filter((k) => !left.includes(k))
      const counted = goneRows.reduce((n, k) => n + (removed().includes(k) ? 3 : 1), 0)
      expect((await progressOf(e, purgeId)).objects_deleted ?? 0).toBe(counted)
      expect(stored().some((k) => k.startsWith(`${failing}/`))).toBe(true)

      expect(await run(inner)).toEqual({ phase: 'done' })
      expect(stored()).toEqual(survivors())
      expect((await progressOf(e, purgeId)).objects_deleted).toBe(DELETED)
    },
  )

  it('handles at most maxKeys rows a call and is done only when no row is left', async () => {
    await rowsDone()
    const store = r2ObjectStore(bucket)
    const total = (await rows()).length
    const phases: string[] = []
    for (let left = total; left > 0; left -= 3) {
      const { phase } = await run(store, { maxKeys: 3 })
      phases.push(phase)
      expect(await rows()).toHaveLength(Math.max(0, left - 3))
    }
    expect(phases).toEqual(['objects', 'objects', 'done'])
    expect(await run(store)).toEqual({ phase: 'done' })
    expect((await progressOf(e, purgeId)).objects_deleted).toBe(DELETED)
  })

  it('a row another run removed meanwhile is not counted twice', async () => {
    await rowsDone()
    const inner = r2ObjectStore(bucket)
    const first = (await rows())[0]!.key
    const racing: ObjectStore = {
      ...inner,
      async delete(keys) {
        await inner.delete(keys)
        await e.d1!.prepare('delete from connection_purge_objects where "key" = ?').bind(first).run()
      },
    }
    await expect(run(racing, { maxKeys: 1 })).rejects.toBeInstanceOf(UnitDriftError)
    expect((await progressOf(e, purgeId)).objects_deleted).toBeUndefined()
  })

  it('a tally written between the read and the removal of a row is not overwritten: nothing is written', async () => {
    await rowsDone()
    const pending = await rows()
    // The first unit reads what is left, the second the pending keys, the third removes the first row.
    e.betweenPlanAndCommit(async () =>
      e.betweenPlanAndCommit(async () =>
        e.betweenPlanAndCommit(() => e.update('connection_purges', purgeId, { progress: { objects_deleted: 100 } })),
      ),
    )
    await expect(run(r2ObjectStore(bucket), { maxKeys: 1 })).rejects.toBeInstanceOf(UnitDriftError)
    expect(await rows()).toEqual(pending)
    expect(await progressOf(e, purgeId)).toEqual({ objects_deleted: 100 })
  })

  it('deletes a long prefix in calls of at most 1000 keys', async () => {
    await rowsDone()
    const inner = r2ObjectStore(bucket)
    const prefix = removed()[0]!
    for (let i = 0; i < 1100; i++) await inner.put(`${prefix}/v3/${i}`, 'x')
    const sizes: number[] = []
    await run({
      ...inner,
      async delete(keys) {
        sizes.push([keys].flat().length)
        await inner.delete(keys)
      },
    })
    expect(Math.max(...sizes)).toBeLessThanOrEqual(1000)
    expect(stored()).toEqual(survivors())
    expect((await progressOf(e, purgeId)).objects_deleted).toBe(DELETED + 1100)
  })

  it('deletes nothing while rows of the mailbox are left', async () => {
    await kit.run(purgeId, { chunkSize: 1, maxChunks: 1 })
    expect((await rows()).length).toBeGreaterThan(0)
    const [before, objects] = [await dump(e), stored()]
    expect(await run(r2ObjectStore(bucket))).toEqual({ phase: 'messages' })
    expect(await dump(e)).toEqual(before)
    expect(stored()).toEqual(objects)
  })

  it('refuses, deleting nothing, while a connection of the account is live, and for an unknown purge', async () => {
    await rowsDone()
    const objects = stored()
    await expect(run(r2ObjectStore(bucket), {}, '00000000-0000-7000-8000-00000000dead')).rejects.toBeInstanceOf(
      PurgeRefused,
    )
    await e.update('connections', CONN2, { deleted_at: null })
    const before = await dump(e)
    await expect(run(r2ObjectStore(bucket))).rejects.toBeInstanceOf(PurgeRefused)
    expect(await dump(e)).toEqual(before)
    expect(stored()).toEqual(objects)
  })

  it('a record already done is left alone', async () => {
    await rowsDone()
    await e.update('connection_purges', purgeId, { status: 'done', counts: {}, finished_at: SEEDED_AT })
    const [before, objects] = [await dump(e), stored()]
    expect(await run(r2ObjectStore(bucket))).toEqual({ phase: 'done' })
    expect(await dump(e)).toEqual(before)
    expect(stored()).toEqual(objects)
  })
})
