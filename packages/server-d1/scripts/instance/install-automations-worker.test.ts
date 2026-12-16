// [[DX1054]] D7 (1052.8): the two install front-ends, `setup` and `button-install` (the path `vibase-server deploy` takes from a clone where nothing is live), make sure the automations Worker exists before the instance Worker that is bound to it:
// absent (Cloudflare's "no such script") means the empty build is uploaded first; present means it is left alone; a failed read or a failed upload stops the run before the instance deploy. Both run against the setup kit's fake wrangler
// and Cloudflare API (`sim.automations` is the account's answer for `vb-automations-<env>`; the generic kit answers it as present, so every case here says what it needs).
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { makeSharedBuilder } from './automations/build-shared.js'
import { cleanupFolders, realFolder, realWrangler } from './automations/real-kit.js'
import { openWorkerPair, type WorkerPair } from '../../src/test/kit.js'
import { mkClone, world as buttonWorld } from './button-install-kit.js'
import { runButtonInstall } from './deploy.js'
import { ALL_MIGRATIONS, NONE_ARGS, runSetup, setupWorld, type SetupWorld, type Sim } from './setup-kit.js'
import { CONTROL_ALL, CONTROL_UUID, cleanup, controlSettings, SECRETS_TEXT, UUID } from './test-kit.js'

let pair: WorkerPair
beforeAll(async () => {
  pair = await openWorkerPair()
}, 60_000)
afterAll(async () => {
  await pair.dispose()
  cleanupFolders()
})
afterEach(async () => {
  cleanup()
  await pair.reset()
})

interface FrontEnd {
  name: string
  /** The environment name its Worker is derived from. */
  env: string
  world(sim: Partial<Sim>): SetupWorld
  run(s: SetupWorld, extra?: string[]): Promise<number>
}

const setup: FrontEnd = {
  name: 'setup',
  env: 'demo',
  world: (sim) => setupWorld({ d1: pair, control: pair.control, terminal: true, answers: ['y', 'y', 'y', 'y'], sim }),
  run: (s, extra = []) => runSetup([...NONE_ARGS, ...extra], s.w.deps),
}
let clone: ReturnType<typeof mkClone>
const button: FrontEnd = {
  name: 'button-install',
  env: 'acme-crm',
  world: (sim) =>
    buttonWorld(pair, {
      sim,
      interceptFetch: (url) =>
        url.endsWith('/auth/claim')
          ? new Response(JSON.stringify({ claimable: true }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            })
          : undefined,
    }),
  run: (s, extra = []) => {
    clone ??= mkClone()
    return runButtonInstall(['--config', clone.config, ...extra], s.w.deps)
  },
}
afterEach(() => {
  clone = undefined as never
})

const isBundling = (args: string[]) => args[0] === 'deploy' && args.includes('--dry-run')
const isAutomationsDeploy = (args: string[]) =>
  args[0] === 'deploy' && !isBundling(args) && (args[args.indexOf('--name') + 1] ?? '').startsWith('vb-automations-')
const isInstanceDeploy = (args: string[]) => args[0] === 'deploy' && !isBundling(args) && !isAutomationsDeploy(args)
const log = (s: SetupWorld) => s.w.wrangler.map((c) => c.args)
const at = (s: SetupWorld, match: (a: string[]) => boolean) => log(s).findIndex(match)

describe.each([setup, button])('$name: the install makes sure the automations Worker exists', (fe) => {
  const SHARED = `vb-automations-${fe.env}`

  it('uploads the empty build as vb-automations-<env> before the instance Worker is deployed', async () => {
    const s = fe.world({ automations: null })
    expect(await fe.run(s)).toBe(0)
    expect(s.sim.automationUploads).toHaveLength(1)
    const up = s.sim.automationUploads[0]!
    expect(up).toEqual(expect.arrayContaining(['deploy', '--no-bundle', '--name', SHARED]))
    expect(up.some((a) => a.startsWith('VIBASE_AUTOMATION_DIGEST:'))).toBe(true)
    expect(up.some((a) => a.startsWith('VIBASE_URL:https://'))).toBe(true)
    const first = at(s, isAutomationsDeploy)
    const instance = at(s, isInstanceDeploy)
    expect(first).toBeGreaterThan(-1)
    expect(instance).toBeGreaterThan(first)
    expect(s.rows().find((r) => r.step === 'deploy')).toMatchObject({ status: 'update' })
    expect(s.rows().find((r) => r.step === 'deploy')!.detail).toContain(
      `created the empty automations Worker ${SHARED}`,
    )
    // The Worker is the one thing uploaded under that name; no secret is put on it.
    expect(log(s).filter((a) => a[0] === 'secret' && a.includes(SHARED))).toEqual([])
  })

  it('a read that fails for any reason but "no such script" stops the run before the instance deploy and uploads nothing', async () => {
    const s = fe.world({ automations: 'unreadable' })
    expect(await fe.run(s)).toBe(3)
    expect(s.sim.automationUploads).toEqual([])
    expect(at(s, isInstanceDeploy)).toBe(-1)
    expect(s.rows().find((r) => r.step === 'deploy')).toMatchObject({ status: 'fail' })
    expect(s.rows().find((r) => r.step === 'deploy')!.detail).toContain(`the read of ${SHARED} failed`)
  })

  it('a failed upload stops the run before the instance deploy', async () => {
    const s = fe.world({ automations: null, failAutomationsDeploy: true })
    expect(await fe.run(s)).toBe(3)
    expect(s.sim.automationUploads).toHaveLength(1)
    expect(at(s, isInstanceDeploy)).toBe(-1)
    expect(s.rows().find((r) => r.step === 'deploy')!.detail).toContain(`wrangler deploy of ${SHARED} failed`)
  })

  it('an automations Worker that is already there (with Workflows and key secrets) is never uploaded over, and its secrets are never touched', async () => {
    const s = fe.world({
      automations: { secrets: ['VIBASE_API_KEY_LEAD_FOLLOWUP'], workflows: ['vb-auto-lead-followup-x'] },
    })
    expect(await fe.run(s)).toBe(0)
    expect(s.sim.automationUploads).toEqual([])
    expect(log(s).filter(isAutomationsDeploy)).toEqual([])
    expect(log(s).filter((a) => a.includes(SHARED))).toEqual([])
    expect(s.sim.automations).toEqual({
      secrets: ['VIBASE_API_KEY_LEAD_FOLLOWUP'],
      workflows: ['vb-auto-lead-followup-x'],
    })
    // The step still reports as the install's other steps do: the instance deploy happened.
    expect(s.rows().find((r) => r.step === 'deploy')!.detail).not.toContain('automations Worker')
    expect(at(s, isInstanceDeploy)).toBeGreaterThan(-1)
  })

  it('a rerun of an install that failed at the upload finishes: the Worker is made once, then left alone', async () => {
    const s = fe.world({ automations: null, failAutomationsDeploy: true })
    expect(await fe.run(s)).toBe(3)
    s.sim.failAutomationsDeploy = false
    s.w.out.length = 0
    s.w.err.length = 0
    expect(await fe.run(s)).toBe(0)
    expect(s.sim.automationUploads).toHaveLength(2)
    expect(log(s).filter(isInstanceDeploy)).toHaveLength(1)
    expect(await fe.run(s)).toBe(0)
    // Present now: no third upload.
    expect(s.sim.automationUploads).toHaveLength(2)
  })
})

// 1054.12: the empty build runs for real here (the package's own wrangler bundles the empty entry, no network); the kit answers only the deploy itself.
describe.each([setup, button])('$name: the real empty build', (fe) => {
  it('uploads a config that names no Workflow, with the digest of the empty build of a folder with no automation file, so the first upgrade says "no change"', async () => {
    vi.setConfig({ testTimeout: 60_000 })
    const s = fe.world({ automations: null })
    const bundle = realWrangler()
    const fake = s.w.deps.runWrangler
    s.w.deps.runWrangler = (args, opts) => (isBundling(args) ? bundle(args, opts) : fake(args, opts))
    expect(await fe.run(s)).toBe(0)
    expect(s.sim.automationUploads).toHaveLength(1)
    const upload = s.w.wrangler.find((c) => isAutomationsDeploy(c.args))!
    const config = JSON.parse(upload.configText!) as { name: string; workflows: unknown[]; main: string }
    expect(config.name).toBe(`vb-automations-${fe.env}`)
    expect(config.workflows).toEqual([])
    const arg = (prefix: string) => upload.args.find((a) => a.startsWith(prefix))!.slice(prefix.length)
    // What `upgrade` would build from a folder with no automation file, at the same origin.
    const folder = realFolder({})
    const expected = await makeSharedBuilder(
      { ...s.w.deps, runWrangler: bundle },
      new Map(),
    )({
      folderDir: folder.dir,
      env: fe.env,
      vibaseUrl: arg('VIBASE_URL:'),
    })
    expect(arg('VIBASE_AUTOMATION_DIGEST:')).toBe(expected.digest)
  })
})

describe('setup --dry-run', () => {
  /** An instance that is recorded, created, migrated and deployed at the package's version (`setup-workers-dev.test.ts`'s `recordedWorld`). */
  const recorded = (sim: Partial<Sim>): SetupWorld => {
    const s = setupWorld({
      d1: pair,
      control: pair.control,
      settings: controlSettings({ vars: { AUTH_PROVIDER: '', CORS_ALLOWED_ORIGINS: '' } }),
      secretsText: SECRETS_TEXT,
      sim: {
        d1s: [
          { uuid: UUID, name: 'vault-demo' },
          { uuid: CONTROL_UUID, name: 'vb-control-demo' },
        ],
        r2s: ['vault-demo-bodies'],
        applied: [...ALL_MIGRATIONS],
        controlApplied: [...CONTROL_ALL],
        ...sim,
      },
    })
    const m = JSON.parse(readFileSync(join(s.w.pkg.dir, 'release.json'), 'utf8')) as { version: string; commit: string }
    s.sim.deployed = { version: m.version, commit: m.commit }
    return s
  }

  it('names the automations Worker it would create and writes nothing', async () => {
    const s = recorded({ automations: null })
    expect(await runSetup(['--dry-run'], s.w.deps)).toBe(0)
    expect(s.sim.automationUploads).toEqual([])
    expect(s.writes()).toEqual([])
    expect(s.rows().find((r) => r.step === 'deploy')!.detail).toContain(
      'would create the empty automations Worker vb-automations-demo',
    )
  })

  it('says nothing of it when the Worker is there', async () => {
    const s = recorded({})
    expect(await runSetup(['--dry-run'], s.w.deps)).toBe(0)
    expect(s.rows().find((r) => r.step === 'deploy')!.detail).not.toContain('automations Worker')
  })
})

describe('button-install --dry-run', () => {
  it('names the step in its plan and writes nothing', async () => {
    const s = buttonWorld(pair, { sim: { automations: null } })
    const c = mkClone()
    expect(await runButtonInstall(['--config', c.config, '--dry-run'], s.w.deps)).toBe(0)
    expect(s.w.out.join('\n')).toContain('vb-automations-acme-crm')
    expect(s.sim.automationUploads).toEqual([])
    expect(s.writes()).toEqual([])
  })
})
