import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ErasureKit } from '../test/erasure-kit.js'
import { RUN_AT, erase, queueErasure, OLIVE, PAT, PAT_ALT } from '../test/erasure-engine-kit.js'
import { eventsOf, openRecordsKit, rowsById, seedEvent } from '../test/erasure-records-kit.js'

// [[CORE893]] group 2 ([[CORE875]] D4, D16 (4), D28 (c), D8 (b), 882.16): the references that survive are detached.
let kit: ErasureKit
beforeAll(async () => {
  kit = await openRecordsKit()
})
afterAll(() => kit.close())
beforeEach(async () => {
  await kit.reset()
})

describe('chunk (4): surviving references to the person are detached', () => {
  async function world() {
    const contact = await kit.contact('Pat Person')
    await kit.identity(PAT, { contact_id: contact })
    await kit.identity(PAT_ALT, { contact_id: contact })
    const company = await kit.company('Acme')
    const deal = await kit.deal('Big')
    const live = await kit.blocked(PAT)
    const lifted = await kit.blocked(PAT_ALT, { deleted_at: RUN_AT })
    const domain = await kit.blocked('person.test', { kind: 'domain' })
    const other = await kit.blocked(OLIVE)
    const project = await kit.custom('projects__c', { contact, second: contact, company })
    const task = await kit.task({ contact__c: contact, company__c: company })
    await kit.link(['deals', deal], ['tasks', task])
    const sponsored = await kit.company('Sponsored')
    await kit.all('update companies set sponsor__c = ?, contact__c = ? where id = ?', contact, contact, sponsored)
    const request = await kit.request({ contact_id: contact })
    for (const [resource, id] of [
      ['blocked_sender', live],
      ['blocked_sender', lifted],
      ['blocked_sender', domain],
      ['blocked_sender', other],
      ['projects__c', project],
      ['task', task],
      ['company', sponsored],
      ['action_request', request],
    ] as const)
      await seedEvent(kit, resource, id)
    const id = await queueErasure(kit, contact)
    return { contact, company, live, lifted, domain, other, project, task, sponsored, request, id }
  }

  it('hard-deletes the address rows of the person, live or lifted, with their events scrubbed, and no other', async () => {
    const w = await world()
    const was = await rowsById(kit, 'blocked_senders', [w.domain, w.other])
    const others = await eventsOf(kit, [w.domain, w.other])
    expect(await erase(kit, w.id)).toEqual({ phase: 'rows_done' })
    expect(await rowsById(kit, 'blocked_senders', [w.live, w.lifted])).toEqual([])
    expect(await rowsById(kit, 'blocked_senders', [w.domain, w.other])).toEqual(was)
    expect(await eventsOf(kit, [w.domain, w.other])).toEqual(others)
    const events = await eventsOf(kit, [w.live, w.lifted])
    expect(events).toHaveLength(2)
    expect(events.map((e) => [e.before, e.after, e.scrubbed_at])).toEqual(events.map(() => [null, null, RUN_AT]))
    expect(await kit.all('select * from purge_staged')).toEqual([])
  })

  it('sets every reference to the person to null, each row with one <object>.updated, the earlier events untouched', async () => {
    const w = await world()
    const kept = [w.project, w.task, w.sponsored, w.request]
    const earlier = await eventsOf(kit, kept)
    await erase(kit, w.id)
    const [project] = await rowsById(kit, 'projects__c', [w.project])
    expect([project!.contact, project!.second, project!.company]).toEqual([null, null, w.company])
    // Only the references to the person: the row's other extension fields stay.
    const [task] = await rowsById(kit, 'tasks', [w.task])
    expect([task!.contact__c, task!.company__c]).toEqual([null, w.company])
    const [company] = await rowsById(kit, 'companies', [w.sponsored])
    expect([company!.sponsor__c, company!.contact__c]).toEqual([null, null])
    expect((await rowsById(kit, 'action_requests', [w.request]))[0]!.contact_id).toBeNull()

    const now = await eventsOf(kit, kept)
    expect(now.slice(0, earlier.length)).toEqual(earlier)
    const added = now.slice(earlier.length)
    expect(added.map((e) => [e.resource_id, e.type, e.actor_id]).sort()).toEqual(
      [
        [w.project, 'projects__c.updated'],
        [w.task, 'task.updated'],
        [w.sponsored, 'company.updated'],
        [w.request, 'action_request.updated'],
      ]
        .map((e) => [...e, kit.e.user2Id.toLowerCase()])
        .sort(),
    )
    const record = (id: string) => added.find((e) => e.resource_id === id)!
    expect(JSON.parse(record(w.project).before as string).contact).toBe(w.contact)
    expect(JSON.parse(record(w.project).after as string).contact).toBeNull()
    expect(JSON.parse(record(w.sponsored).after as string).sponsor__c).toBeNull()
    expect(JSON.parse(record(w.request).after as string).contact_id).toBeNull()
  })

  it('takes the rows a chunk at a time, and goes back for a reference that appears afterwards (P4)', async () => {
    const w = await world()
    let phase = ''
    for (let i = 0; i < 40 && phase !== 'person'; i++)
      phase = (await erase(kit, w.id, { chunkSize: 1, maxChunks: 1 })).phase
    expect(phase).toBe('person')
    const late = await kit.custom('projects__c', { contact: w.contact, company: w.company })
    expect(await erase(kit, w.id, { maxChunks: 0 })).toEqual({ phase: 'references' })
    expect(await erase(kit, w.id)).toEqual({ phase: 'rows_done' })
    expect((await rowsById(kit, 'projects__c', [late]))[0]!.contact).toBeNull()
  })
})
