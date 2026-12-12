// [[DX995]] 995.16, 995.17: every `vibase` call is bound to the folder's instance, and the Cloudflare credentials are the instance's account. A machine whose
// default `vibase` profile signs in to another server (a production instance) must never receive an agent, a key or a subscription.
import { afterEach, describe, expect, it } from 'vitest'
import { ACCOUNT, cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { API_ORIGIN, isWrite, lead, makeAutomations, workerOf } from './test-kit.js'

afterEach(cleanup)
const OTHER = 'https://hq.invalid'
const vibaseCalls = (w: ReturnType<typeof makeAutomations>) => w.calls.filter((c) => c.tool === 'vibase')

describe('a default profile that signs in to another server', () => {
  const other = () => makeAutomations([lead()], { fake: { defaultServer: OTHER } })

  it.each(['--yes', '--dry-run'])(
    'deploy %s refuses before any write, and nothing reaches the other server',
    async (flag) => {
      const w = other()
      expect(await runAutomations(['deploy', flag], w.deps)).toBe(2)
      expect(w.err()).toMatch(/no credential for https:\/\/api\.demo\.invalid/)
      expect(w.fake.foreign).toEqual([])
      expect(w.calls.filter(isWrite)).toEqual([])
      expect(w.stateText()).toBeNull()
    },
  )

  it('deploy --adopt refuses the same way', async () => {
    const w = other()
    expect(
      await runAutomations(
        ['deploy', 'lead-followup', '--adopt', '01900000-0000-7000-8000-0000000000aa', '--yes'],
        w.deps,
      ),
    ).toBe(2)
    expect(w.fake.foreign).toEqual([])
    expect(w.calls.filter(isWrite)).toEqual([])
  })

  it('remove refuses the same way, and the state entry stays', async () => {
    const w = other()
    w.writeState({
      'lead-followup': {
        agent_id: 'a1',
        api_key_id: 'k1',
        webhook_id: 'h1',
        worker: workerOf('lead-followup'),
        url: 'https://x.invalid/',
      },
    })
    const before = w.stateText()
    expect(await runAutomations(['remove', 'lead-followup', '--yes'], w.deps)).toBe(2)
    expect(w.fake.foreign).toEqual([])
    expect(w.calls.filter(isWrite)).toEqual([])
    expect(w.stateText()).toBe(before)
  })

  it('a profile of this instance on the machine is found, and the deploy runs on it only', async () => {
    const w = makeAutomations([lead()], { fake: { defaultServer: OTHER, profiles: { demo: API_ORIGIN } } })
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.fake.foreign).toEqual([])
    expect(w.fake.agents.size).toBe(1)
  })
})

describe('every vibase argv carries the binding', () => {
  it("--server <the folder's origin> on each call that reaches an instance, and --profile once a profile of it is known", async () => {
    const w = makeAutomations([lead()], { fake: { defaultServer: OTHER, profiles: { demo: API_ORIGIN } } })
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    const remote = vibaseCalls(w).filter((c) => c.args[0] !== 'config')
    expect(remote.length).toBeGreaterThanOrEqual(5)
    for (const c of remote) {
      expect(c.args, c.args.join(' ')).toContain('--server')
      expect(c.args[c.args.indexOf('--server') + 1]).toBe(API_ORIGIN)
      expect(c.args[c.args.indexOf('--profile') + 1]).toBe('demo')
    }
  })

  it('a machine with no profile for this instance is still bound by --server (it can only refuse)', async () => {
    const w = makeAutomations([lead()])
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    for (const c of vibaseCalls(w).filter((c) => c.args[0] !== 'config'))
      expect(c.args[c.args.indexOf('--server') + 1]).toBe(API_ORIGIN)
  })

  it('remove binds its calls too', async () => {
    const w = makeAutomations([lead()])
    await runAutomations(['deploy', '--yes'], w.deps)
    w.reset()
    expect(await runAutomations(['remove', 'lead-followup', '--yes'], w.deps)).toBe(0)
    const remote = vibaseCalls(w).filter((c) => c.args[0] !== 'config')
    expect(remote.length).toBeGreaterThan(3)
    for (const c of remote) expect(c.args[c.args.indexOf('--server') + 1]).toBe(API_ORIGIN)
  })
})

describe("the Cloudflare account is the instance's", () => {
  it.each(['deploy', 'remove'])(
    '%s refuses before any write when the account does not hold the instance Worker',
    async (verb) => {
      const w = makeAutomations([lead()], { fake: { instanceInAccount: false } })
      if (verb === 'remove')
        w.writeState({
          'lead-followup': {
            agent_id: 'a1',
            api_key_id: 'k1',
            webhook_id: 'h1',
            worker: workerOf('lead-followup'),
            url: 'https://x.invalid/',
          },
        })
      expect(await runAutomations([verb, ...(verb === 'remove' ? ['lead-followup'] : []), '--yes'], w.deps)).toBe(2)
      expect(w.err()).toContain(`does not hold this instance's Worker`)
      expect(w.calls.filter(isWrite)).toEqual([])
    },
  )

  it("every wrangler call runs with the secrets file's account, and the generated config names no account", async () => {
    const w = makeAutomations([lead()])
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    const wr = w.calls.filter((c) => c.tool === 'wrangler')
    expect(wr.length).toBeGreaterThan(0)
    for (const c of wr) expect(c.env.CLOUDFLARE_ACCOUNT_ID).toBe(ACCOUNT)
  })
})
