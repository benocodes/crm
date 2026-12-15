import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { openDeployKit, NOW, type DeployKit } from '../test/deploy-kit.js'
import { ensureDeployAgent } from './deploy-agent.js'

// [[AGT1043]] group 7 (D5): the dormant creation unit, over D1: principal, agent and `agent.created` in one unit, attributed to the system principal, idempotent.
let k: DeployKit
beforeAll(async () => {
  k = await openDeployKit()
})
afterAll(() => k.close())
beforeEach(() => k.reset())

const FOUR = ['agents:read', 'agents:write', 'webhooks:read', 'webhooks:write']
const run = (newId: () => string = () => uuidv7(NOW)) => ensureDeployAgent(k.e.binding, { now: NOW, newId })
const counts = async () => ({
  ...(await k.snapshot()),
  reserved: (await k.crm("select count(*) as n from agents where reserved = 'deploy'"))[0]!.n,
})

/** The system principal is lazy (CORE3 D22); an instance that has run a directory unit has it: seeded here so a no-op run's counts are comparable. */
const seedSystem = () =>
  k.e
    .d1!.prepare("INSERT INTO principals (id, kind, created_at) VALUES (?, 'system', ?)")
    .bind(uuidv7(NOW), NOW.toISOString())
    .run()

describe('7. the creation unit (D5)', () => {
  it('empty state: writes the principal, the agent with the four scopes created by the system principal, and one agent.created in the same unit', async () => {
    const before = await counts()
    const id = await run()
    const system = (await k.crm("select id from principals where kind = 'system'"))[0]!.id as string
    const agent = (await k.crm('select * from agents where id = ?', id))[0]!
    expect(agent).toMatchObject({ name: 'vibase-deploy', reserved: 'deploy', created_by: system })
    expect((JSON.parse(agent.scopes) as string[]).sort()).toEqual([...FOUR].sort())
    expect((await k.crm('select kind from principals where id = ?', id))[0]!.kind).toBe('agent')
    const events = await k.crm("select * from events where resource_id = ? and type = 'agent.created'", id)
    expect(events).toHaveLength(1)
    expect(events[0]!.actor_id).toBe(system)
    expect(JSON.parse(events[0]!.after)).toMatchObject({ id, reserved: 'deploy', name: 'vibase-deploy' })
    const after = await counts()
    expect(after).toEqual({
      ...before,
      agents: before.agents + 1,
      principals: before.principals + 2, // the agent and the system principal (absent on a fresh database)
      events: before.events + 1,
      reserved: 1,
    })
  })

  it('a second run writes nothing (rows and events unchanged) and returns the same id', async () => {
    const id = await run()
    const before = await counts()
    expect(await run()).toBe(id)
    expect(await counts()).toEqual(before)
  })

  it('with a reserved agent already present it changes nothing about it and returns its id', async () => {
    await seedSystem()
    const d = await k.seedDeploy(['contacts:read'])
    const row = (await k.crm('select * from agents where id = ?', d.id))[0]
    const before = await counts()
    expect(await run()).toBe(d.id)
    expect(await counts()).toEqual(before)
    expect((await k.crm('select * from agents where id = ?', d.id))[0]).toEqual(row)
  })

  it('a stale plan (a stray principal under the minted id, a reserved agent already there) is absorbed by ON CONFLICT: no constraint failure, nothing else written', async () => {
    await seedSystem()
    const d = await k.seedDeploy()
    const stray = uuidv7(NOW)
    await k.e
      .d1!.prepare('INSERT INTO principals (id, kind, created_at) VALUES (?, ?, ?)')
      .bind(stray, 'agent', NOW.toISOString())
      .run()
    const before = await counts()
    const ids = [stray, uuidv7(NOW), uuidv7(NOW)]
    expect(await run(() => ids.shift() ?? uuidv7(NOW))).toBe(d.id)
    expect(await counts()).toEqual(before)
  })
})
