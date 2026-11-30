import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { seedMembership, seedPrincipal } from '@vibase/storage-d1/test/seed'
import { uuidv7 } from '@vibase/storage'
import {
  PASSWORD,
  betterAuthWorker,
  dump,
  invite,
  resetClaimable,
  rows,
  signInWithToken,
  signUp,
  type Send,
} from './test/claim-kit.js'
import { openWorkerPair, type WorkerPair } from './test/kit.js'

// [[CORE733]] D4, D10: accepting a first-owner invitation (role owner, created by the system principal) asserts no live owner membership inside the CRM unit that creates the membership, on first acceptance and on
// re-admission; an owner-created owner invitation is not guarded. Through the composed Worker on both real D1 databases, from a bootstrap with no owner.
let w: WorkerPair
let orgId: string
let systemId: string
let send: Send
beforeAll(async () => {
  w = await openWorkerPair()
})
afterAll(() => w.dispose())
beforeEach(async () => {
  ;({ organizationId: orgId, systemId } = await resetClaimable(w))
  send = betterAuthWorker({ DB: w.d1, CONTROL_DB: w.control })
})

const crm = (text: string, ...binds: unknown[]) => rows(w.d1, text, ...binds)
const ctl = (text: string, ...binds: unknown[]) => rows(w.control, text, ...binds)
const count = async (t: string) => Number((await crm(`select count(*) n from "${t}"`))[0]!.n)
const crmCounts = async () => ({
  principals: await count('principals'),
  users: await count('users'),
  memberships: await count('memberships'),
  events: await count('events'),
})
const owners = () =>
  crm(
    "select u.email, m.id, m.user_id from memberships m join users u on u.id = m.user_id where m.role = 'owner' and m.deleted_at is null order by u.email",
  )
const accepted = (id: string) =>
  ctl("select * from control_audit where action = 'invitation.accepted' and target_id = ?", id)
const acceptedAt = async (id: string) =>
  (await ctl('select accepted_at from invitations where id = ?', id))[0]!.accepted_at
const firstOwner = (email: string) => invite(w, { organizationId: orgId, email, role: 'owner', createdBy: systemId })

async function expectRefused(res: Response) {
  expect(res.status, await res.clone().text()).toBe(500)
  expect(((await res.json()) as any).code).toBe('invitation_acceptance_failed')
  expect(res.headers.get('set-cookie')).toBeNull()
}

/**
 * A CRM D1 that holds every batch inserting a membership until `parties` of them have arrived: each settle has then finished its plan reads (it saw no owner) and neither has committed, so the two units overlap
 * by construction and only what runs inside the batches can tell them apart.
 */
function barrier(real: D1Like, parties: number) {
  const sqlOf = new WeakMap<object, string>()
  let release!: () => void
  const open = new Promise<void>((r) => (release = r))
  const seen = { arrived: 0, sent: 0, ownersWhenAllArrived: -1 }
  const d1: D1Like = {
    prepare(query: string) {
      const p = real.prepare(query)
      return {
        bind: (...v: unknown[]) => {
          const b = p.bind(...v)
          sqlOf.set(b, query)
          return b
        },
        run: () => p.run(),
        all: () => p.all(),
        first: () => p.first(),
      } as D1PreparedLike
    },
    async batch(batch: D1PreparedLike[]) {
      if (batch.some((s) => /insert\s+into\s+"?memberships"?/i.test(sqlOf.get(s) ?? ''))) {
        seen.arrived++
        if (seen.arrived === parties) {
          seen.ownersWhenAllArrived = (await owners()).length
          release()
        }
        await open
        seen.sent++
      }
      return real.batch(batch)
    },
  }
  return { d1, seen }
}

describe('of two racing first-owner acceptances exactly one commits (D4, D10)', () => {
  it('both settles in flight before either commits: one owner membership, one membership.created; the loser leaves nothing and gets no session', async () => {
    const invitations = [await firstOwner('a@x.test'), await firstOwner('b@x.test')]
    const gate = barrier(w.d1, 2)
    const racing = betterAuthWorker({ DB: gate.d1, CONTROL_DB: w.control })
    const before = await crmCounts()
    const results = await Promise.all([
      signUp(racing, 'a@x.test', invitations[0]!.token),
      signUp(racing, 'b@x.test', invitations[1]!.token),
    ])
    expect(gate.seen).toEqual({ arrived: 2, sent: 2, ownersWhenAllArrived: 0 })

    const winners = [0, 1].filter((i) => results[i]!.status === 200)
    expect(winners, results.map((r) => r.status).join(',')).toHaveLength(1)
    const won = winners[0]!
    const lost = 1 - won
    await expectRefused(results[lost]!)

    const emails = ['a@x.test', 'b@x.test']
    expect((await owners()).map((o) => o.email)).toEqual([emails[won]])
    expect(await crmCounts()).toEqual({
      principals: before.principals + 1,
      users: before.users + 1,
      memberships: before.memberships + 1,
      events: before.events + 1,
    })
    expect(await crm("select resource_id from events where type = 'membership.created'")).toEqual([
      { resource_id: (await owners())[0]!.id },
    ])
    expect((await crm('select email from users')).map((u) => u.email)).toEqual([emails[won]])
    expect(await ctl('select u.email from auth_sessions s join auth_users u on u.id = s.user_id')).toEqual([
      { email: emails[won] },
    ])
    expect(await acceptedAt(invitations[lost]!.id)).toBeNull()
    expect(await accepted(invitations[lost]!.id)).toEqual([])
    expect(await accepted(invitations[won]!.id)).toHaveLength(1)
  })

  it('sequentially: the second first-owner invitation is refused after the first committed, writing nothing', async () => {
    const first = await firstOwner('a@x.test')
    const second = await firstOwner('b@x.test')
    expect((await signUp(send, 'a@x.test', first.token)).status).toBe(200)
    const before = await dump(w.d1)
    await expectRefused(await signUp(send, 'b@x.test', second.token))
    expect(await dump(w.d1)).toEqual(before)
    expect(await acceptedAt(second.id)).toBeNull()
    expect(await accepted(second.id)).toEqual([])
    expect(await ctl('select count(*) n from auth_sessions')).toEqual([{ n: 1 }])
    // The refused account signs in again later: still nothing (the repair path is guarded too).
    await expectRefused(await send('/auth/sign-in/email', { body: { email: 'b@x.test', password: PASSWORD } }))
    expect(await dump(w.d1)).toEqual(before)
  })

  it('an owner of another provider blocks it too', async () => {
    const inv = await firstOwner('a@x.test')
    const id = uuidv7()
    await seedPrincipal(w.d1, { id, kind: 'user', authProvider: 'clerk', authSubject: 'clerk-sub' })
    await seedMembership(w.d1, { organizationId: orgId, userId: id, role: 'owner' })
    const before = await dump(w.d1)
    await expectRefused(await signUp(send, 'a@x.test', inv.token))
    expect(await dump(w.d1)).toEqual(before)
  })

  it('only a soft-deleted owner membership does not block it', async () => {
    const id = uuidv7()
    await seedPrincipal(w.d1, { id, kind: 'user' })
    await seedMembership(w.d1, { organizationId: orgId, userId: id, role: 'owner' })
    await w.d1.prepare('update memberships set deleted_at = ?').bind(new Date().toISOString()).run()
    expect((await signUp(send, 'a@x.test', (await firstOwner('a@x.test')).token)).status).toBe(200)
    expect((await owners()).map((o) => o.email)).toEqual(['a@x.test'])
  })
})

describe("the guard's extent (D4)", () => {
  const softDelete = (userEmail: string) =>
    w.d1
      .prepare('update memberships set deleted_at = ? where user_id = (select id from users where email = ?)')
      .bind(new Date(Date.now() - 1000).toISOString(), userEmail)
      .run()
  /** An account admitted as a member and then removed: its `users` row and sign-in stay. */
  async function removedMember(email: string) {
    const inv = await invite(w, { organizationId: orgId, email, role: 'member', createdBy: systemId })
    const up = await signUp(send, email, inv.token)
    expect(up.status, await up.clone().text()).toBe(200)
    await softDelete(email)
  }
  async function claimedOwner(email: string): Promise<string> {
    expect((await signUp(send, email, (await firstOwner(email)).token)).status).toBe(200)
    return (await owners())[0]!.user_id as string
  }

  it('re-admission of a removed member by a first-owner invitation while an owner exists is refused, writing nothing', async () => {
    await removedMember('p@x.test')
    await claimedOwner('boss@x.test')
    const inv = await firstOwner('p@x.test')
    const before = await dump(w.d1)
    await expectRefused(await signInWithToken(send, 'p@x.test', inv.token))
    expect(await dump(w.d1)).toEqual(before)
    expect(await acceptedAt(inv.id)).toBeNull()
    expect(await accepted(inv.id)).toEqual([])
  })

  it('with no owner, a first-owner invitation re-admits the removed member as owner', async () => {
    await removedMember('p@x.test')
    const inv = await firstOwner('p@x.test')
    const res = await signInWithToken(send, 'p@x.test', inv.token)
    expect(res.status, await res.clone().text()).toBe(200)
    expect((await owners()).map((o) => o.email)).toEqual(['p@x.test'])
    expect(await accepted(inv.id)).toHaveLength(1)
  })

  it('an owner-created owner invitation (a co-owner) is accepted while an owner exists, at sign-up', async () => {
    const boss = await claimedOwner('boss@x.test')
    const inv = await invite(w, { organizationId: orgId, email: 'co@x.test', role: 'owner', createdBy: boss })
    const res = await signUp(send, 'co@x.test', inv.token)
    expect(res.status, await res.clone().text()).toBe(200)
    expect((await owners()).map((o) => o.email)).toEqual(['boss@x.test', 'co@x.test'])
    expect(await accepted(inv.id)).toHaveLength(1)
  })

  it('an owner-created owner invitation re-admits a removed member as co-owner while an owner exists', async () => {
    await removedMember('p@x.test')
    const boss = await claimedOwner('boss@x.test')
    const inv = await invite(w, { organizationId: orgId, email: 'p@x.test', role: 'owner', createdBy: boss })
    const res = await signInWithToken(send, 'p@x.test', inv.token)
    expect(res.status, await res.clone().text()).toBe(200)
    expect((await owners()).map((o) => o.email)).toEqual(['boss@x.test', 'p@x.test'])
  })

  it('a system-created member invitation is not guarded', async () => {
    await claimedOwner('boss@x.test')
    const inv = await invite(w, { organizationId: orgId, email: 'm@x.test', role: 'member', createdBy: systemId })
    expect((await signUp(send, 'm@x.test', inv.token)).status).toBe(200)
  })
})
