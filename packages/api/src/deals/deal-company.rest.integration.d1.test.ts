import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openActionKit, type ActionKit, type Actor } from '../test/action-kit.js'

// [[CORE773]] D3, D4, D5 ([[CORE775]]), over the D1 app: `company_id` on deals filters the column and the association filter is
// `linked_company_id`; `owner_id` filters contacts and companies; a company delete unlinks its live deals in the delete's unit.
const AT = '2026-11-06T09:00:00.000Z'
let k: ActionKit
let owner: Actor
let pipelineId: string
let stageId: string
beforeAll(async () => {
  k = await openActionKit()
})
afterAll(() => k.close())
beforeEach(async () => {
  await k.reset()
  owner = k.owner
  pipelineId = (await must('POST', '/meta/v1/pipelines', { name: 'Sales' })).id
  stageId = (
    await must('POST', '/meta/v1/pipeline-stages', {
      pipeline_id: pipelineId,
      name: 'Open',
      kind: 'open',
      position: 10,
    })
  ).id
})

const call = (method: string, path: string, body?: unknown) => k.call(owner, method, path, body)
async function must(method: string, path: string, body?: unknown) {
  const r = await call(method, path, body)
  expect(r.status, `${method} ${path} ${JSON.stringify(r.body)}`).toBeLessThan(300)
  return r.body as Record<string, any>
}
const company = (name: string, over: Record<string, unknown> = {}) =>
  must('POST', '/api/v1/companies', { name, ...over })
const contact = (name: string, over: Record<string, unknown> = {}) =>
  must('POST', '/api/v1/contacts', { name, ...over })
const deal = (name: string, over: Record<string, unknown> = {}) =>
  must('POST', '/api/v1/deals', { name, stage_id: stageId, ...over })
const link = (dealId: string, type: 'companies' | 'contacts', id: string) =>
  must('POST', '/api/v1/associations', { a_type: type, a_id: id, b_type: 'deals', b_id: dealId })
const names = async (path: string) => (await must('GET', path)).data.map((x: { name: string }) => x.name).sort()
const rowOf = async (table: string, id: string) => (await k.rows(table, 'id = ?', id))[0]!

describe('the deals filters (CORE773 D3)', () => {
  const seed = async () => {
    const acme = await company('Acme')
    const other = await company('Other')
    const jane = await contact('Jane')
    const column = await deal('by column', { company_id: acme.id })
    const edge = await deal('by association')
    await link(edge.id, 'companies', acme.id)
    const both = await deal('both', { company_id: acme.id })
    await link(both.id, 'companies', acme.id)
    const elsewhere = await deal('column elsewhere, linked to acme', { company_id: other.id })
    await link(elsewhere.id, 'companies', acme.id)
    const withContact = await deal('with a contact')
    await link(withContact.id, 'contacts', jane.id)
    return { acme, other, jane, column, edge }
  }

  it('company_id filters the column only; linked_company_id the association only; contact_id keeps its meaning', async () => {
    const s = await seed()
    expect(await names(`/api/v1/deals?company_id=${s.acme.id}`)).toEqual(['both', 'by column'])
    expect(await names(`/api/v1/deals?company_id=${s.other.id}`)).toEqual(['column elsewhere, linked to acme'])
    expect(await names(`/api/v1/deals?linked_company_id=${s.acme.id}`)).toEqual([
      'both',
      'by association',
      'column elsewhere, linked to acme',
    ])
    expect(await names(`/api/v1/deals?linked_company_id=${s.other.id}`)).toEqual([])
    expect(await names(`/api/v1/deals?contact_id=${s.jane.id}`)).toEqual(['with a contact'])
  })

  it('company_id takes the column grammar: is.null, in and neq', async () => {
    const s = await seed()
    expect(await names('/api/v1/deals?company_id=is.null')).toEqual(['by association', 'with a contact'])
    expect(await names(`/api/v1/deals?company_id=in.(${s.acme.id},${s.other.id})`)).toEqual([
      'both',
      'by column',
      'column elsewhere, linked to acme',
    ])
    expect(await names(`/api/v1/deals?company_id=neq.${s.acme.id}`)).toEqual(['column elsewhere, linked to acme'])
  })

  it('the aggregate takes both filters with the same meanings', async () => {
    const s = await seed()
    expect((await must('GET', `/api/v1/deals/aggregate?company_id=${s.acme.id}`)).count).toBe(2)
    expect((await must('GET', `/api/v1/deals/aggregate?linked_company_id=${s.acme.id}`)).count).toBe(3)
  })

  it('linked_company_id needs companies:read and associations:read; the column filter needs neither', async () => {
    const s = await seed()
    const reader = await k.actor('deals-only', 'agent', ['deals:read'])
    for (const [path, status] of [
      [`/api/v1/deals?company_id=${s.acme.id}`, 200],
      [`/api/v1/deals?linked_company_id=${s.acme.id}`, 403],
    ] as const)
      expect((await k.call(reader, 'GET', path)).status, path).toBe(status)
  })

  it.each(['/api/v1/deals', '/api/v1/deals/aggregate'])(
    '%s: company_id is the column parameter, linked_company_id carries the association description, nothing else says association by company_id',
    async (path) => {
      const doc = await must('GET', '/api/v1/openapi.json')
      const params = doc.paths[path].get.parameters as Array<{ name: string; description?: string }>
      const of = (name: string) => params.filter((p) => p.name === name)
      expect(of('company_id')).toHaveLength(1)
      expect(of('company_id')[0]!.description).toMatch(/^Filter by company_id \(uuid, can be null\)\./)
      expect(of('company_id')[0]!.description).not.toMatch(/association/i)
      expect(of('linked_company_id')).toHaveLength(1)
      expect(of('linked_company_id')[0]!.description).toBe(
        'Only deals linked to this company by an association; the main company is the company_id filter.',
      )
      expect(of('contact_id')[0]!.description).toBe('Only deals linked to this contact (an association).')
      expect(JSON.stringify(params)).not.toContain('linked to this company (an association)')
    },
  )
})

describe('the owner_id filter of contacts and companies (CORE773 D5)', () => {
  it.each([
    ['contacts', contact],
    ['companies', company],
  ] as const)('%s?owner_id= keeps the rows of that owner; is.null the rest', async (resource, make) => {
    const rep = await k.actor('rep', 'user', [])
    const bot = await k.actor('bot', 'agent', [])
    await make('mine', { owner_id: rep.id })
    await make('theirs', { owner_id: bot.id })
    await make('nobody')
    expect(await names(`/api/v1/${resource}?owner_id=${rep.id}`)).toEqual(['mine'])
    expect(await names(`/api/v1/${resource}?owner_id=in.(${rep.id},${bot.id})`)).toEqual(['mine', 'theirs'])
    expect(await names(`/api/v1/${resource}?owner_id=is.null`)).toEqual(['nobody'])
  })
})

describe('companies.delete unlinks the live deals (CORE773 D4)', () => {
  // Raw inserts with chosen ids, so that insertion order is not id order.
  const insertDeal = async (n: number, company_id: string) => {
    const id = `0190b2c4-0000-7000-8000-00000000d0${String(n).padStart(2, '0')}`
    await k.d1
      .prepare(
        'insert into deals (id, organization_id, name, pipeline_id, stage_id, company_id, created_by, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind(id, k.organizationId, `Deal ${n}`, pipelineId, stageId, company_id, owner.id, AT, AT)
      .run()
    return id
  }
  const dealEvents = () => k.events('deal.updated')

  it("each live deal gets company_id null and one deal.updated, in id order, in the delete's unit; others are untouched", async () => {
    const gone = await company('Gone')
    const stays = await company('Stays')
    const jane = await contact('Jane', { company_id: gone.id })
    const third = await insertDeal(3, gone.id)
    const first = await insertDeal(1, gone.id)
    const second = await insertDeal(2, gone.id)
    const other = await insertDeal(4, stays.id)
    const deleted = await insertDeal(5, gone.id)
    await must('DELETE', `/api/v1/deals/${deleted}`)
    const untouched = [await rowOf('deals', other), await rowOf('deals', deleted)]
    const since = (await k.events()).length
    expect((await call('DELETE', `/api/v1/companies/${gone.id}`)).status).toBe(204)

    const feed = (await k.events()).slice(since)
    expect(feed.map((e) => e.type)).toEqual([
      'company.deleted',
      'contact.updated',
      'deal.updated',
      'deal.updated',
      'deal.updated',
    ])
    const updates = feed.filter((e) => e.type === 'deal.updated')
    expect(updates.map((e) => e.resource_id)).toEqual([first, second, third])
    for (const e of updates) {
      expect([e.before.company_id, e.after.company_id]).toEqual([gone.id, null])
      expect(e.actor_id).toBe(owner.id)
      expect(e.after).not.toHaveProperty('status')
      expect((await rowOf('deals', e.resource_id as string)).company_id).toBeNull()
    }
    expect([await rowOf('deals', other), await rowOf('deals', deleted)]).toEqual(untouched)
    expect((await rowOf('contacts', jane.id)).company_id).toBeNull()
  })

  it('a company with no deals emits no deal.updated', async () => {
    const stays = await company('Stays')
    await deal('theirs', { company_id: stays.id })
    const empty = await company('Empty')
    expect((await call('DELETE', `/api/v1/companies/${empty.id}`)).status).toBe(204)
    expect(await dealEvents()).toEqual([])
  })

  it('a failure later in the unit leaves no deal unlinked and no event', async () => {
    const gone = await company('Gone')
    const a = await deal('a', { company_id: gone.id })
    const b = await deal('b', { company_id: gone.id })
    // The company's live edge is tombstoned after the children: a trigger that refuses that statement fails the unit once the deals' step ran.
    await link(a.id, 'companies', gone.id)
    await k.d1
      .prepare(
        "create trigger test_refuse_edge before update on associations begin select raise(abort, 'test refusal'); end",
      )
      .run()
    const eventsBefore = (await k.events()).length
    try {
      expect((await call('DELETE', `/api/v1/companies/${gone.id}`)).status).toBeGreaterThanOrEqual(500)
    } finally {
      await k.d1.prepare('drop trigger test_refuse_edge').run()
    }
    for (const d of [a, b]) expect((await rowOf('deals', d.id)).company_id).toBe(gone.id)
    expect((await rowOf('companies', gone.id)).deleted_at).toBeNull()
    expect((await k.events()).length).toBe(eventsBefore)
  })

  it('a deal pointed at the company between the plan and the commit leaves no live deal pointing at a deleted company', async () => {
    const gone = await company('Gone')
    await deal('planned', { company_id: gone.id })
    let raced = ''
    k.beforeCommit(async () => {
      raced = await insertDeal(7, gone.id)
    })
    const r = await call('DELETE', `/api/v1/companies/${gone.id}`)
    const live = await k.rows('deals', 'company_id = ? and deleted_at is null', gone.id)
    const company_ = await rowOf('companies', gone.id)
    // Either the whole unit aborted (the company lives, both deals keep it) or it ran again over both.
    if (company_.deleted_at === null) {
      expect(live).toHaveLength(2)
      expect(await dealEvents()).toEqual([])
    } else {
      expect(r.status).toBe(204)
      expect(live).toEqual([])
      expect((await dealEvents()).map((e) => e.resource_id)).toContain(raced)
    }
  })

  it("the operation's description says that contacts and deals are unlinked", async () => {
    const doc = await must('GET', '/api/v1/openapi.json')
    expect(doc.paths['/api/v1/companies/{id}'].delete.description).toMatch(/unlinks.*contacts.*deals/i)
  })
})
