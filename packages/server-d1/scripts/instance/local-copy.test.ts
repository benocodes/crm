// [[DX961]] group 4 ([[DX956]] D6): every command but init, button-install, help and --version runs only from the instance folder's installed copy. The folder's
// package is a real symlink in a real `node_modules`, resolved the way Node resolves it (nothing is injected but the folder and the network).
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveFolderPackage } from './folder-package.js'
import { runInstance } from './main.js'
import { cleanup, makeWorld, mkTmp, stagedPackage, type World } from './test-kit.js'

afterEach(() => cleanup())

const COMMANDS = ['status', 'upgrade', 'redeploy', 'setup', 'change-host', 'owner-reset']
const NOT_FOLDER = /no vibase\.json in this folder or above/
const NOT_INSTALLED = /the folder's @vibase\/server-d1 is not installed: run npx @vibase\/server-d1@0\.5\.0 init/
const OTHER_COPY = /not the instance folder's copy/

/** A world whose folder holds a `package.json` pinning 0.5.0 and, when `installed`, a `node_modules/@vibase/server-d1` link to `target`. */
function folderWorld(installed: string | null): {
  w: World
  run: (argv: string[], packageDir: string) => Promise<{ code: number; err: string; out: string }>
} {
  const w = makeWorld({})
  writeFileSync(join(w.folder, 'package.json'), JSON.stringify({ dependencies: { '@vibase/server-d1': '0.5.0' } }))
  if (installed !== null) {
    mkdirSync(join(w.folder, 'node_modules', '@vibase'), { recursive: true })
    symlinkSync(installed, join(w.folder, 'node_modules', '@vibase', 'server-d1'))
  }
  const run = async (argv: string[], packageDir: string) => {
    const out: string[] = []
    const err: string[] = []
    const code = await runInstance(
      argv,
      { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t), env: w.deps.env },
      packageDir,
      // the world's fakes (network, wrangler, folder), with the real resolution of the folder's package
      { ...w.deps, packageDir, folderPackageDir: resolveFolderPackage },
    )
    return { code, err: err.join(''), out: out.join('') }
  }
  return { w, run }
}

describe('4. commands run only from the folder’s copy (D6)', () => {
  it.each(COMMANDS)(
    '%s: no folder, not installed and another copy are refused with no network or wrangler call',
    async (command) => {
      // no vibase.json here or above
      const none = folderWorld(null)
      none.w.deps.cwd = mkTmp()
      const outside = await runInstance(
        [command],
        { stdout: () => {}, stderr: (t) => void none.w.err.push(t), env: none.w.deps.env },
        none.w.pkg.dir,
        { ...none.w.deps, cwd: mkTmp(), folderPackageDir: resolveFolderPackage },
      )
      expect(outside).toBe(2)
      expect(none.w.err.join('')).toMatch(NOT_FOLDER)

      // a folder whose package is not installed
      const bare = folderWorld(null)
      const r2 = await bare.run([command], bare.w.pkg.dir)
      expect(r2.code).toBe(2)
      expect(r2.err).toMatch(NOT_INSTALLED)

      // another copy of the same version, at another path
      const mine = folderWorld(stagedPackage().dir)
      const r3 = await mine.run([command], mine.w.pkg.dir)
      expect(r3.code).toBe(2)
      expect(r3.err).toMatch(OTHER_COPY)
      expect(r3.err).toContain(`npx vibase-server ${command}`)
      const versions = r3.err.match(/running ([\d.]+) from .*the folder's is ([\d.]+) at/)
      expect(versions?.[1]).toBeTruthy()
      expect(versions?.[1]).toBe(versions?.[2])

      for (const x of [none.w, bare.w, mine.w]) {
        expect(x.fetchUrls).toEqual([])
        expect(x.wrangler).toEqual([])
        expect(x.openD1Calls).toEqual([])
      }
    },
  )
  it.each(COMMANDS)(
    '%s: the folder’s own copy passes the check and the command runs (it reaches the network or its own refusal)',
    async (command) => {
      const pkg = stagedPackage()
      const f = folderWorld(pkg.dir)
      const r = await f.run([command], pkg.dir)
      expect(r.err).not.toMatch(NOT_FOLDER)
      expect(r.err).not.toMatch(NOT_INSTALLED)
      expect(r.err).not.toMatch(OTHER_COPY)
      // the folder's package is a symlink to `pkg.dir`; the running package is that real directory: the same copy
      if (command === 'status') expect(f.w.fetchUrls.length).toBeGreaterThan(0)
    },
  )
  it('a version-only comparison would call another copy of the same version the folder’s: the paths decide', async () => {
    const a = stagedPackage()
    const b = stagedPackage()
    const f = folderWorld(a.dir)
    expect((await f.run(['status'], b.dir)).err).toMatch(OTHER_COPY)
    expect((await f.run(['status'], a.dir)).err).not.toMatch(OTHER_COPY)
  })
  it('init, button-install, help and --version run outside any folder and never meet the D6 refusals', async () => {
    const cwd = mkTmp()
    for (const argv of [
      ['init'],
      ['init', '--worker', 'vb-demo'],
      ['button-install', '--bogus'],
      ['help'],
      ['--version'],
      ['--help'],
    ]) {
      const w = makeWorld({ settings: null })
      const out: string[] = []
      const err: string[] = []
      const code = await runInstance(
        argv,
        { stdout: (t) => void out.push(t), stderr: (t) => void err.push(t), env: w.deps.env },
        w.pkg.dir,
        { ...w.deps, cwd, folderPackageDir: () => null },
      )
      const said = `${out.join('')}${err.join('')}`
      expect(said, argv.join(' ')).not.toMatch(NOT_FOLDER)
      expect(said, argv.join(' ')).not.toMatch(NOT_INSTALLED)
      expect(said, argv.join(' ')).not.toMatch(OTHER_COPY)
      expect(code === 0 || code === 2, argv.join(' ')).toBe(true)
    }
  })
  it('an unknown command is still an unknown command, not a folder refusal', async () => {
    const w = makeWorld({ settings: null })
    const err: string[] = []
    const code = await runInstance(
      ['bogus'],
      { stdout: () => {}, stderr: (t) => void err.push(t), env: {} },
      w.pkg.dir,
      {
        ...w.deps,
        cwd: mkTmp(),
      },
    )
    expect(code).toBe(2)
    expect(err.join('')).toMatch(/unknown command "bogus"/)
  })
})
