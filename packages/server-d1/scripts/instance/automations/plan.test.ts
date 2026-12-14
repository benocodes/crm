// [[DX992]] D6, [[DX1015]] D6: a plan per automation before any change, one question for all, `--dry-run` prints and stops, and afterwards only what changed.
import { afterEach, describe, expect, it } from 'vitest'
import { ABORT_LINE, PROCEED_PROMPT } from '../prompt.js'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { type AutomationWorld, isWrite, lead, makeAutomations, urlOf, workerOf } from './test-kit.js'

afterEach(cleanup)

const nurture = lead({ name: 'nurture', scopes: ['events:read', 'interactions:read', 'messages:write'] })
const digest = lead({ name: 'digest', on: ['task.created'], scopes: ['events:read', 'tasks:read'] })

/** `nurture` and `digest` deployed; then `welcome` is new, `nurture` loses a scope and gains a type, `digest` is as it was. */
async function threeAutomations(o: Parameters<typeof makeAutomations>[1] = {}): Promise<AutomationWorld> {
  const w = makeAutomations([nurture, digest], o)
  expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
  w.declarations = [
    lead({ name: 'welcome' }),
    { ...nurture, scopes: ['events:read', 'interactions:read'], on: ['interaction.created', 'interaction.updated'] },
    digest,
  ]
  w.reset()
  return w
}

/** The lines of each automation's block: from its name to the next unindented line. */
function blocks(out: string): Record<string, string> {
  const found: Record<string, string> = {}
  let current: string | null = null
  for (const line of out.split('\n')) {
    if (/^(welcome|nurture|digest)$/.test(line)) {
      current = line
      found[current] = ''
    } else if (current !== null && line.startsWith('  ')) found[current] += `${line}\n`
    else current = null
  }
  return found
}

describe('the plan', () => {
  it('--dry-run prints one block per automation with the D6 lines, writes nothing and asks nothing', async () => {
    const w = await threeAutomations({ terminal: true })
    const before = w.automationFiles()
    const nurtureAgent = w.ids('nurture').agent_id
    const nurtureHook = w.ids('nurture').webhook_id
    expect(await runAutomations(['deploy', '--dry-run'], w.deps)).toBe(0)
    const b = blocks(w.out())
    expect(Object.keys(b).sort()).toEqual(['nurture', 'welcome'])
    // [[DX1016]] D6: the automation with nothing to do is one line.
    expect(w.out().split('\n')).toContain('digest: no change')

    expect(b.welcome).toContain('agent: create welcome')
    expect(b.welcome).toContain(
      'scopes: contacts:read, events:read, interactions:read, messages:write (write includes request_approval)',
    )
    expect(b.welcome).toContain('key: issue')
    expect(b.welcome).toContain(`worker: deploy ${workerOf('welcome')} at ${urlOf('welcome')}`)
    expect(b.welcome).toContain('secrets: VIBASE_API_KEY put, WEBHOOK_SECRET put')
    expect(b.welcome).toContain('subscription: create for interaction.created')

    expect(b.nurture).toContain(`agent: update ${nurtureAgent}: -messages:write`)
    expect(b.nurture).toContain('scopes: events:read, interactions:read (write includes request_approval)')
    expect(b.nurture).toContain('key: keep')
    expect(b.nurture).toContain('secrets: VIBASE_API_KEY keep, WEBHOOK_SECRET keep')
    expect(b.nurture).toContain(`subscription: update ${nurtureHook}: +interaction.updated`)

    expect(b.nurture).toContain(`worker: keep ${workerOf('nurture')} (it runs this build)`)

    expect(w.out()).toContain('dry run: nothing was changed')
    expect(w.calls.filter(isWrite)).toEqual([])
    expect(w.automationFiles()).toEqual(before)
    expect(w.world.asked).toEqual([])
    expect(w.out()).not.toContain('deployed.json')
  })

  it('asks once for all of them, and n writes nothing and exits 0', async () => {
    const w = await threeAutomations({ terminal: true, answers: ['n'] })
    expect(await runAutomations(['deploy'], w.deps)).toBe(0)
    expect(w.world.asked.map((a) => a.prompt)).toEqual([PROCEED_PROMPT])
    expect(w.out()).toContain(ABORT_LINE)
    expect(w.calls.filter(isWrite)).toEqual([])
  })

  it('y runs it all after one question, and the summary lists only what changed', async () => {
    const w = await threeAutomations({ terminal: true, answers: ['y'] })
    expect(await runAutomations(['deploy'], w.deps)).toBe(0)
    expect(w.world.asked.map((a) => a.prompt)).toEqual([PROCEED_PROMPT])
    const summary = w.out().split('\nchanged:\n')[1]!
    const lines = summary.split('\n').filter((l) => l.startsWith('  '))
    expect(lines).toEqual([
      '  welcome: agent created, key issued, Worker created, VIBASE_API_KEY put, subscription created, WEBHOOK_SECRET put',
      '  nurture: agent updated (-messages:write), subscription updated (+interaction.updated)',
    ])
  })

  it('says so when a deploy changes nothing but the upload: a new build of the same file', async () => {
    const w = makeAutomations([digest])
    await runAutomations(['deploy', '--yes'], w.deps)
    w.reset()
    w.digests.digest = 'digest-two'
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.out()).toContain('changed:\n  digest: Worker uploaded')
    expect(w.out()).toContain('worker: deploy')
  })

  it('lists an agent that carries a name no file has as an orphan, and leaves it', async () => {
    const w = await threeAutomations()
    w.declarations = [digest]
    const nurtureAgent = w.ids('nurture').agent_id
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.out()).toMatch(
      new RegExp(`orphans:\\n  nurture: agent ${nurtureAgent}, no automation file: left as it is \\(add --prune`),
    )
    expect(w.fake.agents.get(nurtureAgent)!.automation_name).toBe('nurture')
    expect(w.writes()).toEqual([])
  })
})
