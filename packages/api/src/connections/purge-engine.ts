// [[CHN859]], [[CHN864]] ([[CHN857]] D5 to D9, D14 to D16): the purge engine. DESTRUCTIVE and irreversible: it deletes captured mail and its objects.
// Dormant: nothing in production calls it (CHN864 P7; #860 does). Given a queued `connection_purges` record, `runPurge` removes, in bounded chunks, the
// rows the mailbox (every connection row of the record's `provider` and `account_id`) alone brought, detaches what another mailbox or a form also
// holds, and keeps every contact, identity and everything a person wrote. The R2 keys to delete go to `connection_purge_objects`; `runPurgeObjects`
// then deletes them. Both assume ONE run of a purge at a time (#860's lease).
//
// One chunk is one unit: stage the ids, write the survivors (requests, links) with their events, delete in foreign-key order, scrub the removed
// records' events, record their keys, tally `progress`, unstage, assert nothing is left staged. Every chunk reads what is left from the database, so a
// repeat or a resume after a failure is harmless and there is no cursor to lose. The staged writes, the scrub and the purge tables emit no event (D14).
//
// A chunk's reads and its commit are two batches, so the unit begins with the guards (`guards`): what a foreign key would not catch of a write that
// committed in between. A failed guard aborts the unit as `UnitDriftError` with nothing written; the next call reads again and redoes the chunk.
import { sql, type SqlBool } from 'kysely'
import {
  assertStep,
  bind,
  defineOperation,
  execute,
  exactly,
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
  type Row,
  type Step,
} from '@vibase/storage'
import { actionRequests } from '../action-requests/definition.js'
import { associations } from '../associations/definition.js'
import { fileBlobKey } from '../messaging/r2-keys.js'
import type { ObjectStore } from '../objects/store.js'
import { eventSetStatement } from '../outbox.js'
import { afterOf, columnsOf, toRecord } from '../storage/crud.js'
import { columnKindsOf, type PreparedResource } from '../storage/definition.js'
import { internalEnv, type InternalEnv } from '../storage/internal.js'

/**
 * The most messages (or threads) one chunk takes. Every set travels as ONE JSON parameter, so D1's 100-parameter limit does not bound this; the size
 * keeps a chunk's largest parameter (the staged ids, participants included) well under D1's 2 MB value limit.
 */
export const PURGE_CHUNK_SIZE = 25

/** The most `connection_purge_objects` rows one `runPurgeObjects` call takes. */
export const PURGE_OBJECT_KEYS = 25
/** R2 deletes at most 1000 keys a call. */
const DELETE_KEYS = 1000

/** Where the engine stopped: the phase the next chunk would work in, or `rows_done` when no row is left to remove or detach. */
export type PurgePhase = 'messages' | 'threads' | 'rows_done'

/** The engine will not run; nothing was written. */
export class PurgeRefused extends Error {
  constructor(readonly code: 'not_found' | 'connection_live') {
    super(`purge refused: ${code}`)
    this.name = 'PurgeRefused'
  }
}

export interface PurgeOptions {
  clock?: () => Date
  newId?: () => string
  chunkSize?: number
  /** Stop after this many chunks; absent: run until the rows are done. */
  maxChunks?: number
}

/** The names of the record's counts (D18) that this engine tallies in `progress` (P4). A name absent from `progress` means 0. */
const TALLIES = [
  'messages_removed',
  'messages_detached',
  'threads_removed',
  'interactions_removed',
  'files_removed',
  'events_scrubbed',
  'links_removed',
  'requests_detached',
] as const
type Tally = Record<(typeof TALLIES)[number], number>

// ---- what a chunk reads -------------------------------------------------------------------------------

const purgeRow = (qc: QueryContext, purgeId: string) =>
  qc.db
    .selectFrom('connection_purges')
    .select(['status', 'progress', 'created_by'])
    .where('connection_purges.id', '=', purgeId)

/** D5: every connection row of the purged account, connected or not. */
const mailbox = (qc: QueryContext, purgeId: string) =>
  qc.db
    .selectFrom('connections')
    .innerJoin('connection_purges', (join) =>
      join
        .onRef('connection_purges.provider', '=', 'connections.provider')
        .onRef('connection_purges.account_id', '=', 'connections.account_id'),
    )
    .where('connection_purges.id', '=', purgeId)
    .select('connections.id')

interface SourceRow {
  id: string
  connection_id: string | null
  form_id: string | null
}
/** A source of the purged mailbox. Anything else (another account's connection, a form) is another mailbox (D5). */
const ofMailbox = (ids: ReadonlySet<string>) => (s: SourceRow) => s.connection_id !== null && ids.has(s.connection_id)

const rowsOf = <T>(found: Found, key: string): T[] => found.all(key) as unknown as T[]
const idsOf = (rows: readonly { id: string }[]) => rows.map((r) => r.id)
const unique = <T>(values: readonly T[]) => [...new Set(values)]

const recordsOf = (def: PreparedResource, qc: QueryContext) =>
  recordColumns(qc, def.table, columnsOf(def), '', columnKindsOf(def) as Record<string, ColumnKind>)

/** The requests anchored to one of these threads or interactions, as their event `before` shows them. */
const requestsOn = (qc: QueryContext, threadIds: readonly string[], interactionIds: readonly string[]): Read['query'] =>
  qc.db
    .selectFrom('action_requests')
    .select(fingerprinted(actionRequests, qc))
    .where((eb) =>
      eb.or([
        memberOf(qc, 'action_requests', 'thread_id', threadIds),
        memberOf(qc, 'action_requests', 'interaction_id', interactionIds),
      ]),
    )
    .orderBy('action_requests.id')

/** The live associations with an endpoint among these records (D9). */
const linksOn = (qc: QueryContext, endpoints: Readonly<Record<'threads' | 'interactions' | 'files', string[]>>) =>
  qc.db
    .selectFrom('associations')
    .select(fingerprinted(associations, qc))
    .where('associations.deleted_at', 'is', null)
    .where((eb) =>
      eb.or(
        Object.entries(endpoints).flatMap(([type, ids]) => [
          eb.and([eb('associations.a_type', '=', type), memberOf(qc, 'associations', 'a_id', ids)]),
          eb.and([eb('associations.b_type', '=', type), memberOf(qc, 'associations', 'b_id', ids)]),
        ]),
      ),
    )
    .orderBy('associations.id')

/**
 * One text of every column a record's event `before` shows, for the guard that it is unchanged. Two arrays joined, because D1 limits a function to
 * 32 arguments.
 */
const fingerprintOf = (def: PreparedResource) => {
  const columns = columnsOf(def).map((c) => sql.ref(`${def.table}.${c}`))
  const half = Math.ceil(columns.length / 2)
  return sql<string>`json_array(${sql.join(columns.slice(0, half))}) || json_array(${sql.join(columns.slice(half))})`
}
const fingerprinted = (def: PreparedResource, qc: QueryContext) => [
  ...recordsOf(def, qc),
  fingerprintOf(def).as('fingerprint'),
]

/** A record the chunk will write: as its event `before` shows it, with the fingerprint it had when read. */
interface ReadRecord {
  record: Record<string, unknown>
  fingerprint: string
}
const readRecords = (def: PreparedResource, found: Found, key: string): ReadRecord[] =>
  rowsOf<Row>(found, key).map(({ fingerprint, ...row }) => ({
    record: toRecord(def, row as Row) as unknown as Record<string, unknown>,
    fingerprint: fingerprint as string,
  }))

/** How many events of each of these records still carry content. */
const unscrubbed = (qc: QueryContext, resourceIds: readonly string[]) =>
  qc.db
    .selectFrom('events')
    .select(['events.resource_id', sql<number>`count(*)`.as('n')])
    .where('events.scrubbed_at', 'is', null)
    .where(memberOf(qc, 'events', 'resource_id', resourceIds))
    .groupBy('events.resource_id')

// ---- what a chunk writes ------------------------------------------------------------------------------

interface Chunk {
  /** The ids to delete, by table. A `files`, `message`, `thread` or `interaction` id is also the resource id whose events are scrubbed. */
  messages: string[]
  threads: string[]
  interactions: string[]
  files: string[]
  attachments: string[]
  participants: string[]
  messageSources: string[]
  threadSources: string[]
  /** The threads of `threads` whose removal rests on their sources (the threads phase), for the P1 guard. */
  threadsBySource: string[]
  /** Records to detach from removed anchors and links to soft-delete, as read before the unit. */
  requests: ReadRecord[]
  links: ReadRecord[]
  /** R2: the removed messages' body prefixes and the removed files' blob keys, each with its file's SHA. */
  prefixes: string[]
  blobs: { key: string; sha256: string }[]
  eventCounts: readonly { resource_id: string; n: number }[]
  tally: Partial<Tally>
}

const emptyChunk = (): Chunk => ({
  messages: [],
  threads: [],
  interactions: [],
  files: [],
  attachments: [],
  participants: [],
  messageSources: [],
  threadSources: [],
  threadsBySource: [],
  requests: [],
  links: [],
  prefixes: [],
  blobs: [],
  eventCounts: [],
  tally: {},
})

/**
 * [[CHN864]] P1, P2 (859.20, 859.22): what the chunk's reads must still be true of at commit, one assertion each, before the unit writes anything.
 * Everything else a concurrent write could break hits a foreign key.
 */
function guards(
  qc: QueryContext,
  purgeId: string,
  c: Chunk,
  records: readonly string[],
  eventsToScrub: number,
): Step[] {
  const set = (ids: readonly string[]) =>
    jsonRows(
      qc,
      'w',
      { id: 'uuid' },
      ids.map((id) => ({ id })),
    )
  // P1: each record removed on its sources still has at least one of the mailbox and none outside it. No source at all is not "all mailbox".
  const messageSources = () =>
    qc.db
      .selectFrom('message_sources')
      .select('message_sources.id')
      .where(sql<SqlBool>`"message_sources"."message_id" = "w"."id"`)
  const messagesOffEvidence = qc.db
    .selectFrom(set(c.messages))
    .select(sql.ref<string>('w.id').as('id'))
    .where((eb) =>
      eb.or([
        eb.not(eb.exists(messageSources().where('message_sources.connection_id', 'in', mailbox(qc, purgeId)))),
        eb.exists(
          messageSources().where((s) =>
            s.or([
              s('message_sources.connection_id', 'is', null),
              s('message_sources.connection_id', 'not in', mailbox(qc, purgeId)),
            ]),
          ),
        ),
      ]),
    )
  const threadSources = () =>
    qc.db
      .selectFrom('thread_sources')
      .select('thread_sources.id')
      .where(sql<SqlBool>`"thread_sources"."thread_id" = "w"."id"`)
  const threadsOffEvidence = qc.db
    .selectFrom(set(c.threadsBySource))
    .select(sql.ref<string>('w.id').as('id'))
    .where((eb) =>
      eb.or([
        eb.not(eb.exists(threadSources().where('thread_sources.connection_id', 'in', mailbox(qc, purgeId)))),
        eb.exists(
          threadSources().where((s) =>
            s.or([
              s('thread_sources.connection_id', 'is', null),
              s('thread_sources.connection_id', 'not in', mailbox(qc, purgeId)),
            ]),
          ),
        ),
      ]),
    )
  const links = linksOn(qc, { threads: [...c.threads], interactions: [...c.interactions], files: [...c.files] }).where(
    sql<SqlBool>`not (${memberOf(
      qc,
      'associations',
      'id',
      c.links.map((l) => l.record.id as string),
    )})`,
  )
  const asRead = (alias: string, rows: readonly ReadRecord[]) =>
    jsonRows(
      qc,
      alias,
      { id: 'uuid', fingerprint: 'text' },
      rows.map((r) => ({ id: r.record.id, fingerprint: r.fingerprint })),
    )
  const scrubbable = qc.db
    .selectFrom('events')
    .select(sql<number>`count(*)`.as('n'))
    .where('events.scrubbed_at', 'is', null)
    .where(memberOf(qc, 'events', 'resource_id', records))
  const live = qc.db
    .selectFrom('connections')
    .select('connections.id')
    .where('connections.deleted_at', 'is', null)
    .where('connections.id', 'in', mailbox(qc, purgeId))
  return [
    assertStep(qc, sql<SqlBool>`not exists ${messagesOffEvidence}`),
    assertStep(qc, sql<SqlBool>`not exists ${threadsOffEvidence}`),
    // (a) no live association names a removed record other than the ones this unit soft-deletes, and each of those is still live and as read
    // (864.26), so none is stamped a second time and `association.deleted` carries a true `before`.
    assertStep(qc, sql<SqlBool>`not exists ${links}`),
    assertStep(
      qc,
      sql<SqlBool>`not exists (select 1 from ${asRead('l', c.links)} where not exists (
        select 1 from "associations" where "associations"."id" = "l"."id" and "associations"."deleted_at" is null and ${fingerprintOf(associations)} = "l"."fingerprint"))`,
    ),
    // (b) every request it detaches is as read, so `action_request.updated` carries a true `before`.
    assertStep(
      qc,
      sql<SqlBool>`not exists (select 1 from ${asRead('q', c.requests)} where not exists (
        select 1 from "action_requests" where "action_requests"."id" = "q"."id" and ${fingerprintOf(actionRequests)} = "q"."fingerprint"))`,
    ),
    // (c) no event of a removed record appeared: the scrub and its tally cover what was read.
    assertStep(qc, sql<SqlBool>`${scrubbable} = ${eventsToScrub}`),
    // (d) no connection of the account came back to life.
    assertStep(qc, sql<SqlBool>`not exists ${live}`),
  ]
}

/**
 * `progress` is read, added to and written back, so the unit also asserts that it still holds what was read: it only grows, which capture relies on
 * (CHN864 P5).
 */
const progressUnchanged = (qc: QueryContext, purgeId: string, read: string) =>
  assertStep(
    qc,
    sql<SqlBool>`exists ${qc.db
      .selectFrom('connection_purges')
      .select('connection_purges.id')
      .where('connection_purges.id', '=', purgeId)
      .where('connection_purges.progress', '=', read)}`,
  )

/** The one unit of a chunk. The delete order is the foreign keys': what points at a row goes before it. */
function chunkUnit(qc: QueryContext, env: InternalEnv, purgeId: string, purge: Row, c: Chunk) {
  const at = env.now.toISOString()
  const actorId = purge.created_by as string
  const records = [...c.messages, ...c.threads, ...c.interactions, ...c.files]
  const staged = unique([...records, ...c.attachments, ...c.participants, ...c.messageSources, ...c.threadSources])
  const removedRecords = new Set(records)

  const tally: Partial<Tally> = {
    ...c.tally,
    threads_removed: c.threads.length,
    events_scrubbed: c.eventCounts
      .filter((r) => removedRecords.has(r.resource_id))
      .reduce((n, r) => n + Number(r.n), 0),
    links_removed: c.links.length,
  }
  const before = JSON.parse(purge.progress as string) as Record<string, number>
  // `...before` keeps what the objects phase counted.
  const progress = { ...before, ...Object.fromEntries(TALLIES.map((k) => [k, (before[k] ?? 0) + (tally[k] ?? 0)])) }
  const set = (ids: readonly string[]) =>
    jsonRows(
      qc,
      'r',
      { id: 'uuid' },
      ids.map((id) => ({ id })),
    )
  const requestEvents = c.requests.map(({ record: r }) => ({
    eventId: env.newId(),
    resourceId: r.id as string,
    before: r,
  }))
  const requestIds = c.requests.map((r) => r.record.id as string)
  const linkEvents = c.links.map(({ record: r }) => ({ eventId: env.newId(), resourceId: r.id as string, before: r }))
  const linkIds = c.links.map((l) => l.record.id as string)
  const threadAnchor = memberOf(qc, 'action_requests', 'thread_id', c.threads)
  const interactionAnchor = memberOf(qc, 'action_requests', 'interaction_id', c.interactions)
  const recordKeys = (keys: readonly { key: string; sha256?: string }[], kind: 'message_prefix' | 'blob') => {
    let q = qc.db
      .selectFrom(jsonRows(qc, 'k', { key: 'text', sha256: 'text' }, [...keys]))
      .select([bind(qc, 'uuid', purgeId).as('purge_id'), sql.ref<string>('k.key').as('key'), sql.lit(kind).as('kind')])
      .where(sql<SqlBool>`true`)
    // P3: a blob only when no remaining `files` row uses it. This runs after the chunk's deletes, so a row removed here is gone. The removed
    // file's SHA leads to the rows through `idx_files_sha256` (CHN864 P6: one `storage_key` is only ever used by rows of one `sha256`).
    if (kind === 'blob')
      q = q.where(
        sql<SqlBool>`not exists (select 1 from "files" where "files"."sha256" = "k"."sha256" and "files"."storage_key" = "k"."key")`,
      )
    return qc.db
      .insertInto('connection_purge_objects')
      .columns(['purge_id', 'key', 'kind'])
      .expression(q)
      .onConflict((oc) => oc.columns(['purge_id', 'key']).doNothing())
  }

  const steps: Step[] = [
    ...guards(qc, purgeId, c, records, tally.events_scrubbed!),
    progressUnchanged(qc, purgeId, purge.progress as string),
    step(
      qc.db
        .insertInto('purge_staged')
        .columns(['id'])
        .expression(qc.db.selectFrom(set(staged)).select(sql.ref<string>('r.id').as('id'))),
    ),
    // D8: only the anchor columns change; arguments, evidence and executions are not touched. Before the rows they name go.
    step(
      qc.db
        .updateTable('action_requests')
        .set({
          thread_id: sql<string | null>`case when ${threadAnchor} then null else "action_requests"."thread_id" end`,
          interaction_id: sql<
            string | null
          >`case when ${interactionAnchor} then null else "action_requests"."interaction_id" end`,
          updated_at: at,
        })
        .where(memberOf(qc, 'action_requests', 'id', requestIds)),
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
    // D9.
    step(
      qc.db
        .updateTable('associations')
        .set({ deleted_at: at, updated_at: at })
        .where(memberOf(qc, 'associations', 'id', linkIds)),
    ),
    step(
      eventSetStatement(qc, {
        at,
        actorId,
        type: 'association.deleted',
        resourceType: 'association',
        after: null,
        rows: linkEvents,
      }),
    ),
    // D7.
    step(
      qc.db
        .deleteFrom('interaction_participants')
        .where(memberOf(qc, 'interaction_participants', 'id', c.participants)),
    ),
    step(qc.db.deleteFrom('interactions').where(memberOf(qc, 'interactions', 'id', c.interactions))),
    step(qc.db.deleteFrom('message_attachments').where(memberOf(qc, 'message_attachments', 'id', c.attachments))),
    step(qc.db.deleteFrom('files').where(memberOf(qc, 'files', 'id', c.files))),
    step(qc.db.deleteFrom('message_sources').where(memberOf(qc, 'message_sources', 'id', c.messageSources))),
    step(qc.db.deleteFrom('thread_sources').where(memberOf(qc, 'thread_sources', 'id', c.threadSources))),
    step(qc.db.deleteFrom('messages').where(memberOf(qc, 'messages', 'id', c.messages))),
    step(qc.db.deleteFrom('threads').where(memberOf(qc, 'threads', 'id', c.threads))),
    // D12: the content of every event of a removed record, whatever its type.
    step(
      qc.db
        .updateTable('events')
        .set({ before: null, after: null, scrubbed_at: at })
        .where('events.scrubbed_at', 'is', null)
        .where(memberOf(qc, 'events', 'resource_id', records)),
    ),
    // D16's recording half.
    step(
      recordKeys(
        c.prefixes.map((key) => ({ key })),
        'message_prefix',
      ),
    ),
    step(recordKeys(c.blobs, 'blob')),
    // P1: `progress` is the only column of the record the engine writes.
    step(
      qc.db
        .updateTable('connection_purges')
        .set({ progress: JSON.stringify(progress) })
        .where('connection_purges.id', '=', purgeId),
    ),
    step(qc.db.deleteFrom('purge_staged').where(memberOf(qc, 'purge_staged', 'id', staged))),
    assertStep(qc, sql<SqlBool>`not exists (select 1 from "purge_staged")`),
  ]
  const receipts = (type: string, resourceType: string, rows: typeof requestEvents): EventReceipt[] =>
    rows.map((r) => ({ id: r.eventId, type, resourceType, resourceId: r.resourceId }))
  return unit({
    steps,
    events: [
      ...receipts('action_request.updated', 'action_request', requestEvents),
      ...receipts('association.deleted', 'association', linkEvents),
    ],
    decode: () => undefined,
  })
}

// ---- the two kinds of chunk ---------------------------------------------------------------------------

/** D7 for messages: remove those whose every source is the mailbox's, detach the others from it. */
function messageChunk(env: InternalEnv, purgeId: string, candidates: readonly string[]): PreparedOperation<void> {
  return defineOperation<void>({
    name: 'purge.messages',
    mutates: true,
    reads: (qc) => {
      const messages = qc.db.selectFrom('messages').where(memberOf(qc, 'messages', 'id', candidates))
      const threadIds = messages.select('messages.thread_id')
      const attachments = qc.db
        .selectFrom('message_attachments')
        .where(memberOf(qc, 'message_attachments', 'message_id', candidates))
      const fileIds = attachments.select('message_attachments.file_id')
      const interactions = qc.db
        .selectFrom('interactions')
        .where(memberOf(qc, 'interactions', 'message_id', candidates))
      return {
        purge: readMaybe(purgeRow(qc, purgeId)),
        mailbox: readAll(mailbox(qc, purgeId)),
        messages: readAll(messages.select(['messages.id', 'messages.thread_id', 'messages.content_key'])),
        sources: readAll(
          qc.db
            .selectFrom('message_sources')
            .select(['id', 'message_id', 'connection_id', 'form_id'])
            .where(memberOf(qc, 'message_sources', 'message_id', candidates)),
        ),
        attachments: readAll(attachments.select(['message_attachments.id', 'message_attachments.message_id'])),
        files: readAll(
          qc.db
            .selectFrom('files')
            .innerJoin('message_attachments', 'message_attachments.file_id', 'files.id')
            .select(['files.id', 'files.storage_key', 'files.sha256', 'message_attachments.message_id'])
            .where(memberOf(qc, 'message_attachments', 'message_id', candidates)),
        ),
        interactions: readAll(interactions.select(['interactions.id', 'interactions.message_id'])),
        participants: readAll(
          qc.db
            .selectFrom('interaction_participants')
            .select(['id', 'interaction_id'])
            .where('interaction_id', 'in', interactions.select('interactions.id')),
        ),
        // The candidates' threads: their sources, whether they hold a message outside this chunk, and whether any message of theirs will survive.
        threadSources: readAll(
          qc.db
            .selectFrom('thread_sources')
            .select(['id', 'thread_id', 'connection_id', 'form_id'])
            .where('thread_id', 'in', threadIds),
        ),
        elsewhere: readAll(
          qc.db
            .selectFrom('messages')
            .select('messages.thread_id')
            .distinct()
            .where('messages.thread_id', 'in', threadIds)
            .where(sql<SqlBool>`not (${memberOf(qc, 'messages', 'id', candidates)})`),
        ),
        surviving: readAll(
          qc.db
            .selectFrom('messages')
            .select('messages.thread_id')
            .distinct()
            .where('messages.thread_id', 'in', threadIds)
            .where((eb) => {
              const own = eb
                .selectFrom('message_sources')
                .select('message_sources.id')
                .whereRef('message_sources.message_id', '=', 'messages.id')
              return eb.or([
                eb.not(eb.exists(own)),
                eb.exists(
                  own.where((s) =>
                    s.or([
                      s('message_sources.connection_id', 'is', null),
                      s('message_sources.connection_id', 'not in', mailbox(qc, purgeId)),
                    ]),
                  ),
                ),
              ])
            }),
        ),
        requests: readAll(
          qc.db
            .selectFrom('action_requests')
            .select(fingerprinted(actionRequests, qc))
            .where((eb) =>
              eb.or([
                eb('action_requests.thread_id', 'in', threadIds),
                eb('action_requests.interaction_id', 'in', interactions.select('interactions.id')),
              ]),
            )
            .orderBy('action_requests.id'),
        ),
        links: readAll(
          qc.db
            .selectFrom('associations')
            .select(fingerprinted(associations, qc))
            .where('associations.deleted_at', 'is', null)
            .where((eb) =>
              eb.or(
                (
                  [
                    ['threads', threadIds],
                    ['interactions', interactions.select('interactions.id')],
                    ['files', fileIds],
                  ] as const
                ).flatMap(([type, ids]) => [
                  eb.and([eb('associations.a_type', '=', type), eb('associations.a_id', 'in', ids)]),
                  eb.and([eb('associations.b_type', '=', type), eb('associations.b_id', 'in', ids)]),
                ]),
              ),
            )
            .orderBy('associations.id'),
        ),
        messageEvents: readAll(unscrubbed(qc, candidates)),
        threadEvents: readAll(
          qc.db
            .selectFrom('events')
            .select(['events.resource_id', sql<number>`count(*)`.as('n')])
            .where('events.scrubbed_at', 'is', null)
            .where('events.resource_id', 'in', threadIds)
            .groupBy('events.resource_id'),
        ),
        interactionEvents: readAll(
          qc.db
            .selectFrom('events')
            .select(['events.resource_id', sql<number>`count(*)`.as('n')])
            .where('events.scrubbed_at', 'is', null)
            .where('events.resource_id', 'in', interactions.select('interactions.id'))
            .groupBy('events.resource_id'),
        ),
        fileEvents: readAll(
          qc.db
            .selectFrom('events')
            .select(['events.resource_id', sql<number>`count(*)`.as('n')])
            .where('events.scrubbed_at', 'is', null)
            .where('events.resource_id', 'in', fileIds)
            .groupBy('events.resource_id'),
        ),
      }
    },
    build: (found, qc) => {
      const mine = ofMailbox(new Set(idsOf(rowsOf(found, 'mailbox'))))
      const sources = rowsOf<SourceRow & { message_id: string }>(found, 'sources')
      const messages = rowsOf<{ id: string; thread_id: string; content_key: string | null }>(found, 'messages')
      // D7, CHN864 P1: removed only on positive evidence, at least one source of the mailbox and none outside it. A form's or another account's
      // source keeps the message, and so does having no source at all.
      const sourcesOf = (id: string) => sources.filter((s) => s.message_id === id)
      const removed = new Set(idsOf(messages).filter((id) => sourcesOf(id).length > 0 && sourcesOf(id).every(mine)))
      const detached = idsOf(messages).filter((id) => !removed.has(id) && sourcesOf(id).some(mine))
      const removedMessages = messages.filter((m) => removed.has(m.id))
      const files = rowsOf<{ id: string; storage_key: string; sha256: string; message_id: string }>(
        found,
        'files',
      ).filter((f) => removed.has(f.message_id))
      const interactions = rowsOf<{ id: string; message_id: string }>(found, 'interactions').filter((i) =>
        removed.has(i.message_id),
      )
      const interactionIds = new Set(idsOf(interactions))
      const threadSources = rowsOf<SourceRow & { thread_id: string }>(found, 'threadSources')
      const column = (key: string) => new Set(rowsOf<{ thread_id: string }>(found, key).map((r) => r.thread_id))
      const elsewhere = column('elsewhere')
      const surviving = column('surviving')
      // A thread no source names and whose last messages go here could never be selected by the threads phase, so it goes now.
      const detachedThreads = new Set(messages.filter((m) => !removed.has(m.id)).map((m) => m.thread_id))
      const orphans = unique(removedMessages.map((m) => m.thread_id)).filter(
        (t) => !threadSources.some((s) => s.thread_id === t) && !elsewhere.has(t) && !detachedThreads.has(t),
      )
      const orphaned = new Set(orphans)
      // A thread the threads phase will remove: nothing that survives, and no source outside the mailbox.
      const doomed = (t: string) => !surviving.has(t) && threadSources.filter((s) => s.thread_id === t).every(mine)

      const requests = readRecords(actionRequests, found, 'requests').filter(
        ({ record: r }) => interactionIds.has(r.interaction_id as string) || orphaned.has(r.thread_id as string),
      )
      const links = readRecords(associations, found, 'links').filter(({ record: l }) =>
        (
          [
            [l.a_type, l.a_id],
            [l.b_type, l.b_id],
          ] as [string, string][]
        ).some(
          ([type, id]) =>
            (type === 'threads' && orphaned.has(id)) ||
            (type === 'interactions' && interactionIds.has(id)) ||
            (type === 'files' && files.some((f) => f.id === id)),
        ),
      )
      // Counted once per request: a request whose thread goes later is counted by the chunk that takes the thread.
      const counted = requests.filter(
        ({ record: r }) =>
          r.thread_id === null || orphaned.has(r.thread_id as string) || !doomed(r.thread_id as string),
      )

      return chunkUnit(qc, env, purgeId, found.maybe('purge')!, {
        ...emptyChunk(),
        messages: idsOf(removedMessages),
        threads: orphans,
        interactions: [...interactionIds],
        files: idsOf(files),
        attachments: idsOf(
          rowsOf<{ id: string; message_id: string }>(found, 'attachments').filter((a) => removed.has(a.message_id)),
        ),
        participants: idsOf(
          rowsOf<{ id: string; interaction_id: string }>(found, 'participants').filter((p) =>
            interactionIds.has(p.interaction_id),
          ),
        ),
        // A removed message's sources are all the mailbox's; a kept one loses only those. A source of anyone else is never named here, so if the
        // removal were wrong its foreign key would refuse the message's delete and the whole chunk.
        messageSources: idsOf(sources.filter(mine)),
        requests,
        links,
        prefixes: removedMessages.flatMap((m) => (m.content_key === null ? [] : [m.content_key])),
        blobs: files.map((f) => ({ key: f.storage_key, sha256: f.sha256 })),
        eventCounts: ['messageEvents', 'threadEvents', 'interactionEvents', 'fileEvents'].flatMap((k) =>
          rowsOf<{ resource_id: string; n: number }>(found, k),
        ),
        tally: {
          messages_removed: removed.size,
          messages_detached: detached.length,
          interactions_removed: interactions.length,
          files_removed: files.length,
          requests_detached: counted.length,
        },
      })
    },
  })
}

/** D7 for threads, once no message of the mailbox is left: remove those with no message and no outside source, detach the others from it. */
function threadChunk(env: InternalEnv, purgeId: string, candidates: readonly string[]): PreparedOperation<void> {
  return defineOperation<void>({
    name: 'purge.threads',
    mutates: true,
    reads: (qc) => ({
      purge: readMaybe(purgeRow(qc, purgeId)),
      mailbox: readAll(mailbox(qc, purgeId)),
      threadSources: readAll(
        qc.db
          .selectFrom('thread_sources')
          .select(['id', 'thread_id', 'connection_id', 'form_id'])
          .where(memberOf(qc, 'thread_sources', 'thread_id', candidates)),
      ),
      kept: readAll(
        qc.db
          .selectFrom('messages')
          .select('messages.thread_id')
          .distinct()
          .where(memberOf(qc, 'messages', 'thread_id', candidates)),
      ),
      requests: readAll(requestsOn(qc, candidates, [])),
      links: readAll(linksOn(qc, { threads: [...candidates], interactions: [], files: [] })),
      threadEvents: readAll(unscrubbed(qc, candidates)),
    }),
    build: (found, qc) => {
      const mine = ofMailbox(new Set(idsOf(rowsOf(found, 'mailbox'))))
      const sources = rowsOf<SourceRow & { thread_id: string }>(found, 'threadSources')
      const kept = new Set(rowsOf<{ thread_id: string }>(found, 'kept').map((r) => r.thread_id))
      const sourcesOf = (t: string) => sources.filter((s) => s.thread_id === t)
      // CHN864 P1: at least one source of the mailbox and none outside it, as for a message.
      const removed = new Set(
        candidates.filter((t) => !kept.has(t) && sourcesOf(t).length > 0 && sourcesOf(t).every(mine)),
      )
      const requests = readRecords(actionRequests, found, 'requests').filter(({ record: r }) =>
        removed.has(r.thread_id as string),
      )
      const links = readRecords(associations, found, 'links').filter(
        ({ record: l }) =>
          (l.a_type === 'threads' && removed.has(l.a_id as string)) ||
          (l.b_type === 'threads' && removed.has(l.b_id as string)),
      )
      return chunkUnit(qc, env, purgeId, found.maybe('purge')!, {
        ...emptyChunk(),
        threads: [...removed],
        threadsBySource: [...removed],
        threadSources: idsOf(sources.filter(mine)),
        requests,
        links,
        eventCounts: rowsOf<{ resource_id: string; n: number }>(found, 'threadEvents'),
        tally: { requests_detached: requests.length },
      })
    },
  })
}

// ---- the engine ---------------------------------------------------------------------------------------

/** What is left to do: P2, selection starts from the mailbox's source rows. Refuses (P1) from the same read. */
function next(purgeId: string, size: number): PreparedOperation<{ phase: PurgePhase; ids: string[] }> {
  return defineOperation<{ phase: PurgePhase; ids: string[] }>({
    name: 'purge.next',
    mutates: false,
    reads: (qc) => ({
      purge: readMaybe(purgeRow(qc, purgeId)),
      live: readAll(
        qc.db
          .selectFrom('connections')
          .select('connections.id')
          .where('connections.deleted_at', 'is', null)
          .where('connections.id', 'in', mailbox(qc, purgeId)),
      ),
      messages: readAll(
        qc.db
          .selectFrom('message_sources')
          .select('message_sources.message_id as id')
          .where('message_sources.connection_id', 'in', mailbox(qc, purgeId))
          .limit(size),
      ),
      threads: readAll(
        qc.db
          .selectFrom('thread_sources')
          .select('thread_sources.thread_id as id')
          .where('thread_sources.connection_id', 'in', mailbox(qc, purgeId))
          .limit(size),
      ),
    }),
    build: (found) => {
      const purge = found.maybe('purge')
      if (!purge) throw new PurgeRefused('not_found')
      const answer = (phase: PurgePhase, ids: string[] = []) =>
        unit({ steps: [], events: [], decode: () => ({ phase, ids }) })
      // A finished purge is never run again: the account may have been reconnected since, and that mail is not this purge's (D21).
      if (purge.status === 'done') return answer('rows_done')
      if (found.all('live').length > 0) throw new PurgeRefused('connection_live')
      const messages = unique(idsOf(rowsOf(found, 'messages')))
      if (messages.length > 0) return answer('messages', messages)
      const threads = unique(idsOf(rowsOf(found, 'threads')))
      return threads.length > 0 ? answer('threads', threads) : answer('rows_done')
    },
  })
}

/**
 * Runs the rows of purge `purgeId`, a chunk at a time, until none is left or `maxChunks` have run. It writes only `progress` on the record: its
 * status, counts, `finished_at`, events and lease are the caller's (#860). Events of surviving records are attributed to who asked for the purge.
 */
export async function runPurge(
  binding: D1Binding,
  purgeId: string,
  options: PurgeOptions = {},
): Promise<{ phase: PurgePhase }> {
  const identity = { kind: 'internal', organizationId: binding.organizationId } as const
  const size = options.chunkSize ?? PURGE_CHUNK_SIZE
  for (let chunks = 0; ; chunks++) {
    const { phase, ids } = (await execute(binding, identity, next(purgeId, size))).value
    if (phase === 'rows_done' || chunks === options.maxChunks) return { phase }
    const chunk = phase === 'messages' ? messageChunk : threadChunk
    await execute(binding, identity, chunk(internalEnv(options), purgeId, ids))
  }
}

// ---- the objects phase ([[CHN857]] D16, CHN864) -----------------------------------------------------------

interface PendingKey {
  key: string
  kind: 'message_prefix' | 'blob'
}

/** The purge's keys still to delete, at most `limit`. A finished purge answers none: it is never run again. */
function pendingKeys(purgeId: string, limit: number): PreparedOperation<PendingKey[]> {
  return defineOperation<PendingKey[]>({
    name: 'purge.pending_objects',
    mutates: false,
    reads: (qc) => ({
      keys: readAll(
        qc.db
          .selectFrom('connection_purge_objects')
          .innerJoin('connection_purges', 'connection_purges.id', 'connection_purge_objects.purge_id')
          .select(['connection_purge_objects.key', 'connection_purge_objects.kind'])
          .where('connection_purge_objects.purge_id', '=', purgeId)
          .where('connection_purges.status', '<>', 'done')
          .orderBy('connection_purge_objects.key')
          .limit(limit),
      ),
    }),
    build: (found) => unit({ steps: [], events: [], decode: () => rowsOf<PendingKey>(found, 'keys') }),
  })
}

/** R2 has confirmed: the row goes and its objects are counted, in one unit, and only if the row is still there to count. */
function forgetKey(purgeId: string, key: string, deleted: number): PreparedOperation<void> {
  return defineOperation<void>({
    name: 'purge.forget_object',
    mutates: true,
    reads: (qc) => ({ purge: readMaybe(purgeRow(qc, purgeId)) }),
    build: (found, qc) => {
      const read = found.maybe('purge')!.progress as string
      const progress = JSON.parse(read) as Record<string, number>
      progress.objects_deleted = (progress.objects_deleted ?? 0) + deleted
      return unit({
        steps: [
          progressUnchanged(qc, purgeId, read),
          ...exactly(
            qc,
            step(
              qc.db
                .deleteFrom('connection_purge_objects')
                .where('connection_purge_objects.purge_id', '=', purgeId)
                .where('connection_purge_objects.key', '=', key),
            ),
            1,
          ),
          step(
            qc.db
              .updateTable('connection_purges')
              .set({ progress: JSON.stringify(progress) })
              .where('connection_purges.id', '=', purgeId),
          ),
        ],
        events: [],
        decode: () => undefined,
      })
    },
  })
}

/**
 * Deletes the objects of purge `purgeId`, at most `maxKeys` recorded keys a call: a `message_prefix` is every object listed under `<key>/`, a `blob`
 * the one object of that `files.storage_key`. A row goes only after R2's delete resolved; a failure is thrown with its row left, for the next call.
 * While rows of the mailbox are left it deletes nothing and answers their phase; `done` means no key of the purge is left.
 */
export async function runPurgeObjects(
  binding: D1Binding,
  purgeId: string,
  objects: ObjectStore,
  options: { maxKeys?: number } = {},
): Promise<{ phase: 'messages' | 'threads' | 'objects' | 'done' }> {
  const identity = { kind: 'internal', organizationId: binding.organizationId } as const
  // The same refusals as the rows: unknown purge, or a live connection of the account.
  const { phase } = (await execute(binding, identity, next(purgeId, 1))).value
  if (phase !== 'rows_done') return { phase }
  const keys = (await execute(binding, identity, pendingKeys(purgeId, options.maxKeys ?? PURGE_OBJECT_KEYS))).value
  for (const { key, kind } of keys) {
    // The slash keeps a listing inside this message's prefix.
    const found = kind === 'blob' ? [fileBlobKey(key)] : await objects.list(`${key}/`)
    for (let at = 0; at < found.length; at += DELETE_KEYS) await objects.delete(found.slice(at, at + DELETE_KEYS))
    await execute(binding, identity, forgetKey(purgeId, key, found.length))
  }
  const left = (await execute(binding, identity, pendingKeys(purgeId, 1))).value
  return { phase: left.length > 0 ? 'objects' : 'done' }
}
