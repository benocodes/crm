// [[DX992]] D6, [[DX1015]] D6, [[DX1052]] D8 (group 2): one Worker line, then a plan per automation before any change, one question for all, `--dry-run` prints and stops, and afterwards only what changed.
import { afterEach, describe, expect, it } from 'vitest'
import { keySecretName } from '../../../../automation/src/registry.js'
import { ABORT_LINE, PROCEED_PROMPT } from '../prompt.js'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { keySecretOf } from './plan.js'
import { type AutomationWorld, isWrite, lead, makeAutomations, SHARED, secretOf, urlOf } from './test-kit.js'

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
    // D8: the Worker is one line before the blocks (the digest of the folder is the same, and `welcome` is a new file: the build changes).
    expect(w.out().split('\n')).toContain(`automations Worker ${SHARED}: upload (added welcome)`)

    expect(b.welcome).toContain('agent: create welcome')
    expect(b.welcome).toContain(
      'scopes: contacts:read, events:read, interactions:read, messages:write (write includes request_approval)',
    )
    expect(b.welcome).toContain('key: issue')
    expect(b.welcome).toContain(`secret: ${secretOf('welcome')} put`)
    expect(b.welcome).toContain('subscription: create for interaction.created')

    expect(b.nurture).toContain(`agent: update ${nurtureAgent}: -messages:write`)
    expect(b.nurture).toContain('scopes: events:read, interactions:read (write includes request_approval)')
    expect(b.nurture).toContain('key: keep')
    expect(b.nurture).toContain(`secret: ${secretOf('nurture')} keep`)
    expect(b.nurture).toContain(`subscription: update ${nurtureHook}: +interaction.updated`)
    // D8, D4: no worker line inside a block, no webhook secret anywhere, not under --dry-run either, and the address is automation:<name>.
    expect(w.out()).not.toMatch(/WEBHOOK_SECRET|\n {2}worker:/)
    expect(w.out()).not.toContain('workers.dev')
    expect(urlOf('welcome')).toBe('automation:welcome')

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
      `  ${SHARED}: Worker uploaded`,
      `  welcome: agent created, key issued, ${secretOf('welcome')} put, subscription created`,
      '  nurture: agent updated (-messages:write), subscription updated (+interaction.updated)',
    ])
  })

  it('says so when a deploy changes nothing but the upload: a new build of the same file', async () => {
    const w = makeAutomations([digest])
    await runAutomations(['deploy', '--yes'], w.deps)
    w.reset()
    w.digests.digest = 'two'
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.out()).toContain(`changed:\n  ${SHARED}: Worker uploaded`)
    expect(w.out()).toContain(`automations Worker ${SHARED}: upload (changed digest)`)
  })

  it('a name after `deploy` is refused as usage (exit 2) before anything is read or called', async () => {
    const w = await threeAutomations()
    expect(await runAutomations(['deploy', 'digest', '--yes'], w.deps)).toBe(2)
    expect(w.err()).toMatch(/takes no name/)
    expect(w.calls).toEqual([])
    expect(w.builds).toEqual([])
  })

  it('lists an agent that carries a name no file has as an orphan, and leaves it', async () => {
    const w = await threeAutomations()
    w.declarations = [digest]
    const nurtureAgent = w.ids('nurture').agent_id
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.out()).toMatch(
      new RegExp(`orphans:\\n  nurture: agent ${nurtureAgent}, no automation file: it no longer runs .*add --prune`),
    )
    expect(w.fake.agents.get(nurtureAgent)!.automation_name).toBe('nurture')
    // The folder's build changed (a file is gone), so the one Worker is uploaded again; nothing is called against the orphan.
    expect(w.writes()).toEqual([`deploy ${SHARED}`])
  })
})

describe('the key secret of an automation', () => {
  it.each(['lead-followup', 'deal-stage', 'a', 'x-1-y'])(
    '%s is the secret the Worker reads (@vibase/automation keySecretName)',
    (name) => {
      expect(keySecretOf(name)).toBe(keySecretName(name))
    },
  )
})
