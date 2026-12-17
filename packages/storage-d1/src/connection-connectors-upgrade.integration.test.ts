import { existsSync, readFileSync } from 'node:fs'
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

// [[CHN1069]] D11 (1066.22): `0012` over a populated database holding connections of every state. It adds `connections.connector` and `connections.capabilities`
// (NULL on every earlier row), a CHECK per column and the both-or-neither CHECK between them.
const THROUGH = '0011_agent_reserved.sql'
const STEP_NAME = '0012_connection_connectors.sql'
// Empty while the file does not exist, so each case fails on what it asserts.
const step = () => {
  const path = join(MIGRATIONS_DIR, STEP_NAME)
  return existsSync(path) ? readFileSync(path, 'utf-8') : ''
}

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const USER = id(0xb001)
const T0 = '2026-10-22T09:00:00.000Z'
const LIVE = id(0x201)
const GONE = id(0x202)
const REAUTH = id(0x203)
const connection = (cid: string, n: number, status: string, deleted: boolean) =>
  `('${cid}', 'google', '${id(0xe1)}', '${USER}', 'acct-${n}', '${status}', '["openid","email"]', '${T0}', '${USER}', '${T0}', '${T0}', ${deleted ? `'${T0}'` : 'NULL'})`
const SEED = `${readFileSync(new URL('./test/fixtures/upgrade-seed.sql', import.meta.url), 'utf-8')}
INSERT INTO users (id, created_at, updated_at, email, name, auth_provider, auth_subject, email_verified) VALUES ('${USER}', '${T0}', '${T0}', 'u@fixture.test', NULL, NULL, NULL, 1);
INSERT INTO connections (id, provider, identity_id, owner_id, account_id, status, granted_scopes, connected_at, created_by, created_at, updated_at, deleted_at) VALUES
  ${[connection(LIVE, 1, 'active', false), connection(GONE, 2, 'active', true), connection(REAUTH, 3, 'reauth_required', false)].join(',\n  ')};
INSERT INTO connection_capture_labels (id, connection_id, label_id, created_at) VALUES ('${id(0x301)}', '${LIVE}', 'INBOX', '${T0}'), ('${id(0x302)}', '${LIVE}', 'SENT', '${T0}');
INSERT INTO connection_watches (connection_id, address, expires_at, created_by, created_at) VALUES ('${LIVE}', 'ada@fixture.test', '2026-11-12T00:00:00.000Z', '${USER}', '${T0}');
INSERT INTO connection_sync_streams (connection_id, stream, cursor, created_by, created_at) VALUES ('${LIVE}', 'mail', '10', '${USER}', '${T0}'), ('${REAUTH}', 'mail', '11', '${USER}', '${T0}');
`

const options = (sql: string): UpgradeOptions => ({
  through: THROUGH,
  seed: SEED,
  step: { name: STEP_NAME, sql },
  touches: ['connections'],
  allowEmpty: [
    'blocked_senders',
    'connection_purges',
    'calendar_event_sources',
    'message_sources',
    'thread_sources',
    'action_executions',
  ],
  backfill: { connections: { connector: () => null, capabilities: () => null } },
})

const rows = async <T = Record<string, unknown>>(d1: D1Like, sql: string) =>
  ((await d1.prepare(sql).all()).results ?? []) as T[]
const apply = async (d1: D1Like, text: string) => {
  const statements = splitStatements(text)
  if (statements.length > 0) await d1.batch(statements.map((s) => d1.prepare(s)))
}
const upgraded = <T>(read: (d1: D1Like) => Promise<T>, sql = step()): Promise<T> =>
  withLocalD1(
    ['DB'],
    async ({ bindings }) => {
      const d1 = bindings.DB!
      await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
      await apply(d1, SEED)
      await apply(d1, sql)
      return read(d1)
    },
    { migrate: false },
  )

/** What the database says about setting one connection's two columns (its message), null when it accepts. */
const set = (d1: D1Like, connector: string | null, capabilities: string | null, where = LIVE) =>
  d1
    .prepare('UPDATE connections SET connector = ?, capabilities = ? WHERE id = ?')
    .bind(connector, capabilities, where)
    .run()
    .then(
      () => null,
      (err: Error) => err.message,
    )

describe('0012 over a populated database (D11)', () => {
  it('keeps every connection of every state and its child rows, with connector and capabilities NULL', async () => {
    const report = await proveUpgrade(options(step()))
    expect(report.compared).toMatchObject({ connections: 3 })
  })

  it('refuses a row with only one of the two columns set, in either direction, and accepts both or neither', async () => {
    await upgraded(async (d1) => {
      expect(await set(d1, 'sandbox', null)).toMatch(/connections_connector_capabilities/)
      expect(await set(d1, null, '["capture"]')).toMatch(/connections_connector_capabilities/)
      expect(await set(d1, 'sandbox', '["capture","send"]')).toBeNull()
      expect(await set(d1, null, null)).toBeNull()
    })
  })

  it('refuses a capabilities value that is not a JSON array, and a connector id outside the id rule', async () => {
    await upgraded(async (d1) => {
      for (const bad of ['{"a":1}', '"capture"', 'capture', '5'])
        expect(await set(d1, 'sandbox', bad), bad).toMatch(/connections_capabilities/)
      for (const bad of ['', 'Sandbox', '1sandbox', 'sand_box', 'a'.repeat(33)])
        expect(await set(d1, bad, '["capture"]'), JSON.stringify(bad)).toMatch(/connections_connector/)
      expect(await set(d1, 'a'.repeat(32), '[]')).toBeNull()
      expect(await set(d1, 'zernio-dms', '["capture"]')).toBeNull()
    })
  })

  it('leaves the catalogue sound: foreign keys, quick_check and the live-account unique index', async () => {
    await upgraded(async (d1) => {
      expect(await rows(d1, 'PRAGMA foreign_key_check')).toEqual([])
      expect(await rows(d1, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }])
      const index = await rows<{ sql: string }>(
        d1,
        "SELECT sql FROM sqlite_master WHERE name = 'idx_connections_live_account'",
      )
      expect(index[0]?.sql).toMatch(/provider, account_id\) WHERE deleted_at IS NULL/)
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

  it('mutation: a non-NULL default fails the step (every earlier row would hold the marker)', async () => {
    const sql = step().replace('ADD COLUMN connector TEXT', "ADD COLUMN connector TEXT DEFAULT 'sandbox'")
    expect((await problems(sql)).join('\n')).toMatch(/the step failed: .*CHECK constraint failed/)
  })
})

describe('the manifest (D11)', () => {
  it('reads a database without 0012 as behind, and one with it as current', async () => {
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
