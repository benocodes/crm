// Test-only ([[CHN859]]): the purged mailbox (two connection rows of one account), another account's connection, a form, and a populated fixture over
// them. Every seeded id is deterministic, so two runs of the same scenario can be compared row by row.
import { type D1Binding } from '@vibase/storage'
import { runPurge, type PurgeOptions } from '../connections/purge-engine.js'
import { recordMessagesOperation, type CaptureMessage, type CaptureSource } from '../messaging/capture.js'
import { captureMessage, ensureConnection, storedAttachment, type CaptureOverrides } from './capture-kit.js'
import type { Engine, RawRow } from './engines.js'

export const CONN1 = '00000000-0000-7000-8000-0000000000c1'
export const CONN2 = '00000000-0000-7000-8000-0000000000c2'
export const OTHER = '00000000-0000-7000-8000-0000000000c3'
export const FORM = '00000000-0000-7000-8000-0000000000f1'
export const SEEDED_AT = '2026-10-22T08:00:00.000Z'
export const CAPTURED_AT = new Date('2026-10-22T10:00:00.000Z')
export const PURGE_AT = '2026-12-04T12:00:00.000Z'

export const row1: CaptureSource = { kind: 'connection', id: CONN1 }
export const row2: CaptureSource = { kind: 'connection', id: CONN2 }
export const other: CaptureSource = { kind: 'connection', id: OTHER }
export const form: CaptureSource = { kind: 'form', id: FORM }

export const all = async (e: Engine, sql: string, ...params: unknown[]): Promise<RawRow[]> =>
  (
    await e
      .d1!.prepare(sql)
      .bind(...params)
      .all()
  ).results as RawRow[]

export interface PurgeKit {
  e: Engine
  /** A deterministic UUID-shaped id. */
  id(): string
  /** A message with explicit ids, so its rows are the same on every run. */
  message(label: string, over?: CaptureOverrides): CaptureMessage
  /** Captures `m` once per source, in order, each as one unit. */
  capture(m: CaptureMessage, ...sources: CaptureSource[]): Promise<void>
  attachment(position: number, sha: string): ReturnType<typeof storedAttachment>
  /** Disconnects both rows of the mailbox and makes them rows of ONE account. */
  disconnect(): Promise<void>
  queue(over?: Record<string, unknown>): Promise<string>
  run(purgeId: string, options?: PurgeOptions): ReturnType<typeof runPurge>
}

/** Call after `e.reset()`: seeds the three connections (live until `disconnect`), the form and the own identity. */
export async function purgeKit(e: Engine): Promise<PurgeKit> {
  let n = 0
  const id = () => `00000000-0000-7000-8000-${(++n).toString(16).padStart(12, '0')}`
  await e.insert('identities', { id: id(), kind: 'email', value: 'owner@vibase.test', contact_id: null, own: true })
  for (const c of [CONN1, CONN2, OTHER]) await ensureConnection(e.binding, e, c)
  await e.insert('principals', { id: FORM, kind: 'agent', created_at: SEEDED_AT })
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
  const shas = new Map<string, string>()
  const sha = (label: string) => {
    let s = shas.get(label)
    if (!s) shas.set(label, (s = (shas.size + 1).toString(16).padStart(64, 'a')))
    return s
  }
  let blobs = 0
  const kit: PurgeKit = {
    e,
    id,
    message: (label, over = {}) =>
      captureMessage(e.organizationId, {
        external_id: `${label}@purge.test`,
        provider_message_id: `pm-${label}`,
        provider_thread_id: `pt-${label}`,
        subject: `Subject ${label}`,
        preview: `Preview ${label}`,
        content_key: over.kind === 'reaction' ? null : `orgs/${e.organizationId.toLowerCase()}/messages/email/${label}`,
        ...over,
      }),
    attachment: (position, label) =>
      storedAttachment(e.organizationId, position, {
        sha256: sha(label),
        storage_key: `orgs/${e.organizationId.toLowerCase()}/files/${label}-${++blobs}`,
      }),
    capture: async (m, ...sources) => {
      for (const source of sources)
        await e.run(
          recordMessagesOperation(e.env({ as: 'user', newId: id, now: CAPTURED_AT }), {
            source,
            channel: m.channel,
            messages: [m],
          }),
        )
    },
    disconnect: async () => {
      const [first] = await all(e, 'select account_id from connections where id = ?', CONN1)
      await e.update('connections', CONN1, { deleted_at: SEEDED_AT })
      await e.update('connections', CONN2, { deleted_at: SEEDED_AT })
      await e.update('connections', CONN2, { account_id: first!.account_id })
    },
    queue: async (over = {}) => {
      const [first] = await all(e, 'select account_id from connections where id = ?', CONN1)
      const purgeId = (over.id as string | undefined) ?? id()
      await e.insert('connection_purges', {
        id: purgeId,
        provider: 'google',
        account_id: first!.account_id,
        connection_id: CONN1,
        mailbox: 'owner@vibase.test',
        status: 'queued',
        progress: {},
        created_by: e.userId,
        created_at: SEEDED_AT,
        updated_at: SEEDED_AT,
        ...over,
      })
      return purgeId
    },
    run: (purgeId, options = {}) =>
      runPurge(e.binding as D1Binding, purgeId, { clock: () => new Date(PURGE_AT), ...options }),
  }
  return kit
}

export const idOfMessage = async (e: Engine, m: CaptureMessage): Promise<string> =>
  (await all(e, 'select id from messages where external_id = ?', m.external_id))[0]!.id as string

/** The rows that hang off one captured message, found by ids read while it still existed. */
export async function partsOf(e: Engine, m: CaptureMessage) {
  const id = await idOfMessage(e, m)
  const [message] = await all(e, 'select thread_id, content_key from messages where id = ?', id)
  const [interaction] = await all(e, 'select id from interactions where message_id = ?', id)
  const attachments = await all(
    e,
    'select id, file_id from message_attachments where message_id = ? order by position',
    id,
  )
  const files = await all(
    e,
    'select f.id, f.storage_key from files f join message_attachments a on a.file_id = f.id where a.message_id = ? order by a.position',
    id,
  )
  return {
    id,
    thread: message!.thread_id as string,
    contentKey: message!.content_key as string | null,
    interaction: interaction!.id as string,
    attachments: attachments.map((a) => a.id as string),
    files: files.map((f) => f.id as string),
    keys: files.map((f) => f.storage_key as string),
  }
}
export type Parts = Awaited<ReturnType<typeof partsOf>>

/**
 * The mailbox of the suites: threads `gone` (m1, m2 from the other row, a reaction m9) and `news` (m8) go entirely; `shared` keeps m3 (also the other
 * account's) and loses m4; `formed` keeps m5 (also a form's); `others` keeps m6 (the other account's alone) and loses m7. Blobs: `twice` is held by two
 * removed files, `det` by a removed and a detached message, `oth` by a removed and another account's, `solo` by one removed message.
 */
export async function populate(kit: PurgeKit) {
  const { e } = kit
  const jane = { kind: 'email', value: 'jane@acme.test', role: 'from' } as const
  const owner = { kind: 'email', value: 'owner@vibase.test', role: 'to' } as const
  const m1 = kit.message('m1', {
    participants: [jane, owner],
    attachments: [kit.attachment(0, 'twice'), kit.attachment(1, 'solo')],
  })
  await kit.capture(m1, row1)
  const m2 = kit.message('m2', { provider_thread_id: 'pt-m1', in_reply_to: m1.external_id })
  await kit.capture(m2, row2)
  const m9 = kit.message('m9', { provider_thread_id: 'pt-m1', kind: 'reaction', in_reply_to: m1.external_id })
  await kit.capture(m9, row1)
  const m3 = kit.message('m3', { attachments: [kit.attachment(0, 'det')] })
  await kit.capture(m3, row1, other)
  const m4 = kit.message('m4', {
    provider_thread_id: 'pt-m3',
    in_reply_to: m3.external_id,
    attachments: [kit.attachment(0, 'det')],
  })
  await kit.capture(m4, row1)
  const m5 = kit.message('m5')
  await kit.capture(m5, row2, form)
  const m6 = kit.message('m6', { attachments: [kit.attachment(0, 'oth')] })
  await kit.capture(m6, other)
  const m7 = kit.message('m7', { in_reply_to: m6.external_id, attachments: [kit.attachment(0, 'oth')] })
  await kit.capture(m7, row1)
  const m8 = kit.message('m8', {
    participants: [{ kind: 'email', value: 'only.removed@news.test', name: 'Only Removed', role: 'from' }, owner],
    attachments: [kit.attachment(0, 'twice')],
  })
  await kit.capture(m8, row1)
  const messages = { m1, m2, m3, m4, m5, m6, m7, m8, m9 }
  const parts = Object.fromEntries(
    await Promise.all(Object.entries(messages).map(async ([k, m]) => [k, await partsOf(e, m)])),
  ) as Record<keyof typeof messages, Parts>
  return { messages, parts }
}
export type Populated = Awaited<ReturnType<typeof populate>>

/** Action requests (with an execution) and associations on removed, detached and kept records (D8, D9). */
export async function anchor(kit: PurgeKit, fx: Populated) {
  const { e } = kit
  const p = fx.parts
  const row = async (table: string, values: Record<string, unknown>) => {
    const id = kit.id()
    await e.insert(table, { id, ...values })
    return id
  }
  const request = (anchors: { thread_id?: string | null; interaction_id?: string | null }) =>
    row('action_requests', {
      operation: 'messages.send',
      arguments: { body: 'The reply text', thread_id: anchors.thread_id ?? null },
      reason: 'follow up',
      evidence: [{ type: 'message', id: p.m1.id }],
      status: 'pending',
      expires_at: '2027-01-01T00:00:00.000Z',
      thread_id: null,
      interaction_id: null,
      ...anchors,
    })
  const requests = {
    thread: await request({ thread_id: p.m1.thread }),
    interaction: await request({ thread_id: p.m3.thread, interaction_id: p.m4.interaction }),
    both: await request({ thread_id: p.m1.thread, interaction_id: p.m1.interaction }),
    kept: await request({ thread_id: p.m3.thread, interaction_id: p.m3.interaction }),
    none: await request({}),
  }
  await row('action_executions', {
    action_request_id: requests.thread,
    authorised_by: e.userId,
    operation: 'messages.send',
    arguments: { body: 'The reply text' },
    resolution: { to: ['jane@acme.test'] },
    result: { provider_message_id: 'sent-1' },
    status: 'done',
    client_ref: 'ref-1',
    input_hash: 'a'.repeat(64),
    deadline_at: '2027-01-01T00:00:00.000Z',
    done_at: SEEDED_AT,
    next_attempt_at: SEEDED_AT,
  })

  const note = await row('notes', { title: 'A note', content: 'kept' })
  const tag = await row('tags', { name: 'kept-tag' })
  const company = await row('companies', { name: 'Acme' })
  const contact = (await all(e, "select contact_id from identities where value = 'jane@acme.test'"))[0]!
    .contact_id as string
  const link = (a_type: string, a_id: string, b_type: string, b_id: string, over: Record<string, unknown> = {}) =>
    row('associations', { a_type, a_id, b_type, b_id, ...over })
  const removedLinks = {
    noteThread: await link('notes', note, 'threads', p.m1.thread),
    tagThread: await link('tags', tag, 'threads', p.m1.thread),
    noteInteraction: await link('interactions', p.m1.interaction, 'notes', note),
    contactFile: await link('contacts', contact, 'files', p.m1.files[0]!),
    companyFile: await link('companies', company, 'files', p.m4.files[0]!),
  }
  const keptLinks = {
    detachedThread: await link('notes', note, 'threads', p.m3.thread),
    detachedInteraction: await link('interactions', p.m3.interaction, 'notes', note),
    deleted: await link('notes', note, 'threads', p.m8.thread, { deleted_at: SEEDED_AT }),
  }
  return { requests, removedLinks, keptLinks, note, tag, company, contact }
}

/** What a full purge of `populate` plus `anchor` adds up to (P4). */
export const POPULATED_PROGRESS = {
  messages_removed: 6,
  messages_detached: 2,
  threads_removed: 2,
  interactions_removed: 6,
  files_removed: 5,
  events_scrubbed: 19,
  links_removed: 5,
  requests_detached: 3,
  calendar_events_removed: 0,
  calendar_events_detached: 0,
}

export const progressOf = async (e: Engine, purgeId: string): Promise<Record<string, number>> =>
  JSON.parse((await all(e, 'select progress from connection_purges where id = ?', purgeId))[0]!.progress as string)

/** Every table a purge could touch, and every table it must not. */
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
  'companies',
  'deals',
  'tasks',
  'notes',
  'tags',
  'blocked_senders',
  'connection_capture_labels',
  'connections',
  'connection_purges',
  'connection_purge_objects',
  'purge_staged',
  'events',
] as const

export async function dump(e: Engine, tables: readonly string[] = TABLES): Promise<Record<string, RawRow[]>> {
  const out: Record<string, RawRow[]> = {}
  for (const t of tables) out[t] = await all(e, `select * from "${t}" order by rowid`)
  return out
}

/** `dump` made comparable across runs: the engine's own event ids and order, and the tenant's random ids, removed. */
export async function comparable(e: Engine): Promise<string> {
  const d = await dump(e)
  const sorted = Object.fromEntries(
    Object.entries(d).map(([t, rows]) => [
      t,
      rows.map((r) => JSON.stringify(t === 'events' ? { ...r, id: null, seq: null } : r)).sort(),
    ]),
  )
  return [e.organizationId, e.userId, e.user2Id, e.agentId].reduce(
    (text, id, i) => text.replaceAll(id.toLowerCase(), `<tenant-${i}>`),
    JSON.stringify(sorted, null, 1),
  )
}
