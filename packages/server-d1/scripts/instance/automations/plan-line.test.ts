// [[DX1059]] group 7 (D9): the Worker's plan line says what changed, from the live VIBASE_AUTOMATION_DIGESTS.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { type AutomationWorld, lead, makeAutomations, SHARED } from './test-kit.js'

afterEach(cleanup)

const alpha = lead({ name: 'alpha' })
const beta = lead({ name: 'beta' })
const gamma = lead({ name: 'gamma' })

async function deployed(list = [alpha, beta]): Promise<AutomationWorld> {
  const w = makeAutomations(list)
  expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
  w.reset()
  return w
}
async function workerLine(w: AutomationWorld): Promise<string> {
  w.reset()
  expect(await runAutomations(['deploy', '--dry-run'], w.deps)).toBe(0)
  return w
    .out()
    .split('\n')
    .find((l) => l.startsWith('automations Worker '))!
}

describe("the Worker's plan line", () => {
  it('names the automations added, changed and dropped', async () => {
    const w = await deployed()
    w.declarations = [alpha, gamma]
    w.digests.alpha = 'edited'
    const line = await workerLine(w)
    expect(line.startsWith(`automations Worker ${SHARED}: upload`)).toBe(true)
    expect(line).toMatch(/added gamma/)
    expect(line).toMatch(/changed alpha/)
    expect(line).toMatch(/dropped beta/)
  })

  it('names only the kinds that happened', async () => {
    const w = await deployed()
    w.declarations = [alpha, beta, gamma]
    const line = await workerLine(w)
    expect(line).toMatch(/added gamma/)
    expect(line).not.toMatch(/changed|dropped/)
  })

  it('a Worker-only change says so and names no automation', async () => {
    const w = await deployed()
    w.fake.workers.get(SHARED)!.vars.VIBASE_AUTOMATION_DIGEST = 'an-older-build'
    const line = await workerLine(w)
    expect(line.startsWith(`automations Worker ${SHARED}: upload`)).toBe(true)
    expect(line).toMatch(/Worker's own build/)
    expect(line).not.toMatch(/alpha|beta/)
  })

  it('a live Worker with no VIBASE_AUTOMATION_DIGESTS says the automations were not recorded, not every name as changed', async () => {
    const w = await deployed()
    delete w.fake.workers.get(SHARED)!.vars.VIBASE_AUTOMATION_DIGESTS
    w.digests.alpha = 'edited'
    const line = await workerLine(w)
    expect(line).toMatch(/not recorded/)
    expect(line).not.toMatch(/alpha|beta|changed/)
  })

  it('no change and upload (new) keep their words', async () => {
    const fresh = makeAutomations([alpha])
    expect(await workerLine(fresh)).toBe(`automations Worker ${SHARED}: upload (new)`)
    const w = await deployed()
    expect(await workerLine(w)).toBe(`automations Worker ${SHARED}: no change`)
  })
})
