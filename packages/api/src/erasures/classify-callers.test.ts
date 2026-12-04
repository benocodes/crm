import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// [[CORE876]] (876.2): the erasure classifier is dormant. Nothing outside tests imports or calls it; #882's `erasures.preview` is its first caller and changes this test.
const PACKAGES = fileURLToPath(new URL('../../../', import.meta.url))
const CLASSIFIER = 'api/src/erasures/classify.ts'
const IMPORT = /(?:from|import)\s*\(?\s*['"][^'"]*(?:erasures\/|\.\/)classify(?:\.js)?['"]/
const NAME = /\bclassifyErasure\b/

const code = (file: string) =>
  readFileSync(join(PACKAGES, file), 'utf-8')
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join('\n')

function production(): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/\.(tsx?|mts|cts|mjs|js)$/.test(entry.name)) out.push(path)
    }
  }
  for (const pkg of readdirSync(PACKAGES)) for (const folder of ['src', 'scripts']) walk(join(PACKAGES, pkg, folder))
  const files = out
    .map((p) => relative(PACKAGES, p).split(sep).join('/'))
    .filter((f) => !/\.(test|suite)\.tsx?$/.test(f) && !f.split('/').includes('test'))
  expect(files.length).toBeGreaterThan(200)
  expect(files).toContain(CLASSIFIER)
  return files.filter((f) => f !== CLASSIFIER)
}

describe('the callers of the erasure classifier', () => {
  it('no source or script outside tests imports it', () => {
    expect(production().filter((f) => IMPORT.test(code(f)))).toEqual([])
  })

  it('and none names classifyErasure', () => {
    expect(production().filter((f) => NAME.test(code(f)))).toEqual([])
  })

  it.each([
    ["import { classifyErasure } from '../erasures/classify.js'"],
    ["export * from './erasures/classify.js'"],
    ["const m = await import('./classify.js')"],
  ])('the import pattern catches %s', (line) => {
    expect(IMPORT.test(line)).toBe(true)
  })
})
