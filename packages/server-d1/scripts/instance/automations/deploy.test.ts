// [[DX992]] D8: the first deploy's order, and a run that stopped part way is resumed by running it again.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { API_ORIGIN, type AutomationWorld, type Call, lead, makeAutomations, urlOf, workerOf } from './test-kit.js'

afterEach(cleanup)

const W = workerOf('lead-followup')
const deploy = (w: AutomationWorld) => runAutomations(['deploy', '--yes'], w.deps)
const only = <T>(map: Map<string, T>): T => {
  expect(map.size).toBe(1)
  return [...map.values()][0]!
}
const failWhen = (match: (c: Call) => boolean) => (c: Call) =>
  match(c) ? { status: 1, stdout: '', stderr: 'upstream said no' } : undefined
const isPut = (name: string) => (c: Call) => c.args[0] === 'secret' && c.args[1] === 'put' && c.args[2] === name
const body = (c: Call) => JSON.parse(c.args[c.args.indexOf('--data') + 1]!)

/** The entry is whole and every id in it is the live record. */
function expectComplete(w: AutomationWorld) {
  const agent = only(w.fake.agents)
  const hook = only(w.fake.webhooks)
  const entry = w.state()['lead-followup']
  expect(entry).toEqual({
    agent_id: agent.id,
    api_key_id: expect.any(String),
    webhook_id: hook.id,
    worker: W,
    url: urlOf('lead-followup'),
  })
  const key = w.fake.keys.get(entry.api_key_id)!
  expect(key.revoked_at).toBeNull()
  const secrets = w.fake.workers.get(W)!.secrets
  expect(secrets.get('VIBASE_API_KEY')).toBe(key.value)
  expect(secrets.get('WEBHOOK_SECRET')).toBe(hook.secret)
}

describe('first deploy', () => {
  it('makes the agent, the key, the Worker, the key secret, the subscription and its secret, in that order', async () => {
    const w = makeAutomations([lead()])
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([
      'agents create',
      'api-keys create',
      `deploy ${W}`,
      `secret put VIBASE_API_KEY ${W}`,
      'webhooks create',
      `secret put WEBHOOK_SECRET ${W}`,
    ])
    const agent = only(w.fake.agents)
    const by = (a: string, b: string) => w.calls.find((c) => c.args[0] === a && c.args[1] === b)!
    expect(body(by('agents', 'create'))).toEqual({ name: 'lead-followup', scopes: lead().scopes })
    expect(body(by('api-keys', 'create'))).toEqual({ agent_id: agent.id })
    expect(body(by('webhooks', 'create'))).toEqual({
      agent_id: agent.id,
      url: urlOf('lead-followup'),
      event_types: ['interaction.created'],
    })
    expect(w.fake.workers.get(W)!.vars).toEqual({ VIBASE_URL: API_ORIGIN })
    const upload = w.calls.find((c) => c.args[0] === 'deploy')!
    expect(w.builds).toEqual([{ folderDir: w.world.folder, name: 'lead-followup', worker: W, vibaseUrl: API_ORIGIN }])
    expect(upload.args[upload.args.indexOf('-c') + 1]).toMatch(/lead-followup.*wrangler\.jsonc$/)
    expect(upload.env.CLOUDFLARE_API_TOKEN).toBeDefined()
    expectComplete(w)
  })

  it.each([
    ['create the agent', (c: Call) => c.args[0] === 'agents' && c.args[1] === 'create'],
    ['issue the key', (c: Call) => c.args[0] === 'api-keys' && c.args[1] === 'create'],
    ['deploy the Worker', (c: Call) => c.args[0] === 'deploy'],
    ['put VIBASE_API_KEY', isPut('VIBASE_API_KEY')],
    ['create the subscription', (c: Call) => c.args[0] === 'webhooks' && c.args[1] === 'create'],
    ['put WEBHOOK_SECRET', isPut('WEBHOOK_SECRET')],
  ])('a failure at "%s" is exit 3 naming it, and running again converges', async (step, match) => {
    const w = makeAutomations([lead()])
    w.inject.fail = failWhen(match)
    expect(await deploy(w)).toBe(3)
    expect(w.err()).toContain(`lead-followup: ${step} failed`)
    expect(w.err()).toContain('upstream said no')
    expect(w.err()).toContain('run vibase-server automations deploy again')
    w.inject.fail = undefined
    expect(await deploy(w)).toBe(0)
    expectComplete(w)
  })

  it('a key that was issued but never reached the Worker is revoked and replaced', async () => {
    const w = makeAutomations([lead()])
    w.inject.fail = failWhen(isPut('VIBASE_API_KEY'))
    expect(await deploy(w)).toBe(3)
    const lost = w.state()['lead-followup'].api_key_id
    w.inject.fail = undefined
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([
      `api-keys revoke ${lost}`,
      'api-keys create',
      `deploy ${W}`,
      `secret put VIBASE_API_KEY ${W}`,
      'webhooks create',
      `secret put WEBHOOK_SECRET ${W}`,
    ])
    expect(w.fake.keys.get(lost)!.revoked_at).not.toBeNull()
    expectComplete(w)
  })

  it('a subscription whose secret never reached the Worker has it rotated, not a second subscription', async () => {
    const w = makeAutomations([lead()])
    w.inject.fail = failWhen(isPut('WEBHOOK_SECRET'))
    expect(await deploy(w)).toBe(3)
    const hook = w.state()['lead-followup'].webhook_id
    w.inject.fail = undefined
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([`deploy ${W}`, `webhooks rotate-secret ${hook}`, `secret put WEBHOOK_SECRET ${W}`])
    expectComplete(w)
  })

  it('an event type the agent cannot read is exit 3 with no subscription; adding the scope and running again converges', async () => {
    const w = makeAutomations([lead({ scopes: ['contacts:read', 'events:read'] })])
    expect(await deploy(w)).toBe(3)
    expect(w.err()).toContain('create the subscription failed')
    expect(w.err()).toContain('event_type_not_readable')
    expect(w.fake.webhooks.size).toBe(0)
    expect(w.fake.workers.get(W)!.secrets.has('WEBHOOK_SECRET')).toBe(false)
    const agent = only(w.fake.agents)
    w.declarations = [lead({ scopes: ['contacts:read', 'events:read', 'interactions:read'] })]
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([
      `agents update ${agent.id}`,
      `deploy ${W}`,
      'webhooks create',
      `secret put WEBHOOK_SECRET ${W}`,
    ])
    expectComplete(w)
  })

  it('a failure in the second automation keeps the first one whole', async () => {
    const w = makeAutomations([lead(), lead({ name: 'nurture' })])
    w.inject.fail = failWhen((c) => c.args[0] === 'deploy' && c.args.includes(workerOf('nurture')))
    expect(await deploy(w)).toBe(3)
    expect(w.err()).toContain('nurture: deploy the Worker failed')
    expect(w.state()['lead-followup'].webhook_id).toBeDefined()
    expect(w.state().nurture.webhook_id).toBeUndefined()
  })
})
