// [[OPS927]] C2 (#959) groups 1 to 8, the engine-neutral half: the folder's overrides reach every deploy, the overrides file is created and never rewritten, the committed file's shape and checksum, the
// edit check, its wiring into upgrade, redeploy and change-host, `status`, and the installer's header check. `setup`'s cases (a real local D1 behind its bootstrap) are `committed-config-setup.test.ts`.
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { unstable_readConfig } from 'wrangler'
import { runButtonInstall } from './deploy.js'
import { changeHostHarness, PKG_VERSION, upgradeHarness, type Harness } from './deploy-harness-kit.js'
import { json } from './deploy-harness-kit.js'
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
import { mkClone, world as buttonWorld } from './button-install-kit.js'
import { ALL_MIGRATIONS } from './setup-kit.js'
import {
  CONTROL_ALL,
  bindingOf,
  captureHealthBody,
  cleanup,
  instanceKeysListed,
  makeWorld,
  mkTmp,
  stagedPackage,
  trackerJson,
  validSettings,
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

const PATHS: [string, (argv?: string[]) => Harness][] = [
  ['upgrade', (a) => upgradeHarness(HEALTH, 'upgrade', a)],
  ['redeploy', (a) => upgradeHarness(HEALTH, 'redeploy', a)],
  ['change-host', (a) => changeHostHarness(a)],
]

describe('1. the folder override reaches every CLI deploy', () => {
  it.each(PATHS)(
    '%s: a limits override is in the deployed config; no file is the D4 default; an off-list key refuses with no network call',
    async (_n, make) => {
      // [[OPS960]]: a folder with an overrides file but no committed file has no baseline, so the live Worker (no limits) differs from the file's `limits`: the run says which way it goes.
      const withFile = make(['--discard-drift'])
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

      const mine = make(['--discard-drift'])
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

// [[DX1052]] 1052.6: the binding is unconditional, so the committed mirror carries it for every folder, and a file from the release before judges as a regeneration.
describe('3b. the AUTOMATIONS binding in the committed file', () => {
  const fresh = () => generateCommitted(stagedPackage().dir, settingsOf(), {})
  it('is in the committed mirror and the per-run config alike, whatever the folder holds', () => {
    const binding = [{ binding: 'AUTOMATIONS', service: 'vb-automations-demo' }]
    expect(fresh().services).toEqual(binding)
    const perRun = withGeneratedConfig(
      { packageDir: stagedPackage().dir, settings: settingsOf(), tmpRoot: mkTmp() },
      (p) => JSON.parse(readFileSync(p, 'utf8')) as Record<string, any>,
    )
    expect(perRun.services).toEqual(binding)
  })
  it('a committed file from the release before (no binding, its own checksum intact) is stale, not edited', () => {
    const dir = mkTmp('dx1052-')
    const { services: _gone, ...before } = fresh()
    put(dir, WRANGLER_JSONC, committedText(before))
    expect(inspectCommitted(dir, fresh()).state).toBe('stale')
    put(dir, WRANGLER_JSONC, committedText(fresh()))
    expect(inspectCommitted(dir, fresh()).state).toBe('current')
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
    const h = upgradeHarness(HEALTH, 'upgrade')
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
      const h = upgradeHarness(HEALTH, mode)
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
