import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { AT, type ErasureKit, type Mail } from '../test/erasure-kit.js'
import { erase, erasureRow, queueErasure, OWNER, PAT } from '../test/erasure-engine-kit.js'
import { openRecordsKit, rowsById } from '../test/erasure-records-kit.js'
import { ERASURE_HELD_MAX, ERASURE_PROGRESS_MAX_CHARS } from './engine.js'

// [[CORE879]] group 3 (893.31, 879.6; [[CORE875]] D16, 893.17, 893.23): `erasures.progress` stays under a constant whatever the erasure removes, and what
// the engine no longer remembers is judged from the missing rows as it was when it was remembered.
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
const queue = (marked: readonly Mail[] = []) =>
  queueErasure(kit, contact, { erased_from_review: marked.map((m) => ({ type: 'messages', id: m.messageId })) })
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

/** `n` files on `message`, each linked to the company. */
async function linkedFiles(message: Mail, n: number) {
  const files = Array.from({ length: n }, () => uuidv7())
  const stamps = { created_by: kit.e.userId, created_at: AT }
  await kit.bulk(
    'files',
    files.map((id, i) => ({
      id,
      name: 'f',
      mime_type: 'text/plain',
      size_bytes: 1,
      sha256: i.toString(16).padStart(64, '0'),
      storage_key: `orgs/x/files/${id}`,
      ...stamps,
    })),
  )
  await kit.bulk(
    'message_attachments',
    files.map((file_id, i) => ({
      id: uuidv7(),
      message_id: message.messageId,
      file_id,
      position: i + 1,
      type: 'file',
      inline: 0,
      fetch_status: 'stored',
      ...stamps,
    })),
  )
  await kit.bulk(
    'associations',
    files.map((id) => ({
      id: uuidv7(),
      a_type: 'companies',
      a_id: company,
      b_type: 'files',
      b_id: id,
      relation: 'related_to',
      ...stamps,
      updated_at: AT,
    })),
  )
  return files
}

describe('progress is bounded whatever the erasure removes', () => {
  it('more removed, still-linked records than the bound: every link soft-deleted at the end, the value never over it', async () => {
    const records = await notes(ERASURE_HELD_MAX + 1)
    const thread = await kit.mail([PAT, OWNER])
    await kit.link(['deals', await kit.deal('Big')], ['threads', thread.threadId])
    const contract = await kit.custom('contracts__c', { signer: contact })
    await kit.link(['companies', company], ['contracts__c', contract])
    const id = await queue()
    await stepwise(id, 100)
    expect(await rowsById(kit, 'notes', records.slice(0, 3))).toEqual([])
    expect(await liveLinks([...records, thread.threadId, contract])).toBe(0)
    expect(JSON.parse(await progressOf(id))).toEqual({
      records_done: true,
      messages_removed: 1,
      files_removed: 0,
    })
  }, 120_000)

  /** A team-only thread and a marked message of a thread with others, each with a note that points at it and at the person. */
  async function scene() {
    const team = await kit.mail([PAT, OWNER], { attachments: 1 })
    const others = await kit.mail([OLIVE, OWNER])
    const marked = await kit.mail([OLIVE, PAT], { reply: others, attachments: 1 })
    const noteOn = async (...ref: [string, string]) => {
      const note = await kit.note()
      await kit.link(['contacts', contact], ['notes', note])
      await kit.link(ref, ['notes', note])
      return note
    }
    return {
      marked,
      onTeam: await noteOn('threads', team.threadId),
      onInteraction: await noteOn('interactions', marked.interactionId),
      onFile: await noteOn('files', marked.fileIds[0]!),
    }
  }

  it.each([1, 100])(
    'a record linked to what a marked message took is kept, one linked to an erased conversation goes (chunk size %i)',
    async (chunkSize) => {
      const s = await scene()
      const id = await queue([s.marked])
      const seen = await stepwise(id, chunkSize)
      // The marked message's interaction and file are remembered, until D5 is closed.
      expect(seen.some((p) => p.includes(s.marked.interactionId) && p.includes(s.marked.fileIds[0]!))).toBe(true)
      expect(await progressOf(id)).not.toContain('held')
      expect(await exists('notes', s.onTeam)).toBe(false)
      expect(await exists('notes', s.onInteraction)).toBe(true)
      expect(await exists('notes', s.onFile)).toBe(true)
      expect(await liveLinks([s.marked.interactionId, s.marked.fileIds[0]!])).toBe(0)
    },
  )

  it('more remembered ids than the bound: none is kept, and the erasure keeps what it can no longer tell apart', async () => {
    const s = await scene()
    await linkedFiles(s.marked, ERASURE_HELD_MAX)
    const id = await queue([s.marked])
    const seen = await stepwise(id, 100)
    expect(seen.some((p) => JSON.parse(p).held_all === true && !('held' in JSON.parse(p)))).toBe(true)
    expect(await progressOf(id)).not.toContain('held')
    // Kept though D5 would erase it: the engine can no longer tell the erased conversation from what a marked message took.
    expect(await exists('notes', s.onTeam)).toBe(true)
    expect(await exists('notes', s.onInteraction)).toBe(true)
    expect(await exists('notes', s.onFile)).toBe(true)
    expect(await liveLinks([s.marked.interactionId, s.marked.fileIds[0]!])).toBe(0)
  }, 120_000)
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
