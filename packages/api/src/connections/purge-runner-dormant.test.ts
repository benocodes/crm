import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// [[CHN860]]: the purge runner is dormant. Nothing outside tests imports its module or calls `runNextPurge`, and the engine's only caller is the
// runner. #868, which adds the cron stage and the kick, deletes this file.
const PACKAGES = fileURLToPath(new URL('../../../', import.meta.url))
const ENGINE = 'api/src/connections/purge-engine.ts'
const RUNNER = 'api/src/connections/purge-runner.ts'
const USE_RUNNER = /(?:from|import)\s*\(?\s*['"][^'"]*purge-runner(?:\.js)?['"]|\brunNextPurge\s*\(/
const USE_ENGINE = /(?:from|import)\s*\(?\s*['"][^'"]*purge-engine(?:\.js)?['"]|\brunPurge(?:Objects)?\s*\(/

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

const production = () => {
  const files = sources().filter((f) => !/\.(test|suite)\.tsx?$/.test(f) && !f.split('/').includes('test'))
  expect(files.length).toBeGreaterThan(200)
  return files
}
const matching = (use: RegExp) => production().filter((f) => use.test(readFileSync(join(PACKAGES, f), 'utf-8')))

describe('the purge runner has no caller outside tests', () => {
  it('only the module itself matches', () => {
    expect(matching(USE_RUNNER)).toEqual([RUNNER])
  })

  it('and it is the only caller of the engine', () => {
    expect(matching(USE_ENGINE).sort()).toEqual([ENGINE, RUNNER])
  })

  it.each([
    ["import { runNextPurge } from './connections/purge-runner.js'"],
    ["export * from './connections/purge-runner.js'"],
    ["const m = await import('./purge-runner.js')"],
    ['await runNextPurge({ binding, objects })'],
  ])('the pattern catches %s', (line) => {
    expect(USE_RUNNER.test(line)).toBe(true)
  })
})
