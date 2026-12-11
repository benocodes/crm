import { readdirSync, readFileSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// [[CORE980]]: `syncCalendarEvent` ships dormant. Nothing in production writes the calendar tables until [[CHN981]]'s capture cycle, which must assume
// [[CORE982]] merged (purge and erasure do not handle calendar rows before it). DELETE THIS FILE in the cycle that wires the first caller.
const PACKAGES = fileURLToPath(new URL('../../../', import.meta.url))
const HOME = 'api/src/resources/calendar-events.ts'
/** An import or a call, not a mention: a comment may name it. */
const USES = [
  /import[^;]*\bsyncCalendarEvent\b/,
  /\bsyncCalendarEvent\s*\(/,
  /export[^;]*\bsyncCalendarEvent\b[^;]*from/,
]

const isTest = (path: string) => /\.(test|suite)\.tsx?$/.test(path) || path.split(sep).includes('test')
const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.name === 'node_modules' || entry.name === 'dist') return []
    if (entry.isDirectory()) return sources(path)
    return /\.tsx?$/.test(entry.name) && !isTest(path) ? [path] : []
  })
const files = readdirSync(PACKAGES).flatMap((pkg) =>
  ['src', 'scripts'].flatMap((folder) => {
    try {
      return sources(join(PACKAGES, pkg, folder))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' || (err as NodeJS.ErrnoException).code === 'ENOTDIR')
        return []
      throw err
    }
  }),
)
const withoutComments = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

describe('syncCalendarEvent is dormant', () => {
  it('the scan sees the module that declares it', () => {
    const home = files.find((f) => relative(PACKAGES, f).split(sep).join('/') === HOME)
    expect(home).toBeDefined()
    expect(withoutComments(readFileSync(home!, 'utf8'))).toMatch(/export function syncCalendarEvent\s*\(/)
    expect(files.length).toBeGreaterThan(200)
  })

  it('no production module imports or calls it', () => {
    const callers = files
      .map((f) => relative(PACKAGES, f).split(sep).join('/'))
      .filter((f) => f !== HOME)
      .filter((f) => USES.some((use) => use.test(withoutComments(readFileSync(join(PACKAGES, f), 'utf8')))))
    expect(callers).toEqual([])
  })
})
