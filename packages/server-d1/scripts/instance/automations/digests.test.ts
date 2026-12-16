// [[DX1059]] group 6 (D8): a digest per automation, from its own bundle; one sorted var on the Worker.
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '../test-kit.js'
import { makeSharedBuilder } from './build-shared.js'
import { runAutomations } from './command.js'
import { makeReader } from './reader.js'
import { cleanupFolders, realFolder, VALID, withRealPorts } from './real-kit.js'
import { lead, makeAutomations } from './test-kit.js'

vi.setConfig({ testTimeout: 90_000 })
afterEach(cleanup)
afterAll(cleanupFolders)

const named = (cls: string, extra = '') => `${extra}${VALID.replaceAll('Probe', cls)}`
const FILES = {
  'alpha.ts': named('Alpha', `import { s } from './_shared/util.js'\nReflect.set(globalThis, 's', s)\n`),
  'beta/index.ts': named('Beta', `import { own } from './steps.js'\nReflect.set(globalThis, 'own', own)\n`),
  'beta/steps.ts': 'export const own = 1\n',
  'gamma.ts': named('Gamma', `import { s } from './_shared/util.js'\nReflect.set(globalThis, 's', s)\n`),
  'delta.ts': named('Delta'),
  '_shared/util.ts': 'export const s = 1\n',
}
const HEX16 = /^[0-9a-f]{16}$/

async function digestsOf(dir: string, deps: Parameters<typeof makeReader>[0]) {
  const reader = makeReader(deps)
  const built = await makeSharedBuilder(
    deps,
    reader.read,
  )({ folderDir: dir, env: 'demo', vibaseUrl: 'https://api.demo.invalid' })
  return built.digests
}
const write = (dir: string, path: string, text: string) => {
  const full = join(dir, 'automations', path)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, text)
}

describe('per-automation digests', () => {
  it('one 16-hex digest per hosted automation, and two builds of an unchanged folder agree', async () => {
    const f = realFolder(FILES)
    const first = await digestsOf(f.dir, f.deps)
    expect(Object.keys(first).sort()).toEqual(['alpha', 'beta', 'delta', 'gamma'])
    for (const d of Object.values(first)) expect(d).toMatch(HEX16)
    expect(await digestsOf(f.dir, f.deps)).toEqual(first)
  })

  it("editing one automation's own module changes only its digest", async () => {
    const f = realFolder(FILES)
    const before = await digestsOf(f.dir, f.deps)
    write(f.dir, 'beta/steps.ts', 'export const own = 2\n')
    const after = await digestsOf(f.dir, f.deps)
    const changed = Object.keys(after).filter((k) => after[k] !== before[k])
    expect(changed).toEqual(['beta'])
  })

  it('editing a _ file changes the digests of exactly the automations that import it', async () => {
    const f = realFolder(FILES)
    const before = await digestsOf(f.dir, f.deps)
    write(f.dir, '_shared/util.ts', 'export const s = 2\n')
    const after = await digestsOf(f.dir, f.deps)
    expect(
      Object.keys(after)
        .filter((k) => after[k] !== before[k])
        .sort(),
    ).toEqual(['alpha', 'gamma'])
  })

  it('the upload carries one sorted name=digest var, beside the Worker digest', async () => {
    const w = makeAutomations([
      lead({ name: 'alpha' }),
      lead({ name: 'beta' }),
      lead({ name: 'gamma' }),
      lead({ name: 'delta' }),
    ])
    withRealPorts(w, FILES)
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    const vars = w.fake.uploads[0]!.vars
    const pairs = (vars.VIBASE_AUTOMATION_DIGESTS ?? '').split(',')
    expect(pairs.map((p) => p.split('=')[0])).toEqual(['alpha', 'beta', 'delta', 'gamma'])
    for (const p of pairs) expect(p.split('=')[1]).toMatch(HEX16)
    expect(vars.VIBASE_AUTOMATION_DIGEST).toBeTruthy()
  })
})
