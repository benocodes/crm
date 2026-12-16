// [[DX992]] D10, [[DX1015]] D9, [[DX1054]] D10: `remove` finds the parts by the automation's name, stops the events first, takes the automation off the one shared Worker (an upload without it, its key secret, its Workflow) and disables and unmarks the agent last; each step treats "already gone" as done.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ABORT_LINE, PROCEED_PROMPT } from '../prompt.js'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import {
  type AutomationWorld,
  type Call,
  isWrite,
  lead,
  makeAutomations,
  SHARED,
  secretOf,
  workflowOf,
} from './test-kit.js'

afterEach(cleanup)

async function deployed(o: Parameters<typeof makeAutomations>[1] = {}) {
  const w = makeAutomations([lead(), lead({ name: 'nurture' })], o)
  expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
  const ids = w.ids('lead-followup')
  w.reset()
  return { w, ids }
}
const remove = (w: AutomationWorld, ...more: string[]) =>
  runAutomations(['remove', 'lead-followup', ...(more.length ? more : ['--yes'])], w.deps)
const expectGone = (w: AutomationWorld, ids: { agent_id: string; api_key_id: string; webhook_id: string }) => {
  expect(w.fake.webhooks.get(ids.webhook_id)!.deleted).toBe(true)
  expect(w.fake.keys.get(ids.api_key_id)!.revoked_at).not.toBeNull()
  const agent = w.fake.agents.get(ids.agent_id)!
  expect(agent.disabled_at).not.toBeNull()
  expect(agent.automation_name).toBeNull()
  expect([...w.fake.agents.values()].filter((a) => a.automation_name !== null).map((a) => a.automation_name)).toEqual([
    'nurture',
  ])
  expect(w.automationFiles()).toEqual([])
  // [[DX1054]] D10: its secret and Workflow are off the Worker, the other automation's are not.
  expect([...w.fake.workers.get(SHARED)!.secrets.keys()]).toEqual([secretOf('nurture')])
  expect([...w.fake.workflows]).toEqual([workflowOf('nurture')])
}

describe('remove', () => {
  it.each(['Bad_Name', '../x', 'lead followup', '1abc', 'a'.repeat(41)])(
    'a name outside the automation name rule (%s) is refused with exit 2 before any call',
    async (bad) => {
      const w = makeAutomations([lead()])
      w.reset()
      const never = () => {
        throw new Error('a call was made for a bad name')
      }
      w.deps.fetch = never as never
      w.deps.runVibase = never as never
      expect(await runAutomations(['remove', bad, '--yes'], w.deps)).toBe(2)
      expect(w.calls).toEqual([])
      expect(w.err()).toContain('is not an automation name')
    },
  )

  it("takes the automation off the shared Worker in D10's order and touches nothing of the other: subscription, key, upload without it, secret, Workflow, then the agent", async () => {
    const { w, ids } = await deployed()
    expect(await remove(w)).toBe(0)
    expect(w.writes()).toEqual([
      `webhooks delete ${ids.webhook_id}`,
      `api-keys revoke ${ids.api_key_id}`,
      `deploy ${SHARED}`,
      `secret delete ${secretOf('lead-followup')} ${SHARED}`,
      `workflows delete ${workflowOf('lead-followup')}`,
      `agents update ${ids.agent_id}`,
    ])
    // The one upload is built from the other automation's file only.
    expect(w.builds).toHaveLength(1)
    expect(w.builds[0]!.exclude).toEqual(['lead-followup'])
    const upload = w.fake.uploads.at(-1)!
    expect((upload.config!.workflows as { name: string }[]).map((x) => x.name)).toEqual([workflowOf('nurture')])
    const update = w.calls.find((c) => c.args[1] === 'update')!
    expect(JSON.parse(update.args[update.args.indexOf('--data') + 1]!)).toEqual({
      disabled: true,
      automation_name: null,
    })
    expect(w.calls.some((c) => c.args[0] === 'agents' && c.args[1] === 'delete')).toBe(false)
    expectGone(w, ids)
  })

  it('a failure after the key is revoked is exit 3, and running again finishes, taking what is gone as done', async () => {
    const { w, ids } = await deployed()
    w.inject.fail = (c: Call) =>
      c.args[0] === 'agents' && c.args[1] === 'update' ? { status: 1, stdout: '', stderr: 'no' } : undefined
    expect(await remove(w)).toBe(3)
    expect(w.err()).toContain('lead-followup: disable the agent failed')
    expect(w.err()).toContain('run vibase-server automations remove lead-followup again')
    expect(w.fake.agents.get(ids.agent_id)!.automation_name).toBe('lead-followup')
    w.inject.fail = undefined
    expect(await remove(w)).toBe(0)
    expectGone(w, ids)
  })

  it.each([
    ['deploy the Worker', (c: Call) => c.tool === 'wrangler' && c.args[0] === 'deploy'],
    ['delete its secret', (c: Call) => c.tool === 'wrangler' && c.args[0] === 'secret' && c.args[1] === 'delete'],
    ['delete its Workflow', (c: Call) => c.tool === 'wrangler' && c.args[0] === 'workflows' && c.args[1] === 'delete'],
    ['delete the subscription', (c: Call) => c.args[0] === 'webhooks' && c.args[1] === 'delete'],
    ['revoke the key', (c: Call) => c.args[0] === 'api-keys' && c.args[1] === 'revoke'],
    ['disable the agent', (c: Call) => c.args[0] === 'agents' && c.args[1] === 'update'],
  ])('a failure at "%s": the agent still carries its name, and running again finishes', async (step, match) => {
    const { w, ids } = await deployed()
    w.inject.fail = (c: Call) => (match(c) ? { status: 1, stdout: '', stderr: 'no' } : undefined)
    expect(await remove(w)).toBe(3)
    expect(w.err()).toContain(
      step === 'deploy the Worker' ? `${SHARED}: ${step} failed` : `lead-followup: ${step} failed`,
    )
    expect(w.fake.agents.get(ids.agent_id)!.automation_name).toBe('lead-followup')
    w.inject.fail = undefined
    expect(await remove(w)).toBe(0)
    expectGone(w, ids)
  })

  it('a rerun says "already gone" for what the first run deleted, and uploads and deletes nothing twice', async () => {
    const { w, ids } = await deployed()
    w.inject.fail = (c: Call) =>
      c.tool === 'wrangler' && c.args[0] === 'workflows' ? { status: 1, stdout: '', stderr: 'no' } : undefined
    expect(await remove(w)).toBe(3)
    w.inject.fail = undefined
    w.reset()
    expect(await remove(w)).toBe(0)
    expect(w.writes()).toEqual([`workflows delete ${workflowOf('lead-followup')}`, `agents update ${ids.agent_id}`])
    expect(w.out()).toContain(`secret ${secretOf('lead-followup')}: already gone`)
    expect(w.out()).toContain(`automations Worker ${SHARED}: no change`)
    expectGone(w, ids)
  })

  it('a Workflow that is already gone (read first, 1054.13) is done: no delete is called, and the agent step still runs', async () => {
    const { w, ids } = await deployed()
    w.fake.workflows.delete(workflowOf('lead-followup'))
    expect(await remove(w)).toBe(0)
    expect(w.writes()).not.toContain(`workflows delete ${workflowOf('lead-followup')}`)
    expect(w.out()).toContain(`Workflow ${workflowOf('lead-followup')}: already gone`)
    expect(w.fake.agents.get(ids.agent_id)!.automation_name).toBeNull()
  })

  it('a Workflow read that fails (not a 404) is a failed step, never "already gone"', async () => {
    const { w, ids } = await deployed()
    const real = w.deps.fetch
    w.deps.fetch = ((url: string, init?: RequestInit) =>
      String(url).includes('/workflows/') ? new Response('{}', { status: 500 }) : real(url, init)) as typeof fetch
    expect(await remove(w)).toBe(3)
    expect(w.fake.agents.get(ids.agent_id)!.automation_name).toBe('lead-followup')
  })

  it('a Worker that is not on the account is not an error: its secret is gone with it', async () => {
    const { w, ids } = await deployed()
    w.fake.workers.delete(SHARED)
    expect(await remove(w)).toBe(0)
    expect(w.writes().filter((x) => x.startsWith('secret'))).toEqual([])
    expect(w.fake.agents.get(ids.agent_id)!.automation_name).toBeNull()
  })

  it('a removed name is free: the next deploy of the file creates a new agent and leaves the old one disabled', async () => {
    const { w, ids } = await deployed()
    expect(await remove(w)).toBe(0)
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.ids('lead-followup').agent_id).not.toBe(ids.agent_id)
    expect(w.fake.agents.get(ids.agent_id)).toMatchObject({ automation_name: null })
    expect(w.fake.agents.get(ids.agent_id)!.disabled_at).not.toBeNull()
  })

  it('finishes when every part but the agent is already gone', async () => {
    const { w, ids } = await deployed()
    w.fake.webhooks.get(ids.webhook_id)!.deleted = true
    w.fake.keys.get(ids.api_key_id)!.revoked_at = '2026-12-11T10:00:00.000Z'
    expect(await remove(w)).toBe(0)
    expect(w.writes()).toEqual([
      `deploy ${SHARED}`,
      `secret delete ${secretOf('lead-followup')} ${SHARED}`,
      `workflows delete ${workflowOf('lead-followup')}`,
      `agents update ${ids.agent_id}`,
    ])
    expectGone(w, ids)
  })

  it('removes an automation that never got a key or a subscription', async () => {
    const { w, ids } = await deployed()
    w.fake.webhooks.get(ids.webhook_id)!.deleted = true
    w.fake.keys.get(ids.api_key_id)!.revoked_at = '2026-12-11T10:00:00.000Z'
    expect(await remove(w)).toBe(0)
    expect(w.writes()).toContain(`agents update ${ids.agent_id}`)
  })

  it('none of the parts exists: exit 2, "not deployed", nothing written', async () => {
    const { w } = await deployed()
    expect(await runAutomations(['remove', 'digest', '--yes'], w.deps)).toBe(2)
    expect(w.err()).toContain('digest is not deployed')
    expect(w.calls.filter(isWrite)).toEqual([])
  })

  it.each([
    ['vibase cannot be resolved', { vibaseMissing: true }, /reinstall/],
    ['the deploy key lacks a scope', { scopes: ['agents:read'] }, /agents:write/],
  ])('runs the preflight first: %s', async (_what, broken, says) => {
    const { w } = await deployed()
    Object.assign(w.fake, broken)
    expect(await remove(w)).toBe(2)
    expect(w.err()).toMatch(says)
    expect(w.calls.filter(isWrite)).toEqual([])
  })

  it('prints its plan; --dry-run and an answer of n change nothing', async () => {
    const { w, ids } = await deployed({ terminal: true, answers: ['n'] })
    expect(await remove(w, '--dry-run')).toBe(0)
    for (const s of [ids.webhook_id, ids.api_key_id, ids.agent_id]) expect(w.out()).toContain(s)
    // [[DX1054]] D10: the plan lists the Worker steps too, and a dry run writes none of them.
    expect(w.out()).toContain(`automations Worker ${SHARED}: upload`)
    expect(w.out()).toContain(`secret ${secretOf('lead-followup')}: delete`)
    expect(w.out()).toContain(`Workflow ${workflowOf('lead-followup')}: delete`)
    expect(w.calls.filter(isWrite)).toEqual([])
    expect(w.world.asked).toEqual([])
    w.reset()
    expect(await runAutomations(['remove', 'lead-followup'], w.deps)).toBe(0)
    expect(w.world.asked.map((a) => a.prompt)).toEqual([PROCEED_PROMPT])
    expect(w.out()).toContain(ABORT_LINE)
    expect(w.calls.filter(isWrite)).toEqual([])
  })

  it('says so when the automation file is still there', async () => {
    const { w } = await deployed()
    mkdirSync(join(w.world.folder, 'automations'), { recursive: true })
    writeFileSync(join(w.world.folder, 'automations', 'lead-followup.ts'), '')
    expect(await remove(w)).toBe(0)
    expect(w.out()).toContain('automations/lead-followup.ts is still there')
    expect(w.out()).toMatch(/next vibase-server automations deploy \(or redeploy, or upgrade\) deploys it again/)
  })
})
