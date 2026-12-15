// [[DX1015]] D8, [[DX1052]] 1052.3: an agent that carries an automation name no file has is an orphan: every plan lists it, and only --prune removes it (its Vibase half), after every create and update.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { type AutomationWorld, type Call, isWrite, lead, makeAutomations, secretOf } from './test-kit.js'

afterEach(cleanup)

const nurture = lead({ name: 'nurture' })
const digest = lead({ name: 'digest', on: ['task.created'], scopes: ['events:read', 'tasks:read'] })
const run = (w: AutomationWorld, ...argv: string[]) => runAutomations(['deploy', ...argv], w.deps)

/** `nurture` and `digest` deployed, then `welcome` replaces `nurture` (a rename) and `digest` gains a type. */
async function renamed(o: Parameters<typeof makeAutomations>[1] = {}) {
  const w = makeAutomations([nurture, digest], o)
  expect(await run(w, '--yes')).toBe(0)
  const old = w.ids('nurture')
  w.declarations = [
    lead({ name: 'welcome' }),
    { ...digest, scopes: [...digest.scopes, 'interactions:read'], on: ['task.created', 'interaction.created'] },
  ]
  w.reset()
  return { w, old }
}
/** The removal writes of `nurture`, in the order the fake saw them. */
const removalOf = (w: AutomationWorld, old: { agent_id: string; api_key_id: string; webhook_id: string }) =>
  w
    .writes()
    .filter(
      (l) =>
        l.includes(old.agent_id) ||
        l.includes(old.api_key_id) ||
        l.includes(old.webhook_id) ||
        l.includes(secretOf('nurture')),
    )

describe('orphans are listed in every plan and acted on only with --prune', () => {
  it('--dry-run lists the orphan with its id and what pruning would do, and calls nothing against it', async () => {
    const { w, old } = await renamed()
    expect(await run(w, '--dry-run')).toBe(0)
    expect(w.out()).toContain(
      `orphans:\n  nurture: agent ${old.agent_id}, no automation file: left as it is (add --prune to remove it)`,
    )
    expect(w.calls.filter(isWrite)).toEqual([])
    w.reset()
    expect(await run(w, '--dry-run', '--prune')).toBe(0)
    expect(w.out()).toMatch(
      /nurture: agent \S+, no automation file: remove \(its subscriptions and keys go; the agent is disabled/,
    )
    expect(w.calls.filter(isWrite)).toEqual([])
  })

  it('without --prune nothing is called against the orphan, --yes included', async () => {
    const { w, old } = await renamed()
    expect(await run(w, '--yes')).toBe(0)
    expect(removalOf(w, old)).toEqual([])
    expect(w.fake.agents.get(old.agent_id)).toMatchObject({ automation_name: 'nurture', disabled_at: null })
    expect(w.out()).toContain('orphans:')
  })

  it('a rename is an add and an orphan: the new name is created, the old one stays until it is pruned', async () => {
    const { w, old } = await renamed()
    expect(await run(w, '--yes')).toBe(0)
    expect(w.ids('welcome').agent_id).not.toBe(old.agent_id)
    expect(w.fake.agents.get(old.agent_id)!.automation_name).toBe('nurture')
  })

  it('--prune removes the orphan, as remove does, and frees its name', async () => {
    const { w, old } = await renamed()
    expect(await run(w, '--yes', '--prune')).toBe(0)
    expect(removalOf(w, old)).toEqual([
      `webhooks delete ${old.webhook_id}`,
      `api-keys revoke ${old.api_key_id}`,
      `agents update ${old.agent_id}`,
    ])
    expect(w.fake.agents.get(old.agent_id)).toMatchObject({ automation_name: null })
    expect(w.fake.agents.get(old.agent_id)!.disabled_at).not.toBeNull()
    // 1052.3: no Worker, Workflow or secret step is taken until DX1054.
    expect(
      w.calls.filter((c) => c.tool === 'wrangler' && (c.args[0] === 'delete' || c.args[0] === 'workflows')),
    ).toEqual([])
    // The removal never touches a file.
    expect(w.automationFiles()).toEqual([])
  })

  it('--prune runs the removal after every create and update of the run', async () => {
    const { w, old } = await renamed()
    expect(await run(w, '--yes', '--prune')).toBe(0)
    const writes = w.writes()
    const firstRemoval = writes.findIndex((l) => l === `webhooks delete ${old.webhook_id}`)
    const lastApply = Math.max(
      writes.lastIndexOf(`secret put ${secretOf('welcome')} vb-automations-demo`),
      writes.findIndex((l) => l.startsWith('webhooks update')),
    )
    expect(lastApply).toBeGreaterThan(-1)
    expect(firstRemoval).toBeGreaterThan(lastApply)
  })

  it('a failing create leaves nothing removed (the removal comes last)', async () => {
    const { w, old } = await renamed()
    w.inject.fail = (c: Call) =>
      c.args[0] === 'agents' && c.args[1] === 'create' ? { status: 1, stdout: '', stderr: 'no' } : undefined
    expect(await run(w, '--yes', '--prune')).toBe(3)
    expect(w.err()).toContain('run vibase-server automations deploy --prune again')
    expect(removalOf(w, old)).toEqual([])
    expect(w.fake.agents.get(old.agent_id)!.automation_name).toBe('nurture')
  })

  it('a disabled orphan is still an orphan, listed as disabled and pruned', async () => {
    const { w, old } = await renamed()
    w.fake.agents.get(old.agent_id)!.disabled_at = '2026-12-11T10:00:00.000Z'
    expect(await run(w, '--dry-run')).toBe(0)
    expect(w.out()).toContain(`nurture: agent ${old.agent_id} (disabled), no automation file`)
    expect(await run(w, '--yes', '--prune')).toBe(0)
    expect(w.fake.agents.get(old.agent_id)!.automation_name).toBeNull()
  })

  it('deploy <name> is refused as usage before any call, --prune or not (the folder is one build)', async () => {
    const { w } = await renamed()
    expect(await run(w, 'digest', '--prune', '--yes')).toBe(2)
    expect(await run(w, 'digest', '--yes')).toBe(2)
    expect(w.err()).toMatch(/takes no name/)
    expect(w.calls).toEqual([])
  })

  it('with no automation files the orphans are listed, and pruned with the flag', async () => {
    const w = makeAutomations([nurture, digest])
    expect(await run(w, '--yes')).toBe(0)
    w.declarations = []
    w.reset()
    // [[AGT1045]] D9: no automation file and no --prune reads no agent: no key is minted, so no orphan is listed either. The one Worker is still put, now empty ([[DX1052]] 1052.5).
    expect(await run(w, '--yes')).toBe(0)
    expect(w.keyLog).toEqual([])
    expect(w.calls.filter((c) => c.tool === 'vibase')).toEqual([])
    expect(w.writes()).toEqual([`deploy vb-automations-demo`])
    w.reset()
    expect(await run(w, '--yes')).toBe(0)
    expect(w.out()).toContain('no automations to deploy')
    expect(w.calls).toEqual([])
    w.reset()
    expect(await run(w, '--yes', '--prune', '--dry-run')).toBe(0)
    expect(w.out()).toMatch(/orphans:\n {2}(nurture|digest): agent/)
    expect(w.calls.filter(isWrite)).toEqual([])
    w.reset()
    expect(await run(w, '--yes', '--prune')).toBe(0)
    expect([...w.fake.agents.values()].map((a) => a.automation_name)).toEqual([null, null])
  })
})

describe('with no agent carrying a marker', () => {
  it.each([[[]], [['--prune']]])('there are no orphans and no removal call (%j)', async (flags) => {
    const w = makeAutomations([digest])
    // An unmarked agent, even one named like a file, is never an orphan.
    w.fake.agents.set('00000000-0000-7000-8000-0000000000aa', {
      id: '00000000-0000-7000-8000-0000000000aa',
      name: 'old-bot',
      scopes: [],
      disabled_at: null,
      automation_name: null,
    })
    expect(await run(w, '--yes', ...flags)).toBe(0)
    expect(w.out()).not.toContain('orphans')
    expect(w.fake.agents.get('00000000-0000-7000-8000-0000000000aa')).toMatchObject({
      name: 'old-bot',
      disabled_at: null,
    })
    expect(
      w
        .writes()
        .filter((l) => l.startsWith('workflows delete') || l.startsWith('delete ') || l.startsWith('api-keys revoke')),
    ).toEqual([])
  })

  it('--prune with no files and no orphans puts the empty Worker once, then says there is nothing to deploy and asks nothing', async () => {
    const w = makeAutomations([], { terminal: true, answers: ['y'] })
    expect(await run(w, '--prune')).toBe(0)
    expect(w.out()).toContain('automations Worker vb-automations-demo: upload (new)')
    expect(w.world.asked).toHaveLength(1)
    w.reset()
    expect(await run(w, '--prune')).toBe(0)
    expect(w.out()).toContain('no automations to deploy')
    expect(w.world.asked).toEqual([])
  })
})
