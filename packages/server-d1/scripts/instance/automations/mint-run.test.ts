// [[AGT1045]] groups 1, 2, 5, 7 and 9: the run's key. Mint and revoke per run on every outcome (over the instance's two real databases, Miniflare), the key in the child's environment only, the package's own `vibase` and the preflight,
// when a run mints (the matrix of D9), and the help. The refs' pure forms and the reserved agent over the bindings are `deploy-key.test.ts`.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { seedDeployment } from '@vibase/storage-d1/test/seed'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openWorkerPair, type WorkerPair } from '../../../src/test/kit.js'
import { cleanup } from '../test-kit.js'
import { INSTANCE_HELP } from '../main.js'
import { makeCombined, type Combined } from './combined-kit.js'
import { runAutomations } from './command.js'
import { KEY_LIFETIME_MS } from './deploy-key.js'
import { type Call, isWrite, lead, makeAutomations } from './test-kit.js'

const ORG = '0190b2c4-0000-7000-8000-00000000a001'
let pair: WorkerPair
beforeAll(async () => void (pair = await openWorkerPair()), 60_000)
afterAll(() => pair.dispose())
beforeEach(async () => {
  await pair.reset()
  await seedDeployment(pair.d1, { organizationId: ORG, provider: 'better-auth', externalId: 'ba_1' })
})
afterEach(cleanup)

const databases = () => ({ crm: pair.d1, control: pair.control })
const rows = async (db: WorkerPair['d1'], text: string, ...binds: unknown[]) =>
  ((
    await db
      .prepare(text)
      .bind(...binds)
      .all()
  ).results ?? []) as Array<Record<string, any>>
const crm = (text: string, ...binds: unknown[]) => rows(pair.d1, text, ...binds)
const ctl = (text: string, ...binds: unknown[]) => rows(pair.control, text, ...binds)

/** What the control database holds about the deploy keys. */
const keyState = async () => ({
  keys: await ctl('select * from api_keys order by created_at'),
  created: await ctl("select * from control_audit where action = 'api_key.created' order by id"),
  revoked: await ctl("select * from control_audit where action = 'api_key.revoked' order by id"),
})
/** The change a run made to the deploy keys: how many were made and revoked since `before`. */
async function delta(before: Awaited<ReturnType<typeof keyState>>) {
  const now = await keyState()
  return {
    keys: now.keys.slice(before.keys.length),
    created: now.created.slice(before.created.length),
    revoked: now.revoked.slice(before.revoked.length),
  }
}
const failAt = (match: (c: Call) => boolean) => (c: Call) =>
  match(c) ? { status: 1, stdout: '', stderr: 'upstream said no' } : undefined

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
describe('group 1: one key per run, revoked on every outcome (D6)', () => {
  type Mode = 'upgrade' | 'redeploy' | 'automations deploy' | 'automations remove'
  const MODES: Mode[] = ['upgrade', 'redeploy', 'automations deploy', 'automations remove']

  /** A world over the real databases, an automation already deployed once (so `remove` has something to remove), counters taken before the run under test. */
  async function world(mode: Mode, o: { terminal?: boolean; answers?: string[] } = {}) {
    const c = await makeCombined([lead()], {
      databases: databases(),
      ...o,
    })
    if (mode === 'automations remove') {
      expect(await runAutomations(['deploy', '--yes'], c.deps)).toBe(0)
      c.reset()
    }
    return { c, before: await keyState() }
  }
  const go = (c: Combined, mode: Mode, ...argv: string[]): Promise<number> =>
    mode === 'upgrade'
      ? c.upgrade(...argv)
      : mode === 'redeploy'
        ? c.redeploy(...argv)
        : mode === 'automations deploy'
          ? runAutomations(['deploy', ...argv], c.deps)
          : runAutomations(['remove', 'lead-followup', ...argv], c.deps)
  /** What fails a step after the mint, per command. */
  const failStep = (mode: Mode) =>
    failAt((c) =>
      mode === 'automations remove'
        ? c.tool === 'vibase' && c.args[1] === 'update'
        : c.args[0] === 'deploy' && c.args.includes('--no-bundle'),
    )

  async function expectOneKeyRevoked(before: Awaited<ReturnType<typeof keyState>>, ref: RegExp, clock: number) {
    const d = await delta(before)
    expect(d.keys).toHaveLength(1)
    expect(d.created).toHaveLength(1)
    expect(d.revoked).toHaveLength(1)
    const key = d.keys[0]!
    const deployAgent = (await crm("select id from agents where reserved = 'deploy'"))[0]!.id
    expect(key.agent_id).toBe(deployAgent)
    expect(key.revoked_at).not.toBeNull()
    expect(Date.parse(key.expires_at) - Date.parse(key.created_at)).toBe(KEY_LIFETIME_MS)
    expect(Date.parse(key.created_at)).toBe(clock)
    expect(JSON.parse(d.created[0]!.detail).ref).toMatch(ref)
    expect(d.revoked[0]!.target_id).toBe(key.id)
  }

  it.each(MODES)(
    '%s: success mints one key for the reserved agent and revokes it, with both audit rows',
    async (mode) => {
      const { c, before } = await world(mode)
      const clock = c.deps.now()
      expect(await go(c, mode, '--yes')).toBe(0)
      await expectOneKeyRevoked(before, /^cli$/, clock)
    },
  )

  it.each(MODES)('%s: a step failure after the mint still revokes the key', async (mode) => {
    const { c, before } = await world(mode)
    c.inject.fail = failStep(mode)
    // `remove` of a deployed automation fails at its agent step; the others fail at the Worker upload.
    const clock = c.deps.now()
    expect(await go(c, mode, '--yes')).toBe(3)
    await expectOneKeyRevoked(before, /^cli$/, clock)
  })

  it('upgrade: a plan refusal after the mint (a live schema file the run would drop) revokes it', async () => {
    const { c, before } = await world('upgrade')
    c.server.schemaDigest = 'a'.repeat(64)
    const clock = c.deps.now()
    expect(await c.upgrade('--yes')).toBe(2)
    expect(c.writes()).toEqual([])
    await expectOneKeyRevoked(before, /^cli$/, clock)
  })

  it('upgrade: a declined question revokes it, nothing else written', async () => {
    const { c, before } = await world('upgrade', { terminal: true, answers: ['n'] })
    const clock = c.deps.now()
    expect(await c.upgrade()).toBe(0)
    expect(c.writes()).toEqual([])
    await expectOneKeyRevoked(before, /^cli$/, clock)
  })

  it('the ref is cli plus the short commit when the folder has one', async () => {
    const { c, before } = await world('automations deploy')
    c.fake.head = '0123456789abcdef0123456789abcdef01234567'
    expect(await go(c, 'automations deploy', '--yes')).toBe(0)
    expect(JSON.parse((await delta(before)).created[0]!.detail).ref).toBe('cli 0123456')
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
describe('group 2: the key never leaks (D6)', () => {
  /** Every file under the dirs, names and text. */
  const filesText = (dirs: string[]): string =>
    dirs
      .flatMap((dir) =>
        readdirSync(dir, { recursive: true, encoding: 'utf8' })
          .filter((f) => statSync(join(dir, f)).isFile())
          .map((f) => `${f}\n${readFileSync(join(dir, f), 'utf8')}`),
      )
      .join('\n')

  async function leakyRun(mode: 'deploy' | 'remove' = 'deploy') {
    const w = makeAutomations([lead()])
    if (mode === 'remove') expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    w.reset()
    // The child fails and echoes its whole environment on stderr, as a program that dumps its settings would.
    w.inject.fail = (c) =>
      c.tool === 'vibase' && c.args[1] === (mode === 'deploy' ? 'create' : 'update')
        ? {
            status: 1,
            stdout: '',
            stderr: `{"error":{"code":"internal_error","message":${JSON.stringify(JSON.stringify(c.env))}}}\n`,
          }
        : undefined
    const code = await runAutomations([mode, ...(mode === 'remove' ? ['lead-followup'] : []), '--yes'], w.deps)
    return { w, code }
  }

  it.each(['deploy', 'remove'] as const)(
    '%s: the key is in the vibase child environment only, never in an argument, a printed line, the failure message or a file',
    async (mode) => {
      const { w, code } = await leakyRun(mode)
      expect(code).toBe(3)
      const key = w.fake.minted.at(-1)!.key
      const vibaseCalls = w.calls.filter((c) => c.tool === 'vibase')
      expect(vibaseCalls.length).toBeGreaterThan(0)
      for (const c of vibaseCalls) expect(c.env.VIBASE_API_KEY).toBe(key)
      for (const c of w.calls) {
        expect(c.args.join(' ')).not.toContain(key)
        if (c.tool === 'wrangler') expect(JSON.stringify(c.env)).not.toContain(key)
      }
      expect(w.err()).toContain('internal_error')
      expect(w.err()).toContain('***')
      expect(w.out()).not.toContain(key)
      expect(w.err()).not.toContain(key)
      expect(filesText([w.world.folder, w.world.tmpRoot])).not.toContain(key)
    },
  )
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
describe("group 5: the package's own vibase, and no profile-binding code (D8)", () => {
  it('the profile-binding code of the login era is gone from the automation sources', () => {
    const dir = new URL('.', import.meta.url).pathname
    const sources = readdirSync(dir).filter(
      (f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && f !== 'test-kit.ts' && f !== 'combined-kit.ts',
    )
    expect(sources.length).toBeGreaterThan(10)
    for (const f of sources) {
      const text = readFileSync(join(dir, f), 'utf8')
      for (const gone of [
        'bindProfile',
        'profileServer',
        'defaultProfile',
        'NOT_INSTALLED',
        'checkLogin',
        'spawnVibase',
      ])
        expect(text, `${f} still holds ${gone}`).not.toContain(gone)
    }
  })

  it('a deploy under VIBASE_PROFILE and VIBASE_SERVER of the person runs the child with neither, and --server only', async () => {
    const w = makeAutomations([lead()], { processEnv: { VIBASE_PROFILE: 'hq', VIBASE_SERVER: 'https://hq.invalid' } })
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    for (const c of w.calls.filter((c) => c.tool === 'vibase')) {
      expect(c.env.VIBASE_PROFILE).toBeUndefined()
      expect(c.env.VIBASE_SERVER).toBeUndefined()
      expect(c.args).not.toContain('--profile')
      expect(c.args[c.args.indexOf('--server') + 1]).toBe('https://api.demo.invalid')
    }
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
describe('group 7: when a run mints (D9)', () => {
  const idx = (c: Combined, text: string) => c.world.out.findIndex((l) => l.includes(text))

  it('no automation file and no --prune: no proxy, no agent, no key and no vibase, on every command', async () => {
    for (const mode of ['upgrade', 'redeploy'] as const) {
      const c = await makeCombined([], { databases: databases() })
      expect(await c[mode]('--yes')).toBe(0)
      expect(c.proxy.opened).toBe(0)
      expect(c.calls.filter((x) => x.tool === 'vibase')).toEqual([])
    }
    const w = makeAutomations([], { databases: databases() })
    expect(await runAutomations(['deploy', '--yes'], w.deps)).toBe(0)
    expect(w.proxy.opened).toBe(0)
    expect(await crm("select id from agents where reserved = 'deploy'")).toEqual([])
    expect((await keyState()).keys).toEqual([])
  })

  it('a dry run with the deploy agent live: mints, reads and revokes, says so, and writes nothing else', async () => {
    const c = await makeCombined([lead()], { databases: databases(), current: true })
    const writesBefore = await crm('select (select count(*) from agents) a, (select count(*) from events) e')
    expect(await c.upgrade('--dry-run')).toBe(0)
    expect(c.world.out.join('\n')).toContain('dry run: a deploy key was minted to read the automations')
    expect(c.writes()).toEqual([])
    expect(c.trace.filter((t) => t !== 'health')).toEqual([])
    const s = await keyState()
    expect(s.keys).toHaveLength(1)
    expect(s.keys[0]!.revoked_at).not.toBeNull()
    // The one CRM write besides the key is the deploy agent itself, made the first time (agent + its event).
    const writesAfter = await crm('select (select count(*) from agents) a, (select count(*) from events) e')
    expect(writesAfter[0]!.a - writesBefore[0]!.a).toBe(1)
    expect(writesAfter[0]!.e - writesBefore[0]!.e).toBe(1)
  })

  it('a current instance with every automation unchanged says it minted a key, on a dry run and on a real run (the nothing-to-do exit)', async () => {
    const c = await makeCombined([lead()], { databases: databases(), current: true })
    expect(await c.upgrade('--yes')).toBe(0)
    for (const [argv, line] of [
      [['--dry-run'], 'dry run: a deploy key was minted to read the automations'],
      [[], 'a deploy key was minted to read the automations and is revoked'],
    ] as const) {
      c.reset()
      expect(await c.upgrade(...argv)).toBe(0)
      expect(c.world.out.join('\n')).toContain('plan: nothing to do')
      expect(c.world.out.join('\n')).toContain(line)
      expect(c.writes()).toEqual([])
    }
    const keys = (await keyState()).keys
    expect(keys).toHaveLength(3)
    expect(keys.every((k) => k.revoked_at !== null)).toBe(true)
  })

  it('automations deploy: the early exits that minted a key say so ("no automations to deploy" with --prune, and "nothing to do")', async () => {
    const w = makeAutomations([], { databases: databases() })
    // The empty Worker is put by the first run ([[DX1052]] 1052.5); after it nothing is left to upload.
    expect(await runAutomations(['deploy', '--prune', '--yes'], w.deps)).toBe(0)
    for (const [argv, line] of [
      [['--prune', '--dry-run'], 'dry run: a deploy key was minted'],
      [['--prune', '--yes'], 'a deploy key was minted to read the automations and is revoked'],
    ] as const) {
      w.reset()
      expect(await runAutomations(['deploy', ...argv], w.deps)).toBe(0)
      expect(w.out()).toContain('no automations to deploy')
      expect(w.out()).toContain(line)
    }
    const f = makeAutomations([lead()], { databases: databases() })
    expect(await runAutomations(['deploy', '--yes'], f.deps)).toBe(0)
    f.reset()
    expect(await runAutomations(['deploy', '--yes'], f.deps)).toBe(0)
    expect(f.out()).toContain('nothing to do: every automation is as its file declares it')
    expect(f.out()).toContain('a deploy key was minted to read the automations and is revoked')
    const keys = (await keyState()).keys
    expect(keys.length).toBe(5)
    expect(keys.every((k) => k.revoked_at !== null)).toBe(true)
  })

  it('a dry run without the deploy agent column: no mint, no agent, "planned after the migrations", no vibase call', async () => {
    const c = await makeCombined([lead()], { fake: { noReservedColumn: true } })
    expect(await c.upgrade('--dry-run')).toBe(0)
    expect(c.keyLog).toEqual(['has-reserved'])
    expect(c.world.out.join('\n')).toContain('planned after the migrations')
    expect(c.world.out.join('\n')).toContain('  agent: create lead-followup')
    expect(c.calls.filter((x) => x.tool === 'vibase')).toEqual([])
    expect(c.world.out.join('\n')).not.toContain('a deploy key was minted')
  })

  it('a real upgrade without it: the server half first, then the agent and the key, the automations plan after the server lines, one question', async () => {
    const c = await makeCombined([lead()], { fake: { noReservedColumn: true }, terminal: true, answers: ['y'] })
    expect(await c.upgrade()).toBe(0)
    expect(c.world.asked).toHaveLength(1)
    // Before the migrations nothing was minted; after them: the second look, the mint, the revoke.
    expect(c.keyLog.map((l) => l.split(' ')[0])).toEqual(['has-reserved', 'has-reserved', 'mint', 'revoke'])
    const trace = c.trace
    expect(trace.indexOf('server-deploy')).toBeGreaterThan(trace.indexOf('migrate'))
    const planned = c.world.out.map((l, i) => (l === '  agent: create lead-followup' ? i : -1)).filter((i) => i >= 0)
    expect(planned).toHaveLength(2)
    const closing = idx(c, 'upgraded demo')
    expect(planned[1]!).toBeGreaterThan(planned[0]!)
    expect(planned[1]!).toBeLessThan(closing)
    expect(idx(c, 'deployed lead-followup')).toBeGreaterThan(planned[1]!)
    expect([...c.fake.agents.values()].map((a) => a.automation_name)).toEqual(['lead-followup'])
    expect(c.fake.minted.every((m) => m.revoked)).toBe(true)
  })

  it('a real upgrade with it: the key is minted before the plan, which reads the live state', async () => {
    const c = await makeCombined([lead()], { current: true })
    expect(await c.upgrade('--yes')).toBe(0)
    expect(c.keyLog[0]).toBe('has-reserved')
    expect(c.keyLog[1]).toMatch(/^mint /)
    expect(c.keyLog).toHaveLength(3)
    c.reset()
    expect(await c.upgrade('--dry-run')).toBe(0)
    expect(c.world.out).toContain('lead-followup: no change')
  })

  it.each([
    ['deploy', ['deploy', '--yes']],
    ['deploy --prune', ['deploy', '--prune', '--yes']],
    ['remove', ['remove', 'lead-followup', '--yes']],
  ])(
    'automations %s on a database without the deploy agent is refused (exit 2) naming upgrade, and nothing is written',
    async (_n, argv) => {
      const w = makeAutomations([lead()], { fake: { noReservedColumn: true } })
      expect(await runAutomations(argv, w.deps)).toBe(2)
      expect(w.err()).toContain('vibase-server upgrade')
      expect(w.keyLog).toEqual(['has-reserved'])
      expect(w.calls.filter(isWrite)).toEqual([])
      expect(w.calls.filter((c) => c.tool === 'vibase')).toEqual([])
    },
  )
})

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------
describe('group 9: the help names no vibase login', () => {
  const entry = (start: string, end: string) =>
    INSTANCE_HELP.slice(INSTANCE_HELP.indexOf(start), INSTANCE_HELP.indexOf(end))

  it.each([
    ['upgrade', '  vibase-server upgrade [', '  vibase-server redeploy ['],
    ['redeploy', '  vibase-server redeploy [', '  vibase-server setup'],
    ['automations deploy', '  vibase-server automations deploy', '  vibase-server automations remove'],
    ['automations remove', '  vibase-server automations remove', '  init --worker, upgrade'],
  ])('the %s entry says the deploy needs no login, and never asks for one', (_n, start, end) => {
    const text = entry(start, end)
    expect(text.length).toBeGreaterThan(100)
    expect(text).not.toMatch(/vibase.{0,2} login/)
    expect(text).not.toMatch(/\bsign in with\b/i)
  })

  it.each(['upgrade', 'redeploy'])('the %s entry names the deploy key', (verb) => {
    const text = entry(
      `  vibase-server ${verb} [`,
      verb === 'upgrade' ? '  vibase-server redeploy [' : '  vibase-server setup',
    )
    expect(text).toMatch(/no login|key/)
  })
})
