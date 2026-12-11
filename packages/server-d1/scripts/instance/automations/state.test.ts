// [[DX992]] D5: the ids live in `automations/deployed.json`, written as each record is made, canonical, with no secret and no time.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { INSTANCE_HELP, runInstance } from '../main.js'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { type Call, isWrite, lead, makeAutomations, urlOf, workerOf } from './test-kit.js'

afterEach(cleanup)

const W = workerOf('lead-followup')
const failWhen = (match: (c: Call) => boolean) => (c: Call) =>
  match(c) ? { status: 1, stdout: '', stderr: 'no' } : undefined

describe('the state file', () => {
  it('holds every id made so far when a run stops', async () => {
    const w = makeAutomations([lead()])
    w.inject.fail = failWhen((c) => c.args[0] === 'secret' && c.args[2] === 'VIBASE_API_KEY')
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(3)
    expect(w.state()).toEqual({
      'lead-followup': {
        agent_id: [...w.fake.agents.keys()][0],
        api_key_id: [...w.fake.keys.keys()][0],
        url: urlOf('lead-followup'),
        worker: W,
      },
    })
  })

  it('holds the agent id when the key cannot be issued', async () => {
    const w = makeAutomations([lead()])
    w.inject.fail = failWhen((c) => c.args[0] === 'api-keys' && c.args[1] === 'create')
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(3)
    expect(w.state()['lead-followup']).toEqual({
      agent_id: [...w.fake.agents.keys()][0],
      url: urlOf('lead-followup'),
      worker: W,
    })
  })

  it('is two-space JSON with sorted keys and a final newline, and a deploy that changes nothing leaves it byte-identical', async () => {
    // Deployed out of name order, so sorting is the file's work and not the folder's.
    const w = makeAutomations([lead({ name: 'zulu' }), lead({ name: 'alpha' })])
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    const text = w.stateText()!
    const entry = (name: string) => {
      const e = w.state()[name]
      return `  "${name}": {\n    "agent_id": "${e.agent_id}",\n    "api_key_id": "${e.api_key_id}",\n    "url": "${urlOf(name)}",\n    "webhook_id": "${e.webhook_id}",\n    "worker": "${workerOf(name)}"\n  }`
    }
    expect(text).toBe(`{\n${entry('alpha')},\n${entry('zulu')}\n}\n`)
    const written = statSync(w.statePath).mtimeMs
    w.reset()
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.stateText()).toBe(text)
    expect(statSync(w.statePath).mtimeMs).toBe(written)
    expect(w.calls.filter(isWrite).filter((c) => c.tool === 'vibase')).toEqual([])
    expect(w.writes()).toEqual([`deploy ${workerOf('zulu')}`, `deploy ${workerOf('alpha')}`])
  })

  it('rewrites a hand-edited file that is out of key order', async () => {
    const w = makeAutomations([lead()])
    await runAutomations(['deploy', '--yes'], w.deps)
    const canonical = w.stateText()!
    const e = w.state()['lead-followup']
    w.writeState(
      JSON.stringify({
        'lead-followup': {
          worker: e.worker,
          webhook_id: e.webhook_id,
          url: e.url,
          api_key_id: e.api_key_id,
          agent_id: e.agent_id,
        },
      }),
    )
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.stateText()).toBe(canonical)
  })

  it.each([
    ['not JSON', '{'],
    ['not an object', '[]'],
    ['an entry without an agent id', '{"lead-followup":{"worker":"w","url":"u"}}'],
    ['an unknown key', '{"lead-followup":{"agent_id":"a","worker":"w","url":"u","secret":"s"}}'],
  ])('refuses a file that is %s, naming it, and writes nothing', async (_what, text) => {
    const w = makeAutomations([lead()])
    w.writeState(text)
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(2)
    expect(w.err()).toContain('deployed.json')
    expect(w.calls.filter(isWrite)).toEqual([])
    expect(w.stateText()).toBe(text)
  })
})

// Until the declaration reader and the Worker build exist (#995, which deletes this block), no command reaches the engine.
describe('dormant', () => {
  const instance = fileURLToPath(new URL('..', import.meta.url))

  it('vibase-server has no automations command', async () => {
    const out: string[] = []
    const code = await runInstance(['automations', 'deploy'], {
      stdout: (t) => void out.push(t),
      stderr: (t) => void out.push(t),
      env: {},
    })
    expect(code).toBe(2)
    expect(out.join('')).toContain('unknown command "automations"')
    expect(INSTANCE_HELP).not.toContain('automations')
  })

  it('no module of the program imports the engine', () => {
    const sources = readdirSync(join(instance, '..'), { recursive: true, encoding: 'utf8' }).filter(
      (f) => /\.tsx?$/.test(f) && !f.endsWith('.test.ts') && !f.startsWith(join('instance', 'automations')),
    )
    expect(sources.length).toBeGreaterThan(20)
    expect(
      sources.filter((f) => /from '[^']*automations\//.test(readFileSync(join(instance, '..', f), 'utf8'))),
    ).toEqual([])
  })
})
