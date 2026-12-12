// [[DX991]] D13: `buildAutomation` emits exactly the runtime closure of `src/index.ts` into `<outDir>/dist/`, never the SDK's source, and writes nothing into `packages/automation`.
import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AUTOMATION_ALLOWED_IMPORTS, automationProblems } from './layout.js'
import { automationBuildFixture } from './automation-build.fixture.js'

const AUTOMATION = fileURLToPath(new URL('../../automation/', import.meta.url))
const walk = (dir: string): string[] => {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue
    if (e.isDirectory()) out.push(...walk(join(dir, e.name)).map((f) => `${e.name}/${f}`))
    else out.push(e.name)
  }
  return out.sort()
}

let built: Awaited<ReturnType<typeof automationBuildFixture>>
let before: string[]
beforeAll(async () => {
  before = walk(AUTOMATION)
  built = await automationBuildFixture()
}, 180_000)
afterAll(() => rmSync(built.root, { recursive: true, force: true }))

describe('buildAutomation', () => {
  it('emits a .js and a .d.ts per module of the entry closure, only under dist/, with no tests, typecheck files or source maps', () => {
    expect(built.files).toContain('dist/index.js')
    expect(built.files).toContain('dist/index.d.ts')
    expect(built.files.filter((f) => !f.startsWith('dist/'))).toEqual([])
    expect(built.files.filter((f) => /\.test\.|typecheck|\.map$|boundary|loadable/.test(f))).toEqual([])
    const js = built.files.filter((f) => f.endsWith('.js')).map((f) => f.slice(0, -3))
    const dts = built.files.filter((f) => f.endsWith('.d.ts')).map((f) => f.slice(0, -5))
    expect(js.sort()).toEqual(dts.sort())
  })
  it("never emits the SDK's source: the output is exactly the package's own seven modules", () => {
    const modules = ['automation', 'client', 'define', 'index', 'receiver', 'types', 'verify']
    expect(built.files).toEqual(modules.flatMap((m) => [`dist/${m}.d.ts`, `dist/${m}.js`]).sort())
  })
  it('every import in the output is relative or one of the three allowed specifiers, and @vibase/sdk stays a bare import', () => {
    const imports = new Set<string>()
    for (const f of built.files.filter((n) => n.endsWith('.js') || n.endsWith('.d.ts')))
      for (const m of readFileSync(join(built.root, f), 'utf8').matchAll(
        /(?:\bfrom\s*|\bimport\s*\(?\s*)(['"])([^'"]*)\1/g,
      ))
        if (!m[2]!.startsWith('.')) imports.add(m[2]!)
    expect([...imports].sort()).toEqual([...AUTOMATION_ALLOWED_IMPORTS].sort())
  })
  it('writes nothing new under packages/automation', () => {
    expect(walk(AUTOMATION)).toEqual(before)
  })
  it('the built output passes the layout assertion once staged with the license and README', () => {
    expect(automationProblems(built.staged, built.version)).toEqual([])
  })
})
