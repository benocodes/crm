// [[CORE878]], [[CORE893]], [[CORE923]] ([[CORE875]] D4, D5, D16 as amended by 921.10): what the erasure engine reads to know what is left to do. Reads only; every write is `engine.ts`'s.
//
// The rules of chunk (2) are the classifier's own (`classify.ts`, P2): D4's required-reference closure, D5's one judgement over its uncut sets, with the
// team as it stood when the erasure was asked for (878.16). What the engine itself removed is read back from the live links whose record is gone, not
// remembered ([[CORE879]]: `progress` is bounded), so a record that pointed at something already gone is still judged as it was. The rules alone decide:
// nothing is kept or erased by id (921.10).
import { sql, type Expression, type SqlBool } from 'kysely'
import {
  defineOperation,
  memberOf,
  readAll,
  readMaybe,
  unit,
  type Found,
  type PreparedOperation,
  type QueryContext,
  type Read,
  type Row,
} from '@vibase/storage'
import { EXTENSIBLE_OBJECTS } from '../custom/extend.js'
import { KEY_SUFFIX } from '../custom/declaration.js'
import { contactReferencesOf } from '../identity/merge.js'
import type { AnyResource } from '../registry.js'
import { foreignKeysQuery } from '../schema/operations.js'
import type { ForeignKeyRow } from '../schema/build.js'
import { associations } from '../associations/definition.js'
import { fingerprinted } from '../connections/captured-removal.js'
import {
  candidateRecords,
  judgedTables,
  key,
  linksOfRecords,
  meetingsOnceNaming,
  recordTables,
  referenceValues,
  referringRecords,
  requiredRecords,
  requiredTables,
  rowsOf,
  unlessKeptRecords,
  type ErasureDefinitions,
  type LinkRow,
  type RecordRef,
  type RecordRow,
  type RecordTable,
  type Reference,
} from './classify.js'

/**
 * The most conversations, records, rows or kept interactions one chunk takes. Every set travels as ONE JSON parameter, which D1 limits to 2 MB.
 */
export const ERASURE_CHUNK_SIZE = 10
/**
 * 878.18: the messages of the threads one chunk of D16 (1) reads, as many as a purge chunk takes. Whole threads only, and at least one, so a longer
 * thread is a chunk of its own; one too large for a D1 unit fails whole.
 */
export const ERASURE_CHUNK_MESSAGES = 25
/**
 * [[CORE893]]: the rows that refer to the records one chunk of D16 (2) removes, whose references it sets to null in the same unit (P1). Whole records only,
 * and at least one, so a record referred to by more is a chunk of its own, as a long thread is.
 */
export const ERASURE_CHUNK_REFERRERS = 100

/** `erasures.progress` as stored is never longer than this, whatever the erasure's size ([[CORE879]]). */
export const ERASURE_PROGRESS_MAX_CHARS = 40_000

/**
 * What the engine has done that the rows no longer say. A fixed set of flags and two counts, so it stays under `ERASURE_PROGRESS_MAX_CHARS`.
 */
export interface Progress {
  /** From here D5 records are not judged again: what the engine writes next could make a kept one look unlinked. */
  records_done?: boolean
  /** Records that had a live link were removed: the links left naming them are still to soft-delete (`unlinked`). */
  links_pending?: boolean
  /** [[CHN864]] P5, [[CORE875]] D24: what the erasure adds to the purge mark; raised in the unit that records the keys. */
  messages_removed?: number
  files_removed?: number
}

export interface Erasure {
  id: string
  status: string
  progress: Progress
  /** `progress` as stored, for the unit's guard. */
  progressText: string
  identityIds: string[]
  contactIds: string[]
  createdBy: string
  foreignKeys: ForeignKeyRow[]
}

export const idsOf = (rows: readonly { id: string }[]) => rows.map((r) => r.id)
export const unique = <T>(values: readonly T[]) => [...new Set(values)]
const idOf = (record: string) => record.slice(record.indexOf(':') + 1)
/** What a conversation takes with it. D5 judges none of these. */
const CAPTURED = ['threads', 'interactions', 'files', 'calendar_events']
export const sortedRefs = (records: readonly RecordRef[]) =>
  [...records].sort((a, b) => (key(a.type, a.id) < key(b.type, b.id) ? -1 : 1))

/** The record and the live schema's foreign keys, or null when there is no such erasure. */
export function head(erasureId: string): PreparedOperation<Erasure | null> {
  return defineOperation<Erasure | null>({
    name: 'erasure.head',
    mutates: false,
    reads: (qc) => ({
      erasure: readMaybe(
        qc.db
          .selectFrom('erasures')
          .select(['status', 'progress', 'identity_ids', 'contact_ids', 'created_by', 'id'])
          .where('erasures.id', '=', erasureId),
      ),
      foreign_keys: readAll(foreignKeysQuery(qc.db)),
    }),
    build: (found) => {
      const row = found.maybe('erasure') as Row | null
      const erasure: Erasure | null = row && {
        id: erasureId,
        status: row.status as string,
        progress: JSON.parse(row.progress as string) as Progress,
        progressText: row.progress as string,
        identityIds: JSON.parse(row.identity_ids as string) as string[],
        contactIds: JSON.parse(row.contact_ids as string) as string[],
        createdBy: row.created_by as string,
        foreignKeys: rowsOf<ForeignKeyRow>(found, 'foreign_keys'),
      }
      return unit({ steps: [], events: [], decode: () => erasure })
    },
  })
}

// ---- what the row says, as SQL --------------------------------------------------------------------------

/** The person's identities: the row's `identity_ids`. */
const person = (erasureId: string) =>
  sql<string>`(select "value" from "erasures", json_each("erasures"."identity_ids") where "erasures"."id" = ${erasureId})`

/**
 * Whether the identity `d` is someone from outside: not the person, and not the team as it stood when the erasure was asked for (878.16). An identity
 * written at or after that instant counts as outside, so a later `own` only keeps more.
 */
const fromOutside = (erasureId: string) =>
  sql<SqlBool>`"d"."id" not in ${person(erasureId)}
      and ("d"."own" = 0 or "d"."updated_at" >= (select "created_at" from "erasures" where "erasures"."id" = ${erasureId}))`

/** Someone from outside takes part in an interaction `where` matches (over `i`, the interaction). */
const outsider = (erasureId: string, where: ReturnType<typeof sql>) =>
  sql<SqlBool>`exists (select 1 from "interactions" as "i"
    join "interaction_participants" as "p" on "p"."interaction_id" = "i"."id"
    join "identities" as "d" on "d"."id" = "p"."identity_id"
    where ${where} and ${fromOutside(erasureId)})`

/** The interactions naming one of the person's identities. */
const theirs = (qc: QueryContext, erasureId: string) =>
  qc.db
    .selectFrom('interaction_participants')
    .innerJoin('interactions', 'interactions.id', 'interaction_participants.interaction_id')
    .where(sql<SqlBool>`"interaction_participants"."identity_id" in ${person(erasureId)}`)

/** D5, rule (B): the threads the person takes part in, only with the team. Selection and judgement are this one query. */
export const conversations = (qc: QueryContext, erasureId: string) =>
  theirs(qc, erasureId)
    .select('interactions.thread_id as id')
    .distinct()
    .where('interactions.message_id', 'is not', null)
    .where(sql<SqlBool>`not ${outsider(erasureId, sql`"i"."thread_id" = "interactions"."thread_id"`)}`)

/** D5: the logged interactions only between the person and the team, told from captured ones as the classifier tells them (878.19), live or soft-deleted. */
export const loggedOnlyTheirs = (qc: QueryContext, erasureId: string) =>
  theirs(qc, erasureId)
    .select('interactions.id')
    .distinct()
    .where('interactions.message_id', 'is', null)
    .where(sql<SqlBool>`not ${outsider(erasureId, sql`"i"."id" = "interactions"."id"`)}`)

/**
 * D7: the interactions the erasure keeps that still name the person. A captured one, one of a message (878.19, as the classifier tells them apart), is
 * kept once the conversations are gone. A logged one is kept when it is with others; the rest are chunk (2)'s to remove.
 */
export const keptInteractions = (qc: QueryContext, erasureId: string) =>
  theirs(qc, erasureId)
    .select('interactions.id')
    .distinct()
    .where(
      sql<SqlBool>`("interactions"."message_id" is not null
        or ${outsider(erasureId, sql`"i"."id" = "interactions"."id"`)})`,
    )

/** [[CORE980]] D18: the meetings the person attends only with the team. Judgement of the calendar chunk. */
export const meetingsOnlyTheirs = (qc: QueryContext, erasureId: string) =>
  qc.db
    .selectFrom('calendar_event_attendees')
    .select('calendar_event_attendees.event_id as id')
    .distinct()
    .where(sql<SqlBool>`"calendar_event_attendees"."identity_id" in ${person(erasureId)}`)
    .where(
      sql<SqlBool>`not exists (select 1 from "calendar_event_attendees" as "a" join "identities" as "d" on "d"."id" = "a"."identity_id"
        where "a"."event_id" = "calendar_event_attendees"."event_id" and ${fromOutside(erasureId)})`,
    )

/** [[CORE980]] D18, D18a: every meeting that still names the person, by an attendee row or in an event not yet emptied. */
export const meetingsNaming = (qc: QueryContext, erasureId: string) =>
  qc.db
    .selectFrom('calendar_events')
    .select('calendar_events.id')
    .where((eb) =>
      eb.or([
        eb(
          'calendar_events.id',
          'in',
          eb
            .selectFrom('calendar_event_attendees')
            .select('calendar_event_attendees.event_id')
            .where(sql<SqlBool>`"calendar_event_attendees"."identity_id" in ${person(erasureId)}`),
        ),
        sql<SqlBool>`"calendar_events"."id" in ${meetingsOnceNaming(qc, person(erasureId))}`,
      ]),
    )

/** The messages of the thread `thread` names: what a chunk that takes or reads it holds (878.18). */
const messagesIn = (thread: string) =>
  sql<number>`(select count(*) from "messages" as "m" where "m"."thread_id" = ${sql.ref(thread)})`.as('size')

// ---- the tables ------------------------------------------------------------------------------------

/** A record table that is not a member of the typed schema (custom ones) or is named by data: its column as a set test. */
export const among = (qc: QueryContext, table: string, column: string, ids: readonly string[]): Expression<SqlBool> =>
  memberOf(qc, table as never, column as never, ids)

/** The definition of a table that can hold a reference to a record: an extensible built-in or a declared custom object. An archived table has none. */
export const definitionOf = ({ builtIns, definitions }: ErasureDefinitions, table: string): AnyResource | undefined =>
  (EXTENSIBLE_OBJECTS as readonly string[]).includes(table)
    ? builtIns[table as (typeof EXTENSIBLE_OBJECTS)[number]]
    : definitions.find((d) => String(d.table) === table)

/** Whether a table's column is a declared required reference of a custom object: its column is NOT NULL, so it cannot be set to null. */
export const requiredColumn = (defs: ErasureDefinitions, table: string, column: string): boolean =>
  table.endsWith(KEY_SUFFIX) && definitionOf(defs, table)?.declaration?.fields[column]?.required === true

/**
 * D4, D28 (c), P1: every declared reference to a contact from a custom object or a built-in's `__c` column, by table (the catalog `contacts.merge` uses).
 * With `nullable`, without the required ones, whose records chunk (2) removes.
 */
export function contactColumns(defs: ErasureDefinitions, nullable: boolean): Map<string, string[]> {
  const all = [...EXTENSIBLE_OBJECTS.map((name) => defs.builtIns[name]), ...defs.definitions]
  const byTable = new Map<string, string[]>()
  for (const { table, column } of contactReferencesOf(all)) {
    if (nullable && requiredColumn(defs, table, column)) continue
    byTable.set(table, [...(byTable.get(table) ?? []), column])
  }
  return byTable
}

/** D4: the blocked-sender `address` rows, live or lifted, whose value equals one of the person's email identities. */
export const blockedSenders = (qc: QueryContext, e: Erasure) =>
  qc.db
    .selectFrom('blocked_senders')
    .where('blocked_senders.kind', '=', 'address')
    .where(
      'blocked_senders.value',
      'in',
      qc.db
        .selectFrom('identities')
        .select('identities.value')
        .where('identities.kind', '=', 'email')
        .where(memberOf(qc, 'identities', 'id', e.identityIds)),
    )

/** The live associations with one of these ids at either end, as their event `before` shows them. */
export const liveLinks = (qc: QueryContext, ids: readonly string[]) =>
  qc.db
    .selectFrom('associations')
    .select(fingerprinted(associations, qc))
    .where('associations.deleted_at', 'is', null)
    .where((eb) => eb.or([memberOf(qc, 'associations', 'a_id', ids), memberOf(qc, 'associations', 'b_id', ids)]))
    .orderBy('associations.id')

// ---- what is gone -----------------------------------------------------------------------------------

/**
 * The live links with an end whose record is gone: what the engine removed and has still to unlink. Only the tables it removes rows of and a link can
 * name. `a_gone` and `b_gone` say which end.
 */
function dangling(qc: QueryContext, defs: ErasureDefinitions) {
  const tables = [...CAPTURED, 'notes', 'tasks', ...defs.definitions.map((d) => String(d.table))]
  // One CASE per end, not an OR per table: an OR chain nests one level a term, and a schema may have many custom objects.
  const gone = (end: 'a' | 'b') =>
    sql<number>`case ${sql.ref(`associations.${end}_type`)} ${sql.join(
      tables.map(
        (table) =>
          sql`when ${sql.lit(table)} then not exists (select 1 from ${sql.table(table)} where ${sql.ref(`${table}.id`)} = ${sql.ref(`associations.${end}_id`)})`,
      ),
      sql` `,
    )} else 0 end`
  return qc.db
    .selectFrom('associations')
    .select(['associations.id', 'associations.a_type', 'associations.a_id', 'associations.b_type', 'associations.b_id'])
    .select([gone('a').as('a_gone'), gone('b').as('b_gone')])
    .where('associations.deleted_at', 'is', null)
    .where(sql<SqlBool>`(${gone('a')} or ${gone('b')})`)
    .orderBy('associations.id')
}

type Dangling = { a_type: string; a_id: string; b_type: string; b_id: string; a_gone: number; b_gone: number }

/**
 * The removed records that are still erased records to D5 (878.17), by the live links naming them: what whole conversations and logged interactions
 * took, and D4's records. Every captured row the run removes was erased by rule, so none is an exception (921.10). Not a note, task or custom record
 * D5 removed: those never were.
 */
function removedTargets(defs: ErasureDefinitions, links: readonly Dangling[]): string[] {
  const d4 = new Set(requiredTables(defs))
  const counts = (type: string) => CAPTURED.includes(type) || d4.has(type)
  return unique(
    links.flatMap((l) => [
      ...(l.a_gone && counts(l.a_type) ? [key(l.a_type, l.a_id)] : []),
      ...(l.b_gone && counts(l.b_type) ? [key(l.b_type, l.b_id)] : []),
    ]),
  )
}

// ---- what is left -----------------------------------------------------------------------------------

/** Everything each chunk would select, in one batch. */
export function selections(e: Erasure, defs: ErasureDefinitions, size: number): PreparedOperation<Found> {
  const personIds = [...e.contactIds, ...e.identityIds]
  return defineOperation<Found>({
    name: 'erasure.next',
    mutates: false,
    reads: (qc) => {
      const reads: Record<string, Read> = {
        conversations: readAll(conversations(qc, e.id).select(messagesIn('interactions.thread_id')).limit(size)),
        ...requiredRecords(qc, defs, e.contactIds),
        meetings: readAll(meetingsNaming(qc, e.id).limit(size)),
        logged: readAll(loggedOnlyTheirs(qc, e.id)),
        interactions: readAll(keptInteractions(qc, e.id).limit(size)),
        blocked: readAll(blockedSenders(qc, e).select('blocked_senders.id').limit(size)),
        requests: readAll(
          qc.db
            .selectFrom('action_requests')
            .select('action_requests.id')
            .where(memberOf(qc, 'action_requests', 'contact_id', e.contactIds))
            .limit(size),
        ),
        person_links: readAll(liveLinks(qc, personIds).limit(size)),
        identities: readAll(
          qc.db
            .selectFrom('identities')
            .select('identities.id')
            .where(memberOf(qc, 'identities', 'id', e.identityIds))
            .orderBy('identities.id')
            .limit(size),
        ),
        // P3: a contact another of the person's was merged into waits for it.
        contacts: readAll(
          qc.db
            .selectFrom('contacts')
            .select('contacts.id')
            .where(memberOf(qc, 'contacts', 'id', e.contactIds))
            .where((eb) =>
              eb.not(
                eb.exists(
                  eb
                    .selectFrom('contacts as merged')
                    .select('merged.id')
                    .whereRef('merged.merged_into_id', '=', 'contacts.id')
                    .where(
                      sql<SqlBool>`"merged"."id" in (select value from json_each(${JSON.stringify(e.contactIds)}))`,
                    ),
                ),
              ),
            )
            .orderBy('contacts.id')
            .limit(size),
        ),
      }
      // Every one until `records_done`, for D5's judgement; then a chunk of them to soft-delete, and one more to tell whether it is the last.
      if (e.progress.links_pending) {
        const links = dangling(qc, defs)
        reads.dangling = readAll(e.progress.records_done ? links.limit(size + 1) : links)
      }
      for (const [table, columns] of contactColumns(defs, true))
        reads[`refs_${table}`] = readAll(
          qc.db
            .selectFrom(table as 'tasks')
            .select(`${table}.id` as 'tasks.id')
            .where((eb) => eb.or(columns.map((c) => among(qc, table, c, e.contactIds))))
            .limit(size),
        )
      return reads
    },
    build: (found) => unit({ steps: [], events: [], decode: () => found }),
  })
}

// ---- chunk (2): the records -----------------------------------------------------------------------------

/** What chunk (2) judged by, and what it will remove next. The unit that removes asserts that all of it still holds. */
export interface Judged {
  /** D4's custom records still there (D28 (b)), at any depth. */
  required: RecordRef[]
  /** D5: the logged interactions only theirs. */
  logged: string[]
  /** The tables D5 judges, and every table that can reference a record, with its columns. */
  tables: RecordTable[]
  referencing: RecordTable[]
  /** D5's candidates, with their references and links, and every row that references a record concerned. */
  candidates: RecordRow[]
  links: LinkRow[]
  referring: RecordRow[]
  /** The records of the next chunk; `d5` the keys of those D5 judged. */
  chunk: RecordRef[]
  d5: Set<string>
}

type Reader = <T>(operation: PreparedOperation<T>) => Promise<T>

function batch(name: string, reads: (qc: QueryContext) => Record<string, Read>): PreparedOperation<Found> {
  return defineOperation<Found>({
    name,
    mutates: false,
    reads,
    build: (found) => unit({ steps: [], events: [], decode: () => found }),
  })
}

const referencesOf = (referencing: readonly RecordTable[]) =>
  new Map<string, Reference[]>(referencing.map((t) => [t.table, t.references]))

/**
 * The records of `set` that refer to each record of `set`, and how many rows refer to each at all. A referrer holds its target back (the target waits for
 * the next chunk) when `blocks` says so.
 */
function chooseChunk(
  set: readonly RecordRef[],
  referring: readonly RecordRow[],
  references: ReadonlyMap<string, readonly Reference[]>,
  blocks: (referrer: string, table: string, reference: Reference) => boolean,
  size: number,
): RecordRef[] {
  const members = new Map(set.map((r) => [r.id, key(r.type, r.id)]))
  const blocked = new Set<string>()
  const referrers = new Map<string, Set<string>>()
  for (const row of referring) {
    const from = key(row.type, row.id)
    const values = referenceValues(row)
    references.get(row.type)!.forEach((reference, i) => {
      const value = values[i]
      const target = value ? members.get(value) : undefined
      if (!target || target !== key(reference.target, value!) || target === from) return
      referrers.set(target, (referrers.get(target) ?? new Set()).add(from))
      if (members.get(row.id) === from && blocks(from, row.type, reference)) blocked.add(target)
    })
  }
  const ordered = sortedRefs(set)
  const ready = ordered.filter((r) => !blocked.has(key(r.type, r.id)))
  // A ring holds every record back: they go together, their nullable references set to null first.
  if (ready.length === 0) return ordered
  const chosen: RecordRef[] = []
  let rows = 0
  for (const record of ready.slice(0, size)) {
    rows += referrers.get(key(record.type, record.id))?.size ?? 0
    if (chosen.length > 0 && rows > ERASURE_CHUNK_REFERRERS) break
    chosen.push(record)
  }
  return chosen
}

/**
 * P3: the records in the order their deletes must go, never by table name: each only after every record with a required reference to it (`required`: the
 * referrers by target). Records that require one another go in one layer, which one statement of one table removes; across tables the foreign key stops it.
 */
export function deleteLayers(
  records: readonly RecordRef[],
  required: ReadonlyMap<string, ReadonlySet<string>>,
): RecordRef[][] {
  const left = new Map(records.map((r) => [r.id, r]))
  /** The records left that must go before `id`, or with it. */
  const before = (id: string) => {
    const found = new Set<string>()
    const next = [id]
    while (next.length > 0)
      for (const from of required.get(next.pop()!) ?? [])
        if (left.has(from) && !found.has(from)) {
          found.add(from)
          next.push(from)
        }
    return found
  }
  const layers: RecordRef[][] = []
  while (left.size > 0) {
    const ancestors = new Map([...left.keys()].map((id) => [id, before(id)]))
    // Ready: nothing must go first but what must also go after it.
    const layer = [...left.values()].filter((r) =>
      [...ancestors.get(r.id)!].every((from) => ancestors.get(from)!.has(r.id)),
    )
    layers.push(layer)
    for (const r of layer) left.delete(r.id)
  }
  return layers
}

/**
 * D16 (2): D4's custom records, the logged interactions only theirs and, until `records_done`, D5's records, and the next chunk of them in an order the
 * foreign keys allow (P3): a record waits while one D5 will remove refers to it (its reference is what D5 judged it by), or one with a required
 * reference to it is still there.
 */
export async function judgeRecordsLeft(
  read: Reader,
  e: Erasure,
  defs: ErasureDefinitions,
  found: Found,
  size: number,
): Promise<Judged> {
  const referencing = recordTables(e.foreignKeys, defs)
  const references = referencesOf(referencing)
  const tables = judgedTables(defs, references)
  const required = sortedRefs(rowsOf<RecordRef>(found, 'required').map(({ type, id }) => ({ type, id })))
  const logged = idsOf(rowsOf<{ id: string }>(found, 'logged')).sort()
  const always = new Set([...e.contactIds.map((id) => key('contacts', id)), ...required.map((r) => key(r.type, r.id))])
  const gone =
    e.progress.links_pending && !e.progress.records_done
      ? removedTargets(defs, rowsOf<Dangling>(found, 'dangling'))
      : []
  const targets = new Set<string>([
    ...always,
    ...e.identityIds.map((id) => key('identities', id)),
    ...logged.map((id) => key('interactions', id)),
    ...gone,
  ])
  const candidates = e.progress.records_done
    ? []
    : rowsOf<RecordRow>(
        await read(
          batch('erasure.candidates', (qc) => ({
            records: candidateRecords(qc, tables, [...targets].map(idOf)),
          })),
        ),
        'records',
      )
  const named = [...e.contactIds, ...required.map((r) => r.id), ...candidates.map((c) => c.id)]
  // Nothing to judge or to order: no read.
  const around =
    candidates.length + required.length === 0
      ? undefined
      : await read(
          batch('erasure.record_references', (qc) => ({
            links: linksOfRecords(
              qc,
              candidates.map((c) => c.id),
            ),
            ...referringRecords(qc, referencing, named),
          })),
        )
  const links = around ? rowsOf<LinkRow>(around, 'links') : []
  const referring = around ? rowsOf<RecordRow>(around, 'referring') : []
  const d5Records = unlessKeptRecords(candidates, links, referring, references, always, targets).records
  const d5 = new Set(d5Records.map((r) => key(r.type, r.id)))
  const set = [...d5Records, ...required, ...logged.map((id) => ({ type: 'interactions', id }))]
  const chunk = chooseChunk(
    set,
    referring,
    references,
    (referrer, table, reference) => d5.has(referrer) || requiredColumn(defs, table, reference.column),
    size,
  )
  return { required, logged, tables, referencing, candidates, links, referring, chunk, d5 }
}
