import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { StorageBinding } from '@vibase/storage'
import { openWebhookKit, type WebhookKit } from '../test/webhook-kit.js'
import { TickBudget } from './budget.js'
import { dispatchWebhooks } from './dispatch.js'

// API7 D24 (API220): dispatch takes a budget view and asks it before each unit (the eligibility reads cost 2, the CRM agents then the control subscriptions; a page of one subscription 2: the CRM read and the control write). Exhaustion defers, never fails:
// an unserved subscription keeps its cursor and the next tick serves it. With no budget (the dispatch suites) nothing changes.
let k: WebhookKit
beforeAll(async () => {
  k = await openWebhookKit()
})
afterAll(() => k.close())
beforeEach(() => k.reset())

/** The kit's dispatch deps with every unit's round trips spent on `b`. */
function metered(b: TickBudget) {
  const base = k.deps().binding
  const binding = {
    ...base,
    runtime: {
      ...base.runtime,
      execute: async (identity: any, prepared: any) => {
        const r = await base.runtime.execute(identity, prepared)
        b.spend(r.stats.roundTrips)
        return r
      },
    },
  } as StorageBinding
  // [[CORE337]]: the control queries are spent too, one each (what the tick's counting control handle does).
  const port = k.runtime.port!
  const counted = {
    ...port,
    dispatchable: async (a: Parameters<typeof port.dispatchable>[0]) => (b.spend(1), port.dispatchable(a)),
    applyPage: async (a: Parameters<typeof port.applyPage>[0]) => (b.spend(1), port.applyPage(a)),
  }
  return { ...k.deps(), binding, port: counted }
}
async function backlog(subs: number) {
  const agent = await k.seedAgent(['events:read', 'tasks:read'])
  const ids: string[] = []
  for (let i = 0; i < subs; i++) ids.push((await k.create(agent)).id)
  await k.task('backlog')
  return ids
}
const cursors = async (ids: string[]) => Promise.all(ids.map((id) => k.cursorOf(id)))

describe('dispatch and the budget (D24)', () => {
  it('serves the subscriptions the budget can finish, defers the rest with their cursors untouched, spends no more than its share and counts the deferred', async () => {
    const ids = await backlog(6)
    const before = await cursors(ids)
    const total = new TickBudget(100)
    const share = total.slice(6) // 2 for the eligibility reads, then 2 a subscription: two subscriptions
    const summary = await dispatchWebhooks({ ...metered(total), budget: share })
    expect(total.used).toBeLessThanOrEqual(6)
    expect(summary).toMatchObject({ subscriptions: 2, events: 2, deferred: 4, failed: 0 })
    const after = await cursors(ids)
    expect(after.filter((c, i) => c !== before[i])).toHaveLength(2)
    expect(after.filter((c, i) => c === before[i])).toHaveLength(4)
    expect(await k.deliveries()).toHaveLength(2)
  })

  it('the next tick serves the deferred: every subscription ends with one row, none twice', async () => {
    const ids = await backlog(6)
    for (let tick = 0; tick < 3; tick++)
      await dispatchWebhooks({ ...metered(new TickBudget(100)), budget: new TickBudget(6) })
    expect(await k.deliveries()).toHaveLength(6)
    for (const id of ids) expect(await k.deliveries(id)).toHaveLength(1)
  })

  it('a budget that covers everything defers nothing, and no budget is unlimited', async () => {
    await backlog(4)
    const summary = await dispatchWebhooks({ ...k.deps(), budget: { remaining: () => 1000 } })
    expect(summary).toMatchObject({ subscriptions: 4, deferred: 0 })
    await k.reset()
    await backlog(4)
    expect(await dispatchWebhooks(k.deps())).toMatchObject({ subscriptions: 4, deferred: 0 })
  })

  it('a budget of 0 reads nothing and writes nothing', async () => {
    const ids = await backlog(3)
    const before = await cursors(ids)
    const total = new TickBudget(100)
    const summary = await dispatchWebhooks({ ...metered(total), budget: { remaining: () => 0 } })
    expect(total.used).toBe(0)
    expect(summary).toMatchObject({ subscriptions: 0, events: 0, deferred: 0, failed: 0 })
    expect(await cursors(ids)).toEqual(before)
  })

  it('a page not worth starting is deferred too: a subscription with a second page does not take it without budget', async () => {
    const agent = await k.seedAgent(['events:read', 'tasks:read'])
    const sub = await k.create(agent)
    for (let i = 0; i < 101; i++) await k.rawEvent('task.created', { resourceType: 'task', after: { id: String(i) } })
    const total = new TickBudget(100)
    const summary = await dispatchWebhooks({ ...metered(total), budget: total.slice(5) }) // the eligibility reads (2), then one page (2); a second page (2 more) does not fit
    expect(summary).toMatchObject({ subscriptions: 1, events: 100, deferred: 1 })
    expect(await k.deliveries(sub.id)).toHaveLength(100)
    await dispatchWebhooks({ ...metered(new TickBudget(100)), budget: new TickBudget(10) })
    expect(await k.deliveries(sub.id)).toHaveLength(101)
  })

  it('[[API1032]] D5: evaluating conditions adds no query and no call: a subscription whose events all match spends exactly what one without conditions does, and one whose events none match spends the same too', async () => {
    const spent = async (conditions: Record<string, unknown> | undefined, direction: string) => {
      await k.reset()
      const agent = await k.seedAgent(['events:read', 'interactions:read'])
      await k.create(agent, { event_types: ['interaction.created'], ...(conditions ? { where: conditions } : {}) })
      for (let i = 0; i < 3; i++)
        await k.rawEvent('interaction.created', { resourceType: 'interaction', after: { direction } })
      const total = new TickBudget(100)
      await dispatchWebhooks({ ...metered(total), budget: total.slice(10) })
      return total.used
    }
    const plain = await spent(undefined, 'inbound')
    expect(plain).toBeGreaterThan(0)
    expect(await spent({ direction: 'inbound' }, 'inbound')).toBe(plain)
    expect(await spent({ direction: 'inbound' }, 'outbound')).toBe(plain)
  })
})
