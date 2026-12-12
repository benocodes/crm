// [[CORE878]], [[CORE893]], [[CORE923]] ([[CORE875]] D4, D5, D7, D14 to D16 as amended by 921.10): the erasure engine. DESTRUCTIVE and irreversible.
// Its one caller is the job runner (`jobs/job-runner.ts`, pinned by `job-runner-callers.test.ts`); `erasures.create` (`request.ts`) queues the record. Given a
// queued `erasures` row, as the request unit leaves it (the person's contacts and identities soft-deleted), `runErasure` works in D16's order, in
// bounded chunks, by the rules alone (nothing is kept or erased by id, 921.10):
//   1. `conversations`: removes whole every captured thread only between the person and the team (D5), then does the meetings ([[CORE980]] D18): one the
//      person attends only with the team goes whole; every other one that names them loses their attendee rows, has its events scrubbed and gets one new
//      `calendar_event.updated`;
//   2. `records`: removes D4's custom records, the logged interactions only theirs and D5's notes, tasks and custom records, then closes D5's judgement;
//      `unlinked`: then soft-deletes every live link to what is gone;
//   3. `interactions`: takes the person's participant rows out of every interaction the erasure keeps, scrubs that interaction's events and writes one
//      new `interaction.updated` (D7). It never deletes an interaction;
//   4. `references`: removes the blocked-sender rows holding an address of the person's, scrubs the events of their mailboxes that listed one and writes
//      one new `connection.updated` per mailbox still connected (D31), and sets every surviving reference to them to null;
//   5. `person`: soft-deletes their links, then hard-deletes their identities and contacts, and answers `rows_done`.
// Then `runErasureObjects` deletes the R2 objects the chunks recorded.
//
// Every chunk reads what is left and judges it (`engine-plan.ts`), so a repeat or a resume is harmless and drift that adds work to an earlier step sends
// the run back to it. What is gone is read back from the live links that still name it, not listed: every captured row the run removes was erased by
// rule, so a link to a missing one points at an erased record. What is not re-derivable lives in `progress`, which stays under
// `ERASURE_PROGRESS_MAX_CHARS`: soft-deleting a link can make a kept record look unlinked, so D5 is judged only until `records_done`. `progress` is the only column of the row the engine writes (878.2); status,
// events of the record and the lease are the runner's.
//
// A chunk's reads and its commit are two batches, so each unit begins with its guards: what it judged by is unchanged since the read. A failed guard
// aborts the unit as `UnitDriftError` with nothing written; so does a foreign key, with its own error. The staged writes, the scrub, the hard deletes and
// `erasure_objects` emit no event (D18).
import { sql, type SqlBool } from 'kysely'
import {
  UnitDriftError,
  assertStep,
  defineOperation,
  execute,
  jsonRows,
  memberOf,
  readAll,
  readMaybe,
  recordColumns,
  step,
  unit,
  type ColumnKind,
  type D1Binding,
  type EventReceipt,
  type Found,
  type PreparedOperation,
  type QueryContext,
  type Read,
  type Step,
} from '@vibase/storage'
import { actionRequests } from '../action-requests/definition.js'
import type { ObjectStore } from '../objects/store.js'
import { associations } from '../associations/definition.js'
import {
  deleteRecordedObjects,
  type DeleteCheck,
  detachRequests,
  fingerprinted,
  fingerprintOf,
  objectKeys,
  readRecords,
  removeCaptured,
  requestsOn,
  unscrubbed,
  type ReadRecord,
} from '../connections/captured-removal.js'
import { eventSetStatement } from '../outbox.js'
import type { AnyResource } from '../registry.js'
import { calendarEvents } from '../resources/calendar-events.js'
import { connections } from '../resources/connections.js'
import { interactions } from '../resources/interactions.js'
import { afterOf, columnsOf } from '../storage/crud.js'
import { columnKindsOf } from '../storage/definition.js'
import { internalEnv, type InternalEnv } from '../storage/internal.js'
import {
  REF_ARRAY_SIZE,
  key,
  recordTerms,
  referenceValues,
  referringRecords,
  requiredRecords,
  rowsOf,
  unionOf,
  type ErasureDefinitions,
  type LinkRow,
  type RecordRef,
  type RecordRow,
  type RecordTable,
} from './classify.js'
import {
  ERASURE_CHUNK_MESSAGES,
  ERASURE_CHUNK_SIZE,
  among,
  blockedSenders,
  contactColumns,
  conversations,
  definitionOf,
  deleteLayers,
  head,
  idsOf,
  judgeRecordsLeft,
  keptInteractions,
  liveLinks,
  loggedOnlyTheirs,
  meetingsOnlyTheirs,
  requiredColumn,
  selections,
  unique,
  type Erasure,
  type Judged,
  type Progress,
} from './engine-plan.js'
import { fingerprint, unchanged } from './guards.js'

export {
  ERASURE_CHUNK_MESSAGES,
  ERASURE_CHUNK_REFERRERS,
  ERASURE_CHUNK_SIZE,
  ERASURE_PROGRESS_MAX_CHARS,
} from './engine-plan.js'

/** D16's phases, in order: where the engine stopped is the phase the next chunk would work in, or `rows_done` when nothing is left. */
export const ERASURE_PHASES = [
  'conversations',
  'records',
  'unlinked',
  'interactions',
  'references',
  'person',
  'rows_done',
] as const
export type ErasurePhase = (typeof ERASURE_PHASES)[number]

/** The engine will not run; nothing was written. */
export class ErasureRefused extends Error {
  constructor(readonly code: 'not_found' | 'done') {
    super(`erasure refused: ${code}`)
    this.name = 'ErasureRefused'
  }
}

export interface ErasureOptions {
  clock?: () => Date
  newId?: () => string
  chunkSize?: number
  /** Stop after this many chunks; absent: run until nothing is left. */
  maxChunks?: number
}

const erasureRow = (qc: QueryContext, erasureId: string) =>
  qc.db
    .selectFrom('erasures')
    .select(['status', 'progress', 'identity_ids', 'created_by'])
    .where('erasures.id', '=', erasureId)

// ---- the guards -----------------------------------------------------------------------------------------

/** No event of a staged resource appeared since the read: the scrub covers what was read. */
const noNewEvents = (qc: QueryContext, records: readonly string[], read: number): Step => {
  const left = qc.db
    .selectFrom('events')
    .select(sql<number>`count(*)`.as('n'))
    .where('events.scrubbed_at', 'is', null)
    .where(memberOf(qc, 'events', 'resource_id', records))
  return assertStep(qc, sql<SqlBool>`${left} = ${read}`)
}

const eventCount = (found: Found, key: string, records: ReadonlySet<string>): number =>
  rowsOf<{ resource_id: string; n: number }>(found, key)
    .filter((r) => records.has(r.resource_id))
    .reduce((n, r) => n + Number(r.n), 0)

// ---- the staged unit ------------------------------------------------------------------------------------

const stage = (qc: QueryContext, ids: readonly string[]): Step =>
  step(
    qc.db
      .insertInto('purge_staged')
      .columns(['id'])
      .expression(
        qc.db
          .selectFrom(
            jsonRows(
              qc,
              's',
              { id: 'uuid' },
              ids.map((id) => ({ id })),
            ),
          )
          .select(sql.ref<string>('s.id').as('id')),
      ),
  )

const unstage = (qc: QueryContext, ids: readonly string[]): Step[] => [
  step(qc.db.deleteFrom('purge_staged').where(memberOf(qc, 'purge_staged', 'id', ids))),
  assertStep(qc, sql<SqlBool>`not exists (select 1 from "purge_staged")`),
]

/** [[CHN857]] D12: the content of every event of these resources, whatever its type. */
const scrub = (qc: QueryContext, at: string, records: readonly string[]): Step =>
  step(
    qc.db
      .updateTable('events')
      .set({ before: null, after: null, scrubbed_at: at })
      .where('events.scrubbed_at', 'is', null)
      .where(memberOf(qc, 'events', 'resource_id', records)),
  )

// ---- progress and links ---------------------------------------------------------------------------------

/** `progress` is read, added to and written back, so the unit also asserts that it still holds what was read. */
const progressUnchanged = (qc: QueryContext, erasureId: string, read: string): Step =>
  assertStep(
    qc,
    sql<SqlBool>`exists ${qc.db
      .selectFrom('erasures')
      .select('erasures.id')
      .where('erasures.id', '=', erasureId)
      .where('erasures.progress', '=', read)}`,
  )

const writeProgress = (qc: QueryContext, erasureId: string, progress: Progress): Step =>
  step(
    qc.db
      .updateTable('erasures')
      .set({ progress: JSON.stringify(progress) })
      .where('erasures.id', '=', erasureId),
  )

interface Links extends LinkRow {
  id: string
}

/** The associations with one of these ids at either end, live or not, and the guard's text of each: which they are and whether each is live. */
const allLinks = (qc: QueryContext, ids: readonly string[]) =>
  qc.db
    .selectFrom('associations')
    .where((eb) => eb.or([memberOf(qc, 'associations', 'a_id', ids), memberOf(qc, 'associations', 'b_id', ids)]))
const linkRows = (qc: QueryContext, ids: readonly string[]) =>
  allLinks(qc, ids).select([
    'associations.id',
    'associations.a_type',
    'associations.a_id',
    'associations.b_type',
    'associations.b_id',
    'associations.deleted_at',
  ])
const linkSet = (qc: QueryContext, ids: readonly string[]) =>
  allLinks(qc, ids).select(
    sql<string>`json_array("associations"."id", "associations"."a_id", "associations"."b_id", "associations"."deleted_at" is null)`.as(
      'fp',
    ),
  )

const identityFingerprint = sql<string>`json_array("identities"."id", "identities"."own", "identities"."contact_id", "identities"."updated_at")`

// ---- chunk (1): conversations ---------------------------------------------------------------------------

interface MessageRow {
  id: string
  thread_id: string
  content_key: string | null
}

/**
 * Takes whole the threads of `threads` still only between the person and the team, every message, interaction and file of each. Everything of a thread
 * is read, and guarded, whether it is taken or not.
 */
function conversationChunk(env: InternalEnv, erasureId: string, threads: readonly string[]): PreparedOperation<void> {
  const messagesOf = (qc: QueryContext) =>
    qc.db.selectFrom('messages').where(memberOf(qc, 'messages', 'thread_id', threads))
  const interactionsOf = (qc: QueryContext) =>
    qc.db.selectFrom('interactions').where(memberOf(qc, 'interactions', 'thread_id', threads))
  const participantsOf = (qc: QueryContext) =>
    qc.db
      .selectFrom('interaction_participants')
      .where('interaction_participants.interaction_id', 'in', interactionsOf(qc).select('interactions.id'))
  const attachmentsOf = (qc: QueryContext) =>
    qc.db
      .selectFrom('message_attachments')
      .where('message_attachments.message_id', 'in', messagesOf(qc).select('messages.id'))
  const fileIdsOf = (qc: QueryContext) => attachmentsOf(qc).select('message_attachments.file_id')
  // What a link can name of these: the threads, their interactions and files.
  const endpoints = (qc: QueryContext) =>
    qc.db
      .selectFrom('associations')
      .where((eb) =>
        eb.or(
          (['a_id', 'b_id'] as const).flatMap((end) => [
            memberOf(qc, 'associations', end, threads),
            eb(`associations.${end}`, 'in', interactionsOf(qc).select('interactions.id')),
            eb(`associations.${end}`, 'in', fileIdsOf(qc)),
          ]),
        ),
      )
  const endpointLinkSet = (qc: QueryContext) =>
    endpoints(qc).select(
      sql<string>`json_array("associations"."id", "associations"."a_id", "associations"."b_id", "associations"."deleted_at" is null)`.as(
        'fp',
      ),
    )
  // The guarded sets, each row as one text. Read and asserted by the same query.
  const messageSet = (qc: QueryContext) =>
    messagesOf(qc).select(sql<string>`json_array("messages"."id", "messages"."thread_id")`.as('fp'))
  const interactionSet = (qc: QueryContext) =>
    interactionsOf(qc).select(
      sql<string>`json_array("interactions"."id", "interactions"."kind", "interactions"."channel", "interactions"."thread_id",
        "interactions"."message_id", "interactions"."direction", "interactions"."occurred_at", "interactions"."created_by",
        "interactions"."created_at", "interactions"."summary", "interactions"."external_ref", "interactions"."origin",
        "interactions"."updated_at", "interactions"."deleted_at")`.as('fp'),
    )
  const participantSet = (qc: QueryContext) => participantsOf(qc).select(participantFingerprint.as('fp'))
  const identitySet = (qc: QueryContext) =>
    qc.db
      .selectFrom('identities')
      .where('identities.id', 'in', participantsOf(qc).select('interaction_participants.identity_id'))
      .select(identityFingerprint.as('fp'))

  return defineOperation<void>({
    name: 'erasure.conversations',
    mutates: true,
    reads: (qc) => ({
      erasure: readMaybe(erasureRow(qc, erasureId)),
      judged: readAll(conversations(qc, erasureId).where(memberOf(qc, 'interactions', 'thread_id', threads))),
      messages: readAll(messagesOf(qc).select(['messages.id', 'messages.thread_id', 'messages.content_key'])),
      messageSet: readAll(messageSet(qc)),
      interactions: readAll(
        interactionsOf(qc).select(['interactions.id', 'interactions.thread_id', 'interactions.message_id']),
      ),
      interactionSet: readAll(interactionSet(qc)),
      participants: readAll(
        participantsOf(qc).select(['interaction_participants.id', 'interaction_participants.interaction_id']),
      ),
      participantSet: readAll(participantSet(qc)),
      identitySet: readAll(identitySet(qc)),
      links: readAll(
        endpoints(qc).select([
          'associations.id',
          'associations.a_type',
          'associations.a_id',
          'associations.b_type',
          'associations.b_id',
          'associations.deleted_at',
        ]),
      ),
      linkSet: readAll(endpointLinkSet(qc)),
      attachments: readAll(attachmentsOf(qc).select(['message_attachments.id', 'message_attachments.message_id'])),
      files: readAll(
        qc.db
          .selectFrom('files')
          .innerJoin('message_attachments', 'message_attachments.file_id', 'files.id')
          .select(['files.id', 'files.storage_key', 'files.sha256', 'message_attachments.message_id'])
          .where('message_attachments.message_id', 'in', messagesOf(qc).select('messages.id')),
      ),
      messageSources: readAll(
        qc.db
          .selectFrom('message_sources')
          .select(['id', 'message_id'])
          .where('message_id', 'in', messagesOf(qc).select('messages.id')),
      ),
      threadSources: readAll(
        qc.db
          .selectFrom('thread_sources')
          .select(['id', 'thread_id'])
          .where(memberOf(qc, 'thread_sources', 'thread_id', threads)),
      ),
      requests: readAll(
        qc.db
          .selectFrom('action_requests')
          .select(fingerprinted(actionRequests, qc))
          .where((eb) =>
            eb.or([
              memberOf(qc, 'action_requests', 'thread_id', threads),
              eb('action_requests.interaction_id', 'in', interactionsOf(qc).select('interactions.id')),
            ]),
          )
          .orderBy('action_requests.id'),
      ),
      events: readAll(
        qc.db
          .selectFrom('events')
          .select(['events.resource_id', sql<number>`count(*)`.as('n')])
          .where('events.scrubbed_at', 'is', null)
          .where((eb) =>
            eb.or([
              memberOf(qc, 'events', 'resource_id', threads),
              eb('events.resource_id', 'in', messagesOf(qc).select('messages.id')),
              eb('events.resource_id', 'in', interactionsOf(qc).select('interactions.id')),
              eb('events.resource_id', 'in', fileIdsOf(qc)),
            ]),
          )
          .groupBy('events.resource_id'),
      ),
    }),
    build: (found, qc) => {
      const at = env.now.toISOString()
      const erasure = found.maybe('erasure')!
      const messages = rowsOf<MessageRow>(found, 'messages')
      // A thread goes whole, with every message of it.
      const gone = new Set(idsOf(rowsOf(found, 'judged')))
      const taken = messages.filter((m) => gone.has(m.thread_id))
      const takenIds = new Set(idsOf(taken))
      const goneThreads = unique(taken.map((m) => m.thread_id))
      const ofTaken = <T extends { message_id: string }>(key: string) =>
        rowsOf<T>(found, key).filter((r) => takenIds.has(r.message_id))
      const goneInteractions = idsOf(
        rowsOf<{ id: string; thread_id: string; message_id: string | null }>(found, 'interactions').filter(
          (i) => gone.has(i.thread_id) || (i.message_id !== null && takenIds.has(i.message_id)),
        ),
      )
      const interactionIds = new Set(goneInteractions)
      const files = ofTaken<{ id: string; storage_key: string; sha256: string; message_id: string }>('files')
      const rows = {
        participants: idsOf(
          rowsOf<{ id: string; interaction_id: string }>(found, 'participants').filter((p) =>
            interactionIds.has(p.interaction_id),
          ),
        ),
        interactions: goneInteractions,
        attachments: idsOf(ofTaken<{ id: string; message_id: string }>('attachments')),
        files: idsOf(files),
        messageSources: idsOf(ofTaken<{ id: string; message_id: string }>('messageSources')),
        threadSources: idsOf(
          rowsOf<{ id: string; thread_id: string }>(found, 'threadSources').filter((s) => gone.has(s.thread_id)),
        ),
        messages: [...takenIds],
        threads: goneThreads,
      }
      // The resources whose events are scrubbed, and every id the guards on a delete ask to be staged.
      const records = [...rows.messages, ...rows.threads, ...rows.interactions, ...rows.files]
      const staged = unique([
        ...records,
        ...rows.participants,
        ...rows.attachments,
        ...rows.messageSources,
        ...rows.threadSources,
      ])
      const resources = new Set(records)
      const requests = readRecords(actionRequests, found, 'requests').filter(
        ({ record: r }) => interactionIds.has(r.interaction_id as string) || gone.has(r.thread_id as string),
      )
      const detached = detachRequests(qc, {
        at,
        actorId: erasure.created_by as string,
        newId: env.newId,
        requests,
        threads: rows.threads,
        interactions: rows.interactions,
      })
      const requestsAsRead = jsonRows(
        qc,
        'q',
        { id: 'uuid', fingerprint: 'text' },
        requests.map((r) => ({ id: r.record.id, fingerprint: r.fingerprint })),
      )
      const set = (key: string) => rowsOf<{ fp: string }>(found, key)
      const removedRefs = (type: string, ids: readonly string[]) => ids.map((id) => ({ type, id }))
      const removed = [
        ...removedRefs('threads', rows.threads),
        ...removedRefs('interactions', rows.interactions),
        ...removedRefs('files', rows.files),
      ]
      const progress = JSON.parse(erasure.progress as string) as Progress
      const named = new Set(
        rowsOf<Links>(found, 'links')
          .filter((l) => l.deleted_at === null)
          .flatMap((l) => [l.a_id, l.b_id]),
      )
      const linked = removed.filter((r) => named.has(r.id)).map((r) => r.id)
      // A whole conversation stays an erased record to D5 (878.17): the links naming what it took are left for `unlinked`.
      const next: Progress = {
        ...progress,
        messages_removed: (progress.messages_removed ?? 0) + rows.messages.length,
        files_removed: (progress.files_removed ?? 0) + rows.files.length,
        ...(linked.length > 0 ? { links_pending: true } : {}),
      }
      const recordKeys = (keys: readonly { key: string; sha256?: string }[], kind: 'message_prefix' | 'blob') =>
        step(
          qc.db
            .insertInto('erasure_objects')
            .columns(['erasure_id', 'key', 'kind'])
            .expression(objectKeys(qc, 'erasure_id', erasureId, keys, kind))
            .onConflict((oc) => oc.columns(['erasure_id', 'key']).doNothing()),
        )
      const steps: Step[] = [
        // D16: what the chunk was judged by, and what it will delete, is as read.
        unchanged(qc, messageSet(qc), set('messageSet')),
        unchanged(qc, interactionSet(qc), set('interactionSet')),
        unchanged(qc, participantSet(qc), set('participantSet')),
        unchanged(qc, identitySet(qc), set('identitySet')),
        unchanged(qc, endpointLinkSet(qc), set('linkSet')),
        progressUnchanged(qc, erasureId, erasure.progress as string),
        // Every request it detaches is as read, so `action_request.updated` carries a true `before`.
        assertStep(
          qc,
          sql<SqlBool>`not exists (select 1 from ${requestsAsRead} where not exists (
            select 1 from "action_requests" where "action_requests"."id" = "q"."id" and ${fingerprintOf(actionRequests)} = "q"."fingerprint"))`,
        ),
        noNewEvents(qc, records, eventCount(found, 'events', resources)),
        stage(qc, staged),
        ...detached.steps,
        ...removeCaptured(qc, rows),
        scrub(qc, at, records),
        recordKeys(
          taken.flatMap((m) => (m.content_key === null ? [] : [{ key: m.content_key }])),
          'message_prefix',
        ),
        recordKeys(
          files.map((f) => ({ key: f.storage_key, sha256: f.sha256 })),
          'blob',
        ),
        writeProgress(qc, erasureId, next),
        ...unstage(qc, staged),
      ]
      return unit({ steps, events: detached.events, decode: () => undefined })
    },
  })
}

// ---- chunk (1b): meetings -------------------------------------------------------------------------------

/**
 * [[CORE980]] D18, D18a: of these meetings, those still only between the person and the team go whole, with their attendees and sources; the others
 * lose the person's attendee rows. Every event of each is scrubbed, and each one kept gets one `calendar_event.updated` and a new stamp, so a sync
 * that read it before this cannot write the person back into an event.
 */
function meetingChunk(env: InternalEnv, erasureId: string, ids: readonly string[]): PreparedOperation<void> {
  const attendeesOf = (qc: QueryContext) =>
    qc.db.selectFrom('calendar_event_attendees').where(memberOf(qc, 'calendar_event_attendees', 'event_id', ids))
  const sourcesOf = (qc: QueryContext) =>
    qc.db.selectFrom('calendar_event_sources').where(memberOf(qc, 'calendar_event_sources', 'event_id', ids))
  // The guarded sets, each row as one text. Read and asserted by the same query.
  const attendeeSet = (qc: QueryContext) =>
    attendeesOf(qc).select(
      sql<string>`json_array("calendar_event_attendees"."id", "calendar_event_attendees"."event_id", "calendar_event_attendees"."identity_id")`.as(
        'fp',
      ),
    )
  const sourceSet = (qc: QueryContext) =>
    sourcesOf(qc).select(
      sql<string>`json_array("calendar_event_sources"."id", "calendar_event_sources"."event_id")`.as('fp'),
    )
  const identitySet = (qc: QueryContext) =>
    qc.db
      .selectFrom('identities')
      .where('identities.id', 'in', attendeesOf(qc).select('calendar_event_attendees.identity_id'))
      .select(identityFingerprint.as('fp'))
  return defineOperation<void>({
    name: 'erasure.meetings',
    mutates: true,
    reads: (qc) => ({
      erasure: readMaybe(erasureRow(qc, erasureId)),
      meetings: readAll(
        qc.db
          .selectFrom('calendar_events')
          .select('calendar_events.id')
          .where(memberOf(qc, 'calendar_events', 'id', ids)),
      ),
      judged: readAll(
        meetingsOnlyTheirs(qc, erasureId).where(memberOf(qc, 'calendar_event_attendees', 'event_id', ids)),
      ),
      attendees: readAll(
        attendeesOf(qc).select([
          'calendar_event_attendees.id',
          'calendar_event_attendees.event_id',
          'calendar_event_attendees.identity_id',
        ]),
      ),
      attendeeSet: readAll(attendeeSet(qc)),
      sources: readAll(sourcesOf(qc).select(['calendar_event_sources.id', 'calendar_event_sources.event_id'])),
      sourceSet: readAll(sourceSet(qc)),
      identitySet: readAll(identitySet(qc)),
      links: readAll(linkRows(qc, ids)),
      linkSet: readAll(linkSet(qc, ids)),
      events: readAll(unscrubbed(qc, ids)),
    }),
    build: (found, qc) => {
      const at = env.now.toISOString()
      const erasure = found.maybe('erasure')!
      const text = (name: string) => rowsOf<{ fp: string }>(found, name)
      const meetings = idsOf(rowsOf(found, 'meetings'))
      const whole = new Set(idsOf(rowsOf(found, 'judged')))
      const gone = meetings.filter((id) => whole.has(id))
      const kept = meetings.filter((id) => !whole.has(id))
      const theirIds = new Set(JSON.parse(erasure.identity_ids as string) as string[])
      const attendees = idsOf(
        rowsOf<{ id: string; event_id: string; identity_id: string }>(found, 'attendees').filter(
          (a) => whole.has(a.event_id) || theirIds.has(a.identity_id),
        ),
      )
      const sources = idsOf(
        rowsOf<{ id: string; event_id: string }>(found, 'sources').filter((s) => whole.has(s.event_id)),
      )
      const events = kept.map((id) => ({ eventId: env.newId(), resourceId: id, before: null }))
      const type = `${calendarEvents.eventName}.updated`
      const progress = JSON.parse(erasure.progress as string) as Progress
      // A meeting that goes stays an erased record to D5, as a thread does: its links are left for `unlinked`.
      const linked = rowsOf<Links>(found, 'links').some(
        (l) => l.deleted_at === null && (whole.has(l.a_id) || whole.has(l.b_id)),
      )
      const steps: Step[] = [
        unchanged(qc, attendeeSet(qc), text('attendeeSet')),
        unchanged(qc, identitySet(qc), text('identitySet')),
        unchanged(qc, sourceSet(qc), text('sourceSet')),
        unchanged(qc, linkSet(qc, ids), text('linkSet')),
        progressUnchanged(qc, erasureId, erasure.progress as string),
        noNewEvents(qc, meetings, eventCount(found, 'events', new Set(meetings))),
        // A kept meeting's id is staged to scrub its events only.
        stage(qc, meetings),
        step(
          qc.db.deleteFrom('calendar_event_attendees').where(memberOf(qc, 'calendar_event_attendees', 'id', attendees)),
        ),
        step(qc.db.deleteFrom('calendar_event_sources').where(memberOf(qc, 'calendar_event_sources', 'id', sources))),
        step(qc.db.deleteFrom('calendar_events').where(memberOf(qc, 'calendar_events', 'id', gone))),
        step(
          qc.db
            .updateTable('calendar_events')
            .set({ updated_at: at })
            .where(memberOf(qc, 'calendar_events', 'id', kept)),
        ),
        scrub(qc, at, meetings),
        // After the scrub, while the id is still staged, as a kept interaction's: the new event is not emptied. No `before`: it would name the person.
        step(
          eventSetStatement(qc, {
            at,
            actorId: erasure.created_by as string,
            type,
            resourceType: calendarEvents.eventName,
            after: afterOf(calendarEvents),
            rows: events,
          }),
        ),
        ...(linked ? [writeProgress(qc, erasureId, { ...progress, links_pending: true })] : []),
        ...unstage(qc, meetings),
      ]
      return unit({
        steps,
        events: events.map((e) => ({
          id: e.eventId,
          type,
          resourceType: calendarEvents.eventName,
          resourceId: e.resourceId,
        })),
        decode: () => undefined,
      })
    },
  })
}

const participantFingerprint = sql<string>`json_array("interaction_participants"."id", "interaction_participants"."name",
  "interaction_participants"."interaction_id", "interaction_participants"."identity_id", "interaction_participants"."role",
  "interaction_participants"."created_by", "interaction_participants"."created_at")`

// ---- chunk (3): kept interactions -------------------------------------------------------------------

/** D7, D14: the person's participant rows leave these interactions, their events are scrubbed and each gets one `interaction.updated`. */
function interactionChunk(env: InternalEnv, erasureId: string, ids: readonly string[]): PreparedOperation<void> {
  const participantsOf = (qc: QueryContext) =>
    qc.db.selectFrom('interaction_participants').where(memberOf(qc, 'interaction_participants', 'interaction_id', ids))
  const participantSet = (qc: QueryContext) => participantsOf(qc).select(participantFingerprint.as('fp'))
  return defineOperation<void>({
    name: 'erasure.interactions',
    mutates: true,
    reads: (qc) => ({
      erasure: readMaybe(erasureRow(qc, erasureId)),
      judged: readAll(keptInteractions(qc, erasureId).where(memberOf(qc, 'interactions', 'id', ids))),
      participants: readAll(
        participantsOf(qc).select([
          'interaction_participants.id',
          'interaction_participants.interaction_id',
          'interaction_participants.identity_id',
        ]),
      ),
      participantSet: readAll(participantSet(qc)),
      events: readAll(unscrubbed(qc, ids)),
    }),
    build: (found, qc) => {
      const at = env.now.toISOString()
      const erasure = found.maybe('erasure')!
      const kept = idsOf(rowsOf(found, 'judged'))
      const keptSet = new Set(kept)
      const theirIds = new Set(JSON.parse(erasure.identity_ids as string) as string[])
      const participants = idsOf(
        rowsOf<{ id: string; interaction_id: string; identity_id: string }>(found, 'participants').filter(
          (p) => keptSet.has(p.interaction_id) && theirIds.has(p.identity_id),
        ),
      )
      // The interaction's own id is staged to scrub its events only.
      const staged = [...kept, ...participants]
      const events = kept.map((id) => ({ eventId: env.newId(), resourceId: id, before: null }))
      const steps: Step[] = [
        unchanged(qc, participantSet(qc), rowsOf<{ fp: string }>(found, 'participantSet')),
        noNewEvents(qc, kept, eventCount(found, 'events', keptSet)),
        stage(qc, staged),
        step(
          qc.db
            .deleteFrom('interaction_participants')
            .where(memberOf(qc, 'interaction_participants', 'id', participants)),
        ),
        scrub(qc, at, kept),
        // After the scrub, which the interaction's id is still staged for: the new event is not emptied. No `before`: it would name the person.
        step(
          eventSetStatement(qc, {
            at,
            actorId: erasure.created_by as string,
            type: 'interaction.updated',
            resourceType: 'interaction',
            after: afterOf(interactions),
            rows: events,
          }),
        ),
        ...unstage(qc, staged),
        // D14: the engine never deletes a kept interaction.
        assertStep(
          qc,
          sql<SqlBool>`${qc.db
            .selectFrom('interactions')
            .select(sql<number>`count(*)`.as('n'))
            .where(memberOf(qc, 'interactions', 'id', kept))} = ${kept.length}`,
        ),
      ]
      return unit({
        steps,
        events: events.map((e) => ({
          id: e.eventId,
          type: 'interaction.updated',
          resourceType: 'interaction',
          resourceId: e.resourceId,
        })),
        decode: () => undefined,
      })
    },
  })
}

// ---- references to removed records ----------------------------------------------------------------------

/** The rows of a table with one of `ids` in one of `columns`: as their event `before` shows them, with the guard's text of each. */
function referringRows(
  qc: QueryContext,
  def: AnyResource,
  table: string,
  columns: readonly string[],
  ids: readonly string[],
  only?: readonly string[],
) {
  const rows = () => {
    const q = qc.db.selectFrom(table as 'tasks').where((eb) => eb.or(columns.map((c) => among(qc, table, c, ids))))
    return only ? q.where(among(qc, table, 'id', only)) : q
  }
  const text = fingerprint(table, unique([...columnsOf(def), ...columns]))
  return {
    read: readAll(
      rows().select([
        ...recordColumns(qc, table as 'tasks', columnsOf(def), '', columnKindsOf(def) as Record<string, ColumnKind>),
        text.as('fingerprint'),
      ]),
    ),
    set: rows().select(text.as('fp')),
  }
}

interface NullColumn {
  column: string
  /** The ids this column is set to null for. */
  targets: readonly string[]
  /** Only on these rows; absent: on any. */
  rows?: readonly string[]
}

/** D4, D28 (c), P1: sets these references of the rows (as read) to null, with one `<object>.updated` each. */
function nullReferences(
  qc: QueryContext,
  e: { at: string; actorId: string; newId: () => string },
  def: AnyResource,
  table: string,
  columns: readonly NullColumn[],
  rows: readonly ReadRecord[],
): { steps: Step[]; events: EventReceipt[] } {
  if (rows.length === 0 || columns.length === 0) return { steps: [], events: [] }
  const events = rows.map(({ record }) => ({ eventId: e.newId(), resourceId: record.id as string, before: record }))
  const set = Object.fromEntries(
    columns.map((c) => {
      const named = among(qc, table, c.column, c.targets)
      const when = c.rows ? sql<SqlBool>`${named} and ${among(qc, table, 'id', c.rows)}` : named
      return [c.column, sql`case when ${when} then null else ${sql.ref(`${table}.${c.column}`)} end`]
    }),
  )
  const type = `${def.eventName}.updated`
  return {
    steps: [
      step(
        qc.db
          .updateTable(table as 'tasks')
          .set({ ...set, updated_at: e.at } as never)
          .where(
            among(
              qc,
              table,
              'id',
              events.map((r) => r.resourceId),
            ),
          ),
      ),
      step(
        eventSetStatement(qc, {
          at: e.at,
          actorId: e.actorId,
          type,
          resourceType: def.eventName,
          after: afterOf(def),
          rows: events,
        }),
      ),
    ],
    events: events.map((r) => ({ id: r.eventId, type, resourceType: def.eventName, resourceId: r.resourceId })),
  }
}

// ---- chunk (2): records ---------------------------------------------------------------------------------

/** One row per record with every reference column, as the classifier reads them, plus the guard's text of each. */
function rawRows(qc: QueryContext, tables: readonly RecordTable[], ids: readonly string[]) {
  const db = qc.db as never as Parameters<typeof recordTerms>[0]
  const union = () =>
    unionOf(
      db,
      recordTerms(db, tables, ['deleted_at'], (_eb, t) => [among(qc, t.table, 'id', ids)]),
    )
  return { rows: readAll(db.selectFrom(union().as('c')).selectAll()), set: textOf(qc, union(), tables, ['deleted_at']) }
}

/** The guard's text of each row of a `recordTerms` union. */
function textOf(
  qc: QueryContext,
  query: { as(alias: string): unknown },
  tables: readonly RecordTable[],
  extra: readonly string[],
) {
  const arrays = Math.max(1, ...tables.map((t) => Math.ceil(t.references.length / REF_ARRAY_SIZE)))
  const columns = ['type', 'id', ...extra, ...Array.from({ length: arrays }, (_, i) => `r${i}`)]
  const db = qc.db as never as Parameters<typeof recordTerms>[0]
  return db
    .selectFrom(query.as('c') as never)
    .select(sql<string>`json_array(${sql.join(columns.map((c) => sql.ref(`c.${c}`)))})`.as('fp'))
}

/** Equal sets of rows, by their text. */
const same = (a: readonly unknown[], b: readonly unknown[]) => {
  const text = (rows: readonly unknown[]) => JSON.stringify(rows.map((r) => JSON.stringify(r)).sort())
  return text(a) === text(b)
}
const recordText = (r: RecordRow) => [r.type, r.id, r.deleted_at ?? null, referenceValues(r)]
const linkText = (l: LinkRow) => [l.a_type, l.a_id, l.b_type, l.b_id, l.deleted_at === null]

/**
 * D16 (2): removes one chunk of records (D4's custom records, logged interactions with their participants, notes, tasks and custom records), with every
 * event of theirs scrubbed. Every reference to them is set to null first (P1). Their links are left for `unlinked`.
 */
function recordChunk(
  env: InternalEnv,
  erasure: Erasure,
  defs: ErasureDefinitions,
  judged: Judged,
): PreparedOperation<void> {
  const operation = 'erasure.records'
  const { chunk, d5, referencing } = judged
  const chunkIds = chunk.map((r) => r.id)
  const inChunk = new Set(chunkIds)
  const logged = chunk.filter((r) => r.type === 'interactions').map((r) => r.id)
  const judgedIds = chunk.filter((r) => d5.has(key(r.type, r.id))).map((r) => r.id)
  const judgedSet = new Set(judgedIds)
  const judgedTables = judged.tables.filter((t) => chunk.some((r) => r.type === t.table && d5.has(key(r.type, r.id))))
  const types = new Set(chunk.map((r) => r.type))
  // Every table that may hold a reference to one of the chunk's records.
  const holders = referencing.filter((t) => t.references.some((r) => types.has(r.target)))
  const defined = holders.flatMap((t) => {
    const def = definitionOf(defs, t.table)
    const columns = t.references.filter((r) => types.has(r.target)).map((r) => r.column)
    return def ? [{ def, table: t.table, columns }] : []
  })
  const required = (qc: QueryContext) => {
    const found = requiredRecords(qc, defs, erasure.contactIds).required
    return found
      ? (qc.db as never as Parameters<typeof recordTerms>[0])
          .selectFrom((found.query as unknown as { as(alias: string): never }).as('q'))
          .select(sql<string>`json_array("q"."type", "q"."id")`.as('fp'))
      : undefined
  }
  const loggedSet = (qc: QueryContext) =>
    qc.db.selectFrom(loggedOnlyTheirs(qc, erasure.id).as('l')).select(sql<string>`"l"."id"`.as('fp'))
  const participantsOf = (qc: QueryContext) =>
    qc.db
      .selectFrom('interaction_participants')
      .where(memberOf(qc, 'interaction_participants', 'interaction_id', logged))
  const participantSet = (qc: QueryContext) => participantsOf(qc).select(participantFingerprint.as('fp'))
  const identitySet = (qc: QueryContext) =>
    qc.db
      .selectFrom('identities')
      .where('identities.id', 'in', participantsOf(qc).select('interaction_participants.identity_id'))
      .select(identityFingerprint.as('fp'))
  const anchored = (qc: QueryContext) =>
    qc.db
      .selectFrom('action_requests')
      .where(memberOf(qc, 'action_requests', 'interaction_id', logged))
      .select(fingerprintOf(actionRequests).as('fp'))
  const optional = (name: string, query: unknown): Record<string, Read> =>
    query ? { [name]: readAll(query as never) } : {}

  return defineOperation<void>({
    name: operation,
    mutates: true,
    reads: (qc) => {
      const reads: Record<string, Read> = {
        erasure: readMaybe(erasureRow(qc, erasure.id)),
        links: readAll(linkRows(qc, chunkIds)),
        linkSet: readAll(linkSet(qc, chunkIds)),
        ...referringRecords(qc, holders, chunkIds),
        ...requiredRecords(qc, defs, erasure.contactIds),
        ...optional('requiredSet', required(qc)),
        logged: readAll(loggedOnlyTheirs(qc, erasure.id)),
        loggedSet: readAll(loggedSet(qc)),
        participants: readAll(participantsOf(qc).select('interaction_participants.id')),
        participantSet: readAll(participantSet(qc)),
        identitySet: readAll(identitySet(qc)),
        requests: readAll(requestsOn(qc, [], logged)),
        anchored: readAll(anchored(qc)),
        events: readAll(unscrubbed(qc, chunkIds)),
      }
      if (judgedTables.length > 0) {
        const rows = rawRows(qc, judgedTables, judgedIds)
        reads.records = rows.rows
        reads.recordSet = readAll(rows.set)
      }
      for (const { def, table, columns } of defined) {
        const rows = referringRows(qc, def, table, columns, chunkIds)
        reads[`refs_${table}`] = rows.read
        reads[`refset_${table}`] = readAll(rows.set)
      }
      return reads
    },
    build: (found, qc) => {
      const at = env.now.toISOString()
      const row = found.maybe('erasure')!
      const actorId = row.created_by as string
      const text = (name: string) => rowsOf<{ fp: string }>(found, name)
      const referring = rowsOf<RecordRow>(found, 'referring')
      // What was judged is what is there now; from here the guards hold it to the commit.
      const touches = (l: LinkRow & { a_id: string; b_id: string }) => judgedSet.has(l.a_id) || judgedSet.has(l.b_id)
      const asJudged =
        same(
          judged.candidates.filter((c) => d5.has(key(c.type, c.id)) && judgedSet.has(c.id)).map(recordText),
          rowsOf<RecordRow>(found, 'records').map(recordText),
        ) &&
        same(
          (judged.links as (LinkRow & { a_id: string; b_id: string })[]).filter(touches).map(linkText),
          rowsOf<Links>(found, 'links').filter(touches).map(linkText),
        ) &&
        same(
          judged.referring.filter((r) => referenceValues(r).some((v) => v && inChunk.has(v))).map(recordText),
          referring.map(recordText),
        ) &&
        same(
          judged.required.map((r) => [r.type, r.id]),
          rowsOf<RecordRef>(found, 'required').map((r) => [r.type, r.id]),
        ) &&
        same(
          judged.logged,
          rowsOf<{ id: string }>(found, 'logged').map((r) => r.id),
        )
      if (!asJudged) throw new UnitDriftError(operation)

      const participants = idsOf(rowsOf(found, 'participants'))
      const staged = unique([...chunkIds, ...participants])
      const detached = detachRequests(qc, {
        at,
        actorId,
        newId: env.newId,
        requests: readRecords(actionRequests, found, 'requests'),
        threads: [],
        interactions: logged,
      })
      // D4's records and the person's contacts are erased whatever they refer to: even an archived column of theirs is set to null.
      const doomed = [...erasure.contactIds, ...judged.required.map((r) => r.id)]
      const references = new Map(holders.map((t) => [t.table, t.references]))
      const nulled = defined.map(({ def, table, columns: all }) => {
        // A required reference is never set to null: its row is in the chunk too, or the foreign key stops the unit.
        const columns = all.filter((column) => !requiredColumn(defs, table, column))
        const wanted: NullColumn[] = columns.map((column) => {
          const reference = references.get(table)!.find((r) => r.column === column)!
          return { column, targets: chunkIds, ...(reference.archived ? { rows: doomed } : {}) }
        })
        const doomedSet = new Set(doomed)
        const changed = new Set(
          referring
            .filter((r) => r.type === table)
            .filter((r) => {
              const values = referenceValues(r)
              return references
                .get(table)!
                .some(
                  (ref, i) =>
                    columns.includes(ref.column) &&
                    values[i] &&
                    inChunk.has(values[i]!) &&
                    (!ref.archived || doomedSet.has(r.id)),
                )
            })
            .map((r) => r.id),
        )
        return nullReferences(
          qc,
          { at, actorId, newId: env.newId },
          def,
          table,
          wanted,
          readRecords(def, found, `refs_${table}`).filter((r) => changed.has(r.record.id as string)),
        )
      })
      // P3: what holds a required reference to a record of the chunk, which stays set until the delete.
      const requiredBy = new Map<string, Set<string>>()
      for (const row of referring.filter((r) => inChunk.has(r.id))) {
        const values = referenceValues(row)
        references.get(row.type)!.forEach((ref, i) => {
          const target = values[i]
          if (!target || target === row.id || !inChunk.has(target) || !requiredColumn(defs, row.type, ref.column))
            return
          requiredBy.set(target, (requiredBy.get(target) ?? new Set()).add(row.id))
        })
      }
      const links = rowsOf<Links>(found, 'links')
      const progress = JSON.parse(row.progress as string) as Progress
      const nowPending = !progress.links_pending && links.some((l) => l.deleted_at === null)
      const check = (name: string, query: { as(alias: string): unknown } | undefined) =>
        query ? [unchanged(qc, query, text(name))] : []
      const steps: Step[] = [
        ...(judgedTables.length > 0
          ? [unchanged(qc, rawRows(qc, judgedTables, judgedIds).set, text('recordSet'))]
          : []),
        unchanged(qc, linkSet(qc, chunkIds), text('linkSet')),
        ...defined.map(({ def, table, columns }) =>
          unchanged(qc, referringRows(qc, def, table, columns, chunkIds).set, text(`refset_${table}`)),
        ),
        ...check('requiredSet', required(qc)),
        unchanged(qc, loggedSet(qc), text('loggedSet')),
        unchanged(qc, participantSet(qc), text('participantSet')),
        unchanged(qc, identitySet(qc), text('identitySet')),
        unchanged(qc, anchored(qc), text('anchored')),
        noNewEvents(qc, chunkIds, eventCount(found, 'events', inChunk)),
        progressUnchanged(qc, erasure.id, row.progress as string),
        stage(qc, staged),
        ...detached.steps,
        ...nulled.flatMap((n) => n.steps),
        step(
          qc.db
            .deleteFrom('interaction_participants')
            .where(memberOf(qc, 'interaction_participants', 'id', participants)),
        ),
        ...deleteLayers(chunk, requiredBy).flatMap((layer) =>
          unique(layer.map((r) => r.type)).map((table) =>
            step(
              qc.db.deleteFrom(table as 'tasks').where(
                among(
                  qc,
                  table,
                  'id',
                  layer.filter((r) => r.type === table).map((r) => r.id),
                ),
              ),
            ),
          ),
        ),
        scrub(qc, at, chunkIds),
        ...(nowPending ? [writeProgress(qc, erasure.id, { ...progress, links_pending: true })] : []),
        ...unstage(qc, staged),
      ]
      return unit({
        steps,
        events: [...detached.events, ...nulled.flatMap((n) => n.events)],
        decode: () => undefined,
      })
    },
  })
}

/** From here D5 records are not judged again: what follows may take a kept record's last other link or referrer. */
function closeRecords(erasure: Erasure): PreparedOperation<void> {
  const progress = erasure.progress
  return defineOperation<void>({
    name: 'erasure.records_done',
    mutates: true,
    reads: () => ({}),
    build: (_found, qc) =>
      unit({
        steps: [
          progressUnchanged(qc, erasure.id, erasure.progressText),
          writeProgress(qc, erasure.id, { ...progress, records_done: true }),
        ],
        events: [],
        decode: () => undefined,
      }),
  })
}

// ---- links ----------------------------------------------------------------------------------------------

/**
 * D4: soft-deletes these live links, each as read, with one `association.deleted` each. With `last`, no other link names a removed record, so the
 * erasure stops looking for them.
 */
function linkChunk(
  env: InternalEnv,
  erasureId: string,
  ids: readonly string[],
  last?: Erasure,
): PreparedOperation<void> {
  const live = (qc: QueryContext) =>
    qc.db
      .selectFrom('associations')
      .where('associations.deleted_at', 'is', null)
      .where(memberOf(qc, 'associations', 'id', ids))
  return defineOperation<void>({
    name: 'erasure.links',
    mutates: true,
    reads: (qc) => ({
      erasure: readMaybe(erasureRow(qc, erasureId)),
      links: readAll(live(qc).select(fingerprinted(associations, qc)).orderBy('associations.id')),
      linkSet: readAll(live(qc).select(fingerprintOf(associations).as('fp'))),
    }),
    build: (found, qc) => {
      const at = env.now.toISOString()
      const links = readRecords(associations, found, 'links')
      const events = links.map(({ record: r }) => ({ eventId: env.newId(), resourceId: r.id as string, before: r }))
      const linkIds = events.map((e) => e.resourceId)
      return unit({
        steps: [
          unchanged(
            qc,
            live(qc).select(fingerprintOf(associations).as('fp')),
            rowsOf<{ fp: string }>(found, 'linkSet'),
          ),
          step(
            qc.db
              .updateTable('associations')
              .set({ deleted_at: at, updated_at: at })
              .where(memberOf(qc, 'associations', 'id', linkIds)),
          ),
          step(
            eventSetStatement(qc, {
              at,
              actorId: found.maybe('erasure')!.created_by as string,
              type: 'association.deleted',
              resourceType: 'association',
              after: null,
              rows: events,
            }),
          ),
          ...(last
            ? [
                progressUnchanged(qc, erasureId, last.progressText),
                writeProgress(qc, erasureId, { ...last.progress, links_pending: undefined }),
              ]
            : []),
        ],
        events: events.map((e) => ({
          id: e.eventId,
          type: 'association.deleted',
          resourceType: 'association',
          resourceId: e.resourceId,
        })),
        decode: () => undefined,
      })
    },
  })
}

// ---- chunk (4): surviving references --------------------------------------------------------------------

interface References {
  blocked: string[]
  requests: string[]
  rows: ReadonlyMap<string, string[]>
}

/**
 * D31: whether a connection's event lists one of these addresses in `before` or `after`: an `address` entry of its `blocked_senders`, never a `domain`
 * entry, and never the same text elsewhere in the record. `values` is a subquery or a set.
 */
const listsAddress = (values: unknown) =>
  sql<SqlBool>`(${sql.join(
    (['before', 'after'] as const).map(
      (column) => sql`exists (select 1 from json_each(${sql.ref(`events.${column}`)}, '$.blocked_senders') as "b"
        where json_extract("b"."value", '$.kind') = 'address' and json_extract("b"."value", '$.value') in ${values})`,
    ),
    sql` or `,
  )})`

interface BlockedRow {
  id: string
  connection_id: string | null
  value: string
  deleted_at: string | null
}

/**
 * D4, D28 (c): hard-deletes the blocked-sender rows holding an address of the person's, scrubbing their events, and sets the references to their contacts
 * to null (P1), each with its `.updated`. D31: scrubs the events of those rows' connections that list one of the addresses, and writes one
 * `connection.updated` for each connected one that lost a live entry or had an event scrubbed. A connection is never changed or deleted.
 */
function referenceChunk(
  env: InternalEnv,
  erasure: Erasure,
  defs: ErasureDefinitions,
  chosen: References,
): PreparedOperation<void> {
  const columns = contactColumns(defs, true)
  const holders = [...chosen.rows].map(([table, ids]) => ({
    def: definitionOf(defs, table)!,
    table,
    ids,
    columns: columns.get(table)!,
  }))
  const blockedOf = (qc: QueryContext) =>
    blockedSenders(qc, erasure).where(memberOf(qc, 'blocked_senders', 'id', chosen.blocked))
  const blockedSet = (qc: QueryContext) =>
    blockedOf(qc).select(
      sql<string>`json_array("blocked_senders"."id", "blocked_senders"."connection_id", "blocked_senders"."kind", "blocked_senders"."value",
        "blocked_senders"."created_by", "blocked_senders"."created_at", "blocked_senders"."updated_at", "blocked_senders"."deleted_at")`.as(
        'fp',
      ),
    )
  // D31: the connections of the chunk's rows; an instance-wide row has none.
  const connectionsOf = (qc: QueryContext) => blockedOf(qc).select('blocked_senders.connection_id')
  const requestsOfContacts = (qc: QueryContext) =>
    qc.db
      .selectFrom('action_requests')
      .where(memberOf(qc, 'action_requests', 'id', chosen.requests))
      .where(memberOf(qc, 'action_requests', 'contact_id', erasure.contactIds))
  return defineOperation<void>({
    name: 'erasure.references',
    mutates: true,
    reads: (qc) => {
      const reads: Record<string, Read> = {
        erasure: readMaybe(erasureRow(qc, erasure.id)),
        blocked: readAll(
          blockedOf(qc).select([
            'blocked_senders.id',
            'blocked_senders.connection_id',
            'blocked_senders.value',
            'blocked_senders.deleted_at',
          ]),
        ),
        connected: readAll(
          qc.db
            .selectFrom('connections')
            .select('connections.id')
            .where('connections.id', 'in', connectionsOf(qc) as never)
            .where('connections.deleted_at', 'is', null),
        ),
        // Every unscrubbed event of those connections, and how many of them name an address that goes.
        connectionEvents: readAll(
          qc.db
            .selectFrom('events')
            .select([
              'events.resource_id',
              sql<number>`count(*)`.as('n'),
              sql<number>`sum(case when ${listsAddress(
                sql`(${blockedOf(qc).select('blocked_senders.value')})`,
              )} then 1 else 0 end)`.as('listing'),
            ])
            .where('events.scrubbed_at', 'is', null)
            .where('events.resource_id', 'in', connectionsOf(qc) as never)
            .groupBy('events.resource_id'),
        ),
        blockedSet: readAll(blockedSet(qc)),
        requests: readAll(requestsOfContacts(qc).select(fingerprinted(actionRequests, qc))),
        requestSet: readAll(requestsOfContacts(qc).select(fingerprintOf(actionRequests).as('fp'))),
        events: readAll(unscrubbed(qc, chosen.blocked)),
      }
      for (const h of holders) {
        const rows = referringRows(qc, h.def, h.table, h.columns, erasure.contactIds, h.ids)
        reads[`refs_${h.table}`] = rows.read
        reads[`refset_${h.table}`] = readAll(rows.set)
      }
      return reads
    },
    build: (found, qc) => {
      const at = env.now.toISOString()
      const actorId = found.maybe('erasure')!.created_by as string
      const text = (name: string) => rowsOf<{ fp: string }>(found, name)
      const rows = rowsOf<BlockedRow>(found, 'blocked')
      const blocked = idsOf(rows)
      const connectionIds = unique(rows.flatMap((r) => (r.connection_id === null ? [] : [r.connection_id])))
      const addresses = sql`(select "value" from json_each(${JSON.stringify(unique(rows.map((r) => r.value)))}))`
      const counted = rowsOf<{ resource_id: string; n: number; listing: number }>(found, 'connectionEvents')
      const lost = new Set(rows.flatMap((r) => (r.deleted_at === null ? [r.connection_id] : [])))
      const listed = new Set(counted.filter((c) => Number(c.listing) > 0).map((c) => c.resource_id))
      const changed = idsOf(rowsOf(found, 'connected'))
        .filter((id) => lost.has(id) || listed.has(id))
        .map((id) => ({ eventId: env.newId(), resourceId: id, before: null }))
      // A connection's id is staged to scrub its events only.
      const staged = [...blocked, ...connectionIds]
      const requests = readRecords(actionRequests, found, 'requests')
      const requestEvents = requests.map(({ record: r }) => ({
        eventId: env.newId(),
        resourceId: r.id as string,
        before: r,
      }))
      const nulled = holders.map((h) =>
        nullReferences(
          qc,
          { at, actorId, newId: env.newId },
          h.def,
          h.table,
          h.columns.map((column) => ({ column, targets: erasure.contactIds })),
          readRecords(h.def, found, `refs_${h.table}`),
        ),
      )
      const steps: Step[] = [
        unchanged(qc, blockedSet(qc), text('blockedSet')),
        unchanged(qc, requestsOfContacts(qc).select(fingerprintOf(actionRequests).as('fp')), text('requestSet')),
        ...holders.map((h) =>
          unchanged(
            qc,
            referringRows(qc, h.def, h.table, h.columns, erasure.contactIds, h.ids).set,
            text(`refset_${h.table}`),
          ),
        ),
        noNewEvents(qc, blocked, eventCount(found, 'events', new Set(blocked))),
        // D16: a connection changed, disconnected or reconnected since the read has a new event.
        noNewEvents(qc, connectionIds, eventCount(found, 'connectionEvents', new Set(connectionIds))),
        stage(qc, staged),
        ...nulled.flatMap((n) => n.steps),
        step(
          qc.db
            .updateTable('action_requests')
            .set({ contact_id: null, updated_at: at })
            .where(
              memberOf(
                qc,
                'action_requests',
                'id',
                requestEvents.map((r) => r.resourceId),
              ),
            ),
        ),
        step(
          eventSetStatement(qc, {
            at,
            actorId,
            type: 'action_request.updated',
            resourceType: 'action_request',
            after: afterOf(actionRequests),
            rows: requestEvents,
          }),
        ),
        step(qc.db.deleteFrom('blocked_senders').where(memberOf(qc, 'blocked_senders', 'id', blocked))),
        scrub(qc, at, blocked),
        step(
          qc.db
            .updateTable('events')
            .set({ before: null, after: null, scrubbed_at: at })
            .where('events.scrubbed_at', 'is', null)
            .where(memberOf(qc, 'events', 'resource_id', connectionIds))
            .where(listsAddress(addresses)),
        ),
        // After the scrub, while the connection's id is still staged, as D7's: the new event is not emptied. No `before`: it would list the address.
        step(
          eventSetStatement(qc, {
            at,
            actorId,
            type: 'connection.updated',
            resourceType: 'connection',
            after: afterOf(connections),
            rows: changed,
          }),
        ),
        ...unstage(qc, staged),
      ]
      return unit({
        steps,
        events: [
          ...nulled.flatMap((n) => n.events),
          ...requestEvents.map((r) => ({
            id: r.eventId,
            type: 'action_request.updated',
            resourceType: 'action_request',
            resourceId: r.resourceId,
          })),
          ...changed.map((c) => ({
            id: c.eventId,
            type: 'connection.updated',
            resourceType: 'connection',
            resourceId: c.resourceId,
          })),
        ],
        decode: () => undefined,
      })
    },
  })
}

// ---- chunk (5): the person ------------------------------------------------------------------------------

/** Nothing live links to these. */
const noLiveLinks = (qc: QueryContext, ids: readonly string[]) =>
  assertStep(qc, sql<SqlBool>`not exists ${liveLinks(qc, ids)}`)

/**
 * D4, D14: hard-deletes these identities or contacts, with every event of theirs scrubbed, once nothing names them. 0005's guards refuse a delete of an
 * id that is not staged.
 */
function personChunk(
  env: InternalEnv,
  defs: ErasureDefinitions,
  table: 'identities' | 'contacts',
  ids: readonly string[],
): PreparedOperation<void> {
  const gone = new Set(ids)
  return defineOperation<void>({
    name: `erasure.${table}`,
    mutates: true,
    reads: (qc) => ({ events: readAll(unscrubbed(qc, ids)) }),
    build: (found, qc) => {
      const at = env.now.toISOString()
      // A participant or attendee row (an identity), a reference or a request anchor (a contact) that appeared since the selection. An identity attached to a contact
      // since is left to the foreign key.
      const named =
        table === 'identities'
          ? [
              qc.db
                .selectFrom('interaction_participants')
                .select('interaction_participants.id')
                .where(memberOf(qc, 'interaction_participants', 'identity_id', ids)),
              qc.db
                .selectFrom('calendar_event_attendees')
                .select('calendar_event_attendees.id')
                .where(memberOf(qc, 'calendar_event_attendees', 'identity_id', ids)),
            ]
          : [
              qc.db
                .selectFrom('action_requests')
                .select('action_requests.id')
                .where(memberOf(qc, 'action_requests', 'contact_id', ids)),
              ...[...contactColumns(defs, false)].map(([holder, columns]) =>
                qc.db
                  .selectFrom(holder as 'tasks')
                  .select(`${holder}.id` as 'tasks.id')
                  .where((eb) => eb.or(columns.map((c) => among(qc, holder, c, ids)))),
              ),
            ]
      const steps: Step[] = [
        ...named.map((query) => assertStep(qc, sql<SqlBool>`not exists ${query}`)),
        noLiveLinks(qc, ids),
        noNewEvents(qc, ids, eventCount(found, 'events', gone)),
        stage(qc, ids),
        step(qc.db.deleteFrom(table).where(memberOf(qc, table, 'id', ids))),
        scrub(qc, at, ids),
        ...unstage(qc, ids),
      ]
      return unit({ steps, events: [], decode: () => undefined })
    },
  })
}

// ---- the engine ---------------------------------------------------------------------------------------

/** Whole threads, in the order selected, while their messages fit the cap; the first however long it is. */
function capped(rows: readonly { thread: string; size: number }[]): string[] {
  const sizes = new Map(rows.map((r) => [r.thread, Number(r.size)]))
  const taken: string[] = []
  let messages = 0
  for (const [thread, size] of sizes) {
    messages += size
    if (taken.length > 0 && messages > ERASURE_CHUNK_MESSAGES) break
    taken.push(thread)
  }
  return taken
}

interface Next {
  phase: ErasurePhase
  run?: (env: InternalEnv) => PreparedOperation<void>
}

/** What is left to do, in D16's order (P4). Refuses an unknown record. */
async function next(
  read: <T>(operation: PreparedOperation<T>) => Promise<T>,
  erasureId: string,
  defs: ErasureDefinitions,
  size: number,
): Promise<Next> {
  const erasure = await read(head(erasureId))
  if (!erasure) throw new ErasureRefused('not_found')
  // A finished erasure is never run again.
  if (erasure.status === 'done') return { phase: 'rows_done' }
  const found: Found = await read(selections(erasure, defs, size))
  const rows = <T = { id: string }>(name: string) => rowsOf<T>(found, name)

  const whole = rows<{ id: string; size: number }>('conversations')
  if (whole.length > 0) {
    const threads = capped(whole.map((t) => ({ thread: t.id, size: t.size })))
    return { phase: 'conversations', run: (env) => conversationChunk(env, erasureId, threads) }
  }
  const meetings = idsOf(rows('meetings'))
  if (meetings.length > 0) return { phase: 'conversations', run: (env) => meetingChunk(env, erasureId, meetings) }
  const records = await judgeRecordsLeft(read, erasure, defs, found, size)
  if (records.chunk.length > 0) return { phase: 'records', run: (env) => recordChunk(env, erasure, defs, records) }
  if (!erasure.progress.records_done) return { phase: 'records', run: () => closeRecords(erasure) }
  const dangling = erasure.progress.links_pending ? idsOf(rows('dangling')) : []
  if (dangling.length > 0) {
    const last = dangling.length <= size ? erasure : undefined
    return { phase: 'unlinked', run: (env) => linkChunk(env, erasureId, dangling.slice(0, size), last) }
  }
  const kept = idsOf(rows('interactions'))
  if (kept.length > 0) return { phase: 'interactions', run: (env) => interactionChunk(env, erasureId, kept) }

  const references: References = {
    blocked: idsOf(rows('blocked')),
    requests: idsOf(rows('requests')),
    rows: new Map(
      [...contactColumns(defs, true).keys()].flatMap((table) => {
        const ids = idsOf(rows(`refs_${table}`))
        return ids.length > 0 ? [[table, ids] as const] : []
      }),
    ),
  }
  if (references.blocked.length + references.requests.length + references.rows.size > 0)
    return { phase: 'references', run: (env) => referenceChunk(env, erasure, defs, references) }

  const links = idsOf(rows('person_links'))
  if (links.length > 0) return { phase: 'person', run: (env) => linkChunk(env, erasureId, links) }
  for (const table of ['identities', 'contacts'] as const) {
    const ids = idsOf(rows(table))
    if (ids.length > 0) return { phase: 'person', run: (env) => personChunk(env, defs, table, ids) }
  }
  return { phase: 'rows_done' }
}

/**
 * Runs erasure `erasureId`, a chunk at a time, until nothing is left or `maxChunks` have run. It writes only `progress` on the record. Events of
 * surviving records are attributed to who asked for the erasure. `definitions` are the deployment's, as its registry was built from them: a stand-in
 * would miss a reference. One run of an erasure at a time is the caller's to ensure.
 */
export async function runErasure(
  binding: D1Binding,
  erasureId: string,
  definitions: ErasureDefinitions,
  options: ErasureOptions = {},
): Promise<{ phase: ErasurePhase }> {
  const identity = { kind: 'internal', organizationId: binding.organizationId } as const
  const read = async <T>(operation: PreparedOperation<T>) => (await execute(binding, identity, operation)).value
  const size = options.chunkSize ?? ERASURE_CHUNK_SIZE
  for (let chunks = 0; ; chunks++) {
    const { phase, run } = await next(read, erasureId, definitions, size)
    if (!run || chunks === options.maxChunks) return { phase }
    await execute(binding, identity, run(internalEnv(options)))
  }
}

// ---- the objects phase (D16) ------------------------------------------------------------------------------

/** The most `erasure_objects` rows one `runErasureObjects` call takes. */
export const ERASURE_OBJECT_KEYS = 25

interface PendingKey {
  key: string
  kind: 'message_prefix' | 'blob'
}

function pendingKeys(erasureId: string, limit: number): PreparedOperation<PendingKey[]> {
  return defineOperation<PendingKey[]>({
    name: 'erasure.pending_objects',
    mutates: false,
    reads: (qc) => ({
      keys: readAll(
        qc.db
          .selectFrom('erasure_objects')
          .select(['erasure_objects.key', 'erasure_objects.kind'])
          .where('erasure_objects.erasure_id', '=', erasureId)
          .orderBy('erasure_objects.key')
          .limit(limit),
      ),
    }),
    build: (found) => unit({ steps: [], events: [], decode: () => rowsOf<PendingKey>(found, 'keys') }),
  })
}

/** R2 has confirmed every delete of the call ([[CORE928]] D7): all its rows go, in one unit. No event (D18). */
function forgetKeys(erasureId: string, keys: readonly string[]): PreparedOperation<void> {
  return defineOperation<void>({
    name: 'erasure.forget_objects',
    mutates: true,
    reads: () => ({}),
    build: (_found, qc) =>
      unit({
        steps: [
          step(
            qc.db
              .deleteFrom('erasure_objects')
              .where('erasure_objects.erasure_id', '=', erasureId)
              .where(memberOf(qc, 'erasure_objects', 'key', keys)),
          ),
        ],
        events: [],
        decode: () => undefined,
      }),
  })
}

/**
 * Deletes the R2 objects of erasure `erasureId`, at most `maxKeys` recorded keys a call. DESTRUCTIVE: a delete cannot be recalled. Only the job runner
 * may call it, holding the lease that allows one run of a job at a time (860.17): capture's guard assumes no delete of an earlier run is still in
 * flight once a key's row is gone. Every object found goes in one R2 call per 1,000 (`check` answered before each) and the rows go in one unit after the
 * last resolved ([[CORE928]] D7); a failure is thrown with every row of the call left, for the next call. A refused check answers `lease_lost`: nothing
 * more is sent and nothing is forgotten.
 *
 * Refuses (`ErasureRefused`) an unknown or finished erasure. While rows are left to remove it deletes nothing and answers their phase; `done` means no key
 * of the erasure is left. It writes no status and no event.
 */
export async function runErasureObjects(
  binding: D1Binding,
  erasureId: string,
  definitions: ErasureDefinitions,
  objects: ObjectStore,
  options: { maxKeys?: number; check: DeleteCheck },
): Promise<{ phase: ErasurePhase | 'objects' | 'done' | 'lease_lost' }> {
  const identity = { kind: 'internal', organizationId: binding.organizationId } as const
  const read = async <T>(operation: PreparedOperation<T>) => (await execute(binding, identity, operation)).value
  // `next` answers `rows_done` for a finished erasure, so that is asked first.
  const erasure = await read(head(erasureId))
  if (!erasure) throw new ErasureRefused('not_found')
  if (erasure.status === 'done') throw new ErasureRefused('done')
  const { phase } = await next(read, erasureId, definitions, 1)
  if (phase !== 'rows_done') return { phase }
  const keys = await read(pendingKeys(erasureId, options.maxKeys ?? ERASURE_OBJECT_KEYS))
  if (keys.length > 0) {
    const out = await deleteRecordedObjects(objects, keys, options.check)
    if (out.lost) return { phase: 'lease_lost' }
    await execute(
      binding,
      identity,
      forgetKeys(
        erasureId,
        keys.map((k) => k.key),
      ),
    )
  }
  const left = await read(pendingKeys(erasureId, 1))
  return { phase: left.length > 0 ? 'objects' : 'done' }
}
