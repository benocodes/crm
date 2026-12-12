import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// DX991 D8 group 7: what the package ships imports only `cloudflare:workers`, `cloudflare:workflows` and `@vibase/sdk`'s entry,
// and declares no ambient `cloudflare:*` module (it would clash with @cloudflare/workers-types).
const SRC = dirname(fileURLToPath(import.meta.url))

const specifiers = (source: string): string[] =>
  [...source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1])

const ALLOWED = new Set(['cloudflare:workers', 'cloudflare:workflows', '@vibase/sdk'])
export const forbidden = (specifier: string) => (specifier.startsWith('.') ? false : !ALLOWED.has(specifier))

function runtimeFiles(entry: string): string[] {
  const seen = new Set<string>()
  const queue = [entry]
  while (queue.length) {
    const file = queue.pop() as string
    if (seen.has(file)) continue
    seen.add(file)
    for (const specifier of specifiers(readFileSync(file, 'utf8'))) {
      if (!specifier.startsWith('.')) continue
      queue.push(resolve(dirname(file), specifier.replace(/\.js$/, '.ts')))
    }
  }
  return [...seen]
}

const shipped = () => {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.tsx?$/.test(entry.name) && !/\.(test|typecheck)\.tsx?$/.test(entry.name)) out.push(path)
    }
  }
  walk(SRC)
  return out
}

describe('DX991 D8 boundary', () => {
  it('flags node:*, other @vibase/* and other packages, and allows the three (a planted import is caught)', () => {
    const planted = `import a from 'node:crypto'\nimport b from '@vibase/api'\nimport c from 'hono'\nimport { d } from '@vibase/sdk'\nimport { e } from 'cloudflare:workers'\nimport f from './x.js'\nconst g = await import('cloudflare:sockets')`
    expect(specifiers(planted).filter(forbidden)).toEqual(['node:crypto', '@vibase/api', 'hono', 'cloudflare:sockets'])
  })
  it('no file the entry reaches imports anything but the three allowed specifiers', () => {
    const files = runtimeFiles(join(SRC, 'index.ts'))
    expect(files.length).toBeGreaterThan(3)
    for (const file of files) expect(specifiers(readFileSync(file, 'utf8')).filter(forbidden), file).toEqual([])
  })
  it('no shipped file (every non-test source file) imports a forbidden specifier or declares an ambient cloudflare module', () => {
    const files = shipped()
    expect(files.length).toBeGreaterThan(3)
    for (const file of files) {
      const source = readFileSync(file, 'utf8')
      expect(specifiers(source).filter(forbidden), file).toEqual([])
      expect(source, file).not.toMatch(/declare\s+module\s+['"]cloudflare:/)
    }
  })
  it('ships no .d.ts that declares a cloudflare module', () => {
    const dts = shipped().filter((f) => f.endsWith('.d.ts'))
    expect(dts).toEqual([])
  })
})
