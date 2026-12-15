import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { insertApiKey, openControlDb, pruneApiKeys, type NewApiKey } from './control-store.js'
import { openLocalD1, type LocalD1 } from './test/index.js'

// [[AGT1045]] group 4 (D7) and D6's `ref`: the control store's prune of the deploy agent's old key rows, and the `ref` an `api_key.created` audit row carries. Miniflare; `control_audit` refuses DELETE, so every test makes its own ids.
const ACTOR = '0190b2c4-0000-7000-8000-00000000b001'
const NOW = '2026-12-15T10:00:00.000Z'
const DAY = 86_400_000
const ago = (days: number) => new Date(new Date(NOW).getTime() - days * DAY).toISOString()
let local: LocalD1
let control: D1Like
beforeAll(async () => {
  local = await openLocalD1(['C'], { control: ['C'] })
  control = local.bindings.C!
})
afterAll(() => local.dispose())

let n = 0
const nextId = () => `0190b2c4-0000-7000-8000-${(++n).toString(16).padStart(12, '0')}`
const c = () => openControlDb(control)
const rows = async (text: string, ...binds: unknown[]) =>
  ((
    await control
      .prepare(text)
      .bind(...binds)
      .all()
  ).results ?? []) as Array<Record<string, any>>
const key = (over: Partial<NewApiKey> = {}): NewApiKey => ({
  id: nextId(),
  auditId: nextId(),
  actorId: ACTOR,
  agentId: nextId(),
  keyHash: `hash-${nextId()}`,
  prefix: 'vk_abcdefgh',
  expiresAt: null,
  now: NOW,
  ...over,
})
/** A key row as the deploy tooling leaves one: inserted, then stamped revoked and/or expired at the given times. */
async function seed(agentId: string, o: { revoked?: string | null; expires?: string | null; created?: string }) {
  const k = key({ agentId, now: o.created ?? NOW })
  expect(await insertApiKey(c(), k)).toBe('created')
  await control
    .prepare('update api_keys set revoked_at = ?, expires_at = ? where id = ?')
    .bind(o.revoked ?? null, o.expires ?? null, k.id)
    .run()
  return k
}
const present = async (id: string) => (await rows('select 1 from api_keys where id = ?', id)).length === 1
const auditCount = async () => Number((await rows('select count(*) as n from control_audit'))[0]!.n)

describe('group 4: the prune (D7)', () => {
  it('deletes the deploy agent rows revoked or expired 91 days ago; keeps 89 days, live keys and another agent', async () => {
    const deploy = nextId()
    const other = nextId()
    const revoked91 = await seed(deploy, { revoked: ago(91) })
    const expired91 = await seed(deploy, { expires: ago(91) })
    const revoked89 = await seed(deploy, { revoked: ago(89) })
    const expired89 = await seed(deploy, { expires: ago(89) })
    const live = await seed(deploy, { expires: plusDays(1) })
    const noExpiry = await seed(deploy, {})
    const otherOld = await seed(other, { revoked: ago(200) })
    const audits = await auditCount()
    expect(await pruneApiKeys(c(), { agentId: deploy, before: ago(90) })).toBe(2)
    expect(await present(revoked91.id)).toBe(false)
    expect(await present(expired91.id)).toBe(false)
    for (const k of [revoked89, expired89, live, noExpiry, otherOld]) expect(await present(k.id)).toBe(true)
    // No audit row is written or removed.
    expect(await auditCount()).toBe(audits)
  })

  it('deletes at most 500 a call, oldest first: of 501 seeded the newest stays', async () => {
    const deploy = nextId()
    const ids: string[] = []
    for (let i = 0; i < 501; i++) {
      // The created stamp orders the rows: i = 0 is the oldest.
      const created = new Date(new Date(ago(300)).getTime() + i * 1000).toISOString()
      ids.push((await seed(deploy, { revoked: ago(100), created })).id)
    }
    expect(await pruneApiKeys(c(), { agentId: deploy, before: ago(90) })).toBe(500)
    expect(await present(ids[500]!)).toBe(true)
    expect(await present(ids[0]!)).toBe(false)
    expect(await pruneApiKeys(c(), { agentId: deploy, before: ago(90) })).toBe(1)
    expect(await present(ids[500]!)).toBe(false)
  }, 60_000)

  it('an empty state is a no-op', async () => {
    const audits = await auditCount()
    expect(await pruneApiKeys(c(), { agentId: nextId(), before: ago(90) })).toBe(0)
    expect(await auditCount()).toBe(audits)
  })
})

describe('D6: the ref in the api_key.created audit detail', () => {
  it('a ref is written beside agent_id, prefix and expires_at; none leaves no ref key; never the key or its hash', async () => {
    const withRef = key({ ref: 'cli 1a2b3c4', expiresAt: ago(0) })
    const without = key()
    expect(await insertApiKey(c(), withRef)).toBe('created')
    expect(await insertApiKey(c(), without)).toBe('created')
    const detail = async (id: string) =>
      JSON.parse(
        (await rows("select detail from control_audit where target_id = ? and action = 'api_key.created'", id))[0]!
          .detail,
      )
    expect(await detail(withRef.id)).toEqual({
      agent_id: withRef.agentId,
      prefix: 'vk_abcdefgh',
      expires_at: withRef.expiresAt,
      ref: 'cli 1a2b3c4',
    })
    expect(await detail(without.id)).toEqual({ agent_id: without.agentId, prefix: 'vk_abcdefgh', expires_at: null })
  })
})

function plusDays(d: number) {
  return new Date(new Date(NOW).getTime() + d * DAY).toISOString()
}
