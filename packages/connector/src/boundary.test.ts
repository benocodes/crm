import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// CHN1066 D4 group 1: the kit's shipped source imports nothing but its own files (no `@vibase/api`, no other package, no `node:*`).
const SRC = dirname(fileURLToPath(import.meta.url))
const specifiers = (source: string): string[] =>
  [...source.matchAll(/(?<!['"])\b(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1] as string)
export const forbidden = (specifier: string) => !specifier.startsWith('.')

const shipped = (dir = SRC): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory()
      ? shipped(join(dir, e.name))
      : /\.tsx?$/.test(e.name) && !/\.(test|typecheck)\.tsx?$/.test(e.name)
        ? [join(dir, e.name)]
        : [],
  )

describe('CHN1066 D4 boundary', () => {
  it('flags a planted @vibase/api import, any other package and node:*, and allows relative files', () => {
    const planted = `import a from '@vibase/api'\nimport b from 'node:fs'\nimport c from 'zod'\nimport d from './x.js'\nexport * from './y.js'`
    expect(specifiers(planted).filter(forbidden)).toEqual(['@vibase/api', 'node:fs', 'zod'])
  })
  it('no shipped source file imports anything but its own relative files', () => {
    const files = shipped()
    expect(files.length).toBeGreaterThan(3)
    for (const file of files) expect(specifiers(readFileSync(file, 'utf8')).filter(forbidden), file).toEqual([])
  })
})
