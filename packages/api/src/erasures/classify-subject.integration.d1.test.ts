import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AT, openErasureKit, sorted, type ErasureKit } from '../test/erasure-kit.js'

// [[CORE876]] group 1 ([[CORE875]] D1, D3): who the person is.
let kit: ErasureKit
beforeAll(async () => {
  kit = await openErasureKit()
})
afterAll(() => kit.close())
beforeEach(async () => {
  await kit.reset()
})

/** A ← B ← C: C was merged into B, then B into A. */
const chain = async () => {
  const a = await kit.contact('Ann')
  const b = await kit.merged(a, 'Ann B')
  const c = await kit.merged(b, 'Ann C')
  const identities = [
    await kit.identity('a@person.test', { contact_id: a }),
    await kit.identity('a-old@person.test', { contact_id: a, deleted_at: AT }),
    await kit.identity('b@person.test', { contact_id: b }),
    await kit.identity('c@person.test', { contact_id: c, deleted_at: AT }),
  ]
  return { a, b, c, identities }
}

describe('the subject', () => {
  it('is the contact, every contact merged into it transitively and all their identities, soft-deleted ones included', async () => {
    const { a, b, c, identities } = await chain()
    const got = await kit.classify(a)
    expect(got.person.contact_id).toBe(a)
    expect(got.person.name).toBe('Ann')
    expect(got.person.contacts).toEqual(
      [
        { id: a, name: 'Ann' },
        { id: b, name: 'Ann B' },
        { id: c, name: 'Ann C' },
      ].sort((x, y) => (x.id < y.id ? -1 : 1)),
    )
    expect(sorted(got.always.contacts)).toEqual(sorted([a, b, c]))
    expect(sorted(got.always.identities)).toEqual(sorted(identities))
    expect(sorted(got.person.identities.map((i) => i.value))).toEqual([
      'a-old@person.test',
      'a@person.test',
      'b@person.test',
      'c@person.test',
    ])
  })

  it('can be named when it is soft-deleted, and by an upper-case id', async () => {
    const a = await kit.contact('Gone', { deleted_at: AT })
    const got = await kit.classify(a.toUpperCase())
    expect(got.person.contact_id).toBe(a)
    expect(got.always.contacts).toEqual([a])
  })

  it.each(['b', 'c'] as const)(
    'refuses a merged-away contact (%s) naming the survivor at the end of the chain',
    async (k) => {
      const ids = await chain()
      await expect(kit.classify(ids[k])).rejects.toMatchObject({
        status: 409,
        code: 'contact_merged',
        message: expect.stringContaining(ids.a),
      })
    },
  )

  it.each(['00000000-0000-7000-8000-00000000dead', 'not-a-uuid'])('answers 404 for %s', async (id) => {
    await kit.contact('Someone')
    await expect(kit.classify(id)).rejects.toMatchObject({ status: 404, code: 'not_found' })
  })

  it("does not take an address that mailed with the person but is unattached or another contact's", async () => {
    const a = await kit.contact('Ann')
    const mine = await kit.identity('ann@person.test', { contact_id: a })
    await kit.identity('assistant@person.test')
    const other = await kit.contact('Bob')
    await kit.identity('bob@person.test', { contact_id: other })
    await kit.mail(['ann@person.test', 'assistant@person.test', 'bob@person.test'])
    const got = await kit.classify(a)
    expect(got.always.contacts).toEqual([a])
    expect(got.always.identities).toEqual([mine])
  })

  it('is a subject of one with nothing else when the contact has no identities and no merges', async () => {
    const a = await kit.contact(null)
    await kit.mail(['someone@x.test', 'owner@vibase.test'])
    expect(await kit.classify(a)).toEqual({
      person: { contact_id: a, name: null, contacts: [{ id: a, name: null }], identities: [] },
      team: [],
      outside: [],
      always: {
        contacts: [a],
        identities: [],
        participants: [],
        links: [],
        blocked_senders: [],
        custom_records: [],
        action_requests: [],
      },
      unless_kept: { threads: [], interactions: [], notes: [], tasks: [], custom_records: [] },
      kept_counts: { threads: 0, interactions: 0, action_requests: 0, action_executions: 0 },
      references_to_null: [],
      blockers: { archived_references: [], connections: [] },
      review: [],
      titles: { [`contacts:${a}`]: null },
    })
  })
})
