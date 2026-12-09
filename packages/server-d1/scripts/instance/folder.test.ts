// [[DX956]] C1: the instance folder. D1 and D12 (the lookup, and its refusal with the pointer), D3 (the secrets order), D4 (the schema file at status), D11 (the flags of the six commands).
// Every case runs a real command on the instance kit's fake world: the folder is a temp directory injected as `deps.cwd`, never the process's own.
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { findInstanceFolder, secretsPathFor } from './folder.js'
import { runChangeHost } from './change-host.js'
import { runOwnerReset } from './owner-reset.js'
import { ext } from './schema-file-kit.js'
import { checkSetupFlags } from './setup-args.js'
import { runSetup } from './setup.js'
import { runStatus } from './status.js'
import { runRedeploy, runUpgrade } from './upgrade.js'
import {
  ACCOUNT,
  captureHealthBody,
  cleanup,
  controlSettings,
  makeWorld,
  mkTmp,
  SECRETS_TEXT,
  TOKEN,
  validSettings,
  type World,
  type WorldOptions,
} from './test-kit.js'

afterEach(cleanup)
let HEALTH: Record<string, any>
beforeAll(async () => {
  HEALTH = await captureHealthBody()
}, 60_000)
const health = () =>
  new Response(JSON.stringify({ ...HEALTH, version: '0.1.0' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
const world = (o: WorldOptions = {}): World => makeWorld({ health, ...o })
/** A world whose commands run in `cwd` (the folder, or one below it). */
const at = (w: World, cwd: string): World['deps'] => ({ ...w.deps, cwd })
const put = (path: string, text: string, mode = 0o600) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, text)
  chmodSync(path, mode)
}

describe('1. the walk-up lookup (D1)', () => {
  const lookup = (cwd: string, w: World) => findInstanceFolder({ cwd, env: w.deps.env, homedir: w.deps.homedir })
  it('finds vibase.json in the current folder, and from a nested subfolder two levels down', () => {
    const w = world()
    mkdirSync(join(w.folder, 'automations', 'deep'), { recursive: true })
    expect(lookup(w.folder, w).dir).toBe(w.folder)
    expect(lookup(join(w.folder, 'automations', 'deep'), w).dir).toBe(w.folder)
    expect(lookup(join(w.folder, 'automations', 'deep'), w).settingsPath).toBe(w.settingsPath)
  })
  it('the nearest of two wins, and a command run from below uses that one', async () => {
    const w = world()
    const inner = join(w.folder, 'inner')
    put(join(inner, 'vibase.json'), JSON.stringify(controlSettings({ worker: 'vb-inner' })))
    mkdirSync(join(inner, 'sub'))
    expect(lookup(join(inner, 'sub'), w).dir).toBe(inner)
    const run = world()
    put(join(run.folder, 'inner', 'vibase.json'), JSON.stringify(controlSettings({ worker: 'vb-inner' })))
    mkdirSync(join(run.folder, 'inner', 'sub'))
    expect(await runStatus([], at(run, join(run.folder, 'inner', 'sub'))), run.all()).toBe(0)
    expect(run.out.join('\n')).toContain('worker vb-inner')
    expect(run.out.join('\n')).toContain(`settings ${join(run.folder, 'inner', 'vibase.json')}`)
  })
  it('a command run in a subfolder is the same command as in the folder', async () => {
    const w = world()
    mkdirSync(join(w.folder, 'a', 'b'), { recursive: true })
    expect(await runStatus([], at(w, join(w.folder, 'a', 'b'))), w.all()).toBe(0)
    expect(w.out.join('\n')).toContain(`settings ${w.settingsPath}`)
  })
})

describe('2. no vibase.json: refused, and the pointer for the old layout (D1, D12)', () => {
  const COMMANDS: [string, (d: World['deps']) => Promise<number>][] = [
    ['status', (d) => runStatus([], d)],
    ['upgrade', (d) => runUpgrade([], d)],
    ['redeploy', (d) => runRedeploy([], d)],
    ['change-host', (d) => runChangeHost(['--api-host', 'new.demo.invalid'], d)],
    ['owner-reset', (d) => runOwnerReset([], d)],
    ['setup', (d) => runSetup(['--api-host', 'api.demo.invalid', '--auth', 'none'], d)],
  ]
  const bare = () => {
    const w = world({ settings: null })
    return { w, cwd: mkTmp('dx956-bare-') }
  }
  it.each(COMMANDS)(
    '%s: exit 2, the message names the lookup and init, nothing written, no network',
    async (_n, go) => {
      const { w, cwd } = bare()
      expect(await go(at(w, cwd))).toBe(2)
      const err = w.err.join('\n')
      expect(err).toContain(
        "no vibase.json in this folder or above: cd into the instance's folder, or create one with vibase-server init",
      )
      // The empty state: no `instances/` listing, no pointer.
      expect(err).not.toContain('init --from')
      expect(w.fetchUrls).toEqual([])
      expect(w.wrangler).toEqual([])
      expect(readdirSync(cwd)).toEqual([])
    },
  )
  it('with old instances/<env>.json files: one pointer line per env, and the old files are read by nothing', async () => {
    const { w, cwd } = bare()
    const dir = join(w.config, 'vibase', 'instances')
    // A valid old settings file at the old default path: a command must not read it.
    put(join(dir, 'demo.json'), JSON.stringify(validSettings()), 0o644)
    put(join(dir, 'second.json'), JSON.stringify(validSettings({ env: 'second' })), 0o644)
    put(join(dir, 'second.env'), 'not an instance file')
    expect(await runStatus([], at(w, cwd))).toBe(2)
    const lines = w.err.join('\n').split('\n')
    const version = JSON.parse(readFileSync(join(w.deps.packageDir, 'release.json'), 'utf8')).version as string
    expect(lines.filter((l) => l.includes('init --from'))).toEqual([
      `demo: mkdir <folder> && cd <folder> && npx @vibase/server-d1@${version} init --from demo`,
      `second: mkdir <folder> && cd <folder> && npx @vibase/server-d1@${version} init --from second`,
    ])
    expect(w.fetchUrls).toEqual([])
    expect(w.wrangler).toEqual([])
  })
  it('a vibase.json that is not valid is refused naming its path, whatever the old files say', async () => {
    const w = world({ settings: null })
    writeFileSync(w.settingsPath, '{nope')
    put(join(w.config, 'vibase', 'instances', 'demo.json'), JSON.stringify(validSettings()), 0o644)
    expect(await runStatus([], w.deps)).toBe(2)
    expect(w.err.join('\n')).toContain(w.settingsPath)
    expect(w.fetchUrls).toEqual([])
  })
})

describe('5. the secrets order (D3)', () => {
  const MACHINE = 'CLOUDFLARE_ACCOUNT_ID=machine-acct-0001\nCLOUDFLARE_API_TOKEN=machine-token-0001\n'
  const FOLDER = 'CLOUDFLARE_ACCOUNT_ID=folder-acct-0001\nCLOUDFLARE_API_TOKEN=folder-token-0001\n'
  const FLAG = 'CLOUDFLARE_ACCOUNT_ID=flag-acct-0001\nCLOUDFLARE_API_TOKEN=flag-token-0001\n'
  /** The Cloudflare token the wrangler child was given (the file or the environment it came from). */
  const tokenSeen = (w: World) => w.wrangler[0]?.env.CLOUDFLARE_API_TOKEN
  const go = async (o: {
    folderEnv?: string
    flag?: string
    machine?: string | null
    env?: Record<string, string>
    folderMode?: number
  }) => {
    const w = world({
      secretsText: o.machine === null ? undefined : (o.machine ?? MACHINE),
      secretsMode: o.machine === null ? null : 0o600,
      processEnv: o.env ?? {},
    })
    if (o.folderEnv !== undefined) put(join(w.folder, '.env'), o.folderEnv, o.folderMode ?? 0o600)
    const flagPath = join(mkTmp('dx956-flag-'), 'flag.env')
    if (o.flag !== undefined) put(flagPath, o.flag)
    const code = await runStatus(o.flag === undefined ? [] : ['--secrets-file', flagPath], w.deps)
    return { w, code }
  }
  it('the process environment wins over --secrets-file, over the folder .env, over the machine file (per name)', async () => {
    const a = await go({
      env: { CLOUDFLARE_API_TOKEN: 'env-token-0001', CLOUDFLARE_ACCOUNT_ID: 'env-acct-0001' },
      flag: FLAG,
      folderEnv: FOLDER,
    })
    expect(a.code, a.w.all()).toBe(0)
    expect(tokenSeen(a.w)).toBe('env-token-0001')
    const b = await go({ flag: FLAG, folderEnv: FOLDER })
    expect(tokenSeen(b.w)).toBe('flag-token-0001')
    const c = await go({ folderEnv: FOLDER })
    expect(tokenSeen(c.w)).toBe('folder-token-0001')
    const d = await go({})
    expect(tokenSeen(d.w)).toBe('machine-token-0001')
  })
  it('the folder .env present means the machine file is not read: a value only in the machine file is absent (the files are never merged)', async () => {
    const { w, code } = await go({ folderEnv: 'CLOUDFLARE_ACCOUNT_ID=folder-acct-0001\n' })
    expect(code).toBe(2)
    expect(w.err.join('\n')).toContain(`CLOUDFLARE_API_TOKEN is not set: put it in ${join(w.folder, '.env')}`)
    expect(w.wrangler).toEqual([])
    // ... and the machine file's token never reached any child or output.
    expect(w.all()).not.toContain('machine-token-0001')
  })
  it('--secrets-file present means neither the folder .env nor the machine file is read', async () => {
    const { w, code } = await go({ flag: 'CLOUDFLARE_ACCOUNT_ID=flag-acct-0001\n', folderEnv: FOLDER })
    expect(code).toBe(2)
    expect(w.err.join('\n')).toContain('CLOUDFLARE_API_TOKEN is not set')
    expect(w.all()).not.toContain('folder-token-0001')
    expect(w.all()).not.toContain('machine-token-0001')
  })
  it('a .env that is not mode 600 is refused, and so is the machine file when it is the one read', async () => {
    const a = await go({ folderEnv: FOLDER, folderMode: 0o644 })
    expect(a.code).toBe(2)
    expect(a.w.err.join('\n')).toContain(`${join(a.w.folder, '.env')} is accessible by group or others`)
    expect(a.w.wrangler).toEqual([])
    const b = world({ secretsMode: 0o644 })
    expect(await runStatus([], b.deps)).toBe(2)
    expect(b.err.join('\n')).toContain(`${b.secretsPath} is accessible by group or others`)
  })
  it('the folder .env is looked for in the instance folder, not in the folder the command runs in', async () => {
    const w = world()
    put(join(w.folder, '.env'), FOLDER)
    mkdirSync(join(w.folder, 'sub'))
    put(join(w.folder, 'sub', '.env'), FLAG)
    expect(await runStatus([], at(w, join(w.folder, 'sub'))), w.all()).toBe(0)
    expect(tokenSeen(w)).toBe('folder-token-0001')
  })
  it('secretsPathFor: the flag, else .env when it exists, else the machine path', () => {
    const w = world()
    const folder = findInstanceFolder(w.deps)
    const dep = { env: w.deps.env, homedir: w.deps.homedir }
    expect(secretsPathFor(folder, 'demo', undefined, dep)).toBe(w.secretsPath)
    put(join(w.folder, '.env'), FOLDER)
    expect(secretsPathFor(folder, 'demo', undefined, dep)).toBe(join(w.folder, '.env'))
    expect(secretsPathFor(folder, 'demo', '/x/y.env', dep)).toBe('/x/y.env')
  })
  it('the two Cloudflare values alone in the environment need no file at all', async () => {
    const { code, w } = await go({
      machine: null,
      env: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN },
    })
    expect(code, w.all()).toBe(0)
    expect(tokenSeen(w)).toBe(TOKEN)
  })
  it('the .env text is what setup reads its other values from: SECRETS_TEXT through the folder file', async () => {
    const w = world()
    put(join(w.folder, '.env'), SECRETS_TEXT)
    expect(await runStatus([], w.deps)).toBe(0)
  })
})

describe('6. status reads the folder schema file (D4)', () => {
  it('prints what the folder file holds; a missing file reads as none, an invalid one is refused naming its path', async () => {
    const withFile = world({ folderSchema: ext.a() })
    expect(await runStatus([], withFile.deps), withFile.all()).toBe(0)
    expect(withFile.out.join('\n')).toMatch(
      /schema file in the folder: [0-9a-f]{64} \(2 objects: projects__c, milestones__c\)/,
    )
    const none = world()
    expect(await runStatus([], none.deps)).toBe(0)
    expect(none.out.join('\n')).toContain('schema file in the folder: none (vibase.schema.json is missing)')
    const empty = world({ folderSchema: ext.empty() })
    expect(await runStatus([], empty.deps)).toBe(0)
    expect(empty.out.join('\n')).toMatch(/schema file in the folder: [0-9a-f]{64} \(no objects, no extend fields\)/)
    const bad = world({ folderSchema: '{nope' })
    expect(await runStatus([], bad.deps)).toBe(2)
    expect(bad.err.join('\n')).toContain(bad.schemaPath)
  })
})

describe('7. the flags (D11, matrix: command x flag)', () => {
  type Go = (argv: string[], w: World) => Promise<number>
  const SIX: [string, Go][] = [
    ['status', (a, w) => runStatus(a, w.deps)],
    ['upgrade', (a, w) => runUpgrade(a, w.deps)],
    ['redeploy', (a, w) => runRedeploy(a, w.deps)],
    ['change-host', (a, w) => runChangeHost(['--api-host', 'new.demo.invalid', ...a], w.deps)],
    ['owner-reset', (a, w) => runOwnerReset(a, w.deps)],
    ['setup', async (a) => (checkSetupFlags(a), 0)],
  ]
  it.each(
    SIX.flatMap(([n, go]) =>
      [['--env', 'demo'], ['--settings', '/x/vibase.json'], ['--env=demo']].map(
        (f) => [n, f.join(' '), go, f] as const,
      ),
    ),
  )('%s refuses `%s` as an unknown option, before any read', async (_n, _label, go, flag) => {
    const w = world()
    let said: string
    let code: number
    try {
      code = await go([...flag], w)
      said = w.err.join('\n')
    } catch (e) {
      code = 2
      said = (e as Error).message
    }
    expect(code).toBe(2)
    expect(said).toMatch(/Unknown option/)
    expect(w.fetchUrls).toEqual([])
    expect(w.wrangler).toEqual([])
  })
  it.each(SIX.slice(0, 5))('%s still accepts --secrets-file (the flag stays)', async (_n, go) => {
    const w = world()
    const path = join(mkTmp('dx956-sec-'), 'x.env')
    put(path, SECRETS_TEXT)
    await go(['--secrets-file', path, ...(_n === 'status' ? [] : ['--dry-run'])], w).catch(() => undefined)
    expect(w.err.join('\n')).not.toMatch(/Unknown option/)
  })
  it('setup accepts --secrets-file and refuses --env and --settings by name', () => {
    expect(() => checkSetupFlags(['--secrets-file', '/x'])).not.toThrow()
    expect(() => checkSetupFlags(['--env', 'demo'])).toThrow(/Unknown option '--env'/)
    expect(() => checkSetupFlags(['--settings', '/x'])).toThrow(/Unknown option '--settings'/)
  })
  it('each of the five runs with neither flag, from inside a folder', async () => {
    for (const [n, go] of SIX.slice(0, 5)) {
      const w = world({ openD1: async () => ({ d1: undefined as never, dispose: async () => {} }) })
      const code = await go(n === 'status' ? [] : ['--dry-run'], w).catch(() => -1)
      expect(w.err.join('\n'), n).not.toMatch(/Unknown option|no vibase\.json/)
      expect([0, 1, 2, -1]).toContain(code)
    }
  })
})
