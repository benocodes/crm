import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { fileBlobKey } from '../messaging/r2-keys.js'
import { r2ObjectStore, type ObjectStore } from '../objects/store.js'
import type { ErasureKit } from '../test/erasure-kit.js'
import { RUN_AT, dumpAll, erase, openEngineKit, world, type World } from '../test/erasure-engine-kit.js'
import { allowDeletes, fakeR2Bucket, type FakeR2Bucket } from '../test/objects.js'
import { ErasureRefused, runErasureObjects } from './engine.js'

// [[CORE879]] group 1 ([[CORE875]] D16, D24): the objects phase of an erasure. The store is the R2 adapter over a fake bucket that lists two keys a
// page, so every message prefix (three objects) needs a second page.
let kit: ErasureKit
let w: World
let id: string
let bucket: FakeR2Bucket
beforeAll(async () => {
  kit = await openEngineKit()
})
afterAll(() => kit.close())

const prefixObjects = (contentKey: string) => [
  `${contentKey}/v1/body.md`,
  `${contentKey}/v1/original.eml`,
  `${contentKey}/v2/body.md`,
]
let survivors: string[]
let removed: string[]
let blobs: string[]

beforeEach(async () => {
  w = await world(kit)
  bucket = fakeR2Bucket({ listPageSize: 2 })
  const store = r2ObjectStore(bucket)
  const messages = await kit.all('select id, content_key from messages')
  const files = await kit.all('select id, storage_key from files')
  const gone = new Set(w.removed.messages)
  const goneFiles = new Set(w.removed.files)
  removed = messages.filter((m) => gone.has(m.id as string)).map((m) => m.content_key as string)
  blobs = files.filter((f) => goneFiles.has(f.id as string)).map((f) => f.storage_key as string)
  for (const m of messages) for (const k of prefixObjects(m.content_key as string)) await store.put(k, 'x')
  for (const f of files) await store.put(fileBlobKey(f.storage_key as string), 'x')
  // An object beside a removed prefix that only a listing without the slash would take.
  await store.put(`${removed[0]}0/v1/body.md`, 'x')
  survivors = [...bucket.objects.keys()]
    .filter((k) => !removed.some((p) => k.startsWith(`${p}/`)) && !blobs.some((b) => k === fileBlobKey(b)))
    .sort()
  id = await w.queue()
})

const run = (objects: ObjectStore, options: { maxKeys?: number } = {}, erasureId = id) =>
  runErasureObjects(kit.e.binding as D1Binding, erasureId, kit.definitions, objects, {
    check: allowDeletes,
    ...options,
  })
const store = () => r2ObjectStore(bucket)
const rows = async () =>
  (await kit.all('select "key", kind from erasure_objects order by "key"')).map((r) => r.key as string)
const stored = () => [...bucket.objects.keys()].sort()
const rowsDone = async () => {
  expect(await erase(kit, id)).toEqual({ phase: 'rows_done' })
  expect(await rows()).toEqual([...removed, ...blobs].sort())
}

describe('the objects phase', () => {
  it('deletes every object under each removed prefix and each removed blob, forgets the rows and answers done', async () => {
    await rowsDone()
    expect(removed.length).toBeGreaterThan(1)
    expect(blobs.length).toBeGreaterThan(1)
    expect(await run(store())).toEqual({ phase: 'done' })
    expect(stored()).toEqual(survivors)
    expect(await rows()).toEqual([])
  })

  it('writes nothing but erasure_objects: no event, no status', async () => {
    await rowsDone()
    const before = await dumpAll(kit)
    await run(store())
    expect(await dumpAll(kit)).toEqual({ ...before, erasure_objects: [] })
  })

  it('forgets each row only after its delete has resolved', async () => {
    await rowsDone()
    const inner = store()
    const seen: { key: string; rowPresent: boolean }[] = []
    const watching: ObjectStore = {
      ...inner,
      async delete(keys) {
        await inner.delete(keys)
        // The delete has taken effect but its promise has not resolved: the rows must all still be there.
        const pending = await rows()
        for (const k of typeof keys === 'string' ? [keys] : keys)
          seen.push({ key: k, rowPresent: pending.some((p) => k.startsWith(`${p}/`)) })
      },
    }
    await run(watching)
    expect(seen).toHaveLength(removed.length * 3 + blobs.length)
    expect(seen.filter((s) => !s.rowPresent)).toEqual([])
  })

  it.each([
    ['a prefix delete', 'prefix', 'delete'],
    ['a prefix listing', 'prefix', 'list'],
    ['a blob delete', 'blob', 'delete'],
  ])('%s that fails leaves its row; the next call deletes it and forgets it', async (_n, which, op) => {
    await rowsDone()
    const failing = which === 'prefix' ? [...removed].sort()[0]! : [...blobs].sort()[0]!
    const inner = store()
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
    expect(await rows()).toContain(failing)
    expect(stored().some((k) => k.startsWith(`${failing}/`))).toBe(true)
    expect(await run(store())).toEqual({ phase: 'done' })
    expect(stored()).toEqual(survivors)
    expect(await rows()).toEqual([])
  })

  it('handles at most maxKeys rows a call and is done only when no row is left', async () => {
    await rowsDone()
    const total = removed.length + blobs.length
    expect(await run(store(), { maxKeys: total - 1 })).toEqual({ phase: 'objects' })
    expect(await rows()).toHaveLength(1)
    expect(await run(store(), { maxKeys: total - 1 })).toEqual({ phase: 'done' })
  })

  it('takes only the keys of its own erasure', async () => {
    await rowsDone()
    const other = '0192f000-0000-7000-8000-0000000000aa'
    await kit.all(
      'insert into erasures (id, contact_id, contact_ids, identity_ids, status, created_by, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?)',
      other,
      other,
      JSON.stringify([other]),
      '[]',
      'queued',
      kit.e.userId,
      RUN_AT,
      RUN_AT,
    )
    await kit.all("insert into erasure_objects (erasure_id, \"key\", kind) values (?, 'other/key', 'blob')", other)
    expect(await run(store())).toEqual({ phase: 'done' })
    expect(await rows()).toEqual(['other/key'])
  })

  /** No object and no row goes. */
  const untouched = async (call: () => Promise<unknown>) => {
    const [objects, keys] = [stored(), await rows()]
    const answer = await call()
    expect(stored()).toEqual(objects)
    expect(await rows()).toEqual(keys)
    return answer
  }

  it.each([1, 2, 3])(
    'refuses before rows_done (after %i chunks), answering the phase and deleting nothing',
    async (chunks) => {
      const { phase } = await erase(kit, id, { chunkSize: 1, maxChunks: chunks })
      expect(phase).not.toBe('rows_done')
      expect((await rows()).length).toBeGreaterThan(0)
      expect(await untouched(() => run(store()))).toEqual({ phase })
    },
  )

  it('refuses a finished erasure, deleting nothing', async () => {
    await rowsDone()
    await kit.all("update erasures set status = 'done', finished_at = ? where id = ?", RUN_AT, id)
    await untouched(async () => {
      await expect(run(store())).rejects.toMatchObject({ name: 'ErasureRefused', code: 'done' })
    })
  })

  it('refuses an unknown erasure', async () => {
    await rowsDone()
    await untouched(async () => {
      await expect(run(store(), {}, '0192f000-0000-7000-8000-00000000dead')).rejects.toBeInstanceOf(ErasureRefused)
    })
  })
})
