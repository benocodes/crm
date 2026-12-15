// [[DX961]] groups 1 to 3 ([[DX956]] D5, D7, D8): what folder `init` accepts, the files of a new instance and their order, and the package manager and the pin. Everything runs on the instance kit's
// fake world: the spawner is a fake (the real installs are the E2E's), and nothing here changes the process's own folder.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { folderConflicts } from './empty-folder.js'
import { gitignoreWith, packageJsonText, folderPackageName } from './folder-package.js'
import { runInit } from './init.js'
import { getPkgManager, type PackageManager } from './package-manager.js'
import { cleanup, makeWorld, mkTmp, validSettings, type World, type WorldOptions } from './test-kit.js'

afterEach(() => cleanup())

const ARGS = [
  '--env',
  'demo',
  '--api-host',
  'api.demo.invalid',
  '--owner-email',
  'o@x.com',
  '--auth',
  'none',
  '--email',
  'none',
  '--yes',
]
const mk = (o: WorldOptions = {}) => makeWorld({ settings: null, secretsMode: null, ...o })
const listing = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' }).sort()
const releaseVersion = (w: World): string => JSON.parse(readFileSync(join(w.pkg.dir, 'release.json'), 'utf8')).version

describe('1. the folder rule (D7)', () => {
  it('an empty folder is accepted even with .git, README.md, LICENSE and *.iml files in it', async () => {
    const w = mk()
    mkdirSync(join(w.folder, '.git'))
    writeFileSync(join(w.folder, 'README.md'), '# hi\n')
    writeFileSync(join(w.folder, 'LICENSE'), 'MIT\n')
    writeFileSync(join(w.folder, 'demo.iml'), '<x/>')
    expect(folderConflicts(w.folder)).toEqual([])
    expect(await runInit(ARGS, w.deps), w.all()).toBe(0)
    expect(existsSync(w.settingsPath)).toBe(true)
    expect(readFileSync(join(w.folder, 'README.md'), 'utf8')).toBe('# hi\n')
  })
  it('one other file refuses, names the file, and writes nothing (the directory listing is identical)', async () => {
    for (const name of ['notes.txt', 'package.json', 'vibase.schema.json', 'src']) {
      const w = mk()
      writeFileSync(join(w.folder, name), 'x')
      const before = listing(w.folder)
      const homeBefore = listing(w.deps.homedir)
      expect(await runInit(ARGS, w.deps), name).toBe(2)
      expect(w.err.join('\n'), name).toContain(name)
      expect(listing(w.folder), name).toEqual(before)
      expect(listing(w.deps.homedir), name).toEqual(homeBefore)
      expect(w.spawned, name).toEqual([])
    }
  })
  it('a Vibase folder is judged first: it goes to the second-machine path even when it holds other files', async () => {
    let installed = false
    let w: World
    w = mk({
      settings: validSettings(),
      folderPackage: () => (installed ? w.pkg.dir : null),
      spawn: () => ((installed = true), { status: 0 }),
    })
    writeFileSync(join(w.folder, 'package.json'), JSON.stringify({ dependencies: { '@vibase/server-d1': '0.5.0' } }))
    writeFileSync(join(w.folder, 'notes.txt'), 'x')
    writeFileSync(join(w.folder, 'package-lock.json'), '{}')
    await runInit([], w.deps)
    // not installed: the install ran (D9), not the empty-folder refusal
    expect(w.spawned[0]).toMatchObject({ command: 'npm', args: ['install'], cwd: w.folder })
    expect(w.err.join('\n')).not.toMatch(/is not empty/)
  })
  it('a vibase.json without a package.json that depends on the server is not a Vibase folder: refused as not empty', async () => {
    const w = mk({ settings: validSettings() })
    expect(await runInit(ARGS, w.deps)).toBe(2)
    expect(w.err.join('\n')).toMatch(/is not empty \(vibase\.json\)/)
  })
  it('a .gitignore already there is kept and gets only the missing lines; one init writes holds all three', async () => {
    const w = mk()
    writeFileSync(join(w.folder, '.gitignore'), 'dist/\n.env\n/node_modules')
    expect(await runInit(ARGS, w.deps), w.all()).toBe(0)
    expect(readFileSync(join(w.folder, '.gitignore'), 'utf8')).toBe('dist/\n.env\n/node_modules\n.wrangler/\n')
    const fresh = mk()
    expect(await runInit(ARGS, fresh.deps)).toBe(0)
    expect(readFileSync(join(fresh.folder, '.gitignore'), 'utf8')).toBe('.env\nnode_modules/\n.wrangler/\n')
    expect(gitignoreWith('a\n.env\nnode_modules/\n.wrangler/\n')).toBeNull()
  })
})

describe('2. a new instance’s files (D8)', () => {
  it('writes the secrets file, vibase.json, vibase.schema.json, .gitignore and package.json, in that order, then installs', async () => {
    const w = mk()
    const order: string[] = []
    w.deps.spawn = (command, args, opts) => {
      // the four folder files and the secrets file are on disk when the install starts
      order.push(...listing(w.folder))
      w.spawned.push({ command, args, cwd: opts.cwd })
      return { status: 0 }
    }
    expect(await runInit(ARGS, w.deps), w.all()).toBe(0)
    expect(order).toEqual(['.gitignore', 'AGENTS.md', 'CLAUDE.md', 'package.json', 'vibase.json', 'vibase.schema.json'])
    expect(statSync(w.secretsPath).mode & 0o777).toBe(0o600)
    const wrote = w.out.filter((l) => l.startsWith('wrote ')).map((l) => basename(l.replace(' (mode 600)', '')))
    expect(wrote).toEqual([
      'demo.env',
      'vibase.json',
      'vibase.schema.json',
      '.gitignore',
      'package.json',
      'AGENTS.md',
      'CLAUDE.md',
    ])
    expect(w.spawned).toHaveLength(1)
    // [[OPS1047]] group 8 (1044.26): the commit comes before the command that needs a clean tree, and `git init` before the commit.
    expect(w.out.slice(-4)).toEqual([
      'next:',
      '  git init   (this folder is not a git repository; init never runs git)',
      '  git add -A && git commit -m "Vibase instance folder"   (the deploying commands refuse a folder with uncommitted files, so commit it first)',
      '  npx vibase-server setup',
    ])
  })
  it('package.json: private, the exact pin of the running copy, engines.node >=22, no range; the name comes from the folder', async () => {
    const w = mk()
    const named = join(mkTmp(), 'my-crm')
    mkdirSync(named)
    expect(await runInit(ARGS, { ...w.deps, cwd: named }), w.all()).toBe(0)
    const pkg = JSON.parse(readFileSync(join(named, 'package.json'), 'utf8'))
    expect(pkg).toEqual({
      name: 'my-crm',
      private: true,
      engines: { node: '>=22' },
      scripts: { prepare: 'skills sync -a claude-code -a codex --copy -y --no-frozen-lockfile' },
      dependencies: { '@vibase/server-d1': releaseVersion(w) },
      devDependencies: { skills: '1.10.1' },
    })
    expect(pkg.dependencies['@vibase/server-d1']).toMatch(/^\d+\.\d+\.\d+/)
  })
  it('an invalid folder name falls back to vibase-<env>', async () => {
    expect(folderPackageName('/x/My Folder', 'demo')).toBe('vibase-demo')
    expect(folderPackageName('/x/UPPER', 'demo')).toBe('vibase-demo')
    expect(folderPackageName('/x/fine-name', 'demo')).toBe('fine-name')
    const w = mk()
    const bad = join(mkTmp(), 'Bad Name')
    mkdirSync(bad)
    expect(await runInit(ARGS, { ...w.deps, cwd: bad })).toBe(0)
    expect(JSON.parse(readFileSync(join(bad, 'package.json'), 'utf8')).name).toBe('vibase-demo')
  })
  it('a failed install leaves the written files and says to run init again (exit 3)', async () => {
    const w = mk({ spawn: () => ({ status: 1 }) })
    expect(await runInit(ARGS, w.deps)).toBe(3)
    expect(listing(w.folder)).toEqual([
      '.gitignore',
      'AGENTS.md',
      'CLAUDE.md',
      'package.json',
      'vibase.json',
      'vibase.schema.json',
    ])
    expect(existsSync(w.secretsPath)).toBe(true)
    expect(w.err.join('\n')).toMatch(/install failed .*run init again/)
  })
  it('the env prompt defaults to the folder’s name when it is a valid instance name (terminal only)', async () => {
    const w = mk({ terminal: true, answers: [''] })
    const named = join(mkTmp(), 'acme')
    mkdirSync(named)
    const args = ARGS.filter((_, i) => i !== 0 && i !== 1)
    expect(await runInit(args, { ...w.deps, cwd: named }), w.all()).toBe(0)
    expect(w.asked[0]!.prompt).toContain('[acme]')
    expect(JSON.parse(readFileSync(join(named, 'vibase.json'), 'utf8')).env).toBe('acme')
    // an invalid folder name offers no default, and with no terminal there is never a default
    const bad = join(mkTmp(), 'Bad_Name')
    mkdirSync(bad)
    const x = mk({ terminal: true, answers: [''] })
    expect(await runInit(args, { ...x.deps, cwd: bad })).toBe(0)
    expect(x.asked[0]!.prompt).not.toContain('[')
    expect(x.err.join('\n')).toMatch(/--env is required/)
    expect(listing(bad)).toEqual([])
    const y = mk()
    const again = join(mkTmp(), 'acme')
    mkdirSync(again)
    expect(await runInit(args, { ...y.deps, cwd: again })).toBe(2)
    expect(y.err.join('\n')).toMatch(/--env is required/)
  })
  it('init never runs git: the only spawn is the package manager’s', async () => {
    const w = mk()
    expect(await runInit(ARGS, w.deps)).toBe(0)
    expect(w.spawned.map((s) => s.command)).toEqual(['npm'])
    const repo = mk()
    mkdirSync(join(repo.folder, '.git'))
    expect(await runInit(ARGS, repo.deps)).toBe(0)
    expect(repo.out.join('\n')).not.toMatch(/git init/)
    // In a repository: no `git init`, the commit still comes before setup.
    expect(repo.out.slice(-3)).toEqual([
      'next:',
      '  git add -A && git commit -m "Vibase instance folder"   (the deploying commands refuse a folder with uncommitted files, so commit it first)',
      '  npx vibase-server setup',
    ])
  })
})

describe('3. the package manager and the pin (D5)', () => {
  const AGENTS: [string, PackageManager][] = [
    ['npm/10.9.0 node/v22.0.0 darwin arm64', 'npm'],
    ['pnpm/10.7.0 npm/? node/v22.0.0 darwin arm64', 'pnpm'],
    ['yarn/4.5.0 npm/? node/v22.0.0 darwin arm64', 'yarn'],
    ['bun/1.2.0 npm/? node/v22.0.0 darwin arm64', 'bun'],
  ]
  it.each(AGENTS)('user agent %s installs with %s', async (agent, pm) => {
    const w = mk({ processEnv: { npm_config_user_agent: agent } })
    expect(await runInit(ARGS, w.deps), w.all()).toBe(0)
    expect(w.spawned).toEqual([{ command: pm, args: ['install'], cwd: w.folder }])
    const pkg = JSON.parse(readFileSync(join(w.folder, 'package.json'), 'utf8'))
    // pnpm blocks build scripts: only it gets the allowlist for what wrangler needs
    expect(pkg.pnpm).toEqual(pm === 'pnpm' ? { onlyBuiltDependencies: ['esbuild', 'workerd'] } : undefined)
  })
  it.each([
    ['package-lock.json', 'npm'],
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lock', 'bun'],
    ['bun.lockb', 'bun'],
  ] as [string, PackageManager][])('with no user agent, the lockfile %s picks %s', (lock, pm) => {
    const dir = mkTmp()
    writeFileSync(join(dir, lock), '')
    expect(getPkgManager(undefined, dir, 'agent')).toBe(pm)
    expect(getPkgManager(undefined, dir, 'lockfile')).toBe(pm)
  })
  it('no user agent and no lockfile is npm; the order of the two sources depends on the folder (new: agent, existing: lockfile)', () => {
    const dir = mkTmp()
    expect(getPkgManager(undefined, dir, 'agent')).toBe('npm')
    writeFileSync(join(dir, 'pnpm-lock.yaml'), '')
    expect(getPkgManager('npm/10.0.0', dir, 'agent')).toBe('npm')
    expect(getPkgManager('npm/10.0.0', dir, 'lockfile')).toBe('pnpm')
    expect(getPkgManager('yarn/4.0.0', dir, 'agent')).toBe('yarn')
    expect(getPkgManager('some-other/1.0', mkTmp(), 'agent')).toBe('npm')
  })
  it('--package replaces the pin verbatim (a path, a URL or a version)', async () => {
    for (const spec of ['/abs/vibase-server-d1-0.6.0.tgz', 'https://example.test/x.tgz', '0.6.0-rc.1']) {
      const w = mk()
      expect(await runInit([...ARGS, '--package', spec], w.deps), w.all()).toBe(0)
      expect(JSON.parse(readFileSync(join(w.folder, 'package.json'), 'utf8')).dependencies['@vibase/server-d1']).toBe(
        spec,
      )
    }
    const w = mk()
    expect(await runInit([...ARGS, '--package', ''], w.deps)).toBe(2)
    expect(listing(w.folder)).toEqual([])
  })
  it('packageJsonText is the seven-key file, and only pnpm adds its section', () => {
    expect(JSON.parse(packageJsonText({ name: 'a', pin: '1.2.3', pnpm: false }))).toEqual({
      name: 'a',
      private: true,
      engines: { node: '>=22' },
      scripts: { prepare: 'skills sync -a claude-code -a codex --copy -y --no-frozen-lockfile' },
      dependencies: { '@vibase/server-d1': '1.2.3' },
      devDependencies: { skills: '1.10.1' },
    })
    expect(JSON.parse(packageJsonText({ name: 'a', pin: '1.2.3', pnpm: true })).pnpm.onlyBuiltDependencies).toEqual([
      'esbuild',
      'workerd',
    ])
  })
})
