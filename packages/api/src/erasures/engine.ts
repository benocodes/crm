// [[CORE878]] ([[CORE875]] D5, D7, D9, D14 to D16): the erasure engine, so far its conversations and kept interactions. DESTRUCTIVE and irreversible.
// DORMANT: nothing in production calls it (`engine-callers.test.ts`); the request and the shared runner (#879) will. Given a queued `erasures` row, as the
// request unit leaves it (the person's contacts and identities soft-deleted), `runErasure` works in D16's order, in bounded chunks:
//   1. `conversations`: removes whole every captured thread only between the person and the team (D5) that the row's `kept` does not name;
//      `messages`: then every message of `erased_from_review`, and its thread when it empties;
//   3. `interactions`: takes the person's participant rows out of every interaction the erasure keeps, scrubs that interaction's events and writes one
//      new `interaction.updated` (D7). It never deletes an interaction.
// #893 adds D16's chunks (2), (4) and (5): until then a logged interaction only between the person and the team (or marked for erasure) is left as it is,
// and so are the links to what is removed here, which its judgement of notes and tasks reads (878.6).
//
// Every chunk reads what is left and judges it by the same SQL that selected it, so a repeat or a resume is harmless. One thing is not re-derivable:
// removing a marked message can leave its thread only between the person and the team, which would then be taken whole. So the chunk that removes
// marked messages also writes `progress.conversations_done`, and threads are never selected again. `progress` is the only column of the row the engine
// writes (878.2); status, counts, events of the record and the lease are the runner's.
//
// A chunk's reads and its commit are two batches, so each unit begins with its guards: what it judged by is unchanged since the read. A failed guard
// aborts the unit as `UnitDriftError` with nothing written. The staged writes, the scrub and `erasure_objects` emit no event (D18).
import { sql, type SqlBool } from 'kysely'
import {
  assertStep,
  defineOperation,
  execute,
  jsonRows,
  memberOf,
  readAll,
  readMaybe,
  step,
  unit,
  type D1Binding,
  type Found,
  type PreparedOperation,
  type QueryContext,
  type Row,
  type Step,
} from '@vibase/storage'
import { actionRequests } from '../action-requests/definition.js'
import {
  detachRequests,
  fingerprinted,
  fingerprintOf,
  objectKeys,
  readRecords,
  removeCaptured,
  unscrubbed,
} from '../connections/captured-removal.js'
import { eventSetStatement } from '../outbox.js'
import { interactions } from '../resources/interactions.js'
import { afterOf } from '../storage/crud.js'
import { internalEnv, type InternalEnv } from '../storage/internal.js'

/**
 * The most conversations, marked messages or kept interactions one chunk takes. Every set travels as ONE JSON parameter, which D1 limits to 2 MB.
 */
export const ERASURE_CHUNK_SIZE = 10
/**
 * 878.18: the messages of the threads one chunk of D16 (1) reads, as many as a purge chunk takes. Whole threads only, and at least one, so a longer
 * thread is a chunk of its own; one too large for a D1 unit fails whole.
 */
export const ERASURE_CHUNK_MESSAGES = 25

/** Where the engine stopped: the phase the next chunk would work in, or `rows_done` when nothing it handles is left. */
export type ErasurePhase = 'conversations' | 'messages' | 'interactions' | 'rows_done'

/** The engine will not run; nothing was written. */
export class ErasureRefused extends Error {
  constructor(readonly code: 'not_found') {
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

const rowsOf = <T>(found: Found, key: string): T[] => found.all(key) as unknown as T[]
const idsOf = (rows: readonly { id: string }[]) => rows.map((r) => r.id)
const unique = <T>(values: readonly T[]) => [...new Set(values)]

const erasureRow = (qc: QueryContext, erasureId: string) =>
  qc.db
    .selectFrom('erasures')
    .select(['status', 'progress', 'identity_ids', 'created_by'])
    .where('erasures.id', '=', erasureId)

// ---- what the row says, as SQL --------------------------------------------------------------------------

/** The person's identities: the row's `identity_ids`. */
const person = (erasureId: string) =>
  sql<string>`(select "value" from "erasures", json_each("erasures"."identity_ids") where "erasures"."id" = ${erasureId})`

/** The ids of one record type the owner kept, or marked for erasure from the review list. */
const marked = (erasureId: string, column: 'kept' | 'erased_from_review', type: string) =>
  sql<string>`(select json_extract("value", '$.id') from "erasures", json_each(${sql.ref(`erasures.${column}`)})
    where "erasures"."id" = ${erasureId} and json_extract("value", '$.type') = ${type})`

/**
 * Someone from outside takes part in an interaction `where` matches (over `i`, the interaction): not the person, and not the team as it stood when the
 * erasure was asked for (878.16). An identity written at or after that instant counts as outside, so a later `own` only keeps more.
 */
const outsider = (erasureId: string, where: ReturnType<typeof sql>) =>
  sql<SqlBool>`exists (select 1 from "interactions" as "i"
    join "interaction_participants" as "p" on "p"."interaction_id" = "i"."id"
    join "identities" as "d" on "d"."id" = "p"."identity_id"
    where ${where} and "d"."id" not in ${person(erasureId)}
      and ("d"."own" = 0 or "d"."updated_at" >= (select "created_at" from "erasures" where "erasures"."id" = ${erasureId})))`

/** The interactions naming one of the person's identities. */
const theirs = (qc: QueryContext, erasureId: string) =>
  qc.db
    .selectFrom('interaction_participants')
    .innerJoin('interactions', 'interactions.id', 'interaction_participants.interaction_id')
    .where(sql<SqlBool>`"interaction_participants"."identity_id" in ${person(erasureId)}`)

/** D5, rule (B): the threads the person takes part in, only with the team, that the owner did not keep. Selection and judgement are this one query. */
const conversations = (qc: QueryContext, erasureId: string) =>
  theirs(qc, erasureId)
    .select('interactions.thread_id as id')
    .distinct()
    .where('interactions.message_id', 'is not', null)
    .where(sql<SqlBool>`"interactions"."thread_id" not in ${marked(erasureId, 'kept', 'threads')}`)
    .where(sql<SqlBool>`not ${outsider(erasureId, sql`"i"."thread_id" = "interactions"."thread_id"`)}`)

/** The messages marked for erasure that are still there. One in a kept thread stays: a kept thread is untouched. */
const markedMessages = (qc: QueryContext, erasureId: string) =>
  qc.db
    .selectFrom('messages')
    .select(['messages.id', 'messages.thread_id'])
    .where(sql<SqlBool>`"messages"."id" in ${marked(erasureId, 'erased_from_review', 'messages')}`)
    .where(sql<SqlBool>`"messages"."thread_id" not in ${marked(erasureId, 'kept', 'threads')}`)

/**
 * D7: the interactions the erasure keeps that still name the person. A captured one, one of a message (878.19, as the classifier tells them apart), is
 * kept once the conversations are gone. A logged one is kept when the owner kept it, or it is with others and not marked for erasure; the rest are
 * #893's to erase.
 */
const keptInteractions = (qc: QueryContext, erasureId: string) =>
  theirs(qc, erasureId)
    .select('interactions.id')
    .distinct()
    .where(
      sql<SqlBool>`("interactions"."message_id" is not null
        or "interactions"."id" in ${marked(erasureId, 'kept', 'interactions')}
        or ("interactions"."id" not in ${marked(erasureId, 'erased_from_review', 'interactions')}
          and ${outsider(erasureId, sql`"i"."id" = "interactions"."id"`)}))`,
    )

// ---- the guards -----------------------------------------------------------------------------------------

/** The rows `current` selects (one `fp` text each) are exactly those that were read: none new, none gone, none changed. */
function unchanged(qc: QueryContext, current: { as(alias: string): unknown }, read: readonly { fp: string }[]): Step {
  const now = () => current.as('c') as never
  const then = jsonRows(
    qc,
    'r',
    { fp: 'text' },
    read.map(({ fp }) => ({ fp })),
  )
  return assertStep(
    qc,
    sql<SqlBool>`(select count(*) from ${now()}) = ${read.length}
      and not exists (select 1 from ${now()} where "c"."fp" not in (select "r"."fp" from ${then}))`,
  )
}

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

// ---- chunk (1): conversations and marked messages -------------------------------------------------------

interface MessageRow {
  id: string
  thread_id: string
  content_key: string | null
}

/**
 * Takes the messages of `threads`: all of them for the conversations still only between the person and the team, or, with `only`, those marked
 * messages, a thread going when none of its messages stays. Everything of a thread is read, and guarded, whatever is taken from it.
 */
function conversationChunk(
  env: InternalEnv,
  erasureId: string,
  threads: readonly string[],
  only: readonly string[] | null,
): PreparedOperation<void> {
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
      .select(
        sql<string>`json_array("identities"."id", "identities"."own", "identities"."contact_id", "identities"."updated_at")`.as(
          'fp',
        ),
      )

  return defineOperation<void>({
    name: 'erasure.conversations',
    mutates: true,
    reads: (qc) => ({
      erasure: readMaybe(erasureRow(qc, erasureId)),
      judged: readAll(
        only === null
          ? conversations(qc, erasureId).where(memberOf(qc, 'interactions', 'thread_id', threads))
          : markedMessages(qc, erasureId).where(memberOf(qc, 'messages', 'id', only)),
      ),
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
      const judged = new Set(idsOf(rowsOf(found, 'judged')))
      const taken = messages.filter((m) => judged.has(only === null ? m.thread_id : m.id))
      const takenIds = new Set(idsOf(taken))
      // A thread goes when none of its messages stays.
      const staying = new Set(messages.filter((m) => !takenIds.has(m.id)).map((m) => m.thread_id))
      const goneThreads = unique(taken.map((m) => m.thread_id)).filter((t) => !staying.has(t))
      const gone = new Set(goneThreads)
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
        // From the first marked message on, no thread is judged again: what is left of one may name nobody but the person and the team.
        ...(only === null
          ? []
          : [
              step(
                qc.db
                  .updateTable('erasures')
                  .set({ progress: sql<string>`json_set("erasures"."progress", '$.conversations_done', json('true'))` })
                  .where('erasures.id', '=', erasureId),
              ),
            ]),
        ...unstage(qc, staged),
      ]
      return unit({ steps, events: detached.events, decode: () => undefined })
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

// ---- the engine ---------------------------------------------------------------------------------------

/** The messages of the thread `thread` names: what a chunk that takes or reads it holds (878.18). */
const messagesIn = (thread: string) =>
  sql<number>`(select count(*) from "messages" as "m" where "m"."thread_id" = ${sql.ref(thread)})`.as('size')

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
  ids: string[]
  /** For `messages`: the marked messages; `ids` are their threads. */
  only: string[] | null
}

/** What is left to do, in D16's order. Refuses an unknown record from the same read. */
function next(erasureId: string, size: number): PreparedOperation<Next> {
  return defineOperation<Next>({
    name: 'erasure.next',
    mutates: false,
    reads: (qc) => ({
      erasure: readMaybe(erasureRow(qc, erasureId)),
      conversations: readAll(conversations(qc, erasureId).select(messagesIn('interactions.thread_id')).limit(size)),
      messages: readAll(markedMessages(qc, erasureId).select(messagesIn('messages.thread_id')).limit(size)),
      interactions: readAll(keptInteractions(qc, erasureId).limit(size)),
    }),
    build: (found) => {
      const erasure = found.maybe('erasure') as Row | null
      if (!erasure) throw new ErasureRefused('not_found')
      const answer = (phase: ErasurePhase, ids: string[] = [], only: string[] | null = null) =>
        unit({ steps: [], events: [], decode: () => ({ phase, ids, only }) })
      // A finished erasure is never run again.
      if (erasure.status === 'done') return answer('rows_done')
      const progress = JSON.parse(erasure.progress as string) as { conversations_done?: boolean }
      const whole = progress.conversations_done ? [] : rowsOf<{ id: string; size: number }>(found, 'conversations')
      if (whole.length > 0) return answer('conversations', capped(whole.map((t) => ({ thread: t.id, size: t.size }))))
      const messages = rowsOf<{ id: string; thread_id: string; size: number }>(found, 'messages')
      if (messages.length > 0) {
        // Marked messages of a thread not taken are not among those read, so the whole list goes with the capped threads.
        const threads = capped(messages.map((m) => ({ thread: m.thread_id, size: m.size })))
        return answer('messages', threads, idsOf(messages))
      }
      const kept = idsOf(rowsOf(found, 'interactions'))
      return kept.length > 0 ? answer('interactions', kept) : answer('rows_done')
    },
  })
}

/**
 * Runs erasure `erasureId`, a chunk at a time, until nothing it handles is left or `maxChunks` have run. It writes only `progress` on the record.
 * Events of surviving records are attributed to who asked for the erasure. One run of an erasure at a time is the caller's to ensure.
 */
export async function runErasure(
  binding: D1Binding,
  erasureId: string,
  // Red stub ([[CORE893]]): taken and not read yet.
  _definitions: unknown,
  options: ErasureOptions = {},
): Promise<{ phase: ErasurePhase }> {
  const identity = { kind: 'internal', organizationId: binding.organizationId } as const
  const size = options.chunkSize ?? ERASURE_CHUNK_SIZE
  for (let chunks = 0; ; chunks++) {
    const { phase, ids, only } = (await execute(binding, identity, next(erasureId, size))).value
    if (phase === 'rows_done' || chunks === options.maxChunks) return { phase }
    const env = internalEnv(options)
    await execute(
      binding,
      identity,
      phase === 'interactions' ? interactionChunk(env, erasureId, ids) : conversationChunk(env, erasureId, ids, only),
    )
  }
}
