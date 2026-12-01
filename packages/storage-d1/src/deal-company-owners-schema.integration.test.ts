import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { openLocalD1, type LocalD1 } from './test/index.js'
import { seedDeployment, seedPrincipal } from './test/seed.js'

// [[CORE773]] D1, D5 ([[CORE775]]): a deal's main company and the owners of contacts and companies, in genesis: the columns, the keys and indexes,
// and what the database refuses. The raw inserts are the permitted exception ([[CORE130]] D21a): no operation can reach what the database refuses.
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const AT = '2026-10-22T09:00:00.000Z'
const id = (n: number) => `0190b2c4-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`
const PIPELINE = id(10)
const STAGE = id(20)
const COMPANY = id(30)
const UNKNOWN = id(99)

let local: LocalD1
let d1: D1Like
beforeAll(async () => {
  local = await openLocalD1(['D1'])
  d1 = local.bindings.D1!
  await seedDeployment(d1, { organizationId: ORG, provider: 'clerk', externalId: 'org_x' })
  await seedPrincipal(d1, { id: USER, kind: 'user' })
  await must('pipelines', { id: PIPELINE, name: 'Sales', ...base })
  await must('pipeline_stages', {
    id: STAGE,
    pipeline_id: PIPELINE,
    name: 'Open',
    kind: 'open',
    position: 10,
    ...base,
  })
  await must('companies', { id: COMPANY, name: 'Acme', ...base })
})
afterAll(async () => {
  await local.dispose()
})

const base = { organization_id: ORG, created_by: USER, created_at: AT, updated_at: AT }
const insert = (table: string, row: Record<string, unknown>) => {
  const cols = Object.keys(row)
  return d1
    .batch([
      d1
        .prepare(
          `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
        )
        .bind(...Object.values(row)),
    ])
    .then(
      () => null,
      (e: Error) => e.message,
    )
}
async function must(table: string, row: Record<string, unknown>) {
  const err = await insert(table, row)
  if (err !== null) throw new Error(`${table}: ${err}`)
}
const rows = async <T>(sql: string) => ((await d1.prepare(sql).all()).results ?? []) as T[]
const columnOf = async (table: string, column: string) =>
  (
    await rows<{ name: string; type: string; notnull: number; dflt_value: unknown }>(`pragma table_info('${table}')`)
  ).find((c) => c.name === column)
/** Every foreign key of `table` whose columns include `column`, as `from -> table(to)` lists. */
async function keysOn(table: string, column: string) {
  const all = await rows<{ id: number; seq: number; table: string; from: string; to: string }>(
    `pragma foreign_key_list('${table}')`,
  )
  return [...new Set(all.filter((k) => k.from === column).map((k) => k.id))].map((fk) => {
    const parts = all.filter((k) => k.id === fk).sort((a, b) => a.seq - b.seq)
    return `(${parts.map((p) => p.from).join(', ')}) -> ${parts[0]!.table}(${parts.map((p) => p.to).join(', ')})`
  })
}
const indexColumns = async (index: string) =>
  (await rows<{ name: string }>(`pragma index_info('${index}')`)).map((r) => r.name)

describe('the genesis shape of a deal main company and record owners (CORE773 D1, D5)', () => {
  it.each([
    ['deals', 'company_id'],
    ['contacts', 'owner_id'],
    ['companies', 'owner_id'],
  ])('%s.%s is a nullable TEXT column without a default', async (table, column) => {
    expect(await columnOf(table, column)).toMatchObject({ type: 'TEXT', notnull: 0, dflt_value: null })
  })

  it('deals.company_id has the composite key in the form of contacts_company_fk, and no other', async () => {
    expect(await keysOn('deals', 'company_id')).toEqual([
      '(organization_id, company_id) -> companies(organization_id, id)',
    ])
    const [deals] = await rows<{ sql: string }>("select sql from sqlite_master where name = 'deals'")
    expect(deals!.sql).toContain(
      'CONSTRAINT deals_company_fk FOREIGN KEY (organization_id, company_id) REFERENCES companies (organization_id, id)',
    )
  })

  it.each(['contacts', 'companies'])('%s.owner_id references principals(id), and no other key', async (table) => {
    expect(await keysOn(table, 'owner_id')).toEqual(['(owner_id) -> principals(id)'])
  })

  it.each([
    ['idx_deals_organization_id_company_id', 'deals', ['organization_id', 'company_id']],
    ['idx_contacts_organization_id_owner_id', 'contacts', ['organization_id', 'owner_id']],
    ['idx_companies_organization_id_owner_id', 'companies', ['organization_id', 'owner_id']],
  ])('%s is on %s', async (index, table, columns) => {
    expect(await indexColumns(index)).toEqual(columns)
    const [found] = await rows<{ tbl_name: string }>(`select tbl_name from sqlite_master where name = '${index}'`)
    expect(found?.tbl_name).toBe(table)
  })
})

// SQLite's refusal names no constraint (773.28): the same row inserts with a seeded value and is refused with an unknown one; the pragma cases above
// show that key is the column's only one.
describe('what the keys refuse (CORE773 D1, D5)', () => {
  const deal = (n: number, company_id: string) => ({
    id: id(n),
    name: 'Deal',
    pipeline_id: PIPELINE,
    stage_id: STAGE,
    company_id,
    ...base,
  })

  // A D1 database holds one organisation (the deployment singleton), so "a company of no row" is the whole unknown case; the pragma above shows the key is composite.
  it('deals_company_fk: a company of no row is refused', async () => {
    expect(await insert('deals', deal(40, COMPANY))).toBeNull()
    expect(await insert('deals', deal(41, UNKNOWN))).toMatch(/FOREIGN KEY constraint failed/)
  })

  it('contacts.owner_id: an unknown principal is refused', async () => {
    expect(await insert('contacts', { id: id(50), owner_id: USER, ...base })).toBeNull()
    expect(await insert('contacts', { id: id(51), owner_id: UNKNOWN, ...base })).toMatch(
      /FOREIGN KEY constraint failed/,
    )
  })

  it('companies.owner_id: an unknown principal is refused', async () => {
    expect(await insert('companies', { id: id(60), name: 'Owned', owner_id: USER, ...base })).toBeNull()
    expect(await insert('companies', { id: id(61), name: 'Bad', owner_id: UNKNOWN, ...base })).toMatch(
      /FOREIGN KEY constraint failed/,
    )
  })
})
