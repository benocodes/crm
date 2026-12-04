import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { readMigrationState } from './migration-state.js'
import { MIGRATIONS } from './migrations-manifest.js'
import {
  MIGRATIONS_DIR,
  buildMigrationPrefix,
  proveUpgrade,
  recordMigrations,
  splitStatements,
  withLocalD1,
} from './test/index.js'

// [[CORE875]] D17 ([[CORE135]] D22): `0005` over a populated database: contacts (one merged away), identities, companies, deals, tasks and notes (some
// soft-deleted), a connection, captured mail and events. It changes no earlier row, answers every search as before, leaves the three new tables empty,
// turns on `secure-delete` on the five search indexes, and creates exactly the objects pinned below.
const THROUGH = '0004_purge_schema.sql'
const STEP_NAME = '0005_erasure_schema.sql'
const step = () => readFileSync(join(MIGRATIONS_DIR, STEP_NAME), 'utf-8')

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const USER = id(0xb001)
const AT = '2026-10-22T09:00:00.000Z'
const GONE = '2026-10-23T10:30:00.000Z'
const CONNECTION = id(0x201)
const FILE = id(0x141)
const MESSAGE = id(0xf2)
const THREAD = id(0xf1)

const SEED = `${readFileSync(new URL('./test/fixtures/upgrade-seed.sql', import.meta.url), 'utf-8')}
INSERT INTO users (id, created_at, updated_at, email, name, auth_provider, auth_subject, email_verified) VALUES ('${USER}', '${AT}', '${AT}', 'u@fixture.test', NULL, NULL, NULL, 1);
INSERT INTO companies (id, name, created_by, created_at, updated_at, deleted_at) VALUES ('${id(0xc2)}', 'Gone Company', '${USER}', '${AT}', '${GONE}', '${GONE}');
INSERT INTO pipelines (id, name, created_by, created_at, updated_at) VALUES ('${id(0x191)}', 'Sales', '${USER}', '${AT}', '${AT}');
INSERT INTO pipeline_stages (id, name, pipeline_id, kind, position, created_by, created_at, updated_at) VALUES ('${id(0x192)}', 'New', '${id(0x191)}', 'open', 0, '${USER}', '${AT}', '${AT}');
INSERT INTO deals (id, name, pipeline_id, stage_id, company_id, created_by, created_at, updated_at, deleted_at) VALUES
  ('${id(0x193)}', 'Fixture renewal', '${id(0x191)}', '${id(0x192)}', '${id(0xc1)}', '${USER}', '${AT}', '${AT}', NULL),
  ('${id(0x194)}', 'Gone deal', '${id(0x191)}', '${id(0x192)}', NULL, '${USER}', '${AT}', '${GONE}', '${GONE}');
INSERT INTO tasks (id, title, description, created_by, created_at, updated_at, deleted_at) VALUES
  ('${id(0x131)}', 'Fixture task', 'call Ada', '${USER}', '${AT}', '${AT}', NULL),
  ('${id(0x132)}', 'Gone task', NULL, '${USER}', '${AT}', '${GONE}', '${GONE}');
INSERT INTO notes (id, title, content, created_by, created_at, updated_at, deleted_at) VALUES
  ('${id(0x151)}', 'Fixture note', 'Ada likes tea', '${USER}', '${AT}', '${AT}', NULL),
  ('${id(0x152)}', NULL, 'Gone note', '${USER}', '${AT}', '${GONE}', '${GONE}');
INSERT INTO connections (id, provider, identity_id, owner_id, account_id, status, granted_scopes, connected_at, created_by, created_at, updated_at) VALUES ('${CONNECTION}', 'google', '${id(0xe1)}', '${USER}', 'acct-1', 'active', '[]', '${AT}', '${USER}', '${AT}', '${AT}');
INSERT INTO files (id, name, mime_type, size_bytes, sha256, storage_key, created_by, created_at) VALUES ('${FILE}', 'a.pdf', 'application/pdf', 3, '${'a'.repeat(64)}', 'blobs/a', '${USER}', '${AT}');
INSERT INTO message_attachments (id, message_id, file_id, position, type, inline, fetch_status, created_by, created_at) VALUES ('${id(0x202)}', '${MESSAGE}', '${FILE}', 0, 'file', 0, 'stored', '${USER}', '${AT}');
INSERT INTO message_sources (id, message_id, connection_id, provider_message_id, provider_thread_id, created_by, created_at) VALUES ('${id(0x203)}', '${MESSAGE}', '${CONNECTION}', 'p-1', 'pt-1', '${USER}', '${AT}');
INSERT INTO thread_sources (id, thread_id, connection_id, provider_thread_id, created_by, created_at) VALUES ('${id(0x204)}', '${THREAD}', '${CONNECTION}', 'pt-1', '${USER}', '${AT}');
INSERT INTO events (id, actor_id, type, resource_type, resource_id, "before", "after", created_at) VALUES
  ('${id(0x171)}', '${USER}', 'message.created', 'message', '${MESSAGE}', NULL, '{"preview":"Hello"}', '${AT}'),
  ('${id(0x172)}', '${USER}', 'contact.created', 'contact', '${id(0xd1)}', NULL, '{"name":"Ada Fixture"}', '${AT}');
`

const SEARCHES = ['contacts_search', 'companies_search', 'deals_search', 'tasks_search', 'notes_search'] as const
const NEW_TABLES = ['erasures', 'erasure_objects', 'erased_addresses'] as const

const rows = async <T = Record<string, unknown>>(d1: D1Like, sql: string, ...binds: unknown[]) =>
  ((
    await d1
      .prepare(sql)
      .bind(...binds)
      .all()
  ).results ?? []) as T[]
const apply = (d1: D1Like, text: string) => d1.batch(splitStatements(text).map((s) => d1.prepare(s)))

/** A database at 0004 holding the seed. */
const seeded = <T>(read: (d1: D1Like) => Promise<T>): Promise<T> =>
  withLocalD1(
    ['DB'],
    async ({ bindings }) => {
      const d1 = bindings.DB!
      await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
      await apply(d1, SEED)
      return read(d1)
    },
    { migrate: false },
  )

const TERMS: Record<(typeof SEARCHES)[number], string> = {
  contacts_search: 'fixture',
  companies_search: 'acme',
  deals_search: 'renewal',
  tasks_search: 'fixture',
  notes_search: 'ada',
}
const searches = async (d1: D1Like) => {
  const out: Record<string, string[]> = {}
  for (const table of SEARCHES)
    out[table] = (
      await rows<{ id: string }>(d1, `SELECT id FROM ${table} WHERE ${table} MATCH ? ORDER BY id`, `"${TERMS[table]}"`)
    ).map((r) => r.id)
  return out
}

const ID_CHECK = (c: string) =>
  `length(${c}) = 36 AND ${c} NOT GLOB '*[^0-9a-f-]*' AND substr(${c}, 9, 1) = '-' AND substr(${c}, 14, 1) = '-' AND substr(${c}, 19, 1) = '-' AND substr(${c}, 24, 1) = '-'`
const STAMP = (c: string) => `coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', ${c}) = ${c}, 0)`
const ARRAY = (c: string) => `json_valid(${c}) AND json_type(${c}) = 'array'`
const stampColumn = (c: string, nullable = false) =>
  `  ${c} TEXT${nullable ? '' : ' NOT NULL'} CONSTRAINT erasures_${c}_timestamp CHECK (${nullable ? `${c} IS NULL OR (${STAMP(c)})` : STAMP(c)}),`
const guard = (table: string) =>
  `CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table}\nWHEN NOT EXISTS (SELECT 1 FROM purge_staged WHERE id = old.id)\nBEGIN\n  SELECT RAISE(ABORT, 'append_only');\nEND`

/** name -> the exact `sqlite_master.sql` of every object `0005` creates. */
const OBJECTS: Record<string, string> = {
  erasures: [
    'CREATE TABLE erasures (',
    '  id TEXT PRIMARY KEY NOT NULL',
    `    CONSTRAINT erasures_id_uuid CHECK (${ID_CHECK('id')}),`,
    '  contact_id TEXT NOT NULL',
    `    CONSTRAINT erasures_contact_id_uuid CHECK (${ID_CHECK('contact_id')}),`,
    `  contact_ids TEXT NOT NULL CONSTRAINT erasures_contact_ids CHECK (${ARRAY('contact_ids')} AND json_array_length(contact_ids) > 0),`,
    `  identity_ids TEXT NOT NULL CONSTRAINT erasures_identity_ids CHECK (${ARRAY('identity_ids')}),`,
    "  status TEXT NOT NULL CONSTRAINT erasures_status CHECK (status IN ('queued', 'running', 'done')),",
    `  kept TEXT NOT NULL DEFAULT '[]' CONSTRAINT erasures_kept CHECK (${ARRAY('kept')}),`,
    `  erased_from_review TEXT NOT NULL DEFAULT '[]' CONSTRAINT erasures_erased_from_review CHECK (${ARRAY('erased_from_review')}),`,
    "  counts TEXT CONSTRAINT erasures_counts CHECK (counts IS NULL OR (json_valid(counts) AND json_type(counts) = 'object')),",
    "  progress TEXT NOT NULL DEFAULT '{}' CONSTRAINT erasures_progress CHECK (json_valid(progress) AND json_type(progress) = 'object'),",
    stampColumn('lease_until', true),
    '  lease_token TEXT,',
    '  last_error_code TEXT,',
    stampColumn('last_error_at', true),
    stampColumn('finished_at', true),
    '  created_by TEXT NOT NULL REFERENCES principals (id),',
    stampColumn('created_at'),
    stampColumn('updated_at'),
    "  CONSTRAINT erasures_contact_ids_first CHECK (coalesce(json_extract(contact_ids, '$[0]') = contact_id, 0)),",
    "  CONSTRAINT erasures_counts_when_done CHECK ((status = 'done') = (counts IS NOT NULL)),",
    "  CONSTRAINT erasures_finished_when_done CHECK ((status = 'done') = (finished_at IS NOT NULL))",
    ') STRICT',
  ].join('\n'),
  idx_erasures_unfinished_unique:
    "CREATE UNIQUE INDEX idx_erasures_unfinished_unique ON erasures (contact_id) WHERE status <> 'done'",
  erasure_objects: [
    'CREATE TABLE erasure_objects (',
    '  erasure_id TEXT NOT NULL,',
    '  "key" TEXT NOT NULL CONSTRAINT erasure_objects_key_length CHECK (length("key") BETWEEN 1 AND 1024),',
    "  kind TEXT NOT NULL CONSTRAINT erasure_objects_kind CHECK (kind IN ('message_prefix', 'blob')),",
    '  PRIMARY KEY (erasure_id, "key"),',
    '  CONSTRAINT erasure_objects_erasure_fk FOREIGN KEY (erasure_id) REFERENCES erasures (id)',
    ') STRICT',
  ].join('\n'),
  erased_addresses: [
    'CREATE TABLE erased_addresses (',
    "  hash TEXT PRIMARY KEY NOT NULL CONSTRAINT erased_addresses_hash CHECK (length(hash) = 64 AND hash NOT GLOB '*[^0-9a-f]*'),",
    '  erasure_id TEXT NOT NULL,',
    `  created_at TEXT NOT NULL CONSTRAINT erased_addresses_created_at_timestamp CHECK (${STAMP('created_at')}),`,
    '  CONSTRAINT erased_addresses_erasure_fk FOREIGN KEY (erasure_id) REFERENCES erasures (id)',
    ') STRICT',
  ].join('\n'),
  contacts_no_delete: guard('contacts'),
  identities_no_delete: guard('identities'),
}

const master = async (d1: D1Like): Promise<Record<string, string>> =>
  Object.fromEntries(
    (await rows<{ name: string; sql: string }>(d1, 'SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL')).map(
      (r) => [r.name, r.sql],
    ),
  )

describe('0005 over a populated database (D22)', () => {
  it('keeps every earlier row and column, and leaves no catalogue problem', async () => {
    const report = await proveUpgrade({
      through: THROUGH,
      seed: SEED,
      step: { name: STEP_NAME, sql: step() },
      touches: ['contacts', 'identities'],
    })
    expect(report.foreignKeys).toBe(1)
    expect(report.compared).toMatchObject({
      contacts: 3,
      identities: 2,
      companies: 2,
      deals: 2,
      tasks: 2,
      notes: 2,
      events: 2,
      messages: 2,
      connections: 1,
      action_requests: 1,
    })
  })

  it('answers every search as before, leaves the new tables empty, secure-delete on, and a sound database', async () => {
    await seeded(async (d1) => {
      const before = await searches(d1)
      for (const table of SEARCHES) expect(before[table], `${table} answers a live term`).not.toEqual([])
      await apply(d1, step())
      expect(await searches(d1)).toEqual(before)
      for (const table of NEW_TABLES) expect(await rows(d1, `SELECT * FROM ${table}`), table).toEqual([])
      for (const table of SEARCHES)
        expect(await rows(d1, `SELECT v FROM ${table}_config WHERE k = 'secure-delete'`), table).toEqual([{ v: 1 }])
      expect(await rows(d1, 'PRAGMA foreign_key_check')).toEqual([])
      expect(await rows(d1, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }])
    })
  })

  it('creates exactly these objects with exactly this SQL, and changes no other', async () => {
    await seeded(async (d1) => {
      const before = await master(d1)
      await apply(d1, step())
      const live = await master(d1)
      for (const [name, sql] of Object.entries(OBJECTS)) expect(live[name], name).toBe(sql)
      const changed = Object.keys(live)
        .filter((name) => live[name] !== before[name] && !name.startsWith('sqlite_'))
        .sort()
      expect(changed).toEqual(Object.keys(OBJECTS).sort())
      expect(Object.keys(before).filter((name) => !(name in live))).toEqual([])
    })
  })

  it('applies to an empty database at 0004', async () => {
    await withLocalD1(
      ['DB'],
      async ({ bindings }) => {
        const d1 = bindings.DB!
        await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
        await apply(d1, step())
        for (const table of NEW_TABLES) expect(await rows(d1, `SELECT * FROM ${table}`), table).toEqual([])
        for (const table of SEARCHES)
          expect(await rows(d1, `SELECT v FROM ${table}_config WHERE k = 'secure-delete'`), table).toEqual([{ v: 1 }])
        expect(await rows(d1, 'PRAGMA foreign_key_check')).toEqual([])
        expect(await rows(d1, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }])
      },
      { migrate: false },
    )
  })
})

describe('the manifest (D23)', () => {
  it('names 0005 with the hash of the file', () => {
    const sha256 = createHash('sha256').update(step()).digest('hex')
    expect(MIGRATIONS.find((m) => m.name === STEP_NAME)).toEqual({ name: STEP_NAME, sha256 })
  })

  it('reads a database without 0005 as behind, and one with it as current', async () => {
    await withLocalD1(
      ['DB'],
      async ({ bindings }) => {
        const d1 = bindings.DB!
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
