import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { UpgradeProofError, proveUpgrade, type UpgradeOptions } from './test/index.js'

// [[CORE135]] D22: the populated-upgrade harness, proven with a test-only fixture step shaped like a real migration's riskiest parts (columns with a
// backfill on `interactions`, which other tables reference, and a rebuild of `associations`). Each fault is a variant of that step, or of its seed.
const read = (name: string) => readFileSync(fileURLToPath(new URL(`./test/fixtures/${name}`, import.meta.url)), 'utf8')
const SEED = read('upgrade-seed.sql')
const STEP = read('upgrade-step.sql')

/** `text` with `from` replaced by `to`; throws when `from` is not there, so a variant can never be the unchanged text. */
function swap(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`the fixture no longer holds: ${from}`)
  return text.replace(from, () => to)
}

const BACKFILL: UpgradeOptions['backfill'] = {
  interactions: { origin: () => 'captured', updated_at: (row) => row.created_at },
}
const options = (over: Partial<UpgradeOptions> = {}): UpgradeOptions => ({
  through: '0001_genesis.sql',
  seed: SEED,
  step: { name: 'fixture', sql: STEP },
  touches: ['interactions', 'associations'],
  backfill: BACKFILL,
  ...over,
})
const stepOf = (sql: string) => ({ name: 'fixture', sql })

/** The problems of a proof that must fail. */
async function problemsOf(over: Partial<UpgradeOptions>): Promise<readonly string[]> {
  const outcome = await proveUpgrade(options(over)).then(
    () => null,
    (err: unknown) => err,
  )
  expect(outcome, 'the proof passed').toBeInstanceOf(UpgradeProofError)
  return (outcome as UpgradeProofError).problems
}

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const key = (n: number) => `{"id":"${id(n)}"}`

describe('a correct step', () => {
  it('passes on a populated database with foreign keys enforced, comparing every seeded row', async () => {
    const report = await proveUpgrade(options())
    expect(report.foreignKeys).toBe(1)
    expect(report.referencing).toEqual(['action_requests', 'interaction_participants'])
    expect(report.compared).toMatchObject({
      associations: 6,
      interactions: 2,
      interaction_participants: 3,
      action_requests: 1,
      contacts: 3,
      identities: 2,
      contacts_search: 2,
    })
  })

  it('may add rows to a table it names (a vocabulary value)', async () => {
    const report = await proveUpgrade(
      options({
        step: stepOf(`${STEP}\nINSERT INTO interaction_kinds (kind) VALUES ('meeting');\n`),
        touches: ['interactions', 'associations', 'interaction_kinds'],
      }),
    )
    expect(report.compared.interaction_kinds).toBe(2)
  })

  it('runs over the control chain too', async () => {
    const report = await proveUpgrade({
      database: 'control',
      through: '0001_genesis.sql',
      seed: `INSERT INTO control_deployment (singleton, organization_id) VALUES (1, '${id(0xa001)}');`,
      step: stepOf('CREATE TABLE fixture_extra (label TEXT NOT NULL) STRICT;'),
      touches: ['control_deployment'],
      allowEmpty: [],
    })
    expect(report.compared.control_deployment).toBe(1)
  })
})

describe('each fault turns the proof red and names what was lost', () => {
  const INSERT =
    'INSERT INTO associations_new (id, a_type, a_id, b_type, b_id, relation, created_by, created_at, updated_at, deleted_at)\n' +
    'SELECT id, a_type, a_id, b_type, b_id, relation, created_by, created_at, updated_at, deleted_at FROM associations;'

  it('(a) the rebuild drops its copy step', async () => {
    expect(await problemsOf({ step: stepOf(swap(STEP, INSERT, '')) })).toEqual([
      `associations: 6 of 6 earlier rows are gone (first: ${key(0x161)})`,
    ])
  })

  it('(b) the rebuild copies live rows only', async () => {
    const sql = swap(STEP, 'deleted_at FROM associations;', 'deleted_at FROM associations WHERE deleted_at IS NULL;')
    expect(await problemsOf({ step: stepOf(sql) })).toEqual([
      `associations: 2 of 6 earlier rows are gone (first: ${key(0x162)})`,
    ])
  })

  it('(c) the rebuild changes an earlier column on one row', async () => {
    const sql = swap(
      STEP,
      'created_at, updated_at, deleted_at FROM associations;',
      // row 0x164 was seeded with an updated_at later than its created_at
      `created_at, CASE id WHEN '${id(0x164)}' THEN created_at ELSE updated_at END, deleted_at FROM associations;`,
    )
    expect(await problemsOf({ step: stepOf(sql) })).toEqual([
      `associations.updated_at: changed on 1 of 6 earlier rows (first: ${key(0x164)}, was "2026-10-23T10:30:00.000Z", is "2026-10-22T09:00:00.000Z")`,
    ])
  })

  it('(d) the backfill differs from the stated one', async () => {
    const sql = swap(STEP, 'SET updated_at = created_at;', 'SET updated_at = occurred_at;')
    // occurred_at equals created_at in the seed for both rows, so make one of them differ first
    const seed = swap(
      SEED,
      `'inbound', '2026-10-22T09:00:00.000Z'`,
      `'inbound', '2026-10-20T09:00:00.000Z'`,
    )
    expect(await problemsOf({ seed, step: stepOf(sql) })).toEqual([
      `interactions.updated_at: the backfill differs from the stated one on 1 of 2 earlier rows (first: ${key(0x101)}, is "2026-10-20T09:00:00.000Z", stated "2026-10-22T09:00:00.000Z")`,
    ])
  })

  it('(e) the step adds an object that breaks a rule other than C11 and C12', async () => {
    const sql = `${STEP}\nCREATE TABLE fixture_extra (label TEXT NOT NULL CHECK (label <> '')) STRICT;\n`
    expect(await problemsOf({ step: stepOf(sql) })).toEqual([
      `catalogue: check_named fixture_extra.label: an unnamed CHECK: label <> ''`,
    ])
  })

  it('a dropped earlier column', async () => {
    const sql = `${STEP}\nALTER TABLE action_requests DROP COLUMN target_summary;\n`
    expect(
      await problemsOf({
        step: stepOf(sql),
        touches: ['interactions', 'associations', 'action_requests'],
        allowEmpty: ['action_executions'],
      }),
    ).toEqual(['action_requests.target_summary: the column is gone'])
  })

  it('a dropped table', async () => {
    const sql = `${STEP}\nDROP TABLE action_requests;\n`
    const problems = await problemsOf({
      step: stepOf(sql),
      touches: ['interactions', 'associations', 'action_requests'],
      allowEmpty: ['action_executions'],
    })
    expect(problems).toContain('action_requests: the table is gone, with 1 earlier rows')
  })

  it('rows lost from a table without a primary key', async () => {
    const seed = `${SEED}\nINSERT INTO unit_assertion (ok) VALUES (1);\nINSERT INTO unit_assertion (ok) VALUES (1);\n`
    const sql = `${STEP}\nDELETE FROM unit_assertion WHERE rowid = (SELECT max(rowid) FROM unit_assertion);\n`
    expect(
      await problemsOf({ seed, step: stepOf(sql), touches: ['interactions', 'associations', 'unit_assertion'] }),
    ).toEqual(['unit_assertion: 1 of 2 earlier rows are gone (first: {"ok":1})'])
  })

  it('rows lost from a search table', async () => {
    const sql = `${STEP}\nDELETE FROM contacts_search;\n`
    expect(await problemsOf({ step: stepOf(sql) })).toEqual([
      expect.stringMatching(/^contacts_search: 2 of 2 earlier rows are gone/),
    ])
  })

  it('a change to a table the caller did not name, in its schema or its rows', async () => {
    const schema = `${STEP}\nCREATE INDEX idx_identities_value ON identities (value);\n`
    expect(await problemsOf({ step: stepOf(schema) })).toEqual([
      'identities: the step changed its schema, but touches does not name it',
    ])
    const rows = `${STEP}\nINSERT INTO interaction_kinds (kind) VALUES ('meeting');\n`
    expect(await problemsOf({ step: stepOf(rows) })).toEqual([
      'interaction_kinds: the step added rows, but touches does not name it',
    ])
  })

  it('a new column with no stated backfill, and a stated backfill for a column the step does not add', async () => {
    expect(await problemsOf({ backfill: { interactions: { origin: () => 'captured' } } })).toEqual([
      'interactions.updated_at: a new column, and the caller states no backfill for it',
    ])
    const backfill = { ...BACKFILL, associations: { weight: () => 0 } }
    expect(await problemsOf({ backfill })).toEqual([
      'associations.weight: a backfill is stated, but the step adds no such column',
    ])
  })

  it('a row that breaks a CHECK (quick_check)', async () => {
    const sql =
      `${STEP}\nPRAGMA ignore_check_constraints = ON;\nUPDATE contacts SET additional_props = 'x';\n` +
      'PRAGMA ignore_check_constraints = OFF;\n'
    const problems = await problemsOf({ step: stepOf(sql), touches: ['interactions', 'associations', 'contacts'] })
    expect(problems).toContain('quick_check: CHECK constraint failed in contacts')
  })

  // A step that leaves a foreign key broken cannot commit on D1: even deferred, the batch fails and rolls back ([[CORE135]] finding).
  it('a step the database refuses, here an orphaning delete under deferred foreign keys', async () => {
    const sql = `${STEP}\nPRAGMA defer_foreign_keys = on;\nDELETE FROM interactions;\n`
    const problems = await problemsOf({ step: stepOf(sql) })
    expect(problems).toEqual([expect.stringMatching(/^the step failed: .*FOREIGN KEY constraint failed/)])
  })
})

describe('the seed must cover what the step touches and what references it', () => {
  // The step would fail if it ran: a refusal that names the table proves the harness refused first.
  const NEVER = stepOf('SELECT * FROM no_such_table;')

  it('refuses a seed that leaves a referencing table empty, before the step', async () => {
    const seed = SEED.split('\n')
      .filter((line) => !line.startsWith('INSERT INTO action_requests'))
      .join('\n')
    expect(seed).not.toContain('INSERT INTO action_requests')
    expect(await problemsOf({ seed, step: NEVER })).toEqual([
      'action_requests: the seed leaves it empty, and it references a touched table (name it in allowEmpty to accept that)',
    ])
    const report = await proveUpgrade(options({ seed, allowEmpty: ['action_requests'] }))
    expect(report.compared.action_requests).toBe(0)
  })

  it('refuses a seed that leaves a touched table empty, before the step', async () => {
    const seed = SEED.slice(0, SEED.indexOf('INSERT INTO associations'))
    expect(await problemsOf({ seed, step: NEVER })).toEqual([
      'associations: the seed leaves it empty, and the step touches it (name it in allowEmpty to accept that)',
    ])
  })

  it('refuses a touched table the database does not have, before the step', async () => {
    expect(await problemsOf({ touches: ['interaction'], step: NEVER, backfill: {} })).toEqual([
      'interaction: touches names a table the database does not have before the step',
    ])
  })
})
