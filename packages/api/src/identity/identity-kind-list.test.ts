import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { identities } from '../resources/identities.js'
import { IDENTITY_KINDS } from './normalize.js'
import { identityOperations } from './operations.js'

// [[CORE721]] D11: every identity schema in `@vibase/api` reads the one `IDENTITY_KINDS` list. Its value is pinned (email, phone and the six profile
// kinds, [[CORE726]]), so appending a kind to the constant turns each schema's assertion red: each one really reads it.
const KINDS = ['email', 'phone', 'linkedin', 'x', 'github', 'instagram', 'facebook', 'tiktok']
const options = (schema: unknown) => (schema as { options: string[] }).options

const resolveBody = () => {
  const op = identityOperations().find((o) => o.name === 'identities.resolve')!
  return (op.request!.body as any).shape.identities.element.shape.kind
}

describe('D11: the runtime identity schemas accept exactly IDENTITY_KINDS', () => {
  it.each([
    ['the record', () => (identities.record.shape as any).kind],
    ['the create schema', () => identities.create!.shape.kind],
    ['the list kind filter', () => identities.filters!.kind!.schema],
    ['the resolve body', resolveBody],
  ])('%s', (_name, schema) => {
    expect(options(schema())).toEqual(KINDS)
  })
  it('IDENTITY_KINDS is email, phone and the six profile kinds', () => {
    expect([...IDENTITY_KINDS]).toEqual(KINDS)
  })
})

describe('D11: no schema repeats the list', () => {
  const SRC = fileURLToPath(new URL('../', import.meta.url))
  const LITERAL = /\bz\s*\.\s*enum\(\s*\[\s*(['"`])(email|phone)\1\s*,\s*(['"`])(email|phone)\3/
  const walk = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((d) => {
      const full = join(dir, d.name)
      if (d.isDirectory()) return d.name === 'test' ? [] : walk(full)
      // type fixtures are schemas too (`storage/definition.typecheck.ts`); tests may spell the list out
      return /\.ts$/.test(d.name) && !/\.(test|suite)\.ts$/.test(d.name) ? [full] : []
    })

  it('no @vibase/api source writes the kinds as a z.enum literal', () => {
    const files = walk(SRC)
    expect(files.map((f) => relative(SRC, f))).toContain('storage/definition.typecheck.ts')
    expect(files.filter((f) => LITERAL.test(readFileSync(f, 'utf-8'))).map((f) => relative(SRC, f))).toEqual([])
  })
})
