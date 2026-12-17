// CHN1066 group 4: the reader is dormant until CHN1068 (CORE327-style): no module outside this folder imports it.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const SCRIPTS = fileURLToPath(new URL('../../', import.meta.url))
const SRC = fileURLToPath(new URL('../../../src/', import.meta.url))
const MINE = fileURLToPath(new URL('./', import.meta.url))

const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((n) => {
    const full = join(dir, n)
    if (n === 'node_modules') return []
    if (statSync(full).isDirectory()) return sources(full)
    return /\.(ts|tsx|mjs|js)$/.test(n) && !/\.test\.tsx?$/.test(n) ? [full] : []
  })

describe('CHN1066 the connectors reader is dormant', () => {
  it('no non-test source of the server package outside connectors/ names it', () => {
    const files = [...sources(SCRIPTS), ...sources(SRC)].filter((f) => !f.startsWith(MINE))
    expect(files.length).toBeGreaterThan(50)
    const hits = files.filter((f) => /connectors\/(reader|check|reader-child)(\.js)?['"]/.test(readFileSync(f, 'utf8')))
    expect(hits).toEqual([])
  })
})
