import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createVibaseRegistry } from '../operations.js'
import type { ActionKit, Actor } from '../test/action-kit.js'
import { RESOURCES, baseBody, every, openExtendedKit, pathOf, resetKit, type Resource } from '../test/extension-kit.js'

// [[CORE949]] D1, D3: an extension field of a sortable kind is a sort of its built-in's list, after the built-in's own sorts, on all four extensible built-ins; a reference is not; a built-in with no `extend` entry keeps its sorts.
const FIELDS = {
  score__c: { kind: 'integer' },
  note__c: { kind: 'text' },
  vip__c: { kind: 'boolean' },
  parent__c: { kind: 'reference', target: 'companies' },
  tier__c: { kind: 'enum', values: ['gold', 'silver'] },
} as const
const EXT_SORTS = ['score__c', 'note__c', 'vip__c', 'tier__c']
let k: ActionKit
let owner: Actor
beforeAll(async () => {
  k = await openExtendedKit(every(FIELDS as never))
})
afterAll(() => k.close())
beforeEach(async () => {
  await resetKit(k)
  owner = k.owner
})
const sortsOf = async (r: Resource) =>
  (
    ((await k.call(owner, 'GET', '/meta/v1/schema')).body as any).tables.find((x: any) => x.name === r).resource
      .sorts as any[]
  ).map((s) => s.name as string)

describe.each(RESOURCES)('%s', (r: Resource) => {
  it('lists its own sorts first, then its sortable __c fields in declaration order, without the reference', async () => {
    const plain = createVibaseRegistry()
      .resources()
      .find((d) => d.name === r)!.sorts as string[]
    expect(await sortsOf(r)).toEqual([...plain, ...EXT_SORTS])
    expect((await k.call(owner, 'GET', `${pathOf(r)}?sort=parent__c`)).status).toBe(400)
  })
  it('pages sorted by an integer and a boolean __c field, both orders', async () => {
    const data = [
      { score__c: 5, vip__c: true },
      { score__c: 9, vip__c: false },
      {},
      { score__c: 5, vip__c: false },
      { score__c: -1 },
    ]
    for (const [i, extra] of data.entries()) {
      const res = await k.call(owner, 'POST', pathOf(r), { ...(await baseBody(k, owner, r, i)), ...extra })
      expect(res.status, JSON.stringify(res.body)).toBe(201)
    }
    const all = (await k.call(owner, 'GET', pathOf(r))).body.data as any[]
    for (const field of ['score__c', 'vip__c']) {
      for (const order of ['asc', 'desc'] as const) {
        const got: string[] = []
        let after: string | null = null
        for (let i = 0; i < 10; i++) {
          const res: any = await k.call(
            owner,
            'GET',
            `${pathOf(r)}?sort=${field}&order=${order}&limit=2${after ? `&after=${after}` : ''}`,
          )
          expect(res.status, JSON.stringify(res.body)).toBe(200)
          got.push(...res.body.data.map((x: any) => x.id))
          after = res.body.next_cursor
          if (after === null) break
        }
        const v = (x: any) => x[field] ?? null
        const cmp = (a: any, b: any) => (a === b ? 0 : a === null ? -1 : b === null ? 1 : a < b ? -1 : 1)
        const sign = order === 'asc' ? 1 : -1
        const want = [...all].sort((a, b) => sign * (cmp(v(a), v(b)) || (a.id < b.id ? -1 : 1))).map((x) => x.id)
        expect(got, `${r} ${field} ${order}`).toEqual(want)
      }
    }
  })
  it('the built-in own sort still works', async () => {
    expect((await k.call(owner, 'GET', `${pathOf(r)}?sort=created_at&order=desc`)).status).toBe(200)
  })
})

describe('a built-in with no extend entry', () => {
  it('has exactly its sorts of today', async () => {
    const kit = await openExtendedKit({ contacts: { score__c: { kind: 'integer' } } })
    try {
      await resetKit(kit)
      const tables = ((await kit.call(kit.owner, 'GET', '/meta/v1/schema')).body as any).tables
      const sorts = (n: string) => tables.find((x: any) => x.name === n).resource.sorts.map((s: any) => s.name)
      const plain = createVibaseRegistry().resources()
      for (const n of ['companies', 'deals', 'tasks'])
        expect(sorts(n), n).toEqual(plain.find((d) => d.name === n)!.sorts)
    } finally {
      await kit.close()
    }
  })
})
