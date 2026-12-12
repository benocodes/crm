// [[DX992]] D10: `remove` stops the events first and kills the credential before the code that holds it; each step treats "already gone" as done.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ABORT_LINE, PROCEED_PROMPT } from '../prompt.js'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { type AutomationWorld, type Call, isWrite, lead, makeAutomations, workerOf } from './test-kit.js'

afterEach(cleanup)

const W = workerOf('lead-followup')
async function deployed(o: Parameters<typeof makeAutomations>[1] = {}) {
  const w = makeAutomations([lead(), lead({ name: 'nurture' })], o)
  expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
  const ids = w.state()['lead-followup'] as { agent_id: string; api_key_id: string; webhook_id: string }
  w.reset()
  return { w, ids }
}
const remove = (w: AutomationWorld, ...more: string[]) =>
  runAutomations(['remove', 'lead-followup', ...(more.length ? more : ['--yes'])], w.deps)
const expectGone = (w: AutomationWorld, ids: { agent_id: string; api_key_id: string; webhook_id: string }) => {
  expect(w.fake.webhooks.get(ids.webhook_id)!.deleted).toBe(true)
  expect(w.fake.keys.get(ids.api_key_id)!.revoked_at).not.toBeNull()
  expect(w.fake.agents.get(ids.agent_id)!.disabled_at).not.toBeNull()
  expect(w.fake.workflows.has(W)).toBe(false)
  expect(w.fake.workers.has(W)).toBe(false)
  expect(Object.keys(w.state())).toEqual(['nurture'])
}

describe('remove', () => {
  it('deletes the subscription, revokes the key, disables the agent, deletes the Workflow and the Worker, then the entry', async () => {
    const { w, ids } = await deployed()
    expect(await remove(w)).toBe(0)
    expect(w.writes()).toEqual([
      `webhooks delete ${ids.webhook_id}`,
      `api-keys revoke ${ids.api_key_id}`,
      `agents update ${ids.agent_id}`,
      `workflows delete ${W}`,
      `delete ${W}`,
    ])
    const update = w.calls.find((c) => c.args[1] === 'update')!
    expect(JSON.parse(update.args[update.args.indexOf('--data') + 1]!)).toEqual({ disabled: true })
    expect(w.calls.some((c) => c.args[0] === 'agents' && c.args[1] === 'delete')).toBe(false)
    expectGone(w, ids)
    expect(w.fake.workers.has(workerOf('nurture'))).toBe(true)
  })

  it('a failure after the key is revoked is exit 3, and running again finishes, taking what is gone as done', async () => {
    const { w, ids } = await deployed()
    w.inject.fail = (c: Call) =>
      c.args[0] === 'agents' && c.args[1] === 'update' ? { status: 1, stdout: '', stderr: 'no' } : undefined
    expect(await remove(w)).toBe(3)
    expect(w.err()).toContain('lead-followup: disable the agent failed')
    expect(w.err()).toContain('run vibase-server automations remove lead-followup again')
    expect(w.state()['lead-followup']).toMatchObject(ids)
    w.inject.fail = undefined
    expect(await remove(w)).toBe(0)
    expectGone(w, ids)
  })

  it.each([
    ['the Workflow is deleted', (c: Call) => c.args[0] === 'workflows', 'delete the Workflow'],
    ['the Worker is deleted', (c: Call) => c.tool === 'wrangler' && c.args[0] === 'delete', 'delete the Worker'],
  ])('a failure when %s names the step, and running again finishes', async (_what, match, step) => {
    const { w, ids } = await deployed()
    w.inject.fail = (c: Call) => (match(c) ? { status: 1, stdout: '', stderr: 'no' } : undefined)
    expect(await remove(w)).toBe(3)
    expect(w.err()).toContain(step)
    w.inject.fail = undefined
    expect(await remove(w)).toBe(0)
    expectGone(w, ids)
  })

  // [[DX992]] D10 amended: a delete that exits non-zero is asked about again; gone means done, with wrangler's own error as a note.
  it.each([
    ['Workflow', (c: Call) => c.args[0] === 'workflows', (w: AutomationWorld) => w.fake.workflows.delete(W)],
    [
      'Worker',
      (c: Call) => c.tool === 'wrangler' && c.args[0] === 'delete',
      (w: AutomationWorld) => w.fake.workers.delete(W),
    ],
  ])(
    "a failed %s delete that left nothing behind is done: exit 0, the entry dropped, wrangler's error a note",
    async (_what, match, vanish) => {
      const { w, ids } = await deployed()
      w.inject.fail = (c: Call) => {
        if (!match(c)) return undefined
        vanish(w)
        return { status: 1, stdout: '', stderr: 'wrangler said something odd' }
      }
      expect(await remove(w)).toBe(0)
      expect(w.out()).toMatch(/note: wrangler .* failed \(exit 1\): wrangler said something odd/)
      expectGone(w, ids)
    },
  )

  it.each([
    ['Workflow', (c: Call) => c.args[0] === 'workflows', 'delete the Workflow'],
    ['Worker', (c: Call) => c.tool === 'wrangler' && c.args[0] === 'delete', 'delete the Worker'],
  ])('a failed %s delete that left it is exit 3 and keeps the entry', async (_what, match, step) => {
    const { w, ids } = await deployed()
    w.inject.fail = (c: Call) => (match(c) ? { status: 1, stdout: '', stderr: 'still there' } : undefined)
    expect(await remove(w)).toBe(3)
    expect(w.err()).toContain(step)
    expect(w.state()['lead-followup']).toMatchObject(ids)
  })

  it('finishes when every record is already gone', async () => {
    const { w, ids } = await deployed()
    w.fake.webhooks.get(ids.webhook_id)!.deleted = true
    w.fake.keys.delete(ids.api_key_id)
    w.fake.agents.delete(ids.agent_id)
    w.fake.workflows.delete(W)
    w.fake.workers.delete(W)
    expect(await remove(w)).toBe(0)
    expect(w.calls.filter((c) => c.tool === 'wrangler' && isWrite(c))).toEqual([])
    expect(Object.keys(w.state())).toEqual(['nurture'])
  })

  it('removes an entry that never got a key or a subscription', async () => {
    const { w, ids } = await deployed()
    w.writeState({ ...w.state(), 'lead-followup': { agent_id: ids.agent_id, worker: W, url: 'u' } })
    expect(await remove(w)).toBe(0)
    expect(w.writes()).toEqual([`agents update ${ids.agent_id}`, `workflows delete ${W}`, `delete ${W}`])
  })

  it('refuses a name with no entry (exit 2, nothing written)', async () => {
    const { w } = await deployed()
    expect(await runAutomations(['remove', 'digest', '--yes'], w.deps)).toBe(2)
    expect(w.err()).toContain('digest is not deployed')
    expect(w.calls.filter(isWrite)).toEqual([])
  })

  it.each([
    ['vibase is missing', { vibaseMissing: true }, /npm i -g @vibase\/cli/],
    ['the login lacks a scope', { scopes: ['agents:read'] }, /agents:write/],
  ])('runs the preflight first: %s', async (_what, broken, says) => {
    const { w } = await deployed()
    Object.assign(w.fake, broken)
    expect(await remove(w)).toBe(2)
    expect(w.err()).toMatch(says)
    expect(w.calls.filter(isWrite)).toEqual([])
  })

  it('prints its plan; --dry-run and an answer of n change nothing', async () => {
    const { w, ids } = await deployed({ terminal: true, answers: ['n'] })
    const before = w.stateText()
    expect(await remove(w, '--dry-run')).toBe(0)
    for (const s of [ids.webhook_id, ids.api_key_id, ids.agent_id, W]) expect(w.out()).toContain(s)
    expect(w.world.asked).toEqual([])
    w.reset()
    expect(await runAutomations(['remove', 'lead-followup'], w.deps)).toBe(0)
    expect(w.world.asked.map((a) => a.prompt)).toEqual([PROCEED_PROMPT])
    expect(w.out()).toContain(ABORT_LINE)
    expect(w.calls.filter(isWrite)).toEqual([])
    expect(w.stateText()).toBe(before)
  })

  it('says so when the automation file is still there', async () => {
    const { w } = await deployed()
    mkdirSync(join(w.world.folder, 'automations'), { recursive: true })
    writeFileSync(join(w.world.folder, 'automations', 'lead-followup.ts'), '')
    expect(await remove(w)).toBe(0)
    expect(w.out()).toContain('automations/lead-followup.ts is still there')
  })
})
