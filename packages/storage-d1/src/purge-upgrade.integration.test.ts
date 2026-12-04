import { createHash } from 'node:crypto'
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

// [[CHN858]] ([[CHN857]] D19, [[CORE135]] D22): `0004` over a populated database: captured rows, their sources, files, a logged interaction and events. It
// changes no earlier row, adds `events.scrubbed_at` (NULL on every earlier event), leaves the three new tables empty, and creates or recreates exactly
// the objects pinned below.
const THROUGH = '0003_do_not_contact.sql'
const STEP_NAME = '0004_purge_schema.sql'
const step = () => readFileSync(join(MIGRATIONS_DIR, STEP_NAME), 'utf-8')

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const USER = id(0xb001)
const AT = '2026-10-22T09:00:00.000Z'
const CONNECTION = id(0x201)
const FILE = id(0x141)
const ATTACHMENT = id(0x202)
const MESSAGE = id(0xf2)
const THREAD = id(0xf1)
const LOGGED = id(0x103)

// The harness fixture seed (contacts, identities, one thread with two messages and captured interactions with participants, an action request anchored to
// them, associations), then a connection with message and thread sources, a stored attachment with its file, a logged interaction with a participant and events
// carrying content.
const SEED = `${readFileSync(new URL('./test/fixtures/upgrade-seed.sql', import.meta.url), 'utf-8')}
INSERT INTO users (id, created_at, updated_at, email, name, auth_provider, auth_subject, email_verified) VALUES ('${USER}', '${AT}', '${AT}', 'u@fixture.test', NULL, NULL, NULL, 1);
INSERT INTO connections (id, provider, identity_id, owner_id, account_id, status, granted_scopes, connected_at, created_by, created_at, updated_at) VALUES ('${CONNECTION}', 'google', '${id(0xe1)}', '${USER}', 'acct-1', 'active', '[]', '${AT}', '${USER}', '${AT}', '${AT}');
INSERT INTO files (id, name, mime_type, size_bytes, sha256, storage_key, created_by, created_at) VALUES ('${FILE}', 'a.pdf', 'application/pdf', 3, '${'a'.repeat(64)}', 'blobs/a', '${USER}', '${AT}');
INSERT INTO message_attachments (id, message_id, file_id, position, type, inline, fetch_status, created_by, created_at) VALUES ('${ATTACHMENT}', '${MESSAGE}', '${FILE}', 0, 'file', 0, 'stored', '${USER}', '${AT}');
INSERT INTO message_sources (id, message_id, connection_id, provider_message_id, provider_thread_id, created_by, created_at) VALUES ('${id(0x203)}', '${MESSAGE}', '${CONNECTION}', 'p-1', 'pt-1', '${USER}', '${AT}');
INSERT INTO thread_sources (id, thread_id, connection_id, provider_thread_id, created_by, created_at) VALUES ('${id(0x204)}', '${THREAD}', '${CONNECTION}', 'pt-1', '${USER}', '${AT}');
INSERT INTO interactions (id, kind, channel, direction, occurred_at, origin, created_by, created_at, updated_at) VALUES ('${LOGGED}', 'call', 'phone', 'outbound', '${AT}', 'logged', '${USER}', '${AT}', '${AT}');
INSERT INTO interaction_participants (id, interaction_id, identity_id, role, created_by, created_at) VALUES ('${id(0x114)}', '${LOGGED}', '${id(0xe1)}', 'to', '${USER}', '${AT}');
INSERT INTO events (id, actor_id, type, resource_type, resource_id, "before", "after", created_at) VALUES
  ('${id(0x171)}', '${USER}', 'message.created', 'message', '${MESSAGE}', NULL, '{"preview":"Hello"}', '${AT}'),
  ('${id(0x172)}', '${USER}', 'thread.created', 'thread', '${THREAD}', NULL, '{"subject":"Hello"}', '${AT}'),
  ('${id(0x173)}', '${USER}', 'interaction.updated', 'interaction', '${LOGGED}', '{"summary":"a"}', '{"summary":"b"}', '2026-10-23T10:30:00.000Z');
`

const TOUCHES = [
  'events',
  'messages',
  'threads',
  'message_attachments',
  'message_sources',
  'thread_sources',
  'files',
  'interactions',
  'interaction_participants',
]
const options = (sql: string): UpgradeOptions => ({
  through: THROUGH,
  seed: SEED,
  step: { name: STEP_NAME, sql },
  touches: TOUCHES,
  backfill: { events: { scrubbed_at: () => null } },
})

/** `text` with `from` replaced by `to`; throws when `from` is not there, so a mutation can never be the unchanged text. */
function swap(text: string, from: string, to: string): string {
  if (!text.includes(from)) throw new Error(`the migration no longer holds: ${from}`)
  return text.replace(from, () => to)
}

/** The database built at 0003 with the seed, then the step (statement by statement, in one batch). */
const upgraded = async <T>(sql: string, read: (d1: D1Like) => Promise<T>): Promise<T> =>
  withLocalD1(
    ['DB'],
    async ({ bindings }) => {
      const d1 = bindings.DB!
      await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
      await d1.batch(splitStatements(SEED).map((s) => d1.prepare(s)))
      await d1.batch(splitStatements(sql).map((s) => d1.prepare(s)))
      return read(d1)
    },
    { migrate: false },
  )

const rows = async <T = Record<string, unknown>>(d1: D1Like, sql: string) =>
  ((await d1.prepare(sql).all()).results ?? []) as T[]

const ID_CHECK = (c: string) =>
  `length(${c}) = 36 AND ${c} NOT GLOB '*[^0-9a-f-]*' AND substr(${c}, 9, 1) = '-' AND substr(${c}, 14, 1) = '-' AND substr(${c}, 19, 1) = '-' AND substr(${c}, 24, 1) = '-'`
const STAMP = (c: string) => `coalesce(strftime('%Y-%m-%dT%H:%M:%fZ', ${c}) = ${c}, 0)`
const ABORT = "BEGIN\n  SELECT RAISE(ABORT, 'append_only');\nEND"
const STAGED = 'NOT EXISTS (SELECT 1 FROM purge_staged WHERE id = old.id)'
const guard = (table: string) => `CREATE TRIGGER ${table}_no_delete BEFORE DELETE ON ${table}\nWHEN ${STAGED}\n${ABORT}`

/** name -> the exact `sqlite_master.sql` of every object `0004` creates or recreates. */
const OBJECTS: Record<string, string> = {
  purge_staged: `CREATE TABLE purge_staged (\n  id TEXT PRIMARY KEY NOT NULL\n    CONSTRAINT purge_staged_id_uuid CHECK (${ID_CHECK('id')})\n) STRICT`,
  connection_purges: [
    'CREATE TABLE connection_purges (',
    '  id TEXT PRIMARY KEY NOT NULL',
    `    CONSTRAINT connection_purges_id_uuid CHECK (${ID_CHECK('id')}),`,
    '  provider TEXT NOT NULL,',
    '  account_id TEXT NOT NULL CONSTRAINT connection_purges_account_id CHECK (length(account_id) > 0),',
    '  connection_id TEXT NOT NULL,',
    '  mailbox TEXT NOT NULL,',
    "  status TEXT NOT NULL CONSTRAINT connection_purges_status CHECK (status IN ('queued', 'running', 'done')),",
    "  counts TEXT CONSTRAINT connection_purges_counts CHECK (counts IS NULL OR (json_valid(counts) AND json_type(counts) = 'object')),",
    "  progress TEXT NOT NULL DEFAULT '{}' CONSTRAINT connection_purges_progress CHECK (json_valid(progress) AND json_type(progress) = 'object'),",
    `  lease_until TEXT CONSTRAINT connection_purges_lease_until_timestamp CHECK (lease_until IS NULL OR (${STAMP('lease_until')})),`,
    '  lease_token TEXT,',
    '  last_error_code TEXT,',
    `  last_error_at TEXT CONSTRAINT connection_purges_last_error_at_timestamp CHECK (last_error_at IS NULL OR (${STAMP('last_error_at')})),`,
    `  finished_at TEXT CONSTRAINT connection_purges_finished_at_timestamp CHECK (finished_at IS NULL OR (${STAMP('finished_at')})),`,
    '  created_by TEXT NOT NULL REFERENCES principals (id),',
    `  created_at TEXT NOT NULL CONSTRAINT connection_purges_created_at_timestamp CHECK (${STAMP('created_at')}),`,
    `  updated_at TEXT NOT NULL CONSTRAINT connection_purges_updated_at_timestamp CHECK (${STAMP('updated_at')}),`,
    "  CONSTRAINT connection_purges_counts_when_done CHECK ((status = 'done') = (counts IS NOT NULL)),",
    "  CONSTRAINT connection_purges_finished_when_done CHECK ((status = 'done') = (finished_at IS NOT NULL)),",
    '  CONSTRAINT connection_purges_provider_fk FOREIGN KEY (provider) REFERENCES connection_providers (provider),',
    '  CONSTRAINT connection_purges_connection_fk FOREIGN KEY (connection_id) REFERENCES connections (id)',
    ') STRICT',
  ].join('\n'),
  idx_connection_purges_unfinished_unique:
    "CREATE UNIQUE INDEX idx_connection_purges_unfinished_unique ON connection_purges (provider, account_id) WHERE status <> 'done'",
  connection_purge_objects: [
    'CREATE TABLE connection_purge_objects (',
    '  purge_id TEXT NOT NULL,',
    '  "key" TEXT NOT NULL CONSTRAINT connection_purge_objects_key_length CHECK (length("key") BETWEEN 1 AND 1024),',
    "  kind TEXT NOT NULL CONSTRAINT connection_purge_objects_kind CHECK (kind IN ('message_prefix', 'blob')),",
    '  PRIMARY KEY (purge_id, "key"),',
    '  CONSTRAINT connection_purge_objects_purge_fk FOREIGN KEY (purge_id) REFERENCES connection_purges (id)',
    ') STRICT',
  ].join('\n'),
  events_no_update: [
    'CREATE TRIGGER events_no_update BEFORE UPDATE ON events',
    'WHEN NOT (',
    '  EXISTS (SELECT 1 FROM purge_staged WHERE id = old.resource_id)',
    '  AND old.scrubbed_at IS NULL',
    '  AND new.scrubbed_at IS NOT NULL',
    '  AND new."before" IS NULL',
    '  AND new."after" IS NULL',
    '  AND new.seq IS old.seq',
    '  AND new.id IS old.id',
    '  AND new.actor_id IS old.actor_id',
    '  AND new.type IS old.type',
    '  AND new.resource_type IS old.resource_type',
    '  AND new.resource_id IS old.resource_id',
    '  AND new.created_at IS old.created_at',
    ')',
    ABORT,
  ].join('\n'),
  interactions_no_delete: guard('interactions'),
  interaction_participants_captured_kept: `CREATE TRIGGER interaction_participants_captured_kept BEFORE DELETE ON interaction_participants\nWHEN (SELECT origin FROM interactions WHERE id = old.interaction_id) = 'captured'\n  AND ${STAGED}\n${ABORT}`,
  messages_no_delete: guard('messages'),
  threads_no_delete: guard('threads'),
  message_attachments_no_delete: guard('message_attachments'),
  message_sources_no_delete: guard('message_sources'),
  thread_sources_no_delete: guard('thread_sources'),
  files_no_delete: guard('files'),
}

const master = async (d1: D1Like): Promise<Record<string, string>> =>
  Object.fromEntries(
    (await rows<{ name: string; sql: string }>(d1, 'SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL')).map(
      (r) => [r.name, r.sql],
    ),
  )

describe('0004 over a populated database (D22)', () => {
  it('keeps every earlier row and column, adds scrubbed_at NULL on every event, and leaves no catalogue problem', async () => {
    const report = await proveUpgrade(options(step()))
    expect(report.foreignKeys).toBe(1)
    expect(report.compared).toMatchObject({
      events: 3,
      messages: 2,
      threads: 1,
      message_attachments: 1,
      message_sources: 1,
      thread_sources: 1,
      files: 1,
      interactions: 3,
      interaction_participants: 4,
      connections: 1,
      action_requests: 1,
    })
  })

  it('leaves purge_staged and both purge tables empty, foreign keys and quick_check clean', async () => {
    await upgraded(step(), async (d1) => {
      for (const table of ['purge_staged', 'connection_purges', 'connection_purge_objects'])
        expect(await rows(d1, `SELECT * FROM ${table}`), table).toEqual([])
      expect(await rows(d1, 'SELECT count(*) AS n FROM events WHERE scrubbed_at IS NOT NULL')).toEqual([{ n: 0 }])
      expect(await rows(d1, 'SELECT "after" FROM events ORDER BY seq')).toEqual([
        { after: '{"preview":"Hello"}' },
        { after: '{"subject":"Hello"}' },
        { after: '{"summary":"b"}' },
      ])
      expect(await rows(d1, 'PRAGMA foreign_key_check')).toEqual([])
      expect(await rows(d1, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }])
    })
  })

  it('creates or recreates every object with exactly this SQL, and leaves events_no_delete as genesis wrote it', async () => {
    const before = await upgraded('SELECT 1;', master)
    await upgraded(step(), async (d1) => {
      const live = await master(d1)
      for (const [name, sql] of Object.entries(OBJECTS)) expect(live[name], name).toBe(sql)
      expect(live.events_no_delete).toBe(before.events_no_delete)
      expect(live.events).toContain(
        `scrubbed_at TEXT CONSTRAINT events_scrubbed_at_timestamp CHECK (scrubbed_at IS NULL OR (${STAMP('scrubbed_at')}))`,
      )
      // Every object that is new or changed is in OBJECTS, the events table aside (it gained a column).
      const changed = Object.keys(live)
        .filter((name) => live[name] !== before[name] && !name.startsWith('sqlite_') && name !== 'events')
        .sort()
      expect(changed).toEqual(Object.keys(OBJECTS).sort())
    })
  })

  const problems = async (sql: string) => {
    const outcome = await proveUpgrade(options(sql)).then(
      () => null,
      (err: unknown) => err,
    )
    expect(outcome, 'the proof passed').toBeInstanceOf(UpgradeProofError)
    return (outcome as UpgradeProofError).problems
  }

  it('mutation: a column default that is not NULL is not the stated backfill', async () => {
    const mutated = swap(
      step(),
      'ADD COLUMN scrubbed_at TEXT',
      "ADD COLUMN scrubbed_at TEXT DEFAULT '2026-01-01T00:00:00.000Z'",
    )
    expect(await problems(mutated)).toEqual([expect.stringContaining('events.scrubbed_at: the backfill differs')])
  })
})

describe('the manifest (D23)', () => {
  it('names 0004 with the hash of the file', () => {
    const sha256 = createHash('sha256').update(step()).digest('hex')
    expect(MIGRATIONS.find((m) => m.name === STEP_NAME)).toEqual({ name: STEP_NAME, sha256 })
  })

  it('reads a database without 0004 as behind, and one with it as current', async () => {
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
