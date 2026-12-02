import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openActionKit, type ActionKit, type Actor } from '../test/action-kit.js'

// CORE813 D19 matrix, the merge case: `contacts.merge` through the real operation moves the source's addresses, and `contacts_search` follows: the survivor is found by them, the source is absent.
let k: ActionKit
let owner: Actor
beforeAll(async () => {
  k = await openActionKit()
})
afterAll(() => k.close())
beforeEach(async () => {
  await k.reset()
  owner = k.as(k.owner, k.registry.declaredScopes())
})

const hits = async (term: string) =>
  (
    (
      await k.d1
        .prepare('SELECT id FROM contacts_search WHERE contacts_search MATCH ? ORDER BY id')
        .bind(`"${term}"`)
        .all()
    ).results as Array<{ id: string }>
  ).map((r) => r.id)

describe('contacts.merge keeps contacts_search', () => {
  it('finds the survivor by the source address and by the source name no more', async () => {
    const mk = async (body: Record<string, unknown>) => {
      const r = await k.call(owner, 'POST', '/api/v1/contacts', body)
      expect(r.status, JSON.stringify(r.body)).toBe(201)
      return r.body as Record<string, any>
    }
    const idn = async (contact_id: string, value: string) => {
      const r = await k.call(owner, 'POST', '/api/v1/identities', { kind: 'email', value, contact_id })
      expect(r.status, JSON.stringify(r.body)).toBe(201)
    }
    const survivor = await mk({ name: 'Survivor Person' })
    const source = await mk({ name: 'Source Person' })
    await idn(survivor.id, 'survivor@keep.test')
    await idn(source.id, 'source@moved.test')
    expect(await hits('moved.test')).toEqual([source.id])
    const res = await k.call(owner, 'POST', `/api/v1/contacts/${survivor.id}/merge`, { source_id: source.id })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(await hits('moved.test')).toEqual([survivor.id])
    expect(await hits('source person')).toEqual([])
    expect(await hits('keep.test')).toEqual([survivor.id])
    expect((await k.d1.prepare('SELECT id FROM contacts_search WHERE id = ?').bind(source.id).all()).results).toEqual(
      [],
    )
  })
})
