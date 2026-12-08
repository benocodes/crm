import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AT, openErasureKit, sorted, type ErasureKit, type Mail } from '../test/erasure-kit.js'

// [[CORE884]] ([[CORE875]] D4 as read by 882.20): the links of D4's custom records. [[CORE921]] (D8 as amended, 921.4): the kept records the person appears in,
// each once, that `erasures.preview` counts by type.
let kit: ErasureKit
let own: string
let person: string
let mine: string
let outsider: string
let acme: string
const PERSON = 'ann@person.test'
const OWNER = 'owner@vibase.test'
const OUTSIDER = 'bob@other.test'

beforeAll(async () => {
  kit = await openErasureKit()
})
afterAll(() => kit.close())
beforeEach(async () => {
  ;({ own } = await kit.reset())
  person = await kit.contact('Ann')
  mine = await kit.identity(PERSON, { contact_id: person })
  outsider = await kit.identity(OUTSIDER)
  acme = await kit.company('Acme')
})

const classify = () => kit.classify(person)
/** The kept records as `type:id`, in the classifier's order. */
const kept = async () => (await classify()).kept.map((r) => `${r.type}:${r.id}`)
const of = (...found: [string, string][]) => found.map(([type, id]) => `${type}:${id}`).sort()

describe("the links of D4's custom records (882.20)", () => {
  const links = async () => (await classify()).always.links

  it('a link from a deal to a record with a required reference to the contact', async () => {
    const contract = await kit.custom('contracts__c', { signer: person })
    const deal = await kit.deal('Renewal')
    const id = await kit.link(['deals', deal], ['contracts__c', contract])
    expect(await links()).toEqual([id])
  })

  it('and to the end of a chain of required references (D28 (b))', async () => {
    const contract = await kit.custom('contracts__c', { signer: person })
    const amendment = await kit.custom('projects__c', { contract })
    // `projects__c.contract` is nullable, so the chain is made of the contracts themselves.
    const second = await kit.custom('contracts__c', { signer: await kit.merged(person, 'Ann old') })
    const deal = await kit.deal('Renewal')
    const a = await kit.link(['contracts__c', second], ['deals', deal])
    const b = await kit.link(['companies', acme], ['contracts__c', contract])
    // A record reached through a nullable reference is not D4's, so its link is not.
    await kit.link(['deals', deal], ['projects__c', amendment])
    expect(await links()).toEqual(sorted([a, b]))
  })

  it('a record linked to a D4 record on either side, and a D5 candidate at the other end', async () => {
    const contract = await kit.custom('contracts__c', { signer: person })
    const note = await kit.note()
    const id = await kit.link(['notes', note], ['contracts__c', contract])
    const c = await classify()
    expect(c.unless_kept.notes).toEqual([note])
    expect(c.always.links).toEqual([id])
  })

  it('not a soft-deleted link', async () => {
    const contract = await kit.custom('contracts__c', { signer: person })
    await kit.link(['companies', acme], ['contracts__c', contract], { deleted: true })
    expect(await links()).toEqual([])
  })

  it('not a link of a D5 candidate that has no D4 record at an end: it goes with the record', async () => {
    const m = await kit.mail([PERSON, OWNER])
    const note = await kit.note()
    await kit.link(['notes', note], ['threads', m.threadId])
    const c = await classify()
    expect(c.unless_kept.notes).toEqual([note])
    expect(c.always.links).toEqual([])
  })
})

describe('took part (D8 (a))', () => {
  it('is empty for a person with no conversations', async () => {
    await kit.mail([OUTSIDER, OWNER])
    expect((await classify()).kept).toEqual([])
  })

  it('a thread with others once, though several of its messages name the person, and not one they had no part in', async () => {
    const first = await kit.mail([PERSON, OWNER, OUTSIDER])
    await kit.mail([OUTSIDER, PERSON], { reply: first })
    await kit.mail([PERSON, OUTSIDER], { reply: first })
    await kit.mail([OUTSIDER, OWNER])
    expect(await kept()).toEqual([`threads:${first.threadId}`])
  })

  // `interactions.message_id` is unique: a reaction is a message of its own, with one interaction, of kind `reaction`.
  it("the thread of the person's reaction, though they were not on the message they reacted to", async () => {
    const first = await kit.mail([OUTSIDER, OWNER])
    const reaction = await kit.mail([PERSON, OUTSIDER], { reply: first, kind: 'reaction' })
    expect(reaction.threadId).toBe(first.threadId)
    expect(await kept()).toEqual([`threads:${first.threadId}`])
  })

  it('nothing from a thread only between them and the team, which is erased', async () => {
    const m = await kit.mail([PERSON, OWNER])
    const c = await classify()
    expect(c.unless_kept.threads).toEqual([m.threadId])
    expect(c.kept).toEqual([])
  })

  it('a logged interaction with others, soft-deleted or not, and not one only with them', async () => {
    const others = await kit.logged([mine, outsider])
    const gone = await kit.logged([mine, outsider], { deleted_at: AT })
    const ours = await kit.logged([mine, own])
    // Without the person, not theirs.
    await kit.logged([outsider, own])
    const c = await classify()
    expect(c.unless_kept.interactions).toEqual([ours])
    expect(await kept()).toEqual(of(['interactions', others], ['interactions', gone]))
  })
})

describe('linked (D8 (b))', () => {
  const only = async (type: string, id: string) => expect(await kept()).toEqual([`${type}:${id}`])

  it('a deal, a tag and a note with another link', async () => {
    const deal = await kit.deal('Renewal')
    const tag = await kit.tag('VIP')
    const note = await kit.note()
    await kit.link(['contacts', person], ['deals', deal])
    await kit.link(['contacts', person], ['tags', tag])
    await kit.link(['contacts', person], ['notes', note])
    await kit.link(['companies', acme], ['notes', note])
    expect(await kept()).toEqual(of(['deals', deal], ['tags', tag], ['notes', note]))
  })

  it('a company, a file and another identity, under their own types', async () => {
    const file = (await kit.mail([OUTSIDER, OWNER], { attachments: 1 })).fileIds[0]!
    await kit.link(['contacts', person], ['companies', acme])
    await kit.link(['contacts', person], ['files', file])
    await kit.link(['contacts', person], ['identities', outsider])
    expect(await kept()).toEqual(of(['companies', acme], ['files', file], ['identities', outsider]))
  })

  it('not a note linked only to the person, which D5 erases', async () => {
    const note = await kit.note()
    await kit.link(['contacts', person], ['notes', note])
    const c = await classify()
    expect(c.unless_kept.notes).toEqual([note])
    expect(c.kept).toEqual([])
  })

  it('a deal linked to an identity', async () => {
    const deal = await kit.deal('Renewal')
    await kit.link(['deals', deal], ['identities', mine])
    await only('deals', deal)
  })

  it('another contact linked to the person, never the contacts merged into them', async () => {
    const cid = await kit.contact('Cid')
    const old = await kit.merged(person, 'Ann old')
    await kit.link(['contacts', person], ['contacts', cid])
    await kit.link(['contacts', person], ['contacts', old])
    await kit.link(['contacts', person], ['identities', mine])
    await only('contacts', cid)
  })

  it('a record linked to a D4 custom record, which itself is not counted', async () => {
    const contract = await kit.custom('contracts__c', { signer: person })
    const deal = await kit.deal('Renewal')
    await kit.link(['deals', deal], ['contracts__c', contract])
    await only('deals', deal)
  })

  it('a kept custom record whose reference is to be set to null (D28 (c))', async () => {
    const project = await kit.custom('projects__c', { contact: person, company: acme })
    const c = await classify()
    expect(c.references_to_null).toHaveLength(1)
    await only('projects__c', project)
  })

  it('a soft-deleted deal with a live link, and not a record whose link is soft-deleted', async () => {
    const gone = await kit.deal('Lost', { deleted_at: AT })
    const unlinked = await kit.deal('Dropped')
    await kit.link(['contacts', person], ['deals', gone])
    await kit.link(['contacts', person], ['deals', unlinked], { deleted: true })
    await only('deals', gone)
  })

  // Messages are not associable, so only a raw row links one; a captured interaction is counted the same way (921.4: a kept message counts under its thread).
  it('a message or a captured interaction of a kept thread, under its thread', async () => {
    const shared = await kit.mail([OUTSIDER, OWNER])
    const other = await kit.mail([OUTSIDER, OWNER])
    await kit.link(['contacts', person], ['messages', shared.messageId])
    await kit.link(['contacts', person], ['interactions', other.interactionId])
    expect(await kept()).toEqual(of(['threads', shared.threadId], ['threads', other.threadId]))
  })

  it('a logged interaction linked to them, which they did not take part in, under interactions', async () => {
    const logged = await kit.logged([outsider, own])
    await kit.link(['contacts', person], ['interactions', logged])
    expect(await kept()).toEqual([`interactions:${logged}`])
  })

  it('not what the erasure removes: erased threads, their messages, interactions and files, a logged one, a task', async () => {
    const ours = await kit.mail([PERSON, OWNER], { attachments: 1 })
    const logged = await kit.logged([mine, own])
    const task = await kit.task({ contact__c: person })
    for (const [type, id] of [
      ['threads', ours.threadId],
      ['messages', ours.messageId],
      ['interactions', ours.interactionId],
      ['files', ours.fileIds[0]!],
      ['interactions', logged],
      ['tasks', task],
    ] as const)
      await kit.link(['contacts', person], [type, id])
    const c = await classify()
    expect(c.unless_kept.threads).toEqual([ours.threadId])
    expect(c.unless_kept.tasks).toEqual([task])
    expect(c.kept).toEqual([])
  })

  it('a record the erasure removes is neither counted nor in references_to_null (921.7)', async () => {
    const project = await kit.custom('projects__c', { contact: person })
    const c = await classify()
    expect(c.unless_kept.custom_records).toEqual([{ type: 'projects__c', id: project }])
    expect(c.references_to_null).toEqual([])
    expect(c.kept).toEqual([])
  })
})

describe('each record once, whatever the reasons (921.4)', () => {
  let mail: Mail
  beforeEach(async () => {
    mail = await kit.mail([PERSON, OWNER, OUTSIDER])
  })

  it('a thread the person took part in and a message of which is linked', async () => {
    await kit.link(['contacts', person], ['messages', mail.messageId])
    expect(await kept()).toEqual([`threads:${mail.threadId}`])
  })

  it('a logged interaction that is both', async () => {
    const logged = await kit.logged([mine, outsider])
    await kit.link(['contacts', person], ['interactions', logged])
    expect(await kept()).toEqual(of(['interactions', logged], ['threads', mail.threadId]))
  })

  it('a task both linked to the person and naming them', async () => {
    const task = await kit.task({ contact__c: person, company__c: acme })
    await kit.link(['contacts', person], ['tasks', task])
    expect(await kept()).toEqual(of(['tasks', task], ['threads', mail.threadId]))
  })

  it('in order of type and then id', async () => {
    const deal = await kit.deal('Renewal')
    const notes = [await kit.note(), await kit.note()]
    await kit.link(['contacts', person], ['deals', deal])
    for (const note of notes) {
      await kit.link(['contacts', person], ['notes', note])
      await kit.link(['companies', acme], ['notes', note])
    }
    expect(await kept()).toEqual([
      `deals:${deal}`,
      ...sorted(notes).map((id) => `notes:${id}`),
      `threads:${mail.threadId}`,
    ])
  })
})
