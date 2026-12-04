import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// [[CHN859]] P6: the purge engine is dormant. Nothing outside tests imports its module or calls `runPurge` or the objects phase,
// `runPurgeObjects` ([[CHN864]] P7). #860, which adds the caller, deletes this file.
const PACKAGES = fileURLToPath(new URL('../../../', import.meta.url))
const ENGINE = 'api/src/connections/purge-engine.ts'
const USE = /(?:from|import)\s*\(?\s*['"][^'"]*purge-engine(?:\.js)?['"]|\brunPurge(?:Objects)?\s*\(/

function sources(): string[] {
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
  return out.map((p) => relative(PACKAGES, p).split(sep).join('/'))
}

describe('the purge engine has no caller outside tests (P6)', () => {
  it('only the module itself matches', () => {
    const files = sources().filter((f) => !/\.(test|suite)\.tsx?$/.test(f) && !f.split('/').includes('test'))
    expect(files.length).toBeGreaterThan(200)
    expect(files.filter((f) => USE.test(readFileSync(join(PACKAGES, f), 'utf-8')))).toEqual([ENGINE])
  })

  it.each([
    ["import { runPurge } from './connections/purge-engine.js'"],
    ["export * from './connections/purge-engine.js'"],
    ["const m = await import('./purge-engine.js')"],
    ['await runPurge(binding, id)'],
    ['await runPurgeObjects(binding, id, objects)'],
  ])('the pattern catches %s', (line) => {
    expect(USE.test(line)).toBe(true)
  })
})
