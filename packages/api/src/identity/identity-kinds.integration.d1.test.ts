import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createVibaseRegistry } from '../operations.js'
import type { TenantOperation } from '../registry.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { IDENTITY_KINDS } from './normalize.js'

// [[CORE721]] D16: the identity kinds are discoverable through `schema.get`, and the code's list and the `identity_kinds` table cannot drift.
const registry = createVibaseRegistry()
let e: Engine
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(() => e.close())
beforeEach(() => e.reset())

const schema = async (): Promise<any> => {
  const op = registry.get('schema.get') as TenantOperation
  return (await e.run(await op.prepare(e.env(), { params: {}, query: {}, body: undefined }))).value
}
const rows = async () =>
  ((await e.d1!.prepare('SELECT kind FROM identity_kinds').all()).results ?? []).map(
    (r) => (r as { kind: string }).kind,
  )

describe('D16: discoverable', () => {
  it('schema.get lists identity_kinds with its catalogue text and no resource', async () => {
    const t = (await schema()).tables.find((x: any) => x.name === 'identity_kinds')
    expect(t).toMatchObject({ label: 'Identity kinds', resource: null })
    expect(t.description).toMatch(/identit/i)
    expect(t.columns.map((c: any) => [c.name, c.primary_key, Boolean(c.description)])).toEqual([['kind', true, true]])
  })
  it('identities.kind references identity_kinds.kind and its values are the eight kinds ([[CORE726]])', async () => {
    const t = (await schema()).tables.find((x: any) => x.name === 'identities')
    const kind = t.columns.find((c: any) => c.name === 'kind')
    expect(kind.references).toEqual({ table: 'identity_kinds', column: 'kind' })
    expect(kind.values).toEqual(['email', 'phone', 'linkedin', 'x', 'github', 'instagram', 'facebook', 'tiktok'])
  })
})

describe('D16: code and table cannot drift', () => {
  it('IDENTITY_KINDS equals the identity_kinds rows, in both directions', async () => {
    const table = await rows()
    expect(
      [...IDENTITY_KINDS].filter((k) => !table.includes(k)),
      'kinds in code with no row',
    ).toEqual([])
    expect(
      table.filter((k) => !(IDENTITY_KINDS as readonly string[]).includes(k)),
      'rows the code does not know',
    ).toEqual([])
    expect(table.length).toBeGreaterThan(0)
  })
})
