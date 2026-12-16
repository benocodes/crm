// [[DX992]] D9, [[DX1052]] D4 (group 3): what a deploy repairs, each automation's key being its own secret on the shared Worker, and what it leaves because a person (or Vibase) turned it off.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { type AutomationWorld, type Call, lead, makeAutomations, SHARED, secretOf } from './test-kit.js'

afterEach(cleanup)

const W = SHARED
const K = secretOf('lead-followup')
const NURTURE = 'nurture-two'
const KN = secretOf(NURTURE)
const AT = '2026-12-11T11:00:00.000Z'
const deploy = (w: AutomationWorld) => runAutomations(['deploy', '--yes'], w.deps)
interface Ids {
  agent_id: string
  api_key_id: string
  webhook_id: string
}
async function deployed(): Promise<{ w: AutomationWorld; ids: Ids }> {
  const w = makeAutomations([lead()])
  expect(await deploy(w)).toBe(0)
  w.reset()
  return { w, ids: w.ids('lead-followup') }
}
/** The Worker's secret of the automation is its live key's. */
function expectWorking(w: AutomationWorld, name = 'lead-followup') {
  const e = w.ids(name)
  const key = w.fake.keys.get(e.api_key_id)!
  expect(key.revoked_at).toBeNull()
  expect(w.fake.workers.get(W)!.secrets.get(secretOf(name))).toBe(key.value)
}

interface Repair {
  name: string
  breakIt: (w: AutomationWorld, ids: Ids) => void
  writes: (ids: Ids) => string[]
}
const REPAIRS: Repair[] = [
  {
    name: 'a new agent (the file is new)',
    breakIt: (w) => {
      for (const a of w.fake.agents.values()) a.automation_name = null
      for (const h of w.fake.webhooks.values()) h.deleted = true
      w.fake.workers.get(W)!.secrets.delete(K)
    },
    writes: () => ['agents create', 'api-keys create', `secret put ${K} ${W}`, 'webhooks create'],
  },
  {
    name: 'the Worker is gone',
    breakIt: (w) => {
      w.fake.workers.delete(W)
      w.fake.workflows.clear()
    },
    writes: (i) => [`deploy ${W}`, `api-keys revoke ${i.api_key_id}`, 'api-keys create', `secret put ${K} ${W}`],
  },
  {
    name: `${K} is missing`,
    breakIt: (w) => void w.fake.workers.get(W)!.secrets.delete(K),
    writes: (i) => [`api-keys revoke ${i.api_key_id}`, 'api-keys create', `secret put ${K} ${W}`],
  },
  {
    name: 'the key is gone at Vibase (revoked)',
    breakIt: (w, i) => {
      w.fake.keys.get(i.api_key_id)!.revoked_at = AT
    },
    // The dead secret goes first, so a run that stops before the new one is put is seen as missing by the next.
    writes: () => [`secret delete ${K} ${W}`, 'api-keys create', `secret put ${K} ${W}`],
  },
  {
    name: 'nothing to do',
    breakIt: () => {},
    writes: () => [],
  },
  {
    name: 'the recorded subscription was deleted',
    breakIt: (w, i) => {
      w.fake.webhooks.get(i.webhook_id)!.deleted = true
    },
    writes: () => ['webhooks create'],
  },
]

describe.each(REPAIRS)('repair: $name', ({ breakIt, writes }) => {
  it('makes that repair and nothing else, and the next deploy finds nothing to repair', async () => {
    const { w, ids } = await deployed()
    breakIt(w, ids)
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual(writes(ids))
    expectWorking(w)
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([])
  })

  it('converges when the run that repairs it stops at the put of the key', async () => {
    const { w, ids } = await deployed()
    breakIt(w, ids)
    w.inject.fail = (c: Call) =>
      c.args[0] === 'secret' && c.args[1] === 'put' && c.args[2] === K
        ? { status: 1, stdout: '', stderr: 'no' }
        : undefined
    await deploy(w)
    w.inject.fail = undefined
    expect(await deploy(w)).toBe(0)
    expectWorking(w)
  })
})

describe('two automations, each key its own secret', () => {
  const two = async () => {
    const w = makeAutomations([lead(), lead({ name: NURTURE })])
    expect(await deploy(w)).toBe(0)
    w.reset()
    return w
  }

  it('puts the two keys under two different secret names, the hyphenated one upper-cased with underscores', async () => {
    const w = await two()
    expect(KN).toBe('VIBASE_API_KEY_NURTURE_TWO')
    expect([...w.fake.workers.get(W)!.secrets.keys()].sort()).toEqual([K, KN])
    expectWorking(w)
    expectWorking(w, NURTURE)
  })

  it('repairing one leaves the other secret and key untouched', async () => {
    const w = await two()
    const other = w.ids(NURTURE)
    const otherValue = w.fake.workers.get(W)!.secrets.get(KN)
    w.fake.workers.get(W)!.secrets.delete(K)
    expect(await deploy(w)).toBe(0)
    expect(
      w.writes().filter((l) => l.includes(other.agent_id) || l.includes(other.api_key_id) || l.includes(KN)),
    ).toEqual([])
    expect(w.fake.workers.get(W)!.secrets.get(KN)).toBe(otherValue)
    expect(w.fake.keys.get(other.api_key_id)!.revoked_at).toBeNull()
    expectWorking(w)
  })

  it('a revoked key of the hyphenated one repairs only that secret', async () => {
    const w = await two()
    const mine = w.ids('lead-followup')
    const ids = w.ids(NURTURE)
    w.fake.keys.get(ids.api_key_id)!.revoked_at = AT
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([`secret delete ${KN} ${W}`, 'api-keys create', `secret put ${KN} ${W}`])
    expect(w.fake.keys.get(mine.api_key_id)!.revoked_at).toBeNull()
    expectWorking(w, NURTURE)
  })
})

interface Leave {
  name: string
  turnOff: (w: AutomationWorld, ids: Ids) => void
  says: (ids: Ids) => string
  stillOff: (w: AutomationWorld, ids: Ids) => void
}
const LEAVES: Leave[] = [
  {
    name: 'the agent is disabled',
    turnOff: (w, i) => {
      w.fake.agents.get(i.agent_id)!.disabled_at = AT
    },
    says: (i) => `vibase agents update ${i.agent_id} --no-disabled`,
    stillOff: (w, i) => expect(w.fake.agents.get(i.agent_id)!.disabled_at).toBe(AT),
  },
  {
    name: 'the subscription is paused',
    turnOff: (w, i) => {
      w.fake.webhooks.get(i.webhook_id)!.status = 'paused'
    },
    says: (i) => `vibase webhooks update ${i.webhook_id} --status active`,
    stillOff: (w, i) => expect(w.fake.webhooks.get(i.webhook_id)!.status).toBe('paused'),
  },
  {
    name: 'Vibase disabled the subscription',
    turnOff: (w, i) => {
      w.fake.webhooks.get(i.webhook_id)!.status = 'disabled'
    },
    says: (i) => `vibase webhooks update ${i.webhook_id} --status active`,
    stillOff: (w, i) => expect(w.fake.webhooks.get(i.webhook_id)!.status).toBe('disabled'),
  },
]

describe.each(LEAVES)('leave: $name', ({ turnOff, says, stillOff }) => {
  it('writes nothing to it and the plan says how to turn it back on', async () => {
    const { w, ids } = await deployed()
    turnOff(w, ids)
    expect(await runAutomations(['deploy', '--dry-run'], w.deps)).toBe(0)
    expect(w.out()).toMatch(/left off: /)
    expect(w.out()).toContain(says(ids))
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([])
    stillOff(w, ids)
  })

  it('still brings the file to it, without turning it on', async () => {
    const { w, ids } = await deployed()
    turnOff(w, ids)
    w.declarations = [lead({ scopes: [...lead().scopes, 'tasks:read'], on: ['task.created'] })]
    expect(await deploy(w)).toBe(0)
    expect(w.fake.agents.get(ids.agent_id)!.scopes).toContain('tasks:read')
    expect(w.fake.webhooks.get(ids.webhook_id)!.event_types).toEqual(['task.created'])
    stillOff(w, ids)
  })
})

describe('a disabled agent without a subscription', () => {
  it('gets none while it is disabled (Vibase refuses one), and the deploy still succeeds', async () => {
    const { w, ids } = await deployed()
    w.fake.agents.get(ids.agent_id)!.disabled_at = AT
    w.fake.webhooks.get(ids.webhook_id)!.deleted = true
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([])
    expect(w.out()).toContain('subscription: none while the agent is disabled')
  })
})
