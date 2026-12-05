import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { UnitDriftError, uuidv7 } from '@vibase/storage'
import { AT, type ErasureKit } from '../test/erasure-kit.js'
import {
  RUN_AT,
  dumpAll,
  erase,
  interrupting,
  isCommit,
  queueErasure,
  MATE,
  OLIVE,
  OWNER,
  PAT,
} from '../test/erasure-engine-kit.js'
import { idOf, openRecordsKit, rowsById, seedEvent } from '../test/erasure-records-kit.js'

// [[CORE893]] group 4 ([[CORE875]] D16): each guard of chunks (2), (4), (5), with a write that lands between a chunk's read and its commit. The chunk
// writes nothing, and the next run judges again.
let kit: ErasureKit
beforeAll(async () => {
  kit = await openRecordsKit()
})
afterAll(() => kit.close())
beforeEach(async () => {
  await kit.reset()
})

const TABLES = [
  'contacts',
  'identities',
  'companies',
  'deals',
  'tasks',
  'notes',
  'contracts__c',
  'riders__c',
  'projects__c',
  'waivers__c',
  'interactions',
  'interaction_participants',
  'associations',
  'action_requests',
  'blocked_senders',
  'erasures',
  'purge_staged',
  'events',
]

/** The chunk fails on drift and nothing of it is written: the database is what the interfering write left. */
async function refused(id: string, interfere: () => Promise<unknown>, when: (sql: string) => boolean = isCommit) {
  let left!: Awaited<ReturnType<typeof dumpAll>>
  const { binding, state } = interrupting(kit, when, async () => {
    await interfere()
    left = await dumpAll(kit, TABLES)
  })
  await expect(erase(kit, id, {}, binding)).rejects.toBeInstanceOf(UnitDriftError)
  expect(state.fired).toBe(true)
  expect(await dumpAll(kit, TABLES)).toEqual(left)
}

/** The reads of a removing unit: after the judgement, before the commit. */
const isUnitRead = (sql: string) => /json_array\("associations"\."id", "associations"\."a_id"/.test(sql)

/** A trigger dropped for one write: the guard is about any change of a row, not about how one could be made. */
async function bypassing(trigger: string, write: () => Promise<unknown>) {
  const [{ sql }] = (await kit.all('select sql from sqlite_master where name = ?', trigger)) as [{ sql: string }]
  await kit.all(`drop trigger ${trigger}`)
  await write()
  await kit.all(sql)
}

describe('chunk (2): a record goes only as it was judged', () => {
  async function setup() {
    const contact = await kit.contact('Pat Person')
    await kit.identity(PAT, { contact_id: contact })
    await kit.identity(MATE, { own: true })
    const olive = await kit.contact('Olive Out')
    await kit.identity(OLIVE, { contact_id: olive })
    const company = await kit.company('Acme')
    const deal = await kit.deal('Big')
    const note = await kit.note()
    const noteLink = await kit.link(['contacts', contact], ['notes', note])
    const project = await kit.custom('projects__c', { contact })
    const contract = await kit.custom('contracts__c', { signer: contact })
    const chained = await kit.custom('contracts__c', { signer: contact })
    const rider = await kit.custom('riders__c', { contract: chained })
    const oliveContract = await kit.custom('contracts__c', { signer: olive })
    const keptProject = await kit.custom('projects__c', { contract, company, title: 'kept' })
    const [pat, mate, outsider] = [await idOf(kit, PAT), await idOf(kit, MATE), await idOf(kit, OLIVE)]
    const log = await kit.logged([pat, mate])
    const request = await kit.request({ interaction_id: log })
    await seedEvent(kit, 'note', note)
    return {
      contact,
      company,
      deal,
      note,
      noteLink,
      project,
      contract,
      chained,
      rider,
      oliveContract,
      keptProject,
      pat,
      mate,
      outsider,
      log,
      request,
      id: await queueErasure(kit, contact),
    }
  }
  type Setup = Awaited<ReturnType<typeof setup>>
  const set = (table: string, column: string, value: unknown, id: string) =>
    kit.all(`update "${table}" set "${column}" = ? where id = ?`, value, id)
  const identity = (column: string, value: unknown, id: string) => set('identities', column, value, id)

  /** [what changed, the write]: each lands before the commit of the first chunk of records. */
  const cases: [string, (s: Setup) => Promise<unknown>][] = [
    ['a record gains a live link', (s) => kit.link(['deals', s.deal], ['notes', s.note])],
    ['a record loses its live link', (s) => set('associations', 'deleted_at', RUN_AT, s.noteLink)],
    ['a record gains a declared reference', (s) => set('projects__c', 'company', s.company, s.project)],
    ['a record loses its reference', (s) => set('projects__c', 'contact', null, s.project)],
    ['a record gains an archived reference', (s) => set('projects__c', 'legacy', s.company, s.project)],
    [
      'a required reference is re-pointed off the erased set',
      (s) => set('riders__c', 'contract', s.oliveContract, s.rider),
    ],
    ['a row that refers to a record changes', (s) => set('projects__c', 'title', 'changed', s.keptProject)],
    ['a new row refers to a record', (s) => kit.custom('projects__c', { parent: s.project, company: s.company })],
    ['a new logged interaction only theirs', (s) => kit.logged([s.pat, s.mate])],
    [
      'a participant row of a logged interaction changes',
      (s) =>
        bypassing('interaction_participants_append_only', () =>
          kit.all("update interaction_participants set name = 'Renamed' where interaction_id = ?", s.log),
        ),
    ],
    ["a participant identity's own", (s) => identity('own', 0, s.mate)],
    ["a participant identity's contact", async (s) => identity('contact_id', await kit.contact('Other'), s.pat)],
    ["a participant identity's updated_at", (s) => identity('updated_at', '2026-12-05T10:00:00.000Z', s.mate)],
    ['a request it detaches', (s) => set('action_requests', 'reason', 'changed', s.request)],
    ['a new event of a record', (s) => seedEvent(kit, 'note', s.note, 'updated')],
    ['the progress of the record', (s) => set('erasures', 'progress', '{"conversations_done":true}', s.id)],
  ]

  it.each(cases)('%s: nothing is written, and the next run judges again', async (_name, change) => {
    const s = await setup()
    await refused(s.id, () => change(s))
    expect(await erase(kit, s.id)).toEqual({ phase: 'rows_done' })
  })

  // Between the judgement and the unit's own reads: what the unit reads must be what was judged.
  const judged: [string, (s: Setup) => Promise<unknown>][] = [
    ['a record gains a link', (s) => kit.link(['deals', s.deal], ['notes', s.note])],
    ['a record gains a reference', (s) => set('projects__c', 'company', s.company, s.project)],
    ['a new row refers to a record', (s) => kit.custom('projects__c', { parent: s.project, company: s.company })],
    ['a required reference is re-pointed', (s) => set('riders__c', 'contract', s.oliveContract, s.rider)],
    [
      'a logged interaction gains an outsider',
      (s) =>
        kit.all(
          "insert into interaction_participants (id, interaction_id, identity_id, role, created_by, created_at) values (?, ?, ?, 'cc', ?, ?)",
          uuidv7(),
          s.log,
          s.outsider,
          kit.e.userId,
          AT,
        ),
    ],
  ]
  it.each(judged)('%s between judging and reading: nothing is written', async (_name, change) => {
    const s = await setup()
    await refused(s.id, () => change(s), isUnitRead)
    expect(await erase(kit, s.id)).toEqual({ phase: 'rows_done' })
  })

  it('drift only moves towards kept: the note that gained a link, and the interaction that gained an outsider, stay', async () => {
    const s = await setup()
    await refused(s.id, () => kit.link(['deals', s.deal], ['notes', s.note]))
    await erase(kit, s.id)
    expect(await rowsById(kit, 'notes', [s.note])).toHaveLength(1)
    expect(await rowsById(kit, 'projects__c', [s.project])).toEqual([])
  })

  it('closing D5 asserts the progress it read', async () => {
    const contact = await kit.contact('Pat Person')
    const id = await queueErasure(kit, contact)
    await refused(
      id,
      () => set('erasures', 'progress', '{"conversations_done":true}', id),
      (sql) => /^\s*update "erasures"/i.test(sql),
    )
  })
})

describe('the links of what is gone are soft-deleted as they were read', () => {
  it('a link written between read and commit refuses the unit', async () => {
    const contact = await kit.contact('Pat Person')
    const contract = await kit.custom('contracts__c', { signer: contact })
    const deal = await kit.deal('Big')
    const link = await kit.link(['contracts__c', contract], ['deals', deal])
    const id = await queueErasure(kit, contact)
    await refused(
      id,
      () => kit.all('update associations set updated_at = ? where id = ?', RUN_AT, link),
      (sql) => /^\s*update "associations"/i.test(sql),
    )
    await erase(kit, id)
    expect((await rowsById(kit, 'associations', [link]))[0]!.deleted_at).toBe(RUN_AT)
  })
})

describe('chunk (1): the links of what a chunk removes are remembered as read', () => {
  async function setup() {
    const contact = await kit.contact('Pat Person')
    await kit.identity(PAT, { contact_id: contact })
    const mail = await kit.mail([PAT, OWNER])
    const deal = await kit.deal('Big')
    return { contact, mail, deal, id: await queueErasure(kit, contact) }
  }

  it('a new link to a removed thread refuses the unit, and the next run soft-deletes it', async () => {
    const s = await setup()
    let link = ''
    await refused(s.id, async () => {
      link = await kit.link(['deals', s.deal], ['threads', s.mail.threadId])
    })
    await erase(kit, s.id)
    expect((await rowsById(kit, 'associations', [link]))[0]!.deleted_at).toBe(RUN_AT)
  })

  it('a changed progress refuses the unit', async () => {
    const s = await setup()
    await refused(s.id, () => kit.all('update erasures set progress = \'{"targets":[]}\' where id = ?', s.id))
  })
})

describe('chunk (4): a reference is detached only as it was read', () => {
  async function setup() {
    const contact = await kit.contact('Pat Person')
    await kit.identity(PAT, { contact_id: contact })
    const company = await kit.company('Acme')
    const blocked = await kit.blocked(PAT)
    const request = await kit.request({ contact_id: contact })
    const project = await kit.custom('projects__c', { contact, company, title: 'kept' })
    return { contact, blocked, request, project, id: await queueErasure(kit, contact) }
  }
  type Setup = Awaited<ReturnType<typeof setup>>

  const cases: [string, (s: Setup) => Promise<unknown>][] = [
    [
      'a blocked-sender row',
      (s) => kit.all('update blocked_senders set deleted_at = ? where id = ?', RUN_AT, s.blocked),
    ],
    ['a request', (s) => kit.all("update action_requests set reason = 'changed' where id = ?", s.request)],
    ['a referencing row', (s) => kit.all("update projects__c set title = 'changed' where id = ?", s.project)],
    ['a new event of a blocked-sender row', (s) => seedEvent(kit, 'blocked_sender', s.blocked, 'deleted')],
  ]

  it.each(cases)('%s changed: nothing is written, and the next run does it', async (_name, change) => {
    const s = await setup()
    await refused(s.id, () => change(s))
    await erase(kit, s.id)
    expect(await rowsById(kit, 'blocked_senders', [s.blocked])).toEqual([])
    expect((await rowsById(kit, 'projects__c', [s.project]))[0]!.contact).toBeNull()
  })
})

describe('chunk (5): the person goes only while nothing names them', () => {
  async function setup() {
    const contact = await kit.contact('Pat Person')
    const pat = await kit.identity(PAT, { contact_id: contact })
    const olive = await kit.identity(OLIVE)
    const company = await kit.company('Acme')
    const deal = await kit.deal('Big')
    const other = await kit.logged([olive])
    const project = await kit.custom('projects__c', { company })
    const request = await kit.request()
    return { contact, pat, deal, other, project, request, id: await queueErasure(kit, contact) }
  }
  type Setup = Awaited<ReturnType<typeof setup>>
  const deleteOf = (table: string) => (sql: string) => new RegExp(`^\\s*delete from "${table}"`, 'i').test(sql)

  const cases: ['identities' | 'contacts', string, (s: Setup) => Promise<unknown>][] = [
    [
      'identities',
      'a new participant row',
      (s) =>
        kit.all(
          "insert into interaction_participants (id, interaction_id, identity_id, role, created_by, created_at) values (?, ?, ?, 'cc', ?, ?)",
          uuidv7(),
          s.other,
          s.pat,
          kit.e.userId,
          AT,
        ),
    ],
    ['identities', 'a new link', (s) => kit.link(['deals', s.deal], ['identities', s.pat])],
    ['identities', 'a new event', (s) => seedEvent(kit, 'identity', s.pat, 'updated')],
    [
      'contacts',
      'a new reference',
      (s) => kit.all('update projects__c set contact = ? where id = ?', s.contact, s.project),
    ],
    [
      'contacts',
      'a new request anchor',
      (s) => kit.all('update action_requests set contact_id = ? where id = ?', s.contact, s.request),
    ],
    ['contacts', 'a new link', (s) => kit.link(['deals', s.deal], ['contacts', s.contact])],
    ['contacts', 'a new event', (s) => seedEvent(kit, 'contact', s.contact, 'updated')],
  ]

  it.each(cases)('%s: %s: nothing is written, and the next run does it', async (table, _name, change) => {
    const s = await setup()
    await refused(s.id, () => change(s), deleteOf(table))
    expect(await erase(kit, s.id)).toEqual({ phase: 'rows_done' })
    expect(await rowsById(kit, 'contacts', [s.contact])).toEqual([])
  })
})

// Group 5 (P4): a unit a foreign key stops fails whole.
describe('a unit a foreign key stops writes nothing, progress included', () => {
  async function failsWhole(id: string, interfere: () => Promise<unknown>, when: (sql: string) => boolean = isCommit) {
    let left!: Awaited<ReturnType<typeof dumpAll>>
    const { binding, state } = interrupting(kit, when, async () => {
      await interfere()
      left = await dumpAll(kit, TABLES)
    })
    const failure = await erase(kit, id, {}, binding).then(
      () => null,
      (e: unknown) => e as Error,
    )
    expect(state.fired).toBe(true)
    expect(failure).not.toBeNull()
    expect(failure).not.toBeInstanceOf(UnitDriftError)
    expect(String((failure as Error & { cause?: unknown }).cause ?? failure)).toMatch(/FOREIGN KEY/)
    expect(await dumpAll(kit, TABLES)).toEqual(left)
  }

  it('an archived table’s new reference to a task chunk (2) removes', async () => {
    const contact = await kit.contact('Pat Person')
    const task = await kit.task()
    await kit.link(['contacts', contact], ['tasks', task])
    const id = await queueErasure(kit, contact)
    await failsWhole(id, () => kit.custom('old__c', { todo: task }))
    // The unit would have remembered the task's link: it wrote nothing of it.
    expect((await rowsById(kit, 'erasures', [id]))[0]!.progress).toBe('{}')
  })

  it('an archived reference to the person stops the delete of the contact', async () => {
    const contact = await kit.contact('Pat Person')
    const project = await kit.custom('projects__c', { company: await kit.company('Acme') })
    const id = await queueErasure(kit, contact)
    await failsWhole(
      id,
      () => kit.all('update projects__c set legacy_contact = ? where id = ?', contact, project),
      (sql) => /^\s*delete from "contacts"/i.test(sql),
    )
  })
})
