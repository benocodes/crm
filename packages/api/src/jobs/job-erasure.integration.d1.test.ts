import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { fileBlobKey } from '../messaging/r2-keys.js'
import { r2ObjectStore, type ObjectStore } from '../objects/store.js'
import type { ErasureKit } from '../test/erasure-kit.js'
import { RUN_AT, erasureRow, interrupting, openEngineKit, world, type World } from '../test/erasure-engine-kit.js'
import { fakeR2Bucket, type FakeR2Bucket } from '../test/objects.js'
import { jobDriver, type JobDriver, type RunOver } from '../test/job-workflow-kit.js'
import { JOB_LEASE_MS, JOB_RUN_MS } from './job-runner.js'

// [[CORE900]] group 2 ([[CORE875]] D19, D24; 900.2), ported by [[CORE942]] onto `dispatchJob` and the Workflow step: a queued erasure driven to `done` by repeated
// step-sized runs, with its rows and R2 objects.
const engine = vi.hoisted(() => ({
  after: null as null | ((phase: string, kind: 'rows' | 'objects') => void),
}))
vi.mock('../erasures/engine.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../erasures/engine.js')>()
  return {
    ...real,
    runErasure: async (...args: Parameters<typeof real.runErasure>) => {
      const out = await real.runErasure(...args)
      engine.after?.(out.phase, 'rows')
      return out
    },
    runErasureObjects: async (...args: Parameters<typeof real.runErasureObjects>) => {
      const out = await real.runErasureObjects(...args)
      engine.after?.(out.phase, 'objects')
      return out
    },
  }
})

let kit: ErasureKit
let w: World
let id: string
let bucket: FakeR2Bucket
let t: { now: number }
let driver: JobDriver
beforeAll(async () => {
  kit = await openEngineKit()
})
afterAll(() => kit.close())
beforeEach(async () => {
  engine.after = null
  w = await world(kit)
  bucket = fakeR2Bucket()
  const store = r2ObjectStore(bucket)
  const gone = new Set(w.removed.messages)
  const goneFiles = new Set(w.removed.files)
  for (const m of await kit.all('select id, content_key from messages'))
    if (gone.has(m.id as string)) await store.put(`${m.content_key as string}/v1/body.md`, 'x')
  for (const f of await kit.all('select id, storage_key from files'))
    if (goneFiles.has(f.id as string)) await store.put(fileBlobKey(f.storage_key as string), 'x')
  id = await w.queue()
  t = { now: Date.parse(RUN_AT) }
  driver = jobDriver(kit.e, r2ObjectStore(bucket), t, kit.definitions)
  /** Every engine call that works uses up the step's time budget; the `rows_done` answer a later step starts with is a read. */
  engine.after = (phase, kind) => {
    if (!(kind === 'rows' && phase === 'rows_done')) t.now += JOB_RUN_MS
  }
})

const run = (over: RunOver = {}) => driver.run({ maxKeys: 2, ...over })
const finished = () => ({ outcome: 'done', kind: 'erasure', job_id: id })
const erasureEvents = async () => (await kit.e.events()).filter((ev) => ev.resource_type === 'erasure')
const iso = (ms: number) => new Date(ms).toISOString()
const tallies = async () => {
  const p = JSON.parse((await erasureRow(kit, id)).progress as string)
  return { messages_removed: p.messages_removed ?? 0, files_removed: p.files_removed ?? 0 }
}
const KEYS = ['contact_ids', 'created_at', 'created_by', 'finished_at', 'id', 'identity_ids', 'status', 'updated_at']

describe('a queued erasure is driven to done', () => {
  it('through repeated step-sized steps: rows and objects gone, one erasure.updated, nothing at the claim or between', async () => {
    const queued = await erasureRow(kit, id)
    expect(await driver.dispatch({ maxKeys: 2 })).toMatchObject({ outcome: 'started', kind: 'erasure', job_id: id })
    let calls = 0
    for (;;) {
      const out = await driver.step({ maxKeys: 2 })
      calls++
      if (out.outcome === 'done') break
      expect(out.outcome).toBe('more')
      // The lease is held between steps, and nothing but `progress` has moved: no status, no `updated_at`, no event.
      const row = await erasureRow(kit, id)
      expect(row.lease_token).toBe(driver.params().token)
      expect({ ...row, progress: queued.progress, lease_token: null, lease_until: null }).toEqual(queued)
      expect(await erasureEvents()).toEqual([])
      expect(calls).toBeLessThan(80)
    }
    expect(calls).toBeGreaterThan(5)
    expect(await driver.finish()).toEqual({ outcome: 'done' })
    const done = await erasureRow(kit, id)
    expect(done).toMatchObject({ status: 'done', lease_token: null, lease_until: null, last_error_code: null })
    expect(done.finished_at).toBe(done.updated_at)
    expect(done.finished_at).not.toBeNull()
    for (const column of ['id', 'contact_id', 'contact_ids', 'identity_ids', 'created_by'])
      expect(done[column], column).toBe(queued[column])
    expect(await kit.all('select * from erasure_objects')).toEqual([])
    expect([...bucket.objects.keys()]).toEqual([])
    expect(await kit.all('select 1 from contacts where id = ?', w.contact)).toEqual([])
    expect((await tallies()).messages_removed).toBeGreaterThan(0)
    expect((await tallies()).files_removed).toBeGreaterThan(0)

    const events = await erasureEvents()
    expect(events.map((ev) => [ev.type, ev.resource_id, ev.actor_id, ev.created_at])).toEqual([
      ['erasure.updated', id, kit.e.user2Id, done.finished_at],
    ])
    const [{ before, after }] = events as [{ before: Record<string, any>; after: Record<string, any> }]
    expect(Object.keys(before).sort()).toEqual(KEYS)
    expect(Object.keys(after).sort()).toEqual(KEYS)
    expect(before).toMatchObject({ status: 'queued', finished_at: null, updated_at: queued.updated_at })
    expect(after).toMatchObject({
      status: 'done',
      finished_at: done.finished_at,
      contact_ids: JSON.parse(queued.contact_ids as string),
      identity_ids: JSON.parse(queued.identity_ids as string),
    })

    // A done erasure is never claimed again.
    t.now += JOB_LEASE_MS
    expect(await run()).toEqual({ outcome: 'idle' })
    expect(await erasureEvents()).toHaveLength(1)
  })

  it('the dispatcher and the step write only the lease, the error and, once, the finish', async () => {
    const { binding, sent } = kit.recording()
    for (let i = 0; i < 80; i++) if ((await run({ binding })).outcome === 'done') break
    expect((await erasureRow(kit, id)).status).toBe('done')
    const writes = sent.map((s) => s.sql).filter((s) => /^\s*(update|insert into|delete from) "erasures"/i.test(s))
    const columns = (text: string) => [...text.match(/set (.*) where/)![1]!.matchAll(/"(\w+)" = /g)].map((m) => m[1]!)
    const seen = new Set(writes.flatMap(columns))
    expect([...seen].sort()).toEqual(
      [
        'failures', // [[CORE929]]: the finish sets the back-off count back
        'finished_at',
        'lease_token',
        'lease_until',
        'progress',
        'retry_at',
        'status',
        'updated_at',
      ].sort(),
    )
    expect(writes.filter((s) => columns(s).includes('status'))).toHaveLength(1)
    // `progress` is written by the engine's chunks alone, never together with a lease column.
    for (const s of writes) if (columns(s).includes('progress')) expect(columns(s)).toEqual(['progress'])
  })

  it('the progress counts stay through a failed call, its retry and the finish', async () => {
    let failures = 1
    const inner = r2ObjectStore(bucket)
    const flaky: ObjectStore = {
      ...inner,
      async delete(keys) {
        if (failures-- > 0) throw new Error('R2 down')
        await inner.delete(keys)
      },
    }
    let removed!: Awaited<ReturnType<typeof tallies>>
    let failed = false
    let last = { messages_removed: 0, files_removed: 0 }
    for (let i = 0; i < 80; i++) {
      const out = await run({ objects: flaky })
      const now_ = await tallies()
      expect(now_.messages_removed).toBeGreaterThanOrEqual(last.messages_removed)
      expect(now_.files_removed).toBeGreaterThanOrEqual(last.files_removed)
      last = now_
      if (out.outcome === 'failed') {
        expect(out).toEqual({ outcome: 'failed', kind: 'erasure', job_id: id, code: 'object_store' })
        failed = true
        removed = now_
        // Past the kept lease and its 1 min back-off.
        t.now += JOB_LEASE_MS + 2 * 60_000
      }
      if (out.outcome === 'done') break
    }
    expect(failed).toBe(true)
    expect(removed.messages_removed).toBeGreaterThan(0)
    expect((await erasureRow(kit, id)).status).toBe('done')
    expect(await tallies()).toEqual(removed)
  })

  it('progress that moved under the finish is a drift: nothing finished, no event, and the next claim finishes', async () => {
    const { binding, state } = interrupting(
      kit,
      (sql) => /^\s*update "erasures" set .*"status" = /i.test(sql),
      () => kit.all("update erasures set progress = json_set(progress, '$.messages_removed', 99) where id = ?", id),
    )
    // The finish unit's drift is `lease_lost` (the record stands, 930.2): the lease lapses by itself and the next claim records it (929.4) before the job runs again.
    expect(await run({ binding })).toEqual({ outcome: 'lease_lost', kind: 'erasure', job_id: id })
    expect(state.fired).toBe(true)
    expect(await erasureRow(kit, id)).toMatchObject({ status: 'queued', finished_at: null })
    expect(await erasureEvents()).toEqual([])
    t.now += JOB_LEASE_MS
    expect(await run()).toEqual({ outcome: 'backoff' })
    t.now += 2 * 60_000
    expect(await run()).toEqual(finished())
    expect((await tallies()).messages_removed).toBe(99)
    expect(await erasureEvents()).toHaveLength(1)
  })

  it('finishes in one instance when nothing limits it', async () => {
    engine.after = null
    expect(await run({ maxKeys: 100 })).toEqual(finished())
    expect(iso(t.now)).toBe((await erasureRow(kit, id)).finished_at)
    expect(await erasureEvents()).toHaveLength(1)
  })
})
