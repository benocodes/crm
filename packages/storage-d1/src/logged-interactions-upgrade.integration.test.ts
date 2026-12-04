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

// [[CORE841]] (spec [[CORE135]] D22, 135.63): `0002` over a populated database, and the named indexes, view and triggers it must leave behind, which
// `proveUpgrade` does not compare.
const THROUGH = '0001_genesis.sql'
const STEP_NAME = '0002_logged_interactions.sql'
const step = () => readFileSync(join(MIGRATIONS_DIR, STEP_NAME), 'utf-8')

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const USER = id(0xb001)
const AT = '2026-10-22T09:00:00.000Z'
// The harness fixture seed (contacts, one merged; identities; captured interactions with participants; an action request pointing at one; live and
// soft-deleted associations of several types), plus events, a form-channel conversation and a reaction.
const SEED = `${readFileSync(new URL('./test/fixtures/upgrade-seed.sql', import.meta.url), 'utf-8')}
INSERT INTO threads (id, channel, subject, created_by, created_at) VALUES ('${id(0xf4)}', 'form', NULL, '${USER}', '${AT}');
INSERT INTO messages (id, thread_id, channel, kind, external_id, occurred_at, preview, content_key, version, created_by, created_at) VALUES ('${id(0xf5)}', '${id(0xf4)}', 'form', 'reaction', 'ext-3', '${AT}', 'Yes', 'key-3', 1, '${USER}', '${AT}');
INSERT INTO interactions (id, kind, channel, thread_id, message_id, direction, occurred_at, created_by, created_at) VALUES ('${id(0x103)}', 'reaction', 'form', '${id(0xf4)}', '${id(0xf5)}', 'inbound', '2026-10-21T08:00:00.000Z', '${USER}', '2026-10-24T11:00:00.000Z');
INSERT INTO events (id, actor_id, type, resource_type, resource_id, "before", "after", created_at) VALUES
  ('${id(0x171)}', '${USER}', 'interaction.created', 'interaction', '${id(0x101)}', NULL, '{}', '${AT}'),
  ('${id(0x172)}', '${USER}', 'association.deleted', 'association', '${id(0x162)}', '{}', NULL, '2026-10-23T10:30:00.000Z');
`

const nothing = () => null
const BACKFILL: UpgradeOptions['backfill'] = {
  interactions: {
    summary: nothing,
    external_ref: nothing,
    origin: () => 'captured',
    updated_at: (row) => row.created_at,
    deleted_at: nothing,
  },
}
const options = (sql: string): UpgradeOptions => ({
  through: THROUGH,
  seed: SEED,
  step: { name: STEP_NAME, sql },
  touches: ['interactions', 'interaction_participants', 'associations', 'interaction_kinds', 'channels'],
  backfill: BACKFILL,
})

/** `text` with `from` replaced by `to`; throws when `from` is not there, so a mutation can never be the unchanged text. */
function swap(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`the migration no longer holds: ${from}`)
  return text.replace(from, () => to)
}

describe('0002 over a populated database (D22)', () => {
  it('keeps every earlier row and column, with the stated backfill, and no catalogue problem', async () => {
    const report = await proveUpgrade(options(step()))
    expect(report.foreignKeys).toBe(1)
    expect(report.referencing).toEqual([
      'action_requests',
      'interaction_participants',
      'interactions',
      'messages',
      'threads',
    ])
    expect(report.compared).toMatchObject({
      associations: 6,
      interactions: 3,
      interaction_participants: 3,
      action_requests: 1,
      contacts: 3,
      identities: 2,
      events: 2,
      channels: 2,
      interaction_kinds: 2,
    })
  })

  const COPY =
    'INSERT INTO associations_new (id, a_type, a_id, b_type, b_id, relation, created_by, created_at, updated_at, deleted_at)\n' +
    'SELECT id, a_type, a_id, b_type, b_id, relation, created_by, created_at, updated_at, deleted_at FROM associations;'

  const problems = async (sql: string) => {
    const outcome = await proveUpgrade(options(sql)).then(
      () => null,
      (err: unknown) => err,
    )
    expect(outcome, 'the proof passed').toBeInstanceOf(UpgradeProofError)
    return (outcome as UpgradeProofError).problems
  }

  it('mutation: the rebuild without its copy step loses every association', async () => {
    expect(await problems(swap(step(), COPY, ''))).toEqual([
      `associations: 6 of 6 earlier rows are gone (first: {"id":"${id(0x161)}"})`,
    ])
  })

  it('mutation: the rebuild that copies live rows only loses the soft-deleted ones', async () => {
    const live = swap(step(), COPY, `${COPY.slice(0, -1)} WHERE deleted_at IS NULL;`)
    expect(await problems(live)).toEqual([`associations: 2 of 6 earlier rows are gone (first: {"id":"${id(0x162)}"})`])
  })
})

// ---------------------------------------------------------------------------------------------------------------------
// 135.63: the named objects the harness does not compare.

const INDEX = (name: string, rest: string) => `CREATE INDEX ${name} ${rest}`
const ABORT = "BEGIN\n  SELECT RAISE(ABORT, 'append_only');\nEND"

/** name -> the exact `sqlite_master.sql` it must have after `0002`. */
const OBJECTS: Record<string, string> = {
  idx_associations_live_unique:
    'CREATE UNIQUE INDEX idx_associations_live_unique ON associations (a_type, a_id, b_type, b_id, relation) WHERE deleted_at IS NULL',
  idx_associations_a: INDEX('idx_associations_a', 'ON associations (a_type, a_id) WHERE deleted_at IS NULL'),
  idx_associations_b: INDEX('idx_associations_b', 'ON associations (b_type, b_id) WHERE deleted_at IS NULL'),
  record_links:
    'CREATE VIEW record_links AS\n' +
    'SELECT id AS association_id, a_type AS type, a_id AS record_id, b_type AS linked_type, b_id AS linked_id, relation, created_by, created_at\n' +
    'FROM associations WHERE deleted_at IS NULL\n' +
    'UNION ALL\n' +
    'SELECT id, b_type, b_id, a_type, a_id, relation, created_by, created_at\n' +
    'FROM associations WHERE deleted_at IS NULL',
  idx_interactions_external_ref_unique:
    'CREATE UNIQUE INDEX idx_interactions_external_ref_unique ON interactions (channel, external_ref) WHERE external_ref IS NOT NULL AND deleted_at IS NULL',
  interactions_append_only: `CREATE TRIGGER interactions_append_only BEFORE UPDATE ON interactions\nWHEN old.origin = 'captured' OR new.origin <> old.origin\n${ABORT}`,
  interactions_no_delete: `CREATE TRIGGER interactions_no_delete BEFORE DELETE ON interactions\n${ABORT}`,
  interaction_participants_append_only: `CREATE TRIGGER interaction_participants_append_only BEFORE UPDATE ON interaction_participants\n${ABORT}`,
  interaction_participants_captured_kept: `CREATE TRIGGER interaction_participants_captured_kept BEFORE DELETE ON interaction_participants\nWHEN (SELECT origin FROM interactions WHERE id = old.interaction_id) = 'captured'\n${ABORT}`,
}
/** The indexes of `interactions` and `interaction_participants` that `0002` does not touch. */
const UNTOUCHED = [
  'idx_interactions_message_unique',
  'idx_interactions_occurred',
  'idx_interactions_thread_occurred',
  'idx_interaction_participants_unique',
  'idx_interaction_participants_identity',
]

const master = async (d1: D1Like): Promise<Record<string, string>> => {
  const { results } = await d1
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL AND type <> 'table' AND (tbl_name IN ('associations', 'interactions', 'interaction_participants') OR name = 'record_links')",
    )
    .all()
  return Object.fromEntries((results as { name: string; sql: string }[]).map((r) => [r.name, r.sql]))
}

/** The database built at genesis, then the step (statement by statement, in one batch). */
const upgraded = async <T>(sql: string, read: (d1: D1Like) => Promise<T>): Promise<T> =>
  withLocalD1(
    ['DB'],
    async ({ bindings }) => {
      const d1 = bindings.DB!
      await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
      const statements = splitStatements(sql)
      if (statements.length > 0) await d1.batch(statements.map((s) => d1.prepare(s)))
      return read(d1)
    },
    { migrate: false },
  )

/** The names of `OBJECTS` that are absent or defined otherwise. */
const wrong = async (d1: D1Like): Promise<string[]> => {
  const live = await master(d1)
  return Object.keys(OBJECTS).filter((name) => live[name] !== OBJECTS[name])
}

describe('the indexes, view and triggers after 0002 (135.63)', () => {
  it('each exists with its definition, and the untouched indexes are as genesis wrote them', async () => {
    const before = await upgraded('', master)
    await upgraded(step(), async (d1) => {
      expect(await wrong(d1)).toEqual([])
      const live = await master(d1)
      expect(Object.keys(live).sort()).toEqual([...Object.keys(OBJECTS), ...UNTOUCHED].sort())
      for (const name of UNTOUCHED) expect(live[name], name).toBe(before[name])
    })
  })

  it('association_relations exists, seeded related_to, and associations has its key and no CHECK on relation', async () => {
    await upgraded(step(), async (d1) => {
      expect((await d1.prepare('SELECT relation FROM association_relations').all()).results).toEqual([
        { relation: 'related_to' },
      ])
      const { results } = await d1.prepare("SELECT sql FROM sqlite_master WHERE name = 'associations'").all()
      const sql = (results as { sql: string }[])[0]!.sql
      expect(sql).toContain(
        'CONSTRAINT associations_relation_fk FOREIGN KEY (relation) REFERENCES association_relations (relation)',
      )
      expect(sql).not.toMatch(/CONSTRAINT associations_relation CHECK/)
    })
  })

  // The four interaction triggers and the rest: a step that omits one recreation is reported by that name alone. The participants' update trigger is
  // genesis's and untouched, so its mutation drops it.
  it.each(Object.keys(OBJECTS))('mutation: a step without %s is caught', async (name) => {
    const statements = splitStatements(step())
    const creates = new RegExp(`^CREATE (UNIQUE )?(INDEX|TRIGGER|VIEW) ${name}\\b`)
    const kept = statements.filter((s) => !creates.test(s))
    if (name === 'interaction_participants_append_only') kept.push(`DROP TRIGGER ${name}`)
    else expect(statements.length - kept.length, `0002 creates ${name} once`).toBe(1)
    await upgraded(`${kept.join(';\n')};`, async (d1) => {
      expect(await wrong(d1)).toEqual([name])
    })
  })
})

describe('the manifest (D23)', () => {
  it('reads a database without 0002 as behind, and one with it as current', async () => {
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
