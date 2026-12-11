// [[DX992]] D9: what a deploy repairs, and what it leaves because a person (or Vibase) turned it off.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { type AutomationWorld, type Call, lead, makeAutomations, workerOf } from './test-kit.js'

afterEach(cleanup)

const W = workerOf('lead-followup')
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
  return { w, ids: w.state()['lead-followup'] }
}
/** The Worker's two secrets are the live key's and the live subscription's. */
function expectWorking(w: AutomationWorld) {
  const e = w.state()['lead-followup']
  const key = w.fake.keys.get(e.api_key_id)!
  expect(key.revoked_at).toBeNull()
  const secrets = w.fake.workers.get(W)!.secrets
  expect(secrets.get('VIBASE_API_KEY')).toBe(key.value)
  expect(secrets.get('WEBHOOK_SECRET')).toBe(w.fake.webhooks.get(e.webhook_id)!.secret)
}

interface Repair {
  name: string
  breakIt: (w: AutomationWorld, ids: Ids) => void
  writes: (ids: Ids) => string[]
}
const REPAIRS: Repair[] = [
  {
    name: 'the Worker is gone',
    breakIt: (w) => {
      w.fake.workers.delete(W)
      w.fake.workflows.delete(W)
    },
    writes: (i) => [
      `api-keys revoke ${i.api_key_id}`,
      'api-keys create',
      `deploy ${W}`,
      `secret put VIBASE_API_KEY ${W}`,
      `webhooks rotate-secret ${i.webhook_id}`,
      `secret put WEBHOOK_SECRET ${W}`,
    ],
  },
  {
    name: 'VIBASE_API_KEY is missing',
    breakIt: (w) => void w.fake.workers.get(W)!.secrets.delete('VIBASE_API_KEY'),
    writes: (i) => [
      `api-keys revoke ${i.api_key_id}`,
      'api-keys create',
      `deploy ${W}`,
      `secret put VIBASE_API_KEY ${W}`,
    ],
  },
  {
    name: 'WEBHOOK_SECRET is missing',
    breakIt: (w) => void w.fake.workers.get(W)!.secrets.delete('WEBHOOK_SECRET'),
    writes: (i) => [`deploy ${W}`, `webhooks rotate-secret ${i.webhook_id}`, `secret put WEBHOOK_SECRET ${W}`],
  },
  {
    name: 'the recorded key was revoked',
    breakIt: (w, i) => {
      w.fake.keys.get(i.api_key_id)!.revoked_at = AT
    },
    // The dead secret goes first, so a run that stops before the new one is put is seen as missing by the next.
    writes: () => [
      `secret delete VIBASE_API_KEY ${W}`,
      'api-keys create',
      `deploy ${W}`,
      `secret put VIBASE_API_KEY ${W}`,
    ],
  },
  {
    name: 'the recorded subscription was deleted',
    breakIt: (w, i) => {
      w.fake.webhooks.get(i.webhook_id)!.deleted = true
    },
    writes: () => [
      `deploy ${W}`,
      `secret delete WEBHOOK_SECRET ${W}`,
      'webhooks create',
      `secret put WEBHOOK_SECRET ${W}`,
    ],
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
    expect(w.writes()).toEqual([`deploy ${W}`])
  })

  it.each(['VIBASE_API_KEY', 'WEBHOOK_SECRET'])(
    'converges when the run that repairs it stops at the put of %s',
    async (name) => {
      const { w, ids } = await deployed()
      breakIt(w, ids)
      w.inject.fail = (c: Call) =>
        c.args[0] === 'secret' && c.args[1] === 'put' && c.args[2] === name
          ? { status: 1, stdout: '', stderr: 'no' }
          : undefined
      await deploy(w)
      w.inject.fail = undefined
      expect(await deploy(w)).toBe(0)
      expectWorking(w)
    },
  )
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
    expect(w.writes()).toEqual([`deploy ${W}`])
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
    expect(w.writes()).toEqual([`deploy ${W}`])
    expect(w.out()).toContain('subscription: none while the agent is disabled')
  })
})
