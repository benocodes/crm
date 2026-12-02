import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { meOperation } from '../account/operations.js'
import { lookupUser } from './first-sight.js'
import type { Actor } from './types.js'
import { ScopeSet } from '../scopes.js'
import { openD1Engine, type Engine } from '../test/engines.js'

// [[CORE796]] D7 (code half): `me.get` (copy-based), first sight's lookup and the directory sync's two membership reads no longer join `memberships.organization_id`
// to `organizations`: the one organisation row stands for the join. The answers, including the empty states, are those of the join. The directory sync's own
// states (repair of a new, a known and a removed member; reconcile) are `directory.storage.integration.d1.test.ts`; this file holds the two reads that suite does not reach with an empty organisation.
let e: Engine
beforeAll(async () => {
  e = await openD1Engine()
})
afterAll(async () => {
  await e.close()
})
beforeEach(async () => {
  await e.reset()
})

const me = async (userId: string) => {
  const env = {
    actor: { kind: 'user', id: userId } as Actor,
    organizationId: e.organizationId,
    scopes: ScopeSet.parse([]),
    now: new Date('2026-12-02T10:00:00.000Z'),
  }
  return (await e.runAs({ kind: 'account', actorId: userId }, meOperation(env as never))).value
}
const claim = { provider: 'clerk', subject: 'user_engine_1', organizationExternalId: 'org_engine' }

describe('me.get, copy-based', () => {
  it('names the one organisation and the live membership role', async () => {
    const r = await me(e.userId)
    const [org] = await e.rows('organizations')
    expect(r.memberships).toEqual([{ organization_id: e.organizationId, organization_name: org!.name, role: 'owner' }])
    expect(r.active_organization).toMatchObject({ id: e.organizationId, role: 'owner' })
  })

  it('a user with no live membership has none and no active organisation', async () => {
    const { userId } = await e.seedMember('member', { subject: 'solo' })
    await e
      .d1!.prepare('update memberships set deleted_at = ? where user_id = ?')
      .bind('2026-12-01T00:00:00.000Z', userId)
      .run()
    const r = await me(userId)
    expect([r.memberships, r.active_organization]).toEqual([[], null])
  })

  it('a deployment with no organizations row yet answers no memberships', async () => {
    await e.d1!.prepare('pragma foreign_keys = off').run()
    await e.d1!.prepare('delete from organizations').run()
    const r = await me(e.userId)
    expect([r.memberships, r.active_organization]).toEqual([[], null])
  })
})

describe('first sight lookup', () => {
  it('finds the latest membership of the linked organisation', async () => {
    expect(await lookupUser(e.binding, claim)).toMatchObject({
      userId: e.userId,
      linkedOrganizationId: e.organizationId,
      latestMembership: { role: 'owner', deletedAt: null },
    })
  })

  it('a claim naming no organisation row finds no membership (the join found none)', async () => {
    expect(await lookupUser(e.binding, { ...claim, organizationExternalId: 'org_other' })).toEqual({
      userId: e.userId,
      linkedOrganizationId: null,
      latestMembership: null,
    })
  })

  it('a user with no membership row has none; a removed member shows the removal', async () => {
    const { userId } = await e.seedMember('member', { subject: 'solo' })
    await e.d1!.prepare('delete from memberships where user_id = ?').bind(userId).run()
    expect(await lookupUser(e.binding, { ...claim, subject: 'solo' })).toMatchObject({
      linkedOrganizationId: e.organizationId,
      latestMembership: null,
    })
    const removed = await e.seedMember('member', { subject: 'gone' })
    await e
      .d1!.prepare('update memberships set deleted_at = ? where user_id = ?')
      .bind('2026-12-01T00:00:00.000Z', removed.userId)
      .run()
    const login = await lookupUser(e.binding, { ...claim, subject: 'gone' })
    expect(login!.latestMembership!.deletedAt).toBeInstanceOf(Date)
  })
})
