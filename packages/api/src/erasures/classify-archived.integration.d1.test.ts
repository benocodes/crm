import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ObjectDeclaration } from '../custom/declaration.js'
import type { ExtendDeclarations } from '../custom/extend.js'
import { AT, openErasureKit, type ErasureKit } from '../test/erasure-kit.js'

// [[CORE882]] group 1 ([[CORE875]] D27, 882.2): archived references. Archived = declared, applied, then removed from the schema file and applied again.
const contact = { kind: 'reference', target: 'contacts' } as const
const company = { kind: 'reference', target: 'companies' } as const

const NOW: Record<string, ObjectDeclaration> = {
  contracts__c: { fields: { signer: { ...contact, required: true } } },
  memos__c: { fields: { about: contact } },
}
const NOW_EXTEND: ExtendDeclarations = { tasks: { contact__c: contact } }
const EARLIER = {
  objects: {
    contracts__c: { fields: { ...NOW.contracts__c!.fields, old_witness: contact } },
    memos__c: {
      fields: {
        ...NOW.memos__c!.fields,
        old_company: company,
        old_contract: { kind: 'reference', target: 'contracts__c' },
      },
    },
    old_required__c: { fields: { who: { ...contact, required: true } } },
    old_optional__c: { fields: { who: contact, label: { kind: 'text' } } },
  } satisfies Record<string, ObjectDeclaration>,
  extend: {
    tasks: { contact__c: contact, old_contact__c: contact },
    companies: { old_contact__c: contact },
  } satisfies ExtendDeclarations,
}

let kit: ErasureKit
let person: string
let bob: string
let acme: string
beforeAll(async () => {
  kit = await openErasureKit(NOW, NOW_EXTEND, EARLIER)
})
afterAll(() => kit.close())
beforeEach(async () => {
  await kit.reset()
  person = await kit.contact('Ann')
  await kit.identity('ann@person.test', { contact_id: person })
  bob = await kit.contact('Bob')
  acme = await kit.company('Acme')
})
const classify = () => kit.classify(person)
const blockers = async () => (await classify()).blockers.archived_references
const one = (object: string, field: string, count = 1) => [{ object, field, count }]

describe('the archived schema of these cases', () => {
  it('has no declaration for what was removed, and still has the columns', async () => {
    expect(kit.definitions.definitions.map((d) => d.table)).toEqual(['contracts__c', 'memos__c'])
    const keys = await kit.all(
      `select m.name as t, f."from" as c from sqlite_master m join pragma_foreign_key_list(m.name) f where m.name in ('old_required__c', 'old_optional__c') and f."table" = 'contacts' order by t`,
    )
    expect(keys).toEqual([
      { t: 'old_optional__c', c: 'who' },
      { t: 'old_required__c', c: 'who' },
    ])
  })

  it('has no blocker when nothing archived names an erased record', async () => {
    await kit.custom('old_optional__c', { who: bob })
    await kit.custom('old_required__c', { who: bob })
    await kit.task({ old_contact__c: bob })
    expect((await classify()).blockers).toEqual({ archived_references: [], connections: [] })
  })
})

describe('what blocks the erasure (D27 (b))', () => {
  it('an archived table with a required reference to the contact', async () => {
    await kit.custom('old_required__c', { who: person })
    expect(await blockers()).toEqual(one('old_required__c', 'who'))
  })

  it('an archived table with a nullable reference to the contact, set', async () => {
    await kit.custom('old_optional__c', { who: person })
    expect(await blockers()).toEqual(one('old_optional__c', 'who'))
  })

  it('and not one whose reference is null', async () => {
    await kit.custom('old_optional__c', { who: null, label: 'x' })
    expect(await blockers()).toEqual([])
  })

  it('an archived column on a built-in naming the contact', async () => {
    await kit.task({ old_contact__c: person })
    expect(await blockers()).toEqual(one('tasks', 'old_contact__c'))
  })

  it('an archived column on a live custom object naming a custom record D4 erases (882.2)', async () => {
    const contract = await kit.custom('contracts__c', { signer: person })
    await kit.custom('memos__c', { old_contract: contract })
    expect(await blockers()).toEqual(one('memos__c', 'old_contract'))
  })

  it('a soft-deleted row of an archived table', async () => {
    await kit.custom('old_optional__c', { who: person, deleted_at: AT })
    expect(await blockers()).toEqual(one('old_optional__c', 'who'))
  })

  it('a row that D4 erases itself: the archived value is still invisible to the owner', async () => {
    await kit.custom('contracts__c', { signer: person, old_witness: person })
    expect(await blockers()).toEqual(one('contracts__c', 'old_witness'))
  })

  it('counts rows by object and field, a merged-away contact included, in order', async () => {
    const old = await kit.merged(person, 'Ann old')
    await kit.custom('old_optional__c', { who: person })
    await kit.custom('old_optional__c', { who: old })
    await kit.custom('old_optional__c', { who: bob })
    await kit.company('Cited')
    await kit.all('update companies set old_contact__c = ? where id = ?', old, acme)
    expect(await blockers()).toEqual([...one('companies', 'old_contact__c'), ...one('old_optional__c', 'who', 2)])
  })

  it('does not stop the classification: the sets are returned beside it', async () => {
    const note = await kit.note()
    await kit.link(['notes', note], ['contacts', person])
    await kit.custom('old_required__c', { who: person })
    const c = await classify()
    expect(c.blockers.archived_references).toHaveLength(1)
    expect(c.always.contacts).toEqual([person])
    expect(c.unless_kept.notes).toEqual([note])
  })
})

describe('an archived reference is a pointer for D5, like a declared one (D27 (a))', () => {
  it('a record whose declared reference names the person and whose archived one names a company is kept', async () => {
    await kit.custom('memos__c', { about: person, old_company: acme })
    expect((await classify()).unless_kept.custom_records).toEqual([])
  })

  it('with the archived column null it is erased unless kept', async () => {
    const memo = await kit.custom('memos__c', { about: person, old_company: null })
    expect((await classify()).unless_kept.custom_records).toEqual([{ type: 'memos__c', id: memo }])
  })

  it('a task whose only pointer is an archived reference to the person is erased unless kept, and blocks', async () => {
    const task = await kit.task({ old_contact__c: person })
    const c = await classify()
    expect(c.unless_kept.tasks).toEqual([task])
    expect(c.blockers.archived_references).toEqual(one('tasks', 'old_contact__c'))
  })

  it('a task linked to the person whose archived reference names another contact is kept', async () => {
    const task = await kit.task({ old_contact__c: bob })
    await kit.link(['tasks', task], ['contacts', person])
    expect((await classify()).unless_kept.tasks).toEqual([])
  })
})
