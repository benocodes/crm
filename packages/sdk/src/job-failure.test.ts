import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// [[CORE932]] ([[CORE919]] D11): the regenerated types carry the derived `failure` of purges and erasures with its code vocabulary, on every path that returns the record.
const types = readFileSync(new URL('./generated/types.ts', import.meta.url), 'utf-8')

describe('the generated types carry the job failure field', () => {
  it('failure is an object of code, at, attempts and retry_at, or null, with the stored classes', () => {
    const blocks = types.split('failure?: {').slice(1)
    // list and get of both resources, and the 202 answers that share the record schema
    expect(blocks.length).toBeGreaterThanOrEqual(4)
    for (const block of blocks.slice(0, 4)) {
      const body = block.slice(0, block.indexOf('} | null;'))
      for (const key of ['code:', 'at:', 'attempts:', 'retry_at:']) expect(body).toContain(key)
      for (const code of ['connection_live', 'drift', 'foreign_key', 'object_store', 'lapsed', 'internal'])
        expect(body).toContain(`"${code}"`)
    }
  })
})
