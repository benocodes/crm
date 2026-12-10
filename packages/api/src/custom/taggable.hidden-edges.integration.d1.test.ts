import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { GADGETS_KEY, WIDGETS_KEY, openTaggableKit, type Flags, type TaggableKit } from '../test/taggable-kit.js'

// [[CORE915]] groups 5 and 6 (D5, D6, D7): one D1 database, served by a registry with `widgets__c` taggable, then not, then taggable again. A tag edge seeded while on is hidden by every read path while off, kept
// untouched, and read back unchanged; the cascades ignore the flag. A second restricted pair (a deal and a custom record, seeded by SQL) is hidden the same way, whichever extent the rule has.
const ON: Flags = { widgets: true, gadgets: false }
const OFF: Flags = { widgets: false, gadgets: false }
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

const mk = async (path: string, body: unknown) => (await t.api('POST', `/api/v1/${path}`, body)).body
const link = async (a: [string, string], b: [string, string]) =>
  (await t.api('POST', '/api/v1/associations', { a_type: a[0], a_id: a[1], b_type: b[0], b_id: b[1] })).body

interface World {
  tag: string
  widget: string
  deal: string
  tagEdge: string
  /** the deal <-> widgets__c edge, seeded by SQL: forbidden by the deals' neighbour list whatever the flag. */
  dealEdge: string
  /** a plain widgets__c <-> company edge, allowed always. */
  coEdge: string
}
async function world(): Promise<World> {
  const tag = await mk('tags', { name: 'Hot' })
  const widget = await mk(WIDGETS_KEY, { name: 'w' })
  const pipeline = (await t.api('POST', '/meta/v1/pipelines', { name: 'P' })).body
  const stage = (
    await t.api('POST', '/meta/v1/pipeline-stages', {
      pipeline_id: pipeline.id,
      name: 'Open',
      kind: 'open',
      position: 10,
    })
  ).body
  const deal = await mk('deals', { name: 'D', stage_id: stage.id })
  const company = await mk('companies', { name: 'Acme' })
  const tagEdge = (await link(['tags', tag.id], [WIDGETS_KEY, widget.id])).id as string
  const coEdge = (await link(['companies', company.id], [WIDGETS_KEY, widget.id])).id as string
  const dealEdge = await t.seedEdge(['deals', deal.id], [WIDGETS_KEY, widget.id])
  return { tag: tag.id, widget: widget.id, deal: deal.id, tagEdge, dealEdge, coEdge }
}

const neighbours = (res: { body: any }) => (res.body?.data ?? []).map((e: any) => e.id).sort()
/** Every read path of an edge, as the owner sees it. */
async function reads(w: World) {
  const list = (type: string, id: string, extra = '') =>
    t.api('GET', `/api/v1/associations?type=${type}&id=${id}${extra}`)
  const get = (id: string) => t.api('GET', `/api/v1/associations/${id}`)
  const embed = async (path: string) => (await t.api('GET', `${path}?include=associations`)).body
  return {
    listFromTag: neighbours(await list('tags', w.tag)),
    listFromTagTyped: neighbours(await list('tags', w.tag, `&neighbour_type=${WIDGETS_KEY}`)),
    listFromWidget: neighbours(await list(WIDGETS_KEY, w.widget)),
    listFromWidgetTyped: neighbours(await list(WIDGETS_KEY, w.widget, '&neighbour_type=tags')),
    listFromWidgetDealTyped: neighbours(await list(WIDGETS_KEY, w.widget, '&neighbour_type=deals')),
    listFromDeal: neighbours(await list('deals', w.deal)),
    getTag: (await get(w.tagEdge)).status,
    getDeal: (await get(w.dealEdge)).status,
    getCo: (await get(w.coEdge)).status,
    embedTag: (await embed(`/api/v1/tags/${w.tag}`)).associations.map((e: any) => e.id).sort(),
    embedWidget: (await embed(`/api/v1/${WIDGETS_KEY}/${w.widget}`)).associations.map((e: any) => e.id).sort(),
    embedDeal: (await embed(`/api/v1/deals/${w.deal}`)).associations.map((e: any) => e.id).sort(),
  }
}

describe('group 5: hidden edges, by read path (D5, D7)', () => {
  it('the deal <-> custom edge is hidden on every path even while the object is taggable; the tag and company edges show', async () => {
    const w = await world()
    const r = await reads(w)
    expect(r).toMatchObject({
      listFromTag: [w.tagEdge],
      listFromTagTyped: [w.tagEdge],
      listFromWidget: [w.tagEdge, w.coEdge].sort(),
      listFromWidgetTyped: [w.tagEdge],
      listFromWidgetDealTyped: [],
      listFromDeal: [],
      getTag: 200,
      getDeal: 404,
      getCo: 200,
      embedTag: [w.tagEdge],
      embedWidget: [w.tagEdge, w.coEdge].sort(),
      embedDeal: [],
    })
  })

  it('off: the tag edge is absent from every read path, the company edge is not; on again: every edge reads back unchanged', async () => {
    const w = await world()
    const on1 = await reads(w)
    const rowsBefore = await t.k.rows('associations')
    const eventsBefore = (await t.k.events()).length

    t.serve(OFF)
    const off = await reads(w)
    expect(off).toEqual({
      listFromTag: [],
      listFromTagTyped: [],
      listFromWidget: [w.coEdge],
      listFromWidgetTyped: [],
      listFromWidgetDealTyped: [],
      listFromDeal: [],
      getTag: 404,
      getDeal: 404,
      getCo: 200,
      embedTag: [],
      embedWidget: [w.coEdge],
      embedDeal: [],
    })
    // turning it off wrote nothing: the rows and the event log are as they were
    expect(await t.k.rows('associations')).toEqual(rowsBefore)
    expect((await t.k.events()).length).toBe(eventsBefore)

    t.serve(ON)
    expect(await reads(w)).toEqual(on1)
    expect(await t.k.rows('associations')).toEqual(rowsBefore)
  })

  it('associations.delete of a hidden edge is 404 not_found, the row is unchanged and no event is written; of a shown edge it works', async () => {
    const w = await world()
    t.serve(OFF)
    const rows = await t.k.rows('associations')
    const events = (await t.k.events()).length
    for (const id of [w.tagEdge, w.dealEdge]) {
      const res = await t.api('DELETE', `/api/v1/associations/${id}`)
      expect([res.status, res.body.error.code], id).toEqual([404, 'not_found'])
    }
    expect(await t.k.rows('associations')).toEqual(rows)
    expect((await t.k.events()).length).toBe(events)
    expect((await t.api('DELETE', `/api/v1/associations/${w.coEdge}`)).status).toBe(204)
  })

  it('the embedded cap counts visible edges only: 50 visible plus a hidden one is not truncated, 51 visible is', async () => {
    const w = await world()
    const visible = async (n: number) => {
      for (let i = 0; i < n; i++) await t.seedEdge(['companies', uuidv7()], [WIDGETS_KEY, w.widget])
    }
    t.serve(OFF)
    await visible(49) // 49 + the company edge = 50 visible; the tag edge and the deal edge are hidden
    const full = (await t.api('GET', `/api/v1/${WIDGETS_KEY}/${w.widget}?include=associations`)).body
    expect(full.associations).toHaveLength(50)
    expect(full.associations_truncated).toBe(false)
    await visible(1)
    const over = (await t.api('GET', `/api/v1/${WIDGETS_KEY}/${w.widget}?include=associations`)).body
    expect(over.associations).toHaveLength(50)
    expect(over.associations_truncated).toBe(true)
  })

  it('a non-taggable object never shows a tag edge seeded by SQL, on or off', async () => {
    const tag = await mk('tags', { name: 'Hot' })
    const gadget = await mk(GADGETS_KEY, { name: 'g' })
    const edge = await t.seedEdge(['tags', tag.id], [GADGETS_KEY, gadget.id])
    expect((await t.api('GET', `/api/v1/associations/${edge}`)).status).toBe(404)
    expect(neighbours(await t.api('GET', `/api/v1/associations?type=tags&id=${tag.id}`))).toEqual([])
  })
})

describe('group 6: the cascades ignore the flag (D6)', () => {
  const edgeEvents = async () => (await t.k.events('association.deleted')).map((e) => e.resource_id as string).sort()
  const liveEdges = async () =>
    (await t.k.rows('associations')).filter((r) => r.deleted_at === null).map((r) => r.id as string)

  it('deleting the tag while the object is off soft-deletes its hidden edge with one association.deleted; turning on shows none', async () => {
    const w = await world()
    t.serve(OFF)
    expect((await t.api('DELETE', `/api/v1/tags/${w.tag}`)).status).toBe(204)
    expect(await edgeEvents()).toEqual([w.tagEdge])
    expect(await liveEdges()).not.toContain(w.tagEdge)
    t.serve(ON)
    const list = await t.api('GET', `/api/v1/associations?type=${WIDGETS_KEY}&id=${w.widget}`)
    expect(neighbours(list)).toEqual([w.coEdge])
    expect((await t.api('GET', `/api/v1/associations/${w.tagEdge}`)).status).toBe(404)
    const embedded = (await t.api('GET', `/api/v1/${WIDGETS_KEY}/${w.widget}?include=associations`)).body
    expect(embedded.associations.map((e: any) => e.id)).toEqual([w.coEdge])
  })

  it('deleting the custom record while off soft-deletes its hidden tag edge and the deal edge, one association.deleted each', async () => {
    const w = await world()
    t.serve(OFF)
    expect((await t.api('DELETE', `/api/v1/${WIDGETS_KEY}/${w.widget}`)).status).toBe(204)
    expect(await edgeEvents()).toEqual([w.tagEdge, w.dealEdge, w.coEdge].sort())
    expect(await liveEdges()).toEqual([])
    t.serve(ON)
    expect(neighbours(await t.api('GET', `/api/v1/associations?type=tags&id=${w.tag}`))).toEqual([])
  })
})

describe('group 6: the set limit counts hidden edges', () => {
  it('a delete with more live edges than the cap, hidden ones included, is 400 set_limit_exceeded and changes nothing', async () => {
    const small = await openTaggableKit(ON, { maxCascadeSetSize: 2 })
    try {
      await small.k.reset()
      small.serve(OFF)
      const widget = (await small.api('POST', `/api/v1/${WIDGETS_KEY}`, { name: 'w' })).body
      // three edges to tags, all hidden while off
      for (let i = 0; i < 3; i++) await small.seedEdge(['tags', uuidv7()], [WIDGETS_KEY, widget.id])
      const events = (await small.k.events()).length
      const res = await small.api('DELETE', `/api/v1/${WIDGETS_KEY}/${widget.id}`)
      expect([res.status, res.body.error.code]).toEqual([400, 'set_limit_exceeded'])
      const row = (await small.k.d1.prepare(`select deleted_at from ${WIDGETS_KEY}`).first()) as {
        deleted_at: string | null
      } | null
      expect(row!.deleted_at).toBeNull()
      expect((await small.k.events()).length).toBe(events)
    } finally {
      await small.close()
    }
  })
})
