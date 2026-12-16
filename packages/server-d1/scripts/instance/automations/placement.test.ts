// [[DX1059]] group 5 (D7): the reconciler goes Worker by Worker over the placement's list; the production placement is one Worker hosting every name.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { makeCombined } from './combined-kit.js'
import { placeAutomations, type Place } from './placement.js'
import { automationDeps } from './wire.js'
import { type AutomationWorld, lead, makeAutomations, SHARED, secretOf } from './test-kit.js'

afterEach(cleanup)

const SECOND = 'vb-automations-demo-two'
const alpha = lead({ name: 'alpha' })
const beta = lead({ name: 'beta' })
const gamma = lead({ name: 'gamma' })

/** alpha and gamma on the first Worker, beta on the second. */
const two: Place = ({ names }) => [
  { worker: SHARED, binding: 'AUTOMATIONS', names: names.filter((n) => n !== 'beta') },
  { worker: SECOND, binding: 'AUTOMATIONS_TWO', names: names.filter((n) => n === 'beta') },
]
const placed = (list = [alpha, beta, gamma]): AutomationWorld => {
  const w = makeAutomations(list)
  w.deps.place = two
  return w
}
const secretPuts = (w: AutomationWorld) =>
  w.calls
    .filter((c) => c.tool === 'wrangler' && c.args[0] === 'secret' && c.args[1] === 'put')
    .map((c) => `${c.args[2]} on ${c.args[c.args.indexOf('--name') + 1]}`)
    .sort()

describe('the production placement', () => {
  it('is one Worker, vb-automations-<env> behind AUTOMATIONS, hosting every name', () => {
    expect(placeAutomations({ env: 'demo', names: ['a', 'b'] })).toEqual([
      { worker: 'vb-automations-demo', binding: 'AUTOMATIONS', names: ['a', 'b'] },
    ])
  })

  it('is the real port: the wired automation deps place with it', () => {
    const w = makeAutomations([alpha])
    expect(automationDeps(w.world.deps).place?.({ env: 'demo', names: ['alpha'] })).toEqual(
      placeAutomations({ env: 'demo', names: ['alpha'] }),
    )
  })
})

describe('a two-Worker placement drives the reconciler', () => {
  it('prints one plan line per Worker', async () => {
    const w = placed()
    expect(await runAutomations(['deploy', '--dry-run'], w.deps)).toBe(0)
    const lines = w.out().split('\n')
    expect(lines.filter((l) => l.startsWith('automations Worker '))).toEqual([
      expect.stringContaining(`automations Worker ${SHARED}: upload (new)`),
      expect.stringContaining(`automations Worker ${SECOND}: upload (new)`),
    ])
  })

  it('builds each Worker holding only its automations and uploads both', async () => {
    const w = placed()
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.builds.map((b) => b.placement?.worker)).toEqual([SHARED, SECOND])
    expect(w.builds.map((b) => b.placement?.names)).toEqual([['alpha', 'gamma'], ['beta']])
    expect(w.fake.uploads.map((u) => u.worker)).toEqual([SHARED, SECOND])
    const workflows = (i: number) => (w.fake.uploads[i]!.config!.workflows as { name: string }[]).map((x) => x.name)
    expect(workflows(0)).toEqual(['vb-auto-alpha-demo', 'vb-auto-gamma-demo'])
    expect(workflows(1)).toEqual(['vb-auto-beta-demo'])
  })

  it('puts each key secret on the Worker that hosts the automation', async () => {
    const w = placed()
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(secretPuts(w)).toEqual([
      `${secretOf('alpha')} on ${SHARED}`,
      `${secretOf('beta')} on ${SECOND}`,
      `${secretOf('gamma')} on ${SHARED}`,
    ])
    expect([...w.fake.workers.get(SECOND)!.secrets.keys()]).toEqual([secretOf('beta')])
  })

  it('a second run with nothing changed is idle on both Workers', async () => {
    const w = placed()
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    w.reset()
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.out()).toContain(`automations Worker ${SHARED}: no change`)
    expect(w.out()).toContain(`automations Worker ${SECOND}: no change`)
    expect(w.writes()).toEqual([])
  })

  it('remove uploads the hosting Worker without the automation and deletes its secret there', async () => {
    const w = placed()
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    w.reset()
    expect(await runAutomations(['remove', 'beta', '--yes'], w.deps)).toBe(0)
    expect(w.writes()).toContain(`secret delete ${secretOf('beta')} ${SECOND}`)
    expect(w.fake.workers.get(SECOND)!.secrets.has(secretOf('beta'))).toBe(false)
    expect(w.fake.workers.get(SHARED)!.secrets.has(secretOf('alpha'))).toBe(true)
  })

  it('upgrade uploads both Workers before the instance Worker', async () => {
    const c = await makeCombined([alpha, beta])
    c.deps.place = two
    expect(await c.upgrade('--yes')).toBe(0)
    const at = (t: string) => c.trace.indexOf(t)
    expect(at(`auto deploy ${SHARED}`)).toBeGreaterThanOrEqual(0)
    expect(at(`auto deploy ${SECOND}`)).toBeGreaterThanOrEqual(0)
    expect(at(`auto deploy ${SHARED}`)).toBeLessThan(at('server-deploy'))
    expect(at(`auto deploy ${SECOND}`)).toBeLessThan(at('server-deploy'))
  })
})
