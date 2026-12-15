// [[DX992]] D8, [[DX1015]] D4: the first deploy's order, and a run that stopped part way is resumed by running it again: everything is found by the automation's name, and no file is written.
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

/** One agent that carries the name, one live key and one subscription, and the Worker holds exactly their secrets. */
function expectComplete(w: AutomationWorld) {
  const agent = only(w.fake.agents)
  expect(agent.automation_name).toBe('lead-followup')
  const hook = only(w.fake.webhooks)
  const live = [...w.fake.keys.values()].filter((k) => k.revoked_at === null)
  expect(live).toHaveLength(1)
  expect(hook.agent_id).toBe(agent.id)
  expect(live[0]!.agent_id).toBe(agent.id)
  const secrets = w.fake.workers.get(W)!.secrets
  expect(secrets.get('VIBASE_API_KEY')).toBe(live[0]!.value)
  expect(secrets.get('WEBHOOK_SECRET')).toBe(hook.secret)
  expect(w.automationFiles()).toEqual([])
  expect(w.fake.foreign).toEqual([])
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
    expect(body(by('agents', 'create'))).toEqual({
      name: 'lead-followup',
      scopes: lead().scopes,
      automation_name: 'lead-followup',
    })
    expect(body(by('api-keys', 'create'))).toEqual({ agent_id: agent.id })
    expect(body(by('webhooks', 'create'))).toEqual({
      agent_id: agent.id,
      url: urlOf('lead-followup'),
      event_types: ['interaction.created'],
    })
    expect(w.fake.workers.get(W)!.vars).toEqual({
      VIBASE_URL: API_ORIGIN,
      VIBASE_AUTOMATION_DIGEST: 'digest-of-lead-followup',
    })
    const upload = w.calls.find((c) => c.args[0] === 'deploy')!
    expect(w.builds).toEqual([{ folderDir: w.world.folder, name: 'lead-followup', worker: W, vibaseUrl: API_ORIGIN }])
    expect(upload.args[upload.args.indexOf('-c') + 1]).toMatch(/lead-followup.*upload\.jsonc$/)
    expect(upload.args).toContain('--no-bundle')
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
    expect(w.err()).toContain('run vibase-server automations deploy again: it finds what it made by name')
    w.inject.fail = undefined
    expect(await deploy(w)).toBe(0)
    expectComplete(w)
  })

  it("1039: a deploy that stopped at the Worker's workers.dev route is repaired by the rerun, which enables it though the Worker is kept", async () => {
    const w = makeAutomations([lead()])
    w.fake.deployFailsAtSubdomain = true
    expect(await deploy(w)).toBe(3)
    expect(w.fake.workers.get(W)!.subdomain).toBe(false)
    w.reset()
    w.fake.subdomainNotYet = 2
    expect(await deploy(w)).toBe(0)
    expect(w.fake.workers.get(W)!.subdomain).toBe(true)
    expect(w.fake.subdomainPuts).toEqual([W, W, W])
    expect(w.writes().some((x) => x === `deploy ${W}`)).toBe(false)
    expectComplete(w)
  })

  it('1039: a run with the route on and the Worker kept makes no enabling call', async () => {
    const w = makeAutomations([lead()])
    expect(await deploy(w)).toBe(0)
    expect(await deploy(w)).toBe(0)
    expect(w.fake.subdomainPuts).toEqual([])
  })

  it('a key that was issued but never reached the Worker is revoked and replaced', async () => {
    const w = makeAutomations([lead()])
    w.inject.fail = failWhen(isPut('VIBASE_API_KEY'))
    expect(await deploy(w)).toBe(3)
    const lost = w.ids('lead-followup').api_key_id
    w.inject.fail = undefined
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([
      `api-keys revoke ${lost}`,
      'api-keys create',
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
    const hook = w.ids('lead-followup').webhook_id
    w.inject.fail = undefined
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([`webhooks rotate-secret ${hook}`, `secret put WEBHOOK_SECRET ${W}`])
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
    expect(w.writes()).toEqual([`agents update ${agent.id}`, 'webhooks create', `secret put WEBHOOK_SECRET ${W}`])
    expectComplete(w)
  })

  it('a failure in the second automation keeps the first one whole', async () => {
    const w = makeAutomations([lead(), lead({ name: 'nurture' })])
    w.inject.fail = failWhen((c) => c.args[0] === 'deploy' && c.args.includes(workerOf('nurture')))
    expect(await deploy(w)).toBe(3)
    expect(w.err()).toContain('nurture: deploy the Worker failed')
    expect(w.ids('lead-followup').webhook_id).not.toBe('')
    expect(w.ids('nurture').webhook_id).toBe('')
  })

  it('an unmarked agent with the same display name is left alone and a new, marked one is created beside it', async () => {
    const w = makeAutomations([lead()])
    w.fake.agents.set('00000000-0000-7000-8000-0000000000aa', {
      id: '00000000-0000-7000-8000-0000000000aa',
      name: 'lead-followup',
      scopes: [],
      disabled_at: null,
      automation_name: null,
    })
    const before = JSON.stringify(w.fake.agents.get('00000000-0000-7000-8000-0000000000aa'))
    expect(await deploy(w)).toBe(0)
    expect(w.fake.agents.size).toBe(2)
    expect(w.writes().filter((l) => l.startsWith('agents'))).toEqual(['agents create'])
    expect(JSON.stringify(w.fake.agents.get('00000000-0000-7000-8000-0000000000aa'))).toBe(before)
    expect(w.ids('lead-followup').agent_id).not.toBe('00000000-0000-7000-8000-0000000000aa')
  })

  it('writes no file under automations/: the folder listing is the same before and after', async () => {
    const w = makeAutomations([lead()])
    const before = w.automationFiles()
    expect(await deploy(w)).toBe(0)
    expect(w.automationFiles()).toEqual(before)
  })
})
