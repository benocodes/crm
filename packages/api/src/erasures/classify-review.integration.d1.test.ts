import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { AT, openErasureKit, sorted, type ErasureKit, type Mail } from '../test/erasure-kit.js'

// [[CORE884]] ([[CORE875]] D4 as read by 882.20, D8 (a) and (b), 884.3 to 884.5): the links of D4's custom records, and the structural review list.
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
/** The review list as `type:id` to its reasons. */
const reasons = async () => Object.fromEntries((await classify()).review.map((r) => [`${r.type}:${r.id}`, r.reasons]))
const listed = async () => Object.keys(await reasons()).sort()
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

describe('participant (D8 (a))', () => {
  it('is empty for a person with no conversations', async () => {
    await kit.mail([OUTSIDER, OWNER])
    expect((await classify()).review).toEqual([])
  })

  it('lists the messages of a thread with others that name the person, not one they had no part in', async () => {
    const first = await kit.mail([PERSON, OWNER, OUTSIDER])
    await kit.mail([OUTSIDER, OWNER], { reply: first })
    const rows = await kit.all('select id, thread_id from messages')
    expect(new Set(rows.map((r) => r.thread_id))).toEqual(new Set([first.threadId]))
    expect(rows).toHaveLength(2)
    expect(await reasons()).toEqual({ [`messages:${first.messageId}`]: ['participant'] })
  })

  // `interactions.message_id` is unique: a reaction is a message of its own, with one interaction, of kind `reaction`.
  it("lists the person's reaction, not the message they reacted to without being on it", async () => {
    const first = await kit.mail([OUTSIDER, OWNER])
    const reaction = await kit.mail([PERSON, OUTSIDER], { reply: first, kind: 'reaction' })
    const rows = await kit.all('select kind from interactions order by kind')
    expect(rows.map((r) => r.kind)).toEqual(['message', 'reaction'])
    expect(reaction.threadId).toBe(first.threadId)
    expect(await listed()).toEqual(of(['messages', reaction.messageId]))
  })

  it('lists nothing from a thread only between them and the team, which is erased', async () => {
    const m = await kit.mail([PERSON, OWNER])
    const c = await classify()
    expect(c.unless_kept.threads).toEqual([m.threadId])
    expect(c.review).toEqual([])
  })

  it('lists a logged interaction with others, soft-deleted or not, and not one only with them', async () => {
    const others = await kit.logged([mine, outsider])
    const gone = await kit.logged([mine, outsider], { deleted_at: AT })
    const ours = await kit.logged([mine, own])
    // Without the person, not theirs.
    await kit.logged([outsider, own])
    const c = await classify()
    expect(c.unless_kept.interactions).toEqual([ours])
    expect(await listed()).toEqual(of(['interactions', others], ['interactions', gone]))
    expect(c.review.map((r) => r.reasons)).toEqual([['participant'], ['participant']])
  })
})

describe('linked (D8 (b))', () => {
  const linked = async (type: string, id: string) => expect(await reasons()).toEqual({ [`${type}:${id}`]: ['linked'] })

  it('a deal, a tag and a note with another link', async () => {
    const deal = await kit.deal('Renewal')
    const tag = await kit.tag('VIP')
    const note = await kit.note()
    await kit.link(['contacts', person], ['deals', deal])
    await kit.link(['contacts', person], ['tags', tag])
    await kit.link(['contacts', person], ['notes', note])
    await kit.link(['companies', acme], ['notes', note])
    expect(await listed()).toEqual(of(['deals', deal], ['tags', tag], ['notes', note]))
  })

  it('not a note linked only to the person, which D5 erases', async () => {
    const note = await kit.note()
    await kit.link(['contacts', person], ['notes', note])
    const c = await classify()
    expect(c.unless_kept.notes).toEqual([note])
    expect(c.review).toEqual([])
  })

  it('a deal linked to an identity', async () => {
    const deal = await kit.deal('Renewal')
    await kit.link(['deals', deal], ['identities', mine])
    await linked('deals', deal)
  })

  it('another contact linked to the person, never the contacts merged into them', async () => {
    const cid = await kit.contact('Cid')
    const old = await kit.merged(person, 'Ann old')
    await kit.link(['contacts', person], ['contacts', cid])
    await kit.link(['contacts', person], ['contacts', old])
    await kit.link(['contacts', person], ['identities', mine])
    await linked('contacts', cid)
  })

  it('a record linked to a D4 custom record, which itself is not listed', async () => {
    const contract = await kit.custom('contracts__c', { signer: person })
    const deal = await kit.deal('Renewal')
    await kit.link(['deals', deal], ['contracts__c', contract])
    await linked('deals', deal)
  })

  it('a kept custom record whose reference is to be set to null (D28 (c))', async () => {
    const project = await kit.custom('projects__c', { contact: person, company: acme })
    const c = await classify()
    expect(c.references_to_null).toHaveLength(1)
    await linked('projects__c', project)
  })

  it('a soft-deleted deal with a live link, and not a record whose link is soft-deleted', async () => {
    const gone = await kit.deal('Lost', { deleted_at: AT })
    const unlinked = await kit.deal('Dropped')
    await kit.link(['contacts', person], ['deals', gone])
    await kit.link(['contacts', person], ['deals', unlinked], { deleted: true })
    await linked('deals', gone)
  })

  it('not what the erasure removes: erased threads, their messages, interactions and files, a logged one, a task', async () => {
    const ours = await kit.mail([PERSON, OWNER], { attachments: 1 })
    const logged = await kit.logged([mine, own])
    const task = await kit.task({ contact__c: person })
    for (const [type, id] of [
      ['threads', ours.threadId],
      // Messages are not associable, so only a raw row links one; it is listed or not by the same rule.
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
    expect(c.review).toEqual([])
  })

  it('not a record the erasure removes that a reference to set to null names', async () => {
    // A D5 candidate naming the contact is in `references_to_null` (the owner may keep it), but while it is erased it is not reviewed.
    const project = await kit.custom('projects__c', { contact: person })
    const c = await classify()
    expect(c.references_to_null).toHaveLength(1)
    expect(c.unless_kept.custom_records).toEqual([{ type: 'projects__c', id: project }])
    expect(c.review).toEqual([])
  })
})

describe('one item per record, with every reason (884.5)', () => {
  let mail: Mail
  beforeEach(async () => {
    mail = await kit.mail([PERSON, OWNER, OUTSIDER])
  })

  it('a message that is both participant and linked', async () => {
    await kit.link(['contacts', person], ['messages', mail.messageId])
    expect(await reasons()).toEqual({ [`messages:${mail.messageId}`]: ['participant', 'linked'] })
    expect((await classify()).review).toHaveLength(1)
  })

  it('a logged interaction that is both', async () => {
    const logged = await kit.logged([mine, outsider])
    await kit.link(['contacts', person], ['interactions', logged])
    expect((await reasons())[`interactions:${logged}`]).toEqual(['participant', 'linked'])
  })

  it('lists records in order of type and then id', async () => {
    const deal = await kit.deal('Renewal')
    const notes = [await kit.note(), await kit.note()]
    await kit.link(['contacts', person], ['deals', deal])
    for (const note of notes) {
      await kit.link(['contacts', person], ['notes', note])
      await kit.link(['companies', acme], ['notes', note])
    }
    expect((await classify()).review.map((r) => `${r.type}:${r.id}`)).toEqual([
      `deals:${deal}`,
      `messages:${mail.messageId}`,
      ...sorted(notes).map((id) => `notes:${id}`),
    ])
  })
})
