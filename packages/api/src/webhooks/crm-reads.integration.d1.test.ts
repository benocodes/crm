import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { execute } from '@vibase/storage'
import { openWebhookKit, NO_SUCH, type WebhookKit } from '../test/webhook-kit.js'
import { readAgentsAndEvents } from './crm-reads.js'

// #771: `readAgentsAndEvents` names the rows it wants by id (`memberOf` on `agents.id` and `events.id`). Its only caller looks rows up in the maps by id, so a dropped filter is invisible there: it would
// read every agent and event of the organisation. This suite calls the program directly, with more rows seeded than ids asked for.
let k: WebhookKit
beforeAll(async () => {
  k = await openWebhookKit()
})
afterAll(() => k.close())
beforeEach(() => k.reset())

const internal = () => ({ kind: 'internal' as const, organizationId: k.e.organizationId })
const read = (agentIds: string[], eventIds: string[]) =>
  execute(
    k.e.binding,
    internal(),
    readAgentsAndEvents({ organizationId: k.e.organizationId, agentIds, eventIds }),
  ).then((r) => r.value)

/** Three agents and three events in the organisation, each really present in the tables. */
const seed = async () => {
  const agents = [
    await k.seedAgent(['tasks:read'], { name: 'a1' }),
    await k.seedAgent(['tasks:read'], { name: 'a2' }),
    await k.seedAgent(['tasks:read'], { name: 'a3' }),
  ]
  const events = [await k.task('t1'), await k.task('t2'), await k.task('t3')]
  const stored = (table: string, ids: string[]) =>
    k.crm(`select id from ${table} where id in (${ids.map(() => '?').join(',')})`, ...ids)
  expect(await stored('agents', agents)).toHaveLength(3)
  expect(await stored('events', events)).toHaveLength(3)
  return { agents, events }
}

describe('readAgentsAndEvents filters by id (#771)', () => {
  it('returns only the named agent and the named event when others exist in the organisation', async () => {
    const { agents, events } = await seed()
    const r = await read([agents[1]!], [events[2]!])
    expect([...r.agents.keys()]).toEqual([agents[1]])
    expect([...r.events.keys()]).toEqual([events[2]])
    expect(r.agents.get(agents[1]!)!.scopes).toEqual(['tasks:read'])
    expect(r.events.get(events[2]!)!.id).toBe(events[2])
  })

  it('returns exactly the named subset when several ids are named', async () => {
    const { agents, events } = await seed()
    const r = await read([agents[0]!, agents[2]!], [events[0]!, events[1]!])
    expect([...r.agents.keys()].sort()).toEqual([agents[0]!, agents[2]!].sort())
    expect([...r.events.keys()].sort()).toEqual([events[0]!, events[1]!].sort())
  })

  it('leaves an id with no row out of the maps', async () => {
    const { agents, events } = await seed()
    const r = await read([agents[0]!, NO_SUCH], [NO_SUCH, events[1]!])
    expect([...r.agents.keys()]).toEqual([agents[0]])
    expect([...r.events.keys()]).toEqual([events[1]])
    expect(r.agents.has(NO_SUCH)).toBe(false)
    expect(r.events.has(NO_SUCH)).toBe(false)
  })

  it('returns empty maps for empty id lists, whatever rows exist', async () => {
    await seed()
    const r = await read([], [])
    expect([...r.agents.keys()]).toEqual([])
    expect([...r.events.keys()]).toEqual([])
  })
})
