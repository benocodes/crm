// [[CHN857]] D7, D8, D12, D16: the statements that take captured rows away, shared by the purge engine and the erasure engine ([[CORE878]]).
// They stage nothing and scrub nothing: `purge_staged`, `events` and the object tables are written by each engine itself, which is what
// `@vibase/storage`'s `purge-writers.test.ts` pins. Each engine brings its own guards.
import { sql } from 'kysely'
import {
  bind,
  jsonRows,
  memberOf,
  recordColumns,
  step,
  type ColumnKind,
  type EventReceipt,
  type Found,
  type QueryContext,
  type Read,
  type Row,
  type Step,
} from '@vibase/storage'
import { actionRequests } from '../action-requests/definition.js'
import { fileBlobKey } from '../messaging/r2-keys.js'
import type { ObjectStore } from '../objects/store.js'
import { eventSetStatement } from '../outbox.js'
import { afterOf, columnsOf, toRecord } from '../storage/crud.js'
import { columnKindsOf, type PreparedResource } from '../storage/definition.js'

const recordsOf = (def: PreparedResource, qc: QueryContext) =>
  recordColumns(qc, def.table, columnsOf(def), '', columnKindsOf(def) as Record<string, ColumnKind>)

/** The requests anchored to one of these threads or interactions, as their event `before` shows them. */
export const requestsOn = (
  qc: QueryContext,
  threadIds: readonly string[],
  interactionIds: readonly string[],
): Read['query'] =>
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

/**
 * One text of every column a record's event `before` shows, for the guard that it is unchanged. Two arrays joined, because D1 limits a function to
 * 32 arguments.
 */
export const fingerprintOf = (def: PreparedResource) => {
  const columns = columnsOf(def).map((c) => sql.ref(`${def.table}.${c}`))
  const half = Math.ceil(columns.length / 2)
  return sql<string>`json_array(${sql.join(columns.slice(0, half))}) || json_array(${sql.join(columns.slice(half))})`
}
export const fingerprinted = (def: PreparedResource, qc: QueryContext) => [
  ...recordsOf(def, qc),
  fingerprintOf(def).as('fingerprint'),
]

/** A record the chunk will write: as its event `before` shows it, with the fingerprint it had when read. */
export interface ReadRecord {
  record: Record<string, unknown>
  fingerprint: string
}
export const readRecords = (def: PreparedResource, found: Found, key: string): ReadRecord[] =>
  (found.all(key) as unknown as Row[]).map(({ fingerprint, ...row }) => ({
    record: toRecord(def, row as Row) as unknown as Record<string, unknown>,
    fingerprint: fingerprint as string,
  }))

/** How many events of each of these records still carry content. */
export const unscrubbed = (qc: QueryContext, resourceIds: readonly string[]) =>
  qc.db
    .selectFrom('events')
    .select(['events.resource_id', sql<number>`count(*)`.as('n')])
    .where('events.scrubbed_at', 'is', null)
    .where(memberOf(qc, 'events', 'resource_id', resourceIds))
    .groupBy('events.resource_id')

/**
 * [[CHN857]] D8: nulls the anchors that name a removed thread or interaction, on the requests as read, with one `action_request.updated` each. Only the
 * anchor columns change; it goes before the rows they name.
 */
export function detachRequests(
  qc: QueryContext,
  e: {
    at: string
    actorId: string
    newId: () => string
    requests: readonly ReadRecord[]
    threads: readonly string[]
    interactions: readonly string[]
  },
): { steps: Step[]; events: EventReceipt[] } {
  const events = e.requests.map(({ record: r }) => ({ eventId: e.newId(), resourceId: r.id as string, before: r }))
  const threadAnchor = memberOf(qc, 'action_requests', 'thread_id', e.threads)
  const interactionAnchor = memberOf(qc, 'action_requests', 'interaction_id', e.interactions)
  return {
    steps: [
      step(
        qc.db
          .updateTable('action_requests')
          .set({
            thread_id: sql<string | null>`case when ${threadAnchor} then null else "action_requests"."thread_id" end`,
            interaction_id: sql<
              string | null
            >`case when ${interactionAnchor} then null else "action_requests"."interaction_id" end`,
            updated_at: e.at,
          })
          .where(
            memberOf(
              qc,
              'action_requests',
              'id',
              events.map((r) => r.resourceId),
            ),
          ),
      ),
      step(
        eventSetStatement(qc, {
          at: e.at,
          actorId: e.actorId,
          type: 'action_request.updated',
          resourceType: 'action_request',
          after: afterOf(actionRequests),
          rows: events,
        }),
      ),
    ],
    events: events.map((r) => ({
      id: r.eventId,
      type: 'action_request.updated',
      resourceType: 'action_request',
      resourceId: r.resourceId,
    })),
  }
}

/** The ids of the captured rows a chunk removes, by table. */
export interface CapturedRows {
  participants: readonly string[]
  interactions: readonly string[]
  attachments: readonly string[]
  files: readonly string[]
  messageSources: readonly string[]
  threadSources: readonly string[]
  messages: readonly string[]
  threads: readonly string[]
}

/** The deletes, in the foreign keys' order: what points at a row goes before it. Every id must be staged. */
export const removeCaptured = (qc: QueryContext, c: CapturedRows): Step[] => [
  step(
    qc.db.deleteFrom('interaction_participants').where(memberOf(qc, 'interaction_participants', 'id', c.participants)),
  ),
  step(qc.db.deleteFrom('interactions').where(memberOf(qc, 'interactions', 'id', c.interactions))),
  step(qc.db.deleteFrom('message_attachments').where(memberOf(qc, 'message_attachments', 'id', c.attachments))),
  step(qc.db.deleteFrom('files').where(memberOf(qc, 'files', 'id', c.files))),
  step(qc.db.deleteFrom('message_sources').where(memberOf(qc, 'message_sources', 'id', c.messageSources))),
  step(qc.db.deleteFrom('thread_sources').where(memberOf(qc, 'thread_sources', 'id', c.threadSources))),
  step(qc.db.deleteFrom('messages').where(memberOf(qc, 'messages', 'id', c.messages))),
  step(qc.db.deleteFrom('threads').where(memberOf(qc, 'threads', 'id', c.threads))),
]

/** [[CHN857]] D16: the R2 keys to record for one job, as rows of its objects table: the id column of the job, the key and its kind. */
export function objectKeys(
  qc: QueryContext,
  owner: 'purge_id' | 'erasure_id',
  ownerId: string,
  keys: readonly { key: string; sha256?: string }[],
  kind: 'message_prefix' | 'blob',
) {
  let q = qc.db
    .selectFrom(jsonRows(qc, 'k', { key: 'text', sha256: 'text' }, [...keys]))
    .select([bind(qc, 'uuid', ownerId).as(owner), sql.ref<string>('k.key').as('key'), sql.lit(kind).as('kind')])
    .where(sql<boolean>`true`)
  // P3: a blob only when no remaining `files` row uses it. This runs after the chunk's deletes, so a row removed here is gone. The removed
  // file's SHA leads to the rows through `idx_files_sha256` (CHN864 P6: one `storage_key` is only ever used by rows of one `sha256`).
  if (kind === 'blob')
    q = q.where(
      sql<boolean>`not exists (select 1 from "files" where "files"."sha256" = "k"."sha256" and "files"."storage_key" = "k"."key")`,
    )
  return q
}

/** R2 deletes at most 1000 keys a call. */
const DELETE_KEYS = 1000

/**
 * [[CORE928]] D8: the caller's answer, asked immediately before every `delete` call of an objects call, to whether it may still be sent. The engines
 * know nothing of leases or Workflows: the job runner reads its record and answers.
 */
export type DeleteCheck = () => Promise<boolean>

/** One recorded key of either job: the R2 keys it names are every object listed under `<key>/` (`message_prefix`) or the one blob (`blob`). */
export interface RecordedKey {
  key: string
  kind: 'message_prefix' | 'blob'
}

/**
 * [[CHN857]] D16, [[CORE928]] D7: deletes what the recorded keys of either job name, and answers how many objects that was. Every key is listed first (a
 * `blob` is its one derived key, no list), then the objects go in one R2 call per 1,000, `check` answered before each. It resolves only once R2
 * confirmed the last call, so the caller may then forget all the keys in one unit. A refused check ends the call with no further R2 request: `lost`.
 */
export async function deleteRecordedObjects(
  objects: ObjectStore,
  keys: readonly RecordedKey[],
  check: DeleteCheck,
): Promise<{ lost: false; deleted: number } | { lost: true }> {
  const found: string[] = []
  for (const { key, kind } of keys) {
    // The slash keeps a listing inside this message's prefix.
    if (kind === 'blob') found.push(fileBlobKey(key))
    else found.push(...(await objects.list(`${key}/`)))
  }
  for (let at = 0; at < found.length; at += DELETE_KEYS) {
    if (!(await check())) return { lost: true }
    await objects.delete(found.slice(at, at + DELETE_KEYS))
  }
  return { lost: false, deleted: found.length }
}
