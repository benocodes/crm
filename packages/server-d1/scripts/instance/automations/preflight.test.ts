// [[DX992]] D3, D4, D8: every check that can refuse runs before the first write: exit 2, a message naming what is missing, and nothing changed,
// on a real run and on a dry run alike.
import { WEBHOOK_DELIVERY_SCOPE_STRING } from '@vibase/api'
import { afterEach, describe, expect, it } from 'vitest'
import { ACCOUNT, cleanup, TOKEN, validSettings } from '../test-kit.js'
import { InstanceRefusal } from '../types.js'
import { runAutomations } from './command.js'
import { DELIVERY_SCOPE } from './deploy.js'
import { type AutomationWorld, isWrite, lead, makeAutomations, urlOf, workerOf } from './test-kit.js'

afterEach(cleanup)

/** A fine automation first, so a refusal about the second one shows that nothing was written for the first. */
const folder = (second = lead({ name: 'nurture' })) => [lead(), second]
const GONE = '01900000-0000-7000-8000-00000000dead'

interface Case {
  name: string
  make: () => AutomationWorld
  says: RegExp[]
}
const CASES: Case[] = [
  {
    name: 'the vibase program is not installed',
    make: () => makeAutomations(folder(), { fake: { vibaseMissing: true } }),
    says: [/npm i -g @vibase\/cli/, /vibase login/],
  },
  {
    name: 'vibase has no login for the instance',
    make: () => makeAutomations(folder(), { fake: { loggedOut: true } }),
    says: [/no_credential/, /vibase login/],
  },
  {
    name: 'the login lacks scopes',
    make: () => makeAutomations(folder(), { fake: { scopes: ['agents:read', 'webhooks:read', 'contacts:read'] } }),
    says: [/lacks agents:write, webhooks:write\b/],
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
    name: 'a name whose Worker would be longer than 63 characters',
    make: () =>
      makeAutomations(folder(lead({ name: `a${'b'.repeat(39)}` })), {
        settings: validSettings({ env: 'a-rather-long-environment' }),
        // The machine secrets file is named after the env, so this case takes the Cloudflare values from the shell.
        processEnv: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN },
      }),
    says: [/63 characters/],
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
      const build = w.deps.buildWorker
      w.deps.buildWorker = async (request) => {
        if (request.name === 'nurture') throw new InstanceRefusal('nurture: @vibase/sdk is not installed')
        return build(request)
      }
      return w
    },
    says: [/@vibase\/sdk is not installed/],
  },
  {
    name: 'an account without a workers.dev subdomain',
    make: () => makeAutomations(folder(), { fake: { subdomain: null } }),
    says: [/workers\.dev subdomain/],
  },
  {
    name: 'a recorded agent that no longer exists',
    make: () => {
      const w = makeAutomations(folder())
      w.writeState({ nurture: { agent_id: GONE, worker: workerOf('nurture'), url: urlOf('nurture') } })
      return w
    },
    says: [/nurture/, new RegExp(GONE), /no longer exists/],
  },
  {
    name: 'no state entry while agents of that name exist',
    make: () => {
      const w = makeAutomations(folder())
      for (const id of ['01900000-0000-7000-8000-0000000000a1', '01900000-0000-7000-8000-0000000000a2'])
        w.fake.agents.set(id, { id, name: 'nurture', scopes: [], disabled_at: null })
      return w
    },
    says: [/0000000000a1/, /0000000000a2/, /--adopt/],
  },
  {
    name: 'VIBASE_PROFILE signs in to another instance',
    make: () =>
      makeAutomations(folder(), {
        processEnv: { VIBASE_PROFILE: 'other' },
        fake: { profiles: { other: 'https://crm.elsewhere.invalid' } },
      }),
    says: [/VIBASE_PROFILE/, /crm\.elsewhere\.invalid/, /api\.demo\.invalid/],
  },
]

describe.each(CASES)('preflight refuses: $name', ({ make, says }) => {
  it.each([['--yes'], ['--dry-run']])('%s: exit 2, names what is missing, writes nothing', async (mode) => {
    const w = make()
    const before = w.stateText()
    expect(await runAutomations(['deploy', mode], w.deps)).toBe(2)
    for (const s of says) expect(w.err()).toMatch(s)
    expect(w.calls.filter(isWrite)).toEqual([])
    expect(w.stateText()).toBe(before)
  })
})

describe('what the child vibase runs under', () => {
  it('runs in the instance folder and never takes VIBASE_SERVER from the shell', async () => {
    const w = makeAutomations([lead()], {
      processEnv: { VIBASE_SERVER: 'https://crm.elsewhere.invalid', VIBASE_API_KEY: 'k-from-the-shell' },
    })
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    const children = w.calls.filter((c) => c.tool === 'vibase')
    expect(children.length).toBeGreaterThan(0)
    for (const c of children) {
      expect(c.cwd).toBe(w.world.folder)
      expect(c.env.VIBASE_SERVER).toBeUndefined()
      expect(c.env.VIBASE_API_KEY).toBe('k-from-the-shell')
    }
  })

  it('keeps a VIBASE_PROFILE that signs in to this instance', async () => {
    const w = makeAutomations([lead()], {
      processEnv: { VIBASE_PROFILE: 'mine' },
      fake: { profiles: { mine: 'https://api.demo.invalid' } },
    })
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
  })
})

describe('arguments', () => {
  it.each([
    [['deploy', 'nope'], /no automation nope/],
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

  it('deploy <name> touches that automation alone', async () => {
    const w = makeAutomations(folder())
    expect(await runAutomations(['deploy', 'nurture', '--yes'], w.deps)).toBe(0)
    expect(Object.keys(w.state())).toEqual(['nurture'])
    expect([...w.fake.workers.keys()]).toEqual([workerOf('nurture')])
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
      expect(w.stateText()).toBeNull()
    },
  )

  it.each(['--yes', '--dry-run'])(
    'a re-deploy of a recorded automation (%s) is refused the same way and changes nothing',
    async (flag) => {
      const w = makeAutomations([lead()])
      expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
      const recorded = w.stateText()
      w.declarations = [without()]
      w.reset()
      expect(await runAutomations(['deploy', flag], w.deps)).toBe(2)
      expect(w.calls.filter(isWrite)).toEqual([])
      expect(w.stateText()).toBe(recorded)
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
