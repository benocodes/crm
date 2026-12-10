// [[CORE947]] D5, D9, group 7: the plan lines of `redeploy --schema` for indexed fields: `index:` names a flag-added index, `unindex:` the dropped ones (`none` when empty), and the remote plan over a reader of a live schema that has the index carries the drop.
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { applySchemaFile } from '../../../api/src/custom/apply.js'
import type { ExtendDeclarations } from '../../../api/src/custom/extend.js'
import type { ObjectDeclaration } from '../../../api/src/custom/declaration.js'
import { planLines, planRemote } from './schema-file.js'
import { sqliteD1 } from './schema-file-kit.js'

const objects = (indexed: boolean): Record<string, ObjectDeclaration> => ({
  places__c: { fields: { city: { kind: 'text', ...(indexed ? { indexed: true } : {}) } } },
})
const extend = (indexed: boolean): ExtendDeclarations => ({
  contacts: { country__c: { kind: 'text', ...(indexed ? { indexed: true } : {}) } },
})
const world = () => {
  const db = new DatabaseSync(':memory:')
  db.exec('create table principals (id text primary key) strict')
  for (const t of ['contacts', 'companies', 'deals', 'tasks'])
    db.exec(`create table ${t} (id text primary key, deleted_at text) strict`)
  return { db, d1: sqliteD1(db), read: (sql: string) => db.prepare(sql).all() as unknown[] }
}
const line = (lines: string[], name: string) => lines.find((l) => l.startsWith(`  ${name}:`))

describe('the plan lines (D5, D9)', () => {
  it('a flag added to an existing field is named on index: and unindex: reads none', async () => {
    const w = world()
    await applySchemaFile(w.d1, objects(false), extend(false))
    const lines = planLines(await planRemote(objects(true), extend(true), w.read))
    expect(line(lines, 'index')).toBe('  index: idx_places__c_city_id, idx_contacts_country__c_id')
    expect(line(lines, 'unindex')).toBe('  unindex: none')
  })
  it('a removed flag is named on unindex: after index:, with the DROP statements, over a live schema that has the index', async () => {
    const w = world()
    await applySchemaFile(w.d1, objects(true), extend(true))
    const remote = await planRemote(objects(false), extend(false), w.read)
    expect(remote.plan.unindexed.map((u) => u.index).sort()).toEqual([
      'idx_contacts_country__c_id',
      'idx_places__c_city_id',
    ])
    const lines = planLines(remote)
    expect(line(lines, 'unindex')).toBe('  unindex: idx_places__c_city_id, idx_contacts_country__c_id')
    expect(lines.findIndex((l) => l.startsWith('  unindex:'))).toBe(
      lines.findIndex((l) => l.startsWith('  index:')) + 1,
    )
    expect(lines.filter((l) => l.startsWith('  sql: DROP INDEX IF EXISTS')).length).toBe(2)
  })
  it('an unchanged file prints unindex: none and plans no statement', async () => {
    const w = world()
    await applySchemaFile(w.d1, objects(true), extend(true))
    const remote = await planRemote(objects(true), extend(true), w.read)
    expect(remote.plan.statements).toEqual([])
    expect(line(planLines(remote), 'unindex')).toBe('  unindex: none')
  })
})
