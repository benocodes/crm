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

// [[DX1015]] D2: `0010` over a populated database holding an agent of every kind: an API-key agent, an agent account, a delegated agent and a form's agent.
// It adds `agents.automation_name` (NULL on every row), a CHECK of the automation-name rule and a partial unique index.
const THROUGH = '0009_connection_sync_streams.sql'
const STEP_NAME = '0010_agent_automation_name.sql'
const step = () => readFileSync(join(MIGRATIONS_DIR, STEP_NAME), 'utf-8')

const id = (n: number) => `0190b2c4-0000-7000-8000-${n.toString(16).padStart(12, '0')}`
const USER = id(0xb001)
const AT = '2026-10-22T09:00:00.000Z'
const AGENTS = { apiKey: id(0xa1), account: id(0xa2), delegated: id(0xa3), form: id(0xa4), spare: id(0xa5) }

const SEED = `${readFileSync(new URL('./test/fixtures/upgrade-seed.sql', import.meta.url), 'utf-8')}
INSERT INTO users (id, created_at, updated_at, email, name, auth_provider, auth_subject, email_verified) VALUES ('${USER}', '${AT}', '${AT}', 'u@fixture.test', NULL, NULL, NULL, 1);
INSERT INTO principals (id, kind, created_at) VALUES ('${AGENTS.apiKey}', 'agent', '${AT}'), ('${AGENTS.account}', 'agent', '${AT}'), ('${AGENTS.delegated}', 'agent', '${AT}'), ('${AGENTS.form}', 'agent', '${AT}'), ('${AGENTS.spare}', 'agent', '${AT}');
INSERT INTO agents (id, name, delegated_by, scopes, disabled_at, auth_provider, auth_subject, auth_client_id, consented_scopes, created_by, created_at, updated_at) VALUES
  ('${AGENTS.apiKey}', 'Lead Followup', NULL, '["contacts:read"]', NULL, NULL, NULL, NULL, NULL, '${USER}', '${AT}', '${AT}'),
  ('${AGENTS.account}', 'Account agent', NULL, '[]', NULL, 'better-auth', 'sub-1', NULL, NULL, '${USER}', '${AT}', '${AT}'),
  ('${AGENTS.delegated}', 'Connector', '${USER}', '["contacts:read"]', NULL, 'better-auth', NULL, 'client-1', '["contacts:read"]', '${USER}', '${AT}', '${AT}'),
  ('${AGENTS.form}', 'Contact form', NULL, '[]', '${AT}', NULL, NULL, NULL, NULL, '${USER}', '${AT}', '${AT}'),
  ('${AGENTS.spare}', 'Spare', NULL, '[]', NULL, NULL, NULL, NULL, NULL, '${USER}', '${AT}', '${AT}');
`

const options = (sql: string): UpgradeOptions => ({
  through: THROUGH,
  seed: SEED,
  step: { name: STEP_NAME, sql },
  touches: ['agents'],
  // `forms` is the only table the seed leaves empty that references `agents`; the form's agent is the row `AGENTS.form`, which `agents` itself compares.
  allowEmpty: ['forms'],
  backfill: { agents: { automation_name: () => null } },
})

const rows = async <T = Record<string, unknown>>(d1: D1Like, sql: string) =>
  ((await d1.prepare(sql).all()).results ?? []) as T[]

const upgraded = async <T>(read: (d1: D1Like) => Promise<T>): Promise<T> =>
  withLocalD1(
    ['DB'],
    async ({ bindings }) => {
      const d1 = bindings.DB!
      await buildMigrationPrefix(d1, MIGRATIONS_DIR, THROUGH)
      await d1.batch(splitStatements(SEED).map((s) => d1.prepare(s)))
      await d1.batch(splitStatements(step()).map((s) => d1.prepare(s)))
      return read(d1)
    },
    { migrate: false },
  )

const refusal = (d1: D1Like, id: string, value: string | null) =>
  d1
    .prepare('UPDATE agents SET automation_name = ? WHERE id = ?')
    .bind(value, id)
    .run()
    .then(
      () => null,
      (err: Error) => err.message,
    )

describe('0010 over a populated database (D2)', () => {
  it('keeps every agent of every kind and sets automation_name NULL everywhere', async () => {
    const report = await proveUpgrade(options(step()))
    expect(report.compared).toMatchObject({ agents: 5 })
  })

  it('refuses names outside the rule and accepts names inside it', async () => {
    await upgraded(async (d1) => {
      for (const bad of ['Lead', '1a', 'a_b', 'a'.repeat(41), '', '-a', 'a b'])
        expect(await refusal(d1, AGENTS.apiKey, bad), JSON.stringify(bad)).toMatch(/agents_automation_name/)
      for (const good of ['a', 'lead-followup', 'a'.repeat(40), 'a1-2'])
        expect(await refusal(d1, AGENTS.apiKey, good), good).toBeNull()
    })
  })

  it('refuses a second holder of a name while any number of NULLs coexist', async () => {
    await upgraded(async (d1) => {
      expect(await refusal(d1, AGENTS.apiKey, 'lead')).toBeNull()
      expect(await refusal(d1, AGENTS.account, 'lead')).toMatch(/UNIQUE|idx_agents_automation_name_unique/)
      expect(await refusal(d1, AGENTS.account, 'other')).toBeNull()
      expect(await refusal(d1, AGENTS.apiKey, null)).toBeNull()
      expect(await refusal(d1, AGENTS.account, 'lead')).toBeNull()
      expect(await rows(d1, 'SELECT count(*) AS n FROM agents WHERE automation_name IS NULL')).toEqual([{ n: 4 }])
      expect(await rows(d1, 'PRAGMA foreign_key_check')).toEqual([])
      expect(await rows(d1, 'PRAGMA quick_check')).toEqual([{ quick_check: 'ok' }])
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

  it('mutation: a non-NULL default fails the step (every row would hold one name)', async () => {
    const sql = step().replace('ADD COLUMN automation_name TEXT', "ADD COLUMN automation_name TEXT DEFAULT 'x'")
    expect((await problems(sql))[0]).toMatch(/UNIQUE constraint failed: agents\.automation_name/)
  })
})

describe('the manifest (D23)', () => {
  it('reads a database without 0010 as behind, and one with it as current', async () => {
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
