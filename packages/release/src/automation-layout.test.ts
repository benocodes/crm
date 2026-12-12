// [[DX991]] D13, [[DX997]] group 5: the staged `@vibase/automation` package and the layout assertion over it. Each rule is shown refusing its fault (the matrix), and a clean staged package passes.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ReleaseRefusal } from './errors.js'
import { automationSources } from './fixtures.js'
import { AUTOMATION_ALLOWED_IMPORTS, assertAutomationLayout, automationProblems } from './layout.js'
import { listFiles } from './manifest.js'
import { automationPackageJson, stageAutomation } from './stage.js'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function staged() {
  const s = automationSources()
  dirs.push(s.root)
  const dir = mkdtempSync(join(tmpdir(), 'dx991-automation-'))
  dirs.push(dir)
  stageAutomation({ ...s, outDir: dir })
  return { dir, s }
}
const put = (dir: string, f: string, text: string) => {
  mkdirSync(dirname(join(dir, f)), { recursive: true })
  writeFileSync(join(dir, f), text)
}
const editJson = (file: string, f: (o: Record<string, any>) => void) => {
  const o = JSON.parse(readFileSync(file, 'utf8'))
  f(o)
  writeFileSync(file, JSON.stringify(o, null, 2))
}
const problems = (dir: string, v: string) => automationProblems(dir, v).join('\n')

describe('the staged package', () => {
  it('holds exactly LICENSE, README.md, package.json and dist/*.js with a .d.ts each', () => {
    const { dir } = staged()
    expect(listFiles(dir).sort()).toEqual(
      [
        'LICENSE',
        'README.md',
        'package.json',
        'dist/index.js',
        'dist/index.d.ts',
        'dist/define.js',
        'dist/define.d.ts',
      ].sort(),
    )
  })
  it('its package.json is the generated one: the release version, ESM, exports "." and "./package.json", exactly one dependency (@vibase/sdk at that version), the workers-types optional peer', () => {
    const { dir, s } = staged()
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    expect(pkg).toEqual(automationPackageJson(s.version))
    expect(pkg.name).toBe('@vibase/automation')
    expect(pkg.version).toBe(s.version)
    expect(pkg.dependencies).toEqual({ '@vibase/sdk': s.version })
    expect(pkg.peerDependencies).toEqual({ '@cloudflare/workers-types': '*' })
    expect(pkg.peerDependenciesMeta).toEqual({ '@cloudflare/workers-types': { optional: true } })
    expect(pkg.exports).toEqual({
      '.': { types: './dist/index.d.ts', default: './dist/index.js' },
      './package.json': './package.json',
    })
    for (const k of ['bin', 'devDependencies', 'optionalDependencies']) expect(pkg).not.toHaveProperty(k)
    expect(JSON.stringify(pkg)).not.toContain('workspace:')
  })
})

describe('the layout assertion (the matrix)', () => {
  it('a clean staged package passes', () => {
    const { dir, s } = staged()
    expect(automationProblems(dir, s.version)).toEqual([])
    expect(() => assertAutomationLayout(dir, s.version)).not.toThrow()
  })
  it('the imports a module may have are exactly the two Cloudflare modules and the SDK', () => {
    expect([...AUTOMATION_ALLOWED_IMPORTS]).toEqual(['cloudflare:workers', 'cloudflare:workflows', '@vibase/sdk'])
  })
  it('a node: import in dist is refused, naming the file and the specifier (absence mutation)', () => {
    const { dir, s } = staged()
    put(dir, 'dist/define.js', "import { createHash } from 'node:crypto'\nexport const x = createHash\n")
    expect(problems(dir, s.version)).toMatch(/dist\/define\.js imports node:crypto/)
    expect(() => assertAutomationLayout(dir, s.version)).toThrow(ReleaseRefusal)
  })
  it('a dynamic import of a node: module, another @vibase/* package and another bare package are refused', () => {
    const { dir, s } = staged()
    put(dir, 'dist/define.js', "export const a = () => import('node:fs')\n")
    expect(problems(dir, s.version)).toMatch(/imports node:fs/)
    put(dir, 'dist/define.js', "import '@vibase/api'\n")
    expect(problems(dir, s.version)).toMatch(/imports @vibase\/api/)
    put(dir, 'dist/define.js', "import { x } from 'standardwebhooks'\n")
    expect(problems(dir, s.version)).toMatch(/imports standardwebhooks/)
    put(
      dir,
      'dist/define.js',
      "import { createClient } from '@vibase/sdk'\nimport { x } from './index.js'\nexport const y = createClient\n",
    )
    expect(problems(dir, s.version)).toBe('')
  })
  it('a declaration file importing a disallowed module is refused too', () => {
    const { dir, s } = staged()
    put(dir, 'dist/define.d.ts', "import type { Buffer } from 'node:buffer'\nexport declare const x: Buffer\n")
    expect(problems(dir, s.version)).toMatch(/dist\/define\.d\.ts imports node:buffer/)
  })
  it('an extra file, a source map, a test file and a lone .js or .d.ts are refused', () => {
    const { dir, s } = staged()
    put(dir, 'notes.txt', 'x')
    put(dir, 'dist/index.js.map', '{}')
    put(dir, 'dist/define.test.js', 'x')
    put(dir, 'dist/define.test.d.ts', 'x')
    put(dir, 'dist/lonely.js', 'export {}\n')
    const p = problems(dir, s.version)
    expect(p).toMatch(/notes\.txt/)
    expect(p).toMatch(/index\.js\.map/)
    expect(p).toMatch(/define\.test\.js is a test file/)
    expect(p).toMatch(/lonely\.js is an orphan/)
  })
  it('a missing index.js or LICENSE is refused', () => {
    const { dir, s } = staged()
    rmSync(join(dir, 'dist', 'index.js'))
    rmSync(join(dir, 'LICENSE'))
    const p = problems(dir, s.version)
    expect(p).toMatch(/dist\/index\.js/)
    expect(p).toMatch(/LICENSE/)
  })
  it('a second @vibase/* dependency, a workspace: specifier and a dependency on another SDK version are refused, naming both versions', () => {
    const { dir, s } = staged()
    const manifest = join(dir, 'package.json')
    editJson(manifest, (o) => (o.dependencies = { '@vibase/sdk': s.version, '@vibase/api': s.version }))
    expect(problems(dir, s.version)).toMatch(/dependencies.*@vibase\/api/)
    editJson(manifest, (o) => (o.dependencies = { '@vibase/sdk': 'workspace:*' }))
    const p = problems(dir, s.version)
    expect(p).toMatch(/workspace:/)
    expect(p).toContain(JSON.stringify({ '@vibase/sdk': s.version }))
    editJson(manifest, (o) => (o.dependencies = { '@vibase/sdk': '9.9.9' }))
    const other = problems(dir, s.version)
    expect(other).toContain('9.9.9')
    expect(other).toContain(s.version)
  })
  it('a wrong version, a bin, a changed exports map and a README that tells the reader to run pnpm -C packages/ are refused', () => {
    const { dir, s } = staged()
    editJson(join(dir, 'package.json'), (o) => {
      o.version = '9.9.9'
      o.bin = { x: 'dist/index.js' }
      o.exports = { '.': './dist/index.js' }
    })
    put(dir, 'README.md', 'run pnpm -C packages/automation test\n')
    const p = problems(dir, s.version)
    expect(p).toMatch(/package\.json version is "9\.9\.9"/)
    expect(p).toMatch(/package\.json bin/)
    expect(p).toMatch(/package\.json exports/)
    expect(p).toMatch(/pnpm -C packages\//)
  })
})
