// [[DX992]] D7: the automation file is the truth for the agent's name, its whole scope list and the subscription's types and URL: each difference
// is one update and nothing else (the Worker is uploaded only when its build changed, [[DX1016]] D7; the subscription's address is `automation:<name>`, [[DX1052]] D8).
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { type AutomationWorld, lead, makeAutomations, urlOf } from './test-kit.js'

afterEach(cleanup)

async function deployed(): Promise<AutomationWorld> {
  const w = makeAutomations([lead()])
  expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
  w.reset()
  return w
}
const bodyOf = (w: AutomationWorld, resource: string) => {
  const c = w.calls.find((x) => x.args[0] === resource && x.args[1] === 'update')!
  return JSON.parse(c.args[c.args.indexOf('--data') + 1]!)
}
const ids = (w: AutomationWorld) => w.ids('lead-followup')

interface Case {
  name: string
  change: (w: AutomationWorld) => void
  resource: 'agents' | 'webhooks'
  body: Record<string, unknown>
}
const CASES: Case[] = [
  {
    name: 'an agent renamed in Vibase',
    change: (w) => {
      w.fake.agents.get(ids(w).agent_id)!.name = 'Lead bot'
    },
    resource: 'agents',
    body: { name: 'lead-followup' },
  },
  {
    name: 'a narrowed scope list',
    change: (w) => {
      w.declarations = [lead({ scopes: ['contacts:read', 'events:read', 'interactions:read'] })]
    },
    resource: 'agents',
    body: { scopes: ['contacts:read', 'events:read', 'interactions:read'] },
  },
  {
    name: 'a widened scope list',
    change: (w) => {
      w.declarations = [lead({ scopes: [...lead().scopes, 'tasks:write'] })]
    },
    resource: 'agents',
    body: { scopes: ['contacts:read', 'events:read', 'interactions:read', 'messages:write', 'tasks:write'] },
  },
  {
    name: 'a changed type list',
    change: (w) => {
      w.declarations = [lead({ on: ['interaction.updated', 'contact.created'] })]
    },
    resource: 'webhooks',
    body: { event_types: ['interaction.updated', 'contact.created'] },
  },
  {
    name: 'an https subscription (from before the shared Worker) moved to its automation: address',
    change: (w) => {
      w.fake.webhooks.get(ids(w).webhook_id)!.url = 'https://vb-auto-lead-followup-demo.acme.workers.dev/'
    },
    resource: 'webhooks',
    body: { url: urlOf('lead-followup') },
  },
]

describe('reconcile', () => {
  it.each(CASES)('$name is one update and nothing else', async ({ change, resource, body }) => {
    const w = await deployed()
    change(w)
    const id = resource === 'agents' ? ids(w).agent_id : ids(w).webhook_id
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.writes().filter((l) => !l.startsWith('deploy '))).toEqual([`${resource} update ${id}`])
    expect(w.writes().filter((l) => l.startsWith('deploy '))).toEqual([])
    expect(bodyOf(w, resource)).toEqual(body)
    w.reset()
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.writes()).toEqual([])
  })

  it('moves an https subscription to automation:<name>, and leaves a matching one alone', async () => {
    const w = await deployed()
    const hook = w.fake.webhooks.get(ids(w).webhook_id)!
    expect(hook.url).toBe('automation:lead-followup')
    hook.url = 'https://vb-auto-lead-followup-demo.acme.workers.dev/'
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(hook.url).toBe(urlOf('lead-followup'))
    w.reset()
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.writes()).toEqual([])
  })

  it('the same scopes and types in another order or twice are no change', async () => {
    const w = await deployed()
    w.declarations = [
      lead({ scopes: ['messages:write', 'contacts:read', 'events:read', 'interactions:read', 'contacts:read'] }),
    ]
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.writes()).toEqual([])
  })

  it('widens the agent before the subscription asks for the new type', async () => {
    const w = await deployed()
    w.declarations = [lead({ scopes: [...lead().scopes, 'tasks:read'], on: ['task.created'] })]
    const { agent_id, webhook_id } = ids(w)
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.writes()).toEqual([`agents update ${agent_id}`, `webhooks update ${webhook_id}`])
  })
})
