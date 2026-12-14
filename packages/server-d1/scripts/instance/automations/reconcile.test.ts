// [[DX992]] D7: the automation file is the truth for the agent's name, its whole scope list and the subscription's types and URL: each difference
// is one update and nothing else (the Worker is uploaded on every deploy).
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { type AutomationWorld, lead, makeAutomations, urlOf, workerOf } from './test-kit.js'

afterEach(cleanup)

const W = workerOf('lead-followup')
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
    name: 'a changed URL (the account renamed its workers.dev subdomain)',
    change: (w) => {
      w.fake.subdomain = 'newco'
    },
    resource: 'webhooks',
    body: { url: `https://${W}.newco.workers.dev/` },
  },
]

describe('reconcile', () => {
  it.each(CASES)('$name is one update and nothing else', async ({ change, resource, body }) => {
    const w = await deployed()
    change(w)
    const id = resource === 'agents' ? ids(w).agent_id : ids(w).webhook_id
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.writes().filter((l) => !l.startsWith('deploy '))).toEqual([`${resource} update ${id}`])
    expect(w.writes().filter((l) => l.startsWith('deploy '))).toEqual([`deploy ${W}`])
    expect(bodyOf(w, resource)).toEqual(body)
    w.reset()
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.writes()).toEqual([`deploy ${W}`])
  })

  it('moves the subscription to the new URL', async () => {
    const w = await deployed()
    w.fake.subdomain = 'newco'
    await runAutomations(['deploy', '--yes'], w.deps)
    const hook = w.fake.webhooks.get(ids(w).webhook_id)!
    expect(hook.url).toBe(`https://${W}.newco.workers.dev/`)
    expect(urlOf('lead-followup')).not.toBe(hook.url)
  })

  it('the same scopes and types in another order or twice are no change', async () => {
    const w = await deployed()
    w.declarations = [
      lead({ scopes: ['messages:write', 'contacts:read', 'events:read', 'interactions:read', 'contacts:read'] }),
    ]
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.writes()).toEqual([`deploy ${W}`])
  })

  it('widens the agent before the subscription asks for the new type', async () => {
    const w = await deployed()
    w.declarations = [lead({ scopes: [...lead().scopes, 'tasks:read'], on: ['task.created'] })]
    const { agent_id, webhook_id } = ids(w)
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.writes()).toEqual([`agents update ${agent_id}`, `deploy ${W}`, `webhooks update ${webhook_id}`])
  })
})
