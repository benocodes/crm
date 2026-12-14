// [[DX1015]] D5: the repair rule for what hangs off the agent. Exactly one live key, and only when the Worker holds VIBASE_API_KEY, is kept; one subscription
// is kept (at the Worker's URL, else the oldest) and the others deleted, with the secret rotated when another was deleted or the Worker lacks it.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { type AutomationWorld, lead, makeAutomations, urlOf, workerOf } from './test-kit.js'

afterEach(cleanup)

const W = workerOf('lead-followup')
const OTHER_URL = 'https://elsewhere.invalid/'
const LOWEST = '00000000-0000-7000-8000-000000000001'
const HIGHER = '01900000-0000-7000-8000-0000000000f1'
const deploy = (w: AutomationWorld, ...more: string[]) => runAutomations(['deploy', '--yes', ...more], w.deps)

async function deployed() {
  const w = makeAutomations([lead()])
  expect(await deploy(w)).toBe(0)
  const ids = w.ids('lead-followup')
  w.reset()
  return { w, ids }
}
const addKey = (w: AutomationWorld, agent_id: string, id: string, over: Record<string, unknown> = {}) =>
  void w.fake.keys.set(id, { id, agent_id, value: `vbk_extra_${id}`, revoked_at: null, ...over })
const addHook = (w: AutomationWorld, agent_id: string, id: string, url: string, over: Record<string, unknown> = {}) =>
  void w.fake.webhooks.set(id, {
    id,
    agent_id,
    url,
    event_types: ['interaction.created'],
    status: 'active',
    secret: `whsec_extra_${id}`,
    deleted: false,
    ...over,
  })
const live = (w: AutomationWorld) => [...w.fake.keys.values()].filter((k) => k.revoked_at === null)
const hooks = (w: AutomationWorld) => [...w.fake.webhooks.values()].filter((h) => !h.deleted)

describe('keys: 0, 1 with the secret, 1 without it, 2, and an expired one', () => {
  const CASES: {
    name: string
    arrange: (w: AutomationWorld, ids: ReturnType<AutomationWorld['ids']>) => void
    writes: (ids: ReturnType<AutomationWorld['ids']>) => string[]
    plan: string
  }[] = [
    {
      name: 'no live key (the Worker still holds a secret)',
      arrange: (w, i) => void (w.fake.keys.get(i.api_key_id)!.revoked_at = '2026-12-11T10:00:00.000Z'),
      writes: () => [
        `secret delete VIBASE_API_KEY ${W}`,
        'api-keys create',
        `deploy ${W}`,
        `secret put VIBASE_API_KEY ${W}`,
      ],
      plan: 'key: issue',
    },
    {
      name: 'one live key and the Worker holds the secret',
      arrange: () => {},
      writes: () => [`deploy ${W}`],
      plan: 'key: keep',
    },
    {
      name: 'one live key and the Worker lacks the secret',
      arrange: (w) => void w.fake.workers.get(W)!.secrets.delete('VIBASE_API_KEY'),
      writes: (i) => [
        `api-keys revoke ${i.api_key_id}`,
        'api-keys create',
        `deploy ${W}`,
        `secret put VIBASE_API_KEY ${W}`,
      ],
      plan: 'key: replace (revoke',
    },
    {
      name: 'two live keys, the Worker holds a secret',
      arrange: (w, i) => addKey(w, i.agent_id, HIGHER),
      writes: (i) => [
        `api-keys revoke ${i.api_key_id}`,
        `api-keys revoke ${HIGHER}`,
        `secret delete VIBASE_API_KEY ${W}`,
        'api-keys create',
        `deploy ${W}`,
        `secret put VIBASE_API_KEY ${W}`,
      ],
      plan: `key: replace (revoke`,
    },
    {
      name: 'an expired key is not live',
      arrange: (w, i) => {
        w.fake.keys.get(i.api_key_id)!.expires_at = '2026-12-11T00:00:00.000Z'
        w.world.clock.t = Date.parse('2026-12-12T00:00:00.000Z')
      },
      writes: () => [
        `secret delete VIBASE_API_KEY ${W}`,
        'api-keys create',
        `deploy ${W}`,
        `secret put VIBASE_API_KEY ${W}`,
      ],
      plan: 'key: issue',
    },
  ]

  it.each(CASES)('$name', async ({ arrange, writes, plan }) => {
    const { w, ids } = await deployed()
    arrange(w, ids)
    expect(await runAutomations(['deploy', '--dry-run'], w.deps)).toBe(0)
    expect(w.out()).toContain(plan)
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual(writes(ids))
    const keys = live(w).filter((k) => k.expires_at == null)
    expect(keys).toHaveLength(1)
    expect(w.fake.workers.get(W)!.secrets.get('VIBASE_API_KEY')).toBe(keys[0]!.value)
  })

  it('the plan names every key it revokes', async () => {
    const { w, ids } = await deployed()
    addKey(w, ids.agent_id, HIGHER)
    expect(await runAutomations(['deploy', '--dry-run'], w.deps)).toBe(0)
    expect(w.out()).toContain(`key: replace (revoke ${ids.api_key_id}, ${HIGHER})`)
  })
})

describe('subscriptions: 0, 1 at the URL, 2 with one at the URL, 2 with none at it', () => {
  it('none: one is created', async () => {
    const { w, ids } = await deployed()
    w.fake.webhooks.get(ids.webhook_id)!.deleted = true
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([
      `deploy ${W}`,
      `secret delete WEBHOOK_SECRET ${W}`,
      'webhooks create',
      `secret put WEBHOOK_SECRET ${W}`,
    ])
    expect(hooks(w)).toHaveLength(1)
  })

  it('one at the URL: kept, nothing written but the upload', async () => {
    const { w } = await deployed()
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([`deploy ${W}`])
  })

  it('two, one at the URL: that one is kept, the other deleted, and the secret rotated', async () => {
    const { w, ids } = await deployed()
    addHook(w, ids.agent_id, LOWEST, OTHER_URL)
    expect(await runAutomations(['deploy', '--dry-run'], w.deps)).toBe(0)
    expect(w.out()).toContain(`subscription: keep ${ids.webhook_id} (delete ${LOWEST})`)
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([
      `deploy ${W}`,
      `webhooks delete ${LOWEST}`,
      `secret delete WEBHOOK_SECRET ${W}`,
      `webhooks rotate-secret ${ids.webhook_id}`,
      `secret put WEBHOOK_SECRET ${W}`,
    ])
    expect(hooks(w).map((h) => h.id)).toEqual([ids.webhook_id])
    expect(w.fake.workers.get(W)!.secrets.get('WEBHOOK_SECRET')).toBe(w.fake.webhooks.get(ids.webhook_id)!.secret)
  })

  it('two, none at the URL: the oldest (lowest id) is kept and moved to the URL', async () => {
    const { w, ids } = await deployed()
    w.fake.webhooks.get(ids.webhook_id)!.url = OTHER_URL
    addHook(w, ids.agent_id, LOWEST, OTHER_URL)
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([
      `deploy ${W}`,
      `webhooks delete ${ids.webhook_id}`,
      `webhooks update ${LOWEST}`,
      `secret delete WEBHOOK_SECRET ${W}`,
      `webhooks rotate-secret ${LOWEST}`,
      `secret put WEBHOOK_SECRET ${W}`,
    ])
    expect(hooks(w).map((h) => [h.id, h.url])).toEqual([[LOWEST, urlOf('lead-followup')]])
  })

  it('the kept subscription keeps its on/off state, and an extra one is deleted whatever its state', async () => {
    const { w, ids } = await deployed()
    w.fake.webhooks.get(ids.webhook_id)!.status = 'paused'
    addHook(w, ids.agent_id, HIGHER, OTHER_URL, { status: 'disabled' })
    expect(await deploy(w)).toBe(0)
    expect(w.fake.webhooks.get(ids.webhook_id)!.status).toBe('paused')
    expect(w.fake.webhooks.get(HIGHER)!.deleted).toBe(true)
  })

  it('a subscription of another agent is never touched', async () => {
    const { w } = await deployed()
    addHook(w, '01900000-0000-7000-8000-0000000000a9', HIGHER, urlOf('lead-followup'))
    expect(await deploy(w)).toBe(0)
    expect(w.fake.webhooks.get(HIGHER)!.deleted).toBe(false)
  })
})
