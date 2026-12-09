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

// [[CORE929]] D17 ([[CORE919]], [[CORE135]] D22): `0006` over a populated database: a queued and a mid-run purge and a queued and a mid-run erasure (leases
// set). It adds `failures` (0) and `retry_at` (NULL) to both job tables, changes no earlier row or lease, and refuses a retry_at that is not a canonical
// timestamp and a negative failures count.
const THROUGH = '0005_erasure_schema.sql'
const STEP_NAME = '0006_job_back_off.sql'
const step = () => readFileSync(join(MIGRATIONS_DIR, STEP_NAME), 'utf-8')

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const USER = id(0xb001)
const AT = '2026-10-22T09:00:00.000Z'
const LEASE = '2026-10-22T09:20:00.000Z'
const CONNECTION = id(0x201)
const PURGES = { queued: id(0x301), running: id(0x302) }
const ERASURES = { queued: id(0x401), running: id(0x402) }

const SEED = `${readFileSync(new URL('./test/fixtures/upgrade-seed.sql', import.meta.url), 'utf-8')}
INSERT INTO users (id, created_at, updated_at, email, name, auth_provider, auth_subject, email_verified) VALUES ('${USER}', '${AT}', '${AT}', 'u@fixture.test', NULL, NULL, NULL, 1);
INSERT INTO connections (id, provider, identity_id, owner_id, account_id, status, granted_scopes, connected_at, created_by, created_at, updated_at) VALUES ('${CONNECTION}', 'google', '${id(0xe1)}', '${USER}', 'acct-1', 'active', '[]', '${AT}', '${USER}', '${AT}', '${AT}');
INSERT INTO connection_purges (id, provider, account_id, connection_id, mailbox, status, progress, lease_until, lease_token, last_error_code, last_error_at, created_by, created_at, updated_at) VALUES
  ('${PURGES.queued}', 'google', 'acct-1', '${CONNECTION}', 'a@fixture.test', 'queued', '{}', NULL, NULL, NULL, NULL, '${USER}', '${AT}', '${AT}'),
  ('${PURGES.running}', 'google', 'acct-2', '${CONNECTION}', 'b@fixture.test', 'running', '{"messages_removed":3}', '${LEASE}', 'run-a', 'object_store', '${AT}', '${USER}', '${AT}', '${AT}');
INSERT INTO erasures (id, contact_id, contact_ids, identity_ids, status, progress, lease_until, lease_token, last_error_code, last_error_at, created_by, created_at, updated_at) VALUES
  ('${ERASURES.queued}', '${id(0xd1)}', '["${id(0xd1)}"]', '[]', 'queued', '{}', NULL, NULL, NULL, NULL, '${USER}', '${AT}', '${AT}'),
  ('${ERASURES.running}', '${id(0xd2)}', '["${id(0xd2)}"]', '["${id(0xe2)}"]', 'queued', '{"phase":"objects"}', '${LEASE}', 'run-b', 'internal', '${AT}', '${USER}', '${AT}', '${AT}');
`

const rows = async <T = Record<string, unknown>>(d1: D1Like, sql: string, ...binds: unknown[]) =>
  ((
    await d1
      .prepare(sql)
      .bind(...binds)
      .all()
  ).results ?? []) as T[]
const apply = (d1: D1Like, text: string) => d1.batch(splitStatements(text).map((s) => d1.prepare(s)))
const TABLES = ['connection_purges', 'erasures'] as const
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

describe('0006 over a populated database (D22)', () => {
  it('keeps every earlier row, adds failures 0 and retry_at NULL, and leaves no catalogue problem', async () => {
    const report = await proveUpgrade({
      through: THROUGH,
      seed: SEED,
      step: { name: STEP_NAME, sql: step() },
      touches: [...TABLES],
      // The pending R2 keys of a job are not touched by this step.
      allowEmpty: ['connection_purge_objects', 'erasure_objects'],
      backfill: {
        connection_purges: { failures: () => 0, retry_at: () => null },
        erasures: { failures: () => 0, retry_at: () => null },
      },
    })
    expect(report.compared).toMatchObject({ connection_purges: 2, erasures: 2 })
  })

  it('keeps every lease and error as it was, and both columns are 0 / null on every row', async () => {
    await seeded(async (d1) => {
      const was = Object.fromEntries(
        await Promise.all(
          TABLES.map(async (t) => [
            t,
            await rows(
              d1,
              `SELECT id, status, progress, lease_until, lease_token, last_error_code, last_error_at, updated_at FROM ${t} ORDER BY id`,
            ),
          ]),
        ),
      )
      await apply(d1, step())
      for (const t of TABLES) {
        expect(
          await rows(
            d1,
            `SELECT id, status, progress, lease_until, lease_token, last_error_code, last_error_at, updated_at FROM ${t} ORDER BY id`,
          ),
          t,
        ).toEqual(was[t])
        expect(await rows(d1, `SELECT failures, retry_at FROM ${t}`), t).toEqual([
          { failures: 0, retry_at: null },
          { failures: 0, retry_at: null },
        ])
        expect((await rows<{ name: string }>(d1, `PRAGMA table_info(${t})`)).map((c) => c.name).slice(-2), t).toEqual([
          'failures',
          'retry_at',
        ])
      }
      expect(await rows(d1, 'PRAGMA foreign_key_check')).toEqual([])
      expect(await rows(d1, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }])
    })
  })

  it.each(TABLES)('%s: refuses a retry_at that is not a canonical timestamp and a negative failures', async (t) => {
    await seeded(async (d1) => {
      await apply(d1, step())
      const refused = (set: string) =>
        d1
          .prepare(`UPDATE ${t} SET ${set} WHERE id = ?`)
          .bind(t === 'erasures' ? ERASURES.queued : PURGES.queued)
          .run()
          .then(
            () => null,
            (err: Error) => err.message,
          )
      expect(await refused("retry_at = '2026-12-04'")).toMatch(new RegExp(`${t}_retry_at_timestamp`))
      expect(await refused('failures = -1')).toMatch(new RegExp(`${t}_failures_non_negative`))
      expect(await refused("failures = 3, retry_at = '2026-12-04T10:00:00.000Z'")).toBeNull()
    })
  })

  it('applies to an empty database at 0005', async () => {
    await withLocalD1(
      ['DB'],
      async ({ bindings }) => {
        const d1 = bindings.DB!
        await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
        await apply(d1, step())
        for (const t of TABLES) expect(await rows(d1, `SELECT * FROM ${t}`), t).toEqual([])
        expect(await rows(d1, 'PRAGMA foreign_key_check')).toEqual([])
      },
      { migrate: false },
    )
  })
})

describe('the manifest (D23)', () => {
  it('names 0006 with the hash of the file', () => {
    const sha256 = createHash('sha256').update(step()).digest('hex')
    expect(MIGRATIONS.find((m) => m.name === STEP_NAME)).toEqual({ name: STEP_NAME, sha256 })
  })

  it('reads a database without 0006 as behind, and one with it as current', async () => {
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
