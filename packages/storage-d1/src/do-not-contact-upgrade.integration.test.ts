import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { readMigrationState } from './migration-state.js'
import { MIGRATIONS } from './migrations-manifest.js'
import {
  MIGRATIONS_DIR,
  UpgradeProofError,
  buildMigrationPrefix,
  proveUpgrade,
  recordMigrations,
  splitStatements,
  withLocalD1,
  type UpgradeOptions,
} from './test/index.js'

// [[CORE842]] (spec [[CORE135]] D22): `0003` over a populated database, and the indexes and triggers of `contacts` it must leave alone, which
// `proveUpgrade` does not compare (135.63).
const THROUGH = '0002_logged_interactions.sql'
const STEP_NAME = '0003_do_not_contact.sql'
const step = () => readFileSync(join(MIGRATIONS_DIR, STEP_NAME), 'utf-8')

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const USER = id(0xb001)
const AT = '2026-10-22T09:00:00.000Z'
const ADA = id(0xd1)

// The DDL `redeploy --schema` runs for a unique text field `code__c` on contacts (`extensionColumnDefinition` and `fieldIndexStatements` in `@vibase/api`,
// proven through the real apply by `do-not-contact-extension.integration.d1.test.ts` there), with a value on two rows.
const EXTENSION = `ALTER TABLE "contacts" ADD COLUMN "code__c" TEXT CONSTRAINT "contacts_code__c_length" CHECK ("code__c" IS NULL OR (length("code__c") <= 10000));
CREATE UNIQUE INDEX IF NOT EXISTS "idx_contacts_code__c_unique" ON "contacts" ("code__c") WHERE "deleted_at" IS NULL AND "code__c" IS NOT NULL;
UPDATE contacts SET code__c = 'ACME-1' WHERE id = '${ADA}';
UPDATE contacts SET code__c = 'OLD-3' WHERE id = '${id(0xd3)}';
`

// The harness fixture seed (contacts, one merged into another; identities and action requests pointing at contacts), then the `__c` column, then events pointing at
// contacts.
const SEED = `${readFileSync(new URL('./test/fixtures/upgrade-seed.sql', import.meta.url), 'utf-8')}
${EXTENSION}INSERT INTO events (id, actor_id, type, resource_type, resource_id, "before", "after", created_at) VALUES
  ('${id(0x171)}', '${USER}', 'contact.created', 'contact', '${ADA}', NULL, '{}', '${AT}'),
  ('${id(0x172)}', '${USER}', 'contact.merged', 'contact', '${id(0xd3)}', '{}', '{}', '2026-10-23T10:30:00.000Z');
`

const options = (sql: string): UpgradeOptions => ({
  through: THROUGH,
  seed: SEED,
  step: { name: STEP_NAME, sql },
  touches: ['contacts'],
  backfill: { contacts: { do_not_contact: () => 0 } },
})

/** `text` with `from` replaced by `to`; throws when `from` is not there, so a mutation can never be the unchanged text. */
function swap(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`the migration no longer holds: ${from}`)
  return text.replace(from, () => to)
}

/** The database built at 0002 with the seed, then the step (statement by statement, in one batch). */
const upgraded = async <T>(sql: string, read: (d1: D1Like) => Promise<T>): Promise<T> =>
  withLocalD1(
    ['DB'],
    async ({ bindings }) => {
      const d1 = bindings.DB!
      await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
      await d1.batch(splitStatements(SEED).map((s) => d1.prepare(s)))
      const statements = splitStatements(sql)
      if (statements.length > 0) await d1.batch(statements.map((s) => d1.prepare(s)))
      return read(d1)
    },
    { migrate: false },
  )

const rows = async <T = Record<string, unknown>>(d1: D1Like, sql: string) =>
  ((await d1.prepare(sql).all()).results ?? []) as T[]

/** name -> exact `sqlite_master.sql` of every index and trigger of `contacts`, and every view that names it. */
const onContacts = async (d1: D1Like): Promise<Record<string, string>> =>
  Object.fromEntries(
    (
      await rows<{ name: string; sql: string }>(
        d1,
        "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND ((type IN ('index', 'trigger') AND tbl_name = 'contacts') OR (type = 'view' AND sql LIKE '%contacts%'))",
      )
    ).map((r) => [r.name, r.sql]),
  )

describe('0003 over a populated database (D22)', () => {
  it('keeps every earlier row and column, sets do_not_contact 0 everywhere, and leaves no catalogue problem', async () => {
    const report = await proveUpgrade(options(step()))
    expect(report.foreignKeys).toBe(1)
    expect(report.referencing).toEqual(['action_requests', 'contacts', 'identities'])
    expect(report.compared).toMatchObject({ contacts: 3, identities: 2, action_requests: 1, events: 2 })
  })

  it("keeps the extension column's values and seeds message_categories with exactly outreach and service", async () => {
    await upgraded(step(), async (d1) => {
      expect(await rows(d1, 'SELECT code__c, do_not_contact FROM contacts ORDER BY id')).toEqual([
        { code__c: 'ACME-1', do_not_contact: 0 },
        { code__c: null, do_not_contact: 0 },
        { code__c: 'OLD-3', do_not_contact: 0 },
      ])
      expect(await rows(d1, 'SELECT category FROM message_categories ORDER BY category')).toEqual([
        { category: 'outreach' },
        { category: 'service' },
      ])
      expect(await rows(d1, 'PRAGMA foreign_key_check')).toEqual([])
      expect(await rows(d1, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }])
    })
  })

  it('leaves every index, trigger and view of contacts byte for byte (135.63)', async () => {
    const before = await upgraded('', onContacts)
    expect(Object.keys(before).sort()).toEqual([
      'contacts_search_ad',
      'contacts_search_ai',
      'contacts_search_au',
      'idx_contacts_code__c_unique',
      'idx_contacts_company_id',
      'idx_contacts_owner_id',
    ])
    expect(await upgraded(step(), onContacts)).toEqual(before)
  })

  const problems = async (sql: string) => {
    const outcome = await proveUpgrade(options(sql)).then(
      () => null,
      (err: unknown) => err,
    )
    expect(outcome, 'the proof passed').toBeInstanceOf(UpgradeProofError)
    return (outcome as UpgradeProofError).problems
  }

  it("mutation: the column's default 1 is not the stated backfill", async () => {
    expect(await problems(swap(step(), 'DEFAULT 0', 'DEFAULT 1'))).toEqual([
      `contacts.do_not_contact: the backfill differs from the stated one on 3 of 3 earlier rows (first: {"id":"${ADA}"}, is 1, stated 0)`,
    ])
  })
})

describe('the manifest (D23)', () => {
  it('reads a database without 0003 as behind, and one with it as current', async () => {
    await withLocalD1(
      ['DB'],
      async ({ bindings }) => {
        const d1 = bindings.DB!
        // The manifest as far as this step: later migrations are their own proofs.
        const names = MIGRATIONS.map((m) => m.name)
        const expected = names.slice(0, names.indexOf(STEP_NAME) + 1)
        await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
        expect(expected).toContain(STEP_NAME)
        expect((await readMigrationState(d1, expected)).status).toBe('behind')
        await recordMigrations(d1, [STEP_NAME])
        expect((await readMigrationState(d1, expected)).status).toBe('current')
      },
      { migrate: false },
    )
  })
})
