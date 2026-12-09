// Test-only ([[CORE928]] groups 1 to 3): what the batched objects call of a purge and of an erasure must do, as one body over two adapters. A fake
// bucket lists two keys a page; every message prefix holds three objects and every blob one.
import { describe, expect, it } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { fileBlobKey } from '../messaging/r2-keys.js'
import { r2ObjectStore, type ObjectStore } from '../objects/store.js'
import type { Engine } from './engines.js'
import type { FakeR2Bucket } from './objects.js'

/** The caller's check, as the engines take it: true when a delete may be sent. */
export type DeleteCheck = () => Promise<boolean>

export interface BatchedAdapter {
  e: Engine
  /** A fresh world with the rows phase done and the bucket holding every pending key's objects, and others nothing pending names. */
  setup(): Promise<FakeR2Bucket>
  /** Runs one objects call. */
  run(
    binding: D1Binding,
    store: ObjectStore,
    options: { maxKeys?: number; check: DeleteCheck },
  ): Promise<{ phase: string }>
  table: 'connection_purge_objects' | 'erasure_objects'
  /** The pending keys, sorted. */
  pending(): Promise<{ key: string; kind: string }[]>
  /** `objects_deleted` of a purge; undefined for an erasure, which counts nothing, and for a purge that counted nothing yet. */
  deleted(): Promise<number | undefined>
  /** Whether the forget unit asserts that every key's row is still there (a purge; an erasure's had no guard). */
  guarded: boolean
}

/** A D1 that records the SQL of every batch, so a test counts the units that forget keys. */
export function watchedD1(real: D1Like) {
  const batches: string[][] = []
  const sqlOf = new WeakMap<object, string>()
  const inners = new WeakMap<object, D1PreparedLike>()
  const wrap = (inner: D1PreparedLike, sql: string): D1PreparedLike => {
    const w: D1PreparedLike = {
      bind: (...v: unknown[]) => wrap(inner.bind(...v), sql),
      run: () => inner.run(),
      all: () => inner.all(),
      first: () => inner.first(),
    }
    inners.set(w, inner)
    sqlOf.set(w, sql)
    return w
  }
  const d1: D1Like = {
    prepare: (query: string) => wrap(real.prepare(query), query),
    batch(statements: D1PreparedLike[]) {
      batches.push(statements.map((s) => sqlOf.get(s) ?? ''))
      return real.batch(statements.map((s) => inners.get(s) ?? s))
    },
  }
  return { d1, batches }
}

export const bindingOf = (e: Engine, d1: D1Like): D1Binding =>
  d1Binding(d1, { organizationId: e.organizationId, authProvider: e.authProvider, authOrgId: e.authOrgId })

/** A store that records every `delete` call's keys and can act just before each. */
export function spyStore(
  inner: ObjectStore,
  hooks: { beforeDelete?: (n: number) => Promise<void>; list?: ObjectStore['list'] } = {},
) {
  const calls: string[][] = []
  const store: ObjectStore = {
    ...inner,
    ...(hooks.list ? { list: hooks.list } : {}),
    async delete(keys) {
      calls.push([keys].flat())
      await hooks.beforeDelete?.(calls.length)
      await inner.delete(keys)
    },
  }
  return { store, calls }
}

const allowed: DeleteCheck = async () => true
const LONG = 1100

export function batchedObjectsCases(a: BatchedAdapter, label: string) {
  let bucket: FakeR2Bucket
  const stored = () => [...bucket.objects.keys()].sort()
  const forgets = (batches: string[][]) =>
    batches.filter((b) => b.some((s) => new RegExp(`^\\s*delete from "${a.table}"`, 'i').test(s))).length
  /** Every stored object a pending key names. */
  const found = async () =>
    (await a.pending()).flatMap((r) =>
      r.kind === 'blob'
        ? [fileBlobKey(r.key)].filter((k) => bucket.objects.has(k))
        : stored().filter((k) => k.startsWith(`${r.key}/`)),
    )
  const lengthen = async () => {
    const prefix = (await a.pending()).find((r) => r.kind === 'message_prefix')!.key
    for (let i = 0; i < LONG; i++) await r2ObjectStore(bucket).put(`${prefix}/v3/${i}`, 'x')
  }
  const dropKind = (kind: string) => a.e.d1!.prepare(`delete from "${a.table}" where kind = ?`).bind(kind).run()

  describe(`${label}: one delete call per 1,000 objects, one forget unit`, () => {
    it.each([
      ['prefixes only', 'blob', 1],
      ['blobs only', 'message_prefix', 1],
      ['mixed, a shared blob kept', null, 1],
      ['more than 1,000 objects across the call', null, 2],
    ] as const)('%s', async (name, drop, calls) => {
      bucket = await a.setup()
      if (drop) await dropKind(drop)
      if (name.startsWith('more')) await lengthen()
      const before = await found()
      expect(before.length).toBeGreaterThan(1)
      const survivors = stored().filter((k) => !before.includes(k))
      const tally = (await a.deleted()) ?? 0
      const w = watchedD1(a.e.d1!)
      const spy = spyStore(r2ObjectStore(bucket))
      expect(await a.run(bindingOf(a.e, w.d1), spy.store, { check: allowed })).toEqual({ phase: 'done' })
      expect(spy.calls).toHaveLength(calls)
      expect(spy.calls.flat().sort()).toEqual([...before].sort())
      expect(Math.max(...spy.calls.map((c) => c.length))).toBeLessThanOrEqual(1000)
      expect(forgets(w.batches)).toBe(1)
      expect(await a.pending()).toEqual([])
      expect(stored()).toEqual(survivors)
      const counted = await a.deleted()
      if (a.guarded) expect((counted ?? 0) - tally).toBe(before.length)
    })
  })

  describe(`${label}: the lease check`, () => {
    it('is asked before every delete call, and every call it allows is sent', async () => {
      bucket = await a.setup()
      await lengthen()
      const order: string[] = []
      const spy = spyStore(r2ObjectStore(bucket), { beforeDelete: async () => void order.push('delete') })
      const check: DeleteCheck = async () => (order.push('check'), true)
      await a.run(bindingOf(a.e, a.e.d1!), spy.store, { check })
      expect(order).toEqual(['check', 'delete', 'check', 'delete'])
    })

    it('a refusal before the first delete sends nothing, forgets nothing and answers lease_lost', async () => {
      bucket = await a.setup()
      const [rows, objects, tally] = [await a.pending(), stored(), await a.deleted()]
      const w = watchedD1(a.e.d1!)
      const spy = spyStore(r2ObjectStore(bucket))
      expect(await a.run(bindingOf(a.e, w.d1), spy.store, { check: async () => false })).toEqual({
        phase: 'lease_lost',
      })
      expect(spy.calls).toEqual([])
      expect(forgets(w.batches)).toBe(0)
      expect(await a.pending()).toEqual(rows)
      expect(stored()).toEqual(objects)
      expect(await a.deleted()).toEqual(tally)
    })

    it('a refusal before the second delete call leaves the first sent and nothing forgotten', async () => {
      bucket = await a.setup()
      await lengthen()
      const [rows, tally] = [await a.pending(), await a.deleted()]
      const w = watchedD1(a.e.d1!)
      const spy = spyStore(r2ObjectStore(bucket))
      let asked = 0
      expect(await a.run(bindingOf(a.e, w.d1), spy.store, { check: async () => ++asked < 2 })).toEqual({
        phase: 'lease_lost',
      })
      expect(spy.calls).toHaveLength(1)
      expect(forgets(w.batches)).toBe(0)
      expect(await a.pending()).toEqual(rows)
      expect(await a.deleted()).toEqual(tally)
    })

    it('keys that name no object send no delete and ask no check, and are forgotten', async () => {
      bucket = await a.setup()
      // A blob's one object is its derived key, deleted whether or not it is there: only prefixes can name nothing.
      await dropKind('blob')
      bucket.objects.clear()
      let asked = 0
      const spy = spyStore(r2ObjectStore(bucket))
      expect(await a.run(bindingOf(a.e, a.e.d1!), spy.store, { check: async () => (asked++, true) })).toEqual({
        phase: 'done',
      })
      expect([spy.calls, asked]).toEqual([[], 0])
      expect(await a.pending()).toEqual([])
    })

    it('a call without the check does not compile', async () => {
      bucket = await a.setup()
      // @ts-expect-error the check is required
      const call = a.run(bindingOf(a.e, a.e.d1!), r2ObjectStore(bucket), {})
      await call.catch(() => undefined)
    })
  })

  describe(`${label}: partial states leave every row of the call`, () => {
    it.each([
      ['the first delete call throws', 1],
      ['a later delete call throws', 2],
    ] as const)('%s', async (_n, failAt) => {
      bucket = await a.setup()
      await lengthen()
      const [rows, tally, before] = [await a.pending(), await a.deleted(), await found()]
      const w = watchedD1(a.e.d1!)
      const spy = spyStore(r2ObjectStore(bucket), {
        beforeDelete: async (n) => {
          if (n === failAt) throw new Error('R2 down')
        },
      })
      await expect(a.run(bindingOf(a.e, w.d1), spy.store, { check: allowed })).rejects.toThrow('R2 down')
      expect(forgets(w.batches)).toBe(0)
      expect(await a.pending()).toEqual(rows)
      expect(await a.deleted()).toEqual(tally)
      expect(await a.run(bindingOf(a.e, a.e.d1!), r2ObjectStore(bucket), { check: allowed })).toEqual({ phase: 'done' })
      expect(await a.pending()).toEqual([])
      expect(stored().filter((k) => before.includes(k))).toEqual([])
    })

    it('a listing that throws after an earlier key listed', async () => {
      bucket = await a.setup()
      const [rows, tally, before] = [await a.pending(), await a.deleted(), await found()]
      const second = rows.filter((r) => r.kind === 'message_prefix')[1]!.key
      const inner = r2ObjectStore(bucket)
      const spy = spyStore(inner, {
        list: async (prefix) => {
          if (prefix === `${second}/`) throw new Error('R2 down')
          return inner.list(prefix)
        },
      })
      const w = watchedD1(a.e.d1!)
      await expect(a.run(bindingOf(a.e, w.d1), spy.store, { check: allowed })).rejects.toThrow('R2 down')
      expect(spy.calls).toEqual([])
      expect(forgets(w.batches)).toBe(0)
      expect(await a.pending()).toEqual(rows)
      expect(await a.deleted()).toEqual(tally)
      expect(await a.run(bindingOf(a.e, a.e.d1!), inner, { check: allowed })).toEqual({ phase: 'done' })
      expect(stored().filter((k) => before.includes(k))).toEqual([])
    })

    it('a row removed meanwhile drifts the forget unit: nothing is forgotten or counted', async () => {
      if (!a.guarded) return
      bucket = await a.setup()
      const rows = await a.pending()
      const spy = spyStore(r2ObjectStore(bucket), {
        beforeDelete: async () =>
          void (await a.e.d1!.prepare(`delete from "${a.table}" where "key" = ?`).bind(rows[0]!.key).run()),
      })
      await expect(a.run(bindingOf(a.e, a.e.d1!), spy.store, { check: allowed })).rejects.toBeDefined()
      expect((await a.pending()).map((r) => r.key)).toEqual(rows.slice(1).map((r) => r.key))
      expect(await a.deleted()).toBeUndefined()
    })
  })
}
