import { sql, type SqlBool } from 'kysely'
import {
  assertStep,
  bind,
  boundIds,
  codecs,
  exactly,
  jsonRows,
  memberOf,
  readSet,
  step,
  unit,
  UnitDriftError,
  type EventReceipt,
  type Found,
  type PreparedOperation,
  type QueryContext,
  type Read,
  type Row,
  type Step,
  type Unit,
} from '@vibase/storage'
import type { AddressKind, ChannelName } from '../channels/port.js'
import { cleanName, resolveProgram, type ContactsDefinition, type ResolveEntry } from '../identity/resolve.js'
import { normalizeIdentityValue } from '../identity/normalize.js'
import { operationOf, type Program } from '../identity/program.js'
import { eventSetStatement } from '../outbox.js'
import { files } from '../resources/files.js'
import { interactions } from '../resources/interactions.js'
import { messages } from '../resources/messages.js'
import { threads } from '../resources/threads.js'
import { afterOf } from '../storage/crud.js'
import type { PreparedEnv } from '../storage/definition.js'
import { rankedHints, resolveThreads } from './thread-resolution.js'

export type CaptureRole = 'from' | 'to' | 'cc' | 'bcc'
export interface CaptureParticipant {
  kind: AddressKind
  value: string
  name?: string
  role: CaptureRole
}
export interface CaptureFile {
  storage_key: string
  sha256: string
  size_bytes: number
  name: string
  mime_type: string
}
export interface CaptureAttachment {
  position: number
  type: 'image' | 'file' | 'video' | 'audio'
  name: string | null
  mime_type: string | null
  size_bytes: number | null
  inline: boolean
  content_id: string | null
  fetch_status: 'stored' | 'pending' | 'failed' | 'skipped'
  fetch_metadata: Record<string, string> | null
  fetch_error: string | null
  /** Non-null iff `fetch_status === 'stored'`: the fresh object. */
  file: CaptureFile | null
}
export interface CaptureMessage {
  channel: ChannelName
  kind: 'message' | 'reaction'
  external_id: string
  in_reply_to: string | null
  /** At most 20, nearest first (D28). */
  thread_hints: readonly string[]
  provider_message_id: string
  provider_thread_id: string
  /** Any ISO instant; written canonical via `codecs.timestamp.write`. */
  occurred_at: string
  subject: string | null
  /** At most 200 characters (computed by the pipeline, D37). */
  preview: string
  /** Null iff `kind === 'reaction'`. */
  content_key: string | null
  sent_by_connection: boolean
  /**
   * The caller's say on direction ([[CHN421]] D11/D12, 421.32: a field of the message, not of the chunk): a form submission is always `'inbound'`.
   * Absent, the message is outbound only when `sent_by_connection`; a From that is an own identity says nothing ([[CORE574]] D5).
   */
  direction?: 'inbound' | 'outbound'
  /**
   * [[CORE574]] D6/D7: the content fingerprint the connection pipeline computes (lowercase hex SHA-256). Absent or null: a reaction, a form
   * submission, or a message the pipeline judged existing; it is stored as null and matches any stored fingerprint.
   */
  content_sha256?: string | null
  /** Normalised; at least one `from`. */
  participants: readonly CaptureParticipant[]
  attachments: readonly CaptureAttachment[]
}
export type ContactCreation = 'sent_and_received' | 'sent' | 'none'
/** [[CHN421]] D12: where a chunk's provider ids belong, a connection or a form. */
export interface CaptureSource {
  kind: 'connection' | 'form'
  id: string
}
export interface CaptureInput {
  source: CaptureSource
  /** The chunk's one channel; every message carries the same one (`validate`). */
  channel: ChannelName
  messages: readonly CaptureMessage[]
  /**
   * The capturing connection's `contact_creation` ([[CORE417]] D11, 417.2): which addresses of these messages may get a contact.
   * Absent means `sent_and_received`, today's behaviour, so a caller that passes nothing is unchanged.
   */
  contact_creation?: ContactCreation
  /**
   * [[CHN864]] P5: `purgeMark` as it was read before this chunk's content was written, or its existing messages judged. The unit then refuses to insert
   * a message when a purge or an erasure has removed anything since: that content may have been deleted. Absent (a form submission, whose content key
   * no job can hold): only the pending keys are checked.
   */
  purge_mark?: number
}

/**
 * The purge mark ([[CHN864]] P5, [[CORE875]] D24): how many messages and files purges and erasures have removed so far. It only grows, and every chunk
 * that records a key to delete raises it in the same unit. D1 only.
 */
export const purgeMark = (qc: QueryContext) => {
  const removed = (table: 'connection_purges' | 'erasures') =>
    qc.db
      .selectFrom(table)
      .select(
        sql<number>`coalesce(sum(coalesce(json_extract(${sql.ref(`${table}.progress`)}, '$.messages_removed'), 0) + coalesce(json_extract(${sql.ref(`${table}.progress`)}, '$.files_removed'), 0)), 0)`.as(
          'mark',
        ),
      )
  return qc.db.selectNoFrom(sql<number>`${removed('connection_purges')} + ${removed('erasures')}`.as('mark'))
}
export interface CaptureResult {
  /** In sorted order. */
  captured: Array<{
    external_id: string
    message_id: string
    thread_id: string
    interaction_id: string
    new_thread: boolean
  }>
  /** In input order of first occurrence. */
  existing: Array<{ external_id: string; message_id: string }>
  /** `storage_key` prefixes the caller deletes (`<key>/blob`) after commit. */
  duplicate_objects: string[]
}

const KEY = (p: { kind: string; value: string }) => `${p.kind}:${p.value}`
/** The events a capture writes beside the identities', as one table the catalog's scan reads ([[DX990]] D2). */
const CAPTURE_EVENTS = {
  thread: 'thread.created',
  message: 'message.created',
  file: 'file.created',
  interaction: 'interaction.created',
} as const

/** Programmer errors, thrown before anything is read: the pipeline guarantees these, so a breach is a bug, not data. */
function validate(input: CaptureInput): void {
  const chunkFingerprints = new Map<string, string | null | undefined>()
  for (const m of input.messages) {
    const earlier = chunkFingerprints.get(m.external_id)
    if (!sameContent(earlier, m.content_sha256))
      throw new Error(
        'a chunk holds one external id with two different fingerprints: the pipeline gives the second its fallback id',
      )
    chunkFingerprints.set(m.external_id, m.content_sha256 ?? earlier)
    if (m.channel !== input.channel) throw new Error("a message's channel must equal its chunk's channel")
    if (m.thread_hints.length > 20) throw new Error('thread_hints holds at most 20 entries')
    if (m.kind === 'message' && m.content_key === null) throw new Error('a message needs a content_key')
    if (m.kind === 'reaction' && m.content_key !== null) throw new Error('a reaction has no content_key')
    for (const a of m.attachments) {
      if ((a.fetch_status === 'stored') !== (a.file !== null))
        throw new Error('an attachment has a file if and only if it is stored')
    }
    if (!m.participants.some((p) => p.role === 'from')) throw new Error('a message needs a from participant')
    if (m.content_sha256 != null && !/^[0-9a-f]{64}$/.test(m.content_sha256))
      throw new Error('content_sha256 must be a lowercase hex SHA-256')
    for (const p of m.participants) {
      let normalised: string
      try {
        normalised = normalizeIdentityValue(p.kind, p.value)
      } catch {
        throw new Error('capture participants must be normalised')
      }
      if (normalised !== p.value) throw new Error('capture participants must be normalised')
    }
  }
}

/** [[CORE574]] D6: two fingerprints are the same mail unless both are known and differ. */
const sameContent = (a: string | null | undefined, b: string | null | undefined): boolean =>
  a == null || b == null || a === b

const compareText = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/**
 * `recordMessages`: the capture unit ([[CORE25]] "Capture write path" step 5, [[CORE68]]). One prepared program per chunk that
 * composes `resolveProgram` (P7) and writes threads, files, messages, attachment links, interactions, participants and the
 * provider sources with their events in ONE atomic unit, as a constant number of set statements (D46). The plan reads what it
 * needs in one batch; the unit begins with ONE commit-time assertion (P10) that the plan still describes the database, so a
 * concurrent writer makes the unit fail as drift (`409`) and a retry plans again. Messages are sorted by `(occurred_at,
 * external_id)` so an in-chunk parent precedes its reply (D16).
 */
export function recordMessages(
  env: PreparedEnv,
  input: CaptureInput,
  /** [[CORE559]] P2: the contacts definition whose records and events the unit renders (the composed one of an `extend`); absent: the one with none. */
  contacts?: ContactsDefinition,
): Program<CaptureResult> {
  validate(input)
  const at = codecs.timestamp.write(env.now)
  const actor = env.actor.id
  const source = input.source
  const CH = sql.lit(input.channel)
  // P1 (421.27): every source read and write names the chunk's own column, never whichever of the two is non-null.
  const sourceColumn = source.kind === 'form' ? 'form_id' : 'connection_id'
  const sourceRef = (table: 'thread_sources' | 'message_sources') => sql.ref(`${table}.${sourceColumn}`)
  const sourceCol = sql.ref(sourceColumn)

  const sorted = input.messages
    .map((m, index) => ({ m, index, occurred: codecs.timestamp.write(m.occurred_at) }))
    .sort(
      (a, b) =>
        compareText(a.occurred, b.occurred) || compareText(a.m.external_id, b.m.external_id) || a.index - b.index,
    )

  // The addresses the connection's contact policy qualifies for a contact in this unit ([[CORE408]] D4, 417.1, 417.3). Under the
  // default capture passes no per-address choice at all, so the unit is exactly today's; only `sent` and `none` narrow it.
  const policy = input.contact_creation ?? 'sent_and_received'
  const qualifies = new Set<string>()
  if (policy === 'sent') {
    for (const { m } of sorted) {
      if (!m.sent_by_connection) continue
      const senders = new Set(m.participants.filter((p) => p.role === 'from').map(KEY))
      for (const p of m.participants) if (p.role !== 'from' && !senders.has(KEY(p))) qualifies.add(KEY(p))
    }
  }

  // The chunk's distinct addresses in first-occurrence order (the first non-blank name wins), and its stored files.
  const addresses = new Map<string, ResolveEntry>()
  for (const { m } of sorted) {
    for (const p of m.participants) {
      const k = KEY(p)
      const known = addresses.get(k)
      if (!known) addresses.set(k, { kind: p.kind, value: p.value, ...(cleanName(p.name) ? { name: p.name! } : {}) })
      else if (known.name === undefined && cleanName(p.name)) known.name = p.name!
    }
  }
  const resolve = resolveProgram(
    env,
    [...addresses.entries()].map(([k, entry]) =>
      policy === 'sent_and_received' ? entry : { ...entry, mayCreateContact: qualifies.has(k) },
    ),
    contacts,
  )
  const storedShas = input.messages.flatMap((m) =>
    m.attachments.filter((a) => a.file !== null).map((a) => a.file!.sha256),
  )
  const keys = input.messages.map((m) => m.external_id)
  const providerThreads = [...new Set(input.messages.map((m) => m.provider_thread_id))]

  const READ = {
    existing: 'capture:existing',
    aliases: 'capture:aliases',
    ancestors: 'capture:ancestors',
    files: 'capture:files',
  } as const

  return {
    reads(qc: QueryContext): Readonly<Record<string, Read>> {
      boundIds(qc, keys)
      boundIds(qc, [...addresses.keys()])
      boundIds(qc, storedShas)
      const hintRows = sorted.flatMap(({ m }) => rankedHints(m).map((hint, rk) => ({ msg: m.external_id, rk, hint })))
      const hints = jsonRows(qc, 'h', { msg: 'text', rk: 'integer', hint: 'text' }, hintRows)
      const existing = sql`
        select "messages"."id" as "id", "messages"."thread_id" as "thread_id", "messages"."external_id" as "external_id", "messages"."content_sha256" as "content_sha256" from "messages"
        where "messages"."channel" = ${CH} and ${memberOf(qc, 'messages', 'external_id', keys)}`.compile(qc.db)
      const aliases = sql`
        select "thread_sources"."thread_id" as "thread_id", "thread_sources"."provider_thread_id" as "provider_thread_id" from "thread_sources"
        where ${sourceRef('thread_sources')} = ${source.id} and ${memberOf(qc, 'thread_sources', 'provider_thread_id', providerThreads)}`.compile(
        qc.db,
      )
      // Per message the nearest hint that exists (lowest rank): a window function, portable to both dialects.
      const ancestors = sql`
        select "t"."msg" as "msg", "t"."rk" as "rk", "t"."thread_id" as "thread_id" from (
          select "h"."msg" as "msg", "h"."rk" as "rk", "m"."thread_id" as "thread_id",
            row_number() over (partition by "h"."msg" order by "h"."rk") as "rn"
          from ${hints}
          join "messages" as "m" on "m"."channel" = ${CH} and "m"."external_id" = "h"."hint"
        ) as "t" where "t"."rn" = 1`.compile(qc.db)
      const knownFiles = sql`
        select "files"."sha256" as "sha256", min("files"."storage_key") as "storage_key" from "files"
        where ${memberOf(qc, 'files', 'sha256', storedShas)}
        group by "files"."sha256"`.compile(qc.db)
      return {
        ...resolve.reads(qc),
        [READ.existing]: readSet(existing),
        [READ.aliases]: readSet(aliases),
        [READ.ancestors]: readSet(ancestors),
        [READ.files]: readSet(knownFiles),
      }
    },

    build(found: Found, qc: QueryContext): Unit<CaptureResult> {
      // resolve's statements first (its events precede ours, D16); its result select and decoder are not ours (P7).
      const resolved = resolve.build(found, qc)
      const resolveSteps: Step[] = resolved.steps.filter((s) => s.label !== 'result')

      const dbMessages = new Map<string, { id: string; thread_id: string; sha: string | null }>()
      for (const r of found.all(READ.existing))
        dbMessages.set(r.external_id as string, {
          id: r.id as string,
          thread_id: r.thread_id as string,
          sha: (r.content_sha256 as string | null) ?? null,
        })
      // [[CORE574]] D6: the pipeline decided each message's id from a read that is now stale when a stored message with this id carries
      // another fingerprint than the one the message was judged against. The content is already stored under that id, so the plan is dropped:
      // the pipeline's retry decides again.
      for (const { m } of sorted) {
        const stored = dbMessages.get(m.external_id)
        if (stored !== undefined && !sameContent(stored.sha, m.content_sha256))
          throw new UnitDriftError('capture.record')
      }
      const dbAliases = new Map<string, string>()
      for (const r of found.all(READ.aliases)) dbAliases.set(r.provider_thread_id as string, r.thread_id as string)
      const dbAncestors = new Map<string, { rank: number; thread_id: string }>()
      for (const r of found.all(READ.ancestors))
        dbAncestors.set(r.msg as string, { rank: Number(r.rk), thread_id: r.thread_id as string })
      const dbFiles = new Map<string, string>()
      for (const r of found.all(READ.files)) dbFiles.set(r.sha256 as string, r.storage_key as string)

      // Threads (D3).
      const resolution = resolveThreads(
        sorted.map(({ m }) => ({
          external_id: m.external_id,
          in_reply_to: m.in_reply_to,
          thread_hints: m.thread_hints,
          provider_thread_id: m.provider_thread_id,
          subject: m.subject,
        })),
        {
          existing: new Map([...dbMessages].map(([k, v]) => [k, v.thread_id])),
          aliases: dbAliases,
          ancestors: dbAncestors,
        },
        () => env.newId(),
      )

      // Ids, messages and blobs, in sorted order.
      type Row_ = {
        m: CaptureMessage
        occurred: string
        index: number
        thread_id: string
        outcome: string
        message_id: string
        isNew: boolean
        interaction_id: string
      }
      const chunkMessageIds = new Map<string, string>()
      const rows: Row_[] = sorted.map((s, i) => {
        const d = resolution.decisions[i]!
        const isNew = d.outcome !== 'existing'
        const message_id = isNew
          ? env.newId()
          : (dbMessages.get(s.m.external_id)?.id ?? chunkMessageIds.get(s.m.external_id)!)
        if (isNew) chunkMessageIds.set(s.m.external_id, message_id)
        return {
          m: s.m,
          occurred: s.occurred,
          index: s.index,
          thread_id: d.thread_id,
          outcome: d.outcome,
          message_id,
          isNew,
          interaction_id: isNew ? env.newId() : '',
        }
      })
      const fresh = rows.filter((r) => r.isNew)

      const duplicateObjects: string[] = []
      const assigned = new Map<string, string>() // sha256 -> the key this chunk's earlier file rows carry
      const newBlobShas: string[] = []
      const fileRows: Array<{
        id: string
        name: string
        mime_type: string
        size_bytes: number
        sha256: string
        storage_key: string
      }> = []
      const attachmentRows: Array<Record<string, unknown>> = []
      for (const r of rows) {
        const atts = [...r.m.attachments].sort((a, b) => a.position - b.position)
        if (!r.isNew) {
          for (const a of atts) if (a.file) duplicateObjects.push(a.file.storage_key)
          continue
        }
        for (const a of atts) {
          let fileId: string | null = null
          if (a.file) {
            const known = dbFiles.get(a.file.sha256) ?? assigned.get(a.file.sha256)
            let key = a.file.storage_key
            if (known !== undefined) {
              key = known
              duplicateObjects.push(a.file.storage_key)
            } else {
              assigned.set(a.file.sha256, key)
              newBlobShas.push(a.file.sha256)
            }
            fileId = env.newId()
            fileRows.push({
              id: fileId,
              name: a.file.name,
              mime_type: a.file.mime_type,
              size_bytes: a.file.size_bytes,
              sha256: a.file.sha256,
              storage_key: key,
            })
          }
          attachmentRows.push({
            id: env.newId(),
            message_id: r.message_id,
            position: a.position,
            file_id: fileId,
            type: a.type,
            name: a.name,
            mime_type: a.mime_type,
            size_bytes: a.size_bytes,
            inline: a.inline,
            content_id: a.content_id,
            fetch_status: a.fetch_status,
            fetch_metadata: a.fetch_metadata,
            fetch_error: a.fetch_error,
          })
        }
      }

      // Direction ([[CORE574]] D5): the caller said so, else the connection sent it. A From that is an own identity proves nothing: anyone can write it.
      const direction = (m: CaptureMessage): 'inbound' | 'outbound' =>
        m.direction ?? (m.sent_by_connection ? 'outbound' : 'inbound')

      // Participants (D24): one row per (interaction, role, kind, value).
      const participantRows = fresh.flatMap((r) => {
        const seen = new Set<string>()
        const out: Array<{
          id: string
          interaction_id: string
          role: string
          kind: string
          value: string
          name: string | null
        }> = []
        for (const p of r.m.participants) {
          const k = `${p.role}|${KEY(p)}`
          if (seen.has(k)) continue
          seen.add(k)
          out.push({
            id: env.newId(),
            interaction_id: r.interaction_id,
            role: p.role,
            kind: p.kind,
            value: p.value,
            name: cleanName(p.name) ?? null,
          })
        }
        return out
      })

      const messageSourceRows = rows.map((r) => ({
        id: env.newId(),
        message_id: r.message_id,
        pm: r.m.provider_message_id,
        pt: r.m.provider_thread_id,
      }))
      const threadSourceRows = resolution.aliases_to_add.map((a) => ({
        id: env.newId(),
        thread_id: a.thread_id,
        pt: a.provider_thread_id,
      }))

      // Event ids, in the type order of the unit: thread, message, file, interaction (D16).
      const threadEvents = resolution.new_threads.map((t) => ({
        eventId: env.newId(),
        resourceId: t.thread_id,
        before: null,
      }))
      const messageEvents = fresh.map((r) => ({ eventId: env.newId(), resourceId: r.message_id, before: null }))
      const fileEvents = fileRows.map((f) => ({ eventId: env.newId(), resourceId: f.id, before: null }))
      const interactionEvents = fresh.map((r) => ({ eventId: env.newId(), resourceId: r.interaction_id, before: null }))

      const T = (kind: 'uuid' | 'timestamp', v: string) => bind(qc, kind, v)
      const stamp = () => T('timestamp', at)
      const actorP = () => T('uuid', actor)

      // P10: the one commit-time assertion, before our first INSERT, holding every clause the plan relied on.
      const noneStillPresent = (
        table: 'messages' | 'files',
        column: 'external_id' | 'sha256',
        values: readonly string[],
      ) =>
        sql<SqlBool>`not exists (select 1 from ${sql.table(table)} where ${table === 'messages' ? sql`${sql.ref('messages.channel')} = ${CH} and ` : sql``}${memberOf(qc, table, column as never, values)})`
      const aliasesAsPlanned = sql<SqlBool>`not exists (
        select 1 from ${jsonRows(
          qc,
          'a',
          { pt: 'text', thread_id: 'text' },
          providerThreads.map((pt) => ({ pt, thread_id: dbAliases.get(pt) ?? null })),
        )}
        where coalesce((select cast("thread_sources"."thread_id" as text) from "thread_sources"
          where ${sourceRef('thread_sources')} = ${source.id} and "thread_sources"."provider_thread_id" = "a"."pt"), '') <> coalesce("a"."thread_id", ''))`
      // [[CHN857]] D3: nothing is captured after a disconnect commits. D1 only: the parked Postgres schema has no `connections` table.
      const sourceLive =
        source.kind === 'connection' && qc.dialect === 'd1'
          ? sql<SqlBool>` and exists (select 1 from "connections" where "connections"."id" = ${source.id} and "connections"."deleted_at" is null)`
          : sql<SqlBool>``
      // [[CHN857]] D16, CHN864 P4, [[CORE875]] D24: no key this unit would reference is one a purge or an erasure has yet to delete. P5: nor has either
      // removed anything since the content was written. A race guard, not a refusal of the person (875.64). D1 only, like the job tables.
      const referenced = [
        ...fresh.flatMap((r) => (r.m.content_key === null ? [] : [r.m.content_key])),
        ...fileRows.map((f) => f.storage_key),
      ]
      const nonePending =
        qc.dialect === 'd1'
          ? sql<SqlBool>` and not exists (select 1 from "connection_purge_objects" where ${memberOf(qc, 'connection_purge_objects', 'key', referenced)})
              and not exists (select 1 from "erasure_objects" where ${memberOf(qc, 'erasure_objects', 'key', referenced)})`
          : sql<SqlBool>``
      const noPurgeSince =
        qc.dialect === 'd1' && input.purge_mark !== undefined && fresh.length > 0
          ? sql<SqlBool>` and ${purgeMark(qc)} = ${input.purge_mark}`
          : sql<SqlBool>``
      const assertion = assertStep(
        qc,
        sql<SqlBool>`${noneStillPresent('messages', 'external_id', resolution.absent)} and ${aliasesAsPlanned} and ${noneStillPresent('files', 'sha256', newBlobShas)}${sourceLive}${nonePending}${noPurgeSince}`,
      )

      const firstMutation = resolveSteps.length === 0 ? ('first-mutation' as const) : undefined
      const firstEvent = resolveSteps.length === 0 ? ('first-event' as const) : undefined

      const threadSet = jsonRows(
        qc,
        'r',
        { id: 'uuid', subject: 'text' },
        resolution.new_threads.map((t) => ({ id: t.thread_id, subject: t.subject })),
      )
      const fileSet = jsonRows(
        qc,
        'r',
        { id: 'uuid', name: 'text', mime_type: 'text', size_bytes: 'integer', sha256: 'text', storage_key: 'text' },
        fileRows,
      )
      const messageSet = jsonRows(
        qc,
        'r',
        {
          id: 'uuid',
          thread_id: 'uuid',
          kind: 'text',
          external_id: 'text',
          in_reply_to: 'text',
          occurred_at: 'timestamp',
          preview: 'text',
          content_key: 'text',
          content_sha256: 'text',
        },
        fresh.map((r) => ({
          id: r.message_id,
          thread_id: r.thread_id,
          kind: r.m.kind,
          external_id: r.m.external_id,
          in_reply_to: r.m.in_reply_to,
          occurred_at: r.occurred,
          preview: r.m.preview,
          content_key: r.m.content_key,
          content_sha256: r.m.content_sha256 ?? null,
        })),
      )
      const attachmentSet = jsonRows(
        qc,
        'r',
        {
          id: 'uuid',
          message_id: 'uuid',
          position: 'integer',
          file_id: 'uuid',
          type: 'text',
          name: 'text',
          mime_type: 'text',
          size_bytes: 'integer',
          inline: 'boolean',
          content_id: 'text',
          fetch_status: 'text',
          fetch_metadata: 'json',
          fetch_error: 'text',
        },
        attachmentRows,
      )
      const interactionSet = jsonRows(
        qc,
        'r',
        {
          id: 'uuid',
          kind: 'text',
          direction: 'text',
          occurred_at: 'timestamp',
          thread_id: 'uuid',
          message_id: 'uuid',
        },
        fresh.map((r) => ({
          id: r.interaction_id,
          kind: r.m.kind,
          direction: direction(r.m),
          occurred_at: r.occurred,
          thread_id: r.thread_id,
          message_id: r.message_id,
        })),
      )
      const participantSet = jsonRows(
        qc,
        'r',
        { id: 'uuid', interaction_id: 'uuid', role: 'text', kind: 'text', value: 'text', name: 'text' },
        participantRows,
      )
      const messageSourceSet = jsonRows(
        qc,
        'r',
        { id: 'uuid', message_id: 'uuid', pm: 'text', pt: 'text' },
        messageSourceRows,
      )
      const threadSourceSet = jsonRows(qc, 'r', { id: 'uuid', thread_id: 'uuid', pt: 'text' }, threadSourceRows)
      const R = (c: string) => sql.ref(`r.${c}`)

      const steps: Step[] = [
        ...resolveSteps,
        assertion,
        step(
          sql`insert into "threads" ("id", "created_at", "created_by", "channel", "subject")
            select ${R('id')}, ${stamp()}, ${actorP()}, ${CH}, ${R('subject')} from ${threadSet} order by ${R('ord')}`.compile(
            qc.db,
          ),
          firstMutation,
        ),
        step(
          sql`insert into "files" ("id", "created_at", "created_by", "name", "mime_type", "size_bytes", "sha256", "storage_key")
            select ${R('id')}, ${stamp()}, ${actorP()}, ${R('name')}, ${R('mime_type')}, ${R('size_bytes')}, ${R('sha256')}, ${R('storage_key')} from ${fileSet} order by ${R('ord')}`.compile(
            qc.db,
          ),
        ),
        ...exactly(
          qc,
          step(
            sql`insert into "messages" ("id", "created_at", "created_by", "thread_id", "channel", "kind", "external_id", "in_reply_to", "occurred_at", "preview", "content_key", "content_sha256", "version", "retracted_at")
              select ${R('id')}, ${stamp()}, ${actorP()}, ${R('thread_id')}, ${CH}, ${R('kind')}, ${R('external_id')}, ${R('in_reply_to')}, ${R('occurred_at')}, ${R('preview')}, ${R('content_key')}, ${R('content_sha256')}, ${bind(qc, 'integer', 1)}, ${bind(qc, 'timestamp', null)}
              from ${messageSet} where true order by ${R('ord')}
              on conflict ("channel", "external_id") do nothing`.compile(qc.db),
          ),
          fresh.length,
        ),
        step(
          sql`insert into "message_attachments" ("id", "created_at", "created_by", "message_id", "position", "file_id", "type", "name", "mime_type", "size_bytes", "inline", "content_id", "fetch_status", "fetch_metadata", "fetch_error")
            select ${R('id')}, ${stamp()}, ${actorP()}, ${R('message_id')}, ${R('position')}, ${R('file_id')}, ${R('type')}, ${R('name')}, ${R('mime_type')}, ${R('size_bytes')}, ${R('inline')}, ${R('content_id')}, ${R('fetch_status')}, ${R('fetch_metadata')}, ${R('fetch_error')}
            from ${attachmentSet} order by ${R('ord')}`.compile(qc.db),
        ),
        step(
          sql`insert into "interactions" ("id", "created_at", "updated_at", "created_by", "origin", "kind", "channel", "direction", "occurred_at", "thread_id", "message_id")
            select ${R('id')}, ${stamp()}, ${stamp()}, ${actorP()}, 'captured', ${R('kind')}, ${CH}, ${R('direction')}, ${R('occurred_at')}, ${R('thread_id')}, ${R('message_id')}
            from ${interactionSet} order by ${R('ord')}`.compile(qc.db),
        ),
        ...exactly(
          qc,
          step(
            sql`insert into "interaction_participants" ("id", "created_at", "created_by", "interaction_id", "identity_id", "role", "name")
              select ${R('id')}, ${stamp()}, ${actorP()}, ${R('interaction_id')}, "i"."id", ${R('role')}, ${R('name')}
              from ${participantSet}
              join "identities" as "i" on "i"."kind" = ${R('kind')} and "i"."value" = ${R('value')} and "i"."deleted_at" is null
              order by ${R('ord')}`.compile(qc.db),
          ),
          participantRows.length,
        ),
        step(
          sql`insert into "message_sources" ("id", "created_at", "created_by", "message_id", ${sourceCol}, "provider_message_id", "provider_thread_id")
            select ${R('id')}, ${stamp()}, ${actorP()}, ${R('message_id')}, ${T('uuid', source.id)}, ${R('pm')}, ${R('pt')}
            from ${messageSourceSet} where true order by ${R('ord')}
            on conflict (${sourceCol}, "provider_message_id") do nothing`.compile(qc.db),
        ),
        step(
          sql`insert into "thread_sources" ("id", "created_at", "created_by", "thread_id", ${sourceCol}, "provider_thread_id")
            select ${R('id')}, ${stamp()}, ${actorP()}, ${R('thread_id')}, ${T('uuid', source.id)}, ${R('pt')}
            from ${threadSourceSet} where true order by ${R('ord')}
            on conflict (${sourceCol}, "provider_thread_id") do nothing`.compile(qc.db),
        ),
        ...(
          [
            ['thread', threads, threadEvents, firstEvent],
            ['message', messages, messageEvents, undefined],
            ['file', files, fileEvents, undefined],
            ['interaction', interactions, interactionEvents, undefined],
          ] as const
        ).map(([eventName, def, rowsOf, label]) =>
          step(
            eventSetStatement(qc, {
              at,
              actorId: actor,
              type: CAPTURE_EVENTS[eventName],
              resourceType: eventName,
              after: afterOf(def),
              rows: rowsOf,
            }),
            label,
          ),
        ),
      ]

      const receipts = (
        type: string,
        resourceType: string,
        rowsOf: readonly { eventId: string; resourceId: string }[],
      ): EventReceipt[] => rowsOf.map((r) => ({ id: r.eventId, type, resourceType, resourceId: r.resourceId }))
      const events: EventReceipt[] = [
        ...resolved.events,
        ...receipts('thread.created', 'thread', threadEvents),
        ...receipts('message.created', 'message', messageEvents),
        ...receipts('file.created', 'file', fileEvents),
        ...receipts('interaction.created', 'interaction', interactionEvents),
      ]

      const byIndex = new Map(rows.map((r) => [r.index, r]))
      const value = ((): CaptureResult => {
        const existing: CaptureResult['existing'] = []
        const listed = new Set<string>()
        for (let i = 0; i < input.messages.length; i++) {
          const r = byIndex.get(i)!
          if (r.isNew || listed.has(r.m.external_id)) continue
          listed.add(r.m.external_id)
          existing.push({ external_id: r.m.external_id, message_id: r.message_id })
        }
        return {
          captured: fresh.map((r) => ({
            external_id: r.m.external_id,
            message_id: r.message_id,
            thread_id: r.thread_id,
            interaction_id: r.interaction_id,
            new_thread: r.outcome === 'new',
          })),
          existing,
          duplicate_objects: duplicateObjects,
        }
      })()

      return unit({ steps, events, decode: (_rows: readonly Row[]) => value })
    },
  }
}

/** `recordMessages` as one prepared mutating unit (P18): not a registry operation, no route creates these rows (D26). */
export function recordMessagesOperation(env: PreparedEnv, input: CaptureInput): PreparedOperation<CaptureResult> {
  return operationOf('capture.record', recordMessages(env, input))
}
