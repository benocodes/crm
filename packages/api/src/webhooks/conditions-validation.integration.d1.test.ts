import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openWebhookKit, URL_OK, type WebhookKit } from '../test/webhook-kit.js'

// [[API1032]] group 3 (D2, D4): what a subscription may filter on is checked when it is created or updated. Every refusal is `400 validation_error` naming the field and the
// event type; an unreadable type stays `event_type_not_readable`. The agent's stored scopes decide what it may read.
let k: WebhookKit
beforeAll(async () => {
  k = await openWebhookKit()
})
afterAll(() => k.close())
beforeEach(() => k.reset())

const BASE = '/meta/v1/webhooks'
const FULL = ['events:read', 'interactions:read', 'deals:read', 'tasks:read', 'messages:read', 'contacts:read']
const META = ['events:read', 'messages:read_metadata']
const STAGE = '0190b2c4-0000-7000-8000-0000000000aa'
const create = async (agent: string, over: Record<string, unknown>) =>
  k.owner('POST', BASE, { url: URL_OK, agent_id: agent, ...over })

interface Refusal {
  readonly name: string
  readonly scopes?: readonly string[]
  readonly body: Record<string, unknown>
  /** What the message must name beyond the type: the field. */
  readonly names: readonly string[]
}
const ALL_ELEVEN = {
  name: 'x',
  pipeline_id: STAGE,
  stage_id: STAGE,
  amount_minor: 'gt.0',
  currency: 'eur',
  expected_close_date: 'gt.2026-01-01',
  owner_id: STAGE,
  company_id: STAGE,
  closed_at: 'is.null',
  created_by: STAGE,
  created_at: 'gt.2026-01-01',
}

const REFUSALS: readonly Refusal[] = [
  {
    name: 'a field that is not a column filter of the type',
    body: { event_types: ['interaction.created'], where: { nope: 'x' } },
    names: ['nope', 'interaction.created'],
  },
  {
    name: 'a derived field (the deal status is in no event image)',
    body: { event_types: ['deal.updated'], where: { status: 'won' } },
    names: ['status', 'deal.updated', 'derived'],
  },
  {
    name: 'a content field the owning agent lacks the scope for',
    scopes: META,
    body: { event_types: ['message.created'], where: { preview: 'ilike.*hello*' } },
    names: ['preview', 'message.created'],
  },
  {
    name: 'an operator the field kind lacks',
    body: { event_types: ['interaction.created'], where: { thread_id: 'gt.0190b2c4-0000-7000-8000-0000000000aa' } },
    names: ['thread_id', 'interaction.created'],
  },
  {
    name: 'a bad operand',
    body: { event_types: ['deal.stage_changed'], becomes: { stage_id: 'eq.not-a-uuid' } },
    names: ['stage_id', 'deal.stage_changed'],
  },
  {
    name: 'five conditions on one field',
    body: { event_types: ['deal.updated'], where: { amount_minor: ['gt.1', 'gt.2', 'gt.3', 'gt.4', 'gt.5'] } },
    names: ['amount_minor', 'deal.updated', 'at most 4'],
  },
  {
    name: 'eleven fields in one set',
    body: { event_types: ['deal.updated'], where: ALL_ELEVEN },
    names: ['where', 'deal.updated', '11'],
  },
  {
    name: 'becomes on a deleted type (its after is always empty)',
    body: { event_types: ['deal.deleted'], becomes: { stage_id: STAGE } },
    names: ['becomes', 'deal.deleted'],
  },
  {
    name: 'a field valid for one of two event types and not the other',
    body: { event_types: ['deal.updated', 'task.created'], where: { stage_id: STAGE } },
    names: ['stage_id', 'task.created'],
  },
  {
    name: 'a value condition with no kind equality beside it (identities normalise by kind)',
    body: { event_types: ['identity.created'], where: { value: 'A@B.com' } },
    names: ['value', 'identity.created'],
  },
  {
    name: 'a value condition whose kind sibling is not a plain equality',
    body: { event_types: ['identity.created'], where: { value: 'A@B.com', kind: 'neq.phone' } },
    names: ['value', 'identity.created'],
  },
]

describe('refusals (D2, D4)', () => {
  for (const r of REFUSALS)
    it(`create: ${r.name}`, async () => {
      const agent = await k.seedAgent([...(r.scopes ?? FULL)])
      const res = await create(agent, r.body)
      expect([res.status, res.body.error?.code], res.text).toEqual([400, 'validation_error'])
      for (const n of r.names) expect(res.body.error.message, n).toContain(n)
      expect(await k.all('select id from webhook_subscriptions')).toEqual([])
    })

  for (const r of REFUSALS)
    it(`update: ${r.name}`, async () => {
      const agent = await k.seedAgent([...(r.scopes ?? FULL)])
      const { event_types, ...conditions } = r.body
      const made = await k.create(agent, { event_types })
      const res = await k.owner('PATCH', `${BASE}/${made.id}`, conditions)
      expect([res.status, res.body.error?.code], res.text).toEqual([400, 'validation_error'])
      for (const n of r.names) expect(res.body.error.message, n).toContain(n)
      expect(
        (await k.all('select conditions from webhook_subscriptions where id = ?', made.id))[0]!.conditions,
      ).toBeNull()
    })

  it('an event_types-only update that makes the stored conditions invalid is refused, and nothing changes', async () => {
    const agent = await k.seedAgent(FULL)
    const made = await k.create(agent, { event_types: ['deal.updated'], where: { stage_id: STAGE } })
    const res = await k.owner('PATCH', `${BASE}/${made.id}`, { event_types: ['task.created'] })
    expect([res.status, res.body.error?.code], res.text).toEqual([400, 'validation_error'])
    expect(res.body.error.message).toContain('stage_id')
    expect(res.body.error.message).toContain('task.created')
    expect((await k.all('select event_types from webhook_subscriptions where id = ?', made.id))[0]!.event_types).toBe(
      '["deal.updated"]',
    )
  })

  it('an event_types-only update that keeps the stored conditions valid is accepted', async () => {
    const agent = await k.seedAgent(FULL)
    const made = await k.create(agent, { event_types: ['deal.updated'], where: { created_by: STAGE } })
    const res = await k.owner('PATCH', `${BASE}/${made.id}`, { event_types: ['deal.updated', 'task.created'] })
    expect(res.status, res.text).toBe(200)
    expect(res.body).toMatchObject({ event_types: ['deal.updated', 'task.created'], where: { created_by: STAGE } })
  })

  it('an unreadable event type is still event_type_not_readable, not a condition refusal', async () => {
    const agent = await k.seedAgent(['events:read', 'tasks:read'])
    const res = await create(agent, { event_types: ['message.created'], where: { nope: 'x' } })
    expect([res.status, res.body.error?.code], res.text).toEqual([400, 'event_type_not_readable'])
  })
})

describe('accepted (D4)', () => {
  it('every refusal case above has an accepted twin', async () => {
    const agent = await k.seedAgent(FULL)
    const accepted: Array<Record<string, unknown>> = [
      { event_types: ['interaction.created'], where: { direction: 'inbound' } },
      { event_types: ['deal.updated'], where: { amount_minor: ['gt.1', 'gt.2', 'gt.3', 'gt.4'] } },
      {
        event_types: ['deal.stage_changed'],
        becomes: { stage_id: `in.(${STAGE})` },
        where: { amount_minor: 'gte.100' },
      },
      { event_types: ['deal.updated', 'task.created'], where: { created_by: STAGE } },
      { event_types: ['message.created'], where: { preview: 'ilike.*hello*' } },
      { event_types: ['deal.updated'], where: { ...ALL_ELEVEN, created_at: undefined } },
    ]
    for (const b of accepted) {
      const res = await create(agent, b)
      expect([res.status, JSON.stringify(b)], res.text).toEqual([201, JSON.stringify(b)])
    }
  })

  it('an identities value condition is normalised by the kind equality beside it, as the list does', async () => {
    const agent = await k.seedAgent(FULL)
    for (const kind of ['email', 'eq.email']) {
      const res = await create(agent, { event_types: ['identity.created'], where: { kind, value: 'A@B.com' } })
      expect(res.status, res.text).toBe(201)
      expect(res.body.where).toEqual({ kind, value: 'A@B.com' })
    }
  })

  it('a content field is accepted for an agent that holds the content scope and refused once it holds only the metadata scope', async () => {
    const reader = await k.seedAgent(FULL)
    const meta = await k.seedAgent(META)
    const where = { preview: 'ilike.*hello*' }
    expect((await create(reader, { event_types: ['message.created'], where })).status).toBe(201)
    expect((await create(meta, { event_types: ['message.created'], where })).status).toBe(400)
    // a metadata field of the same type is fine at the metadata scope
    expect((await create(meta, { event_types: ['message.created'], where: { channel: 'email' } })).status).toBe(201)
  })
})
