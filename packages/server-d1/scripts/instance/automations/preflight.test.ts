// [[DX992]] D3, D4, D8, [[DX1052]] D4 (group 4): every check that can refuse runs before the first write: exit 2, a message naming what is missing, and nothing changed,
// on a real run and on a dry run alike.
import { WEBHOOK_DELIVERY_SCOPE_STRING } from '@vibase/api'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { ACCOUNT, cleanup, TOKEN, validSettings } from '../test-kit.js'
import { InstanceRefusal } from '../types.js'
import { runAutomations } from './command.js'
import { DELIVERY_SCOPE } from './deploy.js'
import { cleanupFolders, VALID, withRealPorts } from './real-kit.js'
import { type AutomationWorld, isWrite, lead, makeAutomations } from './test-kit.js'

afterEach(cleanup)
afterAll(cleanupFolders)

/** A fine automation first, so a refusal about the second one shows that nothing was written for the first. */
const folder = (second = lead({ name: 'nurture' })) => [lead(), second]

interface Case {
  name: string
  make: () => AutomationWorld
  says: RegExp[]
}
const CASES: Case[] = [
  {
    name: "the package's own vibase cannot be resolved (AGT1045 D8)",
    make: () => makeAutomations(folder(), { fake: { vibaseMissing: true } }),
    says: [/@vibase\/cli dependency is not installed/, /reinstall/],
  },
  {
    name: "the instance's database has no deploy agent yet (AGT1045 D9)",
    make: () => makeAutomations(folder(), { fake: { noReservedColumn: true } }),
    says: [/no deploy agent yet/, /vibase-server upgrade/],
  },
  {
    name: 'the deploy key lacks scopes (AGT1045 D8)',
    make: () => makeAutomations(folder(), { fake: { scopes: ['agents:read', 'webhooks:read', 'contacts:read'] } }),
    says: [/lacks agents:write, webhooks:write\b/, /vibase-server upgrade/],
  },
  {
    name: 'no Cloudflare credentials',
    make: () => makeAutomations(folder(), { secretsMode: null }),
    says: [/CLOUDFLARE_ACCOUNT_ID/],
  },
  {
    name: 'a name outside the pattern',
    make: () => makeAutomations(folder(lead({ name: 'Lead_Flow' }))),
    says: [/Lead_Flow/, /\^\[a-z\]\[a-z0-9-\]\{0,39\}\$/],
  },
  {
    name: 'a name of 41 characters',
    make: () => makeAutomations(folder(lead({ name: `a${'b'.repeat(40)}` }))),
    says: [/abbbb/],
  },
  {
    name: 'a name whose Workflow would be longer than 64 characters',
    make: () =>
      makeAutomations(folder(lead({ name: `a${'b'.repeat(39)}` })), {
        settings: validSettings({ env: 'a-rather-long-environment' }),
        // The machine secrets file is named after the env, so this case takes the Cloudflare values from the shell.
        processEnv: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN },
      }),
    says: [/vb-auto-ab+-a-rather-long-environment/, /64 characters/],
  },
  {
    name: 'an event type outside the catalog',
    make: () => makeAutomations(folder(lead({ name: 'nurture', on: ['interaction.created', 'invoice.paid'] }))),
    says: [/nurture/, /invoice\.paid/],
  },
  {
    name: 'an automation that names no event type',
    make: () => makeAutomations(folder(lead({ name: 'nurture', on: [] }))),
    says: [/nurture/, /no event type/],
  },
  {
    name: 'an instance that publishes no event catalog',
    make: () => makeAutomations(folder(), { fake: { catalog: [] } }),
    says: [/lists no events/, /vibase-server upgrade/],
  },
  {
    name: 'a Worker that cannot be built',
    make: () => {
      const w = makeAutomations(folder())
      w.deps.buildShared = async () => {
        throw new InstanceRefusal('the automations Worker does not bundle: nurture: @vibase/sdk is not installed')
      }
      return w
    },
    says: [/does not bundle/, /@vibase\/sdk is not installed/],
  },
  {
    name: 'more than 60 automation files (counted before any file is read)',
    make: () => makeAutomations(Array.from({ length: 61 }, (_, i) => lead({ name: `auto${i}` }))),
    says: [/61 automation files/, /at most 60/],
  },
]

describe.each(CASES)('preflight refuses: $name', ({ make, says }) => {
  it.each([['--yes'], ['--dry-run']])('%s: exit 2, names what is missing, writes nothing', async (mode) => {
    const w = make()
    const before = w.automationFiles()
    expect(await runAutomations(['deploy', mode], w.deps)).toBe(2)
    for (const s of says) expect(w.err()).toMatch(s)
    expect(w.calls.filter(isWrite)).toEqual([])
    expect(w.automationFiles()).toEqual(before)
    // [[AGT1045]] D6: a refusal after the mint still revokes the key.
    expect(w.fake.minted.every((m) => m.revoked)).toBe(true)
  })
})

/** The two refusals only the real build can make: two files exporting one class, and a file that does not bundle. */
describe('preflight refuses, with the real reader and build', () => {
  const REAL: [string, Record<string, string>, RegExp[]][] = [
    [
      'two files that export one class',
      { 'alpha.ts': VALID, 'beta.ts': VALID },
      [/automations\/alpha\.ts and automations\/beta\.ts both export a class named Probe/],
    ],
    [
      'a file that does not bundle',
      { 'alpha.ts': `${VALID}\nimport './nowhere-at-all'\n` },
      [/alpha\.ts: it does not bundle/],
    ],
  ]
  it.each(REAL)(
    '%s: exit 2, names the cause, writes nothing, revokes the key',
    async (_what, files, says) => {
      for (const mode of ['--yes', '--dry-run']) {
        const w = makeAutomations([])
        withRealPorts(w, files)
        expect(await runAutomations(['deploy', mode], w.deps)).toBe(2)
        for (const s of says) expect(w.err()).toMatch(s)
        expect(w.calls.filter(isWrite)).toEqual([])
        expect(w.fake.minted.every((m) => m.revoked)).toBe(true)
      }
    },
    90_000,
  )
})

describe('what the child vibase runs under', () => {
  it("runs in the instance folder under the run's minted key, and takes no VIBASE_* variable from the shell (AGT1045 D8)", async () => {
    const w = makeAutomations([lead()], {
      processEnv: {
        VIBASE_SERVER: 'https://crm.elsewhere.invalid',
        VIBASE_PROFILE: 'elsewhere',
        VIBASE_API_KEY: 'k-from-the-shell',
      },
    })
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    const children = w.calls.filter((c) => c.tool === 'vibase')
    expect(children.length).toBeGreaterThan(0)
    expect(w.fake.minted).toHaveLength(1)
    for (const c of children) {
      expect(c.cwd).toBe(w.world.folder)
      expect(c.env.VIBASE_SERVER).toBeUndefined()
      expect(c.env.VIBASE_PROFILE).toBeUndefined()
      expect(c.env.VIBASE_API_KEY).toBe(w.fake.minted[0]!.key)
    }
    expect(w.fake.foreign).toEqual([])
  })
})

describe('arguments', () => {
  it.each([
    [['deploy', 'nope'], /takes no name/],
    [['deploy', 'nope', '--yes'], /takes no name/],
    [['deploy', '--force'], /usage/],
    [['remove'], /usage/],
    [['remove', 'a', 'b'], /usage/],
    [[], /usage/],
    [['status'], /usage/],
  ])('%j is refused, nothing written', async (argv, says) => {
    const w = makeAutomations([lead()])
    expect(await runAutomations(argv, w.deps)).toBe(2)
    expect(w.err()).toMatch(says)
    expect(w.calls.filter(isWrite)).toEqual([])
  })

  it('deploy <name> is refused before anything is read or called', async () => {
    const w = makeAutomations(folder())
    expect(await runAutomations(['deploy', 'nurture', '--yes'], w.deps)).toBe(2)
    expect(w.calls).toEqual([])
    expect(w.builds).toEqual([])
    expect(w.fake.agents.size).toBe(0)
  })
})

// [[DX992]] D15 ([[DX995]] 995.20): an automation that does not declare the delivery scope is never delivered to, so it is refused before any write.
describe('preflight refuses: an automation that lacks events:read', () => {
  const without = () => lead({ scopes: ['contacts:read', 'interactions:read'] })

  it.each(['--yes', '--dry-run'])(
    'a first deploy (%s): exit 2, names the scope and the file, writes nothing',
    async (flag) => {
      const w = makeAutomations([lead({ name: 'fine' }), without()])
      expect(await runAutomations(['deploy', flag], w.deps)).toBe(2)
      expect(w.err()).toMatch(/lead-followup: its scopes lack events:read/)
      expect(w.err()).toContain('automations/lead-followup.ts')
      expect(w.calls.filter(isWrite)).toEqual([])
      expect(w.automationFiles()).toEqual([])
    },
  )

  it.each(['--yes', '--dry-run'])(
    'a re-deploy of a recorded automation (%s) is refused the same way and changes nothing',
    async (flag) => {
      const w = makeAutomations([lead()])
      expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
      const agents = JSON.stringify([...w.fake.agents.values()])
      w.declarations = [without()]
      w.reset()
      expect(await runAutomations(['deploy', flag], w.deps)).toBe(2)
      expect(w.calls.filter(isWrite)).toEqual([])
      expect(JSON.stringify([...w.fake.agents.values()])).toBe(agents)
    },
  )

  it('a deploy never adds the scope itself', async () => {
    const w = makeAutomations([without()])
    await runAutomations(['deploy', '--yes'], w.deps)
    expect([...w.fake.agents.values()]).toEqual([])
  })

  it("the required scope is the one @vibase/api's dispatcher reads", () => {
    expect(DELIVERY_SCOPE).toBe(WEBHOOK_DELIVERY_SCOPE_STRING)
  })
})
