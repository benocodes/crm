import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AT, openErasureKit, sorted, type ErasureKit, type Ref } from '../test/erasure-kit.js'

// [[CORE876]] group 4 ([[CORE875]] D5, 876.3, 876.4): notes, tasks and custom records erased unless kept.
let kit: ErasureKit
let person: string
let mine: string
let outsider: string
let company: string
let deal: string
const PERSON = 'ann@person.test'
const OUTSIDER = 'bob@other.test'
const OWNER = 'owner@vibase.test'

beforeAll(async () => {
  kit = await openErasureKit()
})
afterAll(() => kit.close())
beforeEach(async () => {
  await kit.reset()
  person = await kit.contact('Ann')
  mine = await kit.identity(PERSON, { contact_id: person })
  outsider = await kit.identity(OUTSIDER, { contact_id: await kit.contact('Bob') })
  company = await kit.company('Acme')
  deal = await kit.company('Not a deal, any other record')
})
const erased = async () => (await kit.classify(person)).unless_kept
const toPerson = (): Ref => ['contacts', person]
const noteLinkedTo = async (...refs: Ref[]) => {
  const id = await kit.note()
  for (const ref of refs) await kit.link(['notes', id], ref)
  return id
}

describe('notes', () => {
  it('linked to the contact only: erased', async () => {
    const note = await noteLinkedTo(toPerson())
    expect((await erased()).notes).toEqual([note])
  })

  it('linked to the contact and a deal: not', async () => {
    await noteLinkedTo(toPerson(), ['companies', deal])
    expect((await erased()).notes).toEqual([])
  })

  it('linked to the contact and an only-between thread, and to its interaction and its file: erased', async () => {
    const m = await kit.mail([PERSON, OWNER], { attachments: 1 })
    const note = await noteLinkedTo(
      toPerson(),
      ['threads', m.threadId],
      ['interactions', m.interactionId],
      ['files', m.fileIds[0]!],
    )
    const alone = await noteLinkedTo(['threads', m.threadId])
    expect((await erased()).notes).toEqual(sorted([note, alone]))
  })

  it('linked to a thread with others, or to its interaction: not', async () => {
    const m = await kit.mail([PERSON, OUTSIDER], { attachments: 1 })
    await noteLinkedTo(toPerson(), ['threads', m.threadId])
    await noteLinkedTo(toPerson(), ['interactions', m.interactionId])
    await noteLinkedTo(toPerson(), ['files', m.fileIds[0]!])
    expect((await erased()).notes).toEqual([])
  })

  it('linked to a logged interaction only between them and the team: erased; with others: not', async () => {
    const only = await noteLinkedTo(['interactions', await kit.logged([mine])])
    await noteLinkedTo(['interactions', await kit.logged([mine, outsider])])
    expect((await erased()).notes).toEqual([only])
  })

  it('linked to a merged-away contact or an identity of theirs: erased', async () => {
    const old = await noteLinkedTo(['contacts', await kit.merged(person, 'Ann old')])
    const byIdentity = await noteLinkedTo(['identities', mine])
    expect((await erased()).notes).toEqual(sorted([old, byIdentity]))
  })

  it('linked to no record: not', async () => {
    await kit.note()
    expect((await erased()).notes).toEqual([])
  })

  it('soft-deleted, its soft-deleted link naming only the person: erased', async () => {
    const note = await kit.note({ deleted_at: AT })
    await kit.link(['notes', note], toPerson(), { deleted: true })
    expect((await erased()).notes).toEqual([note])
  })

  it('soft-deleted, one of its soft-deleted links naming someone else: not', async () => {
    const note = await kit.note({ deleted_at: AT })
    await kit.link(['notes', note], toPerson(), { deleted: true })
    await kit.link(['notes', note], ['companies', company], { deleted: true })
    expect((await erased()).notes).toEqual([])
  })

  it('live, with a soft-deleted link to someone else and a live link to the person: erased', async () => {
    const note = await noteLinkedTo(toPerson())
    await kit.link(['notes', note], ['companies', company], { deleted: true })
    expect((await erased()).notes).toEqual([note])
  })

  it('live, its only link to the person soft-deleted: not', async () => {
    const note = await kit.note()
    await kit.link(['notes', note], toPerson(), { deleted: true })
    expect((await erased()).notes).toEqual([])
  })

  it('linked to a custom record that is always erased: erased', async () => {
    const contract = await kit.custom('contracts__c', { signer: person })
    const note = await noteLinkedTo(['contracts__c', contract])
    expect((await erased()).notes).toEqual([note])
  })
})

describe('one pass: erased-candidate records are not judged against each other', () => {
  // Here the second record names the person too, so it is read and judged: only the one-pass rule keeps it.
  // The referenced record is kept too, because a row names it ([[CORE875]] D28 (a)).
  it('a record naming the person and an erased-candidate record is not erased, nor is that record', async () => {
    const parent = await kit.custom('projects__c', { contact: person })
    await kit.custom('projects__c', { contact: person, parent })
    const note = await noteLinkedTo(toPerson())
    const task = await kit.task({ contact__c: person })
    await kit.link(['tasks', task], ['notes', note])
    const got = await erased()
    expect(got.custom_records).toEqual([])
    expect(got.tasks).toEqual([])
    expect(got.notes).toEqual([])
  })

  it('a task linked only to another erased-candidate note is not erased', async () => {
    const note = await noteLinkedTo(toPerson())
    const task = await kit.task()
    await kit.link(['tasks', task], ['notes', note])
    const got = await erased()
    expect(got.tasks).toEqual([])
    // The note is linked to the task too, which is not erased, so it stays as well.
    expect(got.notes).toEqual([])
  })

  it('a custom record referencing an erased-candidate custom record is not erased', async () => {
    const parent = await kit.custom('projects__c', { contact: person })
    await kit.custom('projects__c', { parent })
    expect((await erased()).custom_records).toEqual([])
  })
})

describe('tasks', () => {
  it('linked to the contact only: erased, whatever principal is assigned', async () => {
    const task = await kit.task({ assignee_id: kit.e.userId })
    await kit.link(['tasks', task], toPerson())
    expect((await erased()).tasks).toEqual([task])
  })

  it('referring to the contact through an extension field, with no link: erased', async () => {
    const task = await kit.task({ contact__c: person, assignee_id: kit.e.userId })
    expect((await erased()).tasks).toEqual([task])
  })

  it('referring to a company as well, or linked to one: not', async () => {
    await kit.task({ contact__c: person, company__c: company })
    const linked = await kit.task({ contact__c: person })
    await kit.link(['tasks', linked], ['companies', company])
    const referring = await kit.task({ company__c: company })
    await kit.link(['tasks', referring], toPerson())
    expect((await erased()).tasks).toEqual([])
  })

  it('assigned only, with no record named: not', async () => {
    await kit.task({ assignee_id: kit.e.userId })
    expect((await erased()).tasks).toEqual([])
  })

  it('soft-deleted, referring to a merged-away contact: erased', async () => {
    const old = await kit.merged(person, 'Ann old')
    const task = await kit.task({ contact__c: old, deleted_at: AT })
    expect((await erased()).tasks).toEqual([task])
  })
})

describe('custom records', () => {
  it('a nullable reference to the contact and nothing else: erased, an owner principal aside', async () => {
    const live = await kit.custom('projects__c', { contact: person, second: person, owner: kit.e.userId })
    const gone = await kit.custom('projects__c', { second: person, deleted_at: AT })
    expect((await erased()).custom_records).toEqual(sorted([live, gone]).map((id) => ({ type: 'projects__c', id })))
  })

  it('a nullable reference to the contact and a link to a company: not', async () => {
    const record = await kit.custom('projects__c', { contact: person })
    await kit.link(['projects__c', record], ['companies', company])
    expect((await erased()).custom_records).toEqual([])
  })

  it('a reference to the contact and another to a company, or to another contact: not', async () => {
    await kit.custom('projects__c', { contact: person, company })
    await kit.custom('projects__c', { contact: person, second: await kit.contact('Cid') })
    expect((await erased()).custom_records).toEqual([])
  })

  it('linked to the contact only, with no reference: erased', async () => {
    const record = await kit.custom('projects__c')
    await kit.link(['projects__c', record], toPerson())
    expect((await erased()).custom_records).toEqual([{ type: 'projects__c', id: record }])
  })

  it('referring to a custom record that is always erased: erased, and that one is not listed again', async () => {
    const contract = await kit.custom('contracts__c', { signer: person })
    const record = await kit.custom('projects__c', { contract })
    await kit.link(['contracts__c', contract], toPerson())
    const c = await kit.classify(person)
    expect(c.unless_kept.custom_records).toEqual([{ type: 'projects__c', id: record }])
    expect(c.always.custom_records).toEqual([{ type: 'contracts__c', id: contract }])
  })

  it("another person's records are left out", async () => {
    const cid = await kit.contact('Cid')
    await kit.custom('projects__c', { contact: cid })
    await kit.task({ contact__c: cid })
    await noteLinkedTo(['contacts', cid])
    expect(await erased()).toEqual({
      threads: [],
      interactions: [],
      notes: [],
      tasks: [],
      calendar_events: [],
      custom_records: [],
    })
  })
})

describe('empty state', () => {
  it('a person with no notes, tasks or custom records yields empty sets', async () => {
    expect(await erased()).toEqual({
      threads: [],
      interactions: [],
      notes: [],
      tasks: [],
      calendar_events: [],
      custom_records: [],
    })
  })
})
