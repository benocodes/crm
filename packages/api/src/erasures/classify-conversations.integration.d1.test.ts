import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AT, MAILBOX_2, openErasureKit, sorted, type ErasureKit } from '../test/erasure-kit.js'

// [[CORE876]] group 2 ([[CORE875]] D2, §B): the conversation matrix, one case per composition.
let kit: ErasureKit
let own: string
let person: string
let mine: string
let outsider: string
let outsiderContact: string
let teammate: string
const PERSON = 'ann@person.test'
const OWNER = 'owner@vibase.test'
const OUTSIDER = 'bob@other.test'
/** A colleague's address nobody marked `own`. */
const TEAMMATE = 'carol@vibase.test'

beforeAll(async () => {
  kit = await openErasureKit()
})
afterAll(() => kit.close())
beforeEach(async () => {
  ;({ own } = await kit.reset())
  person = await kit.contact('Ann')
  mine = await kit.identity(PERSON, { contact_id: person })
  outsiderContact = await kit.contact('Bob')
  outsider = await kit.identity(OUTSIDER, { contact_id: outsiderContact })
  teammate = await kit.identity(TEAMMATE)
})

const got = async () => {
  const c = await kit.classify(person)
  return {
    erase: { threads: sorted(c.unless_kept.threads), interactions: sorted(c.unless_kept.interactions) },
    kept: {
      threads: c.kept.filter((r) => r.type === 'threads').length,
      interactions: c.kept.filter((r) => r.type === 'interactions').length,
    },
    c,
  }
}
const NOTHING = { threads: [], interactions: [] }

describe('a thread by who is in it', () => {
  it('the person and own only: erased unless kept', async () => {
    const m = await kit.mail([PERSON, OWNER])
    const r = await got()
    expect(r.erase).toEqual({ threads: [m.threadId], interactions: [] })
    expect(r.kept).toEqual({ threads: 0, interactions: 0 })
    expect(r.c.team).toEqual([{ identity_id: own, kind: 'email', value: OWNER }])
    expect(r.c.outside).toEqual([])
  })

  it('the person and an outside address: with others, kept', async () => {
    await kit.mail([PERSON, OWNER, OUTSIDER])
    const r = await got()
    expect(r.erase).toEqual(NOTHING)
    expect(r.kept).toEqual({ threads: 1, interactions: 0 })
    expect(r.c.outside).toEqual([
      { identity_id: outsider, kind: 'email', value: OUTSIDER, contact_id: outsiderContact, contact_name: 'Bob' },
    ])
  })

  it('a teammate address not marked own counts as outside, with no contact name', async () => {
    await kit.mail([PERSON, TEAMMATE, OWNER])
    const r = await got()
    expect(r.erase).toEqual(NOTHING)
    expect(r.kept).toEqual({ threads: 1, interactions: 0 })
    expect(r.c.team).toEqual([{ identity_id: own, kind: 'email', value: OWNER }])
    expect(r.c.outside).toEqual([
      { identity_id: teammate, kind: 'email', value: TEAMMATE, contact_id: null, contact_name: null },
    ])
  })

  it('the person absent: not involved, neither erased nor counted, and its people are not listed', async () => {
    await kit.mail([OUTSIDER, OWNER])
    const r = await got()
    expect(r.erase).toEqual(NOTHING)
    expect(r.kept).toEqual({ threads: 0, interactions: 0 })
    expect(r.c.team).toEqual([])
    expect(r.c.outside).toEqual([])
    expect(r.c.always.participants).toEqual([])
  })

  it('one thread captured by two mailboxes, only the other copy naming an outsider: with others', async () => {
    const first = await kit.mail([PERSON, OWNER])
    const reply = await kit.mail([OWNER, PERSON, OUTSIDER], { source: MAILBOX_2, reply: first })
    expect(reply.threadId).toBe(first.threadId)
    const r = await got()
    expect(r.erase).toEqual(NOTHING)
    expect(r.kept).toEqual({ threads: 1, interactions: 0 })
    expect(r.c.outside.map((o) => o.identity_id)).toEqual([outsider])
  })

  it('a message without the person in a thread of theirs still counts its participants', async () => {
    const first = await kit.mail([PERSON, OWNER])
    await kit.mail([OUTSIDER, OWNER], { reply: first })
    const r = await got()
    expect(r.erase).toEqual(NOTHING)
    expect(r.kept).toEqual({ threads: 1, interactions: 0 })
  })

  it('the only identity of the person in it is soft-deleted: still theirs, erased', async () => {
    const m = await kit.mail([PERSON, OWNER])
    await kit.all('update identities set deleted_at = ? where id = ?', AT, mine)
    const r = await got()
    expect(r.erase).toEqual({ threads: [m.threadId], interactions: [] })
    expect(r.kept).toEqual({ threads: 0, interactions: 0 })
    expect(r.c.outside).toEqual([])
  })

  it("two of the person's identities and own: erased", async () => {
    const second = await kit.contact('Ann old', { deleted_at: AT, merged_into_id: person })
    await kit.identity('ann@old.test', { contact_id: second })
    const m = await kit.mail([PERSON, 'ann@old.test', OWNER])
    expect((await got()).erase.threads).toEqual([m.threadId])
  })
})

describe('a logged interaction by who is in it', () => {
  it('only the person: erased unless kept', async () => {
    const i = await kit.logged([mine])
    const r = await got()
    expect(r.erase).toEqual({ threads: [], interactions: [i] })
    expect(r.kept).toEqual({ threads: 0, interactions: 0 })
  })

  it('the person and own: erased unless kept, and own is listed as team', async () => {
    const i = await kit.logged([mine, own])
    const r = await got()
    expect(r.erase.interactions).toEqual([i])
    expect(r.c.team.map((t) => t.identity_id)).toEqual([own])
  })

  it('the person and an outside contact: with others, kept', async () => {
    await kit.logged([mine, outsider])
    const r = await got()
    expect(r.erase).toEqual(NOTHING)
    expect(r.kept).toEqual({ threads: 0, interactions: 1 })
    expect(r.c.outside.map((o) => o.contact_name)).toEqual(['Bob'])
  })

  it('without the person: not involved', async () => {
    await kit.logged([own, outsider])
    const r = await got()
    expect(r.erase).toEqual(NOTHING)
    expect(r.kept).toEqual({ threads: 0, interactions: 0 })
  })

  it('a soft-deleted one is classified like a live one', async () => {
    const erase = await kit.logged([mine], { deleted_at: AT })
    await kit.logged([mine, outsider], { deleted_at: AT })
    const r = await got()
    expect(r.erase.interactions).toEqual([erase])
    expect(r.kept.interactions).toBe(1)
  })
})

describe('all conversations together', () => {
  it('judges each alone and lists each team and outside identity once', async () => {
    const only = await kit.mail([PERSON, OWNER])
    await kit.mail([PERSON, OUTSIDER])
    await kit.mail([PERSON, OUTSIDER, OWNER])
    await kit.mail([PERSON, TEAMMATE])
    const logged = await kit.logged([mine])
    await kit.logged([mine, outsider])
    const r = await got()
    expect(r.erase).toEqual({ threads: [only.threadId], interactions: [logged] })
    expect(r.kept).toEqual({ threads: 3, interactions: 1 })
    expect(r.c.team.map((t) => t.identity_id)).toEqual([own])
    expect(sorted(r.c.outside.map((o) => o.identity_id))).toEqual(sorted([outsider, teammate]))
  })
})
