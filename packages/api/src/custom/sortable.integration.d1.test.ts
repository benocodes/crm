import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createVibaseRegistry } from '../operations.js'
import { openActionKit, type ActionKit, type Actor } from '../test/action-kit.js'
import { createCustomTables } from '../test/custom-objects.js'
import type { ObjectDeclaration } from './declaration.js'
import { defineCustomObject } from './resource.js'

// [[CORE949]] D1, D2, D3, D6, D8: every declared field of a sortable kind is a sort of a custom list, paged with the opaque sorted cursor; an unsorted list keeps its last-id cursor; removal follows the field.
const KEY = 'gadgets__c'
// The enum's values order (urgent, high, low) differs from its byte order (high, low, urgent), so an enum sorted by declared order would fail the matrix.
const DECL: ObjectDeclaration = {
  fields: {
    label: { kind: 'text' },
    rank: { kind: 'integer' },
    tier: { kind: 'enum', values: ['urgent', 'high', 'low'] },
    seen: { kind: 'timestamp' },
    flag: { kind: 'boolean' },
    owner: { kind: 'reference', target: 'principals' },
  },
}
const SORTS = ['id', 'created_at', 'updated_at', 'label', 'rank', 'tier', 'seen', 'flag']
const ROWS: Record<string, unknown>[] = [
  { label: 'pear', rank: 3, tier: 'high', seen: '2027-03-01T00:00:00Z', flag: true },
  { label: 'apple', rank: 1, tier: 'urgent', seen: '2027-01-01T00:00:00Z', flag: false },
  { label: 'apple', rank: 3, tier: 'low', seen: '2027-01-01T00:00:00Z', flag: false },
  { label: 'fig', rank: -2, tier: 'high', seen: '2026-12-31T23:59:59Z', flag: true },
  { label: 'Zed', tier: 'urgent', flag: false },
  { rank: 3, seen: '2027-03-01T00:00:00Z' },
  { label: 'plum', rank: 10, tier: 'low', seen: '2027-02-01T00:00:00Z', flag: true },
]
const PATH = `/api/v1/${KEY}`
let k: ActionKit
let owner: Actor
const call = (method: string, path: string, body?: unknown) => k.call(owner, method, path, body)

async function open(decl: ObjectDeclaration, tableDecl: ObjectDeclaration = decl) {
  const registry = createVibaseRegistry({ definitions: [defineCustomObject(KEY, decl)] })
  const kit = await openActionKit({ registry })
  await createCustomTables(kit.d1, KEY, tableDecl)
  await kit.reset()
  return { kit, as: kit.as(kit.owner, registry.declaredScopes()) }
}

beforeAll(async () => {
  const o = await open(DECL)
  k = o.kit
  owner = o.as
})
afterAll(() => k.close())
let rows: Array<Record<string, any>>
beforeEach(async () => {
  await k.d1.prepare(`DELETE FROM "${KEY}"`).run()
  for (const r of ROWS) expect((await call('POST', PATH, r)).status).toBe(201)
  rows = (await call('GET', PATH)).body.data
})

/** The expected order: null lowest, byte order of text, false before true, ties by id in the direction of the sort. */
function expected(field: string, order: 'asc' | 'desc'): string[] {
  const v = (r: Record<string, any>) => (r[field] === undefined ? null : r[field])
  const cmp = (a: any, b: any) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1)
  const sign = order === 'asc' ? 1 : -1
  return [...rows].sort((a, b) => sign * (cmp(v(a), v(b)) || (a.id < b.id ? -1 : 1))).map((r) => r.id)
}
async function walk(query: string, limit = 2): Promise<string[]> {
  const out: string[] = []
  let after: string | null = null
  for (let i = 0; i < 20; i++) {
    const res: any = await call('GET', `${PATH}?${query}&limit=${limit}${after ? `&after=${after}` : ''}`)
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    out.push(...res.body.data.map((r: any) => r.id))
    after = res.body.next_cursor
    if (after === null) return out
  }
  throw new Error('the walk did not end')
}

describe('custom list sorts, by kind (D1, D2, D3, D6)', () => {
  it('the sort parameter is the convention then the sortable fields in declaration order, with no reference', async () => {
    const t = ((await call('GET', '/meta/v1/schema')).body as any).tables.find((x: any) => x.name === KEY)
    expect(t.resource.sorts.map((s: any) => s.name)).toEqual(SORTS)
    expect((await call('GET', `${PATH}?sort=owner`)).status).toBe(400)
    expect((await call('GET', `${PATH}?sort=additional_props`)).status).toBe(400)
  })
  it.each(['label', 'rank', 'tier', 'seen', 'flag', 'created_at', 'updated_at', 'id'])(
    '%s pages both orders across page boundaries, every row once',
    async (field) => {
      for (const order of ['asc', 'desc'] as const) {
        const got = await walk(`sort=${field}&order=${order}`)
        expect(got, `${field} ${order}`).toEqual(expected(field, order))
        expect(new Set(got).size).toBe(ROWS.length)
      }
    },
  )
  it('an enum sorts by stored value, not by its declared order', async () => {
    const got = await walk('sort=tier&order=asc')
    const tiers = got.map((id) => rows.find((r) => r.id === id)!.tier ?? null)
    expect(tiers).toEqual([null, 'high', 'high', 'low', 'low', 'urgent', 'urgent'])
  })
  it('false sorts before true and null before both', async () => {
    const got = await walk('sort=flag&order=asc')
    expect(got.map((id) => rows.find((r) => r.id === id)!.flag ?? null)).toEqual([
      null,
      false,
      false,
      false,
      true,
      true,
      true,
    ])
  })
  it('a cursor of one sort is refused on another, and a boolean cursor carries 0 or 1', async () => {
    const first = await call('GET', `${PATH}?sort=flag&limit=2`)
    expect(first.status).toBe(200)
    expect((await call('GET', `${PATH}?sort=rank&after=${first.body.next_cursor}`)).status).toBe(400)
    const decoded = JSON.parse(Buffer.from(first.body.next_cursor, 'base64url').toString())
    expect([null, 0, 1]).toContain(decoded[2])
  })
})

describe('an unsorted custom list is unchanged (D6)', () => {
  it('pages in ascending id order and every next_cursor is the last row id', async () => {
    const seen: string[] = []
    let after: string | null = null
    for (let i = 0; i < 10; i++) {
      const res: any = await call('GET', `${PATH}?limit=3${after ? `&after=${after}` : ''}`)
      expect(res.status).toBe(200)
      seen.push(...res.body.data.map((r: any) => r.id))
      if (res.body.next_cursor === null) break
      expect(res.body.next_cursor).toBe(res.body.data.at(-1).id)
      after = res.body.next_cursor
    }
    expect(seen).toEqual(rows.map((r) => r.id).sort())
    expect(seen).toHaveLength(ROWS.length)
  })
})

describe('removal follows the field (D8)', () => {
  it('an archived field is no sort, and a cursor minted for it before is refused', async () => {
    const minted = (await call('GET', `${PATH}?sort=rank&limit=2`)).body.next_cursor as string
    expect(minted).toBeTruthy()
    const without: ObjectDeclaration = {
      fields: Object.fromEntries(Object.entries(DECL.fields).filter(([n]) => n !== 'rank')),
    }
    const o = await open(without, DECL)
    try {
      const refused = await o.kit.call(o.as, 'GET', `${PATH}?sort=rank`)
      expect(refused.status).toBe(400)
      expect(JSON.stringify(refused.body)).toContain('validation_error')
      expect((await o.kit.call(o.as, 'GET', `${PATH}?sort=rank&after=${minted}`)).status).toBe(400)
      expect((await o.kit.call(o.as, 'GET', `${PATH}?sort=label`)).status).toBe(200)
    } finally {
      await o.kit.close()
    }
  })
  it('removing indexed keeps the sort, reported indexed: false', async () => {
    const on: ObjectDeclaration = { fields: { label: { kind: 'text', indexed: true } } }
    const off: ObjectDeclaration = { fields: { label: { kind: 'text' } } }
    const report = async (decl: ObjectDeclaration) => {
      const o = await open(decl)
      try {
        const t = ((await o.kit.call(o.as, 'GET', '/meta/v1/schema')).body as any).tables.find(
          (x: any) => x.name === KEY,
        )
        expect((await o.kit.call(o.as, 'GET', `${PATH}?sort=label`)).status).toBe(200)
        return t.resource.sorts.find((s: any) => s.name === 'label').indexed
      } finally {
        await o.kit.close()
      }
    }
    expect(await report(on)).toBe(true)
    expect(await report(off)).toBe(false)
  })
})
