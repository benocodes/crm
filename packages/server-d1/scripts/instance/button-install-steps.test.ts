// [[OPS241]] cycle 2 ([[OPS783]]): the Deploy button installer's steps and the registered command. Every case runs against the setup kit's fake wrangler and fake Cloudflare API with a real local pair of D1s behind the
// bootstrap, so the data a bootstrap leaves is read back from the databases, and the calls the installer makes are read back from the fake wrangler's record.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openWorkerPair, type WorkerPair } from '../../src/test/kit.js'
import { CONTROL_UUID, ACCOUNT, TOKEN, UUID, cleanup } from './test-kit.js'
import {
  BUCKET,
  CONTROL_NAME,
  DB_NAME,
  DECLARED,
  HOST,
  mkClone,
  PROGRAM,
  release,
  snapshot,
  type WorldOpts,
  WORKER,
  world as kitWorld,
} from './button-install-kit.js'
import { runButtonInstall } from './deploy.js'
import { runInstance, INSTANCE_HELP } from './main.js'
import { ALL_MIGRATIONS, type SetupWorld } from './setup-kit.js'
import { CONTROL_ALL } from './test-kit.js'
import { GENERATED_SECRETS } from './button-install-steps.js'
import type { InstanceDeps } from './types.js'

type Ran = { status: number; stdout: string; stderr: string }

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

const STEPS = ['migrate', 'bootstrap', 'deploy', 'secrets', 'verify'] as const
type StepId = (typeof STEPS)[number]
const ORG = '01a222c7-a1ae-7367-874a-d20da57a01a6'
const URL_BASE = `https://${HOST}`
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** What the button's world adds to the setup kit's: the Worker's `/auth/claim` (claimable by default) and a way to break one read. */
interface Opts extends WorldOpts {
  claim?: boolean | 'down' | 'bad-body'
  /** Overrides one `/auth/claim` read; `undefined` falls through to `claim`. */
  interceptClaim?: () => Response | undefined
  /** Overrides `/health` (called with the answer the Worker would give). */
  health?: (body: Record<string, unknown>) => Response | undefined
}
function world(o: Opts = {}): SetupWorld {
  let s: SetupWorld
  const base = (url: string): Response | undefined => {
    if (url.endsWith('/auth/claim')) {
      const overridden = o.interceptClaim?.()
      if (overridden) return overridden
      if (o.claim === 'down') throw new TypeError('fetch failed')
      if (o.claim === 'bad-body') return json(200, { nope: true })
      return json(200, { claimable: o.claim !== false })
    }
    if (url.endsWith('/health') && o.health && s.sim.deployed !== null) {
      const rel = release(s)
      const migrated = ALL_MIGRATIONS.every((n) => s.sim.applied?.includes(n))
      return o.health({
        status: 'ok',
        version: s.sim.deployed.version,
        commit: s.sim.deployed.commit ?? rel.commit,
        migrations: { status: migrated ? 'current' : 'behind' },
      })
    }
    return o.interceptFetch?.(url)
  }
  s = kitWorld(pair, { ...o, interceptFetch: base })
  return s
}

const run = (s: SetupWorld, clone: { config: string }, extra: string[] = [], deps: InstanceDeps = s.w.deps) =>
  runButtonInstall(['--config', clone.config, ...extra], deps)

/** Which step a recorded wrangler call (or the world's own calls) belongs to. */
const callStep = (args: string[]): StepId | null => {
  const j = ` ${args.join(' ')} `
  if (args[0] === 'deploy') return 'deploy'
  if (args[0] === 'secret') return 'secrets'
  if (j.includes(' migrations apply ')) return 'migrate'
  if (args[0] === 'd1' && args[1] === 'execute') {
    const sql = args[args.indexOf('--command') + 1] ?? ''
    return /d1_migrations/.test(sql)
      ? 'migrate'
      : /from deployment|from control_deployment/.test(sql)
        ? 'bootstrap'
        : null
  }
  return null
}
const ran = (s: SetupWorld, from = 0): Set<StepId> => {
  const out = new Set<StepId>()
  for (const c of s.w.wrangler.slice(from)) {
    const st = callStep(c.args.filter((a, i, all) => all[i - 1] !== '-c' && a !== '-c'))
    if (st && !(st === 'secrets' && false)) out.add(st)
  }
  return out
}
const wranglerCalls = (s: SetupWorld, from = 0) => s.w.wrangler.slice(from).map((c) => c.args)
const rowsOf = (s: SetupWorld) => s.rows()

/** A claimed deploy: the instance ends as `setup` leaves it, read from the databases and the fake account. */
async function leftBehind(s: SetupWorld) {
  const org = (await pair.d1.prepare('select name from organizations').all()).results as { name: string }[]
  const marker = (await pair.d1.prepare('select auth_provider, auth_org_id from deployment').first()) as {
    auth_provider: string
    auth_org_id: string
  } | null
  const control = (await pair.control
    .prepare('select organization_id from control_deployment where singleton = 1')
    .first()) as { organization_id: string } | null
  const count = async (db: typeof pair.d1 | typeof pair.control, table: string) =>
    ((await db.prepare(`select count(*) as n from ${table}`).first()) as { n: number }).n
  const cli = (await pair.control.prepare('select client_id from auth_oauth_clients').all()).results as {
    client_id: string
  }[]
  return {
    orgs: org.map((o) => o.name),
    marker,
    control,
    cli: cli.map((c) => c.client_id),
    memberships: await count(pair.d1, 'memberships'),
    invitations: await count(pair.control, 'invitations'),
    users: await count(pair.control, 'auth_users'),
    s,
  }
}

/** Every file under the directories whose bytes hold `needle`. */
function filesHolding(needle: string, ...dirs: string[]): string[] {
  const hits: string[] = []
  const walk = (d: string) => {
    if (!existsSync(d)) return
    for (const n of readdirSync(d)) {
      const p = join(d, n)
      if (statSync(p).isDirectory()) walk(p)
      else if (readFileSync(p).includes(needle)) hits.push(p)
    }
  }
  for (const d of dirs) walk(d)
  return hits
}
const secretText = (s: SetupWorld): string =>
  [
    s.w.all(),
    ...s.w.wrangler.map((c) => JSON.stringify({ args: c.args, env: c.env })),
    ...s.w.fetchCalls.map((c) => JSON.stringify(c)),
  ].join('\n')

describe('1. a first install runs every step in order and leaves setup’s instance', () => {
  it('migrates control then CRM, bootstraps with no human, deploys the generated config, and ends with the claim URL', async () => {
    const s = world()
    const clone = mkClone()
    const cloneBefore = snapshot(clone.dir)
    // The probe is read from the CRM database's prepared statements: it must come before the first marker insert.
    const sqls: string[] = []
    const deps: InstanceDeps = {
      ...s.w.deps,
      openD1: async (o) => {
        const opened = await s.w.deps.openD1(o)
        return {
          ...opened,
          d1: new Proxy(opened.d1, {
            get(t, k, r) {
              if (k === 'prepare')
                return (sql: string) => {
                  sqls.push(sql)
                  return t.prepare(sql)
                }
              const v = Reflect.get(t, k, r)
              return typeof v === 'function' ? v.bind(t) : v
            },
          }),
        }
      },
    }
    expect(await run(s, clone, [], deps), s.w.all()).toBe(0)

    // The order of the steps, in the rows and in the calls.
    expect(rowsOf(s).map((r) => r.step)).toEqual([...STEPS])
    expect(rowsOf(s).map((r) => r.status)).toEqual(['update', 'create', 'update', 'create', 'ok'])
    const calls = wranglerCalls(s)
    const at = (pred: (a: string[]) => boolean) => calls.findIndex(pred)
    const applyControl = at((a) => a.includes('apply') && a.includes('CONTROL_DB'))
    const applyCrm = at((a) => a.includes('apply') && a.includes('DB') && !a.includes('CONTROL_DB'))
    expect(applyControl).toBeGreaterThanOrEqual(0)
    expect(applyCrm).toBeGreaterThan(applyControl)
    const deployAt = at((a) => a[0] === 'deploy')
    expect(deployAt).toBeGreaterThan(applyCrm)
    expect(at((a) => a[0] === 'secret' && a[1] === 'bulk')).toBeGreaterThan(deployAt)

    // The atomicity probe ran before the first marker.
    const probe = sqls.findIndex((q) => q.includes('__vibase_atomicity_probe'))
    const insert = sqls.findIndex((q, i) => i > probe && /insert into "?deployment"?/i.test(q))
    expect(probe).toBeGreaterThanOrEqual(0)
    expect(insert).toBeGreaterThan(probe)

    // setup's instance: the marker, the organisation named after the Worker, the control marker and the CLI client, no human.
    const left = await leftBehind(s)
    expect(left.marker).toEqual({ auth_provider: 'better-auth', auth_org_id: WORKER })
    expect(left.orgs).toEqual([WORKER])
    expect(left.control?.organization_id).toBeTruthy()
    expect(left.cli).toContain('vibase-cli')
    expect(left.memberships).toBe(0)
    expect(left.invitations).toBe(0)
    expect(left.users).toBe(0)

    // The deploy carries the generated config, never the clone's.
    const deploy = s.w.wrangler.find((c) => c.args[0] === 'deploy')!
    expect(deploy.args).toContain('--no-bundle')
    expect(deploy.args).toContain(`VERSION:${release(s).version}`)
    expect(deploy.args).toContain(`COMMIT:${release(s).commit}`)
    expect(deploy.configPath).not.toBeNull()
    expect(deploy.configPath!.startsWith(clone.dir)).toBe(false)
    expect(deploy.args.join(' ')).not.toContain(clone.dir)
    const cfg = JSON.parse(deploy.configText!) as Record<string, any>
    expect(cfg.name).toBe(WORKER)
    expect(cfg.d1_databases.map((d: any) => [d.binding, d.database_name, d.database_id])).toEqual([
      ['DB', DB_NAME, UUID],
      ['CONTROL_DB', CONTROL_NAME, CONTROL_UUID],
    ])
    expect(cfg.r2_buckets).toEqual([{ binding: 'BODIES', bucket_name: BUCKET }])
    expect(cfg.workflows[0].name).toBe(`vb-gmail-sync-${WORKER}`)
    expect(cfg.workflows.find((x: any) => x.binding === 'JOBS')).toEqual({
      binding: 'JOBS',
      name: `vb-jobs-${WORKER}`,
      class_name: 'JobWorkflow',
    })
    expect(cfg.vars.PUBLIC_BASE_URL).toBe(URL_BASE)
    expect(snapshot(clone.dir)).toEqual(cloneBefore)

    // The run ends with the setup address, alone on its line.
    expect(s.w.out.at(-1)).toBe(`${URL_BASE}/app/setup`)
    expect(s.w.err).toEqual([])
  })
})

/** The faults of group 2: how each is injected and into which step it falls. */
interface Fault {
  name: string
  step: StepId
  /** Whether the first run's deploy had landed when the fault fell. */
  deployed: boolean
  opts: (on: () => boolean) => Opts
  /** Sets `sim` flags (those that live there). */
  arm?: (s: SetupWorld) => void
  disarm?: (s: SetupWorld) => void
  /** Wraps deps (a fault in `openD1`). */
  deps?: (s: SetupWorld, on: () => boolean) => InstanceDeps
}
const FAULTS: Fault[] = [
  {
    name: 'migrate control',
    step: 'migrate',
    deployed: false,
    opts: () => ({}),
    arm: (s) => (s.sim.failControlApply = true),
    disarm: (s) => (s.sim.failControlApply = false),
  },
  {
    name: 'migrate CRM',
    step: 'migrate',
    deployed: false,
    opts: () => ({}),
    arm: (s) => (s.sim.failApply = true),
    disarm: (s) => (s.sim.failApply = false),
  },
  {
    name: 'bootstrap',
    step: 'bootstrap',
    deployed: false,
    opts: () => ({}),
    deps: (s, on) => ({
      ...s.w.deps,
      openD1: async (o) => {
        if (on()) throw new Error('the remote proxy refused')
        return s.w.deps.openD1(o)
      },
    }),
  },
  {
    name: 'deploy',
    step: 'deploy',
    deployed: false,
    opts: () => ({}),
    arm: (s) => (s.sim.failDeploy = true),
    disarm: (s) => (s.sim.failDeploy = false),
  },
  {
    name: 'the secret list',
    step: 'secrets',
    deployed: true,
    opts: (on) => ({
      intercept: (a): Ran | undefined =>
        on() && a[0] === 'secret' && a[1] === 'list' ? { status: 1, stdout: '', stderr: 'list refused' } : undefined,
    }),
  },
  {
    name: 'the secret put',
    step: 'secrets',
    deployed: true,
    opts: () => ({}),
    arm: (s) => (s.sim.failBulk = true),
    disarm: (s) => (s.sim.failBulk = false),
  },
  {
    name: '/health',
    step: 'verify',
    deployed: true,
    opts: (on) => ({ health: (b) => (on() ? new Response('', { status: 503 }) : json(200, b)) }),
  },
  {
    name: 'the claim read',
    step: 'verify',
    deployed: true,
    opts: (on) => ({ claim: on() ? 'down' : true }),
  },
]

describe('2. resume after a failure at each step (matrix)', () => {
  it.each(FAULTS)('$name: exit 3 naming the step, no later step run; a second run completes', async (f) => {
    let on = true
    // `claim` is read once per call, so a getter keeps it switchable.
    const o = f.opts(() => on)
    const s = world({
      ...o,
      get claim() {
        return o.claim === 'down' ? (on ? 'down' : true) : o.claim
      },
    } as Opts)
    const clone = mkClone()
    const deps = f.deps ? f.deps(s, () => on) : s.w.deps
    f.arm?.(s)

    // The first run.
    expect(await run(s, clone, [], deps), s.w.all()).toBe(3)
    expect(s.w.err.join('\n')).toContain(`${PROGRAM}${f.step} failed:`)
    const first = rowsOf(s)
    expect(first.at(-1)).toMatchObject({ step: f.step, status: 'fail' })
    const index = STEPS.indexOf(f.step)
    expect(first.map((r) => r.step)).toEqual(STEPS.slice(0, index + 1))
    const seen = ran(s)
    const hosts = s.w.fetchUrls.filter((u) => u.startsWith(URL_BASE))
    for (const later of STEPS.slice(index + 1)) {
      if (later === 'verify') expect(hosts, later).toEqual([])
      else expect(seen.has(later), `${later} ran after ${f.step} failed`).toBe(false)
    }
    if (f.step !== 'bootstrap') expect(s.w.openD1Calls.length === 0).toBe(index < 1)
    expect(f.deployed).toBe(seen.has('deploy') && s.sim.deployed !== null)

    // The second run, on the state the first left.
    on = false
    f.disarm?.(s)
    const mark = s.w.wrangler.length
    const outMark = s.w.out.length
    s.w.err.length = 0
    expect(await run(s, clone, [], f.deps ? f.deps(s, () => on) : s.w.deps), s.w.all()).toBe(0)
    const second = rowsOf(s).slice(first.length)
    expect(second.map((r) => r.step)).toEqual([...STEPS])
    expect(second.every((r) => r.status !== 'fail')).toBe(true)
    // The steps the first run finished report `ok` and do no work.
    for (const done of STEPS.slice(0, index)) expect(second.find((r) => r.step === done)!.status, done).toBe('ok')
    // Rule 2: a deploy that had landed is not made again; one that had not is.
    const deploys = wranglerCalls(s, mark).filter((a) => a[0] === 'deploy')
    if (f.deployed) {
      expect(deploys).toEqual([])
      expect(second.find((r) => r.step === 'deploy')!.status).toBe('ok')
    } else {
      expect(deploys).toHaveLength(1)
    }
    expect(s.w.out.slice(outMark).at(-1)).toBe(`${URL_BASE}/app/setup`)
    // The instance is whole.
    const left = await leftBehind(s)
    expect(left.orgs).toEqual([WORKER])
    expect(s.sim.secrets.sort()).toEqual([...GENERATED_SECRETS].sort())
    expect(s.w.all()).not.toContain(TOKEN)
  })
})

describe('3. secrets: only the absent ones are generated, none is replaced, read or printed', () => {
  const subsets = (names: readonly string[]): string[][] =>
    Array.from({ length: 2 ** names.length }, (_, mask) => names.filter((_n, i) => (mask >> i) & 1))
  it.each(subsets(GENERATED_SECRETS).map((present) => [present.join('+') || 'none', present] as const))(
    'on the Worker already: %s',
    async (_name, present) => {
      const s = world({ sim: { secrets: [...present, 'AUTH_GOOGLE_CLIENT_ID'] } })
      const clone = mkClone()
      expect(await run(s, clone), s.w.all()).toBe(0)
      const absent = GENERATED_SECRETS.filter((n) => !present.includes(n))
      const secretCalls = s.w.wrangler.filter((c) => c.args[0] === 'secret')
      // Nothing but a list and, when something is absent, one bulk put; the installed phase of the same run (deploy, [[OPS1047]]) lists once more and puts nothing.
      expect(secretCalls.map((c) => c.args[1])).toEqual(
        absent.length === 0 ? ['list', 'list'] : ['list', 'bulk', 'list'],
      )
      if (absent.length === 0) {
        expect(s.sim.bulk).toEqual([])
        return
      }
      expect(s.sim.bulk).toHaveLength(1)
      expect(Object.keys(s.sim.bulk[0]!).sort()).toEqual([...absent].sort())
      const bulk = secretCalls.find((c) => c.args[1] === 'bulk')!
      // The values go on stdin and nowhere else.
      expect(Object.keys(JSON.parse(bulk.input!)).sort()).toEqual([...absent].sort())
      for (const v of Object.values(s.sim.bulk[0]!)) {
        expect(v.length).toBeGreaterThanOrEqual(32)
        expect(secretText(s)).not.toContain(v)
        expect(filesHolding(v, s.w.tmpRoot, s.w.config, s.w.deps.homedir, clone.dir)).toEqual([])
      }
      for (const c of s.w.wrangler) if (c !== bulk) expect(c.input ?? '').not.toContain('{')
      expect(s.sim.secrets.sort()).toEqual(
        [...new Set([...present, 'AUTH_GOOGLE_CLIENT_ID', ...GENERATED_SECRETS])].sort(),
      )
    },
  )
  it('an unreadable list exits 3 at secrets with no bulk call and nothing generated', async () => {
    for (const intercept of [
      (a: string[]): Ran | undefined =>
        a[0] === 'secret' && a[1] === 'list' ? { status: 1, stdout: '', stderr: 'denied' } : undefined,
      (a: string[]): Ran | undefined =>
        a[0] === 'secret' && a[1] === 'list' ? { status: 0, stdout: 'not json', stderr: '' } : undefined,
    ]) {
      const s = world({ intercept })
      expect(await run(s, mkClone()), s.w.all()).toBe(3)
      expect(s.w.err.join('\n')).toContain(`${PROGRAM}secrets failed:`)
      expect(s.w.wrangler.filter((c) => c.args[0] === 'secret' && c.args[1] === 'bulk')).toEqual([])
      expect(s.sim.bulk).toEqual([])
      cleanup()
      await pair.reset()
    }
  })
})

describe('4. bootstrap’s refusals are setup’s, shared', () => {
  const MIGRATED = { applied: [...ALL_MIGRATIONS] }
  const OWN = { organization_id: ORG, auth_provider: 'better-auth', auth_org_id: WORKER, organizations: 1 }
  const rows: { name: string; sim: Record<string, unknown>; needle: RegExp }[] = [
    {
      name: 'a CRM marker for another provider',
      sim: { ...MIGRATED, marker: { ...OWN, auth_provider: 'clerk' } },
      needle: /marked clerk:acme-crm, not better-auth:acme-crm: it belongs to another deployment/,
    },
    {
      name: 'a CRM marker for another auth_org_id',
      sim: { ...MIGRATED, marker: { ...OWN, auth_org_id: 'other-instance' } },
      needle: /marked better-auth:other-instance, not better-auth:acme-crm: it belongs to another deployment/,
    },
    {
      name: 'a control marker paired with another organisation (CRM marker present)',
      sim: { ...MIGRATED, marker: OWN, controlApplied: [...CONTROL_ALL], controlOrg: 'other-org' },
      needle: /paired with organization other-org, not 01a222c7[^:]*: it belongs to another deployment/,
    },
    {
      name: 'a control marker paired with another organisation (no CRM marker)',
      sim: { ...MIGRATED, controlApplied: [...CONTROL_ALL], controlOrg: 'other-org' },
      needle: /paired with organization other-org, not this deployment: it belongs to another deployment/,
    },
  ]
  it.each(rows)('$name: exit 3 at bootstrap, no deploy, no secret put', async (row) => {
    const s = world({ sim: row.sim as never })
    expect(await run(s, mkClone()), s.w.all()).toBe(3)
    expect(s.w.err.join('\n')).toMatch(new RegExp(`^${PROGRAM}bootstrap failed:`))
    expect(s.w.err.join('\n')).toMatch(row.needle)
    expect(s.w.wrangler.filter((c) => c.args[0] === 'deploy' || c.args[0] === 'secret')).toEqual([])
    expect(s.sim.bulk).toEqual([])
    expect(s.w.openD1Calls).toEqual([])
    expect(s.w.fetchUrls.filter((u) => u.startsWith(URL_BASE))).toEqual([])
  })
  it('a never-migrated pair passes (the empty state)', async () => {
    const s = world()
    expect(await run(s, mkClone()), s.w.all()).toBe(0)
    expect(s.sim.applied).toEqual([...ALL_MIGRATIONS])
  })
})

describe('5. verify reads /health and /auth/claim', () => {
  const bad: { name: string; health: (s: SetupWorld, b: Record<string, unknown>) => Response; needle: RegExp }[] = [
    {
      name: 'another version',
      health: (_s, b) => json(200, { ...b, version: '9.9.9' }),
      needle: /version 9\.9\.9/,
    },
    {
      name: 'another commit',
      health: (_s, b) => json(200, { ...b, commit: 'deadbee' }),
      needle: /commit deadbee/,
    },
    {
      name: 'migrations not current',
      health: (_s, b) => json(200, { ...b, migrations: { status: 'behind' } }),
      needle: /migrations behind/,
    },
    {
      name: 'a schema file attached',
      health: (_s, b) => json(200, { ...b, schema: { digest: 'abc123', objects: ['projects__c'] } }),
      needle: /schema: abc123/,
    },
  ]
  it.each(bad)('/health with $name: exit 3 at verify', async (row) => {
    let s: SetupWorld
    s = world({ health: (b) => row.health(s, b) })
    expect(await run(s, mkClone()), s.w.all()).toBe(3)
    expect(s.w.err.join('\n')).toMatch(new RegExp(`^${PROGRAM}verify failed:`))
    expect(s.w.err.join('\n')).toMatch(row.needle)
    expect(s.w.fetchUrls.filter((u) => u.endsWith('/auth/claim'))).toEqual([])
    expect(rowsOf(s).at(-1)).toMatchObject({ step: 'verify', status: 'fail' })
  })
  it('no answer within the bound: exit 3 at verify', async () => {
    const s = world({ health: () => new Response('', { status: 503 }) })
    expect(await run(s, mkClone()), s.w.all()).toBe(3)
    expect(s.w.err.join('\n')).toMatch(new RegExp(`^${PROGRAM}verify failed:.*no answer`))
    // Bounded: the wait is the shared one, on the injected clock.
    expect(s.w.clock.t).toBeGreaterThanOrEqual(300_000)
    expect(s.w.clock.t).toBeLessThan(400_000)
  })
  it.each([
    ['down', 'did not answer'],
    ['bad-body', 'not a claim state'],
  ] as const)('a claim read that is %s: exit 3 at verify', async (claim, needle) => {
    const s = world({ claim })
    expect(await run(s, mkClone()), s.w.all()).toBe(3)
    expect(s.w.err.join('\n')).toContain(needle)
  })
  it('a claim read that fails before it answers is read again: exit 0', async () => {
    // Just after the secrets are put the Worker can still answer 500, or not at all (#836).
    let reads = 0
    const s = world({
      interceptClaim: () => {
        reads += 1
        if (reads === 1) return json(500, { error: 'internal' })
        if (reads === 2) throw new TypeError('fetch failed')
        return undefined
      },
    })
    expect(await run(s, mkClone()), s.w.all()).toBe(0)
    expect(reads).toBe(3)
    expect(s.w.out.at(-1)).toBe(`${URL_BASE}/app/setup`)
  })
  it('a claim read that never becomes valid fails within the bound, naming the last answer', async () => {
    const s = world({ interceptClaim: () => json(500, {}) })
    expect(await run(s, mkClone()), s.w.all()).toBe(3)
    expect(s.w.err.join('\n')).toContain('/auth/claim answered 500, not a claim state')
    expect(s.w.clock.t).toBeGreaterThanOrEqual(300_000)
    expect(s.w.clock.t).toBeLessThan(400_000)
  })
  /** [[DX968]] D10: how a button instance turns email on, with this Worker's name. */
  const EMAIL_LINE = `email is off; to turn it on, attach a folder (\`npx @vibase/server-d1 init --worker ${WORKER}\`), set transactional_email.from in vibase.json and run \`npx vibase-server redeploy\``
  it.each([
    ['claimable', true],
    ['already owned', false],
  ])('%s: the closing output says once how to turn email on ([[DX968]] D10)', async (_n, claim) => {
    const s = world({ claim })
    expect(await run(s, mkClone()), s.w.all()).toBe(0)
    expect(s.w.out.filter((l) => l === EMAIL_LINE)).toHaveLength(1)
    expect(s.w.out.indexOf(EMAIL_LINE)).toBeGreaterThan(s.w.out.findIndex((l) => l.endsWith(': done')))
  })
  it('claimable: true prints the setup address last, exit 0', async () => {
    const s = world({ claim: true })
    expect(await run(s, mkClone()), s.w.all()).toBe(0)
    expect(s.w.out.at(-1)).toBe(`${URL_BASE}/app/setup`)
  })
  it('claimable: false says the instance already has an owner, prints no claim URL, exit 0', async () => {
    const s = world({ claim: false })
    expect(await run(s, mkClone()), s.w.all()).toBe(0)
    const out = s.w.out.join('\n')
    expect(out).toContain('this instance already has an owner')
    expect(out).toContain(`sign in at ${URL_BASE}/app/home`)
    expect(out).not.toContain('/app/setup')
    expect(s.w.out.at(-1)).toContain('sign in')
  })
})

describe('6. the command is registered and its log is clean', () => {
  it('runInstance reaches the installer; the help lists it; an unknown flag is refused like any other command’s', async () => {
    const s = world()
    const clone = mkClone()
    const io = { stdout: () => {}, stderr: () => {}, env: s.w.deps.env }
    expect(
      await runInstance(['button-install', '--config', clone.config, '--dry-run'], io, s.w.pkg.dir, s.w.deps),
    ).toBe(0)
    expect(s.w.out.join('\n')).toContain(`${PROGRAM.slice(0, -2)}: ${WORKER}`)
    expect(INSTANCE_HELP).toContain('vibase-server button-install [--config <path>] [--dry-run]')
    const refused = world()
    expect(await runInstance(['button-install', '--bogus'], io, refused.w.pkg.dir, refused.w.deps)).toBe(2)
    expect(refused.w.err.join('\n')).toMatch(new RegExp(`^${PROGRAM}.*usage: vibase-server button-install`))
  })
  it('a non-empty schema file is no refusal any more (OPS1044 D1, 1044.24): nothing says "not supported yet" and the install steps ran', async () => {
    const s = world()
    await run(s, mkClone({ schema: DECLARED }))
    expect(s.w.err.join('\n')).not.toMatch(/not supported yet|only installs/)
    expect(rowsOf(s).map((r) => r.step)).toEqual([...STEPS])
  })
  it('a full first install and a resume print no token, account id, generated value or invitation link', async () => {
    const s = world()
    const clone = mkClone()
    expect(await run(s, clone), s.w.all()).toBe(0)
    const generated = Object.values(s.sim.bulk[0] ?? {})
    expect(generated).toHaveLength(GENERATED_SECRETS.length)
    // The resume: the same state, every step already done.
    expect(await run(s, clone), s.w.all()).toBe(0)
    const text = s.w.all()
    for (const v of [TOKEN, ACCOUNT, ...generated]) expect(text).not.toContain(v)
    expect(text).not.toMatch(/invitation/i)
    for (const url of text.match(/https?:\/\/\S+/g) ?? [])
      expect(url).toMatch(new RegExp(`^${URL_BASE.replace(/\./g, '\\.')}(/(app/setup|app/home|health|auth/claim))?$`))
    // The second run (1047.10: no owner yet, so never a finished install): every step reports ok and does no work, and the claim address is last.
    expect(
      rowsOf(s)
        .slice(STEPS.length)
        .map((r) => r.status),
    ).toEqual(['ok', 'ok', 'ok', 'ok', 'ok'])
    expect(s.w.out.at(-1)).toBe(`${URL_BASE}/app/setup`)
    expect(s.sim.bulk).toHaveLength(1)
  })
})

describe('OPS927 C1 group 6: the clone’s wrangler.overrides.jsonc reaches the deployed config', () => {
  const writeOverrides = (clone: { dir: string }, text: string) =>
    writeFileSync(join(clone.dir, 'wrangler.overrides.jsonc'), text)
  const deployConfig = (s: SetupWorld) =>
    JSON.parse(s.w.wrangler.find((c) => c.args[0] === 'deploy')!.configText!) as Record<string, any>

  it('a clone’s override replaces the default in the deployed config', async () => {
    // The live Worker shows what was deployed (the fake's settings read is otherwise the defaults), so the installed phase that follows sees no drift.
    const s = world({ sim: { deployedConfig: { observability: { enabled: false }, limits: { cpu_ms: 40 } } } })
    const clone = mkClone()
    writeOverrides(clone, '// mine\n{ "observability": { "enabled": false }, "limits": { "cpu_ms": 40 }, }')
    expect(await run(s, clone), s.w.all()).toBe(0)
    const c = deployConfig(s)
    expect(c.observability).toEqual({ enabled: false })
    expect(c.limits).toEqual({ cpu_ms: 40 })
  })
  it('a clone without the file installs with the default (an older five-file template)', async () => {
    const s = world()
    const clone = mkClone()
    expect(await run(s, clone), s.w.all()).toBe(0)
    expect(deployConfig(s).observability).toEqual({ enabled: true })
  })
  it.each([
    ['an off-list key', '{ "vars": { "A": "b" } }', /vars/],
    ['an unparsable file', '{ "limits": ', /wrangler\.overrides\.jsonc/],
  ])('%s refuses with exit 2 before any network read or write, dry run or not', async (_n, text, needle) => {
    for (const dry of [true, false]) {
      const s = world()
      const clone = mkClone()
      writeOverrides(clone, text)
      const before = snapshot(clone.dir, s.w.config, s.w.deps.homedir, s.w.tmpRoot)
      expect(await run(s, clone, dry ? ['--dry-run'] : [])).toBe(2)
      expect(s.w.all()).toMatch(needle)
      expect(s.w.wrangler).toEqual([])
      expect(s.w.fetchUrls).toEqual([])
      expect(snapshot(clone.dir, s.w.config, s.w.deps.homedir, s.w.tmpRoot)).toEqual(before)
    }
  })
})
