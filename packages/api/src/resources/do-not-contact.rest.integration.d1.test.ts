import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { STATED_FILTER_COSTS } from '../storage/filter-costs.js'
import { openActionKit, type ActionKit, type Actor } from '../test/action-kit.js'

// [[CORE842]] (spec [[CORE135]] D12, D14): `contacts.do_not_contact` on create, update, the record and the list filter, on D1, and who may change it.
let k: ActionKit
let owner: Actor
const CONTACTS = '/api/v1/contacts'

beforeAll(async () => {
  k = await openActionKit()
})
afterAll(() => k.close())
beforeEach(async () => {
  await k.reset()
  owner = k.as(k.owner, k.registry.declaredScopes())
})

const make = async (body: Record<string, unknown>) => {
  const r = await k.call(owner, 'POST', CONTACTS, body)
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return r.body as Record<string, any>
}
const patch = (id: string, body: unknown, actor: Actor = owner) => k.call(actor, 'PATCH', `${CONTACTS}/${id}`, body)
const read = async (id: string) => (await k.call(owner, 'GET', `${CONTACTS}/${id}`)).body as Record<string, any>
const stored = async (id: string) =>
  (
    (await k.d1.prepare('select do_not_contact from contacts where id = ?').bind(id).first()) as {
      do_not_contact: number
    }
  ).do_not_contact
const tool = async (name: string, args: Record<string, unknown>, actor: Actor = owner) =>
  (
    await k.call(actor, 'POST', '/mcp', {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name, arguments: args },
    })
  ).body.result
const listed = async (query: string) => {
  const r = await k.call(owner, 'GET', `${CONTACTS}?${query}`)
  expect(r.status, `${query}: ${JSON.stringify(r.body)}`).toBe(200)
  return (r.body.data as { id: string }[]).map((c) => c.id).sort()
}

describe('the field on REST and MCP (D12)', () => {
  it('create without it answers false, and the record, the list and the created event carry a JSON false', async () => {
    const made = await make({ name: 'Ada' })
    expect(made.do_not_contact).toBe(false)
    expect((await read(made.id)).do_not_contact).toBe(false)
    expect((await k.call(owner, 'GET', CONTACTS)).body.data[0].do_not_contact).toBe(false)
    expect(((await k.events('contact.created'))[0]!.after as any).do_not_contact).toBe(false)
    expect(await stored(made.id)).toBe(0)
  })

  it('REST: create with true and false, then update both ways, round-trips', async () => {
    const yes = await make({ name: 'Yes', do_not_contact: true })
    const no = await make({ name: 'No', do_not_contact: false })
    expect([yes.do_not_contact, no.do_not_contact]).toEqual([true, false])
    expect([(await read(yes.id)).do_not_contact, (await read(no.id)).do_not_contact]).toEqual([true, false])
    for (const value of [false, true]) {
      const r = await patch(yes.id, { do_not_contact: value })
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      expect(r.body.do_not_contact).toBe(value)
      expect((await read(yes.id)).do_not_contact).toBe(value)
      expect(await stored(yes.id)).toBe(value ? 1 : 0)
    }
  })

  it('MCP: create and update round-trip', async () => {
    const made = await tool('contacts_create', { name: 'Mcp', do_not_contact: true })
    expect(made.isError, JSON.stringify(made)).not.toBe(true)
    expect(made.structuredContent.do_not_contact).toBe(true)
    const id = made.structuredContent.id as string
    for (const value of [false, true]) {
      const r = await tool('contacts_update', { id, do_not_contact: value })
      expect(r.isError, JSON.stringify(r)).not.toBe(true)
      expect(r.structuredContent.do_not_contact).toBe(value)
      expect(await stored(id)).toBe(value ? 1 : 0)
    }
  })

  it('an update that does not name it keeps it', async () => {
    const made = await make({ name: 'Keep', do_not_contact: true })
    const r = await patch(made.id, { name: 'Kept' })
    expect(r.body).toMatchObject({ name: 'Kept', do_not_contact: true })
  })

  it.each([
    ['1', 1],
    ['"true"', 'true'],
    ['null', null],
  ])('%s is 400 validation_error on create and update over REST, and writes nothing', async (_label, value) => {
    const made = await make({ name: 'Ada' })
    const before = await k.rows('contacts')
    const events = (await k.events()).length
    for (const r of [
      await k.call(owner, 'POST', CONTACTS, { name: 'X', do_not_contact: value }),
      await patch(made.id, { do_not_contact: value }),
    ])
      expect([r.status, r.body?.error?.code], JSON.stringify(r.body)).toEqual([400, 'validation_error'])
    expect(await k.rows('contacts')).toEqual(before)
    expect((await k.events()).length).toBe(events)
  })

  it.each([
    ['1', 1],
    ['"true"', 'true'],
  ])('%s is a validation_error on create and update over MCP, and writes nothing', async (_label, value) => {
    const made = await make({ name: 'Ada' })
    const before = await k.rows('contacts')
    for (const r of [
      await tool('contacts_create', { name: 'X', do_not_contact: value }),
      await tool('contacts_update', { id: made.id, do_not_contact: value }),
    ]) {
      expect(r.isError, JSON.stringify(r)).toBe(true)
      expect(r.structuredContent.error.code).toBe('validation_error')
    }
    expect(await k.rows('contacts')).toEqual(before)
  })

  // MCP's own rule, for every tool: a null argument is an argument not sent ([[AGT8]] D33), so it neither sets nor clears the flag.
  it('a null argument over MCP is one not sent: the flag keeps its value, and a create answers false', async () => {
    const made = await make({ name: 'Ada', do_not_contact: true })
    const updated = await tool('contacts_update', { id: made.id, name: 'Ada L', do_not_contact: null })
    expect(updated.structuredContent).toMatchObject({ name: 'Ada L', do_not_contact: true })
    const created = await tool('contacts_create', { name: 'X', do_not_contact: null })
    expect(created.structuredContent.do_not_contact).toBe(false)
  })

  it('companies has no such field', async () => {
    const r = await k.call(owner, 'POST', '/api/v1/companies', { name: 'Acme', do_not_contact: true })
    expect([r.status, r.body?.error?.code]).toEqual([400, 'validation_error'])
  })
})

describe('the list filter (D12)', () => {
  it('both values, bare and with an operator, over REST and MCP; the other record is absent', async () => {
    const yes = await make({ name: 'Yes', do_not_contact: true })
    const no = await make({ name: 'No' })
    expect(await listed('do_not_contact=true')).toEqual([yes.id])
    expect(await listed('do_not_contact=eq.true')).toEqual([yes.id])
    expect(await listed('do_not_contact=false')).toEqual([no.id])
    expect(await listed('do_not_contact=neq.true')).toEqual([no.id])
    const viaMcp = await tool('contacts_list', { do_not_contact: 'true' })
    expect(viaMcp.structuredContent.data.map((c: { id: string }) => c.id)).toEqual([yes.id])
  })

  it.each(['do_not_contact=1', 'do_not_contact=yes', 'do_not_contact=is.null'])('%s is 400', async (query) => {
    const r = await k.call(owner, 'GET', `${CONTACTS}?${query}`)
    expect([r.status, r.body?.error?.code], JSON.stringify(r.body)).toEqual([400, 'validation_error'])
  })

  it('has a stated cost and no index', () => {
    expect(STATED_FILTER_COSTS.filter((c) => c.list === 'contacts' && c.filter === 'do_not_contact')).toHaveLength(1)
  })
})

describe('who may change it (D14)', () => {
  it('an agent with contacts:write alone sets it and clears it, each a contact.updated with the agent and before/after', async () => {
    const made = await make({ name: 'Ada' })
    const agent = await k.actor('writer', 'agent', ['contacts:write'])
    for (const value of [true, false]) {
      const r = await patch(made.id, { do_not_contact: value }, agent)
      expect(r.status, JSON.stringify(r.body)).toBe(200)
      expect(r.body.do_not_contact).toBe(value)
    }
    const updated = await k.events('contact.updated')
    expect(updated.map((e) => [e.actor_id, e.resource_id])).toEqual([
      [agent.id, made.id],
      [agent.id, made.id],
    ])
    expect(updated.map((e) => [(e.before as any).do_not_contact, (e.after as any).do_not_contact])).toEqual([
      [false, true],
      [true, false],
    ])
  })

  it('the same agent creates a flagged contact, and contact.created carries the flag and the agent', async () => {
    const agent = await k.actor('writer', 'agent', ['contacts:write'])
    const r = await k.call(agent, 'POST', CONTACTS, { name: 'Born flagged', do_not_contact: true })
    expect(r.status, JSON.stringify(r.body)).toBe(201)
    const [created] = await k.events('contact.created')
    expect(created!.actor_id).toBe(agent.id)
    expect((created!.after as any).do_not_contact).toBe(true)
  })

  it('contacts:read only is refused 403 and nothing is written', async () => {
    const made = await make({ name: 'Ada', do_not_contact: true })
    const reader = await k.actor('reader', 'agent', ['contacts:read'])
    const events = (await k.events()).length
    const r = await patch(made.id, { do_not_contact: false }, reader)
    expect([r.status, r.body.error?.code]).toEqual([403, 'insufficient_scope'])
    expect(await stored(made.id)).toBe(1)
    expect((await k.events()).length).toBe(events)
  })
})
