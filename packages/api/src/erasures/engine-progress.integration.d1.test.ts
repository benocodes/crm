import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { AT, type ErasureKit } from '../test/erasure-kit.js'
import { erase, erasureRow, queueErasure, OWNER, PAT } from '../test/erasure-engine-kit.js'
import { openRecordsKit, rowsById } from '../test/erasure-records-kit.js'
import { ERASURE_PROGRESS_MAX_CHARS } from './engine.js'

// [[CORE879]] group 3 (893.31, 879.6; [[CORE875]] D16, 893.17, 893.23): `erasures.progress` stays under a constant whatever the erasure removes, and what
// the engine removed is judged from the missing rows. [[CORE923]] group 2 (921.10): every captured row the run removes was erased by rule, so a link to a
// missing one points at an erased record, with no exception (`held` is gone).
/** More removed, still-linked records than one progress value could name ([[CORE879]]'s old bound on remembered ids, 1000). */
const MANY = 1001
let kit: ErasureKit
beforeAll(async () => {
  kit = await openRecordsKit()
})
afterAll(() => kit.close())

const OLIVE = 'olive@out.test'
let contact: string
let company: string
beforeEach(async () => {
  await kit.reset()
  contact = await kit.contact('Pat Person')
  await kit.identity(PAT, { contact_id: contact })
  await kit.identity(OLIVE)
  company = await kit.company('Acme')
})

const progressOf = async (id: string) => (await erasureRow(kit, id)).progress as string
/** One chunk at a time to the end, the stored progress never longer than the bound; each stored value. */
async function stepwise(id: string, chunkSize: number) {
  const seen: string[] = []
  for (let phase = ''; phase !== 'rows_done'; ) {
    phase = (await erase(kit, id, { chunkSize, maxChunks: 1 })).phase
    const progress = await progressOf(id)
    expect(progress.length, phase).toBeLessThanOrEqual(ERASURE_PROGRESS_MAX_CHARS)
    seen.push(progress)
    expect(seen.length).toBeLessThan(400)
  }
  return seen
}
const queue = () => queueErasure(kit, contact)
/** No stored progress names a phase or memory the engine no longer has (921.10). */
const expectNoMarks = (seen: readonly string[]) => {
  for (const p of seen)
    for (const gone of ['held', 'held_all', 'conversations_done']) expect(JSON.parse(p), p).not.toHaveProperty(gone)
}
const exists = async (table: string, id: string) => (await rowsById(kit, table, [id])).length === 1
const liveLinks = async (ids: readonly string[]) =>
  (
    await kit.all(
      'select id from associations where deleted_at is null and (a_id in (select value from json_each(?1)) or b_id in (select value from json_each(?1)))',
      JSON.stringify(ids),
    )
  ).length

/** `n` notes linked to the contact only, in bulk. */
async function notes(n: number) {
  const ids = Array.from({ length: n }, () => uuidv7())
  const stamps = { created_by: kit.e.userId, created_at: AT, updated_at: AT }
  await kit.bulk(
    'notes',
    ids.map((id) => ({ id, title: 'n', content: 'c', ...stamps })),
  )
  await kit.bulk(
    'associations',
    ids.map((id) => ({
      id: uuidv7(),
      a_type: 'contacts',
      a_id: contact,
      b_type: 'notes',
      b_id: id,
      relation: 'related_to',
      ...stamps,
    })),
  )
  return ids
}

describe('progress is bounded whatever the erasure removes', () => {
  it('more removed, still-linked records than the bound: every link soft-deleted at the end, the value never over it', async () => {
    const records = await notes(MANY)
    const thread = await kit.mail([PAT, OWNER])
    await kit.link(['deals', await kit.deal('Big')], ['threads', thread.threadId])
    const contract = await kit.custom('contracts__c', { signer: contact })
    await kit.link(['companies', company], ['contracts__c', contract])
    const id = await queue()
    expectNoMarks(await stepwise(id, 100))
    expect(await rowsById(kit, 'notes', records.slice(0, 3))).toEqual([])
    expect(await liveLinks([...records, thread.threadId, contract])).toBe(0)
    expect(JSON.parse(await progressOf(id))).toEqual({
      records_done: true,
      messages_removed: 1,
      files_removed: 0,
    })
  }, 120_000)

  /** A team-only thread with a file, and notes that point at what chunk (1) takes of it: one at that alone, one at a company too. */
  async function scene() {
    const team = await kit.mail([PAT, OWNER], { attachments: 1 })
    const noteOn = async (...refs: [string, string][]) => {
      const note = await kit.note()
      for (const ref of refs) await kit.link(ref, ['notes', note])
      return note
    }
    return {
      team,
      onThread: await noteOn(['threads', team.threadId]),
      onInteraction: await noteOn(['interactions', team.interactionId]),
      onFile: await noteOn(['files', team.fileIds[0]!]),
      onThreadAndCompany: await noteOn(['threads', team.threadId], ['companies', company]),
    }
  }

  it.each([1, 100])(
    'a note linked only to what a conversation took goes, one also linked to a kept record stays, its link soft-deleted (chunk size %i)',
    async (chunkSize) => {
      const s = await scene()
      const id = await queue()
      const seq = Number((await kit.all('select max(seq) as seq from events'))[0]!.seq)
      expectNoMarks(await stepwise(id, chunkSize))
      expect(await exists('threads', s.team.threadId)).toBe(false)
      expect(await exists('notes', s.onThread)).toBe(false)
      expect(await exists('notes', s.onInteraction)).toBe(false)
      expect(await exists('notes', s.onFile)).toBe(false)
      expect(await exists('notes', s.onThreadAndCompany)).toBe(true)
      const ends = [s.team.threadId, s.team.interactionId, s.team.fileIds[0]!]
      expect(await liveLinks(ends)).toBe(0)
      // The kept note's link to the missing thread is soft-deleted, with its event.
      const links = await kit.all(
        'select id, deleted_at from associations where (a_id = ?1 and b_id = ?2) or (a_id = ?2 and b_id = ?1)',
        s.onThreadAndCompany,
        s.team.threadId,
      )
      expect(links).toHaveLength(1)
      const link = links[0]
      expect(link?.deleted_at).not.toBeNull()
      const deleted = await kit.all(
        "select resource_id from events where seq > ? and type = 'association.deleted' and resource_id = ?",
        seq,
        link!.id,
      )
      expect(deleted).toHaveLength(1)
    },
  )
})

describe('a removed record is judged from its missing row as before', () => {
  /** A soft-deleted note, as `notes.delete` leaves it: its links are deleted too. It points at the person and at `ref`. */
  async function deletedNote(...ref: [string, string]) {
    const note = await kit.note({ deleted_at: AT })
    await kit.link(['contacts', contact], ['notes', note], { deleted: true })
    await kit.link(ref, ['notes', note], { deleted: true })
    return note
  }

  it.each([1, 100])('chunk size %i', async (chunkSize) => {
    const thread = await kit.mail([PAT, OWNER])
    await kit.link(['companies', company], ['threads', thread.threadId])
    // A D4 record (required reference to the person), linked to a company.
    const contract = await kit.custom('contracts__c', { signer: contact })
    await kit.link(['companies', company], ['contracts__c', contract])
    const onContract = await kit.note()
    await kit.link(['contracts__c', contract], ['notes', onContract])
    // D5 records of an object no D4 record can be of, and of tasks: removed, they are erased records to nobody.
    const project = await kit.custom('projects__c', { contact })
    await kit.link(['contacts', contact], ['projects__c', project])
    const task = await kit.task({ contact__c: contact })
    const deletedOnThread = await deletedNote('threads', thread.threadId)
    const deletedOnContract = await deletedNote('contracts__c', contract)
    const deletedOnProject = await deletedNote('projects__c', project)
    await kit.link(['contacts', contact], ['tasks', task])
    const deletedOnTask = await deletedNote('tasks', task)
    await stepwise(await queue(), chunkSize)
    expect(await exists('projects__c', project)).toBe(false)
    expect(await exists('tasks', task)).toBe(false)
    expect(await exists('notes', onContract)).toBe(false)
    expect(await exists('notes', deletedOnThread)).toBe(false)
    expect(await exists('notes', deletedOnContract)).toBe(false)
    expect(await exists('notes', deletedOnProject)).toBe(true)
    expect(await exists('notes', deletedOnTask)).toBe(true)
  })

  it('a record removed with no conversation of the person linked anywhere is remembered by its link alone', async () => {
    const contract = await kit.custom('contracts__c', { signer: contact })
    await kit.link(['companies', company], ['contracts__c', contract])
    const onContract = await kit.note()
    await kit.link(['contracts__c', contract], ['notes', onContract])
    await stepwise(await queue(), 1)
    expect(await exists('notes', onContract)).toBe(false)
    expect(await liveLinks([contract, onContract])).toBe(0)
  })
})
