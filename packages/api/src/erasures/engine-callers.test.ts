import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// [[CORE878]]: the erasure engine is dormant. Outside tests nothing imports it or calls `runErasure`; the request and the shared runner (#897, #898) delete
// this suite when they do.
const PACKAGES = fileURLToPath(new URL('../../../', import.meta.url))
const ENGINE = 'api/src/erasures/engine.ts'

const IMPORT_ENGINE = /(?:from|import)\s*\(?\s*['"][^'"]*(?:erasures\/|\.\/)engine(?:\.js)?['"]/
const CALL_ENGINE = /\brunErasure\b/
/** [[CORE879]]: the objects phase deletes R2 objects, which cannot be recalled. #897 replaces this pin with the runner. */
const CALL_OBJECTS = /\brunErasureObjects\b/

/** Source without comment lines, so a comment may name the engine. */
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
  return files
}

describe('the erasure engine has no production caller', () => {
  it('the engine is there', () => {
    expect(production()).toContain(ENGINE)
  })

  it('no source or script imports it', () => {
    // `./engine.js` is a sibling import only from the erasures folder.
    const importers = production().filter(
      (f) => IMPORT_ENGINE.test(code(f)) && (f.startsWith('api/src/erasures/') || /erasures\/engine/.test(code(f))),
    )
    expect(importers).toEqual([])
  })

  it('no source or script but the engine names runErasure', () => {
    expect(production().filter((f) => CALL_ENGINE.test(code(f)))).toEqual([ENGINE])
  })

  it('no source or script but the engine names runErasureObjects', () => {
    expect(production().filter((f) => CALL_OBJECTS.test(code(f)))).toEqual([ENGINE])
  })

  it.each([
    ["import { runErasure } from './erasures/engine.js'"],
    ["export * from './erasures/engine.js'"],
    ["const m = await import('./engine.js')"],
  ])('the import pattern catches %s', (line) => {
    expect(IMPORT_ENGINE.test(line)).toBe(true)
  })
})
