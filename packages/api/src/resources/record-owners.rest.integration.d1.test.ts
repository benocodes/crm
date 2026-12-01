import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openActionKit, type ActionKit, type Actor } from '../test/action-kit.js'

// [[CORE773]] D1, D2, D5, D6 ([[CORE775]]), over the D1 app: the three new reference fields (`deals.company_id`, `contacts.owner_id`,
// `companies.owner_id`) on every write path, the independence of a deal's main company from its associations, the contact merge of
// `owner_id`, and that an owner is an attribute that grants nothing.
const UNKNOWN = '0190b2c4-0000-7000-8000-00000000dead'
let k: ActionKit
let owner: Actor
let stageId: string
beforeAll(async () => {
  k = await openActionKit()
})
afterAll(() => k.close())
beforeEach(async () => {
  await k.reset()
  owner = k.owner
  const pipeline = await must('POST', '/meta/v1/pipelines', { name: 'Sales' })
  stageId = (
    await must('POST', '/meta/v1/pipeline-stages', {
      pipeline_id: pipeline.id,
      name: 'Open',
      kind: 'open',
      position: 10,
    })
  ).id
})

const call = (method: string, path: string, body?: unknown, actor = owner) => k.call(actor, method, path, body)
async function must(method: string, path: string, body?: unknown) {
  const r = await call(method, path, body)
  expect(r.status, `${method} ${path} ${JSON.stringify(r.body)}`).toBeLessThan(300)
  return r.body as Record<string, any>
}
const eventsOf = async (type: string, id: string) => (await k.events(type)).filter((e) => e.resource_id === id)
const rowOf = async (table: string, id: string) => (await k.rows(table, 'id = ?', id))[0]!
const company = (name: string) => must('POST', '/api/v1/companies', { name })

interface Field {
  name: string
  path: string
  table: 'deals' | 'contacts' | 'companies'
  event: 'deal' | 'contact' | 'company'
  field: 'company_id' | 'owner_id'
  body: () => Record<string, unknown>
  /** Two values the field takes. */
  targets: () => Promise<[string, string]>
}
const principals = async (): Promise<[string, string]> => [
  (await k.actor('rep', 'user', [])).id,
  (await k.actor('assistant', 'agent', [])).id,
]
const FIELDS: Field[] = [
  {
    name: 'deals.company_id',
    path: '/api/v1/deals',
    table: 'deals',
    event: 'deal',
    field: 'company_id',
    body: () => ({ name: 'Pilot', stage_id: stageId }),
    targets: async () => [(await company('Acme')).id, (await company('Globex')).id],
  },
  {
    name: 'contacts.owner_id',
    path: '/api/v1/contacts',
    table: 'contacts',
    event: 'contact',
    field: 'owner_id',
    body: () => ({ name: 'Jane' }),
    targets: principals,
  },
  {
    name: 'companies.owner_id',
    path: '/api/v1/companies',
    table: 'companies',
    event: 'company',
    field: 'owner_id',
    body: () => ({ name: 'Initech' }),
    targets: principals,
  },
]

describe.each(FIELDS)('$name on every write path (CORE773 D1, D5)', (f) => {
  it('set on create: in the answer, the row, the read and the created event', async () => {
    const [a] = await f.targets()
    const created = await must('POST', f.path, { ...f.body(), [f.field]: a })
    expect(created[f.field]).toBe(a)
    expect((await rowOf(f.table, created.id))[f.field]).toBe(a)
    expect((await must('GET', `${f.path}/${created.id}`))[f.field]).toBe(a)
    const [ev] = await eventsOf(`${f.event}.created`, created.id)
    expect(ev!.after[f.field]).toBe(a)
  })

  it('omitted on create means null; changed and cleared on update, with before and after in the event; another patch leaves it', async () => {
    const [a, b] = await f.targets()
    const created = await must('POST', f.path, f.body())
    expect(created).toHaveProperty(f.field, null)
    expect((await eventsOf(`${f.event}.created`, created.id))[0]!.after).toHaveProperty(f.field, null)
    const path = `${f.path}/${created.id}`
    const steps: Array<[string | null, string | null]> = [
      [null, a],
      [a, b],
      [b, null],
    ]
    for (const [i, [from, to]] of steps.entries()) {
      const updated = await must('PATCH', path, { [f.field]: to })
      expect(updated[f.field]).toBe(to)
      expect((await rowOf(f.table, created.id))[f.field]).toBe(to)
      const ev = (await eventsOf(`${f.event}.updated`, created.id))[i]!
      expect([ev.before[f.field], ev.after[f.field]]).toEqual([from, to])
    }
    await must('PATCH', path, { [f.field]: a })
    expect((await must('PATCH', path, { name: 'Renamed' }))[f.field]).toBe(a)
  })

  it('an unknown id is refused 400 invalid_reference on create and update, and nothing is written', async () => {
    const [a] = await f.targets()
    const created = await must('POST', f.path, { ...f.body(), [f.field]: a })
    const before = { rows: await k.rows(f.table), events: await k.events() }
    for (const [method, path, body] of [
      ['POST', f.path, { ...f.body(), name: 'Other', [f.field]: UNKNOWN }],
      ['PATCH', `${f.path}/${created.id}`, { [f.field]: UNKNOWN }],
    ] as const) {
      const r = await call(method, path, body)
      expect([r.status, r.body.error.code], method).toEqual([400, 'invalid_reference'])
    }
    expect({ rows: await k.rows(f.table), events: await k.events() }).toEqual(before)
  })
})

describe('the main company is a live company (CORE773 D1)', () => {
  it('a soft-deleted company is refused on create and on update', async () => {
    const gone = await company('Gone')
    const kept = await company('Kept')
    await must('DELETE', `/api/v1/companies/${gone.id}`)
    const deal = await must('POST', '/api/v1/deals', { name: 'D', stage_id: stageId, company_id: kept.id })
    for (const [method, path, body] of [
      ['POST', '/api/v1/deals', { name: 'E', stage_id: stageId, company_id: gone.id }],
      ['PATCH', `/api/v1/deals/${deal.id}`, { company_id: gone.id }],
    ] as const) {
      const r = await call(method, path, body)
      expect([r.status, r.body?.error?.code], method).toEqual([400, 'invalid_reference'])
    }
    expect((await rowOf('deals', deal.id)).company_id).toBe(kept.id)
    expect(await k.rows('deals')).toHaveLength(1)
  })

  // The generic commit-time reference guard answers 409 conflict, as for every reference.
  it('a company deleted between the plan and the commit is refused too: no deal points at it', async () => {
    const co = await company('Racing')
    k.beforeCommit(async () => {
      await k.d1
        .prepare('update companies set deleted_at = ?, updated_at = ? where id = ?')
        .bind('2026-11-06T10:00:00.000Z', '2026-11-06T10:00:00.000Z', co.id)
        .run()
    })
    const r = await call('POST', '/api/v1/deals', { name: 'D', stage_id: stageId, company_id: co.id })
    expect([r.status, r.body?.error?.code]).toEqual([409, 'conflict'])
    expect(await k.rows('deals')).toEqual([])
  })
})

describe('the column and the deal-company associations are independent (CORE773 D2)', () => {
  const edges = () => k.rows('associations')
  const link = (deal: string, co: string) =>
    must('POST', '/api/v1/associations', { a_type: 'companies', a_id: co, b_type: 'deals', b_id: deal })

  it('setting, changing and clearing the column creates, deletes and changes no association row or event', async () => {
    const [a, b, c] = [await company('A'), await company('B'), await company('C')]
    const deal = await must('POST', '/api/v1/deals', { name: 'D', stage_id: stageId, company_id: a.id })
    expect(await edges()).toEqual([])
    await link(deal.id, c.id)
    const before = await edges()
    const associationEvents = async () => (await k.events()).filter((e) => String(e.type).startsWith('association.'))
    const eventsBefore = await associationEvents()
    for (const company_id of [b.id, c.id, null, a.id]) {
      await must('PATCH', `/api/v1/deals/${deal.id}`, { company_id })
      expect(await edges(), String(company_id)).toEqual(before)
    }
    expect(await associationEvents()).toEqual(eventsBefore)
  })

  it('an association to the main company is accepted, and survives clearing the column; deleting it leaves the column', async () => {
    const co = await company('Main')
    const deal = await must('POST', '/api/v1/deals', { name: 'D', stage_id: stageId, company_id: co.id })
    const edge = await link(deal.id, co.id)
    await must('PATCH', `/api/v1/deals/${deal.id}`, { company_id: null })
    expect((await edges()).filter((e) => e.deleted_at === null).map((e) => e.id)).toEqual([edge.id])
    await must('PATCH', `/api/v1/deals/${deal.id}`, { company_id: co.id })
    await must('DELETE', `/api/v1/associations/${edge.id}`)
    expect((await rowOf('deals', deal.id)).company_id).toBe(co.id)
  })
})

describe('schema.get reports the three references (CORE773 D1, D5)', () => {
  it.each([
    ['deals', 'company_id', 'companies'],
    ['contacts', 'owner_id', 'principals'],
    ['companies', 'owner_id', 'principals'],
  ])('%s.%s references %s.id', async (table, column, target) => {
    const schema = await must('GET', '/meta/v1/schema')
    const found = schema.tables
      .find((t: { name: string }) => t.name === table)
      ?.columns.find((c: { name: string }) => c.name === column)
    expect(found).toMatchObject({ name: column, nullable: true, references: { table: target, column: 'id' } })
    expect(found.description).toEqual(expect.any(String))
  })

  it('deals.company_id is labelled "Main company"', async () => {
    const schema = await must('GET', '/meta/v1/schema')
    const column = schema.tables
      .find((t: { name: string }) => t.name === 'deals')
      .columns.find((c: { name: string }) => c.name === 'company_id')
    expect(column).toMatchObject({
      label: 'Main company',
      description: "The deal's main company (the customer); further companies are associations.",
    })
  })
})

describe('contact merge and the owner (CORE773 D6)', () => {
  const merge = (survivor: string, source: string) =>
    must('POST', `/api/v1/contacts/${survivor}/merge`, { source_id: source })
  const contact = (name: string, owner_id: string | null) => must('POST', '/api/v1/contacts', { name, owner_id })

  it("fills a survivor's null owner from the merged contact, in the record, the row and the survivor's contact.updated", async () => {
    const [rep] = await principals()
    const survivor = await contact('S', null)
    const source = await contact('S', rep)
    const out = await merge(survivor.id, source.id)
    expect(out).toMatchObject({ id: survivor.id, owner_id: rep, merge_conflicts: [] })
    expect((await rowOf('contacts', survivor.id)).owner_id).toBe(rep)
    const [fill] = await eventsOf('contact.updated', survivor.id)
    expect([fill!.before.owner_id, fill!.after.owner_id]).toEqual([null, rep])
  })

  it("keeps the survivor's owner when both differ, and reports the merged contact's", async () => {
    const [rep, assistant] = await principals()
    const survivor = await contact('S', rep)
    const source = await contact('S', assistant)
    const out = await merge(survivor.id, source.id)
    expect(out.owner_id).toBe(rep)
    expect(out.merge_conflicts).toEqual([{ field: 'owner_id', source_value: assistant }])
    expect((await rowOf('contacts', survivor.id)).owner_id).toBe(rep)
    expect((await rowOf('contacts', source.id)).owner_id).toBe(assistant)
  })
})

describe('an owner is an attribute, not a permission (CORE773 D5)', () => {
  it('an agent set as the owner of a contact and a company gains no read of them without the scope', async () => {
    const agent = await k.actor('watcher', 'agent', ['tasks:read'])
    const contact = await must('POST', '/api/v1/contacts', { name: 'Mine', owner_id: agent.id })
    const co = await must('POST', '/api/v1/companies', { name: 'Mine', owner_id: agent.id })
    for (const path of [
      `/api/v1/contacts/${contact.id}`,
      `/api/v1/contacts?owner_id=${agent.id}`,
      `/api/v1/companies/${co.id}`,
      `/api/v1/companies?owner_id=${agent.id}`,
    ]) {
      const r = await call('GET', path, undefined, agent)
      expect([r.status, r.body.error.code], path).toEqual([403, 'insufficient_scope'])
    }
    // Event visibility is the scope's too: the feed shows this agent neither record's events.
    const feed = await call('GET', '/api/v1/events', undefined, k.as(agent, ['tasks:read', 'events:read']))
    expect(feed.status, JSON.stringify(feed.body)).toBe(200)
    expect(feed.body.data.filter((e: { resource_id: string }) => [contact.id, co.id].includes(e.resource_id))).toEqual(
      [],
    )
  })
})
