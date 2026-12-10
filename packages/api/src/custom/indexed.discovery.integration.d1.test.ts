import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { compileOperation, type PreparedOperation } from '@vibase/storage'
import type { TenantOperation } from '../registry.js'
import { createVibaseRegistry } from '../operations.js'
import { ScopeSet } from '../scopes.js'
import { parseCondition, describeColumnFilter, type ColumnFilterSpec } from '../storage/column-filters.js'
import { openActionKit, type ActionKit } from '../test/action-kit.js'
import { checkFilterContract, indexedOn, type FilterContractDef } from '../test/filter-contract.js'
import { openD1Engine, type Engine } from '../test/engines.js'
import { createCustomTables } from '../test/custom-objects.js'
import { applyExtend, resetKit } from '../test/extension-kit.js'
import type { ObjectDeclaration } from './declaration.js'
import type { ExtendDeclarations } from './extend.js'
import { defineCustomObject } from './resource.js'

// [[CORE947]] D6: a field's reported filter cost comes from one predicate (reference, unique or indexed), for a custom object and for an extension field, and the real D1 plan of the list's production query agrees,
// an `indexed` enum and timestamp included.
const KEY = 'places__c'
const PLACES = (indexed: boolean): ObjectDeclaration => ({
  fields: {
    city: { kind: 'text', ...(indexed ? { indexed: true } : {}) },
    tier: { kind: 'enum', values: ['a', 'b'], ...(indexed ? { indexed: true } : {}) },
    opened: { kind: 'timestamp', ...(indexed ? { indexed: true } : {}) },
    size: { kind: 'integer' },
  },
})
const EXT = (indexed: boolean): ExtendDeclarations => ({
  contacts: {
    country__c: { kind: 'text', ...(indexed ? { indexed: true } : {}) },
    tier__c: { kind: 'enum', values: ['a', 'b'], ...(indexed ? { indexed: true } : {}) },
    renew__c: { kind: 'timestamp', ...(indexed ? { indexed: true } : {}) },
    seats__c: { kind: 'integer' },
  },
})
const SAMPLES = ['x', '1', '2026-01-01', 'true']

type Def = FilterContractDef & {
  columnFilters: Record<string, ColumnFilterSpec>
  statedFilterCosts: Array<{ filter: string; reason: string }>
}
/** The D1 plan of the list's production query at `filter=eq.<operand>`, for each named filter. */
async function plansOf(e: Engine, registry: ReturnType<typeof createVibaseRegistry>, list: string, filters: string[]) {
  const env = e.env({ scopes: ScopeSet.parse(registry.declaredScopes()) })
  const def = registry.resources().find((d) => d.name === list) as unknown as Def
  const plans: Record<string, { indexed: boolean }> = {}
  const descriptions: Record<string, string> = {}
  for (const filter of filters) {
    const spec = def.columnFilters[filter]!
    descriptions[`${list}.${filter}`] = describeColumnFilter(filter, spec)
    const options = (spec.schema as unknown as { options?: string[] } | undefined)?.options ?? []
    const operand = [...SAMPLES, ...options].find((c) => {
      try {
        parseCondition(filter, spec, `eq.${c}`)
        return true
      } catch {
        return false
      }
    })!
    const op = registry.get(`${list}.list`) as TenantOperation
    const read = compileOperation(
      (await op.prepare(env, {
        query: { [filter]: `eq.${operand}` },
        params: {},
        body: undefined,
      })) as PreparedOperation<unknown>,
      'd1',
    ).reads[0]!
    const detail = (
      (
        await e
          .d1!.prepare(`EXPLAIN QUERY PLAN ${read.sql}`)
          .bind(...read.parameters)
          .all()
      ).results as Array<{ detail: string }>
    ).map((r) => r.detail)
    plans[`${list}.${filter}`] = { indexed: indexedOn(detail, list, filter) }
  }
  return { def, plans, descriptions }
}
const indexedFilters = (plans: Record<string, { indexed: boolean }>, list: string) =>
  Object.entries(plans)
    .filter(([, p]) => p.indexed)
    .map(([k]) => k.slice(list.length + 1))
    .sort()

describe('a custom object (CORE947 D6)', () => {
  let e: Engine
  beforeAll(async () => {
    e = await openD1Engine()
  })
  afterAll(() => e?.close())
  const run = async (indexed: boolean) => {
    const decl = PLACES(indexed)
    const registry = createVibaseRegistry({ definitions: [defineCustomObject(KEY, decl)] })
    await e.d1!.prepare(`drop table if exists "${KEY}"`).run()
    await createCustomTables(e.d1!, KEY, decl)
    const filters = Object.keys(decl.fields)
    const { def, plans, descriptions } = await plansOf(e, registry, KEY, filters)
    const customCosts = def.statedFilterCosts.filter((c) => filters.includes(c.filter))
    const violations = checkFilterContract({
      lists: [
        {
          name: KEY,
          def: { ...def, columnFilters: Object.fromEntries(filters.map((f) => [f, def.columnFilters[f]!])) },
        },
      ],
      plans,
      costs: customCosts.map((c) => ({ list: KEY, ...c })),
      exemptions: [],
      descriptions,
      nocase: new Set(),
    })
    return { plans, costs: customCosts.map((c) => c.filter).sort(), violations, def }
  }
  it('indexed text, enum and timestamp fields are indexed in the plan, off the stated costs, and the contract finds no violation', async () => {
    const r = await run(true)
    expect(indexedFilters(r.plans, KEY)).toEqual(['city', 'opened', 'tier'])
    expect(r.costs).toEqual(['size'])
    expect(r.violations).toEqual([])
    expect(r.def.statedFilterCosts.every((c) => /indexed/.test(c.reason))).toBe(true)
  })
  it('back to false after the flag is removed', async () => {
    const r = await run(false)
    expect(indexedFilters(r.plans, KEY)).toEqual([])
    expect(r.costs).toEqual(['city', 'opened', 'size', 'tier'])
    expect(r.violations).toEqual([])
  })
  it('schema.get reports the filter indexed true for an indexed field', async () => {
    const registry = createVibaseRegistry({ definitions: [defineCustomObject(KEY, PLACES(true))] })
    const k: ActionKit = await openActionKit({ registry })
    try {
      await createCustomTables(k.d1, KEY, PLACES(true))
      await k.reset()
      const owner = k.as(k.owner, registry.declaredScopes())
      const t = ((await k.call(owner, 'GET', '/meta/v1/schema')).body as any).tables.find((x: any) => x.name === KEY)
      const f = (n: string) => t.resource.filters.find((x: any) => x.name === n)
      expect(f('city')).toMatchObject({ kind: 'text', indexed: true })
      expect(f('tier')).toMatchObject({ indexed: true })
      expect(f('opened')).toMatchObject({ kind: 'timestamp', indexed: true })
      expect(f('size')).toMatchObject({ indexed: false })
    } finally {
      await k.close()
    }
  })
})

describe('an extension field (CORE947 D6)', () => {
  const FIELDS = ['country__c', 'tier__c', 'renew__c', 'seats__c']
  const run = async (indexed: boolean) => {
    const e = await openD1Engine()
    try {
      const extend = EXT(indexed)
      await applyExtend(e.d1!, extend)
      const registry = createVibaseRegistry({ extend })
      const { def, plans, descriptions } = await plansOf(e, registry, 'contacts', FIELDS)
      const costs = def.statedFilterCosts.filter((c) => FIELDS.includes(c.filter))
      const violations = checkFilterContract({
        lists: [
          {
            name: 'contacts',
            def: { ...def, columnFilters: Object.fromEntries(FIELDS.map((f) => [f, def.columnFilters[f]!])) },
          },
        ],
        plans,
        costs: costs.map((c) => ({ list: 'contacts', ...c })),
        exemptions: [],
        descriptions,
        nocase: new Set(),
      })
      return { plans, costs: costs.map((c) => c.filter).sort(), violations, reasons: costs.map((c) => c.reason) }
    } finally {
      await e.close()
    }
  }
  it('indexed text, enum and timestamp __c fields are indexed in the plan and off the stated costs', async () => {
    const r = await run(true)
    expect(indexedFilters(r.plans, 'contacts')).toEqual(['country__c', 'renew__c', 'tier__c'])
    expect(r.costs).toEqual(['seats__c'])
    expect(r.violations).toEqual([])
    expect(r.reasons.every((s) => /indexed/.test(s))).toBe(true)
  })
  it('back to false after the flag is removed', async () => {
    const r = await run(false)
    expect(indexedFilters(r.plans, 'contacts')).toEqual([])
    expect(r.costs).toEqual(['country__c', 'renew__c', 'seats__c', 'tier__c'])
    expect(r.violations).toEqual([])
  })
  it('schema.get reports the filter indexed true', async () => {
    const extend = EXT(true)
    const k = await openActionKit({ registry: createVibaseRegistry({ extend }) })
    try {
      await applyExtend(k.d1, extend)
      await resetKit(k)
      const t = ((await k.call(k.owner, 'GET', '/meta/v1/schema')).body as any).tables.find(
        (x: any) => x.name === 'contacts',
      )
      const f = (n: string) => t.resource.filters.find((x: any) => x.name === n)
      expect(f('country__c')).toMatchObject({ indexed: true })
      expect(f('tier__c')).toMatchObject({ indexed: true })
      expect(f('renew__c')).toMatchObject({ indexed: true })
      expect(f('seats__c')).toMatchObject({ indexed: false })
    } finally {
      await k.close()
    }
  })
})
