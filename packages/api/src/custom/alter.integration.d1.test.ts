import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { D1Like } from '@vibase/storage-d1'
import { openLocalD1, type LocalD1 } from '@vibase/storage-d1/test'
import { seedDeployment, seedPrincipal } from '@vibase/storage-d1/test/seed'
import { applySchemaFile, planApply, readLiveSchema, type Refusal } from './apply.js'
import { createTableStatements } from './ddl.js'
import type { ObjectDeclaration } from './declaration.js'
import type { DropDeclarations } from './drop.js'
import type { ExtendDeclarations } from './extend.js'

// [[CORE1062]] D1 to D5, D8, D10 over a populated D1 (Miniflare, foreign keys on): a reference field drops, a `__c` table's required and default change by a rebuild in the hold order, `required_violation` refuses first,
// an interrupted rebuild resumes, and removing `unique` drops the index. A fresh database per test: a built-in's `__c` column with a foreign key cannot be dropped to reset one.
type Objects = Record<string, ObjectDeclaration>
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const AT = '2026-11-24T09:00:00.000Z'
const GONE = '2026-11-25T09:00:00.000Z'
const id = (n: number) => `0190b2c4-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`
const drop = (objects: string[] = [], fields: Record<string, string[]> = {}): DropDeclarations => ({ objects, fields })

let local: LocalD1
let d1: D1Like
beforeEach(async () => {
  local = await openLocalD1(['T'])
  d1 = local.bindings.T!
  await seedDeployment(d1, { organizationId: ORG, provider: 'clerk', externalId: 'org_x' })
  await seedPrincipal(d1, { id: USER, kind: 'user' })
})
afterEach(async () => {
  await local.dispose()
})
const all = async <T = Record<string, any>>(sqlText: string, ...binds: unknown[]) =>
  ((
    await d1
      .prepare(sqlText)
      .bind(...binds)
      .all()
  ).results ?? []) as T[]
const apply = (objects: Objects, extend: ExtendDeclarations = {}, d?: DropDeclarations) =>
  applySchemaFile(d1, objects, extend, d)
const rules = (r: Refusal[]) => r.map((x) => `${x.rule}:${x.object}${x.field ? `.${x.field}` : ''}`).sort()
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
const rows = (table: string) => all(`select * from "${table}" order by id`)
const tables = async () =>
  (
    await all<{ name: string }>(
      `select name from sqlite_master where type = 'table' and name like '%\\_\\_c%' escape '\\'`,
    )
  )
    .map((t) => t.name)
    .sort()
const columns = async (t: string) =>
  (await all<{ name: string }>(`select name from pragma_table_info(?)`, t)).map((c) => c.name)
const indexNames = async (t: string) =>
  (
    await all<{ name: string }>(`select name from sqlite_master where type = 'index' and tbl_name = ? order by name`, t)
  ).map((i) => i.name)
const eventCount = async () => (await all<{ n: number }>(`select count(*) as n from events`))[0]!.n
const fkCheck = () => all(`pragma foreign_key_check`)
const text = { kind: 'text' as const }
/** The whole custom schema (tables, columns' definitions, indexes) and the extension columns of the four built-ins, as text: a refused run leaves it as it was. */
const schema = async () =>
  JSON.stringify(
    await all(
      `select type, name, tbl_name, sql from sqlite_master where tbl_name like '%\\_\\_c%' escape '\\' or tbl_name in ('contacts', 'companies', 'deals', 'tasks') order by type, name`,
    ),
  )

describe('group 1: a reference field drops (D1)', () => {
  const parent: ObjectDeclaration = { fields: { name: text } }
  const child = (extra: ObjectDeclaration['fields'] = {}): ObjectDeclaration => ({
    fields: {
      name: text,
      parent: { kind: 'reference', target: 'parent__c' },
      company: { kind: 'reference', target: 'companies' },
      note: text,
      ...extra,
    },
  })
  const seed = async () => {
    expect((await apply({ parent__c: parent, child__c: child() })).refused).toEqual([])
    await insert('parent__c', 1, { name: 'p' })
    await insert('companies', 2, { name: 'co' })
    await insert('child__c', 3, { name: 'a', parent: id(1), company: id(2), note: 'n1' })
    await insert('child__c', 4, { name: 'b', parent: id(1), note: 'n2' })
  }
  it('a custom object drops its reference field with its index; rows and the other keys stay', async () => {
    await seed()
    const before = await rows('child__c')
    const slim = child()
    delete slim.fields.company
    const r = await apply({ parent__c: parent, child__c: slim }, {}, drop([], { child__c: ['company'] }))
    expect(r.refused).toEqual([])
    expect(r.dropped).toEqual([{ object: 'child__c', field: 'company', values: 1 }])
    expect(await columns('child__c')).not.toContain('company')
    expect(await indexNames('child__c')).not.toContain('idx_child__c_company_id')
    expect(await indexNames('child__c')).toContain('idx_child__c_parent_id')
    expect(await rows('child__c')).toEqual(before.map(({ company: _c, ...rest }) => rest))
    await expect(insert('child__c', 5, { name: 'c', parent: id(99) })).rejects.toThrow(/FOREIGN KEY/i)
    expect(await fkCheck()).toEqual([])
  })
  it('a built-in extension reference column drops with its index', async () => {
    const ext: ExtendDeclarations = {
      tasks: { co__c: { kind: 'reference', target: 'companies' }, n__c: { kind: 'integer' } },
    }
    expect((await apply({}, ext)).refused).toEqual([])
    await insert('companies', 2, { name: 'co' })
    await insert('tasks', 3, { title: 'd', co__c: id(2), n__c: 4 })
    const r = await apply({}, { tasks: { n__c: { kind: 'integer' } } }, drop([], { tasks: ['co__c'] }))
    expect(r.refused).toEqual([])
    expect(r.dropped).toEqual([{ object: 'tasks', field: 'co__c', values: 1 }])
    expect(await columns('tasks')).not.toContain('co__c')
    expect(await indexNames('tasks')).not.toContain('idx_tasks_co__c_id')
    expect((await all(`select n__c from tasks`))[0]).toEqual({ n__c: 4 })
    expect(await fkCheck()).toEqual([])
  })
  it('drop_referenced still refuses an object a declared field references, and drop_reference_field is gone', async () => {
    await seed()
    const before = await schema()
    const r = await apply({ child__c: child() }, {}, drop(['parent__c']))
    expect(rules(r.refused)).toEqual(['drop_referenced:child__c.parent'])
    expect(r.statements).toBe(0)
    expect(await schema()).toBe(before)
    const slim = child()
    delete slim.fields.parent
    // the reference field and the object it targets go in one run: the field first
    const both = await apply({ child__c: slim }, {}, drop(['parent__c'], { child__c: ['parent'] }))
    expect(both.refused).toEqual([])
    expect(await tables()).toEqual(['child__c'])
  })
})

describe('group 2: in-place changes on a leaf table (D2, D4, D10)', () => {
  const v1 = (): ObjectDeclaration => ({
    fields: {
      name: { kind: 'text', required: true },
      note: text,
      n: { kind: 'integer', default: 1 },
      on: { kind: 'boolean' },
      code: { kind: 'text', unique: true },
      kind: { kind: 'enum', values: ['a', 'b'] },
      at: { kind: 'timestamp' },
      company: { kind: 'reference', target: 'companies' },
    },
  })
  const seed = async (key = 'leaf__c') => {
    await insert('companies', 90, { name: 'co' })
    await insert(key, 1, {
      name: 'one',
      note: 'x',
      n: 5,
      on: 1,
      code: 'c1',
      kind: 'a',
      at: AT,
      company: id(90),
      additional_props: '{"k":1}',
    })
    await insert(key, 2, { name: 'two', note: 'y', code: 'c2' })
    await insert(key, 3, { name: 'gone', note: 'z', code: 'c3', deleted_at: GONE, updated_at: GONE })
  }
  const change = (
    name: string,
    mutate: (f: ObjectDeclaration['fields']) => void,
  ): [string, (o: ObjectDeclaration) => void] => [name, (o) => mutate(o.fields)]
  const cases: [string, (o: ObjectDeclaration) => void][] = [
    change('required to optional', (f) => (f.name = text)),
    change('default added', (f) => (f.note = { kind: 'text', default: 'dflt' })),
    change('default changed', (f) => (f.n = { kind: 'integer', default: 2 })),
    change('default removed', (f) => (f.n = { kind: 'integer' })),
    change('optional to required with no nulls', (f) => (f.note = { kind: 'text', required: true })),
  ]
  const normal = async (key: string) =>
    JSON.stringify(
      (
        await all<{ type: string; name: string; sql: string }>(
          `select type, name, sql from sqlite_master where tbl_name = ? and sql is not null order by type, name`,
          key,
        )
      ).map((r) => ({
        ...r,
        name: r.name.replaceAll('twin__c', 'leaf__c'),
        sql: r.sql.replaceAll('twin__c', 'leaf__c'),
      })),
    )
  it.each(cases)(
    '%s rebuilds the table in place: every row kept, the table equal to a fresh one, no event',
    async (_n, mutate) => {
      expect((await apply({ leaf__c: v1() })).refused).toEqual([])
      await seed()
      const before = await rows('leaf__c')
      const events = await eventCount()
      const next = v1()
      mutate(next)
      const r = await apply({ leaf__c: next })
      expect(r.refused).toEqual([])
      expect(r.rebuilt.map((x) => x.object)).toEqual(['leaf__c'])
      expect(r.rebuilt[0]!.rows).toBe(3)
      expect(await rows('leaf__c')).toEqual(before)
      expect(await eventCount()).toBe(events)
      expect(await tables()).toEqual(['leaf__c'])
      // equal to a table a fresh run creates from the same declaration
      expect((await apply({ leaf__c: next, twin__c: next })).refused).toEqual([])
      expect(await normal('leaf__c')).toBe(await normal('twin__c'))
      expect(await fkCheck()).toEqual([])
      // and a second run over it plans nothing
      expect((await apply({ leaf__c: next, twin__c: next })).statements).toBe(0)
    },
  )
  it('two changes on one table plan one rebuild', async () => {
    expect((await apply({ leaf__c: v1() })).refused).toEqual([])
    await seed()
    const next = v1()
    next.fields.name = text
    next.fields.n = { kind: 'integer', default: 9 }
    next.fields.note = { kind: 'text', default: 'q' }
    const plan = planApply({ leaf__c: next }, await readLiveSchema(d1))
    expect(plan.refused).toEqual([])
    expect(plan.rebuilt).toHaveLength(1)
    expect(plan.rebuilt[0]!.changes).toHaveLength(3)
    expect(plan.statements.filter((s) => /^CREATE TABLE "leaf__c__hold"/.test(s))).toHaveLength(1)
    expect((await apply({ leaf__c: next })).rebuilt).toHaveLength(1)
  })
})

describe('group 3: a referenced table rebuilds in the hold order (D4)', () => {
  const a = (name: ObjectDeclaration['fields'][string] = { kind: 'text', required: true }): ObjectDeclaration => ({
    fields: { name, parent: { kind: 'reference', target: 'a__c' }, extra: text },
  })
  const b = (note: ObjectDeclaration['fields'][string] = text): ObjectDeclaration => ({
    fields: { a: { kind: 'reference', target: 'a__c' }, note },
  })
  const extend: ExtendDeclarations = { contacts: { a__c: { kind: 'reference', target: 'a__c' } } }
  const seed = async () => {
    expect((await apply({ a__c: a(), b__c: b() }, extend)).refused).toEqual([])
    // a1 points at a3 and a3 at a2: the copy meets a1 before the row it references
    await insert('a__c', 1, { name: 'a1' })
    await insert('a__c', 2, { name: 'a2' })
    await insert('a__c', 3, { name: 'a3' })
    await d1.batch([
      d1.prepare(`update a__c set parent = ? where id = ?`).bind(id(3), id(1)),
      d1.prepare(`update a__c set parent = ? where id = ?`).bind(id(2), id(3)),
    ])
    await insert('b__c', 4, { a: id(1), note: 'n' })
    await insert('b__c', 5, { a: id(3) })
    await insert('contacts', 6, { a__c: id(2) })
  }
  const settled = async () => {
    expect(await fkCheck()).toEqual([])
    await expect(insert('b__c', 20, { a: id(99) })).rejects.toThrow(/FOREIGN KEY/i)
    await expect(insert('a__c', 21, { name: 'x', parent: id(99) })).rejects.toThrow(/FOREIGN KEY/i)
    await expect(insert('contacts', 22, { a__c: id(99) })).rejects.toThrow(/FOREIGN KEY/i)
  }
  it('rebuilds a table referenced by a custom table, a built-in extension column and itself', async () => {
    await seed()
    const before = await rows('a__c')
    const r = await apply({ a__c: a(text), b__c: b() }, extend)
    expect(r.refused).toEqual([])
    expect(r.rebuilt.map((x) => x.object)).toEqual(['a__c'])
    expect(await rows('a__c')).toEqual(before)
    expect((await rows('b__c')).map((x) => x.a)).toEqual([id(1), id(3)])
    expect((await all(`select a__c from contacts`))[0]).toEqual({ a__c: id(2) })
    await settled()
  })
  it('two rebuilds in one run', async () => {
    await seed()
    const r = await apply({ a__c: a(text), b__c: b({ kind: 'text', default: 'z' }) }, extend)
    expect(r.refused).toEqual([])
    expect(r.rebuilt.map((x) => x.object).sort()).toEqual(['a__c', 'b__c'])
    expect(await rows('b__c')).toHaveLength(2)
    await settled()
  })
  it('a rebuild with an add and a drop.fields on the same table in one run', async () => {
    await seed()
    await d1.prepare(`update a__c set extra = 'keepme' where id = ?`).bind(id(2)).run()
    const next = a(text)
    delete next.fields.extra
    next.fields.fresh = { kind: 'text', default: 'new' }
    const plan = planApply({ a__c: next, b__c: b() }, await readLiveSchema(d1), extend, drop([], { a__c: ['extra'] }))
    expect(plan.refused).toEqual([])
    // the dropped column is not in the rebuilt table, so neither its index nor its column is dropped again
    expect(plan.statements.filter((s) => /DROP COLUMN "extra"/.test(s))).toEqual([])
    expect(plan.dropped).toEqual([{ object: 'a__c', field: 'extra' }])
    const r = await apply({ a__c: next, b__c: b() }, extend, drop([], { a__c: ['extra'] }))
    expect(r.refused).toEqual([])
    expect(r.dropped).toEqual([{ object: 'a__c', field: 'extra', values: 1 }])
    expect(await columns('a__c')).toEqual(expect.arrayContaining(['fresh']))
    expect(await columns('a__c')).not.toContain('extra')
    expect((await rows('a__c')).map((x) => x.fresh)).toEqual(['new', 'new', 'new'])
    await settled()
  })
})

describe('group 4: required_violation (D3)', () => {
  const v1 = (): ObjectDeclaration => ({ fields: { name: text, note: text } })
  const seed = async () => {
    expect((await apply({ n__c: v1() })).refused).toEqual([])
    await insert('n__c', 1, { name: 'a', note: 'x' })
    await insert('n__c', 2, { name: 'b' }) // a live null
    await insert('n__c', 3, { name: 'c', deleted_at: GONE, updated_at: GONE }) // a soft-deleted null
  }
  it('nulls in live and soft-deleted rows with no default are refused with the count, and nothing runs', async () => {
    await seed()
    const before = { schema: await schema(), rows: await rows('n__c') }
    const next: ObjectDeclaration = { fields: { name: text, note: { kind: 'text', required: true }, extra: text } }
    const r = await apply({ n__c: next, other__c: { fields: { x: text } } })
    expect(rules(r.refused)).toEqual(['required_violation:n__c.note'])
    expect(r.refused[0]!.message).toMatch(/2 rows/)
    expect(r.refused[0]!.message).toMatch(/default/)
    expect(r.statements).toBe(0)
    expect(r.created).toEqual([])
    expect(r.rebuilt).toEqual([])
    expect(await schema()).toBe(before.schema)
    expect(await rows('n__c')).toEqual(before.rows)
  })
  it('the same nulls with a default: the plan states the fill and the copy fills them', async () => {
    await seed()
    const next: ObjectDeclaration = { fields: { name: text, note: { kind: 'text', required: true, default: 'none' } } }
    const r = await apply({ n__c: next })
    expect(r.refused).toEqual([])
    expect(r.rebuilt).toHaveLength(1)
    expect(r.rebuilt[0]!.fills).toEqual([{ field: 'note', rows: 2, default: "'none'" }])
    expect((await rows('n__c')).map((x) => x.note)).toEqual(['x', 'none', 'none'])
  })
  it('the refusal says "1 row holds" at a count of one', async () => {
    expect((await apply({ n__c: v1() })).refused).toEqual([])
    await insert('n__c', 1, { name: 'a' })
    const r = await apply({ n__c: { fields: { name: text, note: { kind: 'text', required: true } } } })
    expect(r.refused[0]!.message).toMatch(/1 row holds no value/)
  })
  it('an empty table and a table with no nulls plan the rebuild with no refusal', async () => {
    expect((await apply({ n__c: v1() })).refused).toEqual([])
    const tight: ObjectDeclaration = { fields: { name: text, note: { kind: 'text', required: true } } }
    const empty = await apply({ n__c: tight })
    expect(empty.refused).toEqual([])
    expect(empty.rebuilt[0]).toMatchObject({ object: 'n__c', rows: 0 })
    await apply({ n__c: v1() })
    await insert('n__c', 1, { name: 'a', note: 'x' })
    const full = await apply({ n__c: tight })
    expect(full.refused).toEqual([])
    expect(full.rebuilt[0]).toMatchObject({ rows: 1, fills: [] })
  })
})

describe('group 5: an interrupted rebuild resumes (D5)', () => {
  const v1: ObjectDeclaration = { fields: { name: { kind: 'text', required: true }, note: text } }
  const v2: ObjectDeclaration = { fields: { name: text, note: text } }
  const states: [string, (full: unknown[]) => Promise<void>][] = [
    ['hold only', async () => {}],
    [
      'hold and an empty table',
      async () => void (await d1.batch(createTableStatements('r__c', v2).map((s) => d1.prepare(s)))),
    ],
    [
      'hold and a partial table',
      async (full) => {
        await d1.batch(createTableStatements('r__c', v2).map((s) => d1.prepare(s)))
        await insert('r__c', 1, { name: 'one', note: String((full[0] as any).note) })
      },
    ],
    [
      'hold and a full table',
      async () => {
        await d1.batch(createTableStatements('r__c', v2).map((s) => d1.prepare(s)))
        await d1.prepare(`insert into r__c select * from r__c__hold`).run()
      },
    ],
    ['hold and the old full table', async () => {}],
  ]
  it.each(states)('%s: ends with every row once and no hold', async (name, build) => {
    expect((await apply({ r__c: v1 })).refused).toEqual([])
    await insert('r__c', 1, { name: 'one', note: 'x' })
    await insert('r__c', 2, { name: 'two', note: 'y' })
    await insert('r__c', 3, { name: 'three', note: 'z', deleted_at: GONE, updated_at: GONE })
    const full = await rows('r__c')
    await d1.prepare(`create table r__c__hold as select * from r__c`).run()
    if (name !== 'hold and the old full table') await d1.prepare(`drop table r__c`).run()
    await build(full)
    const plan = planApply({ r__c: v2 }, await readLiveSchema(d1))
    expect(plan.resumed).toEqual(['r__c'])
    const r = await apply({ r__c: v2 })
    expect(r.refused).toEqual([])
    expect(r.resumed).toEqual(['r__c'])
    expect(await tables()).toEqual(['r__c'])
    expect(await rows('r__c')).toEqual(full)
    // the table has the new declaration (name optional)
    expect(
      (await all<{ notnull: number }>(`select "notnull" from pragma_table_info('r__c') where name = 'name'`))[0]!
        .notnull,
    ).toBe(0)
    expect((await apply({ r__c: v2 })).statements).toBe(0)
  })
  it('a hold of an object the file does not declare is refused and kept', async () => {
    expect((await apply({ r__c: v1 })).refused).toEqual([])
    await insert('r__c', 1, { name: 'one' })
    await d1.batch([d1.prepare(`create table r__c__hold as select * from r__c`), d1.prepare(`drop table r__c`)])
    const r = await apply({ q__c: v2 })
    expect(rules(r.refused)).toEqual(['interrupted_rebuild:r__c'])
    expect(await tables()).toEqual(['r__c__hold'])
    expect(await rows('r__c__hold')).toHaveLength(1)
  })
})

describe('group 6: kept refusals (D6)', () => {
  it('kind_changed and target_changed stay for a custom field, and a built-in extension column keeps its refusals', async () => {
    const o = (f: ObjectDeclaration['fields']): Objects => ({ k__c: { fields: f } })
    expect((await apply(o({ f: text, r: { kind: 'reference', target: 'companies' } }))).refused).toEqual([])
    const before = await schema()
    const r = await apply(o({ f: { kind: 'integer' }, r: { kind: 'reference', target: 'deals' } }))
    expect(rules(r.refused)).toEqual(['kind_changed:k__c.f', 'target_changed:k__c.r'])
    expect(r.rebuilt).toEqual([])
    expect(await schema()).toBe(before)
    const kept = { k__c: { fields: { f: text, r: { kind: 'reference' as const, target: 'companies' } } } }
    const ext = (f: ExtendDeclarations['contacts']): ExtendDeclarations => ({ contacts: f })
    expect(
      (
        await apply(
          kept,
          ext({
            n__c: { kind: 'integer', default: 1 },
            req__c: { kind: 'text', required: true, default: 'x' },
            s__c: { kind: 'text', default: 'x' },
          }),
        )
      ).refused,
    ).toEqual([])
    const snap = await schema()
    const e = await apply(
      kept,
      ext({
        n__c: { kind: 'integer', default: 2 },
        req__c: { kind: 'text', default: 'x' },
        s__c: { kind: 'text', default: 'x', required: true },
      }),
    )
    expect(rules(e.refused)).toEqual([
      'default_changed:contacts.n__c',
      'optional_to_required:contacts.s__c',
      'required_to_optional:contacts.req__c',
    ])
    expect(e.rebuilt).toEqual([])
    expect(e.statements).toBe(0)
    expect(await schema()).toBe(snap)
  })
})

describe('group 7: removing unique drops the index, with no rebuild (D8)', () => {
  it('on a custom field', async () => {
    const o = (unique: boolean): Objects => ({
      u__c: { fields: { code: unique ? { kind: 'text', unique: true } : text } },
    })
    expect((await apply(o(true))).refused).toEqual([])
    await insert('u__c', 1, { code: 'A' })
    const plan = planApply(o(false), await readLiveSchema(d1))
    expect(plan.refused).toEqual([])
    expect(plan.rebuilt).toEqual([])
    expect(plan.statements).toEqual([`DROP INDEX IF EXISTS "idx_u__c_code_unique"`])
    expect((await apply(o(false))).refused).toEqual([])
    expect(await indexNames('u__c')).not.toContain('idx_u__c_code_unique')
    await insert('u__c', 2, { code: 'A' })
    expect(await rows('u__c')).toHaveLength(2)
  })
  it('on a built-in extension column', async () => {
    const e = (unique: boolean): ExtendDeclarations => ({
      contacts: { code__c: unique ? { kind: 'text', unique: true } : text },
    })
    expect((await apply({}, e(true))).refused).toEqual([])
    await insert('contacts', 1, { code__c: 'A' })
    const plan = planApply({}, await readLiveSchema(d1), e(false))
    expect(plan.rebuilt).toEqual([])
    expect(plan.statements).toEqual([`DROP INDEX IF EXISTS "idx_contacts_code__c_unique"`])
    expect((await apply({}, e(false))).refused).toEqual([])
    expect(await indexNames('contacts')).not.toContain('idx_contacts_code__c_unique')
    await insert('contacts', 2, { code__c: 'A' })
  })
})
