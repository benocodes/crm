import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// The profile normaliser ships dormant: no production module imports it. [[CORE726]] wires it in and deletes this file.
const ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const SELF = 'packages/api/src/identity/profile-handle.ts'
const MENTION = /\bprofile-handle(\.js|\.ts)?['"`]|\bnormalizeProfileValue\b/

const callers = (sources: readonly { path: string; text: string }[]): string[] =>
  sources.filter((s) => s.path !== SELF && MENTION.test(s.text)).map((s) => s.path)

function sources(): Array<{ path: string; text: string }> {
  const out: Array<{ path: string; text: string }> = []
  const walk = (dir: string) => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, d.name)
      if (d.isDirectory()) {
        if (!['node_modules', 'dist', 'test', 'fixtures', 'e2e'].includes(d.name)) walk(full)
      } else if (/\.tsx?$/.test(d.name) && !/\.(test|suite|e2e|typecheck)\.tsx?$|\.d\.ts$/.test(d.name))
        out.push({ path: relative(ROOT, full), text: readFileSync(full, 'utf-8') })
    }
  }
  for (const pkg of readdirSync(join(ROOT, 'packages'))) {
    for (const sub of ['src', 'scripts']) {
      try {
        walk(join(ROOT, 'packages', pkg, sub))
      } catch (err) {
        if (!['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) throw err
      }
    }
  }
  return out
}

describe('the profile normaliser is dormant', () => {
  it('no production module imports or names it', () => {
    const all = sources()
    // the walk sees the module itself, so an empty answer is not an empty walk
    expect(all.map((s) => s.path)).toContain(SELF)
    expect(callers(all)).toEqual([])
  })

  const plant = (text: string) => [{ path: 'packages/api/src/planted.ts', text }]
  it.each([
    ['a named import', "import { normalizeProfileValue } from './identity/profile-handle.js'"],
    ['an index re-export', "export * from './identity/profile-handle.js'"],
    ['a dynamic import', "const m = await import('../identity/profile-handle.js')"],
  ])('flags %s', (_name, text) => {
    expect(callers(plant(text))).toEqual(['packages/api/src/planted.ts'])
  })
})
