import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ActionKit, Actor } from '../test/action-kit.js'
import { openExtendedKit, resetKit } from '../test/extension-kit.js'

// [[CORE842]] (spec [[CORE135]] D15): `contacts.merge` keeps do-not-contact, outside the fill-the-empty rule and the conflict record. A `__c` field filled in the same merge shows the fill rule still runs beside it.
let k: ActionKit
let owner: Actor
const CONTACTS = '/api/v1/contacts'

beforeAll(async () => {
  k = await openExtendedKit({ contacts: { note__c: { kind: 'text' } } })
})
afterAll(() => k.close())
beforeEach(async () => {
  await resetKit(k)
  owner = k.as(k.owner, k.registry.declaredScopes())
})

const contact = async (body: Record<string, unknown>) => {
  const r = await k.call(owner, 'POST', CONTACTS, body)
  expect(r.status, JSON.stringify(r.body)).toBe(201)
  return r.body as Record<string, any>
}
const merge = async (survivor: string, source: string) => {
  const r = await k.call(owner, 'POST', `${CONTACTS}/${survivor}/merge`, { source_id: source })
  expect(r.status, JSON.stringify(r.body)).toBe(200)
  return r.body as Record<string, any>
}
const fills = async (survivor: string) =>
  (await k.events('contact.updated')).filter((e) => e.resource_id === survivor)

describe('survivor x source flag', () => {
  it.each([
    [false, false, false],
    [true, false, true],
    [false, true, true],
    [true, true, true],
  ])('survivor %s, source %s: the survivor carries %s and the flag is no conflict', async (mine, theirs, kept) => {
    const survivor = await contact({ name: 'Same', do_not_contact: mine })
    const source = await contact({ name: 'Same', do_not_contact: theirs })
    const out = await merge(survivor.id, source.id)
    expect(out.do_not_contact).toBe(kept)
    expect(out.merge_conflicts).toEqual([])
    expect((await k.call(owner, 'GET', `${CONTACTS}/${survivor.id}`)).body.do_not_contact).toBe(kept)
    // Only a flag the survivor lacked is a write on it: with nothing else to fill, otherwise there is no contact.updated.
    expect((await fills(survivor.id)).length).toBe(!mine && theirs ? 1 : 0)
    // The source keeps its own value on the tombstone.
    const tomb = (await k.d1.prepare('select do_not_contact from contacts where id = ?').bind(source.id).first()) as {
      do_not_contact: number
    }
    expect(tomb.do_not_contact).toBe(theirs ? 1 : 0)
  })

  it('(0,1) with a __c field to fill: one contact.updated on the survivor carries both, and a conflicting field does not drag the flag in', async () => {
    const survivor = await contact({ name: 'Mine' })
    const source = await contact({ name: 'Theirs', do_not_contact: true, note__c: 'from source' })
    const out = await merge(survivor.id, source.id)
    expect(out).toMatchObject({ do_not_contact: true, note__c: 'from source' })
    expect(out.merge_conflicts).toEqual([{ field: 'name', source_value: 'Theirs' }])
    const updated = await fills(survivor.id)
    expect(updated).toHaveLength(1)
    expect(updated[0]!.before).toMatchObject({ do_not_contact: false, note__c: null })
    expect(updated[0]!.after).toMatchObject({ do_not_contact: true, note__c: 'from source' })
    expect(updated[0]!.actor_id).toBe(owner.id)
  })
})
