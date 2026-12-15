import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MIGRATIONS_DIR, buildMigrationPrefix, splitStatements, withLocalD1 } from '@vibase/storage-d1/test'
import type { D1Like } from '@vibase/storage-d1'
import { describe, expect, it } from 'vitest'
import { applySchemaFile, planApply, readLiveSchema } from './apply.js'
import type { ExtendDeclarations } from './extend.js'

// [[CORE842]] (spec [[CORE135]] D12, D20): the schema file's machinery must not read the new built-in column `contacts.do_not_contact` as an extension column,
// on an instance that had `__c` columns before `0003` and on one that adds them after.
const THROUGH = '0002_logged_interactions.sql'
const STEP = () => readFileSync(join(MIGRATIONS_DIR, '0003_do_not_contact.sql'), 'utf-8')
const BEFORE: ExtendDeclarations = {
  contacts: { code__c: { kind: 'text', unique: true }, vip__c: { kind: 'boolean' } },
}
const AFTER: ExtendDeclarations = {
  contacts: { ...BEFORE.contacts, seats__c: { kind: 'integer' }, renew__c: { kind: 'timestamp' } },
}

const apply0003 = (d1: D1Like) => d1.batch(splitStatements(STEP()).map((s) => d1.prepare(s)))
const columns = async (d1: D1Like) =>
  ((await d1.prepare("select name from pragma_table_info('contacts')").all()).results as { name: string }[]).map(
    (c) => c.name,
  )
const planned = async (d1: D1Like, extend: ExtendDeclarations) => planApply({}, await readLiveSchema(d1), extend)
const nothingPlanned = (plan: Awaited<ReturnType<typeof planned>>) =>
  expect([plan.statements, plan.dropped, plan.refused]).toEqual([[], [], []])

const upgradingFrom = (read: (d1: D1Like) => Promise<void>) =>
  withLocalD1(
    ['DB'],
    async ({ bindings }) => {
      await buildMigrationPrefix(bindings.DB!, MIGRATIONS_DIR, THROUGH)
      await read(bindings.DB!)
    },
    { migrate: false },
  )

describe('the extension machinery and do_not_contact', () => {
  it('__c columns added before 0003 keep their values, and the same file plans nothing after it', () =>
    upgradingFrom(async (d1) => {
      expect((await applySchemaFile(d1, {}, BEFORE)).refused).toEqual([])
      await d1
        .prepare('insert into principals (id, kind, created_at) values (?, ?, ?)')
        .bind('0190b2c4-0000-7000-8000-00000000b001', 'user', '2026-10-22T09:00:00.000Z')
        .run()
      await d1
        .prepare(
          "insert into contacts (id, code__c, vip__c, created_by, created_at, updated_at) values (?, 'ACME-1', 1, ?, ?, ?)",
        )
        .bind(
          '0190b2c4-0000-7000-8000-0000000000d1',
          '0190b2c4-0000-7000-8000-00000000b001',
          '2026-10-22T09:00:00.000Z',
          '2026-10-22T09:00:00.000Z',
        )
        .run()
      await apply0003(d1)
      expect((await d1.prepare('select code__c, vip__c, do_not_contact from contacts').all()).results).toEqual([
        { code__c: 'ACME-1', vip__c: 1, do_not_contact: 0 },
      ])
      expect((await columns(d1)).slice(-3)).toEqual(['code__c', 'vip__c', 'do_not_contact'])
      nothingPlanned(await planned(d1, BEFORE))
      // Removing the file's entries is refused for the `__c` columns only: the core `do_not_contact` is never named ([[CORE1042]] D2).
      expect((await planned(d1, {})).refused.map((r) => `${r.rule}:${r.object}.${r.field}`)).toEqual([
        'removed_without_drop:contacts.code__c',
        'removed_without_drop:contacts.vip__c',
      ])
      // And more fields can be added afterwards.
      expect((await applySchemaFile(d1, {}, AFTER)).refused).toEqual([])
      nothingPlanned(await planned(d1, AFTER))
    }))

  it('__c columns added after 0003 plan nothing on a second run', () =>
    upgradingFrom(async (d1) => {
      await apply0003(d1)
      expect((await applySchemaFile(d1, {}, AFTER)).refused).toEqual([])
      expect((await columns(d1)).slice(-5)).toEqual(['do_not_contact', 'code__c', 'vip__c', 'seats__c', 'renew__c'])
      nothingPlanned(await planned(d1, AFTER))
      expect((await planned(d1, {})).refused.map((r) => r.field)).toEqual(['code__c', 'vip__c', 'seats__c', 'renew__c'])
    }))
})
