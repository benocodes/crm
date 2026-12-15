// [[AGT1045]] groups 1 (the refs), 3 (the reserved agent over the bindings) and the mint's own properties ([[AGT1043]] D5 to D7): `deploy-key.ts` over the instance's two real databases (Miniflare) behind a fake proxy that counts its opens and disposals.
import { createHash } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { seedDeployment } from '@vibase/storage-d1/test/seed'
import { openWorkerPair, type WorkerPair } from '../../../src/test/kit.js'
import { cleanup, controlSettings } from '../test-kit.js'
import type { InstanceSettings } from '../types.js'
import { deployRef, KEY_LIFETIME_MS } from './deploy-key.js'
import { type AutomationWorld, lead, makeAutomations } from './test-kit.js'

const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const OLD = '0190b2c4-0000-7000-8000-00000000c001'
const RECENT = '0190b2c4-0000-7000-8000-00000000c002'
const OTHER_OLD = '0190b2c4-0000-7000-8000-00000000c003'
let pair: WorkerPair
beforeAll(async () => void (pair = await openWorkerPair()), 60_000)
afterAll(() => pair.dispose())
beforeEach(async () => {
  await pair.reset()
  await seedDeployment(pair.d1, { organizationId: ORG, provider: 'better-auth', externalId: 'ba_1' })
})
afterEach(cleanup)

const rows = async (db: WorkerPair['d1'], text: string, ...binds: unknown[]) =>
  ((
    await db
      .prepare(text)
      .bind(...binds)
      .all()
  ).results ?? []) as Array<Record<string, any>>
const crm = (text: string, ...binds: unknown[]) => rows(pair.d1, text, ...binds)
const ctl = (text: string, ...binds: unknown[]) => rows(pair.control, text, ...binds)
const sha = (text: string) => createHash('sha256').update(text).digest('hex')

function open(): { w: AutomationWorld; keys: ReturnType<AutomationWorld['deps']['openDeployKeys']> } {
  const w = makeAutomations([lead()], { databases: { crm: pair.d1, control: pair.control } })
  return { w, keys: w.deps.openDeployKeys({ settings: controlSettings() as unknown as InstanceSettings, env: {} }) }
}

describe('group 1: the ref forms (D6), pure', () => {
  it.each([
    [{ build: false, sha: '0123456789abcdef0123456789abcdef01234567' }, 'cli 0123456'],
    [{ build: false, sha: null }, 'cli'],
    [
      { build: true, sha: '0123456789abcdef0123456789abcdef01234567' },
      'deploy 0123456789abcdef0123456789abcdef01234567',
    ],
    [{ build: true, sha: null }, 'deploy'],
  ])('%j is %s', (input, ref) => expect(deployRef(input)).toBe(ref))
})

describe('group 3: the reserved agent over the bindings (D5)', () => {
  it('the first mint creates the deploy agent (one agent.created, by the system principal) and the key belongs to it; a second mint creates nothing', async () => {
    const { w, keys } = open()
    const first = await keys.mint('cli abc1234')
    const agents = await crm("select id, name, reserved, scopes from agents where reserved = 'deploy'")
    expect(agents).toHaveLength(1)
    expect(agents[0]).toMatchObject({ id: first.agentId, name: 'vibase-deploy' })
    expect(await crm("select id from events where type = 'agent.created'")).toHaveLength(1)
    const system = (await crm("select id from principals where kind = 'system'"))[0]!.id
    expect(first.actorId).toBe(system)
    const second = await keys.mint('cli abc1234')
    expect(second.agentId).toBe(first.agentId)
    expect(second.id).not.toBe(first.id)
    expect(await crm("select id from agents where reserved = 'deploy'")).toHaveLength(1)
    expect(await crm("select id from events where type = 'agent.created'")).toHaveLength(1)
    expect(await ctl('select id from api_keys where agent_id = ?', first.agentId)).toHaveLength(2)
    // The proxy is opened for each call and disposed after it.
    expect(w.proxy.opened).toBe(2)
    expect(w.proxy.disposed).toBe(w.proxy.opened)
  })

  it('the key row holds the hash only, expires 30 minutes after the clock, and its audit row carries the ref and the system actor', async () => {
    const { w, keys } = open()
    const now = w.deps.now()
    const m = await keys.mint('deploy 0123456')
    const row = (await ctl('select * from api_keys where id = ?', m.id))[0]!
    expect(row).toMatchObject({
      agent_id: m.agentId,
      key_hash: sha(m.key),
      prefix: m.prefix,
      created_by: m.actorId,
      revoked_at: null,
    })
    expect(Date.parse(row.expires_at)).toBe(now + KEY_LIFETIME_MS)
    expect(m.key.startsWith('vk_')).toBe(true)
    const audit = (
      await ctl("select * from control_audit where target_id = ? and action = 'api_key.created'", m.id)
    )[0]!
    expect(audit.actor_id).toBe(m.actorId)
    expect(JSON.parse(audit.detail)).toEqual({
      agent_id: m.agentId,
      prefix: m.prefix,
      expires_at: row.expires_at,
      ref: 'deploy 0123456',
    })
    // Neither the key nor its hash is anywhere in the audit rows.
    const all = JSON.stringify(await ctl('select * from control_audit'))
    expect(all).not.toContain(m.key)
    expect(all).not.toContain(row.key_hash)
  })

  it('revoke sets revoked_at with one api_key.revoked row by the system principal; a second revoke is no error and no second row', async () => {
    const { keys } = open()
    const m = await keys.mint('cli')
    await keys.revoke(m)
    await keys.revoke(m)
    const row = (await ctl('select revoked_at from api_keys where id = ?', m.id))[0]!
    expect(row.revoked_at).not.toBeNull()
    const revoked = await ctl(
      "select actor_id from control_audit where target_id = ? and action = 'api_key.revoked'",
      m.id,
    )
    expect(revoked).toEqual([{ actor_id: m.actorId }])
  })

  it('the mint prunes the deploy agent keys revoked or expired over 90 days ago, and only those', async () => {
    const { w, keys } = open()
    const first = await keys.mint('cli')
    const day = 86_400_000
    const at = (days: number) => new Date(w.deps.now() - days * day).toISOString()
    const seed = async (id: string, agent: string, revoked: string | null) =>
      pair.control
        .prepare(
          'insert into api_keys (id, created_at, updated_at, agent_id, key_hash, prefix, revoked_at, expires_at, created_by) values (?, ?, ?, ?, ?, ?, ?, null, ?)',
        )
        .bind(id, at(100), at(100), agent, `h-${id}`, 'vk_x', revoked, first.actorId)
        .run()
    await seed(OLD, first.agentId, at(91))
    await seed(RECENT, first.agentId, at(89))
    await seed(OTHER_OLD, '0190b2c4-0000-7000-8000-00000000c004', at(200))
    await keys.mint('cli')
    const left = (await ctl('select id from api_keys')).map((r) => r.id)
    expect(left).not.toContain(OLD)
    expect(left).toEqual(expect.arrayContaining([RECENT, OTHER_OLD, first.id]))
  })

  it('the proxy is disposed when the call fails (no deployment marker), and the refusal names it', async () => {
    await pair.reset()
    const { w, keys } = open()
    await expect(keys.mint('cli')).rejects.toThrow(/not initialised/)
    expect(w.proxy.opened).toBe(1)
    expect(w.proxy.disposed).toBe(1)
    expect(await ctl('select id from api_keys')).toEqual([])
  })

  it('hasReserved reads the live CRM database: true with the column, false without it (last: the column stays dropped)', async () => {
    const { keys } = open()
    expect(await keys.hasReserved()).toBe(true)
    await pair.d1.prepare('drop index idx_agents_reserved_unique').run()
    await pair.d1.prepare('alter table agents drop column reserved').run()
    expect(await keys.hasReserved()).toBe(false)
  })
})
