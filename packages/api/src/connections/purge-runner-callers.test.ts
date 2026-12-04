import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// [[CHN868]] (860.18): who may run a purge. Outside tests, `runNextPurge` is called from exactly one site, the purge stage of `railScheduled`, and the
// runner stays the engine's only caller. #870 adds the second site (the `waitUntil` kick after a request).
const PACKAGES = fileURLToPath(new URL('../../../', import.meta.url))
const ENGINE = 'api/src/connections/purge-engine.ts'
const RUNNER = 'api/src/connections/purge-runner.ts'
/** The package's public entry, which re-exports the runner for the Worker. */
const ENTRY = 'api/src/index.ts'
const COMPOSE = 'server-d1/src/compose.ts'

const IMPORT_RUNNER = /(?:from|import)\s*\(?\s*['"][^'"]*purge-runner(?:\.js)?['"]/
const NAME_RUNNER = /\brunNextPurge\b/
const CALL_RUNNER = /\brunNextPurge\s*\(/g
const USE_ENGINE = /(?:from|import)\s*\(?\s*['"][^'"]*purge-engine(?:\.js)?['"]|\brunPurge(?:Objects)?\s*\(/

/** Source without comment lines, so a comment may name the runner. */
const code = (file: string) =>
  readFileSync(join(PACKAGES, file), 'utf-8')
    .split('\n')
    .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
    .join('\n')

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
const matching = (use: RegExp) => production().filter((f) => use.test(code(f)))
const callsIn = (file: string) => code(file).match(CALL_RUNNER)?.length ?? 0

describe('the callers of the purge runner', () => {
  it('the module is imported by the package entry alone, which only re-exports it', () => {
    expect(matching(IMPORT_RUNNER)).toEqual([ENTRY])
    expect(callsIn(ENTRY)).toBe(0)
  })

  it('only the runner, the entry and the Worker composition name runNextPurge', () => {
    expect(matching(NAME_RUNNER).sort()).toEqual([ENTRY, RUNNER, COMPOSE].sort())
  })

  it('it is called once outside its own module: in the purge stage of railScheduled', () => {
    const called = production().filter((f) => f !== RUNNER && callsIn(f) > 0)
    expect(called).toEqual([COMPOSE])
    expect(callsIn(COMPOSE)).toBe(1)
    const source = code(COMPOSE)
    const rail = source.indexOf('async function railScheduled(')
    const after = source.indexOf('async function scheduled(')
    const call = source.search(/\brunNextPurge\s*\(/)
    expect(rail).toBeGreaterThan(0)
    expect(call).toBeGreaterThan(rail)
    expect(call).toBeLessThan(after)
  })

  it('and the runner is the only caller of the engine', () => {
    expect(matching(USE_ENGINE).sort()).toEqual([ENGINE, RUNNER])
  })

  it.each([
    ["import { runNextPurge } from './connections/purge-runner.js'"],
    ["export * from './connections/purge-runner.js'"],
    ["const m = await import('./purge-runner.js')"],
  ])('the import pattern catches %s', (line) => {
    expect(IMPORT_RUNNER.test(line)).toBe(true)
  })
})
