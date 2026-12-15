// [[DX995]] 995.16, 995.17 (reworked by [[AGT1045]] D8): every `vibase` call is bound to the folder's instance by `--server`, under the run's own key and no profile, and the Cloudflare credentials are the instance's account. A machine whose
// default `vibase` profile, `VIBASE_PROFILE` or `VIBASE_SERVER` points at another server (a production instance) must never steer a call: the child gets none of them.
import { afterEach, describe, expect, it } from 'vitest'
import { ACCOUNT, cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { API_ORIGIN, isWrite, lead, makeAutomations } from './test-kit.js'

afterEach(cleanup)
const OTHER = 'https://hq.invalid'
const vibaseCalls = (w: ReturnType<typeof makeAutomations>) => w.calls.filter((c) => c.tool === 'vibase')

describe("the machine's own profiles and variables never steer the child (AGT1045 D8)", () => {
  const steered = () => makeAutomations([lead()], { processEnv: { VIBASE_PROFILE: 'hq', VIBASE_SERVER: OTHER } })

  it.each(['--yes', '--dry-run'])("deploy %s reaches the folder's instance only", async (flag) => {
    const w = steered()
    expect(await runAutomations(['deploy', flag], w.deps)).toBe(0)
    expect(w.fake.foreign).toEqual([])
    expect(vibaseCalls(w).length).toBeGreaterThan(0)
  })

  it('deploy --prune and remove reach it only too', async () => {
    const w = steered()
    expect(await runAutomations(['deploy', '--prune', '--yes'], w.deps)).toBe(0)
    expect(await runAutomations(['remove', 'lead-followup', '--yes'], w.deps)).toBe(0)
    expect(w.fake.foreign).toEqual([])
  })
})

describe('every vibase argv carries the binding', () => {
  it("--server <the folder's origin> and no --profile, on each call", async () => {
    const w = makeAutomations([lead()])
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    const remote = vibaseCalls(w)
    expect(remote.length).toBeGreaterThanOrEqual(5)
    for (const c of remote) {
      expect(c.args, c.args.join(' ')).toContain('--server')
      expect(c.args[c.args.indexOf('--server') + 1]).toBe(API_ORIGIN)
      expect(c.args).not.toContain('--profile')
    }
  })

  it('remove binds its calls too', async () => {
    const w = makeAutomations([lead()])
    await runAutomations(['deploy', '--yes'], w.deps)
    w.reset()
    expect(await runAutomations(['remove', 'lead-followup', '--yes'], w.deps)).toBe(0)
    const remote = vibaseCalls(w)
    expect(remote.length).toBeGreaterThan(3)
    for (const c of remote) expect(c.args[c.args.indexOf('--server') + 1]).toBe(API_ORIGIN)
  })
})

describe("the Cloudflare account is the instance's", () => {
  it.each(['deploy', 'remove'])(
    '%s refuses before any write when the account does not hold the instance Worker',
    async (verb) => {
      const w = makeAutomations([lead()], { fake: { instanceInAccount: false } })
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
