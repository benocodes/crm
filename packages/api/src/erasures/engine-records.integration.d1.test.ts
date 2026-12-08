import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ErasureKit } from '../test/erasure-kit.js'
import { RUN_AT, dumpAll, erase, queueErasure, MATE, OWNER, PAT } from '../test/erasure-engine-kit.js'
import { eventsOf, idOf, openRecordsKit, rowsById, seedEvent } from '../test/erasure-records-kit.js'

// [[CORE893]] group 1 ([[CORE875]] D4, D5, D9, D16 (2), D28 (b), (c)): the records only about the person go, the rest stay.
let kit: ErasureKit
beforeAll(async () => {
  kit = await openRecordsKit()
})
afterAll(() => kit.close())
beforeEach(async () => {
  await kit.reset()
})

const person = async () => {
  const contact = await kit.contact('Pat Person')
  await kit.identity(PAT, { contact_id: contact })
  await kit.identity(MATE, { own: true })
  return contact
}
const exists = async (table: string, id: string) => (await rowsById(kit, table, [id])).length === 1

async function world() {
  const contact = await person()
  await kit.identity('late@vibase.test')
  const pat = await idOf(kit, PAT)
  const owner = await idOf(kit, OWNER)
  const late = await idOf(kit, 'late@vibase.test')
  const company = await kit.company('Acme')
  const deal = await kit.deal('Big')
  const team = await kit.mail([PAT, OWNER])

  const noteOnly = await kit.note()
  await kit.link(['contacts', contact], ['notes', noteOnly])
  const noteThread = await kit.note()
  await kit.link(['notes', noteThread], ['threads', team.threadId])
  const noteDeal = await kit.note()
  await kit.link(['contacts', contact], ['notes', noteDeal])
  await kit.link(['deals', deal], ['notes', noteDeal])
  // Kept by the rule, not by a mark (921.10): a link to a deal; its reference to the person is set to null.
  const taskDeal = await kit.task({ contact__c: contact })
  await kit.link(['deals', deal], ['tasks', taskDeal])

  const projectOnly = await kit.custom('projects__c', { contact })
  const projectArchived = await kit.custom('projects__c', { contact, legacy: company })
  const contract = await kit.custom('contracts__c', { signer: contact })
  const rider = await kit.custom('riders__c', { contract })
  const projectKept = await kit.custom('projects__c', { contract, company })
  const noteContract = await kit.note()
  await kit.link(['contracts__c', contract], ['notes', noteContract])
  await kit.link(['deals', deal], ['notes', noteContract])

  const teamLog = await kit.logged([pat, owner])
  const lateLog = await kit.logged([pat, late])
  // Orphan links on a survivor: to the thread chunk (1) removes and to the logged interaction chunk (2) does.
  const dealThread = await kit.link(['deals', deal], ['threads', team.threadId])
  const dealLog = await kit.link(['deals', deal], ['interactions', teamLog])

  const removed = {
    notes: [noteOnly, noteThread],
    tasks: [] as string[],
    projects__c: [projectOnly],
    contracts__c: [contract],
    riders__c: [rider],
    interactions: [teamLog],
  }
  const removedIds = Object.values(removed).flat()
  for (const [table, ids] of Object.entries(removed))
    for (const id of ids) await seedEvent(kit, table.replace(/s$/, ''), id)
  const queue = async () => {
    const id = await queueErasure(kit, contact)
    // Marked own after the request: still outside to this erasure (878.16).
    await kit.all('update identities set own = 1, updated_at = ? where id = ?', RUN_AT, late)
    return id
  }
  return {
    contact,
    company,
    deal,
    team,
    noteDeal,
    taskDeal,
    noteContract,
    projectArchived,
    projectKept,
    contract,
    rider,
    lateLog,
    dealThread,
    dealLog,
    removed,
    removedIds,
    queue,
  }
}

describe('chunk (2): records only about the person go, the rest stay', () => {
  it('removes them with their participants, soft-deletes every link to them and scrubs every event of theirs', async () => {
    const w = await world()
    const id = await w.queue()
    const before = await dumpAll(kit, ['associations', 'events'])
    const kept = async () => ({
      notes: await rowsById(kit, 'notes', [w.noteDeal, w.noteContract]),
      companies: await rowsById(kit, 'companies', [w.company]),
      deals: await rowsById(kit, 'deals', [w.deal]),
      log: await rowsById(kit, 'interactions', [w.lateLog]),
    })
    const was = await kept()

    expect(await erase(kit, id)).toEqual({ phase: 'rows_done' })

    for (const [table, ids] of Object.entries(w.removed)) expect(await rowsById(kit, table, ids), table).toEqual([])
    expect(
      await kit.all(
        'select * from interaction_participants where interaction_id in (select value from json_each(?))',
        JSON.stringify(w.removed.interactions),
      ),
    ).toEqual([])
    expect(await kept()).toEqual(was)
    expect(await exists('projects__c', w.projectArchived)).toBe(true)
    expect(await exists('projects__c', w.projectKept)).toBe(true)
    expect((await rowsById(kit, 'tasks', [w.taskDeal]))[0]?.contact__c).toBeNull()

    // Every live link with a removed record or the removed thread (or the person) at an end is soft-deleted, each with one event; no other.
    const gone = new Set([...w.removedIds, w.team.threadId, w.contact])
    const expected = before.associations!.filter((l) => gone.has(l.a_id as string) || gone.has(l.b_id as string))
    expect(expected.map((l) => l.id)).toEqual(expect.arrayContaining([w.dealThread, w.dealLog]))
    const after = await dumpAll(kit, ['associations'])
    for (const link of after.associations!)
      expect(link.deleted_at !== null, `${link.a_type}-${link.b_type}`).toBe(expected.some((l) => l.id === link.id))
    const unlinked = await kit.all(
      "select resource_id, actor_id from events where type = 'association.deleted' order by resource_id",
    )
    expect(unlinked).toEqual(
      expected
        .map((l) => ({ resource_id: l.id, actor_id: kit.e.user2Id.toLowerCase() }))
        .sort((a, b) => (a.resource_id! < b.resource_id! ? -1 : 1)),
    )

    const theirs = await eventsOf(kit, w.removedIds)
    expect(theirs.length).toBeGreaterThanOrEqual(w.removedIds.length)
    expect(theirs.map((e) => [e.before, e.after, e.scrubbed_at])).toEqual(theirs.map(() => [null, null, RUN_AT]))
    expect(await kit.all('select * from purge_staged')).toEqual([])
  })

  it('sets a kept record’s reference to a removed custom record to null with one <object>.updated', async () => {
    const w = await world()
    await erase(kit, await w.queue())
    const [row] = await rowsById(kit, 'projects__c', [w.projectKept])
    expect([row!.contract, row!.company, row!.updated_at]).toEqual([null, w.company, RUN_AT])
    const events = await eventsOf(kit, [w.projectKept])
    expect(events.map((e) => [e.type, e.actor_id])).toEqual([['projects__c.updated', kit.e.user2Id.toLowerCase()]])
    expect(JSON.parse(events[0]!.before as string).contract).toBe(w.contract)
    expect(JSON.parse(events[0]!.after as string).contract).toBeNull()
  })

  it('a person with nothing linked: chunk (2) writes only progress', async () => {
    const contact = await person()
    const id = await queueErasure(kit, contact)
    const before = await dumpAll(kit)
    expect(await erase(kit, id, { maxChunks: 0 })).toEqual({ phase: 'records' })
    expect(await erase(kit, id, { maxChunks: 1 })).toEqual({ phase: 'person' })
    const after = await dumpAll(kit)
    for (const [table, rows] of Object.entries(before))
      if (table !== 'erasures') expect(after[table], table).toEqual(rows)
    expect(after.erasures![0]!.progress).toBe('{"records_done":true}')
  })

  it('bounds a chunk by the rows that refer to its records, whole records, at least one', async () => {
    const contact = await person()
    const company = await kit.company('Acme')
    const signed = [
      await kit.custom('contracts__c', { signer: contact }),
      await kit.custom('contracts__c', { signer: contact }),
    ]
    for (const contract of signed) for (let i = 0; i < 60; i++) await kit.custom('projects__c', { contract, company })
    const id = await queueErasure(kit, contact)
    await erase(kit, id, { maxChunks: 1 })
    expect(await kit.all('select id from contracts__c')).toHaveLength(1)
    expect(await kit.all('select id from projects__c where contract is null')).toHaveLength(60)
    await erase(kit, id, { maxChunks: 1 })
    expect(await kit.all('select id from contracts__c')).toEqual([])
  })

  it('removes a ring of a D5 record and the record whose required reference it holds, together', async () => {
    const contact = await person()
    const task = await kit.task()
    // The waiver also requires a contract, which D4 removes with it: the order of the deletes is the records', not the tables'.
    const contract = await kit.custom('contracts__c', { signer: contact })
    const waiver = await kit.custom('waivers__c', { signer: contact, todo: task, contract })
    await kit.all('update tasks set waiver__c = ? where id = ?', waiver, task)
    const id = await queueErasure(kit, contact)
    expect(await erase(kit, id)).toEqual({ phase: 'rows_done' })
    expect(await kit.all('select id from tasks')).toEqual([])
    expect(await kit.all('select id from waivers__c')).toEqual([])
    expect(await kit.all('select id from contracts__c')).toEqual([])
  })

  it('sets even an archived column of the person’s contact to null when its target goes', async () => {
    const contact = await person()
    const task = await kit.task()
    await kit.link(['contacts', contact], ['tasks', task])
    await kit.all('update contacts set legacy_task__c = ? where id = ?', task, contact)
    const id = await queueErasure(kit, contact)
    await erase(kit, id, { maxChunks: 1 })
    expect(await kit.all('select id from tasks')).toEqual([])
    expect((await rowsById(kit, 'contacts', [contact]))[0]!.legacy_task__c).toBeNull()
  })

  it('nulls the anchor of a request on a removed logged interaction, with action_request.updated', async () => {
    const contact = await person()
    const log = await kit.logged([await idOf(kit, PAT), await idOf(kit, OWNER)])
    const request = await kit.request({ interaction_id: log })
    await erase(kit, await queueErasure(kit, contact))
    expect(await rowsById(kit, 'interactions', [log])).toEqual([])
    expect((await rowsById(kit, 'action_requests', [request]))[0]!.interaction_id).toBeNull()
    expect((await eventsOf(kit, [request])).map((e) => e.type)).toEqual(['action_request.updated'])
  })
})
