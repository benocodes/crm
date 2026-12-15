import { afterEach, describe, expect, it } from 'vitest'
import type { D1Like } from '@vibase/storage-d1'
import { openLocalD1, type LocalD1 } from '@vibase/storage-d1/test'
import { seedDeployment, seedPrincipal } from '@vibase/storage-d1/test/seed'
import { applySchemaFile, planApply, readLiveSchema } from './apply.js'
import { createTableStatements } from './ddl.js'
import type { FieldDeclaration, ObjectDeclaration } from './declaration.js'
import type { ExtendDeclarations } from './extend.js'

// [[CORE947]] D2, D4, D5: `indexed` over a real, migrated D1 holding rows: the DDL a fresh table gets, the index apply adds, and the index it drops when the flag goes. A fresh database per test.
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const AT = '2026-11-24T09:00:00.000Z'
const id = (n: number) => `0190b2c4-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`

let local: LocalD1 | undefined
let d1: D1Like
const fresh = async () => {
  local = await openLocalD1(['T'])
  d1 = local.bindings.T!
  await seedDeployment(d1, { organizationId: ORG, provider: 'clerk', externalId: 'org_x' })
  await seedPrincipal(d1, { id: USER, kind: 'user' })
}
afterEach(async () => {
  await local?.dispose()
  local = undefined
})
const all = async <T = Record<string, any>>(sqlText: string, ...binds: unknown[]) =>
  ((
    await d1
      .prepare(sqlText)
      .bind(...binds)
      .all()
  ).results ?? []) as T[]
/** Every explicit index of a table, name to SQL. */
const indexes = async (table: string) =>
  Object.fromEntries(
    (
      await all<{ name: string; sql: string }>(
        `select name, sql from sqlite_master where type = 'index' and tbl_name = ? and sql is not null order by name`,
        table,
      )
    ).map((i) => [i.name, i.sql]),
  )
const names = async (table: string) => Object.keys(await indexes(table))
const insert = (table: string, n: number, over: Record<string, unknown> = {}) => {
  const r = { id: id(n), created_by: USER, created_at: AT, updated_at: AT, ...over }
  const cols = Object.keys(r)
  return d1
    .prepare(
      `insert into "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) values (${cols.map(() => '?').join(', ')})`,
    )
    .bind(...Object.values(r))
    .run()
}
const rows = (table: string, col: string) => all(`select id, "${col}" as v from "${table}" order by id`)

const obj = (fields: Record<string, FieldDeclaration>): Record<string, ObjectDeclaration> => ({ places__c: { fields } })
const contacts = (fields: Record<string, FieldDeclaration>): ExtendDeclarations => ({ contacts: fields })

describe('group 3: a fresh define table (D2)', () => {
  it('has exactly one (field, id) index per indexed field, non-unique, non-partial, beside the _unique one, and none second on a reference', async () => {
    await fresh()
    const objects = obj({
      city: { kind: 'text', indexed: true },
      company: { kind: 'reference', target: 'companies', indexed: true },
      code: { kind: 'text', unique: true, indexed: true },
      plain: { kind: 'text' },
    })
    const r = await applySchemaFile(d1, objects)
    expect(r.refused).toEqual([])
    const ix = await indexes('places__c')
    expect(Object.keys(ix).sort()).toEqual([
      'idx_places__c_city_id',
      'idx_places__c_code_id',
      'idx_places__c_code_unique',
      'idx_places__c_company_id',
    ])
    for (const f of ['city', 'code', 'company'])
      expect(ix[`idx_places__c_${f}_id`]).toBe(`CREATE INDEX "idx_places__c_${f}_id" ON "places__c" ("${f}", "id")`)
    expect(ix.idx_places__c_code_unique).toMatch(/^CREATE UNIQUE INDEX/)
    expect(createTableStatements('places__c', objects.places__c!).length).toBe(1 + 4)
  })
})

describe('group 4: apply adds (D4)', () => {
  it('a flag added to an existing define field, an existing __c field and a new indexed field are planned on index: and built in the same batch over rows', async () => {
    await fresh()
    await applySchemaFile(d1, obj({ city: { kind: 'text' } }), contacts({ country__c: { kind: 'text' } }))
    await insert('places__c', 1, { city: 'Oslo' })
    await insert('contacts', 2, { country__c: 'NO' })
    const objects = obj({ city: { kind: 'text', indexed: true }, tier: { kind: 'enum', values: ['a'], indexed: true } })
    const extend = contacts({ country__c: { kind: 'text', indexed: true } })
    const plan = planApply(objects, await readLiveSchema(d1), extend)
    expect(plan.indexed.map((i) => i.index).sort()).toEqual([
      'idx_contacts_country__c_id',
      'idx_places__c_city_id',
      'idx_places__c_tier_id',
    ])
    expect(plan.unindexed).toEqual([])
    const r = await applySchemaFile(d1, objects, extend)
    expect(r.refused).toEqual([])
    expect(r.indexed.length).toBe(3)
    expect(await names('contacts')).toContain('idx_contacts_country__c_id')
    expect(await names('places__c')).toEqual(['idx_places__c_city_id', 'idx_places__c_tier_id'])
    expect(await rows('places__c', 'city')).toEqual([{ id: id(1), v: 'Oslo' }])
    expect(await rows('contacts', 'country__c')).toEqual([{ id: id(2), v: 'NO' }])
    const again = await applySchemaFile(d1, objects, extend)
    expect(again.statements).toBe(0)
    expect(planApply(objects, await readLiveSchema(d1), extend).statements).toEqual([])
  })
})

describe('group 5: apply drops (D5)', () => {
  const core = async () => {
    const out: Record<string, string[]> = {}
    for (const t of ['contacts', 'companies', 'deals', 'tasks']) out[t] = await names(t)
    return out
  }
  it('a text __c field on a built-in and a define field lose their index: dropped after the creates, reported, column and values kept', async () => {
    await fresh()
    const before = obj({ city: { kind: 'text', indexed: true } })
    const beforeExt = contacts({ country__c: { kind: 'text', indexed: true } })
    await applySchemaFile(d1, before, beforeExt)
    await insert('places__c', 1, { city: 'Oslo' })
    await insert('contacts', 2, { country__c: 'NO' })
    const coreBefore = await core()
    const objects = obj({ city: { kind: 'text' }, other: { kind: 'text', indexed: true } })
    const extend = contacts({ country__c: { kind: 'text' } })
    const plan = planApply(objects, await readLiveSchema(d1), extend)
    expect(plan.unindexed.map((u) => u.index).sort()).toEqual(['idx_contacts_country__c_id', 'idx_places__c_city_id'])
    const firstDrop = plan.statements.findIndex((s) => s.startsWith('DROP INDEX'))
    expect(firstDrop).toBeGreaterThan(plan.statements.findIndex((s) => s.startsWith('CREATE INDEX')))
    expect(plan.statements.slice(firstDrop).every((s) => /^DROP INDEX IF EXISTS "/.test(s))).toBe(true)
    const r = await applySchemaFile(d1, objects, extend)
    expect(r.unindexed.length).toBe(2)
    expect(await names('places__c')).toEqual(['idx_places__c_other_id'])
    expect(await rows('places__c', 'city')).toEqual([{ id: id(1), v: 'Oslo' }])
    expect(await rows('contacts', 'country__c')).toEqual([{ id: id(2), v: 'NO' }])
    const coreAfter = await core()
    expect(coreAfter.contacts).toEqual(coreBefore.contacts.filter((n) => n !== 'idx_contacts_country__c_id'))
    for (const t of ['companies', 'deals', 'tasks']) expect(coreAfter[t]).toEqual(coreBefore[t])
    expect((await applySchemaFile(d1, objects, extend)).statements).toBe(0)
  })
  it('a never-indexed field plans no drop (the empty state), and a repeat redeploy plans none', async () => {
    await fresh()
    const objects = obj({ city: { kind: 'text' } })
    const extend = contacts({ country__c: { kind: 'text' } })
    await applySchemaFile(d1, objects, extend)
    const plan = planApply(objects, await readLiveSchema(d1), extend)
    expect(plan.unindexed).toEqual([])
    expect(plan.statements).toEqual([])
  })
  it('a reference that loses the flag keeps its index; a unique field loses only the _id one; an undeclared field is refused and keeps its indexes until a drop names it', async () => {
    await fresh()
    await applySchemaFile(
      d1,
      obj({
        company: { kind: 'reference', target: 'companies', indexed: true },
        code: { kind: 'text', unique: true, indexed: true },
        gone: { kind: 'text', indexed: true },
      }),
      contacts({ gone__c: { kind: 'text', indexed: true } }),
    )
    const objects = obj({
      company: { kind: 'reference', target: 'companies' },
      code: { kind: 'text', unique: true },
    })
    const extend = contacts({})
    const plan = planApply(objects, await readLiveSchema(d1), extend)
    expect(plan.unindexed).toEqual([{ object: 'places__c', index: 'idx_places__c_code_id' }])
    // [[CORE1042]] D2: the two undeclared fields are removals without a drop: refused, nothing runs, every index stays
    expect(plan.refused.map((r) => `${r.rule}:${r.object}.${r.field}`).sort()).toEqual([
      'removed_without_drop:contacts.gone__c',
      'removed_without_drop:places__c.gone',
    ])
    expect((await applySchemaFile(d1, objects, extend)).statements).toBe(0)
    expect((await names('places__c')).sort()).toEqual([
      'idx_places__c_code_id',
      'idx_places__c_code_unique',
      'idx_places__c_company_id',
      'idx_places__c_gone_id',
    ])
    // named under drop, the field leaves with its index and the unindex of the kept field runs in the same batch
    const drop = { objects: [], fields: { places__c: ['gone'], contacts: ['gone__c'] } }
    expect((await applySchemaFile(d1, objects, extend, drop)).refused).toEqual([])
    expect((await names('places__c')).sort()).toEqual(['idx_places__c_code_unique', 'idx_places__c_company_id'])
    expect(await names('contacts')).not.toContain('idx_contacts_gone__c_id')
  })
  it('a core index on a built-in is never dropped, even when it looks like a field index by name', async () => {
    await fresh()
    const coreBefore = await core()
    // `contacts` has indexes named idx_contacts_* of its own; a declared never-indexed field must not take any with it.
    const plan = planApply({}, await readLiveSchema(d1), contacts({ note__c: { kind: 'text' } }))
    expect(plan.unindexed).toEqual([])
    await applySchemaFile(d1, {}, contacts({ note__c: { kind: 'text' } }))
    expect(await core()).toEqual({ ...coreBefore, contacts: coreBefore.contacts })
  })
})
