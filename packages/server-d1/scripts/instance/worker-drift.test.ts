// [[OPS960]] (OPS927 C3): live Worker settings drift, adopted or discarded. Groups 1 to 8 of the charter. Everything runs on the fake Cloudflare of the kits (the settings answer is the probed shape of
// `test/worker-settings-smoked1.json`); no network and no account.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse } from 'jsonc-parser'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { runChangeHost } from './change-host.js'
import { INSTANCE_HELP, runInstance } from './main.js'
import { CfApiError, normaliseSetting, readWorkerSettings } from './cf-api.js'
import {
  COMMITTED_FILE,
  committedText,
  generateCommitted,
  inspectCommitted,
  setOverrideKeys,
} from './committed-config.js'
import { changeHostHarness, json, upgradeHarness, type Harness } from './deploy-harness-kit.js'
import { OVERRIDES_FILE, OVERRIDES_TEMPLATE_TEXT } from './overrides.js'
import { loadSettings } from './settings.js'
import { NONE_ARGS, runSetup, setupWorld, type SetupWorld } from './setup-kit.js'
import { runStatus } from './status.js'
import { runOwnerReset } from './owner-reset.js'
import { runRedeploy, runUpgrade } from './upgrade.js'
import {
  ACCOUNT,
  CONTROL_ALL,
  CONTROL_UUID,
  TOKEN,
  UUID,
  captureHealthBody,
  cleanup,
  makeWorld,
  noDriftFields,
  PKG_COMMIT,
  workerSettingsAnswer,
  type World,
} from './test-kit.js'
import { computeDrift, configView, liveView } from './worker-drift.js'
import { ALL_MIGRATIONS } from './setup-kit.js'
import { openWorkerD1, type WorkerD1 } from '../../src/test/kit.js'

const RECORDED = JSON.parse(readFileSync(new URL('./test/worker-settings-smoked1.json', import.meta.url), 'utf8')) as {
  result: Record<string, any>
}
let HEALTH: Record<string, any>
let d1: WorkerD1
beforeAll(async () => {
  HEALTH = await captureHealthBody()
  d1 = await openWorkerD1()
}, 60_000)
afterAll(async () => {
  await d1.dispose()
})
afterEach(async () => {
  cleanup()
  await d1.reset()
})

const read = (dir: string, name: string) => readFileSync(join(dir, name), 'utf8')
const put = (dir: string, name: string, text: string) => writeFileSync(join(dir, name), text)
/** Every file of the folder with its bytes: a refusal changes none (`node_modules` is the gitignored build cache, [[CHN1068]] D6). */
const snapshot = (dir: string): Record<string, string> =>
  Object.fromEntries(
    readdirSync(dir)
      .filter((n) => n !== 'node_modules')
      .map((n) => [n, statSync(join(dir, n)).isFile() ? read(dir, n) : '<dir>']),
  )
/** What the settings API answers for observability turned off in the dashboard (the API's own fill-ins around it). */
const OBS_OFF = {
  enabled: false,
  head_sampling_rate: 1,
  logs: { enabled: false, head_sampling_rate: 1, persist: true, invocation_logs: true },
  traces: { enabled: false, persist: true, head_sampling_rate: 1 },
}
const answer = (over: Record<string, unknown>) => (vars: Record<string, string>) => workerSettingsAnswer(vars, over)
const none = () =>
  json(404, { success: false, errors: [{ code: 10007, message: 'This Worker does not exist on your account.' }] })
/** The instance Worker's reads: the automations Worker's own settings read ([[DX1052]]) is the reconciler's, not the drift check's. */
const settingsReads = (w: World) =>
  w.fetchUrls.filter((u) => /\/workers\/scripts\/(?!vb-automations-)[^/]+\/settings$/.test(u))
const mutating = (w: World) =>
  w.wrangler.filter(
    (c) =>
      c.args[0] === 'deploy' ||
      (c.args[0] === 'd1' && c.args[1] === 'migrations') ||
      (c.args[0] === 'secret' && c.args[1] === 'bulk'),
  )

// ---- 1. the live read -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const readOf = (result: Record<string, unknown>) =>
  readWorkerSettings({ accountId: ACCOUNT, apiToken: TOKEN }, 'vb-demo', (async () =>
    json(200, { success: true, errors: [], result })) as unknown as typeof fetch)

describe('1. the live read', () => {
  it("returns the non-binding settings of the recorded answer, the API's own defaults unset; the binding fields are as before", async () => {
    const s = (await readOf({
      ...RECORDED.result,
      bindings: [
        ...RECORDED.result.bindings,
        { type: 'secret_text', name: 'AUTH_SECRET' },
        { type: 'd1', name: 'DB', database_id: 'abc' },
        { type: 'r2_bucket', name: 'BODIES', bucket_name: 'b' },
        { type: 'workflow', name: 'JOBS', workflow_name: 'wf' },
      ],
    }))!
    expect(s.config).toEqual({
      compatibility_date: '2026-07-30',
      compatibility_flags: ['nodejs_compat'],
      observability: { enabled: true },
    })
    expect(s.plain).toMatchObject({ PUBLIC_BASE_URL: 'https://api.smoked1.vibase.ai', VERSION: '0.1.0' })
    expect([s.secrets, s.d1, s.r2, s.workflows]).toEqual([
      ['AUTH_SECRET'],
      { DB: 'abc' },
      { BODIES: 'b' },
      { JOBS: 'wf' },
    ])
  })
  it('a value the user set survives the normalisation: observability off, a sampling rate, limits, tail consumers, a placement', async () => {
    const s = (await readOf({
      ...RECORDED.result,
      observability: OBS_OFF,
      limits: { cpu_ms: 9 },
      tail_consumers: [{ service: 'tail' }],
      placement: { mode: 'smart' },
      logpush: true,
    }))!
    // Disabled and unset are one value: the API reads a disabled one back as null.
    expect(s.config.observability).toBeUndefined()
    expect(s.config).toMatchObject({
      limits: { cpu_ms: 9 },
      tail_consumers: [{ service: 'tail' }],
      placement: { mode: 'smart' },
      logpush: true,
    })
    expect(normaliseSetting('observability', { enabled: true, head_sampling_rate: 0.1 })).toEqual({
      enabled: true,
      head_sampling_rate: 0.1,
    })
    expect(
      normaliseSetting('observability', { enabled: true, logs: { enabled: true, invocation_logs: false } }),
    ).toEqual({
      enabled: true,
      logs: { invocation_logs: false },
    })
  })
  it('a missing Worker is null and an unreadable answer is a CfApiError, as before', async () => {
    const f = (async () => none()) as unknown as typeof fetch
    expect(await readWorkerSettings({ accountId: ACCOUNT, apiToken: TOKEN }, 'w', f)).toBeNull()
    const g = (async () => json(403, { success: false, errors: [{ code: 10000 }] })) as unknown as typeof fetch
    await expect(readWorkerSettings({ accountId: ACCOUNT, apiToken: TOKEN }, 'w', g)).rejects.toBeInstanceOf(CfApiError)
  })
})

// ---- 2. the drift rule ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** Field class × value: the baseline (the last deploy), the next value, and a value that differs from both. */
const CLASSES: { key: string; overridable: boolean; base: unknown; next: unknown; outside: unknown }[] = [
  {
    key: 'observability',
    overridable: true,
    base: { enabled: true },
    next: { enabled: false },
    outside: { enabled: true, head_sampling_rate: 0.5 },
  },
  { key: 'compatibility_date', overridable: false, base: '2026-07-30', next: '2026-12-01', outside: '2025-01-01' },
  {
    key: 'placement',
    overridable: false,
    base: undefined,
    next: { mode: 'smart' },
    outside: { region: 'aws:eu-west-1' },
  },
  {
    key: 'vars.PUBLIC_BASE_URL',
    overridable: false,
    base: 'https://a.test',
    next: 'https://b.test',
    outside: 'https://c.test',
  },
]
const one = (key: string, v: unknown) => (v === undefined ? {} : { [key]: v })

describe('1b. a disabled observability reads back as null (smoked1, after a deploy of { enabled: false })', () => {
  it('null, the API fill-ins around enabled false, and the config { enabled: false } are all the same unset value', async () => {
    expect((await readOf({ ...RECORDED.result, observability: null }))!.config.observability).toBeUndefined()
    expect(normaliseSetting('observability', { enabled: false })).toBeUndefined()
    expect(normaliseSetting('observability', OBS_OFF)).toBeUndefined()
    expect(normaliseSetting('observability', { enabled: false, head_sampling_rate: 0.5 })).toEqual({
      enabled: false,
      head_sampling_rate: 0.5,
    })
  })
  it('a deploy of observability off leaves no drift: status says none and the next deploy is not refused; removing the key then drifts', async () => {
    const off = (a: string[] = []) =>
      upgradeHarness(HEALTH, 'redeploy', a, { settingsAnswer: answer({ observability: null }) })
    const h = off()
    put(h.folder, OVERRIDES_FILE, '{ "observability": { "enabled": false } }\n')
    expect(await h.run(), h.err()).toBe(0)
    const w = currentWorld(answer({ observability: null }))
    put(w.folder, OVERRIDES_FILE, '{ "observability": { "enabled": false } }\n')
    expect(await runStatus([], w.deps), w.all()).toBe(0)
    expect(w.out.join('\n')).toContain('worker settings: no drift')
    // Adopting a dashboard disable writes the off value, and the deploy after that is clean.
    const a = off(['--adopt-drift'])
    put(a.folder, OVERRIDES_FILE, '{}\n')
    expect(await a.run(), a.err()).toBe(0)
    expect(parse(read(a.folder, OVERRIDES_FILE)).observability).toEqual({ enabled: false })
    // Seeding keeps a disabled live Worker disabled.
    const seed = off()
    expect(await seed.run(), seed.err()).toBe(0)
    expect(parse(read(seed.folder, OVERRIDES_FILE)).observability).toEqual({ enabled: false })
  })
})

describe('2. the drift rule (field class x case)', () => {
  it.each(CLASSES)(
    '$key: an outside change is drift; a deliberate edit or an upgrade move is not; a live value equal to the next is not',
    (c) => {
      const classOf = (d: ReturnType<typeof computeDrift>) => (c.overridable ? d.overridable : d.owned)
      // The last deploy set `base`; the dashboard changed the live value to `outside`: drift.
      expect(classOf(computeDrift(one(c.key, c.outside), one(c.key, c.base), one(c.key, c.base)))).toEqual([
        { key: c.key, live: c.outside, next: c.base },
      ])
      // The overrides file was edited on purpose (or an upgrade moved the date): the next value changed, the live one is still the last deploy's.
      expect(computeDrift(one(c.key, c.base), one(c.key, c.next), one(c.key, c.base))).toEqual({
        overridable: [],
        owned: [],
      })
      // The live value already equals what this deploy sets.
      expect(computeDrift(one(c.key, c.next), one(c.key, c.next), one(c.key, c.base))).toEqual({
        overridable: [],
        owned: [],
      })
      // No usable committed file: the next value is the baseline, so any difference is drift and an equal value is not.
      expect(classOf(computeDrift(one(c.key, c.outside), one(c.key, c.next), null))).toHaveLength(1)
      expect(computeDrift(one(c.key, c.next), one(c.key, c.next), null)).toEqual({ overridable: [], owned: [] })
    },
  )
  it('the views compare in one form: the API defaults, the stamped VERSION and COMMIT and the key order do not count', () => {
    const live = liveView({
      plain: { VERSION: '1', COMMIT: 'c', A: 'x' },
      secrets: [],
      d1: {},
      r2: {},
      workflows: {},
      sendEmail: [],
      config: { observability: { enabled: true }, compatibility_flags: ['nodejs_compat'] },
    })
    const next = configView({
      observability: { enabled: true },
      compatibility_flags: ['nodejs_compat'],
      vars: { A: 'x' },
      logpush: false,
      tail_consumers: [],
    })
    expect(computeDrift(live, next, null)).toEqual({ overridable: [], owned: [] })
  })
})

// ---- 3. the refusal on every deploying command ------------------------------------------------------------------------------------------------------------------------------------------------

const DRIFTED = { observability: OBS_OFF }
type Make = (argv: string[]) => { h: Harness; run: () => Promise<number> }
/** The four deploying commands, each over a Worker whose observability was turned off in the dashboard, and a folder whose overrides file exists (`{}`). */
const MAKERS: [string, Make][] = [
  ['redeploy', (a) => wrap(upgradeHarness(HEALTH, 'redeploy', a, { settingsAnswer: answer(DRIFTED) }))],
  ['upgrade', (a) => wrap(upgradeHarness(HEALTH, 'upgrade', a, { settingsAnswer: answer(DRIFTED) }))],
  ['change-host', (a) => wrap(changeHostHarness(a, DRIFTED))],
]
function wrap(h: Harness) {
  put(h.folder, OVERRIDES_FILE, '// mine\n{}\n')
  return { h, run: h.run }
}
const NEW_HOST = 'api2.demo.invalid'

describe('3. the refusal on every deploying command', () => {
  it.each(MAKERS)(
    '%s: overridable drift exits 2 before any write, also under --dry-run, naming key, live and next values and both flags',
    async (_n, make) => {
      for (const dry of [false, true]) {
        const { h, run } = make(dry ? ['--dry-run'] : [])
        const before = snapshot(h.folder)
        expect(await run()).toBe(2)
        const err = h.err()
        expect(err).toMatch(/observability/)
        expect(err).toContain('live disabled')
        expect(err).toContain('{"enabled":true}')
        expect(err).toContain('--adopt-drift')
        expect(err).toContain('--discard-drift')
        expect(mutating(h.w)).toEqual([])
        expect(snapshot(h.folder)).toEqual(before)
      }
    },
  )
  it('setup resuming over its own Worker: exit 2 before any step, also under --dry-run; nothing written', async () => {
    for (const dry of [false, true]) {
      const s = setupResume({ deployedConfig: DRIFTED })
      put(s.w.folder, OVERRIDES_FILE, '{}\n')
      expect(await runSetup([...NONE_ARGS, ...(dry ? ['--dry-run'] : [])], s.w.deps), s.w.all()).toBe(2)
      expect(s.w.err.join('\n')).toMatch(/observability: live disabled, this deploy \{"enabled":true\}/)
      expect(s.w.err.join('\n')).toContain('--adopt-drift')
      expect(mutating(s.w)).toEqual([])
      // The kit seeds the init-shape `vibase.json` before the run; nothing else is written.
      expect(
        readdirSync(s.w.folder)
          .filter((n) => n !== 'node_modules')
          .sort(),
      ).toEqual(['vibase.json', OVERRIDES_FILE])
      expect(read(s.w.folder, OVERRIDES_FILE)).toBe('{}\n')
    }
  })
  it('Vibase-owned drift is reported and the run deploys, restoring the value', async () => {
    const h = upgradeHarness(HEALTH, 'redeploy', [], { settingsAnswer: answer({ compatibility_date: '2020-01-01' }) })
    expect(await h.run(), h.err()).toBe(0)
    expect(h.out()).toContain('compatibility_date: live "2020-01-01"')
    expect(h.out()).toContain('Vibase-owned: this deploy restores it')
    expect(h.deployed()!.compatibility_date).toBe(noDriftFields().compatibility_date)
  })
  it('a run that will not deploy reads no settings and refuses nothing (upgrade at the current build)', async () => {
    const w = currentWorld(answer(DRIFTED))
    put(w.folder, OVERRIDES_FILE, '{}\n')
    expect(await runUpgrade([], w.deps), w.all()).toBe(0)
    expect(w.out.join('\n')).toMatch(/nothing to do/)
    expect(settingsReads(w)).toEqual([])
  })
  it('a run that deploys reads the settings once, with the Cloudflare credentials, before the deploy', async () => {
    const h = upgradeHarness(HEALTH, 'redeploy', [])
    expect(await h.run(), h.err()).toBe(0)
    expect(settingsReads(h.w)).toHaveLength(1)
    const call = h.w.fetchCalls.find((c) => /settings$/.test(c.url))!
    const headers = (call.init?.headers ?? {}) as Record<string, string>
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`)
  })
  it('the baseline is the last deploy: a deliberate edit of the overrides file over an intact committed file is no drift; an outside change is', async () => {
    // Last deploy: default config (observability on). The user then edits the overrides file to turn it off, and the live Worker still shows on: not drift.
    const edit = upgradeHarness(HEALTH, 'redeploy', [])
    const settings = loadSettings(join(edit.folder, 'vibase.json'))
    put(edit.folder, COMMITTED_FILE, committedText(generateCommitted(edit.w.pkg.dir, settings, {})))
    put(edit.folder, OVERRIDES_FILE, '{ "observability": { "enabled": false } }\n')
    expect(await edit.run(), edit.err()).toBe(0)
    expect(edit.deployed()!.observability).toEqual({ enabled: false })
    // The same file, but the dashboard turned it off (live off, last deploy on, next on): drift.
    const out = upgradeHarness(HEALTH, 'redeploy', [], { settingsAnswer: answer(DRIFTED) })
    put(
      out.folder,
      COMMITTED_FILE,
      committedText(generateCommitted(out.w.pkg.dir, loadSettings(join(out.folder, 'vibase.json')), {})),
    )
    put(out.folder, OVERRIDES_FILE, '{}\n')
    expect(await out.run()).toBe(2)
  })
})

// ---- 4. --adopt-drift -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const MINE = '// my comment\n{\n  "limits": { "cpu_ms": 5 }, // tight\n}\n'
const adoptMake = (argv: string[]) => {
  const h = upgradeHarness(HEALTH, 'redeploy', argv, {
    settingsAnswer: answer({ observability: OBS_OFF, limits: { cpu_ms: 5 } }),
  })
  put(h.folder, OVERRIDES_FILE, MINE)
  return h
}

describe('4. --adopt-drift', () => {
  it('deploys the live value, then the overrides file holds it with its comments and every other key as it was, and wrangler.jsonc carries it', async () => {
    const h = adoptMake(['--adopt-drift'])
    expect(await h.run(), h.err()).toBe(0)
    expect(h.deployed()!.observability).toEqual({ enabled: false })
    expect(h.deployed()!.limits).toEqual({ cpu_ms: 5 })
    const text = read(h.folder, OVERRIDES_FILE)
    expect(text).toContain('// my comment')
    expect(text).toContain('"limits": { "cpu_ms": 5 }, // tight')
    expect(parse(text)).toEqual({ limits: { cpu_ms: 5 }, observability: { enabled: false } })
    const cfg = parse(read(h.folder, COMMITTED_FILE)) as Record<string, any>
    expect(cfg.observability).toEqual({ enabled: false })
    expect(h.out()).toContain(`${OVERRIDES_FILE} now holds the live value of observability: commit it`)
  })
  it('a failed deploy writes neither file', async () => {
    const h = adoptMake(['--adopt-drift'])
    h.failDeploy()
    const before = snapshot(h.folder)
    expect(await h.run()).toBe(3)
    expect(snapshot(h.folder)).toEqual(before)
  })
  it('--dry-run adopts nothing on disk', async () => {
    const h = adoptMake(['--adopt-drift', '--dry-run'])
    const before = snapshot(h.folder)
    expect(await h.run(), h.err()).toBe(0)
    expect(snapshot(h.folder)).toEqual(before)
    expect(mutating(h.w)).toEqual([])
  })
  it('the key edit alone keeps comments and other keys byte for byte (no rewrite)', () => {
    const out = setOverrideKeys(MINE, { observability: { enabled: false } })
    expect(out.startsWith('// my comment\n{\n  "limits": { "cpu_ms": 5 }, // tight\n')).toBe(true)
    expect(parse(out).observability).toEqual({ enabled: false })
    expect(
      setOverrideKeys(OVERRIDES_TEMPLATE_TEXT, { limits: { cpu_ms: 1 } }).startsWith(
        OVERRIDES_TEMPLATE_TEXT.split('{}')[0]!,
      ),
    ).toBe(true)
  })
  it('an empty object with a commented-out key keeps the comment, on adopt and on seed', async () => {
    const text = '{\n  // "limits": { "cpu_ms": 5 },\n}\n'
    const out = setOverrideKeys(text, { observability: { enabled: false } })
    expect(out).toContain('// "limits": { "cpu_ms": 5 },')
    expect(parse(out)).toEqual({ observability: { enabled: false } })
    const adopt = adoptMake(['--adopt-drift'])
    put(adopt.folder, OVERRIDES_FILE, '{\n  // "limits": { "cpu_ms": 5 },\n}\n')
    expect(await adopt.run(), adopt.err()).toBe(0)
    expect(read(adopt.folder, OVERRIDES_FILE)).toContain('// "limits": { "cpu_ms": 5 },')
    expect(parse(read(adopt.folder, OVERRIDES_FILE))).toMatchObject({ observability: { enabled: false } })
  })
  it('a key is never inserted inside a comment: block comments after the last key, with or without a comma', () => {
    for (const text of [
      '{\n  "limits": { "cpu_ms": 5 } /* a\n b */\n}\n',
      '{\n  "limits": { "cpu_ms": 5 }, /* a\n b */\n}\n',
      '{\n  "limits": { "cpu_ms": 5 }, // tight\n  /* c\n d */\n}\n',
      '{\n  "limits": { "cpu_ms": 5 } /* one line */\n}\n',
    ]) {
      const out = setOverrideKeys(text, { observability: { enabled: false } })
      expect(parse(out), text).toEqual({ limits: { cpu_ms: 5 }, observability: { enabled: false } })
      for (const c of text.match(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g)!) expect(out, text).toContain(c)
    }
  })
  it('setup adopts too: the deploy carries the live value and the file holds it afterwards', async () => {
    const s = setupResume({ deployedConfig: DRIFTED })
    put(s.w.folder, OVERRIDES_FILE, '// keep\n{}\n')
    expect(await runSetup([...NONE_ARGS, '--adopt-drift'], s.w.deps), s.w.all()).toBe(0)
    const deploy = s.w.wrangler.find((c) => c.args[0] === 'deploy')!
    expect(JSON.parse(deploy.configText!).observability).toEqual({ enabled: false })
    expect(read(s.w.folder, OVERRIDES_FILE)).toContain('// keep')
    expect(parse(read(s.w.folder, OVERRIDES_FILE)).observability).toEqual({ enabled: false })
  })
})

// ---- 5. --discard-drift and the flags -----------------------------------------------------------------------------------------------------------------------------------------------------------------

describe('5. --discard-drift and the flags', () => {
  it('discard deploys the next value and leaves the overrides file as it was', async () => {
    const h = upgradeHarness(HEALTH, 'redeploy', ['--discard-drift'], { settingsAnswer: answer(DRIFTED) })
    put(h.folder, OVERRIDES_FILE, '// mine\n{}\n')
    expect(await h.run(), h.err()).toBe(0)
    expect(h.deployed()!.observability).toEqual({ enabled: true })
    expect(read(h.folder, OVERRIDES_FILE)).toBe('// mine\n{}\n')
  })
  it.each([
    ['redeploy', runRedeploy],
    ['upgrade', runUpgrade],
  ] as const)(
    '%s: both flags together are a usage refusal (exit 2) with the full command line, before anything is read',
    async (name, run) => {
      const w = makeWorld({})
      expect(await run(['--adopt-drift', '--discard-drift'], w.deps)).toBe(2)
      expect(w.err.join('\n')).toContain(`usage: vibase-server ${name} [--dry-run] [--yes]`)
      expect(w.err.join('\n')).toContain('cannot be used together')
      expect(w.fetchUrls).toEqual([])
      expect(w.wrangler).toEqual([])
    },
  )
  it('change-host and setup refuse both flags together too', async () => {
    const w = makeWorld({})
    expect(await runChangeHost(['--api-host', NEW_HOST, '--adopt-drift', '--discard-drift'], w.deps)).toBe(2)
    expect(w.err.join('\n')).toContain('usage: vibase-server change-host --api-host <host>')
    const s = setupResume({})
    expect(await runSetup([...NONE_ARGS, '--adopt-drift', '--discard-drift'], s.w.deps)).toBe(2)
    expect(s.w.err.join('\n')).toContain('usage: vibase-server setup')
  })
  it.each([
    ['status', runStatus, 'usage: vibase-server status'],
    ['owner-reset', runOwnerReset, 'usage: vibase-server owner-reset'],
  ] as const)('%s: either flag is refused (exit 2) with a full command line', async (_n, run, usage) => {
    for (const flag of ['--adopt-drift', '--discard-drift']) {
      const w = makeWorld({})
      expect(await run([flag], w.deps)).toBe(2)
      expect(w.err.join('\n')).toContain(flag)
      expect(w.err.join('\n')).toContain(usage)
    }
  })
  it('the help names both flags on the four commands that take them', () => {
    for (const cmd of ['upgrade', 'redeploy', 'change-host', 'setup']) {
      const entry = INSTANCE_HELP.slice(INSTANCE_HELP.indexOf(`vibase-server ${cmd}`)).split('\n\n')[0]!
      expect(entry, cmd).toContain('--adopt-drift | --discard-drift')
    }
  })
  it('the dispatcher refuses a drift flag on status (exit 2)', async () => {
    const out: string[] = []
    const code = await runInstance(['status', '--adopt-drift'], {
      stdout: (t) => out.push(t),
      stderr: (t) => out.push(t),
      env: {},
    })
    expect(code).toBe(2)
  })
})

// ---- 6. status ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

/** A folder whose instance is at this build with current migrations: `status` exits 0 and `upgrade` has nothing to do. */
function currentWorld(settingsAnswer: (vars: Record<string, string>) => Response) {
  return makeWorld({
    settingsAnswer,
    fetch: () =>
      json(200, {
        ...HEALTH,
        commit: PKG_COMMIT,
        initialised: true,
        version: '0.1.0',
        migrations: { ...HEALTH.migrations, status: 'current' },
      }),
  })
}

describe('6. status reports drift', () => {
  it('both groups, exit 0, writing nothing and starting no write command', async () => {
    const w = currentWorld(answer({ observability: OBS_OFF, compatibility_date: '2020-01-01' }))
    put(w.folder, OVERRIDES_FILE, '{}\n')
    const before = snapshot(w.folder)
    expect(await runStatus([], w.deps), w.all()).toBe(0)
    const out = w.out.join('\n')
    expect(out).toMatch(/worker settings: drift in observability/)
    expect(out).toContain('observability: live disabled, next deploy {"enabled":true}')
    expect(out).toContain('compatibility_date: live "2020-01-01"')
    expect(out).toContain('Vibase-owned: this deploy restores it')
    expect(snapshot(w.folder)).toEqual(before)
    expect(mutating(w)).toEqual([])
  })
  it('no overrides file yet: says the first deploy keeps the live values, and lists them', async () => {
    const w = currentWorld(answer({ observability: OBS_OFF }))
    expect(await runStatus([], w.deps), w.all()).toBe(0)
    expect(w.out.join('\n')).toMatch(
      /no wrangler\.overrides\.jsonc yet: the first deploy keeps these live values: observability \{"enabled":false\}/,
    )
    expect(existsSync(join(w.folder, OVERRIDES_FILE))).toBe(false)
  })
  it('no drift is said so; an unreadable answer is said, never a refusal', async () => {
    const w = currentWorld(answer({}))
    put(w.folder, OVERRIDES_FILE, '{}\n')
    expect(await runStatus([], w.deps), w.all()).toBe(0)
    expect(w.out.join('\n')).toContain('worker settings: no drift')
    const bad = currentWorld(() => json(403, { success: false, errors: [{ code: 10000 }] }))
    expect(await runStatus([], bad.deps), bad.all()).toBe(0)
    expect(bad.out.join('\n')).toMatch(/worker settings: not compared/)
  })
})

// ---- 7. seeding --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe('7. seeding the first deploy from the live Worker', () => {
  it('no overrides file over an existing Worker: exactly the overridable keys that differ from the defaults are kept, without a refusal', async () => {
    const h = upgradeHarness(HEALTH, 'redeploy', [], {
      settingsAnswer: answer({ observability: OBS_OFF, limits: { cpu_ms: 9 }, logpush: false, tail_consumers: [] }),
    })
    expect(existsSync(join(h.folder, OVERRIDES_FILE))).toBe(false)
    expect(await h.run(), h.err()).toBe(0)
    expect(h.deployed()!.observability).toEqual({ enabled: false })
    expect(h.deployed()!.limits).toEqual({ cpu_ms: 9 })
    const text = read(h.folder, OVERRIDES_FILE)
    expect(parse(text)).toEqual({ observability: { enabled: false }, limits: { cpu_ms: 9 } })
    expect(text.startsWith('// Your own Worker settings.')).toBe(true)
    expect(h.out()).toContain(`${OVERRIDES_FILE} is new: commit it`)
  })
  it('a Worker whose settings are the defaults seeds {}: the file is the template', async () => {
    const h = upgradeHarness(HEALTH, 'redeploy', [])
    expect(await h.run(), h.err()).toBe(0)
    expect(read(h.folder, OVERRIDES_FILE)).toBe(OVERRIDES_TEMPLATE_TEXT)
  })
  it('a new instance (no Worker over the name) gets {} and no refusal', async () => {
    const h = upgradeHarness(HEALTH, 'redeploy', [], { settingsAnswer: none })
    expect(await h.run(), h.err()).toBe(0)
    expect(read(h.folder, OVERRIDES_FILE)).toBe(OVERRIDES_TEMPLATE_TEXT)
  })
  it('an existing overrides file is never seeded: the drift rule applies', async () => {
    const h = upgradeHarness(HEALTH, 'redeploy', [], { settingsAnswer: answer(DRIFTED) })
    put(h.folder, OVERRIDES_FILE, '{}\n')
    expect(await h.run()).toBe(2)
    expect(read(h.folder, OVERRIDES_FILE)).toBe('{}\n')
  })
  it('change-host and setup seed the same way', async () => {
    const c = changeHostHarness([], DRIFTED)
    expect(await c.run(), c.err()).toBe(0)
    expect(parse(read(c.folder, OVERRIDES_FILE)).observability).toEqual({ enabled: false })
    const s = setupResume({ deployedConfig: DRIFTED })
    expect(await runSetup(NONE_ARGS, s.w.deps), s.w.all()).toBe(0)
    expect(parse(read(s.w.folder, OVERRIDES_FILE)).observability).toEqual({ enabled: false })
    const fresh = readFileSync(join(s.w.folder, COMMITTED_FILE), 'utf8')
    const settings = loadSettings(s.w.settingsPath)
    expect(
      inspectCommitted(s.w.folder, generateCommitted(s.w.pkg.dir, settings, { observability: { enabled: false } }))
        .state,
    ).toBe('current')
    expect(fresh).toContain('"enabled": false')
  })
})

// ---- 8. the kits' fake Cloudflare -------------------------------------------------------------------------------------------------------------------------------------------------------------------

describe('8. the kit default is a no-drift Worker', () => {
  it('a redeploy and an upgrade run on the default settings answer with no refusal and no drift line', async () => {
    for (const mode of ['redeploy', 'upgrade'] as const) {
      const h = upgradeHarness(HEALTH, mode, [])
      put(h.folder, OVERRIDES_FILE, '{}\n')
      expect(await h.run(), h.err()).toBe(0)
      expect(h.out()).not.toMatch(/drift:/)
    }
  })
  it('the default answer is the recorded shape (the API fill-ins and the base config compatibility settings)', async () => {
    const r = (await workerSettingsAnswer({ A: 'b' }).json()) as { result: Record<string, any> }
    expect(r.result.observability.head_sampling_rate).toBe(1)
    expect(r.result.logpush).toBe(false)
    expect(r.result.bindings).toEqual([{ type: 'plain_text', name: 'A', text: 'b' }])
  })
})

// ---- setup resuming over its own Worker --------------------------------------------------------------------------------------------------------------------------------------------------------------

/** An unfinished install: both databases and the bucket exist and are migrated, the Worker is deployed at an older version, and `deployedConfig` is what its settings show. */
function setupResume(o: { deployedConfig?: Record<string, unknown> }): SetupWorld {
  return setupWorld({
    d1,
    terminal: true,
    answers: ['y', 'y', 'y', 'y'],
    sim: {
      d1s: [
        { uuid: UUID, name: 'vault-demo' },
        { uuid: CONTROL_UUID, name: 'vb-control-demo' },
      ],
      r2s: ['vault-demo-bodies'],
      applied: [...ALL_MIGRATIONS],
      controlApplied: [...CONTROL_ALL],
      marker: { organization_id: 'org-1', auth_provider: 'none', auth_org_id: 'demo', organizations: 1 },
      deployed: { version: '0.0.9', commit: null },
      ...(o.deployedConfig === undefined ? {} : { deployedConfig: o.deployedConfig }),
    },
    controlMarker: 'org-1',
  })
}
