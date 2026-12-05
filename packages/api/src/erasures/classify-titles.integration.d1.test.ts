import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ObjectDeclaration } from '../custom/declaration.js'
import type { ExtendDeclarations } from '../custom/extend.js'
import { AT, openErasureKit, type ErasureKit } from '../test/erasure-kit.js'

// [[CORE884]] (884.7, 884.8): the title of every record the classifier lists, one case per kind and fallback.
const contact = { kind: 'reference', target: 'contacts' } as const
const text = { kind: 'text' } as const
const company = { kind: 'reference', target: 'companies' } as const
const about = { about: contact, company }

const OBJECTS: Record<string, ObjectDeclaration> = {
  // `name` is not the first field, nor the first text field.
  named__c: { fields: { code: text, name: text, ...about } },
  // No `name`: the first text field, after an integer and an enum.
  memos__c: {
    fields: { rank: { kind: 'integer' }, mood: { kind: 'enum', values: ['good'] }, body: text, extra: text, ...about },
  },
  tallies__c: { fields: { total: { kind: 'integer' }, ...about } },
  // A `name` of another kind than text is still the name.
  numbered__c: { fields: { label: text, name: { kind: 'integer' }, ...about } },
  signed__c: { fields: { signer: { ...contact, required: true }, label: text } },
}
const EXTEND: ExtendDeclarations = {}

let kit: ErasureKit
let own: string
let person: string
let mine: string
let outsider: string
let acme: string
beforeAll(async () => {
  kit = await openErasureKit(OBJECTS, EXTEND)
})
afterAll(() => kit.close())
beforeEach(async () => {
  ;({ own } = await kit.reset())
  person = await kit.contact('Ann')
  mine = await kit.identity('ann@person.test', { contact_id: person })
  outsider = await kit.identity('bob@other.test')
  acme = await kit.company('Acme Corp')
})

const classify = () => kit.classify(person)
/** The title of an erased-unless-kept or always-erased record. */
const titleOf = async (type: string, id: string) => (await classify()).titles[`${type}:${id}`]
/** The title of a review item. */
const reviewed = async (type: string, id: string) =>
  (await classify()).review.find((r) => r.type === type && r.id === id)?.title
const linkToPerson = (type: string, id: string) => kit.link(['contacts', person], [type, id])
const erased = async (type: string, values: Record<string, unknown>) => kit.custom(type, values)

describe('the records D4 always erases', () => {
  it('a contact by name, a nameless one null, an identity by value, a custom record by its text field', async () => {
    const old = await kit.merged(person, 'Ann old')
    const nameless = await kit.contact(null, { deleted_at: AT, merged_into_id: person })
    const signed = await erased('signed__c', { signer: person, label: 'Lease' })
    const c = await classify()
    expect(c.titles).toEqual({
      [`contacts:${person}`]: 'Ann',
      [`contacts:${old}`]: 'Ann old',
      [`contacts:${nameless}`]: null,
      [`identities:${mine}`]: 'ann@person.test',
      [`signed__c:${signed}`]: 'Lease',
    })
  })
})

describe('the records erased unless kept', () => {
  it('a thread by its subject, and a thread without one has none', async () => {
    const m = await kit.mail(['ann@person.test', 'owner@vibase.test'], { subject: 'Lunch on Friday' })
    const bare = await kit.mail(['ann@person.test', 'owner@vibase.test'], { subject: null })
    expect(await titleOf('threads', m.threadId)).toBe('Lunch on Friday')
    expect(await titleOf('threads', bare.threadId)).toBeNull()
  })

  it('a logged interaction by the first line of its summary', async () => {
    const id = await kit.logged([mine, own], { summary: 'Met at the fair\nTalked for an hour' })
    expect(await titleOf('interactions', id)).toBe('Met at the fair')
  })

  it('a note by its title, and without one by the first line of its content', async () => {
    const titled = await kit.note({ title: 'Call notes', content: 'Other text' })
    const untitled = await kit.note({ title: null, content: '\r\n  \n  First line  \r\nSecond line' })
    for (const id of [titled, untitled]) await linkToPerson('notes', id)
    expect(await titleOf('notes', titled)).toBe('Call notes')
    expect(await titleOf('notes', untitled)).toBe('First line')
  })

  it('a task by its title', async () => {
    const id = await kit.task({ title: 'Send the offer' })
    await linkToPerson('tasks', id)
    expect(await titleOf('tasks', id)).toBe('Send the offer')
  })

  it('a custom record by its name field', async () => {
    const id = await erased('named__c', { code: 'X-1', name: 'Roof repair', about: person })
    expect(await titleOf('named__c', id)).toBe('Roof repair')
  })

  it('a custom record by its name field whatever its kind', async () => {
    const id = await erased('numbered__c', { label: 'Lot', name: 7, about: person })
    expect(await titleOf('numbered__c', id)).toBe('7')
  })

  it('a title longer than 120 characters is cut to 120, not through a character', async () => {
    const long = `${'a'.repeat(119)}\u{1F600}tail`
    const id = await kit.note({ title: long })
    await linkToPerson('notes', id)
    const title = (await titleOf('notes', id))!
    expect(title).toBe(`${'a'.repeat(119)}\u{1F600}`)
    expect([...title]).toHaveLength(120)
  })
})

describe('the review items', () => {
  it("a message by its thread's subject, and a captured interaction too", async () => {
    const m = await kit.mail(['ann@person.test', 'bob@other.test'], { subject: 'Quote' })
    await linkToPerson('interactions', m.interactionId)
    await linkToPerson('threads', m.threadId)
    expect(await reviewed('messages', m.messageId)).toBe('Quote')
    expect(await reviewed('interactions', m.interactionId)).toBe('Quote')
    expect(await reviewed('threads', m.threadId)).toBe('Quote')
  })

  it('a logged interaction by the first line of its summary', async () => {
    const id = await kit.logged([mine, outsider], { summary: '\nPhone call\nAbout the roof' })
    expect(await reviewed('interactions', id)).toBe('Phone call')
  })

  it('a deal, a company, a contact and a tag by name, an identity by value, a file by name', async () => {
    const deal = await kit.deal('Renewal')
    const cid = await kit.contact('Cid')
    const theirs = await kit.identity('cid@other.test', { contact_id: cid })
    const tag = await kit.tag('VIP')
    const m = await kit.mail(['bob@other.test', 'owner@vibase.test'], { attachments: 1 })
    const file = m.fileIds[0]!
    const expected: [string, string, unknown][] = [
      ['deals', deal, 'Renewal'],
      ['companies', acme, 'Acme Corp'],
      ['contacts', cid, 'Cid'],
      ['identities', theirs, 'cid@other.test'],
      ['tags', tag, 'VIP'],
      ['files', file, (await kit.all('select name from files where id = ?', file))[0]!.name],
    ]
    for (const [type, id] of expected) await linkToPerson(type, id)
    for (const [type, id, title] of expected) expect(await reviewed(type, id), type).toBe(title)
  })

  it('a custom record: its name, even when null, else its first text field, else null', async () => {
    const named = await erased('named__c', { code: 'X-1', name: 'Roof', about: person, company: acme })
    const unnamed = await erased('named__c', { code: 'X-2', name: null, about: person, company: acme })
    const memo = await erased('memos__c', {
      rank: 1,
      mood: 'good',
      body: 'Body text\nmore',
      extra: 'Extra',
      about: person,
      company: acme,
    })
    const tally = await erased('tallies__c', { total: 3, about: person, company: acme })
    expect(await reviewed('named__c', named)).toBe('Roof')
    expect(await reviewed('named__c', unnamed)).toBeNull()
    expect(await reviewed('memos__c', memo)).toBe('Body text')
    expect(await reviewed('tallies__c', tally)).toBeNull()
  })
})
