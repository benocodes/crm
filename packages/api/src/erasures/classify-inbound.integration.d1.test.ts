import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ObjectDeclaration } from '../custom/declaration.js'
import type { ExtendDeclarations } from '../custom/extend.js'
import { AT, openErasureKit, sorted, type ErasureKit } from '../test/erasure-kit.js'

// [[CORE882]] groups 2 to 4 ([[CORE875]] D28, 882.3, 882.4): references into what an erasure removes.
const contact = { kind: 'reference', target: 'contacts' } as const
const to = (target: string, required = false) =>
  ({ kind: 'reference', target, ...(required ? { required } : {}) }) as const

const NOW: Record<string, ObjectDeclaration> = {
  contracts__c: { fields: { signer: { ...contact, required: true }, memo: to('memos__c') } },
  // A required reference to a custom record, and another one on top of it.
  amendments__c: { fields: { contract: to('contracts__c', true) } },
  appendices__c: { fields: { amendment: to('amendments__c', true) } },
  memos__c: { fields: { about: contact, parent: to('memos__c'), task: to('tasks'), contract: to('contracts__c') } },
  replies__c: { fields: { memo: to('memos__c', true) } },
  steps__c: { fields: { signer: { ...contact, required: true }, previous: to('steps__c', true) } },
}
const NOW_EXTEND: ExtendDeclarations = { tasks: { contact__c: contact }, companies: { contact__c: contact } }
const EARLIER = {
  objects: {
    ...NOW,
    memos__c: { fields: { ...NOW.memos__c!.fields, old_memo: to('memos__c') } },
  } satisfies Record<string, ObjectDeclaration>,
  extend: NOW_EXTEND,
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
const candidates = async () => (await classify()).unless_kept.custom_records
const memo = (values: Record<string, unknown> = {}) => kit.custom('memos__c', { about: person, ...values })
const memos = (...ids: string[]) => sorted(ids).map((id) => ({ type: 'memos__c', id }))
/** A row of a table whose `id` the row itself may name. */
async function selfReferring(table: string, column: string, values: Record<string, unknown>) {
  const id = crypto.randomUUID()
  return kit.custom(table, { id, ...values, [column]: id })
}

describe('inbound references keep a D5 candidate (D28 (a))', () => {
  it('a candidate no row references stays a candidate', async () => {
    const alone = await memo()
    expect(await candidates()).toEqual(memos(alone))
  })

  it('referenced by a kept record linked to something else', async () => {
    const target = await memo()
    const kept = await kit.custom('memos__c', { parent: target })
    await kit.link(['memos__c', kept], ['companies', acme])
    expect(await candidates()).toEqual([])
  })

  it('referenced by a soft-deleted row', async () => {
    const target = await memo()
    await kit.custom('memos__c', { parent: target, deleted_at: AT })
    expect(await candidates()).toEqual([])
  })

  it('referenced through an archived column', async () => {
    const target = await memo()
    await kit.custom('memos__c', { old_memo: target })
    expect(await candidates()).toEqual([])
  })

  it('referenced by another candidate, which itself names the person (one pass, 876.3)', async () => {
    const target = await memo()
    await memo({ parent: target })
    // The referrer is kept for pointing at a record D5 itself judges, and the target for being referenced.
    expect(await candidates()).toEqual([])
  })

  it('keeps a task a custom record references, and not the other task', async () => {
    const referenced = await kit.task({ contact__c: person })
    const alone = await kit.task({ contact__c: person })
    await kit.custom('memos__c', { task: referenced })
    expect((await classify()).unless_kept.tasks).toEqual([alone])
  })

  it('a reference from a record D4 erases does not keep it', async () => {
    const target = await memo()
    await kit.custom('contracts__c', { signer: person, memo: target })
    expect(await candidates()).toEqual(memos(target))
  })
})

describe('D4 over required references (D28 (b))', () => {
  const always = async () => (await classify()).always.custom_records
  const rows = (...found: [string, string][]) =>
    found.map(([type, id]) => ({ type, id })).sort((a, b) => (`${a.type}:${a.id}` < `${b.type}:${b.id}` ? -1 : 1))

  it('a record requiring a record that requires the contact is erased too, at any depth', async () => {
    const contract = await kit.custom('contracts__c', { signer: person })
    const amendment = await kit.custom('amendments__c', { contract })
    const appendix = await kit.custom('appendices__c', { amendment })
    await kit.custom('amendments__c', { contract: await kit.custom('contracts__c', { signer: bob }) })
    expect(await always()).toEqual(
      rows(['contracts__c', contract], ['amendments__c', amendment], ['appendices__c', appendix]),
    )
  })

  it('not through a nullable reference to the contact', async () => {
    const target = await memo()
    await kit.custom('replies__c', { memo: target })
    expect(await always()).toEqual([])
  })

  it('a soft-deleted record at the end of the chain is erased too (876.12)', async () => {
    const contract = await kit.custom('contracts__c', { signer: person })
    const amendment = await kit.custom('amendments__c', { contract, deleted_at: AT })
    const appendix = await kit.custom('appendices__c', { amendment, deleted_at: AT })
    expect(await always()).toEqual(
      rows(['contracts__c', contract], ['amendments__c', amendment], ['appendices__c', appendix]),
    )
  })

  it('a table requiring itself, three rows closed into a ring, ends with all three', async () => {
    const first = await selfReferring('steps__c', 'previous', { signer: person })
    const second = await kit.custom('steps__c', { signer: bob, previous: first })
    const third = await kit.custom('steps__c', { signer: bob, previous: second })
    await kit.all('update steps__c set previous = ? where id = ?', third, first)
    await selfReferring('steps__c', 'previous', { signer: bob })
    expect(await always()).toEqual(rows(['steps__c', first], ['steps__c', second], ['steps__c', third]))
  })

  it('what points at such a record points at an erased one, and it is not listed again', async () => {
    const contract = await kit.custom('contracts__c', { signer: person })
    const amendment = await kit.custom('amendments__c', { contract })
    const note = await kit.note()
    await kit.link(['notes', note], ['amendments__c', amendment])
    const c = await classify()
    expect(c.unless_kept.notes).toEqual([note])
    expect(c.unless_kept.custom_records).toEqual([])
  })
})

describe('the references to set to null (D28 (c))', () => {
  const toNull = async () => (await classify()).references_to_null
  const at = (type: string, id: string, field: string, targetType: string, targetId: string) => ({
    type,
    id,
    field,
    target: { type: targetType, id: targetId },
  })

  it('a kept custom record naming the contact', async () => {
    const kept = await memo()
    await kit.link(['memos__c', kept], ['companies', acme])
    expect(await toNull()).toEqual([at('memos__c', kept, 'about', 'contacts', person)])
  })

  it('a built-in extension reference to the contact or to a merged-away one, soft-deleted or not', async () => {
    const old = await kit.merged(person, 'Ann old')
    const task = await kit.task({ contact__c: person, deleted_at: AT })
    await kit.link(['tasks', task], ['companies', acme])
    await kit.all('update companies set contact__c = ? where id = ?', old, acme)
    expect(await toNull()).toEqual([
      at('companies', acme, 'contact__c', 'contacts', old),
      at('tasks', task, 'contact__c', 'contacts', person),
    ])
  })

  it('a nullable reference to a custom record D4 erases, from a kept record', async () => {
    const contract = await kit.custom('contracts__c', { signer: person })
    const holder = await kit.custom('memos__c', { contract })
    // Linked to a company too, so it is kept (D5); one that pointed only at the contract would be erased, its reference with it (921.7).
    await kit.link(['memos__c', holder], ['companies', acme])
    expect(await toNull()).toEqual([at('memos__c', holder, 'contract', 'contracts__c', contract)])
  })

  it('not one from a record D5 erases: nothing is kept by id any more, so its reference goes with it (921.7)', async () => {
    const candidate = await memo()
    const c = await classify()
    expect(c.unless_kept.custom_records).toEqual(memos(candidate))
    expect(c.references_to_null).toEqual([])
  })

  it('not a null value, a reference to a record that stays, or one from a record D4 erases', async () => {
    const target = await memo({ about: null })
    await kit.custom('memos__c', {
      about: bob,
      parent: target,
      contract: await kit.custom('contracts__c', { signer: bob }),
    })
    await kit.task({ contact__c: bob })
    const contract = await kit.custom('contracts__c', { signer: person })
    await kit.custom('amendments__c', { contract })
    expect(await toNull()).toEqual([])
  })
})

describe('a deployment with no custom object and no extension field', () => {
  let bare: ErasureKit
  beforeAll(async () => {
    bare = await openErasureKit({}, {})
  })
  afterAll(() => bare.close())

  it('classifies with no reference to read', async () => {
    await bare.reset()
    const ann = await bare.contact('Ann')
    const note = await bare.note()
    await bare.link(['notes', note], ['contacts', ann])
    const c = await bare.classify(ann)
    expect(c.unless_kept.notes).toEqual([note])
    expect(c.always.custom_records).toEqual([])
    expect(c.references_to_null).toEqual([])
    expect(c.blockers).toEqual({ archived_references: [], connections: [] })
  })
})
