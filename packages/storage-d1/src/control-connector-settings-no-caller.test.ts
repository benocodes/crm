import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// [[CHN747]] P1: `connector_settings` is dormant. Its writers are called by nothing but this package's tests, and no other source writes the table. Cycle c ([[CHN737]] D7-D9, #748) adds the
// first production writer and DELETES this file.
const PACKAGES = fileURLToPath(new URL('../../', import.meta.url))
const WRITERS = /\b(applyConnectorSettings|deleteConnectorSettings)\b/
const WRITES = /\b(insert\s+(or\s+\w+\s+)?into|update|delete\s+from)\s+"?connector_settings\b/i

function* sources(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === '.wrangler') continue
    const path = join(dir, name)
    if (statSync(path).isDirectory()) yield* sources(path)
    else if (/\.tsx?$/.test(name)) yield path
  }
}
function files(): string[] {
  const out: string[] = []
  for (const pkg of readdirSync(PACKAGES))
    for (const sub of ['src', 'scripts', 'e2e']) {
      try {
        out.push(...sources(join(PACKAGES, pkg, sub)))
      } catch {
        // a package without that directory
      }
    }
  return out
}
const isTest = (rel: string) => /\.(test|suite)\.tsx?$/.test(rel) || /\/test\//.test(rel)

describe('the connector settings writers have no caller yet (CHN747 P1)', () => {
  it('nothing but the control store and this package’s tests names a writer', () => {
    const naming = files()
      .map((f) => [relative(PACKAGES, f), f] as const)
      .filter(([rel]) => rel !== 'storage-d1/src/control-store.ts' && !/^storage-d1\/src\/[^/]+\.test\.ts$/.test(rel))
      .filter(([, f]) => WRITERS.test(readFileSync(f, 'utf8')))
      .map(([rel]) => rel)
    expect(naming).toEqual([])
  })

  it('no production source outside the control store writes the table', () => {
    const writing = files()
      .map((f) => [relative(PACKAGES, f), f] as const)
      .filter(([rel]) => rel !== 'storage-d1/src/control-store.ts' && !isTest(rel))
      .filter(([, f]) => WRITES.test(readFileSync(f, 'utf8')))
      .map(([rel]) => rel)
    expect(writing).toEqual([])
  })

  it('the scan sees what it looks for', () => {
    expect(WRITERS.test('await applyConnectorSettings(control, x)')).toBe(true)
    expect(WRITES.test('INSERT INTO connector_settings (connector) values (?)')).toBe(true)
    expect(WRITES.test('delete from connector_settings where connector = ?')).toBe(true)
    expect(readFileSync(join(PACKAGES, 'storage-d1/src/control-store.ts'), 'utf8')).toMatch(WRITES)
  })
})
