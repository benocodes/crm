// [[DX995]] group 6: `vibase-server automations deploy|remove` are reachable through `runInstance` with the real ports (the reader, the build), their exit
// codes come from `runAutomations`, and the help lists both so `serverHelpProblems` accepts it.
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { serverHelpProblems } from '../../../../release/src/help-assertions.js'
import { INSTANCE_HELP, runInstance } from '../main.js'
import { cleanup } from '../test-kit.js'
import { cleanupFolders, populate, realWrangler, VALID } from './real-kit.js'
import { makeAutomations } from './test-kit.js'

// The real bundler runs here; a loaded machine needs more than 5 s ([[DX1052]]).
vi.setConfig({ testTimeout: 60_000 })

afterEach(cleanup)
afterAll(cleanupFolders)

/** The world's `vibase` and deploy wrangler stay fake; the bundling goes to the package's own wrangler; the reader and the build are `runInstance`'s own. */
function entry(w: ReturnType<typeof makeAutomations>, files: Record<string, string>, helper = true) {
  populate(w.world.folder, files, helper)
  const { declarations: _d, buildShared: _b, ...rest } = w.deps
  const real = realWrangler()
  const out: string[] = []
  const err: string[] = []
  const run = (argv: string[]) =>
    runInstance(
      argv,
      { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t), env: {} },
      w.deps.packageDir,
      { ...rest, runWrangler: (args, o) => (args.includes('--dry-run') ? real(args, o) : w.deps.runWrangler(args, o)) },
    )
  return { run, out: () => out.join(''), err: () => err.join('') }
}

describe('the command surface', () => {
  it('deploy reaches the engine with the real reader and build: exit 0, a Worker deployed from the generated config, the agent found by its name next time', async () => {
    const w = makeAutomations([])
    const e = entry(w, { 'lead-followup.ts': VALID })
    expect(await e.run(['automations', 'deploy', '--yes'])).toBe(0)
    expect(w.writes()).toContain('deploy vb-automations-demo')
    expect([...w.fake.agents.values()].map((a) => a.automation_name)).toEqual(['lead-followup'])
    const deployed = w.calls.find(
      (c) => c.tool === 'wrangler' && c.args[0] === 'deploy' && !c.args.includes('--dry-run'),
    )
    expect(deployed?.args).toContain('-c')
    expect(deployed?.args[deployed.args.indexOf('-c') + 1]).toMatch(
      /node_modules\/\.cache\/vibase\/automations-worker\/upload\.jsonc$/,
    )
  })

  it('remove reaches the engine: exit 0, and exit 2 for a name that is not deployed', async () => {
    const w = makeAutomations([])
    const e = entry(w, { 'lead-followup.ts': VALID })
    expect(await e.run(['automations', 'deploy', '--yes'])).toBe(0)
    expect(await e.run(['automations', 'remove', 'lead-followup', '--yes'])).toBe(0)
    expect([...w.fake.agents.values()].map((a) => [a.automation_name, a.disabled_at !== null])).toEqual([[null, true]])
    expect(await e.run(['automations', 'remove', 'lead-followup', '--yes'])).toBe(2)
  })

  it('exit 2 is a refusal before any change (no helper installed), through runInstance', async () => {
    const w = makeAutomations([])
    const e = entry(w, { 'lead-followup.ts': VALID }, false)
    expect(await e.run(['automations', 'deploy', '--yes'])).toBe(2)
    expect(w.err()).toContain('vibase-server automations deploy: ')
    expect(w.writes()).toEqual([])
  })

  it('exit 3 is a failure after a change began', async () => {
    const w = makeAutomations([])
    const e = entry(w, { 'lead-followup.ts': VALID })
    w.inject.fail = (c) =>
      c.tool === 'wrangler' && c.args[0] === 'secret' ? { status: 1, stdout: '', stderr: 'no' } : undefined
    expect(await e.run(['automations', 'deploy', '--yes'])).toBe(3)
  })

  it('a bare `automations` or an unknown verb is a usage refusal, exit 2', async () => {
    const w = makeAutomations([])
    const e = entry(w, {})
    expect(await e.run(['automations'])).toBe(2)
    expect(await e.run(['automations', 'bogus'])).toBe(2)
    expect(w.err()).toContain('usage: vibase-server automations deploy')
  })
})

describe('the help', () => {
  it('lists both commands with their flags, and the release check accepts it', () => {
    expect(INSTANCE_HELP).toContain(
      'vibase-server automations deploy [--prune] [--dry-run] [--yes] [--allow-dirty] [--secrets-file <path>]',
    )
    expect(INSTANCE_HELP).toContain(
      'vibase-server automations remove <name> [--dry-run] [--yes] [--allow-dirty] [--secrets-file <path>]',
    )
    expect(INSTANCE_HELP).not.toContain('--adopt <agent-id>')
    expect(INSTANCE_HELP).not.toContain('deployed.json')
    expect(serverHelpProblems(INSTANCE_HELP)).toEqual([])
  })

  it('the old --adopt usage line no longer satisfies the release needle', () => {
    const old = INSTANCE_HELP.replace(
      'automations deploy [--prune]',
      'automations deploy [<name>...] [--adopt <agent-id>]',
    )
    expect(serverHelpProblems(old)).toContain('automations deploy [--prune] [--dry-run] [--yes]')
  })

  it('serverHelpProblems names a help that lacks them', () => {
    const without = INSTANCE_HELP.replace(/vibase-server automations (deploy|remove)/g, 'vibase-server gone')
    expect(serverHelpProblems(without)).toEqual([
      'automations deploy [--prune] [--dry-run] [--yes]',
      'automations remove <name> [--dry-run] [--yes]',
    ])
  })
})
