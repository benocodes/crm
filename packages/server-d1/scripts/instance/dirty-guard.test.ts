// [[OPS1047]] groups 1 and 2 ([[OPS1044]] D8): the dirty-tree guard of the eight deploying commands, through `runInstance` with the git read faked, plus real git in a temp repository.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { realGitStatus } from './dirty-guard.js'
import { runInstance } from './main.js'

const PKG = '/nonexistent-package-dir'
const made: string[] = []
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true })
})
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'ops1047-'))
  made.push(d)
  return d
}

/** The eight commands the guard covers, with the arguments that reach it. */
const EIGHT: [string, string[]][] = [
  ['deploy', ['deploy']],
  ['upgrade', ['upgrade']],
  ['redeploy', ['redeploy']],
  ['setup', ['setup']],
  ['change-host', ['change-host', '--api-host', 'api.example.invalid']],
  ['button-install', ['button-install']],
  ['automations deploy', ['automations', 'deploy']],
  ['automations remove', ['automations', 'remove', 'probe']],
]

interface Run {
  code: number
  err: string
  out: string
  gitCalls: string[]
  fetchCalls: number
  wranglerCalls: number
}
async function run(
  argv: string[],
  o: { status?: string[] | null; env?: Record<string, string | undefined>; folder?: string } = {},
): Promise<Run> {
  const folder = o.folder ?? tmp()
  if (!existsSync(join(folder, 'vibase.json'))) writeFileSync(join(folder, 'vibase.json'), '{}')
  const r: Run = { code: -1, err: '', out: '', gitCalls: [], fetchCalls: 0, wranglerCalls: 0 }
  const overrides = {
    cwd: folder,
    folderPackageDir: () => PKG,
    gitStatus: (f: string) => {
      r.gitCalls.push(f)
      return o.status === undefined ? [] : o.status
    },
    fetch: async () => {
      r.fetchCalls++
      throw new Error('no network in this test')
    },
    runWrangler: () => {
      r.wranglerCalls++
      return { status: 1, stdout: '', stderr: 'no wrangler in this test' }
    },
  }
  try {
    r.code = await runInstance(
      argv,
      { stdout: (t) => void (r.out += t), stderr: (t) => void (r.err += t), env: o.env ?? {} },
      PKG,
      overrides as never,
    )
  } catch (e) {
    r.code = -2
    r.err += `THROWN ${e instanceof Error ? e.message : e}`
  }
  return r
}
const DIRTY = /uncommitted/

describe('group 1: the guard per command (matrix)', () => {
  it.each(EIGHT)(
    '%s: a dirty folder is refused (exit 2), listing the paths and the way out, before any remote call',
    async (_n, argv) => {
      const r = await run(argv, { status: ['package.json', 'vibase.schema.json'] })
      expect(r.code).toBe(2)
      expect(r.err).toMatch(DIRTY)
      expect(r.err).toContain('package.json')
      expect(r.err).toContain('vibase.schema.json')
      expect(r.err).toContain('commit and push, or deploy this exact state with --allow-dirty')
      expect(r.fetchCalls).toBe(0)
      expect(r.wranglerCalls).toBe(0)
    },
  )
  it.each(EIGHT)(
    '%s: --allow-dirty passes the guard (the flag is accepted, nothing says uncommitted)',
    async (_n, argv) => {
      const r = await run([...argv, '--allow-dirty'], { status: ['package.json'] })
      expect(r.err).not.toMatch(DIRTY)
      expect(r.err).not.toMatch(/Unknown option/)
      expect(r.code).not.toBe(-2)
    },
  )
  it('a clean folder passes (the port is asked, nothing is listed)', async () => {
    const r = await run(['deploy'], { status: [] })
    expect(r.gitCalls.length).toBe(1)
    expect(r.err).not.toMatch(DIRTY)
  })
  it('commands outside the eight are not guarded (status, owner-reset, automations list)', async () => {
    for (const argv of [['status'], ['owner-reset'], ['automations', 'list']]) {
      const r = await run(argv, { status: ['package.json'] })
      expect(r.gitCalls, argv.join(' ')).toEqual([])
      expect(r.err).not.toMatch(DIRTY)
    }
  })
  it('--allow-dirty is refused as an unknown option by a command the guard does not cover', async () => {
    const r = await run(['status', '--allow-dirty'], { status: [] })
    expect(r.err).toMatch(/Unknown option/)
  })
})

describe('group 2: the guard edges', () => {
  it.each(EIGHT)('%s --dry-run is never refused and never asks git', async (_n, argv) => {
    const r = await run([...argv, '--dry-run'], { status: ['package.json'] })
    expect(r.gitCalls).toEqual([])
    expect(r.err).not.toMatch(DIRTY)
  })
  it('outside git (the read answers "not checked") nothing is refused', async () => {
    const r = await run(['deploy'], { status: null })
    expect(r.gitCalls.length).toBe(1)
    expect(r.err).not.toMatch(DIRTY)
  })
  it('under WORKERS_CI the tree is not read at all', async () => {
    const r = await run(['deploy'], { status: ['package.json'], env: { WORKERS_CI: '1' } })
    expect(r.gitCalls).toEqual([])
    expect(r.err).not.toMatch(DIRTY)
  })
  it('more than 10 paths: 10 are listed and the rest counted', async () => {
    const paths = Array.from({ length: 11 }, (_, i) => `file-${String(i).padStart(2, '0')}.txt`)
    const r = await run(['upgrade'], { status: paths })
    expect(r.code).toBe(2)
    for (const p of paths.slice(0, 10)) expect(r.err).toContain(p)
    expect(r.err).not.toContain('file-10.txt')
    expect(r.err).toMatch(/and 1 more/)
  })
  it('the folder asked about is the instance folder (the nearest vibase.json), not the cwd below it', async () => {
    const folder = tmp()
    mkdirSync(join(folder, 'sub'))
    writeFileSync(join(folder, 'vibase.json'), '{}')
    const calls: string[] = []
    const r: string[] = []
    await runInstance(['upgrade'], { stdout: () => {}, stderr: (t) => void r.push(t), env: {} }, PKG, {
      cwd: join(folder, 'sub'),
      folderPackageDir: () => PKG,
      gitStatus: (f: string) => (calls.push(f), []),
    } as never)
    expect(calls).toEqual([folder])
  })
})

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...args], { cwd, stdio: 'pipe' })
const repo = (): string => {
  const d = tmp()
  git(d, 'init', '-q')
  return d
}

describe('group 2: real git in a temp repository', () => {
  const env = process.env
  it('untracked counts, ignored does not, a dirty path outside the folder does not, committed-but-unpushed passes', () => {
    const top = repo()
    const folder = join(top, 'inst')
    mkdirSync(folder)
    writeFileSync(join(folder, '.gitignore'), '.env\nnode_modules/\n')
    writeFileSync(join(folder, 'vibase.json'), '{}')
    // untracked is dirty
    const first = realGitStatus(folder, env)
    expect(first).not.toBeNull()
    expect(first!.some((p) => p.endsWith('vibase.json'))).toBe(true)
    git(top, 'add', '-A')
    git(top, 'commit', '-q', '-m', 'one')
    // committed, no remote at all: clean
    expect(realGitStatus(folder, env)).toEqual([])
    // ignored is not dirty
    writeFileSync(join(folder, '.env'), 'X=1\n')
    mkdirSync(join(folder, 'node_modules'))
    writeFileSync(join(folder, 'node_modules', 'x.js'), '')
    expect(realGitStatus(folder, env)).toEqual([])
    // dirty outside the folder is not this folder's
    writeFileSync(join(top, 'elsewhere.txt'), 'x')
    expect(realGitStatus(folder, env)).toEqual([])
    // untracked files in a new directory are listed one by one
    mkdirSync(join(folder, 'automations'))
    writeFileSync(join(folder, 'automations', 'a.ts'), '')
    expect(realGitStatus(folder, env)!.some((p) => p.endsWith('automations/a.ts'))).toBe(true)
    // a modified tracked file
    git(top, 'add', '-A')
    git(top, 'commit', '-q', '-m', 'two')
    writeFileSync(join(folder, 'vibase.json'), '{"a":1}')
    expect(realGitStatus(folder, env)!.some((p) => p.endsWith('vibase.json'))).toBe(true)
  })
  it('a folder outside any git work tree, or with no git on the PATH, is not checked', () => {
    const plain = tmp()
    // the temp root is not inside a repository on a normal machine; a repository above it would make this a repo case
    const inRepo = (() => {
      try {
        execFileSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: plain, stdio: 'pipe' })
        return true
      } catch {
        return false
      }
    })()
    if (!inRepo) expect(realGitStatus(plain, env)).toBeNull()
    const top = repo()
    writeFileSync(join(top, 'x'), '')
    expect(realGitStatus(top, { ...env, PATH: '' })).toBeNull()
  })
  it('a folder init wrote, then committed as its closing lines say, passes the guard of setup', async () => {
    const top = repo()
    for (const [f, c] of Object.entries({
      'vibase.json': '{"stage":"init"}',
      'vibase.schema.json': '{}',
      'package.json': '{}',
      '.gitignore': '.env\nnode_modules/\n',
    }))
      writeFileSync(join(top, f), c)
    const before = await run(['setup'], { folder: top, status: realGitStatus(top, env) })
    expect(before.code).toBe(2)
    expect(before.err).toMatch(DIRTY)
    git(top, 'add', '-A')
    git(top, 'commit', '-q', '-m', 'init')
    const after = await run(['setup'], { folder: top, status: realGitStatus(top, env) })
    expect(after.err).not.toMatch(DIRTY)
  })
})
