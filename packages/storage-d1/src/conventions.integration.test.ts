import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  CONVENTION_EXEMPTIONS,
  CRM_REFERENCE_TABLES,
  checkConventions,
  checkOrder,
  openLocalD1,
  readCatalogue,
  type LocalD1,
} from './test/index.js'

// [[CORE679]] D1: the schema conventions (C1-C8) hold over the live catalogue of the CRM database after the migrations ran. The
// checker is proven rule by rule in `test/conventions.test.ts`; this test is what keeps the schema one design, for every
// later migration ([[CORE680]]'s renames among them). The control database joins in [[CORE683]] D9.
let local: LocalD1
beforeAll(async () => {
  local = await openLocalD1(['CRM', 'CONTROL'], { control: ['CONTROL'] })
})
afterAll(() => local.dispose())

describe('the CRM database follows the schema conventions', () => {
  it('has no problem under C1-C8, with every exemption naming a live column', async () => {
    const problems = checkConventions(await readCatalogue(local.bindings.CRM!), CONVENTION_EXEMPTIONS, 'crm')
    expect(problems.map((p) => `${p.rule} ${p.object}: ${p.message}`)).toEqual([])
  })

  it('has no problem under C1-C8 in the control database (the auth_* block is outside, D3), with every exemption naming a live column', async () => {
    const problems = checkConventions(await readCatalogue(local.bindings.CONTROL!), CONVENTION_EXEMPTIONS, 'control')
    expect(problems.map((p) => `${p.rule} ${p.object}: ${p.message}`)).toEqual([])
  })
})

// [[CORE796]] D27, [[CORE820]] (C11 column_order, C12 table_order): both genesis files list the key first and the bookkeeping last, constraints as checks, foreign keys, uniques,
// and create each table after what it references, with its indexes, triggers and search table directly after it. The rules are proven in `test/conventions.test.ts`.
describe('both databases hold one column order and one table order (C11, C12)', () => {
  it('the CRM database has no column_order or table_order problem', async () => {
    const problems = checkOrder(await readCatalogue(local.bindings.CRM!), 'crm')
    expect(problems.map((p) => `${p.rule} ${p.object}: ${p.message}`)).toEqual([])
  })
  it('the control database has no column_order or table_order problem (the auth_* block is outside)', async () => {
    const problems = checkOrder(await readCatalogue(local.bindings.CONTROL!), 'control')
    expect(problems.map((p) => `${p.rule} ${p.object}: ${p.message}`)).toEqual([])
  })
})

// [[CORE803]] D9, 803.4: the control database keeps `organization_id` in its one marker table only, and no key or index names it.
describe('the control database names no organisation outside its marker ([[CORE803]] D9)', () => {
  it('only control_deployment has an organization_id column; no index, key or index name mentions it', async () => {
    const tables = (await readCatalogue(local.bindings.CONTROL!)).tables.filter(
      (t) => !/^(_cf_|sqlite_)/.test(t.name) && t.name !== 'd1_migrations',
    )
    expect(
      tables.filter((t) => t.columns.some((c) => c.name === 'organization_id')).map((t) => t.name),
      'tables with the column',
    ).toEqual(['control_deployment'])
    const named = tables.flatMap((t) => [
      ...t.indexes.filter((ix) => ix.columns.includes('organization_id')).map((ix) => `${t.name} index ${ix.name}`),
      ...t.indexes.filter((ix) => ix.name.includes('organization')).map((ix) => `${t.name} index name ${ix.name}`),
      ...t.foreignKeys
        .filter((f) => f.from === 'organization_id' || f.to === 'organization_id')
        .map((f) => `${t.name} key ${f.from}->${f.table}.${f.to}`),
    ])
    expect(named).toEqual([])
  })
})

// [[CORE721]] D13, [[CORE773]] D11: the CRM reference tables are the one class of table with no attribution columns. The list is the one `clearD1` reads.
describe('the CRM reference tables ([[CORE773]] D11)', () => {
  const crmTables = async () =>
    (await readCatalogue(local.bindings.CRM!)).tables.filter(
      (t) =>
        !/^(_cf_|sqlite_)/.test(t.name) &&
        t.name !== 'd1_migrations' &&
        t.name !== 'search_keys' &&
        !/^(companies|contacts|deals|notes|tasks)_search(_|$)/.test(t.name),
    )

  it('only deployment has an organization_id column ([[CORE799]] D1)', async () => {
    const withColumn = (await crmTables())
      .filter((t) => t.columns.some((c) => c.name === 'organization_id'))
      .map((t) => t.name)
    expect(withColumn).toEqual(['deployment'])
  })

  it('each listed table is one TEXT key column, STRICT, with no key of its own, and holds rows', async () => {
    const tables = await crmTables()
    for (const name of CRM_REFERENCE_TABLES) {
      const t = tables.find((x) => x.name === name)
      expect(t, name).toBeDefined()
      expect(
        t!.columns.map((c) => [c.type, Boolean(c.notnull)]),
        name,
      ).toEqual([['TEXT', true]])
      expect(t!.foreignKeys, name).toEqual([])
      expect(t!.sql, name).toMatch(/TEXT PRIMARY KEY NOT NULL\n\) STRICT$/)
      const rows = await local.bindings.CRM!.prepare(`SELECT count(*) AS n FROM ${name}`).all()
      expect((rows.results as { n: number }[])[0]!.n, name).toBeGreaterThan(0)
    }
  })
  it('names the five tables', () => {
    expect([...CRM_REFERENCE_TABLES].sort()).toEqual([
      'channels',
      'connection_providers',
      'identity_kinds',
      'interaction_kinds',
      'message_kinds',
    ])
  })
})
