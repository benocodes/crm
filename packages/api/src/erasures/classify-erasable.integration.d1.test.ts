import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ObjectDeclaration } from '../custom/declaration.js'
import type { ExtendDeclarations } from '../custom/extend.js'
import { AT, openErasureKit, type ErasureKit } from '../test/erasure-kit.js'

// [[CORE884]] ([[CORE875]] D9, 884.6): which listed items the owner may erase.
const contact = { kind: 'reference', target: 'contacts' } as const
const to = (target: string) => ({ kind: 'reference', target }) as const

const NOW: Record<string, ObjectDeclaration> = {
  // The record under test: it names the person and a company, so it is kept and listed.
  items__c: { fields: { about: contact, company: to('companies') } },
  // Whatever names an item.
  pointers__c: { fields: { item: to('items__c'), task: to('tasks'), company: to('companies') } },
  // Erased by D4 with its signer.
  signed__c: { fields: { signer: { ...contact, required: true }, item: to('items__c') } },
}
const EXTEND: ExtendDeclarations = {}
const EARLIER = {
  objects: {
    ...NOW,
    pointers__c: { fields: { ...NOW.pointers__c!.fields, old_item: to('items__c') } },
    gone__c: { fields: { label: { kind: 'text' } } },
  } satisfies Record<string, ObjectDeclaration>,
  extend: EXTEND,
}

let kit: ErasureKit
let person: string
let mine: string
let outsider: string
let acme: string
beforeAll(async () => {
  kit = await openErasureKit(NOW, EXTEND, EARLIER)
})
afterAll(() => kit.close())
beforeEach(async () => {
  await kit.reset()
  person = await kit.contact('Ann')
  mine = await kit.identity('ann@person.test', { contact_id: person })
  outsider = await kit.identity('bob@other.test')
  acme = await kit.company('Acme')
})

const erasable = async () =>
  Object.fromEntries((await kit.classify(person)).review.map((r) => [`${r.type}:${r.id}`, r.erasable]))
const linkToPerson = (type: string, id: string) => kit.link(['contacts', person], [type, id])

describe('the erasable kinds', () => {
  it('a message, a note, a task and a logged interaction', async () => {
    const m = await kit.mail(['ann@person.test', 'bob@other.test'])
    const note = await kit.note()
    const task = await kit.task()
    const logged = await kit.logged([mine, outsider])
    await linkToPerson('notes', note)
    await kit.link(['companies', acme], ['notes', note])
    await linkToPerson('tasks', task)
    await kit.link(['companies', acme], ['tasks', task])
    expect(await erasable()).toEqual({
      [`messages:${m.messageId}`]: true,
      [`notes:${note}`]: true,
      [`tasks:${task}`]: true,
      [`interactions:${logged}`]: true,
    })
  })

  it('and no other kind: a deal, a company, a tag, a contact, an identity, a thread, a captured interaction, a file', async () => {
    const deal = await kit.deal('Renewal')
    const tag = await kit.tag('VIP')
    const cid = await kit.contact('Cid')
    const theirs = await kit.identity('cid@other.test', { contact_id: cid })
    const m = await kit.mail(['bob@other.test', 'owner@vibase.test'], { attachments: 1 })
    const found: [string, string][] = [
      ['deals', deal],
      ['companies', acme],
      ['tags', tag],
      ['contacts', cid],
      ['identities', theirs],
      ['threads', m.threadId],
      ['interactions', m.interactionId],
      ['files', m.fileIds[0]!],
    ]
    for (const [type, id] of found) await linkToPerson(type, id)
    expect(await erasable()).toEqual(Object.fromEntries(found.map(([type, id]) => [`${type}:${id}`, false])))
  })

  it('not a record of an object the schema no longer declares', async () => {
    const gone = await kit.custom('gone__c', { label: 'old' })
    await linkToPerson('gone__c', gone)
    expect(await erasable()).toEqual({ [`gone__c:${gone}`]: false })
  })
})

describe('a listed custom record', () => {
  const item = () => kit.custom('items__c', { about: person, company: acme })
  /** A kept row: it names a company as well. */
  const pointer = (values: Record<string, unknown>) => kit.custom('pointers__c', { company: acme, ...values })
  const only = async (id: string) => (await erasable())[`items__c:${id}`]

  it('is erasable when nothing names it', async () => {
    expect(await only(await item())).toBe(true)
  })

  it('is not when a kept record names it through a nullable reference', async () => {
    const target = await item()
    await pointer({ item: target })
    expect(await only(target)).toBe(false)
  })

  it('is erasable when the same reference is null', async () => {
    const target = await item()
    await pointer({ item: null })
    expect(await only(target)).toBe(true)
  })

  it('is not when a soft-deleted kept row names it', async () => {
    const target = await item()
    await pointer({ item: target, deleted_at: AT })
    expect(await only(target)).toBe(false)
  })

  it('is not when an archived reference of a kept row names it', async () => {
    const target = await item()
    await pointer({ old_item: target })
    expect(await only(target)).toBe(false)
  })

  it('is erasable when only a record the erasure removes names it', async () => {
    const target = await item()
    await kit.custom('signed__c', { signer: person, item: target })
    expect(await only(target)).toBe(true)
  })

  it('and one item named does not make another not erasable', async () => {
    const named = await item()
    const free = await item()
    await pointer({ item: named })
    expect(await only(named)).toBe(false)
    expect(await only(free)).toBe(true)
  })
})

describe('a listed task (884.19)', () => {
  /** Linked to the person and to a company, so it is kept and listed. */
  const task = async () => {
    const id = await kit.task()
    await linkToPerson('tasks', id)
    await kit.link(['companies', acme], ['tasks', id])
    return id
  }
  const pointer = (values: Record<string, unknown>) => kit.custom('pointers__c', { company: acme, ...values })
  const only = async (id: string) => (await erasable())[`tasks:${id}`]

  it('is not erasable when a kept custom record names it through a nullable reference', async () => {
    const target = await task()
    await pointer({ task: target })
    expect(await only(target)).toBe(false)
  })

  it('is erasable when the same reference is null', async () => {
    const target = await task()
    await pointer({ task: null })
    expect(await only(target)).toBe(true)
  })

  it('is not erasable when a soft-deleted kept row names it', async () => {
    const target = await task()
    await pointer({ task: target, deleted_at: AT })
    expect(await only(target)).toBe(false)
  })
})
