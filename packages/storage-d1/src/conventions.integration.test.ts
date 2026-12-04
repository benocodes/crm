import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  CONTROL_MIGRATIONS_DIR,
  CONVENTION_EXEMPTIONS,
  CRM_REFERENCE_TABLES,
  MIGRATIONS_DIR,
  buildMigrationPrefix,
  checkConventions,
  checkOrder,
  exemptionsAt,
  openLocalD1,
  readCatalogue,
  splitStatements,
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
// [[CORE135]] D21: they bind the genesis catalogue only (a migration appends columns and objects at the end), so they run on databases built from
// `0001_genesis.sql` alone; every other check here runs on the fully migrated databases.
describe('both genesis catalogues hold one column order and one table order (C11, C12)', () => {
  let genesis: LocalD1
  beforeAll(async () => {
    genesis = await openLocalD1(['CRM', 'CONTROL'], { migrate: false })
    await buildMigrationPrefix(genesis.bindings.CRM!, MIGRATIONS_DIR, '0001_genesis.sql')
    await buildMigrationPrefix(genesis.bindings.CONTROL!, CONTROL_MIGRATIONS_DIR, '0001_genesis.sql')
  })
  afterAll(() => genesis.dispose())

  const applied = async (name: 'CRM' | 'CONTROL') =>
    (
      (await genesis.bindings[name]!.prepare('SELECT name FROM d1_migrations ORDER BY name').all()).results as {
        name: string
      }[]
    ).map((r) => r.name)
  const order = async (name: 'CRM' | 'CONTROL') =>
    checkOrder(await readCatalogue(genesis.bindings[name]!), name === 'CRM' ? 'crm' : 'control').map(
      (p) => `${p.rule} ${p.object}: ${p.message}`,
    )

  it('the databases the order rules read hold genesis alone', async () => {
    expect(await applied('CRM')).toEqual(['0001_genesis.sql'])
    expect(await applied('CONTROL')).toEqual(['0001_genesis.sql'])
  })
  it('the CRM genesis has no column_order or table_order problem', async () => {
    expect(await order('CRM')).toEqual([])
  })
  it('the control genesis has no column_order or table_order problem (the auth_* block is outside)', async () => {
    expect(await order('CONTROL')).toEqual([])
  })
})

// [[CORE135]] D21: what a later step breaks and what it must keep, shown with the test-only fixture step of the upgrade harness.
describe('a step after genesis answers to every rule but C11 and C12', () => {
  let stepped: LocalD1
  beforeAll(async () => {
    stepped = await openLocalD1(['CRM'], { migrate: false })
    const d1 = stepped.bindings.CRM!
    await buildMigrationPrefix(d1, MIGRATIONS_DIR, '0001_genesis.sql')
    const step = readFileSync(fileURLToPath(new URL('./test/fixtures/upgrade-step.sql', import.meta.url)), 'utf8')
    await d1.batch(splitStatements(step).map((s) => d1.prepare(s)))
  })
  afterAll(() => stepped.dispose())

  it('the order rules report the appended columns', async () => {
    const problems = checkOrder(await readCatalogue(stepped.bindings.CRM!), 'crm')
    expect(problems.map((p) => `${p.rule} ${p.object}`)).toContain('column_order interactions')
    expect(
      [...new Set(problems.map((p) => p.rule))].filter((r) => r !== 'column_order' && r !== 'table_order'),
    ).toEqual([])
  })
  it('the other rules find nothing', async () => {
    const catalogue = await readCatalogue(stepped.bindings.CRM!)
    const problems = checkConventions(catalogue, exemptionsAt(catalogue), 'crm')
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
  it('names the seven tables', () => {
    expect([...CRM_REFERENCE_TABLES].sort()).toEqual([
      'association_relations',
      'channels',
      'connection_providers',
      'identity_kinds',
      'interaction_kinds',
      'message_categories',
      'message_kinds',
    ])
  })
})
