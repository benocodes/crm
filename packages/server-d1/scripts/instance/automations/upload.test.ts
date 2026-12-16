// [[DX1016]] group 2 ([[DX1015]] D7), [[DX1052]] D1 (group 1): the one Worker is uploaded only when it is missing, its digest var is missing, or the digest differs, once per run whatever the number of automations; and the upload carries exactly the bytes the digest covers.
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '../test-kit.js'
import { workerDigest } from './build-shared.js'
import { runAutomations } from './command.js'
import { cleanupFolders, VALID, withRealPorts } from './real-kit.js'
import { type AutomationWorld, lead, makeAutomations, SHARED, secretOf } from './test-kit.js'

// The real bundler runs here; a loaded machine needs more than 5 s ([[DX1052]]).
vi.setConfig({ testTimeout: 60_000 })

afterEach(cleanup)
afterAll(cleanupFolders)

const W = SHARED
const DIGEST = 'VIBASE_AUTOMATION_DIGEST'
const deploy = (w: AutomationWorld, ...more: string[]) => runAutomations(['deploy', '--yes', ...more], w.deps)
const uploads = (w: AutomationWorld) => w.calls.filter((c) => c.tool === 'wrangler' && c.args[0] === 'deploy')

const two = () => makeAutomations([lead(), lead({ name: 'nurture' })])

describe('upload only on a changed build', () => {
  it('a Worker that is not there is uploaded, with its digest as a plain var, --no-bundle and the build config', async () => {
    const w = makeAutomations([lead()])
    expect(await deploy(w)).toBe(0)
    const [up] = uploads(w)
    expect(up!.args).toContain('--no-bundle')
    expect(w.fake.workers.get(W)!.vars).toEqual({
      VIBASE_URL: 'https://api.demo.invalid',
      [DIGEST]: 'digest-of-lead-followup',
      VIBASE_AUTOMATION_DIGESTS: 'lead-followup=dlead-followup',
    })
  })

  it('two automations: the Worker is uploaded exactly once, from the shared build, and no per-automation Worker or route exists', async () => {
    const w = two()
    expect(await deploy(w)).toBe(0)
    expect(uploads(w)).toHaveLength(1)
    expect(w.builds).toHaveLength(1)
    expect([...w.fake.workers.keys()]).toEqual([W])
    expect(w.calls.filter((c) => c.tool === 'wrangler' && c.args.some((a) => a.startsWith('vb-auto-')))).toEqual([])
    expect(w.calls.some((c) => c.args.some((a) => /subdomain|workers\.dev/.test(a)))).toBe(false)
    expect([...w.fake.workflows].sort()).toEqual(['vb-auto-lead-followup-demo', 'vb-auto-nurture-demo'])
    // Each key is put on that one Worker, under its own name.
    expect([...w.fake.workers.get(W)!.secrets.keys()].sort()).toEqual([secretOf('lead-followup'), secretOf('nurture')])
  })

  it('a rerun with nothing changed uploads nothing; changing one file uploads once', async () => {
    const w = two()
    expect(await deploy(w)).toBe(0)
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(uploads(w)).toEqual([])
    w.digests.nurture = 'v2'
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([`deploy ${W}`])
  })

  it('an equal digest: no upload, no write at all', async () => {
    const w = makeAutomations([lead()])
    expect(await deploy(w)).toBe(0)
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(uploads(w)).toEqual([])
    expect(w.writes()).toEqual([])
  })

  it('a missing digest var (a Worker from before the digest) is uploaded', async () => {
    const w = makeAutomations([lead()])
    expect(await deploy(w)).toBe(0)
    delete w.fake.workers.get(W)!.vars[DIGEST]
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(uploads(w)).toHaveLength(1)
    expect(w.fake.workers.get(W)!.vars[DIGEST]).toBe('digest-of-lead-followup')
  })

  it('a different digest is uploaded, and the Worker then carries the new one; the secrets are untouched', async () => {
    const w = makeAutomations([lead()])
    expect(await deploy(w)).toBe(0)
    w.digests['lead-followup'] = 'two'
    w.reset()
    expect(await deploy(w)).toBe(0)
    expect(w.writes()).toEqual([`deploy ${W}`])
    expect(w.fake.workers.get(W)!.vars[DIGEST]).toBe('digest-of-two')
    expect([...w.fake.workers.get(W)!.secrets.keys()]).toEqual([secretOf('lead-followup')])
  })

  it('the Worker carries the hash of the bytes the wrangler received, not of what the build says it built', async () => {
    const w = makeAutomations([])
    withRealPorts(w, { 'lead-followup.ts': VALID })
    expect(await deploy(w)).toBe(0)
    const [up] = w.fake.uploads
    expect(up!.bundle).not.toBeNull()
    const { main: _main, ...fields } = up!.config!
    expect(up!.vars[DIGEST]).toBe(workerDigest(up!.bundle!, fields, up!.vars.VIBASE_URL!))
    // And a second run over the real build finds the same digest: no second upload.
    const before = w.fake.uploads.length
    expect(await deploy(w)).toBe(0)
    expect(w.fake.uploads).toHaveLength(before)
  })

  it('a real build changed in its file is uploaded again, with a different digest', async () => {
    const w = makeAutomations([])
    withRealPorts(w, { 'lead-followup.ts': VALID })
    expect(await deploy(w)).toBe(0)
    const first = w.fake.uploads[0]!.vars[DIGEST]
    writeFileSync(join(w.world.folder, 'automations', 'lead-followup.ts'), VALID.replace('return 1', 'return 2'))
    expect(await deploy(w)).toBe(0)
    expect(w.fake.uploads).toHaveLength(2)
    expect(w.fake.uploads[1]!.vars[DIGEST]).not.toBe(first)
  })
})
