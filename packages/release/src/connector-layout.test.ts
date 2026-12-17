// [[CHN1066]] D4: the staged `@vibase/connector` package and the layout assertion over it, as `automation-layout.test.ts` does for the automation package. Each rule is shown refusing its fault.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ReleaseRefusal } from './errors.js'
import { connectorSources } from './fixtures.js'
import { assertConnectorLayout, connectorProblems } from './layout.js'
import { listFiles } from './manifest.js'
import { connectorPackageJson, stageConnector } from './stage.js'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
})
function staged() {
  const s = connectorSources()
  dirs.push(s.root)
  const dir = mkdtempSync(join(tmpdir(), 'chn1066-connector-'))
  dirs.push(dir)
  stageConnector({ ...s, outDir: dir })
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
const problems = (dir: string, v: string) => connectorProblems(dir, v).join('\n')

describe('the staged connector package', () => {
  it('holds exactly LICENSE, README.md, package.json and dist/*.js with a .d.ts each', () => {
    expect(listFiles(staged().dir).sort()).toEqual(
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
  it('its package.json is the generated one: ESM, exports "." and "./package.json", no dependency of any kind', () => {
    const { dir, s } = staged()
    const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
    expect(pkg).toEqual(connectorPackageJson(s.version))
    expect(pkg.name).toBe('@vibase/connector')
    expect(pkg.type).toBe('module')
    for (const k of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies', 'bin', 'scripts'])
      expect(pkg[k]).toBeUndefined()
  })
  it('a clean staged package passes', () => {
    const { dir, s } = staged()
    expect(connectorProblems(dir, s.version)).toEqual([])
    expect(() => assertConnectorLayout(dir, s.version)).not.toThrow()
  })
})

describe('each rule refuses its fault', () => {
  it('a file outside the list', () => {
    const { dir, s } = staged()
    put(dir, 'notes.txt', 'x')
    expect(problems(dir, s.version)).toMatch(/notes\.txt/)
  })
  it('a missing dist/index.js', () => {
    const { dir, s } = staged()
    rmSync(join(dir, 'dist', 'index.js'))
    expect(problems(dir, s.version)).toMatch(/dist\/index\.js/)
  })
  it('a .js with no .d.ts is an orphan', () => {
    const { dir, s } = staged()
    put(dir, 'dist/extra.js', 'export {}\n')
    expect(problems(dir, s.version)).toMatch(/dist\/extra\.js is an orphan/)
  })
  it('a test file in dist', () => {
    const { dir, s } = staged()
    put(dir, 'dist/a.test.js', 'export {}\n')
    put(dir, 'dist/a.test.d.ts', 'export {}\n')
    expect(problems(dir, s.version)).toMatch(/a\.test\.js is a test file/)
  })
  it.each([
    ["import x from '@vibase/api'", '@vibase/api'],
    ["import x from 'node:fs'", 'node:fs'],
    ["export * from 'zod'", 'zod'],
    ["const m = await import('cloudflare:workers')", 'cloudflare:workers'],
  ])('a built module that imports %s', (line, spec) => {
    const { dir, s } = staged()
    put(dir, 'dist/define.js', `${line}\n`)
    expect(problems(dir, s.version)).toMatch(
      new RegExp(`dist/define\\.js imports ${spec}: the connector kit imports nothing but its own files`),
    )
  })
  it('a dependency in package.json', () => {
    const { dir, s } = staged()
    editJson(join(dir, 'package.json'), (o) => (o.dependencies = { zod: '1.0.0' }))
    expect(problems(dir, s.version)).toMatch(/package\.json dependencies is/)
  })
  it('a wrong version in package.json', () => {
    const { dir } = staged()
    expect(problems(dir, '9.9.9')).toMatch(/package\.json version is "0\.1\.0", expected "9\.9\.9"/)
  })
  it('a README that tells the reader to use the repository', () => {
    const { dir, s } = staged()
    put(dir, 'README.md', 'run pnpm -C packages/connector test\n')
    expect(problems(dir, s.version)).toMatch(/a customer has no repository/)
  })
  it('assertConnectorLayout throws a ReleaseRefusal naming the package', () => {
    const { dir, s } = staged()
    put(dir, 'notes.txt', 'x')
    expect(() => assertConnectorLayout(dir, s.version)).toThrow(ReleaseRefusal)
    expect(() => assertConnectorLayout(dir, s.version)).toThrow(/@vibase\/connector/)
  })
})
