// [[OPS927]] C2 (#959) groups 1 to 8, the engine-neutral half: the folder's overrides reach every deploy, the overrides file is created and never rewritten, the committed file's shape and checksum, the
// edit check, its wiring into upgrade, redeploy and change-host, `status`, and the installer's header check. `setup`'s cases (a real local D1 behind its bootstrap) are `committed-config-setup.test.ts`.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { unstable_readConfig } from 'wrangler'
import { runButtonInstall } from './button-install.js'
import { runChangeHost } from './change-host.js'
import {
  COMMITTED_FILE,
  canonical,
  committedText,
  generateCommitted,
  inspectCommitted,
  loadFolderConfig,
  syncCommitted,
} from './committed-config.js'
import { withGeneratedConfig } from './config.js'
import { OVERRIDES_FILE, OVERRIDES_TEMPLATE_TEXT } from './overrides.js'
import { parseSettings } from './settings.js'
import { runStatus } from './status.js'
import { runRedeploy, runUpgrade } from './upgrade.js'
import { mkClone, world as buttonWorld } from './button-install-kit.js'
import { ALL_MIGRATIONS, API_HOST, setupWorld, type SetupWorld } from './setup-kit.js'
import { healthOfModule } from './schema-file-kit.js'
import {
  CONTROL_ALL,
  CONTROL_UUID,
  SECRETS_TEXT,
  UUID,
  bindingOf,
  captureHealthBody,
  cleanup,
  controlSettings,
  instanceKeysListed,
  makeWorld,
  mkTmp,
  stagedPackage,
  trackerJson,
  validSettings,
  type World,
} from './test-kit.js'
import { openWorkerPair, type WorkerPair } from '../../src/test/kit.js'

let HEALTH: Record<string, any>
let pair: WorkerPair
beforeAll(async () => {
  HEALTH = await captureHealthBody()
  pair = await openWorkerPair()
}, 60_000)
afterAll(async () => {
  await pair.dispose()
})
afterEach(async () => {
  cleanup()
  await pair.reset()
})

const WRANGLER_JSONC = COMMITTED_FILE
const read = (dir: string, name: string) => readFileSync(join(dir, name), 'utf8')
const put = (dir: string, name: string, text: string) => writeFileSync(join(dir, name), text)
/** Every file of the folder with its bytes, to prove a refusal changed nothing. */
const snapshot = (dir: string): Record<string, string> =>
  Object.fromEntries(readdirSync(dir).map((n) => [n, statSync(join(dir, n)).isFile() ? read(dir, n) : '<dir>']))
const settingsOf = () => parseSettings(JSON.stringify(validSettings()), '/s.json')
const LIMITS = '{ "limits": { "cpu_ms": 77 } }'

// ---- the paths that deploy ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------

const PKG_VERSION = '0.1.0'
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

interface Harness {
  folder: string
  /** Files the world's folder holds before the run. */
  run(): Promise<number>
  /** The wrangler `deploy` call's generated config, `null` when none ran. */
  deployed(): Record<string, any> | null
  /** What reached the network or a child process. */
  touched(): number
  out(): string
  err(): string
  /** The next deploy fails. */
  failDeploy(): void
  /** The deploy succeeds but `/health` never shows the new version. */
  failVerify?(): void
}

/** upgrade and redeploy: a behind instance on the staged package. */
function upgradeHarness(mode: 'upgrade' | 'redeploy', argv: string[] = []): Harness {
  let deployed = false
  let failing = false
  let stuck = false
  let applied = ['0001_a.sql']
  const w: World = makeWorld({
    fetch: (url) => {
      const path = new URL(url).pathname
      if (path === '/health')
        return json(200, {
          ...HEALTH,
          initialised: true,
          version: deployed && !stuck ? PKG_VERSION : '0.0.9',
          migrations: { ...HEALTH.migrations, status: applied.length >= 2 ? 'current' : 'behind' },
        })
      if (path === '/openapi.json') return json(404, { error: { code: 'not_found', message: 'not found' } })
      return json(401, { error: { code: 'unauthorized', message: 'unauthorized' } })
    },
    runner: (args) => {
      const listed = instanceKeysListed(args)
      if (listed) return listed
      const sub = args.slice(0, 3).join(' ')
      if (bindingOf(args) === 'CONTROL_DB')
        return sub.startsWith('d1 execute')
          ? { status: 0, stdout: trackerJson(CONTROL_ALL), stderr: '' }
          : { status: 0, stdout: 'applied', stderr: '' }
      if (sub.startsWith('d1 execute')) return { status: 0, stdout: trackerJson(applied), stderr: '' }
      if (sub.startsWith('d1 migrations apply')) {
        applied = [...ALL_MIGRATIONS]
        return { status: 0, stdout: 'applied', stderr: '' }
      }
      if (sub.startsWith('deploy')) {
        if (failing) return { status: 1, stdout: '', stderr: 'deploy blew up' }
        deployed = true
        return { status: 0, stdout: 'deployed', stderr: '' }
      }
      return { status: 1, stdout: '', stderr: `unexpected wrangler call ${args.join(' ')}` }
    },
  })
  const start = mode === 'upgrade' ? runUpgrade : runRedeploy
  return {
    folder: w.folder,
    run: () => start([...argv, '--yes'], w.deps),
    deployed: () => {
      const c = w.wrangler.find((x) => x.args[0] === 'deploy')
      return c?.configText ? (JSON.parse(c.configText) as Record<string, any>) : null
    },
    touched: () => w.fetchCalls.length + w.wrangler.length,
    out: () => w.out.join('\n'),
    err: () => w.err.join('\n'),
    failDeploy: () => void (failing = true),
    failVerify: () => void (stuck = true),
  }
}

/** change-host: a recorded Better Auth instance moved to a second custom host. */
function changeHostHarness(argv: string[] = []): Harness {
  const OLD = API_HOST
  const NEW = 'api2.demo.invalid'
  let s: SetupWorld
  const vars = (base: string) => ({
    AUTH_PROVIDER: 'better-auth',
    PUBLIC_BASE_URL: base,
    CORS_ALLOWED_ORIGINS: 'https://app.demo.invalid',
  })
  s = setupWorld({
    d1: {} as never,
    secretsText: SECRETS_TEXT,
    settings: controlSettings({ vars: vars(`https://${OLD}`) }),
    interceptFetch: (url) => {
      if (!url.endsWith('/health') || s.sim.deployed === null) return undefined
      const deploy =
        s.sim.failDeploy || s.sim.deployNoop ? undefined : s.w.wrangler.filter((c) => c.args[0] === 'deploy').at(-1)
      return json(200, {
        status: 'ok',
        version: s.sim.deployed.version,
        commit: s.sim.deployed.commit,
        initialised: true,
        migrations: { status: 'current' },
        schema: deploy ? healthOfModule(deploy.staged!.module) : null,
      })
    },
    sim: {
      d1s: [
        { uuid: UUID, name: 'vault-demo' },
        { uuid: CONTROL_UUID, name: 'ctl-recorded-name' },
      ],
      r2s: ['vault-demo-bodies'],
      applied: [...ALL_MIGRATIONS],
      controlApplied: [...CONTROL_ALL],
      apiSecrets: ['AUTH_SECRET', 'GOOGLE_CLIENT_SECRET', 'OAUTH_STATE_SECRET', 'CREDENTIALS_KEY'],
    },
  })
  const m = JSON.parse(readFileSync(`${s.w.pkg.dir}/release.json`, 'utf8')) as { version: string; commit: string }
  s.sim.deployed = { version: m.version, commit: m.commit }
  return {
    folder: s.w.folder,
    run: () => runChangeHost(['--api-host', NEW, '--yes', ...argv], s.w.deps),
    deployed: () => {
      const c = s.w.wrangler.find((x) => x.args[0] === 'deploy')
      return c?.configText ? (JSON.parse(c.configText) as Record<string, any>) : null
    },
    touched: () => s.w.fetchCalls.length + s.w.wrangler.length,
    out: () => s.w.out.join('\n'),
    err: () => s.w.err.join('\n'),
    failDeploy: () => void (s.sim.failDeploy = true),
  }
}

const PATHS: [string, (argv?: string[]) => Harness][] = [
  ['upgrade', (a) => upgradeHarness('upgrade', a)],
  ['redeploy', (a) => upgradeHarness('redeploy', a)],
  ['change-host', (a) => changeHostHarness(a)],
]

describe('1. the folder override reaches every CLI deploy', () => {
  it.each(PATHS)(
    '%s: a limits override is in the deployed config; no file is the D4 default; an off-list key refuses with no network call',
    async (_n, make) => {
      const withFile = make()
      put(withFile.folder, OVERRIDES_FILE, `// mine\n${LIMITS}\n`)
      expect(await withFile.run(), withFile.err()).toBe(0)
      expect(withFile.deployed()!.limits).toEqual({ cpu_ms: 77 })

      const none = make()
      expect(await none.run(), none.err()).toBe(0)
      expect(none.deployed()!.limits).toBeUndefined()
      expect(none.deployed()!.observability).toEqual({ enabled: true })

      const bad = make()
      put(bad.folder, OVERRIDES_FILE, '{ "vars": { "A": "b" } }')
      const before = snapshot(bad.folder)
      expect(await bad.run()).toBe(2)
      expect(bad.err()).toMatch(/vars.*Vibase-owned/s)
      expect(bad.touched()).toBe(0)
      expect(snapshot(bad.folder)).toEqual(before)
    },
  )
})

describe('2. the overrides file is created, never rewritten', () => {
  it('the created text is the release template file', () => {
    const template = readFileSync(
      new URL('../../../release/template/wrangler.overrides.jsonc', import.meta.url),
      'utf8',
    )
    expect(OVERRIDES_TEMPLATE_TEXT).toBe(template)
  })
  it.each(PATHS)(
    '%s: created with the template text when missing; an existing one is byte-identical after the run',
    async (_n, make) => {
      const fresh = make()
      expect(await fresh.run(), fresh.err()).toBe(0)
      expect(read(fresh.folder, OVERRIDES_FILE)).toBe(OVERRIDES_TEMPLATE_TEXT)
      expect(fresh.out()).toContain(`${OVERRIDES_FILE} is new: commit it`)

      const mine = make()
      const text = `// my comment\n{\n  "limits": { "cpu_ms": 5, }, // tight\n}\n`
      put(mine.folder, OVERRIDES_FILE, text)
      expect(await mine.run(), mine.err()).toBe(0)
      expect(read(mine.folder, OVERRIDES_FILE)).toBe(text)
      expect(mine.out()).not.toContain(`${OVERRIDES_FILE} is new`)
    },
  )
})

describe("3. the committed file's shape", () => {
  const fresh = (overrides = {}) => generateCommitted(stagedPackage().dir, settingsOf(), overrides)
  it('has the header, folder-relative paths, and every other key as the per-run config has it; wrangler reads it with no diagnostics', () => {
    const dir = mkTmp('ops959-')
    const c = fresh({ limits: { cpu_ms: 9 } })
    put(dir, WRANGLER_JSONC, committedText(c))
    const text = read(dir, WRANGLER_JSONC)
    const lines = text.split('\n')
    expect(lines[0]).toBe(
      '// Generated by vibase-server from vibase.json and wrangler.overrides.jsonc. Do not edit this file:',
    )
    expect(lines[1]).toBe(
      '// put your own Worker settings in wrangler.overrides.jsonc (overridable: observability, logpush, tail_consumers, limits).',
    )
    expect(lines[2]).toMatch(/^\/\/ vibase-checksum: sha256:[0-9a-f]{64}$/)
    expect(c.main).toBe('node_modules/@vibase/server-d1/worker/worker.js')
    expect(c.assets.directory).toBe('node_modules/@vibase/server-d1/assets')
    expect(c.d1_databases.map((d: any) => d.migrations_dir)).toEqual([
      'node_modules/@vibase/server-d1/migrations',
      'node_modules/@vibase/server-d1/control-migrations',
    ])
    const perRun = withGeneratedConfig(
      {
        packageDir: stagedPackage().dir,
        settings: settingsOf(),
        tmpRoot: mkTmp(),
        overrides: { limits: { cpu_ms: 9 } },
      },
      (p) => JSON.parse(readFileSync(p, 'utf8')) as Record<string, any>,
    )
    for (const k of Object.keys(perRun)) {
      if (k === 'main' || k === 'assets' || k === 'd1_databases' || k === 'rules') continue
      expect(c[k], k).toEqual(perRun[k])
    }
    const cfg = unstable_readConfig({ config: join(dir, WRANGLER_JSONC) })
    expect(cfg.limits).toEqual({ cpu_ms: 9 })
    expect(cfg.name).toBe('vault-demo')
  })
})

describe('4. the checksum is canonical', () => {
  const fresh = () => generateCommitted(stagedPackage().dir, settingsOf(), {})
  const check = (dir: string) => inspectCommitted(dir, fresh()).state
  const reorder = (v: any): any =>
    Array.isArray(v)
      ? v.map(reorder)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .reverse()
              .map((k) => [k, reorder(v[k])]),
          )
        : v
  it('a reformat (re-indent, keys reordered) still matches', () => {
    const dir = mkTmp('ops959-')
    const text = committedText(fresh())
    const [h1, h2, h3, ...body] = text.split('\n')
    put(dir, WRANGLER_JSONC, `${[h1, h2, h3].join('\n')}\n${JSON.stringify(reorder(JSON.parse(body.join('\n'))))}\n`)
    expect(check(dir)).toBe('current')
    expect(canonical(reorder(fresh()))).toBe(canonical(fresh()))
  })
  it('one changed value, or a removed checksum line, does not', () => {
    const dir = mkTmp('ops959-')
    put(dir, WRANGLER_JSONC, committedText(fresh()).replace('"workers_dev": false', '"workers_dev": true'))
    expect(check(dir)).toBe('edited')
    put(dir, WRANGLER_JSONC, committedText(fresh()).replace(/^\/\/ vibase-checksum.*\n/m, ''))
    expect(check(dir)).toBe('edited')
  })
})

describe('5. the edit check (matrix)', () => {
  const settings = () => settingsOf()
  const load = (dir: string, over?: Record<string, unknown>) =>
    loadFolderConfig(
      dir,
      stagedPackage().dir,
      over ? parseSettings(JSON.stringify(validSettings(over)), '/s.json') : settings(),
      true,
    )
  const folderWith = (text?: string) => {
    const dir = mkTmp('ops959-')
    if (text !== undefined) put(dir, WRANGLER_JSONC, text)
    return dir
  }
  const written = (_dir: string) => committedText(generateCommitted(stagedPackage().dir, settings(), {}))

  it('missing: written by the writer, with the line', () => {
    const dir = folderWith()
    expect(load(dir).state.state).toBe('missing')
    const lines = syncCommitted(dir, stagedPackage().dir, settings(), {})
    expect(lines).toContain(`${WRANGLER_JSONC} was generated: commit it`)
    expect(read(dir, WRANGLER_JSONC)).toBe(written(dir))
  })
  it('matches and unchanged: no write (bytes and mtime) and no line', async () => {
    const dir = folderWith(written(''))
    put(dir, OVERRIDES_FILE, OVERRIDES_TEMPLATE_TEXT)
    const before = statSync(join(dir, WRANGLER_JSONC)).mtimeMs
    await new Promise((r) => setTimeout(r, 15))
    expect(syncCommitted(dir, stagedPackage().dir, settings(), {})).toEqual([])
    expect(statSync(join(dir, WRANGLER_JSONC)).mtimeMs).toBe(before)
    expect(read(dir, WRANGLER_JSONC)).toBe(written(dir))
  })
  it('matches but stale (a var changed): regenerated, with the line', () => {
    const dir = folderWith(written(''))
    put(dir, OVERRIDES_FILE, OVERRIDES_TEMPLATE_TEXT)
    const next = parseSettings(JSON.stringify(validSettings({ vars: { AUTH_PROVIDER: '', X: 'y' } })), '/s.json')
    expect(load(dir, { vars: { AUTH_PROVIDER: '', X: 'y' } }).state.state).toBe('stale')
    expect(syncCommitted(dir, stagedPackage().dir, next, {})).toEqual([`${WRANGLER_JSONC} was regenerated: commit it`])
    expect(JSON.parse(read(dir, WRANGLER_JSONC).split('\n').slice(3).join('\n')).vars).toEqual({
      AUTH_PROVIDER: '',
      X: 'y',
    })
  })
  it('an edited overridable key is listed to move; an edited Vibase-owned key to revert; both in the one refusal, nothing written', () => {
    const edit = (text: string) =>
      text
        .replace('"observability": {', '"observability": { "x": 1,')
        .replace('"workers_dev": false', '"workers_dev": true')
    const dir = folderWith(edit(written('')))
    put(dir, OVERRIDES_FILE, '{}')
    const before = snapshot(dir)
    let message = ''
    try {
      load(dir)
    } catch (e) {
      message = (e as Error).message
    }
    expect(message).toMatch(/move to wrangler\.overrides\.jsonc: observability/)
    expect(message).toMatch(/Vibase-owned.*revert.*: workers_dev/s)
    expect(message).not.toMatch(/Vibase-owned[^\n]*observability/)
    expect(message.split('\n').at(-1)).toBe('once moved, delete wrangler.jsonc and run the command again')
    expect(snapshot(dir)).toEqual(before)
  })
  it('unparsable: refused, nothing written', () => {
    const dir = folderWith('// Generated by vibase-server\n{ "name": ')
    const before = snapshot(dir)
    expect(() => load(dir)).toThrow(/does not parse/)
    expect(snapshot(dir)).toEqual(before)
  })
  it('an edited file refuses a whole command (exit 2) with vibase.json, the overrides file and wrangler.jsonc byte-identical', async () => {
    const h = upgradeHarness('upgrade')
    put(h.folder, OVERRIDES_FILE, '{}\n')
    const edited = written('').replace('"workers_dev": false', '"workers_dev": true')
    put(h.folder, WRANGLER_JSONC, edited)
    const before = snapshot(h.folder)
    expect(await h.run()).toBe(2)
    expect(h.err()).toMatch(/Vibase-owned.*workers_dev/s)
    expect(snapshot(h.folder)).toEqual(before)
  })
})

describe('6. wired into each writing command', () => {
  it.each(PATHS)('%s: an edited file refuses before any network call or child process', async (_n, make) => {
    const h = make()
    put(h.folder, WRANGLER_JSONC, '// Generated by vibase-server\n{ "name": "hand" }\n')
    const before = snapshot(h.folder)
    expect(await h.run()).toBe(2)
    expect(h.touched()).toBe(0)
    expect(snapshot(h.folder)).toEqual(before)
  })
  it.each(PATHS)(
    '%s: success writes the file after the deploy, with the line; a failed deploy leaves the old file',
    async (_n, make) => {
      const ok = make()
      expect(await ok.run(), ok.err()).toBe(0)
      expect(existsSync(join(ok.folder, WRANGLER_JSONC))).toBe(true)
      expect(ok.out()).toContain(`${WRANGLER_JSONC} was generated: commit it`)
      const file = read(ok.folder, WRANGLER_JSONC)
      expect(inspectCommitted(ok.folder, JSON.parse(file.split('\n').slice(3).join('\n'))).state).toBe('current')

      const failing = make()
      failing.failDeploy()
      expect(await failing.run()).toBe(3)
      expect(existsSync(join(failing.folder, WRANGLER_JSONC))).toBe(false)
      const old = make()
      const oldText = committedText(generateCommitted(stagedPackage().dir, settingsOf(), {}))
      put(old.folder, WRANGLER_JSONC, oldText)
      old.failDeploy()
      expect(await old.run()).toBe(3)
      expect(read(old.folder, WRANGLER_JSONC)).toBe(oldText)
    },
  )
  it.each(['upgrade', 'redeploy'] as const)(
    '%s: a verify failing after the deploy still announces the files it wrote (exit 3)',
    async (mode) => {
      const h = upgradeHarness(mode)
      h.failVerify!()
      expect(await h.run()).toBe(3)
      expect(existsSync(join(h.folder, WRANGLER_JSONC))).toBe(true)
      expect(h.out()).toContain(`${WRANGLER_JSONC} was generated: commit it`)
    },
  )
  it.each(PATHS)('%s: --dry-run writes neither file', async (_n, make) => {
    const h = make(['--dry-run'])
    expect(await h.run(), h.err()).toBe(0)
    expect(existsSync(join(h.folder, WRANGLER_JSONC))).toBe(false)
    expect(existsSync(join(h.folder, OVERRIDES_FILE))).toBe(false)
  })
  it("change-host's file shows the regenerated routes", async () => {
    const h = changeHostHarness()
    expect(await h.run(), h.err()).toBe(0)
    const body = JSON.parse(read(h.folder, WRANGLER_JSONC).split('\n').slice(3).join('\n'))
    expect(body.routes).toEqual([{ pattern: 'api2.demo.invalid', custom_domain: true }])
  })
})

describe('7. status reports and never writes', () => {
  async function statusIn(prep: (folder: string, fresh: Record<string, any>) => void) {
    const h = makeStatusWorld()
    prep(h.w.folder, generateCommitted(h.w.pkg.dir, parseSettings(JSON.stringify(validSettings()), '/s.json'), {}))
    const before = snapshot(h.w.folder)
    const code = await runStatus([], h.w.deps)
    expect(snapshot(h.w.folder)).toEqual(before)
    return { code, out: h.w.out.join('\n') }
  }
  function makeStatusWorld() {
    const w = makeWorld({
      fetch: () =>
        json(200, {
          ...HEALTH,
          initialised: true,
          version: PKG_VERSION,
          migrations: { ...HEALTH.migrations, status: 'current' },
        }),
      runner: (args) =>
        instanceKeysListed(args) ?? {
          status: 0,
          stdout: trackerJson(bindingOf(args) === 'CONTROL_DB' ? CONTROL_ALL : ALL_MIGRATIONS),
          stderr: '',
        },
    })
    return { w }
  }
  it('current', async () => {
    const r = await statusIn((f, fresh) => put(f, WRANGLER_JSONC, committedText(fresh)))
    expect(r.code).toBe(0)
    expect(r.out).toContain('wrangler.jsonc: current')
  })
  it('stale', async () => {
    const r = await statusIn((f, fresh) => put(f, WRANGLER_JSONC, committedText({ ...fresh, vars: { OLD: '1' } })))
    expect(r.code).toBe(0)
    expect(r.out).toContain('wrangler.jsonc: stale')
  })
  it('edited, with the keys', async () => {
    const r = await statusIn((f, fresh) =>
      put(f, WRANGLER_JSONC, committedText(fresh).replace('"workers_dev": false', '"workers_dev": true')),
    )
    expect(r.code).toBe(0)
    expect(r.out).toMatch(/wrangler\.jsonc: edited by hand.*Vibase-owned, revert: workers_dev/)
  })
  it('missing', async () => {
    const r = await statusIn(() => {})
    expect(r.code).toBe(0)
    expect(r.out).toContain('wrangler.jsonc: missing')
  })
})

describe("8. the installer's header check", () => {
  const generatedClone = (edit: (t: string) => string) => {
    const c = mkClone()
    const fresh = generateCommitted(stagedPackage().dir, settingsOf(), {})
    put(c.dir, WRANGLER_JSONC, edit(committedText(fresh)))
    return c
  }
  const go = async (config: string, dry: boolean) => {
    const w = buttonWorld(pair)
    const code = await runButtonInstall(['--config', config, ...(dry ? ['--dry-run'] : [])], w.w.deps)
    return { code, w }
  }
  it.each([false, true])('a header with a wrong checksum exits 2 with zero network calls (dry-run %s)', async (dry) => {
    const c = generatedClone((t) => t.replace('"workers_dev": false', '"workers_dev": true'))
    const { code, w } = await go(c.config, dry)
    expect(code).toBe(2)
    expect(w.w.err.join('\n')).toMatch(/edited by hand/)
    expect(w.w.fetchCalls).toEqual([])
    expect(w.w.wrangler).toEqual([])
  })
  it('an intact generated file passes the check', async () => {
    const c = generatedClone((t) => t)
    const { w } = await go(c.config, true)
    expect(w.w.err.join('\n')).not.toMatch(/edited by hand/)
  })
  it('a manifest without the header installs as before', async () => {
    const c = mkClone()
    const { code, w } = await go(c.config, true)
    expect(w.w.err.join('\n')).not.toMatch(/edited by hand/)
    expect(code).toBe(0)
  })
})
