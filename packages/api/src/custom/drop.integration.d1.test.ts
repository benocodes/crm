import { afterEach, describe, expect, it } from 'vitest'
import { createVibaseRegistry } from '../operations.js'
import { openActionKit, type ActionKit, type Actor } from '../test/action-kit.js'
import { applySchemaFile, planApply, readLiveSchema, type Refusal } from './apply.js'
import type { ObjectDeclaration } from './declaration.js'
import type { DropDeclarations } from './drop.js'
import type { ExtendDeclarations } from './extend.js'
import { defineCustomObject } from './resource.js'

// [[CORE1042]] D2 to D9 over a populated D1 (Miniflare, foreign keys on): removal needs a drop, a drop deletes with counts and no events, and the order keeps SQLite's foreign keys whole.
// Archived state (a `__c` table or column no file declares) can no longer be produced by apply, so a case that needs it seeds it as the earlier builds left it: raw DDL.
type Objects = Record<string, ObjectDeclaration>
const drop = (objects: string[] = [], fields: Record<string, string[]> = {}): DropDeclarations => ({ objects, fields })

let kits: ActionKit[] = []
afterEach(async () => {
  await Promise.all(kits.map((k) => k.close()))
  kits = []
})

interface Opened {
  k: ActionKit
  as: Actor
  api: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>
  /** Applies a file (declared objects, extend, drop) the way `upgrade` does. */
  apply: (objects: Objects, extend?: ExtendDeclarations, d?: DropDeclarations) => ReturnType<typeof applySchemaFile>
  rows: (sql: string, ...binds: unknown[]) => Promise<any[]>
  schema: () => Promise<string>
  columns: (table: string) => Promise<string[]>
  indexes: (table: string) => Promise<string[]>
}
/** A kit whose registry serves `served` (the file as first written) and whose database has it applied. */
async function open(served: Objects, extend: ExtendDeclarations = {}): Promise<Opened> {
  const registry = createVibaseRegistry({
    definitions: Object.entries(served).map(([key, decl]) => defineCustomObject(key, decl)),
    extend,
  })
  const k = await openActionKit({ registry })
  kits.push(k)
  await k.reset()
  const as: Actor = { ...k.owner, scopes: registry.declaredScopes() }
  const rows = async (sql: string, ...binds: unknown[]) =>
    ((
      await k.d1
        .prepare(sql)
        .bind(...binds)
        .all()
    ).results ?? []) as any[]
  const o: Opened = {
    k,
    as,
    api: (method, path, body) => k.call(as, method, path, body),
    apply: (objects, ex = {}, d) => applySchemaFile(k.d1, objects, ex, d),
    rows,
    schema: async () =>
      JSON.stringify(
        await rows(
          `select type, name, tbl_name, sql from sqlite_master where (tbl_name like '%\\_\\_c' escape '\\' or tbl_name in ('contacts', 'companies', 'deals', 'tasks')) order by type, name`,
        ),
      ),
    columns: async (t) => (await rows(`select name from pragma_table_info(?)`, t)).map((c) => c.name),
    indexes: async (t) =>
      (await rows(`select name from sqlite_master where type = 'index' and tbl_name = ? order by name`, t)).map(
        (i) => i.name,
      ),
  }
  const first = await applySchemaFile(k.d1, served, extend)
  expect(first.refused).toEqual([])
  return o
}
const rules = (r: Refusal[]) => r.map((x) => `${x.rule}:${x.object}${x.field ? `.${x.field}` : ''}`).sort()
const post = async (o: Opened, path: string, body: unknown) => {
  const r = await o.api('POST', path, body)
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return r.body
}

const ITEMS: ObjectDeclaration = {
  fields: {
    name: { kind: 'text', required: true },
    code: { kind: 'text', unique: true },
    rank: { kind: 'integer', indexed: true },
    note: { kind: 'text' },
  },
}
const TIER = { tier__c: { kind: 'text' as const, indexed: true }, code__c: { kind: 'text' as const, unique: true } }
const extendOf = (fields: ExtendDeclarations['contacts'] = TIER): ExtendDeclarations => ({ contacts: fields })

describe('removed_without_drop (D2, D3)', () => {
  const kinds: [string, () => Promise<{ o: Opened; file: [Objects, ExtendDeclarations]; refusal: string }>][] = [
    [
      'a custom table',
      async () => {
        const o = await open({ items__c: ITEMS, notes__c: { fields: { body: { kind: 'text' } } } })
        return { o, file: [{ items__c: ITEMS }, {}], refusal: 'removed_without_drop:notes__c' }
      },
    ],
    [
      'a custom field column',
      async () => {
        const o = await open({ items__c: ITEMS })
        const slim = { fields: { name: ITEMS.fields.name!, code: ITEMS.fields.code!, rank: ITEMS.fields.rank! } }
        return { o, file: [{ items__c: slim }, {}], refusal: 'removed_without_drop:items__c.note' }
      },
    ],
    [
      'a built-in __c column',
      async () => {
        const o = await open({ items__c: ITEMS }, extendOf())
        return {
          o,
          file: [{ items__c: ITEMS }, extendOf({ code__c: TIER.code__c })],
          refusal: 'removed_without_drop:contacts.tier__c',
        }
      },
    ],
  ]
  it.each(kinds)('%s is refused, with nothing written and every row intact', async (_name, make) => {
    const { o, file, refusal } = await make()
    await post(o, '/api/v1/items__c', { name: 'keep', note: 'n' })
    const before = await o.schema()
    const r = await o.apply(file[0], file[1])
    expect(rules(r.refused)).toEqual([refusal])
    expect(r.refused[0]!.message).toContain('declare it again to keep it')
    expect(r.refused[0]!.message).toContain('list it under drop to delete it and its data')
    expect(r.statements).toBe(0)
    expect(r.dropped).toEqual([])
    expect(await o.schema()).toBe(before)
    expect(await o.rows(`select name, note from items__c`)).toEqual([{ name: 'keep', note: 'n' }])
  })
  it('an unrelated allowed change rides along refused: it does not run either', async () => {
    const o = await open({ items__c: ITEMS })
    const before = await o.schema()
    const r = await o.apply({ items__c: { fields: { name: ITEMS.fields.name!, extra: { kind: 'text' } } } })
    expect(rules(r.refused)).toEqual([
      'removed_without_drop:items__c.code',
      'removed_without_drop:items__c.note',
      'removed_without_drop:items__c.rank',
    ])
    expect(await o.schema()).toBe(before)
  })
  it('a table, a column and a built-in column left archived by an earlier build are refused the same way (D3)', async () => {
    const o = await open({ items__c: ITEMS })
    await o.k.d1.prepare(`create table "old__c" (id text primary key, name text) strict`).run()
    await o.k.d1.prepare(`alter table "items__c" add column "legacy" text`).run()
    await o.k.d1.prepare(`alter table "contacts" add column "old__c" text`).run()
    const before = await o.schema()
    const r = await o.apply({ items__c: ITEMS })
    expect(rules(r.refused)).toEqual([
      'removed_without_drop:contacts.old__c',
      'removed_without_drop:items__c.legacy',
      'removed_without_drop:old__c',
    ])
    expect(r.statements).toBe(0)
    expect(await o.schema()).toBe(before)
    // the fix is the one line the message says: list them
    const fixed = await o.apply(
      { items__c: ITEMS },
      {},
      drop(['old__c'], { items__c: ['legacy'], contacts: ['old__c'] }),
    )
    expect(fixed.refused).toEqual([])
    expect(fixed.dropped.map((d) => `${d.object}${d.field ? `.${d.field}` : ''}`).sort()).toEqual([
      'contacts.old__c',
      'items__c.legacy',
      'old__c',
    ])
    expect(await o.columns('items__c')).not.toContain('legacy')
    expect(await o.columns('contacts')).not.toContain('old__c')
  })
  it('a file with an empty define over live objects is refused unless drop names them ([[CORE543]] D29)', async () => {
    const o = await open({ items__c: ITEMS, notes__c: { fields: { body: { kind: 'text' } } } }, extendOf())
    const r = await o.apply({}, {})
    expect(rules(r.refused)).toEqual([
      'removed_without_drop:contacts.code__c',
      'removed_without_drop:contacts.tier__c',
      'removed_without_drop:items__c',
      'removed_without_drop:notes__c',
    ])
    expect(r.statements).toBe(0)
    const done = await o.apply({}, {}, drop(['items__c', 'notes__c'], { contacts: ['tier__c', 'code__c'] }))
    expect(done.refused).toEqual([])
    expect(
      await o.rows(`select name from sqlite_master where name like '%\\_\\_c' escape '\\' and type = 'table'`),
    ).toEqual([])
  })
})

describe('drop_reference_field and drop_referenced (D5)', () => {
  const REF_ITEMS: ObjectDeclaration = {
    fields: { name: { kind: 'text' }, company: { kind: 'reference', target: 'companies' } },
  }
  it('a reference field of a custom object and an extension reference field are refused, before any write', async () => {
    const o = await open({ refs__c: REF_ITEMS }, { deals: { link__c: { kind: 'reference', target: 'companies' } } })
    const before = await o.schema()
    const r = await o.apply(
      { refs__c: { fields: { name: { kind: 'text' } } } },
      {},
      drop([], { refs__c: ['company'], deals: ['link__c'] }),
    )
    expect(rules(r.refused)).toEqual(['drop_reference_field:deals.link__c', 'drop_reference_field:refs__c.company'])
    expect(r.refused.every((x) => /must stay declared/.test(x.message))).toBe(true)
    expect(r.statements).toBe(0)
    expect(await o.schema()).toBe(before)
  })
  it('an object that a field the file still declares references, in define and in extend', async () => {
    const o = await open({
      target__c: { fields: { name: { kind: 'text' } } },
      holder__c: { fields: { name: { kind: 'text' }, t: { kind: 'reference', target: 'target__c' } } },
    })
    const holder: Objects = {
      holder__c: { fields: { name: { kind: 'text' }, t: { kind: 'reference', target: 'target__c' } } },
    }
    const before = await o.schema()
    const inDefine = await o.apply(holder, {}, drop(['target__c']))
    expect(rules(inDefine.refused)).toEqual(['drop_referenced:holder__c.t'])
    expect(inDefine.statements).toBe(0)
    expect(await o.schema()).toBe(before)
    // a declared extension field that targets it, not yet live: refused before the column could be added
    const inExtend = await o.apply(
      holder,
      { tasks: { ref__c: { kind: 'reference', target: 'target__c' } } },
      drop(['target__c']),
    )
    expect(rules(inExtend.refused)).toEqual(['drop_referenced:holder__c.t', 'drop_referenced:tasks.ref__c'])
    expect(await o.schema()).toBe(before)
    // the table stays, with its rows, and the owner's ways out are to keep the target or to drop the holder object in the same run (a reference field is neither droppable nor retargetable)
    expect(await o.rows(`select name from sqlite_master where name = 'target__c'`)).toHaveLength(1)
  })
})

describe('a field drop over a populated database (D4)', () => {
  it('drops an indexed and a unique field of a custom object and of a built-in, keeping the rest', async () => {
    const o = await open({ items__c: ITEMS }, extendOf())
    await post(o, '/api/v1/items__c', { name: 'a', code: 'X1', rank: 3, note: 'keepme' })
    await post(o, '/api/v1/items__c', { name: 'b', code: 'X2', rank: 4 })
    await post(o, '/api/v1/contacts', { name: 'Ann', tier__c: 'gold', code__c: 'C1' })
    expect(await o.indexes('items__c')).toEqual(
      expect.arrayContaining(['idx_items__c_code_unique', 'idx_items__c_rank_id']),
    )
    const file: Objects = { items__c: { fields: { name: ITEMS.fields.name!, note: ITEMS.fields.note! } } }
    const r = await o.apply(file, {}, drop([], { items__c: ['code', 'rank'], contacts: ['tier__c', 'code__c'] }))
    expect(r.refused).toEqual([])
    expect(await o.columns('items__c')).toEqual(expect.not.arrayContaining(['code', 'rank']))
    expect(await o.columns('items__c')).toEqual(expect.arrayContaining(['id', 'name', 'note', 'additional_props']))
    expect(await o.columns('contacts')).toEqual(expect.not.arrayContaining(['tier__c', 'code__c']))
    expect(await o.indexes('items__c')).toEqual(
      expect.not.arrayContaining(['idx_items__c_code_unique', 'idx_items__c_rank_id']),
    )
    expect(await o.indexes('contacts')).toEqual(
      expect.not.arrayContaining(['idx_contacts_tier__c_id', 'idx_contacts_code__c_unique']),
    )
    // the other columns' values are intact
    expect(await o.rows(`select name, note from items__c order by name`)).toEqual([
      { name: 'a', note: 'keepme' },
      { name: 'b', note: null },
    ])
    expect(await o.rows(`select name from contacts`)).toEqual([{ name: 'Ann' }])
    // schema.get no longer lists the field (the registry still served it a moment ago: it lists columns from the live table)
    const doc = (await o.api('GET', '/meta/v1/schema')).body
    const names = (t: string) => doc.tables.find((x: any) => x.name === t).columns.map((c: any) => c.name)
    expect(names('items__c')).toEqual(expect.not.arrayContaining(['code', 'rank']))
    expect(names('contacts')).toEqual(expect.not.arrayContaining(['tier__c', 'code__c']))
    // a second run of the same file plans nothing: a drop entry that is not live is nothing to do
    const again = await o.apply(file, {}, drop([], { items__c: ['code', 'rank'], contacts: ['tier__c', 'code__c'] }))
    expect(again).toMatchObject({ refused: [], dropped: [], statements: 0 })
  })
  it('names that were never live (an unknown column, a bookkeeping column) are not a drop', async () => {
    const o = await open({ items__c: ITEMS })
    const before = await o.schema()
    const plan = planApply(
      { items__c: ITEMS },
      await readLiveSchema(o.k.d1),
      {},
      drop(['nope__c'], { items__c: ['id', 'ghost'], tasks: ['ghost__c'] }),
    )
    expect([plan.statements, plan.dropped, plan.refused]).toEqual([[], [], []])
    expect(await o.schema()).toBe(before)
  })
})

describe('an object drop (D4, D6, D8)', () => {
  // alpha is referenced by zeta, and 'alpha__c' sorts before 'zeta__c': a drop in name order would try to remove the referenced table first.
  const ALPHA: ObjectDeclaration = { taggable: true, fields: { name: { kind: 'text' } } }
  const ZETA: ObjectDeclaration = {
    taggable: true,
    fields: { name: { kind: 'text' }, parent: { kind: 'reference', target: 'alpha__c' } },
  }
  const KEPT: ObjectDeclaration = { fields: { name: { kind: 'text' }, legacy: { kind: 'text' } } }
  async function populated() {
    const o = await open({ alpha__c: ALPHA, zeta__c: ZETA, kept__c: KEPT })
    const a = await post(o, '/api/v1/alpha__c', { name: 'a1' })
    const z = await post(o, '/api/v1/zeta__c', { name: 'z1', parent: a.id })
    const kept = await post(o, '/api/v1/kept__c', { name: 'k1', legacy: 'old' })
    const contact = await post(o, '/api/v1/contacts', { name: 'Ann' })
    const company = await post(o, '/api/v1/companies', { name: 'Acme' })
    const tag = await post(o, '/api/v1/tags', { name: 'Hot' })
    const link = (aType: string, aId: string, bType: string, bId: string) =>
      post(o, '/api/v1/associations', { a_type: aType, a_id: aId, b_type: bType, b_id: bId })
    // alpha on the a side (it sorts before contacts and tags), zeta on the b side (it sorts after them), tag links to both, and edges that do not touch them
    await link('contacts', contact.id, 'alpha__c', a.id)
    await link('contacts', contact.id, 'zeta__c', z.id)
    await link('tags', tag.id, 'zeta__c', z.id)
    await link('tags', tag.id, 'alpha__c', a.id)
    await link('companies', company.id, 'contacts', contact.id)
    await link('contacts', contact.id, 'kept__c', kept.id)
    return { o, a, z, kept, contact }
  }
  const assocs = (o: Opened) => o.rows(`select a_type, b_type from associations order by a_type, b_type`)

  it('stores a tag link of a taggable object as an association row, on whichever side the names sort it', async () => {
    const { o } = await populated()
    expect(await assocs(o)).toEqual([
      { a_type: 'alpha__c', b_type: 'contacts' },
      { a_type: 'alpha__c', b_type: 'tags' },
      { a_type: 'companies', b_type: 'contacts' },
      { a_type: 'contacts', b_type: 'kept__c' },
      { a_type: 'contacts', b_type: 'zeta__c' },
      { a_type: 'tags', b_type: 'zeta__c' },
    ])
  })
  it('deletes the object, its tag links and its association rows on either side, and no other object’s; referencing before referenced', async () => {
    const { o, kept } = await populated()
    const file: Objects = { kept__c: { fields: { name: { kind: 'text' } } } }
    const r = await o.apply(file, {}, drop(['alpha__c', 'zeta__c'], { kept__c: ['legacy'] }))
    expect(r.refused).toEqual([])
    // the order the report lists them is the order they go: the referencing table first, then the referenced one
    expect(r.dropped.map((d) => d.object)).toEqual(['kept__c', 'zeta__c', 'alpha__c'])
    expect(
      await o.rows(`select name from sqlite_master where name in ('alpha__c', 'zeta__c') and type = 'table'`),
    ).toEqual([])
    expect(await assocs(o)).toEqual([
      { a_type: 'companies', b_type: 'contacts' },
      { a_type: 'contacts', b_type: 'kept__c' },
    ])
    // the field drop in the same file ran, and the kept object's row is intact
    expect(await o.columns('kept__c')).not.toContain('legacy')
    expect(await o.rows(`select id, name from kept__c`)).toEqual([{ id: kept.id, name: 'k1' }])
    // the contact, company and tag themselves are untouched
    expect(await o.rows(`select count(*) n from contacts`)).toEqual([{ n: 1 }])
    expect(await o.rows(`select count(*) n from tags`)).toEqual([{ n: 1 }])
    // a second run of the same file plans nothing
    expect(await o.apply(file, {}, drop(['alpha__c', 'zeta__c'], { kept__c: ['legacy'] }))).toMatchObject({
      refused: [],
      dropped: [],
      statements: 0,
    })
  })
  it('refuses to drop an object while a kept object still holds a reference to it (drop_referenced), leaving its rows', async () => {
    const { o } = await populated()
    const only = await o.apply({ zeta__c: ZETA, kept__c: KEPT }, {}, drop(['alpha__c']))
    expect(rules(only.refused)).toEqual(['drop_referenced:zeta__c.parent'])
    expect((await o.rows(`select count(*) n from alpha__c`))[0].n).toBe(1)
  })
  it('puts the field drops before the table drops and both after the creates in one batch', async () => {
    const { o } = await populated()
    const plan = planApply(
      { kept__c: { fields: { name: { kind: 'text' } } }, fresh__c: { fields: { x: { kind: 'text' } } } },
      await readLiveSchema(o.k.d1),
      {},
      drop(['alpha__c', 'zeta__c'], { kept__c: ['legacy'] }),
    )
    const at = (re: RegExp) => plan.statements.findIndex((s) => re.test(s))
    expect(at(/^CREATE TABLE IF NOT EXISTS "fresh__c"/)).toBeLessThan(at(/DROP COLUMN "legacy"/))
    expect(at(/DROP COLUMN "legacy"/)).toBeLessThan(at(/^DELETE FROM "associations"/))
    expect(at(/^DELETE FROM "associations"/)).toBeLessThan(at(/^DROP TABLE "zeta__c"/))
    expect(at(/^DROP TABLE "zeta__c"/)).toBeLessThan(at(/^DROP TABLE "alpha__c"/))
  })
})

describe('no events (D8)', () => {
  it('a run that drops an object with associations and a field with values writes and changes no event', async () => {
    const o = await open({
      alpha__c: { fields: { name: { kind: 'text' }, note: { kind: 'text' } } },
      kept__c: { fields: { name: { kind: 'text' }, legacy: { kind: 'text' } } },
    })
    const a = await post(o, '/api/v1/alpha__c', { name: 'a', note: 'n' })
    const k = await post(o, '/api/v1/kept__c', { name: 'k', legacy: 'x' })
    const c = await post(o, '/api/v1/contacts', { name: 'Ann' })
    await post(o, '/api/v1/associations', { a_type: 'alpha__c', a_id: a.id, b_type: 'contacts', b_id: c.id })
    expect(k).toBeTruthy()
    const before = await o.k.events()
    expect(before.length).toBeGreaterThan(0)
    const r = await o.apply(
      { kept__c: { fields: { name: { kind: 'text' } } } },
      {},
      drop(['alpha__c'], { kept__c: ['legacy'] }),
    )
    expect(r.refused).toEqual([])
    expect(r.dropped).toHaveLength(2)
    expect(await o.k.events()).toEqual(before)
    expect((await o.k.events()).map((e) => e.type)).not.toContain('association.deleted')
  })
})

describe('the counts (D6)', () => {
  it('count rows (soft-deleted too) and association rows per object and non-null values per field, read before the batch', async () => {
    const o = await open({
      alpha__c: { fields: { name: { kind: 'text' } } },
      kept__c: { fields: { name: { kind: 'text' }, legacy: { kind: 'text' } } },
    })
    const a1 = await post(o, '/api/v1/alpha__c', { name: 'a1' })
    await post(o, '/api/v1/alpha__c', { name: 'a2' })
    const gone = await post(o, '/api/v1/alpha__c', { name: 'a3' })
    await o.k.d1.prepare(`update alpha__c set deleted_at = '2026-11-06T10:00:00.000Z' where id = ?`).bind(gone.id).run()
    await post(o, '/api/v1/kept__c', { name: 'k1', legacy: 'x' })
    await post(o, '/api/v1/kept__c', { name: 'k2' })
    await post(o, '/api/v1/kept__c', { name: 'k3', legacy: 'y' })
    const c = await post(o, '/api/v1/contacts', { name: 'Ann' })
    const d = await post(o, '/api/v1/companies', { name: 'Acme' })
    await post(o, '/api/v1/associations', { a_type: 'alpha__c', a_id: a1.id, b_type: 'contacts', b_id: c.id })
    await post(o, '/api/v1/associations', { a_type: 'alpha__c', a_id: a1.id, b_type: 'companies', b_id: d.id })
    const file: Objects = { kept__c: { fields: { name: { kind: 'text' } } } }
    const wanted = drop(['alpha__c', 'old__c'], { kept__c: ['legacy', 'ghost'] })
    const plan = planApply(file, await readLiveSchema(o.k.d1), {}, wanted)
    expect(plan.dropped).toEqual([{ object: 'kept__c', field: 'legacy' }, { object: 'alpha__c' }])
    const r = await o.apply(file, {}, wanted)
    expect(r.dropped).toEqual([
      { object: 'kept__c', field: 'legacy', values: 2 },
      { object: 'alpha__c', rows: 3, associations: 2 },
    ])
  })
})
