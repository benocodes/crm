import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { endpointTypesOf } from '../associations/definition.js'
import { createVibaseRegistry } from '../operations.js'
import {
  GADGETS_KEY,
  WIDGETS_KEY,
  openTaggableKit,
  registryFor,
  type Flags,
  type TaggableKit,
} from '../test/taggable-kit.js'

// [[CORE915]] groups 2, 3, 4 and 7: the derived set (D2), tagging a custom record (D3), the filters (D4), discovery (D8).
const FIVE = ['companies', 'contacts', 'deals', 'notes', 'tasks']
const ON: Flags = { widgets: true, gadgets: false }
let t: TaggableKit
beforeAll(async () => {
  t = await openTaggableKit(ON)
})
afterAll(async () => {
  await t.close()
})
beforeEach(async () => {
  await t.k.reset()
  t.serve(ON)
})

const neighboursOfTags = (flags?: Flags) => {
  const registry = flags ? registryFor(flags) : createVibaseRegistry()
  return [...(endpointTypesOf(registry.resources()).get('tags')!.neighbours ?? [])].sort()
}
const tag = async (name = 'Hot') => (await t.api('POST', '/api/v1/tags', { name })).body
const widget = async (name = 'w') => (await t.api('POST', `/api/v1/${WIDGETS_KEY}`, { name })).body
const gadget = async (name = 'g') => (await t.api('POST', `/api/v1/${GADGETS_KEY}`, { name })).body
const link = (tagId: string, type: string, id: string, as = t.owner()) =>
  t.call(as, 'POST', '/api/v1/associations', { a_type: 'tags', a_id: tagId, b_type: type, b_id: id })

describe('group 2: the derived set (D2)', () => {
  it('a registry with one taggable and one non-taggable object gives tags the five and the taggable key; none gives the five', () => {
    expect(neighboursOfTags(ON)).toEqual([...FIVE, WIDGETS_KEY].sort())
    expect(neighboursOfTags({ widgets: true, gadgets: true })).toEqual([...FIVE, GADGETS_KEY, WIDGETS_KEY].sort())
    expect(neighboursOfTags({ widgets: false, gadgets: false })).toEqual(FIVE)
    expect(neighboursOfTags()).toEqual(FIVE)
  })
  it('deals and tags stay allowed from both ends', async () => {
    expect(endpointTypesOf(registryFor(ON).resources()).get('deals')!.neighbours).toContain('tags')
    expect(neighboursOfTags(ON)).toContain('deals')
  })
})

describe('group 3: tagging a custom record (D3)', () => {
  it('tag -> taggable record answers 201 with one association.created in the same unit', async () => {
    const [g, w] = [await tag(), await widget()]
    const before = (await t.k.events('association.created')).length
    const res = await link(g.id, WIDGETS_KEY, w.id)
    expect(res.status).toBe(201)
    expect(res.body).toMatchObject({ a_type: 'tags', a_id: g.id, b_type: WIDGETS_KEY, b_id: w.id })
    expect((await t.k.events('association.created')).length).toBe(before + 1)
  })
  it('the other order is canonicalised and also answers 201', async () => {
    const [g, w] = [await tag(), await widget()]
    const res = await t.api('POST', '/api/v1/associations', {
      a_type: WIDGETS_KEY,
      a_id: w.id,
      b_type: 'tags',
      b_id: g.id,
    })
    expect(res.status).toBe(201)
    expect(res.body.a_type).toBe('tags')
  })
  it('needs associations:write, tags:read and widgets__c:read: a missing read scope answers 403 naming it', async () => {
    const [g, w] = [await tag(), await widget()]
    const all = t.owner().scopes
    const as = (drop: string) =>
      t.k.as(
        t.owner(),
        all.filter((s) => s !== drop),
      )
    for (const drop of ['associations:write', `${WIDGETS_KEY}:read`, 'tags:read']) {
      const res = await link(g.id, WIDGETS_KEY, w.id, as(drop))
      expect([res.status, res.body.error.code], drop).toEqual([403, 'insufficient_scope'])
      expect(res.body.error.message).toContain(drop.replace(':read', '').replace(':write', ''))
    }
  })
  it('tag -> non-taggable record answers 400 validation_error with the exact sorted message, naming the taggable key only', async () => {
    const [g, o] = [await tag(), await gadget()]
    const res = await link(g.id, GADGETS_KEY, o.id)
    expect([res.status, res.body.error.code]).toEqual([400, 'validation_error'])
    expect(res.body.error.message).toBe(
      `tags can only be linked to companies, contacts, deals, notes, tasks, ${WIDGETS_KEY}`,
    )
    expect(res.body.error.message).not.toContain(GADGETS_KEY)
  })
  it("with no taggable object the message is today's", async () => {
    t.serve({ widgets: false, gadgets: false })
    const [g, w] = [await tag(), await widget()]
    const res = await link(g.id, WIDGETS_KEY, w.id)
    expect(res.body.error.message).toBe('tags can only be linked to companies, contacts, deals, notes, tasks')
  })
})

describe('group 4: the filters (D4)', () => {
  it('tag_id and tag select exactly the linked live records, on the list and on aggregate', async () => {
    const [g, other] = [await tag('Hot'), await tag('Cold')]
    const [a, b, c] = [await widget('a'), await widget('b'), await widget('c')]
    await link(g.id, WIDGETS_KEY, a.id)
    await link(g.id, WIDGETS_KEY, b.id)
    await link(other.id, WIDGETS_KEY, c.id)
    for (const q of [`tag_id=${g.id}`, 'tag=Hot']) {
      const list = await t.api('GET', `/api/v1/${WIDGETS_KEY}?${q}`)
      expect(list.status).toBe(200)
      expect(list.body.data.map((r: any) => r.id).sort()).toEqual([a.id, b.id].sort())
      const agg = await t.api('GET', `/api/v1/${WIDGETS_KEY}/aggregate?${q}`)
      expect(agg.status).toBe(200)
      expect(agg.body.count).toBe(2)
    }
    await t.api('DELETE', `/api/v1/${WIDGETS_KEY}/${b.id}`)
    const after = await t.api('GET', `/api/v1/${WIDGETS_KEY}?tag_id=${g.id}`)
    expect(after.body.data.map((r: any) => r.id)).toEqual([a.id])
  })
  it('without tags:read or associations:read the answer is 403 insufficient_scope, for both filters and the aggregate', async () => {
    const g = await tag('Hot')
    const all = t.owner().scopes
    for (const drop of ['tags:read', 'associations:read']) {
      const as = t.k.as(
        t.owner(),
        all.filter((s) => s !== drop),
      )
      for (const path of [
        `/api/v1/${WIDGETS_KEY}?tag_id=${g.id}`,
        `/api/v1/${WIDGETS_KEY}?tag=Hot`,
        `/api/v1/${WIDGETS_KEY}/aggregate?tag=Hot`,
      ]) {
        const res = await t.call(as, 'GET', path)
        expect([res.status, res.body.error.code], `${drop} ${path}`).toEqual([403, 'insufficient_scope'])
      }
    }
  })
  it('on a non-taggable object both are refused as unknown filters', async () => {
    const g = await tag('Hot')
    for (const q of [`tag_id=${g.id}`, 'tag=Hot']) {
      const res = await t.api('GET', `/api/v1/${GADGETS_KEY}?${q}`)
      expect(res.status, q).toBe(400)
      expect(res.body.error.code).toBe('validation_error')
    }
    const agg = await t.api('GET', `/api/v1/${GADGETS_KEY}/aggregate?tag=Hot`)
    expect(agg.status).toBe(400)
  })
})

describe('group 7: discovery (D8)', () => {
  const tables = async () => {
    const res = await t.api('GET', '/meta/v1/schema')
    expect(res.status).toBe(200)
    return new Map<string, any>(res.body.tables.map((x: any) => [x.name, x]))
  }
  it('taggable is true for the five built-ins and a taggable custom object, false for everything else', async () => {
    const m = await tables()
    for (const name of FIVE) expect(m.get(name).taggable, name).toBe(true)
    expect(m.get(WIDGETS_KEY).taggable).toBe(true)
    expect(m.get(GADGETS_KEY).taggable).toBe(false)
    const taggable = [...m.values()]
      .filter((x) => x.taggable)
      .map((x) => x.name)
      .sort()
    expect(taggable).toEqual([...FIVE, WIDGETS_KEY].sort())
    for (const x of m.values()) expect(typeof x.taggable).toBe('boolean')
  })
  it('the taggable object lists tag_id and tag among its filters, the other does not', async () => {
    const m = await tables()
    const names = (k: string) => (m.get(k).resource.filters as any[]).map((f) => f.name)
    expect(names(WIDGETS_KEY)).toEqual(expect.arrayContaining(['tag_id', 'tag']))
    expect(names(GADGETS_KEY)).not.toContain('tag_id')
    expect(names(GADGETS_KEY)).not.toContain('tag')
  })
  it('an archived custom table (no declaration serves it) reports taggable false and no resource', async () => {
    t.serve(null)
    const m = await tables()
    for (const k of [WIDGETS_KEY, GADGETS_KEY]) {
      expect(m.get(k).archived).toBe(true)
      expect(m.get(k).taggable).toBe(false)
    }
  })
})
