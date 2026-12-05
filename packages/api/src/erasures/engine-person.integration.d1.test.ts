import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ErasureKit } from '../test/erasure-kit.js'
import { RUN_AT, QUEUED_AT, erase, queueErasure, PAT, PAT_ALT } from '../test/erasure-engine-kit.js'
import { eventsOf, idOf, openRecordsKit, rowsById, seedEvent } from '../test/erasure-records-kit.js'

// [[CORE893]] group 3 ([[CORE875]] D4, D14, D16 (5)): the person goes last, and nothing of them stays.
let kit: ErasureKit
beforeAll(async () => {
  kit = await openRecordsKit()
})
afterAll(() => kit.close())
beforeEach(async () => {
  await kit.reset()
})

async function world() {
  // The survivor is older than the contact merged into it, so an order by id would take it first.
  const contact = await kit.contact('Pat Person')
  const tombstone = await kit.merged(contact, 'Pat Old')
  const older = await kit.merged(tombstone, 'Pat Older')
  await kit.all('update contacts set mate__c = ? where id = ?', tombstone, contact)
  await kit.all('update contacts set mate__c = ? where id = ?', contact, tombstone)
  await kit.identity(PAT, { contact_id: contact })
  await kit.identity(PAT_ALT, { contact_id: contact, deleted_at: RUN_AT })
  const identities = [await idOf(kit, PAT), await idOf(kit, PAT_ALT)]
  const contacts = [contact, tombstone, older]
  const deal = await kit.deal('Big')
  const links = [
    await kit.link(['contacts', contact], ['deals', deal]),
    await kit.link(['deals', deal], ['identities', identities[0]!]),
  ]
  for (const id of contacts) {
    await seedEvent(kit, 'contact', id)
    await seedEvent(kit, 'contact', id, 'deleted')
  }
  for (const id of identities) {
    await seedEvent(kit, 'identity', id)
    await seedEvent(kit, 'identity', id, 'deleted')
  }
  const id = await queueErasure(kit, contact)
  return { contact, contacts, identities, deal, links, id, all: [...contacts, ...identities] }
}

const searchRows = (ids: readonly string[]) =>
  kit.all('select id from contacts_search where id in (select value from json_each(?))', JSON.stringify(ids))

describe('chunk (5): the person goes last, and nothing of them stays', () => {
  it('soft-deletes their links, hard-deletes identities and contacts, and scrubs every event of each', async () => {
    const w = await world()
    expect(await erase(kit, w.id)).toEqual({ phase: 'rows_done' })
    expect(await rowsById(kit, 'contacts', w.contacts)).toEqual([])
    expect(await rowsById(kit, 'identities', w.identities)).toEqual([])
    expect(await searchRows(w.contacts)).toEqual([])
    const links = await rowsById(kit, 'associations', w.links)
    expect(links.map((l) => l.deleted_at)).toEqual([RUN_AT, RUN_AT])
    const deleted = await eventsOf(kit, w.links)
    expect(deleted.map((e) => e.type)).toEqual(['association.deleted', 'association.deleted'])
    const events = await eventsOf(kit, w.all)
    expect(events.length).toBeGreaterThanOrEqual(10)
    expect(events.map((e) => [e.type, e.before, e.after, e.scrubbed_at !== null])).toEqual(
      events.map((e) => [e.type, null, null, true]),
    )
  })

  it('goes one chunk at a time, in the order the keys allow, with purge_staged empty after each', async () => {
    const w = await world()
    let phase = ''
    for (let i = 0; phase !== 'rows_done'; i++) {
      expect(i).toBeLessThan(40)
      phase = (await erase(kit, w.id, { chunkSize: 1, maxChunks: 1 })).phase
      expect(await kit.all('select * from purge_staged')).toEqual([])
    }
    expect(await rowsById(kit, 'contacts', w.contacts)).toEqual([])
    expect(await rowsById(kit, 'identities', w.identities)).toEqual([])
  })

  it('hard-deletes the person only after every other step: until then they are as the request left them', async () => {
    const w = await world()
    const was = await rowsById(kit, 'identities', w.identities)
    let phase = ''
    for (let i = 0; i < 40 && phase !== 'person'; i++)
      phase = (await erase(kit, w.id, { chunkSize: 1, maxChunks: 1 })).phase
    expect(phase).toBe('person')
    expect(await rowsById(kit, 'identities', w.identities)).toEqual(was)
    expect(await rowsById(kit, 'contacts', w.contacts)).toHaveLength(3)
    expect((await rowsById(kit, 'contacts', [w.contact]))[0]!.deleted_at).toBe(QUEUED_AT)
  })
})
