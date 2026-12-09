import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { D1Binding } from '@vibase/storage'
import { r2ObjectStore } from '../objects/store.js'
import { erase, openEngineKit, queueErasure, world } from '../test/erasure-engine-kit.js'
import type { ErasureKit } from '../test/erasure-kit.js'
import { allowDeletes, fakeR2Bucket } from '../test/objects.js'
import { runErasureObjects } from './engine.js'
import { countsOf } from './preview.js'

// [[CORE923]] group 3 (923.5): the preview and the run agree. On the engine kit's person, with declared custom objects, every record the preview counts in
// `counts.erase` is gone after the run to `done`, as many per type as it counted, and every record it counts in `counts.keep` is still there.
let kit: ErasureKit
beforeAll(async () => {
  kit = await openEngineKit()
}, 60_000)
afterAll(() => kit.close())

async function seeded() {
  const w = await world(kit)
  const contact = w.contact
  const company = await kit.company('Acme')
  const deal = await kit.deal('Big')
  // D5: a note linked only to the person; a note also about the company stays.
  const noteOnly = await kit.note()
  await kit.link(['contacts', contact], ['notes', noteOnly])
  const noteKept = await kit.note()
  await kit.link(['contacts', contact], ['notes', noteKept])
  await kit.link(['companies', company], ['notes', noteKept])
  await kit.link(['contacts', contact], ['deals', deal])
  // D5: a task referring only to the person; one also about the company stays, its reference set to null.
  await kit.task({ contact__c: contact })
  await kit.task({ contact__c: contact, company__c: company })
  // D4: the contract the person signed; D5: a project only about it or the person; one also about the company stays.
  const contract = await kit.custom('contracts__c', { signer: contact })
  await kit.custom('projects__c', { contract })
  await kit.custom('projects__c', { contact })
  await kit.custom('projects__c', { contract, company })
  return w
}

describe('the preview and the run agree (923.5)', () => {
  it('every record counted in counts.erase is gone, as many per type, and every one counted in counts.keep stays', async () => {
    const w = await seeded()
    const c = await kit.classify(w.contact)
    const counts = countsOf(c, kit.definitions)
    const erased: Record<string, string[]> = {
      contacts: c.always.contacts,
      identities: c.always.identities,
      threads: c.unless_kept.threads,
      interactions: c.unless_kept.interactions,
      notes: c.unless_kept.notes,
      tasks: c.unless_kept.tasks,
    }
    for (const r of [...c.always.custom_records, ...c.unless_kept.custom_records])
      erased[r.type] = [...(erased[r.type] ?? []), r.id]
    // The seeding reaches every type the matrix names, so no row passes on an empty set.
    for (const type of [
      'contacts',
      'identities',
      'threads',
      'interactions',
      'notes',
      'tasks',
      'contracts__c',
      'projects__c',
    ])
      expect(counts.erase[type], type).toBeGreaterThan(0)
    for (const type of ['threads', 'interactions']) expect(counts.keep[type], type).toBeGreaterThan(0)

    const id = await queueErasure(kit, w.contact)
    expect(await erase(kit, id)).toEqual({ phase: 'rows_done' })
    const store = r2ObjectStore(fakeR2Bucket())
    expect(
      await runErasureObjects(kit.e.binding as D1Binding, id, kit.definitions, store, {
        maxKeys: 1000,
        check: allowDeletes,
      }),
    ).toEqual({
      phase: 'done',
    })

    const present = async (table: string, ids: readonly string[]) =>
      ids.length === 0
        ? []
        : (
            await kit.all(`select id from "${table}" where id in (select value from json_each(?))`, JSON.stringify(ids))
          ).map((r) => r.id as string)
    const erasedAfter: Record<string, number> = {}
    for (const [type, ids] of Object.entries(erased)) {
      expect(ids.length, `counts.erase.${type}`).toBe(counts.erase[type])
      expect(await present(type, ids), `erased ${type} still there`).toEqual([])
      erasedAfter[type] = ids.length
    }
    for (const [type, n] of Object.entries(counts.erase)) expect(erasedAfter[type] ?? 0, type).toBe(n)

    const keptByType = new Map<string, string[]>()
    for (const r of c.kept) keptByType.set(r.type, [...(keptByType.get(r.type) ?? []), r.id])
    for (const [type, ids] of keptByType) {
      expect(ids.length, `counts.keep.${type}`).toBe(counts.keep[type])
      expect((await present(type, ids)).sort(), `kept ${type}`).toEqual([...ids].sort())
    }
  })
})
