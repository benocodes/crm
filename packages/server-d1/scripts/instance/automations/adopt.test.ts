// [[DX992]] D5: a lost state file. `--adopt <agent-id>` takes the agent over, with its subscription of the Worker's URL, and issues a new key.
import { rmSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { type AutomationWorld, isWrite, lead, makeAutomations, urlOf, workerOf } from './test-kit.js'

afterEach(cleanup)

const W = workerOf('lead-followup')
const OTHER = '01900000-0000-7000-8000-0000000000b1'

/** A deployed automation whose state file was never committed, with a second live key and a second subscription elsewhere. */
async function lost() {
  const w = makeAutomations([lead()])
  expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
  const ids = w.state()['lead-followup'] as { agent_id: string; api_key_id: string; webhook_id: string }
  rmSync(w.statePath)
  w.fake.keys.set('01900000-0000-7000-8000-0000000000c1', {
    id: '01900000-0000-7000-8000-0000000000c1',
    agent_id: ids.agent_id,
    value: 'vbk_hand_made',
    revoked_at: null,
  })
  w.fake.keys.set('01900000-0000-7000-8000-0000000000c2', {
    id: '01900000-0000-7000-8000-0000000000c2',
    agent_id: ids.agent_id,
    value: 'vbk_revoked',
    revoked_at: '2026-01-01T00:00:00.000Z',
  })
  w.fake.webhooks.set('01900000-0000-7000-8000-0000000000d1', {
    id: '01900000-0000-7000-8000-0000000000d1',
    agent_id: ids.agent_id,
    url: 'https://elsewhere.invalid/',
    event_types: ['interaction.created'],
    status: 'active',
    secret: 'whsec_elsewhere',
    deleted: false,
  })
  w.reset()
  return { w, ids }
}
const adopt = (w: AutomationWorld, id: string, mode = '--yes') =>
  runAutomations(['deploy', 'lead-followup', '--adopt', id, mode], w.deps)

describe('--adopt', () => {
  it('reuses the agent and the subscription of the Worker URL, issues a new key and counts the old ones', async () => {
    const { w, ids } = await lost()
    expect(await adopt(w, ids.agent_id, '--dry-run')).toBe(0)
    expect(w.out()).toContain(`agent: adopt ${ids.agent_id}`)
    expect(w.out()).toContain('key: issue (2 old keys of this agent are left as they are)')
    expect(w.out()).toContain(`subscription: keep ${ids.webhook_id}`)
    expect(w.calls.filter(isWrite)).toEqual([])
    w.reset()
    expect(await adopt(w, ids.agent_id)).toBe(0)
    expect(w.writes()).toEqual([
      `secret delete VIBASE_API_KEY ${W}`,
      'api-keys create',
      `deploy ${W}`,
      `secret put VIBASE_API_KEY ${W}`,
      `secret delete WEBHOOK_SECRET ${W}`,
      `webhooks rotate-secret ${ids.webhook_id}`,
      `secret put WEBHOOK_SECRET ${W}`,
    ])
    const entry = w.state()['lead-followup']
    expect(entry).toMatchObject({ agent_id: ids.agent_id, webhook_id: ids.webhook_id, url: urlOf('lead-followup') })
    expect(entry.api_key_id).not.toBe(ids.api_key_id)
    expect(w.fake.keys.get(ids.api_key_id)!.revoked_at).toBeNull()
    expect(w.fake.workers.get(W)!.secrets.get('VIBASE_API_KEY')).toBe(w.fake.keys.get(entry.api_key_id)!.value)
    expect(w.fake.workers.get(W)!.secrets.get('WEBHOOK_SECRET')).toBe(w.fake.webhooks.get(ids.webhook_id)!.secret)
    expect(w.fake.agents.size).toBe(1)
  })

  it('creates a subscription when the agent has none at the Worker URL', async () => {
    const { w, ids } = await lost()
    w.fake.webhooks.get(ids.webhook_id)!.deleted = true
    expect(await adopt(w, ids.agent_id)).toBe(0)
    expect(w.writes()).toContain('webhooks create')
    expect(w.writes().some((l) => l.startsWith('webhooks rotate-secret'))).toBe(false)
    expect(w.state()['lead-followup'].webhook_id).not.toBe('01900000-0000-7000-8000-0000000000d1')
  })

  it('may be repeated after a run that stopped', async () => {
    const { w, ids } = await lost()
    w.inject.fail = (c) => (c.args[0] === 'deploy' ? { status: 1, stdout: '', stderr: 'no' } : undefined)
    expect(await adopt(w, ids.agent_id)).toBe(3)
    w.inject.fail = undefined
    expect(await adopt(w, ids.agent_id)).toBe(0)
  })

  it.each([
    [
      'an agent of another name',
      (w: AutomationWorld) => w.fake.agents.set(OTHER, { id: OTHER, name: 'nurture', scopes: [], disabled_at: null }),
      OTHER,
      /is named nurture, not lead-followup/,
    ],
    ['an agent that does not exist', () => {}, OTHER, /no agent 01900000-0000-7000-8000-0000000000b1/],
  ])('refuses %s (exit 2, nothing written)', async (_what, arrange, id, says) => {
    const { w } = await lost()
    arrange(w)
    expect(await adopt(w, id)).toBe(2)
    expect(w.err()).toMatch(says)
    expect(w.calls.filter(isWrite)).toEqual([])
    expect(w.stateText()).toBeNull()
  })

  it('needs exactly one automation named', async () => {
    const { w, ids } = await lost()
    expect(await runAutomations(['deploy', '--adopt', ids.agent_id, '--yes'], w.deps)).toBe(2)
    expect(w.err()).toContain('--adopt needs exactly one automation')
    expect(w.calls.filter(isWrite)).toEqual([])
  })

  it('is refused when the entry already names another agent', async () => {
    const w = makeAutomations([lead()])
    await runAutomations(['deploy', '--yes'], w.deps)
    w.fake.agents.set(OTHER, { id: OTHER, name: 'lead-followup', scopes: [], disabled_at: null })
    w.reset()
    expect(await adopt(w, OTHER)).toBe(2)
    expect(w.err()).toContain('already records agent')
    expect(w.calls.filter(isWrite)).toEqual([])
  })
})
