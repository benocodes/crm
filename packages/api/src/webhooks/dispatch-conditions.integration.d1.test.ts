import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openWebhookKit, type WebhookKit } from '../test/webhook-kit.js'
import { applyPage, eligibleSubscriptions, readPage } from './dispatch.js'

// [[API1032]] groups 6 to 8 (D5): dispatch evaluates a subscription's conditions on the event as the agent may read it, writes a delivery for a match only, and moves the cursor past every
// event read. Events are raw `events` rows (the matcher reads only the fields the conditions name); subscriptions are made through the REST app.
let k: WebhookKit
beforeAll(async () => {
  k = await openWebhookKit()
})
afterAll(() => k.close())
beforeEach(() => k.reset())

const SCOPES = ['events:read', 'interactions:read']
const BASE = '/meta/v1/webhooks'
const inbound = () =>
  k.rawEvent('interaction.created', { resourceType: 'interaction', after: { direction: 'inbound' } })
const outbound = () =>
  k.rawEvent('interaction.created', { resourceType: 'interaction', after: { direction: 'outbound' } })
const subscribe = async (conditions: Record<string, unknown> = {}, scopes: string[] = SCOPES) => {
  const agent = await k.seedAgent(scopes)
  const sub = await k.create(agent, { event_types: ['interaction.created'], ...conditions })
  return { agent, sub }
}
const eventIds = (rows: Record<string, any>[]) => rows.map((r) => r.event_id)

describe('only matches get a delivery row and the cursor passes the rest (group 6)', () => {
  it('a mixed page delivers the matching events only, and the cursor moves to the last event read', async () => {
    const { sub } = await subscribe({ where: { direction: 'inbound' } })
    const e1 = await inbound()
    await outbound()
    const e3 = await inbound()
    const e4 = await outbound()
    const out = await k.dispatch()
    expect(eventIds(await k.deliveries(sub.id))).toEqual([e1, e3])
    expect(await k.cursorOf(sub.id)).toBe(e4)
    expect(out).toMatchObject({ subscriptions: 1, events: 2, failed: 0 })
  })

  it('a page with no match writes no delivery and still moves the cursor to the last event read', async () => {
    const { sub } = await subscribe({ where: { direction: 'inbound' } })
    await outbound()
    const last = await outbound()
    const stamp = (await k.all('select last_dispatched_at from webhook_dispatch_state'))[0]
    const out = await k.dispatch()
    expect(await k.deliveries(sub.id)).toEqual([])
    expect(await k.cursorOf(sub.id)).toBe(last)
    expect(out).toMatchObject({ subscriptions: 0, events: 0 })
    expect((await k.all('select last_dispatched_at from webhook_dispatch_state'))[0]).not.toEqual(stamp)
    // and the next tick has nothing left to read
    expect(await k.dispatch()).toMatchObject({ events: 0 })
    expect(await k.cursorOf(sub.id)).toBe(last)
  })

  it('a backlog of non-matching events is walked across pages in one tick (3 pages of 100 and 30 more)', async () => {
    const { sub } = await subscribe({ where: { direction: 'inbound' } })
    let last = ''
    for (let i = 0; i < 230; i++) last = await outbound()
    await k.dispatch()
    expect(await k.cursorOf(sub.id)).toBe(last)
    expect(await k.deliveries(sub.id)).toEqual([])
  })

  it('a subscription without conditions delivers every event as before, beside one with conditions on the same feed', async () => {
    const plain = await subscribe()
    const filtered = await subscribe({ where: { direction: 'inbound' } })
    const e1 = await inbound()
    const e2 = await outbound()
    await k.dispatch()
    expect(eventIds(await k.deliveries(plain.sub.id))).toEqual([e1, e2])
    expect(eventIds(await k.deliveries(filtered.sub.id))).toEqual([e1])
  })

  it('becomes delivers a change into the condition and not one that stays in it; both keys narrow together', async () => {
    const { sub } = await subscribe({ becomes: { direction: 'inbound' }, where: { channel: 'email' } })
    const image = (direction: string, channel: string) => ({ direction, channel })
    const created = await k.rawEvent('interaction.created', {
      resourceType: 'interaction',
      after: image('inbound', 'email'),
    })
    await k.rawEvent('interaction.created', { resourceType: 'interaction', after: image('inbound', 'whatsapp') })
    await k.rawEvent('interaction.created', { resourceType: 'interaction', after: image('outbound', 'email') })
    await k.dispatch()
    expect(eventIds(await k.deliveries(sub.id))).toEqual([created])
  })

  it('a stored condition that no longer parses is treated as no match: the cursor moves and nothing is delivered', async () => {
    const { sub } = await subscribe({ where: { direction: 'inbound' } })
    await k.control
      .prepare('update webhook_subscriptions set conditions = ? where id = ?')
      .bind('{"where":{"gone_field":"x"}}', sub.id)
      .run()
    const last = await inbound()
    expect((await k.dispatch()).failed).toBe(0)
    expect(await k.deliveries(sub.id)).toEqual([])
    expect(await k.cursorOf(sub.id)).toBe(last)
  })
})

describe('compare-and-set survives the new cursor target (group 7)', () => {
  it('two plans read at the same cursor, the first with no match: the second moves nothing and writes nothing', async () => {
    const { sub } = await subscribe({ where: { direction: 'inbound' } })
    await outbound()
    const last = await outbound()
    const target = (await eligibleSubscriptions(k.deps()))[0]!
    const a = await readPage(k.deps(), target)
    const b = await readPage(k.deps(), target)
    expect((await applyPage(k.deps(), a)).moved).toBe(true)
    expect(await k.cursorOf(sub.id)).toBe(last)
    expect((await applyPage(k.deps(), b)).moved).toBe(false)
    expect(await k.cursorOf(sub.id)).toBe(last)
    expect(await k.deliveries(sub.id)).toEqual([])
  })

  it('a stale no-match plan cannot rewind a newer cursor (the cursor compare-and-set)', async () => {
    const { sub } = await subscribe({ where: { direction: 'inbound' } })
    await outbound()
    const e2 = await outbound()
    const target = (await eligibleSubscriptions(k.deps()))[0]!
    const stale = await readPage(k.deps(), target) // read at the start: two events, no match
    const e3 = await inbound()
    const newer = await readPage(k.deps(), target) // the same cursor, now with a match at the end
    expect((await applyPage(k.deps(), newer)).moved).toBe(true)
    expect(await k.cursorOf(sub.id)).toBe(e3)
    expect((await applyPage(k.deps(), stale)).moved).toBe(false)
    expect(await k.cursorOf(sub.id), 'not rewound to ' + e2).toBe(e3)
    expect(eventIds(await k.deliveries(sub.id))).toEqual([e3])
  })

  it('a stale plan that holds a delivery cannot write it once a newer plan moved the cursor (the delivery insert guard)', async () => {
    const { sub } = await subscribe({ where: { direction: 'inbound' } })
    await inbound()
    const e2 = await outbound()
    const staleTarget = (await eligibleSubscriptions(k.deps()))[0]!
    const stale = await readPage(k.deps(), staleTarget) // e1 matches
    // the owner narrows the subscription; the next read finds no match and moves the cursor past both
    expect((await k.owner('PATCH', `${BASE}/${sub.id}`, { where: { summary: 'x' } })).status).toBe(200)
    const newer = await readPage(k.deps(), (await eligibleSubscriptions(k.deps()))[0]!)
    expect((newer as any).events).toHaveLength(2)
    expect((await applyPage(k.deps(), newer)).moved).toBe(true)
    expect(await k.cursorOf(sub.id)).toBe(e2)
    expect((await applyPage(k.deps(), stale)).moved).toBe(false)
    expect(await k.deliveries(sub.id)).toEqual([])
    expect(await k.cursorOf(sub.id)).toBe(e2)
  })
})

describe('fails closed on what the agent cannot read; changing conditions keeps the cursor (group 8)', () => {
  const message = (preview: string) =>
    k.rawEvent('message.created', { resourceType: 'message', after: { preview, channel: 'email' } })
  const READS = ['events:read', 'messages:read']
  const META = ['events:read', 'messages:read_metadata']

  it('an event whose filtered field is scrubbed from the agent image is not delivered, while one whose agent still reads it is', async () => {
    const kept = await subscribe({ event_types: ['message.created'], where: { preview: 'ilike.*hello*' } }, READS)
    const lost = await subscribe({ event_types: ['message.created'], where: { preview: 'ilike.*hello*' } }, READS)
    await k.grant(lost.agent, META) // the scope is lost after the subscription was created
    const event = await message('well hello there')
    await k.dispatch()
    expect(eventIds(await k.deliveries(kept.sub.id))).toEqual([event])
    expect(await k.deliveries(lost.sub.id)).toEqual([])
    expect(await k.cursorOf(lost.sub.id), 'the cursor passed it').toBe(event)
  })

  it('updating the conditions leaves the cursor and the delivery rows as they were', async () => {
    const { sub } = await subscribe({ where: { direction: 'inbound' } })
    const e1 = await inbound()
    await outbound()
    await k.dispatch()
    const cursor = await k.cursorOf(sub.id)
    const rows = await k.deliveries(sub.id)
    expect(eventIds(rows)).toEqual([e1])
    expect((await k.owner('PATCH', `${BASE}/${sub.id}`, { where: { direction: 'outbound' } })).status).toBe(200)
    expect(await k.cursorOf(sub.id)).toBe(cursor)
    expect(await k.deliveries(sub.id)).toEqual(rows)
    // events read after the change are filtered by the new conditions
    await inbound()
    const e4 = await outbound()
    await k.dispatch()
    expect(eventIds(await k.deliveries(sub.id))).toEqual([e1, e4])
  })
})
