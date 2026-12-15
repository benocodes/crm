// [[OPS1044]] C1, the clone half of `vibase-server deploy`: routing (group 1), an installed clone through the `upgrade` runner (2), a current build where something changed (3, the clone cases), a finished install (4), keys with no secrets
// file (5) and the command surface (8). Every case runs against the setup kit's fake wrangler and Cloudflare API with a real local pair of D1s behind the bootstrap. The CLI-folder half is `deploy-folder.test.ts`.
import { createHash } from 'node:crypto'
import { writeFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openWorkerPair, type WorkerPair } from '../../src/test/kit.js'
import { CONTROL_ALL, cleanup, mkTmp, validSettings, ACCOUNT, TOKEN } from './test-kit.js'
import {
  DECLARED,
  HOST,
  mkClone,
  OBJECT_DDL,
  OWNER,
  ownBuild,
  release,
  snapshot,
  type WorldOpts,
  WORKER,
  world as kitWorld,
} from './button-install-kit.js'
import { preflight } from './button-install.js'
import { runDeployCommand } from './deploy.js'
import { INSTANCE_HELP, runInstance } from './main.js'
import { ALL_MIGRATIONS, isWrite, type SetupWorld } from './setup-kit.js'
import { EMPTY_SCHEMA_FILE } from './schema-file.js'

let pair: WorkerPair
beforeAll(async () => {
  pair = await openWorkerPair()
}, 60_000)
afterAll(async () => {
  await pair.dispose()
})
afterEach(async () => {
  cleanup()
  await pair.reset()
})

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const KEYS = ['AUTH_SECRET', 'CREDENTIALS_KEY', 'OAUTH_STATE_SECRET']
const ORG = '01a222c7-a1ae-7367-874a-d20da57a01a6'

interface Opts extends WorldOpts {
  /** What `/health` shows as the attached schema file; a function reads it at each request (a deploy changes it). */
  digest?: () => string | null
}
/**
 * The button's world, as the installer's own suites build it, plus what an installed instance answers that an install does not: the schema digest on `/health`, and the key-less smoke's answers. A deploy that attached a schema file
 * (the generated config's directory held one) makes the digest the attached file's.
 */
function world(o: Opts = {}): SetupWorld & { digest: { value: string | null } } {
  const digest = { value: null as string | null }
  let s: SetupWorld
  const intercept: WorldOpts['intercept'] = (args) => {
    const own = o.intercept?.(args)
    if (own) return own
    if (args[0] === 'deploy') {
      const staged = s.w.wrangler.at(-1)?.staged?.module ?? null
      digest.value =
        staged === null || staged === EMPTY_SCHEMA_FILE ? null : createHash('sha256').update(staged).digest('hex')
      return undefined
    }
    // The schema apply: `d1 execute --file` (no `--command`).
    if (args[0] === 'd1' && args[1] === 'execute' && args.includes('--file'))
      return { status: 0, stdout: '[]', stderr: '' }
    return undefined
  }
  const fetchOver = (url: string): Response | undefined => {
    const over = o.interceptFetch?.(url)
    if (over) return over
    if (!url.startsWith(`https://${HOST}`)) return undefined
    const path = new URL(url).pathname
    if (path === '/auth/claim') return json(200, { claimable: true })
    if (path === '/health') {
      if (s.sim.deployed === null) return undefined
      const migrated = ALL_MIGRATIONS.every((n) => s.sim.applied?.includes(n))
      const shown = o.digest ? o.digest() : digest.value
      return json(200, {
        status: 'ok',
        version: s.sim.deployed.version,
        ...(s.sim.deployed.commit ? { commit: s.sim.deployed.commit } : {}),
        initialised: true,
        migrations: { status: migrated ? 'current' : 'behind' },
        ...(shown === null ? {} : { schema: { digest: shown } }),
      })
    }
    if (path === '/openapi.json') return json(404, { error: { code: 'not_found', message: 'not found' } })
    return json(401, { error: { code: 'unauthorized', message: 'unauthorized' } })
  }
  s = kitWorld(pair, {
    ...o,
    intercept,
    interceptFetch: fetchOver,
  })
  return Object.assign(s, { digest })
}

const depsFor = (s: SetupWorld, cwd: string, env: Record<string, string | undefined> = {}) => ({
  ...s.w.deps,
  cwd,
  env: { ...s.w.deps.env, ...env },
})
const BUILD = { WORKERS_CI: '1', WORKERS_CI_BRANCH: 'main', VIBASE_PRODUCTION_BRANCH: 'main' }
const deploy = (
  s: SetupWorld,
  clone: { dir: string },
  argv: string[] = [],
  env: Record<string, string | undefined> = {},
) => runDeployCommand(argv, depsFor(s, clone.dir, env))
const wranglerWrites = (s: SetupWorld) =>
  s.w.wrangler.map((c) => c.args).filter((a) => isWrite(a) || a.includes('--file'))
const deployedByWrangler = (s: SetupWorld) => s.w.wrangler.filter((c) => c.args[0] === 'deploy').length

/** The Worker's own vars as the installer builds them: what an installed instance's Worker carries. */
async function ownVars(): Promise<Record<string, string>> {
  const s = world()
  return (await preflight({ config: mkClone().config, dryRun: true }, s.w.deps)).record.vars
}
/** An installed clone's instance: this build live, migrated, the instance keys on the Worker; `over` changes it. */
async function installedSim(over: Partial<SetupWorld['sim']> = {}): Promise<Partial<SetupWorld['sim']>> {
  const s0 = world()
  return {
    ...ownBuild(s0, await ownVars()),
    applied: [...ALL_MIGRATIONS],
    controlApplied: [...CONTROL_ALL],
    secrets: [...KEYS],
    // The install finished: the bootstrap step's marker, on both databases (the control one as the setup kit's mirror of the control database).
    marker: { organization_id: ORG, auth_provider: 'better-auth', auth_org_id: WORKER, organizations: 1 },
    controlOrg: ORG,
    ...over,
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
describe('1. routing (matrix)', () => {
  const setupNamed = /vibase-server setup/

  it('a clone with nothing live: the install steps run, and the run ends in the installed path (exit 0)', async () => {
    const s = world()
    const clone = mkClone()
    expect(await deploy(s, clone), s.w.all()).toBe(0)
    const verbs = wranglerWrites(s).map((a) =>
      a[0] === 'd1' ? `${a[0]} ${a[1]} ${a[2]}` : a[0] === 'secret' ? 'secret bulk' : a[0],
    )
    expect(verbs).toContain('d1 migrations apply')
    expect(verbs).toContain('deploy')
    expect(verbs).toContain('secret bulk')
    expect(s.sim.deployed).not.toBeNull()
    expect(s.w.out.join('\n')).toContain('vibase-server deploy: done')
    expect(s.w.out.join('\n')).toContain(`https://${HOST}/app/setup`)
    // the installed path ran after it: the runner's own first line
    expect(s.w.out.join('\n')).toMatch(/package: vibase-server\//)
  })

  it('a clone with an unfinished install: it resumes (the bootstrap runs, the Worker is not deployed again)', async () => {
    const s = world({
      sim: await installedSim({ secrets: [], marker: null, controlOrg: null }),
    })
    const clone = mkClone()
    expect(s.sim.marker).toBeNull()
    expect(await deploy(s, clone), s.w.all()).toBe(0)
    expect(s.sim.marker).not.toBeNull()
    expect(deployedByWrangler(s)).toBe(0)
    expect(s.sim.bulk.length).toBeGreaterThan(0)
    expect(s.w.out.join('\n')).toContain('vibase-server deploy: done')
  })

  it('an install that stopped at the secrets step (marker on both databases, AUTH_SECRET missing) resumes: AUTH_SECRET is put and the install finishes', async () => {
    const s = world({ sim: await installedSim({ secrets: ['CREDENTIALS_KEY', 'OAUTH_STATE_SECRET'] }) })
    const clone = mkClone()
    expect(await deploy(s, clone), s.w.all()).toBe(0)
    expect(s.w.out.join('\n')).toContain('vibase-server deploy: done')
    expect(s.sim.bulk.flatMap((b) => Object.keys(b))).toContain('AUTH_SECRET')
    expect(deployedByWrangler(s)).toBe(0)
  })

  describe('a clone that is installed, each finding of the guard: the upgrade runner (nothing to change, so nothing to do)', () => {
    const cases: [string, () => Promise<Partial<SetupWorld['sim']>>][] = [
      // No bootstrap marker in either: only the guard's finding makes the clone installed.
      ['an owner', async () => installedSim({ ...OWNER, marker: null, controlOrg: null })],
      ['a custom object', async () => installedSim({ crmDdl: [OBJECT_DDL], marker: null, controlOrg: null })],
    ]
    for (const [name, sim] of cases)
      it(name, async () => {
        const s = world({ sim: await sim() })
        const clone = mkClone()
        const before = snapshot(clone.dir)
        expect(await deploy(s, clone), s.w.all()).toBe(0)
        expect(s.w.out.join('\n')).toMatch(/package: vibase-server\//)
        expect(s.w.out.join('\n')).toContain('plan: nothing to do')
        expect(s.w.out.join('\n')).not.toContain('vibase-server deploy: acme-crm')
        expect(s.sim.opened).toEqual([])
        expect(wranglerWrites(s)).toEqual([])
        expect(snapshot(clone.dir)).toEqual(before)
      })
    it('another build of the Worker (a moved pin)', async () => {
      const s = world({
        sim: await installedSim({ deployed: { version: '0.0.9', commit: '1111111' }, applied: ['0001_a.sql'] }),
      })
      const clone = mkClone()
      expect(await deploy(s, clone), s.w.all()).toBe(0)
      expect(s.w.out.join('\n')).toMatch(/plan: live 0\.0\.9 -> package/)
      expect(s.sim.deployed?.version).toBe(release(s).version)
    })
  })

  describe('refusals, each before any remote write (none is even read)', () => {
    const initFile = `${JSON.stringify({ env: 'demo', stage: 'init', workers_dev: true, auth: 'better-auth' })}\n`
    const untouched = (s: SetupWorld) => {
      expect(s.w.wrangler).toEqual([])
      expect(s.w.fetchUrls).toEqual([])
      expect(wranglerWrites(s)).toEqual([])
    }
    it('an init-shaped vibase.json in a CLI folder: refused, naming setup', async () => {
      const s = world()
      const dir = mkTmp('ops1044-folder-')
      writeFileSync(join(dir, 'vibase.json'), initFile)
      expect(await deploy(s, { dir })).toBe(2)
      expect(s.w.err.join('\n')).toMatch(setupNamed)
      untouched(s)
    })
    it('an init-shaped vibase.json in a clone: refused, naming setup', async () => {
      const s = world()
      const clone = mkClone()
      writeFileSync(join(clone.dir, 'vibase.json'), initFile)
      expect(await deploy(s, clone)).toBe(2)
      expect(s.w.err.join('\n')).toMatch(setupNamed)
      untouched(s)
    })
    it('a CLI folder with no live instance: refused naming setup, nothing written', async () => {
      const s = world({ secrets: true })
      writeFileSync(
        s.w.settingsPath,
        JSON.stringify(validSettings({ env: 'demo', worker: WORKER, api_host: HOST, workers_dev: true })),
      )
      expect(s.sim.deployed).toBeNull()
      expect(await runDeployCommand([], s.w.deps)).toBe(2)
      expect(s.w.err.join('\n')).toMatch(setupNamed)
      expect(s.w.err.join('\n')).toMatch(/no live instance/)
      expect(wranglerWrites(s)).toEqual([])
    })
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
describe('2. an installed clone through the upgrade runner', () => {
  it('a moved pin: migrations, deploy, verify, on the in-memory record; the clone is byte-identical afterwards', async () => {
    const s = world({
      sim: await installedSim({ deployed: { version: '0.0.9', commit: '1111111' }, applied: ['0001_a.sql'] }),
    })
    const clone = mkClone()
    const before = snapshot(clone.dir, s.w.deps.homedir)
    expect(await deploy(s, clone, ['--yes']), s.w.all()).toBe(0)
    const out = s.w.out.join('\n')
    expect(out).toMatch(/\[crm\] .*0002_b\.sql|migrations to apply/)
    expect(out).toContain('crm: applied')
    expect(out).toContain('deploy: ')
    expect(out).toMatch(/verify: .* is at /)
    expect(out).toMatch(/deployed .* to /)
    expect(s.sim.deployed?.version).toBe(release(s).version)
    expect(snapshot(clone.dir, s.w.deps.homedir)).toEqual(before)
  })

  it('a newer live version is refused (exit 2) with nothing written, the clone untouched', async () => {
    const s = world({ sim: await installedSim({ deployed: { version: '9.9.9', commit: '1111111' } }) })
    const clone = mkClone()
    const before = snapshot(clone.dir)
    expect(await deploy(s, clone)).toBe(2)
    expect(s.w.err.join('\n')).toMatch(/the instance runs 9\.9\.9/)
    expect(wranglerWrites(s)).toEqual([])
    expect(snapshot(clone.dir)).toEqual(before)
  })

  it('the same version with another build is refused (exit 2), as upgrade does', async () => {
    const s = world({ sim: await installedSim({ deployed: { version: release(world()).version, commit: 'deadbee' } }) })
    const clone = mkClone()
    const before = snapshot(clone.dir)
    expect(await deploy(s, clone)).toBe(2)
    expect(s.w.err.join('\n')).toMatch(/same version, different build/)
    expect(wranglerWrites(s)).toEqual([])
    expect(snapshot(clone.dir)).toEqual(before)
  })

  it('a failed step is exit 3 and leaves the clone byte-identical too', async () => {
    const s = world({
      sim: await installedSim({
        deployed: { version: '0.0.9', commit: '1111111' },
        applied: ['0001_a.sql'],
        failApply: true,
      }),
    })
    const clone = mkClone()
    const before = snapshot(clone.dir)
    expect(await deploy(s, clone, ['--yes'])).toBe(3)
    expect(s.w.err.join('\n')).toMatch(/migrate crm failed/)
    expect(snapshot(clone.dir)).toEqual(before)
  })

  it('in a build the credentials come from the environment alone (no secrets file is read or needed)', async () => {
    const s = world({ sim: await installedSim() })
    const clone = mkClone()
    expect(await deploy(s, clone, [], BUILD), s.w.all()).toBe(0)
    expect(s.w.out.join('\n')).toContain('plan: nothing to do')
    for (const c of s.w.wrangler) expect(c.env.CLOUDFLARE_API_TOKEN).toBe(TOKEN)
  })

  it('outside a build the folder rule applies: the clone own .env holds the credentials, the process environment none', async () => {
    const s = world({
      sim: await installedSim(),
      env: { CLOUDFLARE_ACCOUNT_ID: undefined, CLOUDFLARE_API_TOKEN: undefined },
    })
    const clone = mkClone()
    const envFile = join(clone.dir, '.env')
    writeFileSync(envFile, `CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}\nCLOUDFLARE_API_TOKEN=${TOKEN}\n`)
    chmodSync(envFile, 0o600)
    const before = snapshot(clone.dir)
    expect(await deploy(s, clone), s.w.all()).toBe(0)
    expect(s.w.out.join('\n')).toContain('plan: nothing to do')
    expect(snapshot(clone.dir)).toEqual(before)
    // and in a build the same absence is the build's message
    const b = world({ env: { CLOUDFLARE_ACCOUNT_ID: undefined, CLOUDFLARE_API_TOKEN: undefined } })
    expect(await deploy(b, mkClone(), [], BUILD)).toBe(2)
    expect(b.w.err.join('\n')).toMatch(/set CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN in the environment/)
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
describe('3. a current build with something changed (the clone cases)', () => {
  const sha = (text: string) => createHash('sha256').update(text).digest('hex')

  it('the schema file differs from /health: the schema is applied and the Worker deployed (exit 0), then the digest is live', async () => {
    const s = world({ sim: await installedSim({ ...OWNER }) })
    const clone = mkClone({ schema: DECLARED })
    expect(await deploy(s, clone, ['--yes']), s.w.all()).toBe(0)
    expect(s.sim.opened).toEqual([])
    const out = s.w.out.join('\n')
    expect(out).toMatch(/the server is deployed again: the schema file differs/)
    expect(out).toContain('apply: ')
    expect(deployedByWrangler(s)).toBe(1)
    expect(s.digest.value).toBe(sha(DECLARED))
    // run again: the same file is now what /health shows
    s.w.out.length = 0
    s.w.wrangler.length = 0
    expect(await deploy(s, clone, ['--yes']), s.w.all()).toBe(0)
    expect(s.w.out.join('\n')).toContain('plan: nothing to do')
    expect(wranglerWrites(s)).toEqual([])
  })

  it('a Worker setting this folder would deploy differs from the live one (not drift): the Worker is deployed', async () => {
    const s = world({ sim: await installedSim({ deployedConfig: { compatibility_date: '2020-01-01' } }) })
    const clone = mkClone()
    expect(await deploy(s, clone, ['--yes']), s.w.all()).toBe(0)
    expect(s.w.out.join('\n')).toMatch(/the Worker's settings differ from the live one: compatibility_date/)
    expect(deployedByWrangler(s)).toBe(1)
  })

  it('both equal: nothing to do and no wrangler write; no file in the folder and none on /health is the same', async () => {
    const s = world({ sim: await installedSim() })
    const clone = mkClone({ schema: EMPTY_SCHEMA_FILE })
    expect(await deploy(s, clone), s.w.all()).toBe(0)
    expect(s.w.out.join('\n')).toContain('plan: nothing to do')
    expect(wranglerWrites(s)).toEqual([])
    expect(s.sim.opened).toEqual([])
    const empty = world({ sim: await installedSim() })
    expect(await deploy(empty, mkClone()), empty.w.all()).toBe(0)
    expect(empty.w.out.join('\n')).toContain('plan: nothing to do')
    expect(wranglerWrites(empty)).toEqual([])
    expect(empty.sim.opened).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
describe('4. a finished install, nothing changed; a first install with a schema file', () => {
  it('after an install with no owner yet the same command resumes the install (1047.10): every step ok, no Worker deploy, no secret put, the claim address last', async () => {
    const s = world()
    const clone = mkClone()
    expect(await deploy(s, clone), s.w.all()).toBe(0)
    s.sim.deployedVars =
      (await preflight({ config: clone.config, dryRun: true }, s.w.deps).catch(() => null))?.record.vars ??
      s.sim.deployedVars
    s.w.out.length = 0
    s.w.err.length = 0
    s.w.wrangler.length = 0
    s.sim.opened.length = 0
    s.sim.bulk.length = 0
    expect(await deploy(s, clone), s.w.all()).toBe(0)
    expect(deployedByWrangler(s)).toBe(0)
    expect(s.sim.bulk).toEqual([])
    expect(s.w.out.at(-1)).toBe(`https://${HOST}/app/setup`)
    expect(s.w.out.join('\n')).toContain('vibase-server deploy: done')
  })

  it('a first install with a schema file: the install, then the schema apply (and its Worker deploy), in one run', async () => {
    const s = world()
    const clone = mkClone({ schema: DECLARED })
    expect(await deploy(s, clone), s.w.all()).toBe(0)
    const out = s.w.out.join('\n')
    expect(out.indexOf('vibase-server deploy: done')).toBeGreaterThan(-1)
    expect(out.indexOf('apply: ')).toBeGreaterThan(out.indexOf('vibase-server deploy: done'))
    expect(s.digest.value).toBe(createHash('sha256').update(DECLARED).digest('hex'))
    // the install's deploy came first, the schema's Worker deploy second
    expect(deployedByWrangler(s)).toBe(2)
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
describe('5. instance keys with no secrets file', () => {
  const missing = ['CREDENTIALS_KEY', 'OAUTH_STATE_SECRET']
  const keyed = async (over: Partial<Opts> = {}) =>
    world({ sim: await installedSim({ secrets: ['AUTH_SECRET'], owners: 1 }), ...over })

  it('the due keys go to the Worker (one secret bulk), nothing is written under the clone, the home or the temp dir, and no value is printed', async () => {
    const s = await keyed()
    const clone = mkClone()
    const before = snapshot(clone.dir, s.w.deps.homedir, s.w.tmpRoot)
    expect(await deploy(s, clone, ['--yes']), s.w.all()).toBe(0)
    expect(s.sim.bulk).toHaveLength(1)
    expect(Object.keys(s.sim.bulk[0]!).sort()).toEqual(missing)
    expect(snapshot(clone.dir, s.w.deps.homedir, s.w.tmpRoot)).toEqual(before)
    for (const v of Object.values(s.sim.bulk[0]!)) expect(s.w.all()).not.toContain(v)
    expect(s.w.out.join('\n')).toContain('instance key to put: CREDENTIALS_KEY (generated into the Worker)')
    expect(s.w.out.join('\n')).toContain('instance keys: put OAUTH_STATE_SECRET, CREDENTIALS_KEY')
  })

  it('a failed put never prints a generated value: wrangler echoing its input is masked', async () => {
    const s = await keyed()
    // The runner echoes the bulk payload in its error output.
    const base = s.w.deps.runWrangler
    s.w.deps.runWrangler = (args, o) =>
      args[0] === 'secret' && args[1] === 'bulk'
        ? { status: 1, stdout: '', stderr: `refused: ${o.input}` }
        : base(args, o)
    const clone = mkClone()
    expect(await deploy(s, clone, ['--yes'])).toBe(3)
    const said = s.w.err.join('\n')
    expect(said).toContain('wrangler secret bulk failed')
    expect(said).toContain('***')
    expect(said).not.toMatch(/[A-Za-z0-9+/]{43}=/)
    expect(said).toContain('no value was kept')
  })
})

describe('7 (clone). a Workers Build of a button clone on another branch deploys nothing', () => {
  const OTHER = { WORKERS_CI: '1', WORKERS_CI_BRANCH: 'e2e-preview', VIBASE_PRODUCTION_BRANCH: 'main' }
  const line =
    "e2e-preview is not the production branch (main): nothing was deployed. Turn off preview builds in the Worker's Builds settings to stop these checks."

  it('nothing live: the install plan, the line, exit 2, no wrangler write, nothing installed', async () => {
    const s = world()
    expect(await deploy(s, mkClone(), [], OTHER), s.w.all()).toBe(2)
    expect(s.w.out.join('\n')).toMatch(/vibase-server deploy: acme-crm \(env acme-crm\): first install/)
    expect(s.w.out.join('\n')).toContain('dry run: nothing was written')
    expect(s.w.out.at(-1)).toBe(line)
    expect(wranglerWrites(s)).toEqual([])
    expect(s.sim.opened).toEqual([])
    expect(s.sim.deployed).toBeNull()
  })
  it('installed with a moved pin: the runner plan, the line, exit 2, no wrangler write, the instance untouched', async () => {
    const s = world({
      sim: await installedSim({ deployed: { version: '0.0.9', commit: '1111111' }, applied: ['0001_a.sql'] }),
    })
    expect(await deploy(s, mkClone(), [], OTHER), s.w.all()).toBe(2)
    expect(s.w.out.join('\n')).toMatch(/plan: live 0\.0\.9 -> package/)
    expect(s.w.out.join('\n')).toContain('dry run: nothing was changed')
    expect(s.w.out.at(-1)).toBe(line)
    expect(wranglerWrites(s)).toEqual([])
    expect(s.sim.deployed?.version).toBe('0.0.9')
  })
  it('an unset WORKERS_CI_BRANCH says only that the building branch is unknown (exit 2)', async () => {
    const s = world()
    expect(await deploy(s, mkClone(), [], { WORKERS_CI: '1', VIBASE_PRODUCTION_BRANCH: 'main' })).toBe(2)
    expect(s.w.err.join('\n')).toContain(
      'cannot tell which branch is building (WORKERS_CI_BRANCH is not set): nothing was deployed',
    )
    expect(s.w.err.join('\n')).not.toContain('set VIBASE_PRODUCTION_BRANCH')
    expect(s.w.wrangler).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
describe('8. the command surface', () => {
  const io = (env: Record<string, string | undefined> = {}) => {
    const out: string[] = []
    const err: string[] = []
    return { out, err, io: { stdout: (t: string) => void out.push(t), stderr: (t: string) => void err.push(t), env } }
  }
  it('an unknown flag is refused with the usage line (exit 2), before anything is read', async () => {
    const s = world()
    expect(await runDeployCommand(['--bogus'], depsFor(s, mkClone().dir))).toBe(2)
    expect(s.w.err.join('\n')).toMatch(
      /usage: vibase-server deploy \[--dry-run\] \[--yes\] \[--prune\] \[--adopt-drift \| --discard-drift\] \[--allow-dirty\] \[--secrets-file <path>\]/,
    )
    expect(s.w.wrangler).toEqual([])
    // --allow-dirty is the guard's: main.ts takes it out before any parser (dirty-guard.test.ts), so a parser handed it raw still refuses it; and the two drift flags exclude each other
    expect(await runDeployCommand(['--allow-dirty'], depsFor(s, mkClone().dir))).toBe(2)
    expect(await runDeployCommand(['--adopt-drift', '--discard-drift'], depsFor(s, mkClone().dir))).toBe(2)
  })

  it('exit codes: 0 done (above), 2 refused, 3 a step failed after a change began', async () => {
    const s = world({
      intercept: (args) => (args[0] === 'deploy' ? { status: 1, stdout: '', stderr: 'deploy blew up' } : undefined),
    })
    expect(await deploy(s, mkClone())).toBe(3)
    expect(s.w.err.join('\n')).toMatch(/vibase-server deploy: deploy failed/)
  })

  it('the help names deploy (the usage line and what it does), also for `help` and `help deploy`', async () => {
    expect(INSTANCE_HELP).toMatch(
      /vibase-server deploy \[--dry-run\] \[--yes\] \[--prune\] \[--adopt-drift \| --discard-drift\] \[--allow-dirty\] \[--secrets-file <path>\]/,
    )
    const at = INSTANCE_HELP.indexOf('vibase-server deploy [--dry-run]')
    const entry = INSTANCE_HELP.slice(at, INSTANCE_HELP.indexOf('vibase-server upgrade [--dry-run]'))
    expect(entry).toMatch(/WORKERS_CI/)
    expect(entry).toMatch(/VIBASE_PRODUCTION_BRANCH/)
    expect(entry).toMatch(/Exit 0/)
    for (const argv of [['help'], ['help', 'deploy']]) {
      const r = io()
      expect(await runInstance(argv, r.io, world().w.pkg.dir)).toBe(0)
      expect(r.out.join('')).toContain('vibase-server deploy')
    }
  })

  it('the entry runs deploy from a clone with no instance folder (no folder-copy check), and refuses a bad flag with exit 2', async () => {
    const r = io()
    const s = world()
    const code = await runInstance(['deploy', '--bogus'], r.io, s.w.pkg.dir, { ...s.w.deps, cwd: mkClone().dir })
    expect(code).toBe(2)
    expect(s.w.err.join('')).toMatch(/usage: vibase-server deploy/)
    expect(s.w.err.join('')).not.toMatch(/is not installed|is not the instance folder/)
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
describe("OPS1047 group 4: a clone's own settings (vibase.json holding only transactional_email; 1044.25)", () => {
  const settingsOf = (clone: { dir: string }, body: unknown) =>
    writeFileSync(join(clone.dir, 'vibase.json'), typeof body === 'string' ? body : `${JSON.stringify(body)}\n`)
  const SENDER = { transactional_email: { from: 'invites@example.com' } }
  const lastDeployConfig = (s: SetupWorld) =>
    JSON.parse(s.w.wrangler.filter((c) => c.args[0] === 'deploy').at(-1)!.configText!) as Record<string, any>
  const untouched = (s: SetupWorld) => {
    expect(s.w.wrangler).toEqual([])
    expect(s.w.fetchUrls).toEqual([])
    expect(wranglerWrites(s)).toEqual([])
  }

  it('the sender reaches the Worker a clone deploys: an installed clone on a current build deploys it (D5 a), the clone stays byte-identical', async () => {
    const s = world({ sim: await installedSim() })
    const clone = mkClone()
    settingsOf(clone, SENDER)
    const before = snapshot(clone.dir)
    expect(await deploy(s, clone, ['--yes']), s.w.all()).toBe(0)
    expect(deployedByWrangler(s)).toBe(1)
    expect(s.w.out.join('\n')).toMatch(/the Worker's settings differ from the live one:/)
    const config = lastDeployConfig(s)
    expect(config.vars.AUTH_EMAIL_FROM).toBe('invites@example.com')
    expect(JSON.stringify(config)).toContain('"EMAIL"')
    expect(snapshot(clone.dir)).toEqual(before)
  })

  it('a first install deploys the sender in its own config', async () => {
    const s = world()
    const clone = mkClone()
    settingsOf(clone, SENDER)
    expect(await deploy(s, clone), s.w.all()).toBe(0)
    expect(lastDeployConfig(s).vars.AUTH_EMAIL_FROM).toBe('invites@example.com')
  })

  it('{} is as no file: nothing to do, no Worker deploy', async () => {
    const s = world({ sim: await installedSim() })
    const clone = mkClone()
    settingsOf(clone, '{}\n')
    expect(await deploy(s, clone), s.w.all()).toBe(0)
    expect(s.w.out.join('\n')).toContain('plan: nothing to do')
    expect(deployedByWrangler(s)).toBe(0)
    expect(wranglerWrites(s)).toEqual([])
  })

  it.each([
    ['an unknown key, named', { transactional_email: SENDER.transactional_email, foo: 1 }, /unknown key "foo"/],
    ['a key of the full record, named', { vars: {} }, /unknown key "vars"/],
    [
      'an init key, naming setup',
      { env: 'demo', transactional_email: SENDER.transactional_email },
      /"env"[\s\S]*vibase-server setup/,
    ],
    [
      'the init file itself, naming setup',
      { env: 'demo', stage: 'init', workers_dev: true, auth: 'better-auth' },
      /vibase-server setup/,
    ],
    ['a sender that is not an address', { transactional_email: { from: 'nobody' } }, /bare email address/],
    ['a sender with a stray key', { transactional_email: { from: 'a@b.example', to: 'x' } }, /transactional_email\.to/],
    ['text that is not JSON', '{ nope', /not valid JSON/],
  ])('refused before any remote read, with a sentence: %s', async (_n, body, needle) => {
    const s = world({ sim: await installedSim() })
    const clone = mkClone()
    settingsOf(clone, body)
    const before = snapshot(clone.dir)
    expect(await deploy(s, clone, ['--yes'])).toBe(2)
    expect(s.w.err.join('\n')).toMatch(needle)
    untouched(s)
    expect(snapshot(clone.dir)).toEqual(before)
  })

  it('through the program: deploy routes the clone (no folder-copy refusal), and every other command in the folder refuses with a sentence, not a crash', async () => {
    const clone = mkClone()
    settingsOf(clone, SENDER)
    const s = world({ sim: await installedSim() })
    const io = { stdout: () => {}, stderr: () => {}, env: s.w.deps.env }
    // No installed copy of the package beside the clone: a folder's command would be refused for it, a clone's deploy runs from the build's own.
    const deps = { ...depsFor(s, clone.dir), folderPackageDir: () => null }
    expect(await runInstance(['deploy', '--dry-run'], io, s.w.pkg.dir, deps), s.w.all()).toBe(0)
    expect(s.w.err.join('\n')).not.toMatch(/folder's copy|not installed/)
    for (const argv of [
      ['upgrade'],
      ['redeploy'],
      ['status'],
      ['setup'],
      ['change-host', '--api-host', 'a.example.com'],
    ]) {
      const o = world({ sim: await installedSim() })
      let code: number
      try {
        code = await runInstance(
          argv,
          { stdout: () => {}, stderr: () => {}, env: o.w.deps.env },
          o.w.pkg.dir,
          depsFor(o, clone.dir),
        )
      } catch (e) {
        throw new Error(`${argv.join(' ')} crashed in a clone-settings folder: ${e instanceof Error ? e.message : e}`)
      }
      expect(code, argv.join(' ')).toBe(2)
      expect(o.w.err.join('\n').length, argv.join(' ')).toBeGreaterThan(10)
    }
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
describe('OPS1047 group 5: drift in a build (1044.27)', () => {
  const driftedClone = async () => {
    const s = world({ sim: await installedSim({ deployedConfig: { observability: { enabled: false } } }) })
    const clone = mkClone()
    // An overrides file exists (a clone made from this template has one), so drift is refused rather than seeded.
    writeFileSync(join(clone.dir, 'wrangler.overrides.jsonc'), '{}\n')
    return { s, clone }
  }

  it('in a build: refused (exit 2) before any write, naming the key, the live value and the line to commit in wrangler.overrides.jsonc', async () => {
    const { s, clone } = await driftedClone()
    const before = snapshot(clone.dir)
    expect(await deploy(s, clone, [], BUILD)).toBe(2)
    const err = s.w.err.join('\n')
    expect(err).toContain('observability: live disabled, this deploy {"enabled":true}')
    expect(err).toContain('commit this in wrangler.overrides.jsonc')
    expect(err).toContain('"observability": {"enabled":false}')
    expect(err).toContain('undo the change in the dashboard')
    expect(err).not.toMatch(/--adopt-drift|--discard-drift/)
    expect(wranglerWrites(s)).toEqual([])
    expect(s.sim.opened).toEqual([])
    expect(snapshot(clone.dir)).toEqual(before)
  })

  it("outside a build the message is today's, with its flags", async () => {
    const { s, clone } = await driftedClone()
    expect(await deploy(s, clone, ['--yes'])).toBe(2)
    const err = s.w.err.join('\n')
    expect(err).toContain('run again with --adopt-drift to keep the live value')
    expect(err).not.toContain('commit this in')
  })

  it.each(['--adopt-drift', '--discard-drift'])(
    '%s is refused in a build, on deploy and on upgrade, before anything is read',
    async (flag) => {
      for (const command of ['deploy', 'upgrade']) {
        const { s, clone } = await driftedClone()
        const err: string[] = []
        const io = { stdout: () => {}, stderr: (t: string) => void err.push(t), env: { ...s.w.deps.env, ...BUILD } }
        expect(await runInstance([command, flag], io, s.w.pkg.dir, depsFor(s, clone.dir, BUILD)), command).toBe(2)
        expect(err.join(''), command).toMatch(new RegExp(`${flag} is for the CLI`))
        expect(s.w.wrangler, command).toEqual([])
        expect(s.w.fetchUrls, command).toEqual([])
      }
    },
  )

  it('outside a build the flags are accepted: --adopt-drift keeps the live value', async () => {
    const { s, clone } = await driftedClone()
    const io = { stdout: () => {}, stderr: () => {}, env: s.w.deps.env }
    const code = await runInstance(['deploy', '--adopt-drift', '--yes'], io, s.w.pkg.dir, depsFor(s, clone.dir))
    expect(s.w.err.join('\n')).not.toContain('is for the CLI')
    expect(code, s.w.all()).toBe(0)
  })
})
