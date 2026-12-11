import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { CONTACT_NON_FK_REFERENCES, CONTACT_REFERENCES, IDENTITY_REFERENCES } from '../identity/merge.js'
import { notes } from '../resources/notes.js'
import { AT, MAILBOX_1, openErasureKit, sorted, type ErasureKit } from '../test/erasure-kit.js'

// [[CORE876]] group 3 ([[CORE875]] D4, 876.7): what is always erased, one case per source.
let kit: ErasureKit
let person: string
let mine: string
let outsider: string
let company: string
const PERSON = 'ann@person.test'
const OUTSIDER = 'bob@other.test'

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
})
const always = async () => (await kit.classify(person)).always

describe('participant rows', () => {
  it('lists every row naming one of the identities, in a kept thread with others, an erased one and a logged one', async () => {
    await kit.mail([PERSON, OUTSIDER])
    await kit.mail([PERSON, 'owner@vibase.test'])
    await kit.logged([mine, outsider])
    const rows = await kit.all('select id from interaction_participants where identity_id = ?', mine)
    expect(rows).toHaveLength(3)
    expect(sorted((await always()).participants)).toEqual(sorted(rows.map((r) => r.id as string)))
  })
})

describe('live links', () => {
  // `companies` < `contacts` < `identities` < `notes`: the stored side follows from the other type.
  it('lists a link with the contact on the a side', async () => {
    const id = await kit.link(['contacts', person], ['notes', await kit.note()])
    expect((await kit.all('select a_type from associations'))[0]!.a_type).toBe('contacts')
    expect((await always()).links).toEqual([id])
  })

  it('lists a link with the contact on the b side', async () => {
    const id = await kit.link(['companies', company], ['contacts', person])
    expect((await kit.all('select b_type from associations'))[0]!.b_type).toBe('contacts')
    expect((await always()).links).toEqual([id])
  })

  it('lists a link of a merged-away contact', async () => {
    const old = await kit.merged(person, 'Ann old')
    const id = await kit.link(['companies', company], ['contacts', old])
    expect((await always()).links).toEqual([id])
  })

  it('lists links with an identity on either side', async () => {
    const a = await kit.link(['identities', mine], ['notes', await kit.note()])
    const b = await kit.link(['companies', company], ['identities', mine])
    expect(sorted((await always()).links)).toEqual(sorted([a, b]))
  })

  it("does not list a soft-deleted link or another contact's", async () => {
    await kit.link(['contacts', person], ['notes', await kit.note()], { deleted: true })
    await kit.link(['companies', company], ['contacts', await kit.contact('Cid')])
    expect((await always()).links).toEqual([])
  })
})

describe('blocked sender rows', () => {
  it('lists a workspace-wide address row', async () => {
    const id = await kit.blocked(PERSON)
    expect((await always()).blocked_senders).toEqual([id])
  })

  it('lists a per-connection address row', async () => {
    await kit.mail([PERSON, 'owner@vibase.test'])
    const id = await kit.blocked(PERSON, { connection_id: MAILBOX_1 })
    expect((await always()).blocked_senders).toEqual([id])
  })

  it('lists a soft-deleted address row', async () => {
    const id = await kit.blocked(PERSON, { deleted_at: AT })
    expect((await always()).blocked_senders).toEqual([id])
  })

  it('matches the value of a soft-deleted email identity', async () => {
    await kit.identity('ann@old.test', { contact_id: person, deleted_at: AT })
    const id = await kit.blocked('ann@old.test')
    expect((await always()).blocked_senders).toEqual([id])
  })

  it('does not list a domain row or a different address', async () => {
    await kit.blocked('person.test', { kind: 'domain' })
    await kit.blocked('other@person.test')
    await kit.blocked(OUTSIDER)
    expect((await always()).blocked_senders).toEqual([])
  })
})

describe('custom records', () => {
  it('lists one with a required reference to the contact, soft-deleted or not, and none with a nullable one', async () => {
    const live = await kit.custom('contracts__c', { signer: person })
    const gone = await kit.custom('contracts__c', { signer: await kit.merged(person, 'Ann old'), deleted_at: AT })
    await kit.custom('projects__c', { contact: person })
    await kit.custom('contracts__c', { signer: await kit.contact('Cid') })
    expect((await always()).custom_records).toEqual(sorted([live, gone]).map((id) => ({ type: 'contracts__c', id })))
  })

  it("does not list a built-in's nullable extension reference", async () => {
    await kit.all('update companies set contact__c = ? where id = ?', person, company)
    await kit.task({ contact__c: person, company__c: company })
    expect((await always()).custom_records).toEqual([])
  })
})

describe('action requests', () => {
  it('lists every request whose contact_id is in the set, whatever its status', async () => {
    const old = await kit.merged(person, 'Ann old')
    const pending = await kit.request({ contact_id: person })
    const rejected = await kit.request({
      contact_id: old,
      status: 'rejected',
      decided_by: kit.e.userId,
      decided_at: AT,
    })
    await kit.request({ contact_id: await kit.contact('Cid') })
    await kit.request({ arguments: { to: PERSON } })
    expect((await always()).action_requests).toEqual(sorted([pending, rejected]))
  })
})

describe('the references the classifier enumerates', () => {
  it('the static catalog is the one it handles: a new reference to contacts or identities needs a decision here', () => {
    expect(CONTACT_REFERENCES.map((r) => `${r.table}.${r.column}`)).toEqual([
      'identities.contact_id',
      'action_requests.contact_id',
    ])
    expect(CONTACT_NON_FK_REFERENCES.map((r) => r.table)).toEqual(['associations'])
    expect(IDENTITY_REFERENCES.map((r) => `${r.table}.${r.column}`)).toEqual([
      'interaction_participants.identity_id',
      'connections.identity_id',
      // [[CORE980]] D18: the classifier and the engine handle it in [[CORE982]]; nothing writes the table before then.
      'calendar_event_attendees.identity_id',
    ])
  })

  it('every foreign key of notes, tasks and the custom tables to a record is a declared reference', async () => {
    const defs = [notes, kit.definitions.builtIns.tasks, ...kit.definitions.definitions]
    let seen = 0
    for (const def of defs) {
      const fks = await kit.all(`select "from", "table" from pragma_foreign_key_list('${String(def.table)}')`)
      for (const fk of fks) {
        if (fk.table === 'principals') continue
        seen++
        expect(Object.keys(def.references ?? {}), `${String(def.table)}.${fk.from}`).toContain(fk.from)
      }
    }
    expect(seen).toBeGreaterThanOrEqual(7)
  })
})
