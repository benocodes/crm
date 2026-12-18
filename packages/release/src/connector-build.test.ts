// [[CHN1066]] D4: `buildConnector` emits exactly the runtime closure of `src/index.ts` into `<outDir>/dist/`, imports nothing outside it, and writes nothing into `packages/connector`.
import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { connectorBuildFixture } from './connector-build.fixture.js'
import { connectorProblems } from './layout.js'

const CONNECTOR = fileURLToPath(new URL('../../connector/', import.meta.url))
const walk = (dir: string): string[] => {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules') continue
    if (e.isDirectory()) out.push(...walk(join(dir, e.name)).map((f) => `${e.name}/${f}`))
    else out.push(e.name)
  }
  return out.sort()
}

let built: Awaited<ReturnType<typeof connectorBuildFixture>>
let before: string[]
beforeAll(async () => {
  before = walk(CONNECTOR)
  built = await connectorBuildFixture()
}, 120_000)
afterAll(() => rmSync(built.root, { recursive: true, force: true }))

describe('buildConnector', () => {
  it("emits a .js and a .d.ts for each of the kit's six modules, only under dist/, with no tests, typecheck files or source maps", () => {
    const modules = ['claims', 'define', 'fake-host', 'host-error', 'index', 'types']
    expect(built.files).toEqual(modules.flatMap((m) => [`dist/${m}.d.ts`, `dist/${m}.js`]).sort())
  })
  it('every import in the output is a relative file: the kit imports nothing', () => {
    const imports = new Set<string>()
    for (const f of built.files)
      for (const m of readFileSync(join(built.root, f), 'utf8').matchAll(
        /(?:\bfrom\s+|\bimport\s*\(\s*|\bimport\s+)(['"])([^'"\n]*)\1/g,
      ))
        imports.add(m[2]!)
    expect([...imports].every((i) => i.startsWith('.'))).toBe(true)
  })
  it('writes nothing new under packages/connector', () => {
    expect(walk(CONNECTOR)).toEqual(before)
  })
  it('the built output passes the layout assertion once staged with the license and README', () => {
    expect(connectorProblems(built.staged, built.version)).toEqual([])
  })
})
