// [[OPS1044]] C1, the CLI-folder half of `vibase-server deploy`: a full `vibase.json` runs the upgrade runner (group 1), a current build whose schema file or Worker settings changed still deploys, which `upgrade` does not (3), the automations of a
// build are keyed with the commit in full (6) and the branch gate and the no-prompt rule of a build (7). One world that is both an instance and an automations account (`automations/combined-kit.ts`).
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { makeCombined, type Combined } from './automations/combined-kit.js'
import { lead } from './automations/test-kit.js'
import { DECLARED } from './button-install-kit.js'
import { type DeployPorts, runDeployCommand } from './deploy.js'
import { cleanup, workerSettingsAnswer } from './test-kit.js'

afterEach(cleanup)

const SHA = '0123456789abcdef0123456789abcdef01234567'
const SETTINGS = /\/workers\/scripts\/[^/]+\/settings$/
const noCall: DeployPorts['defaultBranch'] = () => {
  throw new Error('the default branch must not be read')
}
type Ports = Partial<DeployPorts>
const run = (c: Combined, argv: string[] = [], env: Record<string, string> = {}, ports: Ports = {}) => {
  Object.assign(c.deps.env, env)
  return runDeployCommand(argv, Object.assign(c.deps, ports))
}
/** The Worker's settings answer, changed in the given fields (a dashboard edit, or a newer config). */
function liveWorker(c: Combined, over: Record<string, unknown>): void {
  const base = c.deps.fetch
  c.deps.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    SETTINGS.test(new URL(String(input)).pathname) && !/vb-automations-/.test(String(input))
      ? workerSettingsAnswer({ AUTH_PROVIDER: '' }, over)
      : base(input, init)) as typeof fetch
}
const BUILD = { WORKERS_CI: '1', WORKERS_CI_BRANCH: 'main', VIBASE_PRODUCTION_BRANCH: 'main' }
/** A build's environment: the machine's secrets file is gone and the credentials are the environment's (a build has no file to read). */
function inBuild(c: Combined, env: Record<string, string> = BUILD): Record<string, string> {
  rmSync(c.world.secretsPath, { force: true })
  return { ...env, CLOUDFLARE_ACCOUNT_ID: 'e2e-acct-0000', CLOUDFLARE_API_TOKEN: 'e2e-token-SECRET-0000' }
}
const serverDeploys = (c: Combined) => c.trace.filter((t) => t === 'server-deploy').length
const wrangled = (c: Combined, word: string) => c.world.wrangler.some((w) => w.args.includes(word))

describe('1. a full vibase.json is a CLI folder: the upgrade runner', () => {
  it('a current instance with nothing changed: the runner prints its package line and says nothing to do (exit 0)', async () => {
    const c = await makeCombined([], { current: true })
    liveWorker(c, {})
    expect(await run(c), c.world.all()).toBe(0)
    expect(c.out()).toMatch(/package: vibase-server\//)
    expect(c.out()).toContain('plan: nothing to do')
    expect(serverDeploys(c)).toBe(0)
  })
  it('a moved pin (an older instance): migrations, the Worker deploy and verify (exit 0)', async () => {
    const c = await makeCombined([], { current: false })
    expect(await run(c, ['--yes']), c.world.all()).toBe(0)
    expect(c.trace).toContain('migrate')
    expect(c.trace).toContain('server-deploy')
    expect(c.out()).toMatch(/deployed demo to /)
  })
  // [[DX1052]] D7 (obligation 7) for `vibase-server deploy`: the one Worker goes up between the migrations and the instance Worker.
  it('a moved pin: the automations Worker uploads after the migrations and before the instance Worker', async () => {
    const c = await makeCombined([], { current: false })
    expect(await run(c, ['--yes']), c.world.all()).toBe(0)
    const at = (t: string) => c.trace.indexOf(t)
    expect(at('auto deploy vb-automations-demo')).toBeGreaterThan(at('migrate'))
    expect(at('auto deploy vb-automations-demo')).toBeLessThan(at('server-deploy'))
  })
  it('a failed upload is exit 3 before the instance Worker is deployed, and the run key is revoked', async () => {
    const c = await makeCombined([lead()], { current: false })
    c.inject.fail = (x) =>
      x.tool === 'wrangler' && x.args[0] === 'deploy' && x.args.includes('vb-automations-demo')
        ? { status: 1, stdout: '', stderr: 'upstream said no' }
        : undefined
    expect(await run(c, ['--yes']), c.world.all()).toBe(3)
    expect(c.err()).toContain('vb-automations-demo: deploy the Worker failed')
    expect(c.trace).not.toContain('server-deploy')
    expect(c.fake.minted.length).toBeGreaterThan(0)
    expect(c.fake.minted.every((m) => m.revoked)).toBe(true)
  })
})

describe('3. a current build where the schema file or the Worker settings changed', () => {
  const declared = JSON.parse(DECLARED) as unknown

  it('a changed schema file: `deploy` applies it and deploys the Worker, `upgrade` on the same state deploys nothing', async () => {
    const up = await makeCombined([], { current: true, world: { folderSchema: declared } })
    liveWorker(up, {})
    expect(await up.upgrade('--yes'), up.world.all()).toBe(0)
    expect(serverDeploys(up)).toBe(0)
    expect(wrangled(up, '--file')).toBe(false)

    const c = await makeCombined([], { current: true, world: { folderSchema: declared } })
    liveWorker(c, {})
    expect(await run(c, ['--yes']), c.world.all()).toBe(0)
    expect(c.out()).toMatch(/the server is deployed again: the schema file differs/)
    expect(serverDeploys(c)).toBe(1)
    expect(wrangled(c, '--file')).toBe(true)
    // the digest is on /health now: the same command says nothing to do, and deploys nothing more
    c.reset()
    expect(await run(c, ['--yes']), c.world.all()).toBe(0)
    expect(c.out()).toContain('plan: nothing to do')
    expect(serverDeploys(c)).toBe(1)
  })

  it('a Worker setting that differs from the live one with no baseline: deployed', async () => {
    const c = await makeCombined([], { current: true })
    liveWorker(c, { compatibility_date: '2020-01-01' })
    expect(await run(c, ['--yes']), c.world.all()).toBe(0)
    expect(c.out()).toMatch(/the Worker's settings differ from the live one: compatibility_date/)
    expect(serverDeploys(c)).toBe(1)
  })

  it('drift is not a change: with the last deploy on record (the committed file), a live value nobody here set is left alone', async () => {
    const c = await makeCombined([], { current: true, world: { folderSchema: declared } })
    liveWorker(c, {})
    expect(await run(c, ['--yes']), c.world.all()).toBe(0)
    expect(existsSync(`${c.world.folder}/wrangler.jsonc`)).toBe(true)
    c.reset()
    liveWorker(c, { observability: { enabled: false } })
    expect(await run(c, ['--yes']), c.world.all()).toBe(0)
    expect(c.out()).toContain('plan: nothing to do')
    expect(serverDeploys(c)).toBe(1)
  })
})

describe('6. the automations of a build: the key names the commit in full, no secrets file is read', () => {
  it('the ref is deploy plus the full sha of git HEAD, whatever WORKERS_CI_COMMIT_SHA says (main on the first build)', async () => {
    const c = await makeCombined([lead()], { current: true })
    liveWorker(c, {})
    c.fake.head = SHA
    const env = inBuild(c, { ...BUILD, WORKERS_CI_COMMIT_SHA: 'main' })
    expect(await run(c, [], env, { defaultBranch: noCall }), c.world.all()).toBe(0)
    expect(c.keyLog.filter((l) => l.startsWith('mint'))).toEqual([`mint deploy ${SHA}`])
    expect(c.keyLog.some((l) => l.startsWith('revoke'))).toBe(true)
    expect(c.keyLog.join('\n')).not.toContain('main')
    expect(c.trace.some((t) => t.startsWith('auto '))).toBe(true)
    expect(existsSync(c.world.secretsPath)).toBe(false)
  })
  it('with no commit the ref is just deploy', async () => {
    const c = await makeCombined([lead()], { current: true })
    liveWorker(c, {})
    c.fake.head = null
    expect(await run(c, [], inBuild(c)), c.world.all()).toBe(0)
    expect(c.keyLog.filter((l) => l.startsWith('mint'))).toEqual(['mint deploy'])
  })
  it('outside a build the ref is the short form (cli plus 7 characters)', async () => {
    const c = await makeCombined([lead()], { current: true })
    liveWorker(c, {})
    c.fake.head = SHA
    expect(await run(c, ['--yes']), c.world.all()).toBe(0)
    expect(c.keyLog.filter((l) => l.startsWith('mint'))).toEqual([`mint cli ${SHA.slice(0, 7)}`])
    expect(readFileSync(c.world.secretsPath, 'utf8')).toContain('CLOUDFLARE_API_TOKEN')
  })
})

describe('7. build mode: the branch gate and no prompt', () => {
  const OTHER = { WORKERS_CI: '1', WORKERS_CI_BRANCH: 'e2e-preview', VIBASE_PRODUCTION_BRANCH: 'main' }
  const line =
    "e2e-preview is not the production branch (main): nothing was deployed. Turn off preview builds in the Worker's Builds settings to stop these checks."
  const prepared = async (o: Parameters<typeof makeCombined>[1] = {}) => {
    const c = await makeCombined([lead()], { current: false, ...o })
    c.fake.head = SHA
    liveWorker(c, {})
    return c
  }

  it('another branch: the plan is printed, then the line, exit 2; no wrangler write, no deploy, the read key revoked', async () => {
    const c = await prepared()
    expect(await run(c, [], inBuild(c, OTHER), { defaultBranch: noCall }), c.world.all()).toBe(2)
    expect(c.out()).toContain(line)
    expect(c.out()).toMatch(/plan: live /)
    expect(c.out()).toContain('dry run: nothing was changed')
    expect(c.trace.filter((t) => ['migrate', 'server-deploy', 'keys-put'].includes(t))).toEqual([])
    expect(c.world.wrangler.some((w) => w.args[0] === 'deploy' || w.args.includes('apply'))).toBe(false)
    expect(c.writes()).toEqual([])
    expect(c.keyLog.filter((l) => l.startsWith('mint'))).toHaveLength(1)
    expect(c.keyLog.filter((l) => l.startsWith('revoke'))).toHaveLength(1)
  })
  it('the production branch builds: no question even with a terminal and no --yes, the server and the automation deployed', async () => {
    const c = await prepared({ terminal: true, answers: [] })
    expect(await run(c, [], inBuild(c), { defaultBranch: noCall }), c.world.all()).toBe(0)
    expect(c.world.asked).toEqual([])
    expect(c.trace).toContain('server-deploy')
    expect(c.out()).toMatch(/deployed demo to /)
  })
  it('VIBASE_PRODUCTION_BRANCH wins over the default branch (the port is not read)', async () => {
    const c = await prepared()
    expect(await run(c, [], inBuild(c, OTHER), { defaultBranch: noCall })).toBe(2)
    const d = await prepared()
    // the variable says e2e-preview is production although the repository's default branch is main
    expect(
      await run(
        d,
        ['--yes'],
        inBuild(d, { ...BUILD, WORKERS_CI_BRANCH: 'e2e-preview', VIBASE_PRODUCTION_BRANCH: 'e2e-preview' }),
        { defaultBranch: () => 'main' },
      ),
      d.world.all(),
    ).toBe(0)
    expect(d.trace).toContain('server-deploy')
  })
  it('with the variable unset the repository default branch decides', async () => {
    const env = { WORKERS_CI: '1', WORKERS_CI_BRANCH: 'e2e-preview', VIBASE_PRODUCTION_BRANCH: '' }
    const c = await prepared()
    expect(await run(c, [], inBuild(c, env), { defaultBranch: () => 'main' })).toBe(2)
    expect(c.out()).toContain(line)
    const d = await prepared()
    expect(
      await run(d, [], inBuild(d, { ...env, WORKERS_CI_BRANCH: 'main' }), { defaultBranch: () => 'main' }),
      d.world.all(),
    ).toBe(0)
    expect(d.trace).toContain('server-deploy')
  })
  it('a production branch that cannot be learnt is refused (exit 2) naming VIBASE_PRODUCTION_BRANCH, with nothing read of the instance', async () => {
    const c = await prepared()
    expect(
      await run(c, [], inBuild(c, { ...OTHER, VIBASE_PRODUCTION_BRANCH: '' }), { defaultBranch: () => null }),
    ).toBe(2)
    expect(c.world.err.join('\n')).toContain('VIBASE_PRODUCTION_BRANCH')
    expect(c.world.wrangler).toEqual([])
    expect(c.trace).toEqual([])
  })
  it('without WORKERS_CI there is no gate: the branch variables are ignored and nothing reads the default branch', async () => {
    const c = await prepared()
    expect(
      await run(
        c,
        ['--yes'],
        { WORKERS_CI_BRANCH: 'e2e-preview', VIBASE_PRODUCTION_BRANCH: 'main' },
        { defaultBranch: noCall },
      ),
      c.world.all(),
    ).toBe(0)
    expect(c.trace).toContain('server-deploy')
  })
})
