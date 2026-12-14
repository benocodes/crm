// [[DX1016]] group 3 ([[DX1015]] D6, [[DX1016]] 1016.2): an automation with nothing to do prints exactly `<name>: no change`; every single difference prints its full block; a run with nothing to do asks nothing and writes nothing.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { type AutomationWorld, lead, makeAutomations, workerOf } from './test-kit.js'

afterEach(cleanup)

const W = workerOf('lead-followup')
const run = (w: AutomationWorld, ...argv: string[]) => runAutomations(['deploy', ...argv], w.deps)

/** The folder deployed once and then read again: the lines of a dry run. */
async function deployed(over: ReturnType<typeof makeAutomations> | null = null) {
  const w = over ?? makeAutomations([lead()])
  expect(await run(w, '--yes')).toBe(0)
  w.reset()
  return w
}
async function dryLines(w: AutomationWorld): Promise<string[]> {
  w.reset()
  expect(await run(w, '--dry-run')).toBe(0)
  return w.out().split('\n')
}

describe('the no change line', () => {
  it('prints exactly `<name>: no change` and no block when every part is as the folder says', async () => {
    const w = await deployed()
    const lines = await dryLines(w)
    expect(lines).toContain('lead-followup: no change')
    expect(lines.filter((l) => l.startsWith('  agent:'))).toEqual([])
    expect(lines.filter((l) => l.startsWith('  worker:'))).toEqual([])
  })

  const parts: [string, (w: AutomationWorld) => void | Promise<void>][] = [
    ['the build digest', (w) => void (w.digests['lead-followup'] = 'digest-two')],
    ['the agent scopes', (w) => void (w.declarations = [lead({ scopes: [...lead().scopes, 'tasks:read'] })])],
    ['the key (the Worker lost its secret)', (w) => void w.fake.workers.get(W)!.secrets.delete('VIBASE_API_KEY')],
    [
      'the subscription event types',
      (w) => void (w.declarations = [lead({ on: ['interaction.created', 'interaction.updated'] })]),
    ],
    [
      'the subscription URL',
      (w) => {
        const hook = [...w.fake.webhooks.values()][0]!
        hook.url = 'https://elsewhere.invalid/'
      },
    ],
    ['the webhook secret (the Worker lost it)', (w) => void w.fake.workers.get(W)!.secrets.delete('WEBHOOK_SECRET')],
    [
      'the Worker itself (it is gone)',
      (w) => {
        w.fake.workers.delete(W)
      },
    ],
  ]
  it.each(parts)('a difference in %s prints the full block, not the line', async (_part, change) => {
    const w = await deployed()
    await change(w)
    const lines = await dryLines(w)
    expect(lines).not.toContain('lead-followup: no change')
    expect(lines).toContain('lead-followup')
    expect(lines.some((l) => l.startsWith('  agent:'))).toBe(true)
    expect(lines.some((l) => l.startsWith('  worker:'))).toBe(true)
    expect(lines.some((l) => l.startsWith('  subscription:'))).toBe(true)
  })

  it('with two automations, the one with nothing to do is one line and the other is a block', async () => {
    const w = makeAutomations([lead(), lead({ name: 'nurture' })])
    await deployed(w)
    w.declarations = [lead(), lead({ name: 'nurture', scopes: [...lead().scopes, 'tasks:read'] })]
    const lines = await dryLines(w)
    expect(lines).toContain('lead-followup: no change')
    expect(lines).toContain('nurture')
    expect(lines).not.toContain('nurture: no change')
  })

  it('a run where every automation is no change and nothing is pruned asks no question and writes nothing', async () => {
    const w = makeAutomations([lead()], { terminal: true, answers: ['y'] })
    await deployed(w)
    w.world.asked.length = 0
    expect(await run(w)).toBe(0)
    expect(w.world.asked).toEqual([])
    expect(w.writes()).toEqual([])
    expect(w.out()).toContain('lead-followup: no change')
    expect(w.out()).not.toContain('changed:')
  })

  it('a run with a change still asks its one question', async () => {
    const w = makeAutomations([lead()], { terminal: true, answers: ['y'] })
    await deployed(w)
    w.world.asked.length = 0
    w.digests['lead-followup'] = 'digest-two'
    expect(await run(w)).toBe(0)
    expect(w.world.asked).toHaveLength(1)
    expect(w.writes()).toEqual([`deploy ${W}`])
  })
})
