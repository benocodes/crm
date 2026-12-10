import { describe, expect, it } from 'vitest'
import { COLUMN_KINDS, compileOperation, type PreparedOperation } from '@vibase/storage'
import type { TenantOperation } from '../registry.js'
import { createVibaseRegistry } from '../operations.js'
import { ScopeSet } from '../scopes.js'
import { sortDescription } from '../storage/sort-params.js'
import { STATED_SORT_COSTS } from '../storage/sort-costs.js'
import { openActionKit } from '../test/action-kit.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { createCustomTables } from '../test/custom-objects.js'
import { applyExtend, openExtendedKit, resetKit } from '../test/extension-kit.js'
import { checkSortContract, type ContractDef, type ContractInput } from '../test/sort-contract.js'
import type { FieldDeclaration, ObjectDeclaration } from './declaration.js'
import type { ExtendDeclarations } from './extend.js'
import { defineCustomObject } from './resource.js'

// [[CORE949]] D5, D7, D9: `schema.get` reports each declared sort's cost from the field's `indexed` flag, and the real D1 plan of the list's production query agrees, for a custom object and for an extension field, every sortable kind with and without `indexed`, a unique-only field and a reference.
const KEY = 'sortables__c'
const TEMP = 'USE TEMP B-TREE FOR ORDER BY'
const KINDS: Array<[string, (indexed: boolean) => FieldDeclaration]> = [
  ['text', (i) => ({ kind: 'text', ...(i ? { indexed: true } : {}) })],
  ['enum', (i) => ({ kind: 'enum', values: ['b', 'a'], ...(i ? { indexed: true } : {}) })],
  ['integer', (i) => ({ kind: 'integer', ...(i ? { indexed: true } : {}) })],
  ['timestamp', (i) => ({ kind: 'timestamp', ...(i ? { indexed: true } : {}) })],
  ['boolean', (i) => ({ kind: 'boolean', ...(i ? { indexed: true } : {}) })],
]
/** Every kind twice (with `indexed`, without), a unique-only field and a reference. */
const FIELDS = (suffix: string): Record<string, FieldDeclaration> => ({
  ...Object.fromEntries(
    KINDS.flatMap(([n, f]) => [
      [`${n}_i${suffix}`, f(true)],
      [`${n}_p${suffix}`, f(false)],
    ]),
  ),
  uniq: { kind: 'text', unique: true },
  ref: { kind: 'reference', target: 'companies' },
})
const CUSTOM: ObjectDeclaration = { fields: FIELDS('') }
const EXT: ExtendDeclarations = {
  contacts: Object.fromEntries(Object.entries(FIELDS('__c')).map(([n, f]) => [n.endsWith('__c') ? n : `${n}__c`, f])),
}
const sortableOf = (fields: Record<string, FieldDeclaration>) =>
  Object.keys(fields).filter((n) => fields[n]!.kind !== 'reference')

type Def = ContractDef & {
  columnKinds: Record<string, string>
  statedSortCosts?: Array<{ sort: string; reason: string }>
  sortNote?: string
}
/** The D1 plan of the list's production query at `sort=<s>&order=desc` for every sort of the list. */
async function measure(e: Engine, registry: ReturnType<typeof createVibaseRegistry>, list: string) {
  const env = e.env({ scopes: ScopeSet.parse(registry.declaredScopes()) })
  const def = registry.resources().find((d) => d.name === list) as unknown as Def
  const plans: Record<string, { temp: boolean }> = {}
  const text: Record<string, string> = {}
  for (const sort of def.sorts ?? []) {
    const op = registry.get(`${list}.list`) as TenantOperation
    const read = compileOperation(
      (await op.prepare(env, {
        query: { sort, order: 'desc' },
        params: {},
        body: undefined,
      })) as PreparedOperation<unknown>,
      'd1',
    ).reads[0]!
    const rows = (
      await e
        .d1!.prepare(`EXPLAIN QUERY PLAN ${read.sql}`)
        .bind(...read.parameters)
        .all()
    ).results as Array<{ detail: string }>
    text[`${list}.${sort}`] = rows.map((r) => r.detail).join('\n')
    plans[`${list}.${sort}`] = { temp: text[`${list}.${sort}`]!.includes(TEMP) }
  }
  return { def, plans, text }
}
function inputOf(list: string, m: Awaited<ReturnType<typeof measure>>): ContractInput {
  const own = (m.def.statedSortCosts ?? []).map((c) => ({ list, sort: c.sort, reason: c.reason }))
  return {
    lists: [{ name: list, def: m.def }],
    columns: { ...(COLUMN_KINDS as ContractInput['columns']), [list]: m.def.columnKinds as never },
    plans: m.plans,
    costs: [...STATED_SORT_COSTS.filter((c) => c.list === list), ...own],
    exemptions: [],
    booleanSorts: true,
  }
}
const tempOf = (m: Awaited<ReturnType<typeof measure>>, list: string, field: string) =>
  m.plans[`${list}.${field}`]!.temp

describe('a custom object (CORE949 D5, D7)', () => {
  it('the real D1 plan agrees with the stated costs: indexed fields are not costly, every other sort is, and the contract finds no violation', async () => {
    const e = await openD1Engine()
    try {
      const registry = createVibaseRegistry({ definitions: [defineCustomObject(KEY, CUSTOM)] })
      await createCustomTables(e.d1!, KEY, CUSTOM)
      const m = await measure(e, registry, KEY)
      expect(m.def.sorts).toEqual(['id', 'created_at', 'updated_at', ...sortableOf(CUSTOM.fields)])
      for (const [n] of KINDS) {
        expect(tempOf(m, KEY, `${n}_i`), `${n} indexed`).toBe(false)
        expect(tempOf(m, KEY, `${n}_p`), `${n} plain`).toBe(true)
      }
      expect(tempOf(m, KEY, 'id')).toBe(false)
      expect(tempOf(m, KEY, 'created_at')).toBe(true)
      expect(tempOf(m, KEY, 'updated_at')).toBe(true)
      expect(m.def.statedSortCosts!.map((c) => c.sort)).toEqual(
        expect.arrayContaining(['created_at', 'updated_at', ...KINDS.map(([n]) => `${n}_p`)]),
      )
      expect(checkSortContract(inputOf(KEY, m))).toEqual([])
      // measured (D5): a unique-only field's sort is a temporary sort (`SCAN`), so it is stated costly
      expect(tempOf(m, KEY, 'uniq')).toBe(true)
    } finally {
      await e.close()
    }
  })
  it('schema.get reports an indexed field sort indexed, and a plain, enum, unique-only field and created_at / updated_at not', async () => {
    const registry = createVibaseRegistry({ definitions: [defineCustomObject(KEY, CUSTOM)] })
    const k = await openActionKit({ registry })
    try {
      await createCustomTables(k.d1, KEY, CUSTOM)
      await k.reset()
      const owner = k.as(k.owner, registry.declaredScopes())
      const t = ((await k.call(owner, 'GET', '/meta/v1/schema')).body as any).tables.find((x: any) => x.name === KEY)
      const s = (n: string) => t.resource.sorts.find((x: any) => x.name === n)
      for (const [n] of KINDS) {
        expect(s(`${n}_i`), `${n}_i`).toMatchObject({ indexed: true })
        expect(s(`${n}_p`), `${n}_p`).toMatchObject({ indexed: false })
      }
      expect(s('uniq')).toMatchObject({ indexed: false })
      expect(s('created_at')).toMatchObject({ indexed: false })
      expect(s('updated_at')).toMatchObject({ indexed: false })
      expect(s('id')).toMatchObject({ indexed: true })
      expect(s('ref')).toBeUndefined()
    } finally {
      await k.close()
    }
  })
  it('the sort parameter carries the definition sortNote', () => {
    const def = createVibaseRegistry({ definitions: [defineCustomObject(KEY, CUSTOM)] })
      .resources()
      .find((d) => d.name === KEY) as unknown as Def
    expect(typeof def.sortNote).toBe('string')
    expect(def.sortNote!.length).toBeGreaterThan(10)
    expect(sortDescription(def as never)).toContain(def.sortNote!)
  })
})

describe('an extension field (CORE949 D5, D7)', () => {
  const list = 'contacts'
  const names = Object.keys(EXT.contacts!)
  it('the real D1 plan agrees with the stated costs and the contract finds no violation', async () => {
    const e = await openD1Engine()
    try {
      await applyExtend(e.d1!, EXT)
      const m = await measure(e, createVibaseRegistry({ extend: EXT }), list)
      for (const [n] of KINDS) {
        expect(tempOf(m, list, `${n}_i__c`), `${n} indexed`).toBe(false)
        expect(tempOf(m, list, `${n}_p__c`), `${n} plain`).toBe(true)
      }
      expect(m.def.sorts).toEqual(expect.arrayContaining(sortableOf(EXT.contacts!)))
      expect(m.def.sorts).not.toContain('ref__c')
      expect(checkSortContract(inputOf(list, m))).toEqual([])
      expect(tempOf(m, list, 'uniq__c')).toBe(true) // measured: `SCAN contacts`
    } finally {
      await e.close()
    }
  })
  it('schema.get reports each __c sort by the field indexed flag', async () => {
    const k = await openExtendedKit(EXT)
    try {
      await resetKit(k)
      const t = ((await k.call(k.owner, 'GET', '/meta/v1/schema')).body as any).tables.find((x: any) => x.name === list)
      const s = (n: string) => t.resource.sorts.find((x: any) => x.name === n)
      for (const [n] of KINDS) {
        expect(s(`${n}_i__c`)).toMatchObject({ indexed: true })
        expect(s(`${n}_p__c`)).toMatchObject({ indexed: false })
      }
      expect(s('uniq__c')).toMatchObject({ indexed: false })
      expect(s('created_at')).toMatchObject({ indexed: false })
      expect(s('ref__c')).toBeUndefined()
      expect(names.length).toBeGreaterThan(0)
    } finally {
      await k.close()
    }
  })
  it('the list sort parameter carries the definition sortNote', () => {
    const def = createVibaseRegistry({ extend: EXT })
      .resources()
      .find((d) => d.name === list) as unknown as Def
    expect(typeof def.sortNote).toBe('string')
    expect(sortDescription(def as never)).toContain(def.sortNote!)
  })
  it('a built-in with no extend entry keeps its description unchanged', () => {
    const def = createVibaseRegistry({ extend: EXT })
      .resources()
      .find((d) => d.name === 'tasks') as unknown as Def
    expect(def.sortNote).toBeUndefined()
  })
})
