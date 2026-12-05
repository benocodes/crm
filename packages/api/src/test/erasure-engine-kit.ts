// Test-only ([[CORE878]]): the erasure engine over the classifier's kit: a person with every kind of conversation and logged interaction, the queued
// record as `erasures.create` leaves it (the person's contacts and identities soft-deleted), the engine over it, and a binding that lets a test
// write between a chunk's reads and its commit.
import { uuidv7, type D1Binding } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { ERASURE_CHUNK_SIZE, runErasure, type ErasureOptions } from '../erasures/engine.js'
import { LINK, type RawRow } from './engines.js'
import { AT, MAILBOX_1, MAILBOX_2, openErasureKit, type ErasureKit, type Mail } from './erasure-kit.js'

export const FORM = '00000000-0000-7000-8000-0000000000f1'
export const RUN_AT = '2026-12-05T12:00:00.000Z'
/** When the erasure was asked for: after every seeded identity was last written, so the team is the team as it stood (878.16). */
export const QUEUED_AT = '2026-12-05T11:00:00.000Z'

export const PAT = 'pat@person.test'
export const PAT_ALT = 'pat.alt@person.test'
export const OWNER = 'owner@vibase.test'
export const MATE = 'mate@vibase.test'
export const OLIVE = 'olive@out.test'

export interface Marked {
  type: string
  id: string
}
export interface QueueOptions {
  kept?: readonly Marked[]
  erased_from_review?: readonly Marked[]
}

export const openEngineKit = () => openErasureKit()

export const seedForm = async (kit: ErasureKit) => {
  const { e } = kit
  await e.insert('principals', { id: FORM, kind: 'agent', created_at: AT })
  await e.insert('agents', { id: FORM, name: 'form agent', scopes: [] })
  await e.insert('forms', {
    id: FORM,
    name: 'Website',
    public_id: `frm_${'1'.repeat(26)}`,
    enabled: true,
    email_field: 'email',
    phone_field: null,
    name_field: null,
    consent_text: null,
  })
}

const idsFor = async (kit: ErasureKit, value: string) =>
  (await kit.all('select id from identities where value = ?', value))[0]!.id as string

/** The request unit's rows ([[CORE875]] D13), as far as the engine reads them: the person soft-deleted and a queued record, in `erasures.create`'s shape. */
export async function queueErasure(kit: ErasureKit, contactId: string, options: QueueOptions = {}): Promise<string> {
  const { person } = await kit.classify(contactId)
  const contactIds = [contactId, ...person.contacts.map((c) => c.id).filter((c) => c !== contactId)]
  const identityIds = person.identities.map((i) => i.id)
  for (const table of ['contacts', 'identities'] as const)
    await kit.all(
      `update ${table} set deleted_at = ?, updated_at = ? where deleted_at is null and id in (select value from json_each(?))`,
      QUEUED_AT,
      QUEUED_AT,
      JSON.stringify(table === 'contacts' ? contactIds : identityIds),
    )
  const id = uuidv7()
  const row = {
    id,
    contact_id: contactId,
    contact_ids: JSON.stringify(contactIds),
    identity_ids: JSON.stringify(identityIds),
    status: 'queued',
    kept: JSON.stringify(options.kept ?? []),
    erased_from_review: JSON.stringify(options.erased_from_review ?? []),
    created_by: kit.e.user2Id,
    created_at: QUEUED_AT,
    updated_at: QUEUED_AT,
  }
  const columns = Object.keys(row)
  await kit.all(
    `insert into erasures (${columns.join(', ')}) values (${columns.map(() => '?').join(', ')})`,
    ...Object.values(row),
  )
  return id
}

export const erase = (kit: ErasureKit, id: string, options: ErasureOptions = {}, binding?: D1Binding) =>
  runErasure(binding ?? (kit.e.binding as D1Binding), id, kit.definitions, {
    clock: () => new Date(RUN_AT),
    ...options,
  })

export const erasureRow = async (kit: ErasureKit, id: string) =>
  (await kit.all('select * from erasures where id = ?', id))[0]!

/** A binding on which `hook` runs once, just before the first batch `when` matches by the text of its statements. */
export function interrupting(kit: ErasureKit, when: (sql: string) => boolean, hook: () => Promise<unknown>) {
  const real = kit.e.d1!
  const sqlOf = new WeakMap<object, string>()
  const state = { fired: false }
  const d1: D1Like = {
    prepare(query: string) {
      const p = real.prepare(query)
      return {
        bind: (...values: unknown[]) => {
          const bound = p.bind(...values)
          sqlOf.set(bound, query)
          return bound
        },
        run: () => p.run(),
        all: () => p.all(),
        first: () => p.first(),
      } as D1PreparedLike
    },
    async batch(statements: D1PreparedLike[]) {
      if (!state.fired && statements.some((s) => when(sqlOf.get(s) ?? ''))) {
        state.fired = true
        await hook()
      }
      return real.batch(statements)
    },
  }
  const binding = d1Binding(d1, {
    organizationId: kit.e.organizationId,
    authProvider: LINK.authProvider,
    authOrgId: LINK.authOrgId,
  }) as D1Binding
  return { binding, state }
}

/** The commit of a chunk: its unit stages. */
export const isCommit = (sql: string) => /^\s*insert into "purge_staged"/i.test(sql)
/** The reads of a conversations chunk. */
export const isChunkRead = (sql: string) => /^\s*select[\s\S]*from "thread_sources"/i.test(sql)

export const TABLES = [
  'messages',
  'threads',
  'message_attachments',
  'files',
  'message_sources',
  'thread_sources',
  'interactions',
  'interaction_participants',
  'action_requests',
  'action_executions',
  'associations',
  'contacts',
  'identities',
  'notes',
  'erasures',
  'erasure_objects',
  'purge_staged',
  'events',
] as const

export type Dump = Record<string, RawRow[]>
export async function dumpAll(kit: ErasureKit, tables: readonly string[] = TABLES): Promise<Dump> {
  const out: Dump = {}
  for (const t of tables) out[t] = await kit.all(`select * from "${t}" order by rowid`)
  return out
}

/**
 * The person Pat with every shape of conversation and logged interaction, and one thread of someone else's. `queue()` queues the erasure with the
 * owner's choices: `keptThread` and `keptLog` kept, `marked`'s messages and `listedLog` marked for erasure.
 */
export async function world(kit: ErasureKit) {
  await kit.reset()
  await seedForm(kit)
  const contact = await kit.contact('Pat Person')
  const olive = await kit.contact('Olive Out')
  await kit.identity(PAT, { contact_id: contact })
  await kit.identity(PAT_ALT, { contact_id: contact })
  await kit.identity(OLIVE, { contact_id: olive })
  await kit.identity(MATE, { own: true })
  const mail = (addresses: readonly string[], over: Parameters<ErasureKit['mail']>[1] = {}) =>
    kit.mail(addresses, { names: true, ...over })

  // Only between Pat and the team: two mailboxes, a form, one with attachments.
  const team1 = await mail([PAT, OWNER], { source: MAILBOX_1, attachments: 2 })
  const team2 = await mail([MATE, PAT_ALT], { source: MAILBOX_2, reply: team1 })
  const formed = await mail([PAT, OWNER], { form: FORM })
  // With others: the outsider is only on the message the SECOND mailbox brought.
  const others1 = await mail([PAT, OWNER], { source: MAILBOX_1, attachments: 1 })
  const others2 = await mail([OLIVE, OWNER], { source: MAILBOX_2, reply: others1 })
  // Team-only, and the owner keeps it.
  const keptThread = await mail([PAT, OWNER], { attachments: 1 })
  // With others only through the marked message: without it the thread is between Pat and the team.
  const stays = await mail([PAT, OWNER])
  const marked = await mail([OLIVE, PAT], { reply: stays, attachments: 1 })
  // A marked message that empties its thread.
  const single = await mail([OLIVE, PAT])
  // Nothing of Pat's.
  const unrelated = await mail([OLIVE, OWNER])

  const identity = (value: string) => idsFor(kit, value)
  const [pat, oliveIdentity, ownerIdentity] = await Promise.all([PAT, OLIVE, OWNER].map(identity))
  const othersLog = await kit.logged([pat!, oliveIdentity!])
  const onlyLog = await kit.logged([pat!, ownerIdentity!])
  const keptLog = await kit.logged([pat!, ownerIdentity!])
  const listedLog = await kit.logged([pat!, oliveIdentity!])

  const request = (anchor: Record<string, unknown>) => kit.request({ ...anchor })
  const requests = {
    thread: await request({ thread_id: team1.threadId }),
    interaction: await request({ thread_id: stays.threadId, interaction_id: marked.interactionId }),
    kept: await request({ thread_id: others1.threadId, interaction_id: others1.interactionId }),
  }
  const note = await kit.note()
  const link = await kit.link(['notes', note], ['threads', team1.threadId])

  const queue = (over: QueueOptions = {}) =>
    queueErasure(kit, contact, {
      kept: [
        { type: 'threads', id: keptThread.threadId },
        { type: 'interactions', id: keptLog },
      ],
      erased_from_review: [
        { type: 'messages', id: marked.messageId },
        { type: 'messages', id: single.messageId },
        { type: 'interactions', id: listedLog },
      ],
      ...over,
    })
  const removedMessages: Mail[] = [team1, team2, formed, marked, single]
  return {
    contact,
    team1,
    team2,
    formed,
    others1,
    others2,
    keptThread,
    stays,
    marked,
    single,
    unrelated,
    othersLog,
    onlyLog,
    keptLog,
    listedLog,
    requests,
    note,
    link,
    queue,
    removed: {
      messages: removedMessages.map((m) => m.messageId),
      threads: [team1.threadId, formed.threadId, single.threadId],
      interactions: removedMessages.map((m) => m.interactionId),
      files: removedMessages.flatMap((m) => m.fileIds),
    },
    /** The interactions that stay and lose Pat. */
    losing: [others1.interactionId, keptThread.interactionId, stays.interactionId, othersLog, keptLog],
  }
}
export type World = Awaited<ReturnType<typeof world>>

/** A person with more team-only threads, marked messages and logged interactions than one chunk takes. */
export async function heavyPerson(kit: ErasureKit) {
  const { contact, marked } = await seedHeavyPerson(kit)
  return queueErasure(kit, contact, { erased_from_review: marked })
}

/** `heavyPerson`'s rows, with nothing queued or soft-deleted: the contact and what the owner would mark from the review list. */
export async function seedHeavyPerson(kit: ErasureKit) {
  await kit.reset()
  const contact = await kit.contact('Pat Person')
  const pat = await kit.identity(PAT, { contact_id: contact })
  const olive = await kit.identity('olive@out.test')
  const company = await kit.company('Acme')
  const marked: { type: string; id: string }[] = []
  for (let t = 0; t < ERASURE_CHUNK_SIZE + 1; t++) {
    const first = await kit.mail([PAT, OWNER], { attachments: 2 })
    for (let m = 0; m < 4; m++) await kit.mail([OWNER, PAT], { reply: first })
    marked.push({ type: 'messages', id: (await kit.mail(['olive@out.test', PAT])).messageId })
    await kit.logged([pat, olive])
    // Chunks (2), (4) and (5): records of the person, survivors that refer to them, a tombstone each.
    const note = await kit.note()
    await kit.link(['contacts', contact], ['notes', note])
    await kit.task({ contact__c: contact })
    await kit.task({ contact__c: contact, company__c: company })
    const contract = await kit.custom('contracts__c', { signer: contact })
    await kit.custom('projects__c', { contract, company })
    await kit.blocked(PAT, { deleted_at: RUN_AT })
    await kit.request({ contact_id: contact })
    await kit.merged(contact, `Pat ${t}`)
    const listed = await kit.note()
    await kit.link(['contacts', contact], ['notes', listed])
    await kit.link(['companies', company], ['notes', listed])
    marked.push({ type: 'notes', id: listed })
  }
  return { contact, marked }
}
