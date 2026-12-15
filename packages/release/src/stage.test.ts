import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { parse } from 'jsonc-parser'
import { sources } from './fixtures.js'
import { listFiles } from './manifest.js'
import {
  clientPackageJson,
  deriveBaseConfig,
  listSkillNames,
  readRuntimeDependencies,
  readWranglerVersion,
  serverPackageJson,
  stageClient,
  stageServer,
} from './stage.js'

const SERVER_D1_PKG = new URL('../../server-d1/package.json', import.meta.url).pathname
const WRANGLER_JSONC = new URL('../../server-d1/wrangler.jsonc', import.meta.url).pathname
const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

describe('UI246 D2: the auth pages ship in the server package', () => {
  it('assets/assets/ui/ holds the build output of the pages (index, bundle, stylesheet), beside the app', () => {
    const s = sources()
    const outDir = mkdtempSync(join(tmpdir(), 'ui246-out-'))
    dirs.push(s.root, outDir)
    stageServer({ ...s, outDir })
    for (const f of ['index.html', 'app.js', 'ui.css'])
      expect(readFileSync(join(outDir, 'assets', 'assets', 'ui', f), 'utf8')).toBe(
        readFileSync(join(s.assetsUiDir, f), 'utf8'),
      )
  })
})

describe('UI460 D6: the workspace app ships in the server package', () => {
  it('assets/assets/app/ holds the build output of the app (index, bundle, stylesheet), beside assets/ui/', () => {
    const s = sources()
    const outDir = mkdtempSync(join(tmpdir(), 'ui460-out-'))
    dirs.push(s.root, outDir)
    stageServer({ ...s, outDir })
    for (const f of ['index.html', 'app.js', 'app.css'])
      expect(readFileSync(join(outDir, 'assets', 'assets', 'app', f), 'utf8')).toBe(
        readFileSync(join(s.assetsAppDir, f), 'utf8'),
      )
  })
})

describe('DX958 D3: the public skills ship in the server package', () => {
  it('skills/<name>/ holds each skill folder with a SKILL.md, every file byte-equal to the source, and no skills/README.md', () => {
    const s = sources()
    const outDir = mkdtempSync(join(tmpdir(), 'dx958-out-'))
    dirs.push(s.root, outDir)
    stageServer({ ...s, outDir })
    const staged = listFiles(outDir).filter((f) => f.startsWith('skills/'))
    expect(staged).toEqual(['skills/alpha/SKILL.md', 'skills/alpha/references/more.md', 'skills/beta/SKILL.md'])
    for (const f of staged)
      expect(readFileSync(join(outDir, f))).toEqual(readFileSync(join(s.skillsDir, f.slice('skills/'.length))))
    expect(existsSync(join(outDir, 'skills', 'README.md'))).toBe(false)
  })
  it('a folder without a SKILL.md is not a skill and is not copied', () => {
    const s = sources()
    const outDir = mkdtempSync(join(tmpdir(), 'dx958-out-'))
    dirs.push(s.root, outDir)
    mkdirSync(join(s.skillsDir, 'notes'))
    writeFileSync(join(s.skillsDir, 'notes', 'x.md'), 'x')
    stageServer({ ...s, outDir })
    expect(listFiles(outDir).some((f) => f.startsWith('skills/notes'))).toBe(false)
    expect(listSkillNames(s.skillsDir)).toEqual(['alpha', 'beta'])
  })
  it('the real repository skills are the ones listed (every skills/<name>/SKILL.md of the repo)', () => {
    const names = listSkillNames(new URL('../../../skills', import.meta.url).pathname)
    expect(names).toEqual(
      expect.arrayContaining(['vibase-crm', 'vibase-connect', 'vibase-build-app', 'vibase-deploy', 'vibase-schema']),
    )
  })
})

describe('UI476 D10: the connect page is not in the server package', () => {
  it('stage writes no assets/connect/ (only ui/ and app/ under assets/)', () => {
    const s = sources()
    const outDir = mkdtempSync(join(tmpdir(), 'ui476-out-'))
    dirs.push(s.root, outDir)
    stageServer({ ...s, outDir })
    expect(listFiles(outDir).filter((f) => f.startsWith('assets/connect'))).toEqual([])
    expect(listFiles(outDir).filter((f) => f.startsWith('assets/')).length).toBeGreaterThan(0)
  })
})

describe('D3 layout', () => {
  it('the staged package holds exactly the cycle-1 files', () => {
    const s = sources()
    const outDir = mkdtempSync(join(tmpdir(), 'ops210-out-'))
    dirs.push(s.root, outDir)
    stageServer({ ...s, outDir })
    expect(listFiles(outDir)).toEqual([
      'LICENSE',
      'README.md',
      'assets/assets/app/app.css',
      'assets/assets/app/app.js',
      'assets/assets/app/index.html',
      'assets/assets/ui/app.js',
      'assets/assets/ui/index.html',
      'assets/assets/ui/ui.css',
      'cli/server.js',
      'control-migrations/0001_c.sql',
      'control-migrations/0002_d.sql',
      'migrations/0001_a.sql',
      'migrations/0002_b.sql',
      'package.json',
      'release.json',
      'skills/alpha/SKILL.md',
      'skills/alpha/references/more.md',
      'skills/beta/SKILL.md',
      'worker/vibase.schema.schema.json',
      'worker/worker.js',
      'wrangler.base.jsonc',
    ])
  })
})

describe('OPS240 D3 the client package', () => {
  it('holds exactly package.json, cli/vibase.js, LICENSE and README.md: no release.json, no worker, assets or migrations', () => {
    const s = sources()
    const outDir = mkdtempSync(join(tmpdir(), 'ops240-client-'))
    dirs.push(s.root, outDir)
    stageClient({ ...s, outDir })
    expect(listFiles(outDir)).toEqual(['LICENSE', 'README.md', 'cli/vibase.js', 'package.json'])
    expect(readFileSync(join(outDir, 'cli', 'vibase.js'), 'utf8')).toBe(readFileSync(s.cliJs, 'utf8'))
    expect(readFileSync(join(outDir, 'README.md'), 'utf8')).toBe(s.clientReadme)
  })
  it('the server package holds no client: no cli/vibase.js', () => {
    const s = sources()
    const outDir = mkdtempSync(join(tmpdir(), 'ops240-server-'))
    dirs.push(s.root, outDir)
    stageServer({ ...s, outDir })
    expect(listFiles(outDir)).not.toContain('cli/vibase.js')
    expect(readFileSync(join(outDir, 'README.md'), 'utf8')).toBe(s.serverReadme)
  })
})

describe('D12 cli/server.js', () => {
  it('is staged', () => {
    const s = sources()
    const outDir = mkdtempSync(join(tmpdir(), 'ops231-out-'))
    dirs.push(s.root, outDir)
    stageServer({ ...s, outDir })
    expect(listFiles(outDir)).toContain('cli/server.js')
  })
})

describe('D3/D6 published package.json', () => {
  it('has the bin, engines and one exact dependency equal to @vibase/server-d1 wrangler (drift test, not a literal)', () => {
    const wrangler = readWranglerVersion(SERVER_D1_PKG)
    expect(wrangler).toBe(JSON.parse(readFileSync(SERVER_D1_PKG, 'utf8')).devDependencies.wrangler)
    const runtime = readRuntimeDependencies(SERVER_D1_PKG)
    const pkg = serverPackageJson('0.1.0', wrangler, runtime) as Record<string, any>
    expect(pkg).toMatchObject({
      name: '@vibase/server-d1',
      version: '0.1.0',
      type: 'module',
      bin: { 'vibase-server': 'cli/server.js' },
      engines: { node: '>=22' },
      publishConfig: { access: 'public' },
    })
    expect(Object.keys(pkg.bin)).toEqual(['vibase-server'])
    // DX961: wrangler and the two runtime dependencies of `vibase-server init`, read from @vibase/server-d1's package.json, never typed twice.
    const own = JSON.parse(readFileSync(SERVER_D1_PKG, 'utf8')).dependencies
    // AGT1045 D8: and `@vibase/cli`, at the release's own version (the runner's `vibase`).
    expect(pkg.dependencies).toEqual({
      '@vibase/cli': '0.1.0',
      'cross-spawn': own['cross-spawn'],
      'validate-npm-package-name': own['validate-npm-package-name'],
      wrangler,
    })
    expect(wrangler).toMatch(/^\d+\.\d+\.\d+$/)
  })
  it('OPS240 D22: the client package.json is @vibase/cli with bin vibase, engines, public access and no dependencies of any kind', () => {
    const pkg = clientPackageJson('0.1.0') as Record<string, any>
    expect(pkg).toMatchObject({
      name: '@vibase/cli',
      version: '0.1.0',
      type: 'module',
      bin: { vibase: 'cli/vibase.js' },
      engines: { node: '>=22' },
      publishConfig: { access: 'public' },
    })
    expect(Object.keys(pkg.bin)).toEqual(['vibase'])
    for (const k of [
      'dependencies',
      'devDependencies',
      'optionalDependencies',
      'peerDependencies',
      'bundledDependencies',
      'scripts',
      'exports',
    ])
      expect(pkg[k], k).toBeUndefined()
  })
  it('OPS240 D23 (a): the server exports are exactly the seven stable paths (OPS260: control-migrations/* is additive)', () => {
    const pkg = serverPackageJson('0.1.0', '4.149.0', {}) as Record<string, any>
    expect(pkg.exports).toEqual({
      './worker': './worker/worker.js',
      './wrangler.base.jsonc': './wrangler.base.jsonc',
      './release.json': './release.json',
      './migrations/*': './migrations/*',
      './control-migrations/*': './control-migrations/*',
      './assets/*': './assets/*',
      './package.json': './package.json',
    })
  })
  it('the staged package.json files are the templates filled with the one version: both equal, the server release.json names @vibase/server-d1', () => {
    const s = sources()
    const c = mkdtempSync(join(tmpdir(), 'ops240-c-'))
    const v = mkdtempSync(join(tmpdir(), 'ops240-v-'))
    dirs.push(s.root, c, v)
    stageClient({ ...s, outDir: c })
    const manifest = stageServer({ ...s, outDir: v })
    const cp = JSON.parse(readFileSync(join(c, 'package.json'), 'utf8'))
    const sp = JSON.parse(readFileSync(join(v, 'package.json'), 'utf8'))
    expect(cp).toEqual(clientPackageJson(s.version))
    expect(sp).toEqual(serverPackageJson(s.version, s.wranglerVersion, s.runtimeDependencies))
    expect(cp.version).toBe(sp.version)
    expect(manifest.name).toBe('@vibase/server-d1')
  })
  it('the client README is the root README.md (no template); the server template names the npx form and docs.vibase.ai', () => {
    const t = new URL('../templates/', import.meta.url).pathname
    expect(existsSync(join(t, 'cli-README.md'))).toBe(false)
    const root = readFileSync(new URL('../../../README.md', import.meta.url), 'utf8')
    const server = readFileSync(join(t, 'server-d1-README.md'), 'utf8')
    expect(root).toMatch(/@vibase\/cli/)
    expect(root).toContain('https://docs.vibase.ai')
    expect(root).toContain('[MIT](LICENSE)')
    // npm renders in-page anchors (#quickstart); every other relative link would break there.
    const refused = /\]\((?!https?:\/\/|LICENSE\)|#)/
    expect(root).not.toMatch(refused)
    expect('[x](docs/x.md)').toMatch(refused)
    expect('[x](#quickstart)').not.toMatch(refused)
    expect(server).toMatch(/vibase-server (setup|status)/)
    expect(server).toMatch(/vibase-server/)
    expect(server).toContain('https://docs.vibase.ai')
  })
  it('readRuntimeDependencies refuses a missing or ranged dependency, naming it (DX961)', () => {
    const d = mkdtempSync(join(tmpdir(), 'dx961-r-'))
    dirs.push(d)
    const p = join(d, 'package.json')
    for (const dependencies of [
      { 'cross-spawn': '7.0.6' },
      { 'cross-spawn': '^7.0.6', 'validate-npm-package-name': '7.0.2' },
    ]) {
      writeFileSync(p, JSON.stringify({ dependencies }))
      expect(() => readRuntimeDependencies(p)).toThrow(/cross-spawn|validate-npm-package-name/)
    }
  })
  it('readWranglerVersion refuses a range', () => {
    const d = mkdtempSync(join(tmpdir(), 'ops210-w-'))
    dirs.push(d)
    const p = join(d, 'package.json')
    require('node:fs').writeFileSync(p, JSON.stringify({ devDependencies: { wrangler: '^4.1.0' } }))
    expect(() => readWranglerVersion(p)).toThrow(/exact/)
  })
})

describe('D5 wrangler.base.jsonc', () => {
  const paths = {
    main: 'worker/worker.js',
    assetsDirectory: 'assets',
    migrationsDir: 'migrations',
    controlMigrationsDir: 'control-migrations',
  }
  it('is the top level of the source config: no env, no real ids, placeholder database_id, package-relative paths', () => {
    const base = deriveBaseConfig(readFileSync(WRANGLER_JSONC, 'utf8'), paths) as Record<string, any>
    expect(base.env).toBeUndefined()
    expect(base.main).toBe('worker/worker.js')
    expect(base.assets.directory).toBe('assets')
    expect(base.d1_databases[0].migrations_dir).toBe('migrations')
    expect(base.d1_databases[1]).toMatchObject({ binding: 'CONTROL_DB', migrations_dir: 'control-migrations' })
    expect(base.d1_databases[0].database_id).toBe('00000000-0000-0000-0000-000000000000')
    const source = parse(readFileSync(WRANGLER_JSONC, 'utf8'))
    expect(Object.keys(base).sort()).toEqual(
      Object.keys(source)
        .filter((k) => k !== 'env')
        .sort(),
    )
    expect(base.triggers).toEqual(source.triggers)
  })
  it('carries the nodejs_compat flag of the source config (CORE243 D2), so a deploy of the shipped Worker has it', () => {
    const base = deriveBaseConfig(readFileSync(WRANGLER_JSONC, 'utf8'), paths) as Record<string, any>
    expect(base.compatibility_flags).toContain('nodejs_compat')
  })
  it('carries global_fetch_strictly_public (#1036): without it a webhook delivery to a same-account workers.dev URL answers Cloudflare error 1042 (404)', () => {
    const base = deriveBaseConfig(readFileSync(WRANGLER_JSONC, 'utf8'), paths) as Record<string, any>
    expect(base.compatibility_flags).toContain('global_fetch_strictly_public')
  })
  it('the staged wrangler.base.jsonc parses and holds no env key', () => {
    const s = sources()
    const outDir = mkdtempSync(join(tmpdir(), 'ops210-out-'))
    dirs.push(s.root, outDir)
    stageServer({ ...s, outDir })
    const base = parse(readFileSync(join(outDir, 'wrangler.base.jsonc'), 'utf8'))
    expect(base.env).toBeUndefined()
    expect(base.main).toBe('worker/worker.js')
  })
})
