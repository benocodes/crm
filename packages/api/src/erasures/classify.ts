// [[CORE876]] ([[CORE875]] D1 to D6, 876.2 to 876.7): the erasure classifier. Given one contact it answers who the person is, who the team is, and which records an erasure
// always removes, removes unless the owner keeps them, and keeps (counted). A wrong answer here later means a wrong, irreversible deletion, so when a rule leaves room the record
// is NOT listed for erasure.
//
// [[CORE882]] (D27 to D29, 882.2 to 882.7, 876.20): the references into what is removed. Which columns of `__c` tables and `__c` columns of the extensible built-ins
// are references comes from the live database's foreign keys, so an archived one (applied once, no longer declared) counts: it is a pointer for D5, keeps a record that it names, and
// blocks the erasure when it names a record D4 erases. A connection on one of the person's identities blocks too. Blockers are returned, never thrown.
//
// [[CORE884]] (D8 (a) and (b), 882.20, 884.3 to 884.6), as amended by [[CORE921]] (921.4, 921.5, 921.8): the kept records the person took part in or is linked to, each
// once, which the preview counts by type. Nothing is listed, titled or cut, and nothing is left for the owner to choose: the rules decide (921.1). Free text is not searched for mentions
// (875.73).
//
// [[CORE980]] D18, D18a: a meeting is a conversation too. One the person attends only with the team goes whole; every other one that names them, now or in
// its history, is kept without them.
//
// It is a READ, through the reader it is handed, and writes nothing: no row, no event. `erasures.preview` (`preview.ts`) and `erasures.create` call it.
// It is not a snapshot: it reads in a few batches, and the engine (#878) judges again by rule inside the unit that removes.
//
// Bounded on D1 (876.6): for one schema it sends the same statements whatever the person holds; every set read by an earlier batch travels as ONE JSON parameter; nothing is
// refused for size. All custom tables are read by one statement each way (D4, D5) as a nested `UNION ALL`, because D1 allows 5 terms in one compound SELECT.
import { sql, type Expression, type Kysely, type SqlBool } from 'kysely'
import {
  defineOperation,
  jsonRows,
  memberOf,
  readAll,
  readMaybe,
  unit,
  type Found,
  type QueryContext,
  type Read,
} from '@vibase/storage'
import { ApiError } from '../errors.js'
import { KEY_SUFFIX } from '../custom/declaration.js'
import { EXTENSIBLE_OBJECTS } from '../custom/extend.js'
import type { AnyResource, PrepareContext } from '../registry.js'
import type { BuiltInLookup } from '../resources/built-ins.js'
import { foreignKeysQuery } from '../schema/operations.js'
import type { ForeignKeyRow } from '../schema/build.js'

/** The composed definitions of the deployment, as its registry was built from them. Both are required: a stand-in would miss a reference. */
export interface ErasureDefinitions {
  builtIns: BuiltInLookup
  /** The custom objects' definitions. */
  definitions: readonly AnyResource[]
}
export interface RecordRef {
  type: string
  id: string
}
export interface ErasureClassification {
  /** D1, D3: the contact, every contact merged into it, and their identities, live or soft-deleted. */
  person: {
    contact_id: string
    name: string | null
    contacts: { id: string; name: string | null }[]
    identities: { id: string; kind: string; value: string }[]
  }
  /** D2: the `own` identities found in the person's conversations. */
  team: { identity_id: string; kind: string; value: string }[]
  /** The other identities found there: neither the person's nor `own`. */
  outside: {
    identity_id: string
    kind: string
    value: string
    contact_id: string | null
    contact_name: string | null
  }[]
  /** D4 (with D28 (b)). `links` are the live ones with a contact, identity or custom record of D4 at either end (882.20); `action_requests` the ones whose `contact_id` an erasure sets to null. */
  always: {
    contacts: string[]
    identities: string[]
    participants: string[]
    links: string[]
    blocked_senders: string[]
    custom_records: RecordRef[]
    action_requests: string[]
  }
  /** D5, with nothing kept. `interactions` are logged ones; a thread stands for its whole conversation. */
  unless_kept: {
    threads: string[]
    interactions: string[]
    notes: string[]
    tasks: string[]
    calendar_events: string[]
    custom_records: RecordRef[]
  }
  /** [[CORE980]] D18a: how many attendee rows of the person's leave meetings that are kept. */
  attendees_cleared: number
  /**
   * D8 as amended (921.4): each kept record the person took part in (a thread or a logged interaction with others) or was linked to (the other end of a live
   * link with a D4 record, or a row a reference of which is nulled), once whatever the reasons, sorted by type then id. A message or a captured interaction is
   * its thread.
   */
  kept: RecordRef[]
  /** D6: the kept action requests and executions that name the person. */
  kept_counts: { action_requests: number; action_executions: number }
  /** D28 (c) as amended (921.7): declared references from a row the erasure keeps to a record D4 erases. */
  references_to_null: { type: string; id: string; field: string; target: RecordRef }[]
  /** D27 (b), D29: what stands in the way of the erasure. */
  blockers: {
    archived_references: { object: string; field: string; count: number }[]
    connections: { identity_id: string; connection_id: string }[]
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** D1 limits a function's arguments, so a row's references come back as JSON arrays of this many columns each; archived columns can pass a declaration's 90 fields. */
export const REF_ARRAY_SIZE = 30
/** D1's most terms in one compound SELECT. */
const UNION_TERMS = 5

// Custom tables are not members of the typed schema, so their statements are built untyped.
type Loose = Kysely<any>
const loose = (qc: QueryContext): Loose => qc.db as never as Loose

export const key = (type: string, id: string) => `${type}:${id}`
const chunks = <T>(values: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(values.length / size) }, (_, i) => values.slice(i * size, (i + 1) * size))
export const rowsOf = <T>(found: Found, name: string) => found.all(name) as unknown as T[]
const sortedIds = (ids: Iterable<string>) => [...new Set(ids)].sort()
const byTypeThenId = (a: RecordRef, b: RecordRef) => (key(a.type, a.id) < key(b.type, b.id) ? -1 : 1)

/** One batch of reads: a unit with no statement of its own. */
function readBatch(
  read: PrepareContext['read'],
  name: string,
  reads: (qc: QueryContext) => Record<string, Read>,
): Promise<Found> {
  const operation = defineOperation<Found>({
    name,
    mutates: false,
    reads,
    build: (found) => unit({ steps: [], events: [], decode: () => found }),
  })
  return read(operation)
}

/** A set of ids (or values) as a named query that binds one parameter, to be named by every statement part that needs it. */
const setOf = (qc: QueryContext, values: readonly string[]) =>
  loose(qc)
    .selectFrom(
      jsonRows(
        qc,
        'j',
        { id: 'text' },
        values.map((id) => ({ id })),
      ),
    )
    .select(sql.ref<string>('j.id').as('id'))

/** `UNION ALL` of any number of selects, nested so no level has more than D1's terms. */
export function unionOf(db: Loose, terms: any[]): any {
  if (terms.length <= UNION_TERMS) return terms.slice(1).reduce((all, term) => all.unionAll(term), terms[0])
  const groups = chunks(terms, Math.ceil(terms.length / UNION_TERMS))
  return unionOf(
    db,
    groups.map((group, i) => db.selectFrom(unionOf(db, group).as(`u${i}`)).selectAll()),
  )
}

/** An `OR` of any number of conditions, grouped so the expression tree stays shallow (D1 limits its depth). */
const anyOf = (eb: any, conditions: Expression<SqlBool>[]): Expression<SqlBool> =>
  eb.or(chunks(conditions, 10).map((group) => eb.or(group)))

// ---- the subject (D1) ----------------------------------------------------------------------------------

/** The contacts of the subject (D1): the named contact and everything merged into it, transitively. Soft deletion is not looked at. */
export const mergeClosure = (db: Loose, id: string) =>
  db
    .withRecursive('below(id)', (w: any) =>
      w
        .selectFrom('contacts')
        .select('contacts.id')
        .where('contacts.id', '=', id)
        .union(
          w.selectFrom('contacts').innerJoin('below', 'below.id', 'contacts.merged_into_id').select('contacts.id'),
        ),
    )
    .selectFrom('contacts')
    .innerJoin('below', 'below.id', 'contacts.id')

function subjectReads(qc: QueryContext, id: string): Record<string, Read> {
  const db = loose(qc)
  return {
    named: readMaybe(db.selectFrom('contacts').select(['id', 'name', 'merged_into_id']).where('contacts.id', '=', id)),
    // The end of the `merged_into_id` chain above the named contact: the survivor.
    survivor: readAll(
      db
        .withRecursive('up(id, next)', (w: any) =>
          w
            .selectFrom('contacts')
            .select(['contacts.id', 'contacts.merged_into_id'])
            .where('contacts.id', '=', id)
            .union(
              w
                .selectFrom('contacts')
                .innerJoin('up', 'up.next', 'contacts.id')
                .select(['contacts.id', 'contacts.merged_into_id']),
            ),
        )
        .selectFrom('up')
        .select('up.id')
        .where('up.next', 'is', null),
    ),
    contacts: readAll(mergeClosure(db, id).select(['contacts.id', 'contacts.name']).orderBy('contacts.id')),
  }
}

// ---- conversations (D2, §B) ------------------------------------------------------------------------------

interface ParticipantRow {
  conversation: string
  identity_id: string
  own: number | boolean
  kind: string
  value: string
  contact_id: string | null
  contact_name: string | null
}

/**
 * Each (conversation, identity) pair of the conversations the person is in. A captured conversation is a thread and its identities are those of
 * EVERY interaction of EVERY message of it, whoever captured them; a logged interaction (no message) is a conversation of its own, soft-deleted or not.
 */
function participantsOf(qc: QueryContext, kind: 'thread' | 'logged', identityIds: readonly string[]): Read['query'] {
  const db = loose(qc)
  const column = kind === 'thread' ? 'interactions.thread_id' : 'interactions.id'
  const theirs = db
    .selectFrom('interaction_participants')
    .innerJoin('interactions', 'interactions.id', 'interaction_participants.interaction_id')
    .select(column)
    .where(memberOf(qc, 'interaction_participants', 'identity_id', identityIds))
    .where('interactions.message_id', kind === 'thread' ? 'is not' : 'is', null)
  return db
    .selectFrom('interactions')
    .innerJoin('interaction_participants', 'interaction_participants.interaction_id', 'interactions.id')
    .innerJoin('identities', 'identities.id', 'interaction_participants.identity_id')
    .leftJoin('contacts', 'contacts.id', 'identities.contact_id')
    .select([
      sql.ref(column).as('conversation'),
      'identities.id as identity_id',
      'identities.own',
      'identities.kind',
      'identities.value',
      'identities.contact_id',
      'contacts.name as contact_name',
    ])
    .distinct()
    .where(column, 'in', theirs)
}

/** D2: only between them and the team when every identity is the person's or `own` (the person is in every conversation read). */
function judgeConversations(rows: readonly ParticipantRow[], person: ReadonlySet<string>) {
  const onlyOurs = new Map<string, boolean>()
  const team = new Map<string, ErasureClassification['team'][number]>()
  const outside = new Map<string, ErasureClassification['outside'][number]>()
  for (const r of rows) {
    const mine = person.has(r.identity_id)
    const own = Number(r.own) === 1
    onlyOurs.set(r.conversation, (onlyOurs.get(r.conversation) ?? true) && (mine || own))
    const { identity_id, kind, value, contact_id, contact_name } = r
    if (own) team.set(identity_id, { identity_id, kind, value })
    else if (!mine) outside.set(identity_id, { identity_id, kind, value, contact_id, contact_name })
  }
  const ids = (ours: boolean) => sortedIds([...onlyOurs].filter(([, v]) => v === ours).map(([id]) => id))
  const inOrder = <T extends { identity_id: string }>(found: Map<string, T>) =>
    sortedIds(found.keys()).map((id) => found.get(id)!)
  return { erase: ids(true), withOthers: ids(false), team: inOrder(team), outside: inOrder(outside) }
}

// ---- meetings ([[CORE980]] D18) --------------------------------------------------------------------------

/** Each (meeting, identity) pair of the meetings one of these identities attends. */
function attendeesOfTheirs(qc: QueryContext, identityIds: readonly string[]): Read['query'] {
  const db = loose(qc)
  return db
    .selectFrom('calendar_event_attendees')
    .innerJoin('identities', 'identities.id', 'calendar_event_attendees.identity_id')
    .leftJoin('contacts', 'contacts.id', 'identities.contact_id')
    .select([
      'calendar_event_attendees.event_id as conversation',
      'identities.id as identity_id',
      'identities.own',
      'identities.kind',
      'identities.value',
      'identities.contact_id',
      'contacts.name as contact_name',
    ])
    .where(
      'calendar_event_attendees.event_id',
      'in',
      db
        .selectFrom('calendar_event_attendees')
        .select('calendar_event_attendees.event_id')
        .where(memberOf(qc, 'calendar_event_attendees', 'identity_id', identityIds)),
    )
}

/**
 * The meetings whose history names one of `identities` (a parenthesised set): an event of a meeting that is still there, not yet emptied, whose `before`
 * or `after` lists one among its attendees. A provider that takes someone off a meeting leaves no row of theirs, only this.
 */
export const meetingsOnceNaming = (qc: QueryContext, identities: ReturnType<typeof sql>) =>
  loose(qc)
    .selectFrom('events')
    .select('events.resource_id as id')
    .distinct()
    .where('events.type', 'in', ['calendar_event.created', 'calendar_event.updated'])
    .where('events.scrubbed_at', 'is', null)
    .where(
      sql<SqlBool>`(${sql.join(
        (['before', 'after'] as const).map(
          (column) => sql`exists (select 1 from json_each(${sql.ref(`events.${column}`)}, '$.attendees') as "a"
            where json_extract("a"."value", '$.identity_id') in ${identities})`,
        ),
        sql` or `,
      )})`,
    )
    .where(sql<SqlBool>`exists (select 1 from "calendar_events" as "c" where "c"."id" = "events"."resource_id")`)

// ---- action requests and executions (D6, 876.5) ------------------------------------------------------

/** The columns of a request that may hold one of the person's addresses. */
const REQUEST_TEXT = [
  'arguments',
  'edited_arguments',
  'evidence',
  'reason',
  'decision_reason',
  'target_summary',
  'dedup_key',
]
const EXECUTION_TEXT = ['arguments', 'resolution', 'result', 'error_message']

/** Some column of `table` contains one of the person's identity values, ASCII case-insensitive (SQLite's `lower` folds ASCII only). */
const containsValue = (eb: any, table: string, columns: readonly string[]) =>
  eb.exists(
    eb
      .selectFrom('person_values')
      .select('person_values.id')
      .where((w: any) =>
        w.or(
          columns.map((c) => sql<SqlBool>`instr(lower(${sql.ref(`${table}.${c}`)}), lower("person_values"."id")) > 0`),
        ),
      ),
  )

function namingCounts(
  qc: QueryContext,
  contactIds: readonly string[],
  values: readonly string[],
): Record<string, Read> {
  const withValues = () => loose(qc).with('person_values', () => setOf(qc, values))
  const named = (eb: any) =>
    eb.or([
      memberOf(qc, 'action_requests', 'contact_id', contactIds),
      containsValue(eb, 'action_requests', REQUEST_TEXT),
    ])
  const count = sql<number>`count(*)`.as('n')
  return {
    requests: readAll(withValues().selectFrom('action_requests').select(count).where(named)),
    executions: readAll(
      withValues()
        .selectFrom('action_executions')
        .select(count)
        .where((eb: any) =>
          eb.or([
            eb(
              'action_executions.action_request_id',
              'in',
              eb.selectFrom('action_requests').select('action_requests.id').where(named),
            ),
            containsValue(eb, 'action_executions', EXECUTION_TEXT),
          ]),
        ),
    ),
  }
}

// ---- records (D4, D5) ------------------------------------------------------------------------------

/** A foreign key of a record table that names another record. A principal (an assignee, an owner) is not a record about anyone (876.11). */
export interface Reference {
  column: string
  target: string
  /** True when no definition declares it: it was applied once and taken out of the schema file ([[CORE315]] D31). */
  archived: boolean
}
export interface RecordTable {
  table: string
  references: Reference[]
}

const isCustom = (table: string) => table.endsWith(KEY_SUFFIX)

/** Every table that can reference a record: each `__c` table, archived ones too, and the `__c` columns of the extensible built-ins; declared references first. */
export function recordTables(
  keys: readonly ForeignKeyRow[],
  { builtIns, definitions }: ErasureDefinitions,
): RecordTable[] {
  const declared = new Set(
    [...EXTENSIBLE_OBJECTS.map((name) => builtIns[name]), ...definitions].flatMap((def) =>
      Object.keys(def.references ?? {}).map((column) => `${def.table}.${column}`),
    ),
  )
  const tables = new Map<string, Reference[]>()
  for (const k of keys) {
    const table = k.table_name
    const extension = (EXTENSIBLE_OBJECTS as readonly string[]).includes(table) && isCustom(k.from)
    if (!(isCustom(table) || extension) || k.ref_table === 'principals') continue
    const references = tables.get(table) ?? []
    references.push({ column: k.from, target: k.ref_table, archived: !declared.has(`${table}.${k.from}`) })
    tables.set(table, references)
  }
  const order = (r: Reference) => `${Number(r.archived)}:${r.column}`
  return [...tables].map(([table, references]) => ({
    table,
    references: references.sort((a, b) => (order(a) < order(b) ? -1 : 1)),
  }))
}

/** The declared required references of a custom object that can make a record of it one D4 erases: to a contact or to a custom record. */
function requiredEdges(def: ErasureDefinitions['definitions'][number]): { column: string; target: string }[] {
  return Object.entries(def.declaration?.fields ?? {}).flatMap(([column, field]) => {
    const target = field.kind === 'reference' ? field.target! : ''
    return field.required === true && (target === 'contacts' || isCustom(target)) ? [{ column, target }] : []
  })
}

/**
 * The tables whose records D4 can erase. D5 never erases one of them: the required reference of a record D4 leaves names a record that stays.
 */
export const requiredTables = ({ definitions }: ErasureDefinitions): string[] =>
  definitions.filter((def) => requiredEdges(def).length > 0).map((def) => String(def.table))

/**
 * D4 and D28 (b): the custom records with a REQUIRED reference to an erased contact, or to such a record, at any depth, live or soft-deleted. A recursive
 * read over one edge list, so the statements do not grow with the depth; `union` drops what was already found, so a ring ends. A built-in's extension
 * reference is nullable in its table, so it is never one; an archived one blocks instead (D27).
 */
export function requiredRecords(
  qc: QueryContext,
  { definitions }: ErasureDefinitions,
  contactIds: readonly string[],
): Record<string, Read> {
  // The terms are built from a handle with no `with`: Kysely would repeat the clause inside each of them.
  const db = loose(qc)
  const terms = definitions.flatMap((def) =>
    requiredEdges(def).flatMap(({ column, target }) => {
      const table = String(def.table)
      return [
        db
          .selectFrom(table)
          .select([
            sql.lit(table).as('type'),
            `${table}.id as id`,
            sql.lit(target).as('target_type'),
            `${table}.${column} as target_id`,
          ]),
      ]
    }),
  )
  if (terms.length === 0) return {}
  const erased = db
    .with('people', () => setOf(qc, contactIds))
    .with('edges', () => unionOf(db, terms))
    .withRecursive('erased(type, id)', (w: any) =>
      w
        .selectFrom('people')
        .select([sql.lit('contacts').as('type'), 'people.id'])
        .union(
          w
            .selectFrom('edges')
            .innerJoin('erased', (join: any) =>
              join.onRef('erased.type', '=', 'edges.target_type').onRef('erased.id', '=', 'edges.target_id'),
            )
            .select(['edges.type', 'edges.id']),
        ),
    )
  return {
    required: readAll(erased.selectFrom('erased').select(['type', 'id']).where('type', '<>', sql.lit('contacts'))),
  }
}

export interface RecordRow {
  type: string
  id: string
  deleted_at?: string | null
  [references: `r${number}`]: string
}

/** One select per table for `unionOf`: the row, the extra columns, and every reference in `arrays` JSON arrays, for the rows `where` matches. */
export function recordTerms(
  db: Loose,
  tables: readonly RecordTable[],
  extra: readonly string[],
  where: (eb: any, table: RecordTable) => Expression<SqlBool>[],
): any[] {
  // Every term of a union has the same columns.
  const arrays = Math.max(1, ...tables.map((t) => Math.ceil(t.references.length / REF_ARRAY_SIZE)))
  return tables.map((t) => {
    const groups = chunks(t.references, REF_ARRAY_SIZE)
    return db
      .selectFrom(t.table)
      .select([
        sql.lit(t.table).as('type'),
        `${t.table}.id`,
        ...extra.map((column) => `${t.table}.${column}`),
        ...Array.from({ length: arrays }, (_, i) =>
          sql<string>`json_array(${sql.join((groups[i] ?? []).map((r) => sql.ref(`${t.table}.${r.column}`)))})`.as(
            `r${i}`,
          ),
        ),
      ])
      .where((eb: any) => anyOf(eb, where(eb, t)))
  })
}

/** The values of a row's references, in the order of its table's. */
export const referenceValues = (row: RecordRow): (string | null)[] =>
  Array.from({ length: Object.keys(row).filter((k) => /^r\d+$/.test(k)).length }, (_, i) =>
    JSON.parse(row[`r${i}`]!),
  ).flat()

/**
 * Every note, task and custom record that points at a target, by a link (live or soft-deleted) or by a reference column: the only ones D5 can erase.
 * One statement over all those tables, each row with all its references.
 */
export function candidateRecords(qc: QueryContext, tables: readonly RecordTable[], targets: readonly string[]): Read {
  // The terms are built from a handle with no `with`: Kysely would repeat the clause inside each of them.
  const db = loose(qc)
  const outer = db
    .with('targets', () => setOf(qc, targets))
    // The other end of every association with a target at one end.
    .with('linked', () =>
      db
        .selectFrom('associations')
        .select('associations.a_id as id')
        .where('associations.b_id', 'in', db.selectFrom('targets').select('targets.id'))
        .union(
          db
            .selectFrom('associations')
            .select('associations.b_id as id')
            .where('associations.a_id', 'in', db.selectFrom('targets').select('targets.id')),
        ),
    )
  const terms = recordTerms(db, tables, ['deleted_at'], (eb, { table, references }) => [
    eb(`${table}.id`, 'in', eb.selectFrom('linked').select('linked.id')),
    ...references.map((r) => eb(`${table}.${r.column}`, 'in', eb.selectFrom('targets').select('targets.id'))),
  ])
  return readAll(outer.selectFrom(unionOf(db, terms).as('c')).selectAll())
}

/** D28: every row of any record table, soft-deleted or not, with a reference to one of these records. */
export function referringRecords(
  qc: QueryContext,
  tables: readonly RecordTable[],
  ids: readonly string[],
): Record<string, Read> {
  if (tables.length === 0) return {}
  const db = loose(qc)
  const terms = recordTerms(db, tables, [], (eb, { table, references }) =>
    references.map((r) => eb(`${table}.${r.column}`, 'in', eb.selectFrom('named').select('named.id'))),
  )
  const outer = db.with('named', () => setOf(qc, ids))
  return { referring: readAll(outer.selectFrom(unionOf(db, terms).as('n')).selectAll()) }
}

/**
 * What the references into D4's records and the D5 candidates mean. `named` are the records a row outside D4 references (D28 (a)); `toNull` the declared
 * references from such a row to a D4 record (D28 (c)); `blocked` the archived ones to a D4 record, from any row (D27 (b)).
 */
function judgeReferences(
  rows: readonly RecordRow[],
  tables: ReadonlyMap<string, readonly Reference[]>,
  always: ReadonlySet<string>,
) {
  const named = new Set<string>()
  const toNull: ErasureClassification['references_to_null'] = []
  const blocked = new Map<string, ErasureClassification['blockers']['archived_references'][number]>()
  for (const row of rows) {
    const outside = !always.has(key(row.type, row.id))
    const values = referenceValues(row)
    tables.get(row.type)!.forEach((ref, i) => {
      const value = values[i]
      if (value === null || value === undefined) return
      const target = key(ref.target, value)
      if (outside) named.add(target)
      if (!always.has(target)) return
      if (ref.archived) {
        const at = `${row.type}.${ref.column}`
        const found = blocked.get(at) ?? { object: row.type, field: ref.column, count: 0 }
        blocked.set(at, { ...found, count: found.count + 1 })
      } else if (outside) {
        toNull.push({ type: row.type, id: row.id, field: ref.column, target: { type: ref.target, id: value } })
      }
    })
  }
  const order = (r: (typeof toNull)[number]) => `${r.type}:${r.id}:${r.field}`
  return {
    named,
    toNull: toNull.sort((a, b) => (order(a) < order(b) ? -1 : 1)),
    blocked: sortedIds(blocked.keys()).map((at) => blocked.get(at)!),
  }
}

export interface LinkRow {
  a_type: string
  a_id: string
  b_type: string
  b_id: string
  deleted_at: string | null
}

/** D4, 882.20: every live association with one of the records D4 removes at either end. */
function erasedLinks(qc: QueryContext, records: readonly RecordRef[]): Read {
  const db = loose(qc).with('erased', () =>
    loose(qc)
      .selectFrom(
        jsonRows(
          qc,
          'j',
          { type: 'text', id: 'text' },
          records.map(({ type, id }) => ({ type, id })),
        ),
      )
      .select([sql.ref<string>('j.type').as('type'), sql.ref<string>('j.id').as('id')]),
  )
  const erased = (eb: any) => eb.selectFrom('erased').select(['erased.type', 'erased.id']).$asTuple('type', 'id')
  return readAll(
    db
      .selectFrom('associations')
      .select(['id', 'a_type', 'a_id', 'b_type', 'b_id'])
      .where('associations.deleted_at', 'is', null)
      .where((eb: any) =>
        eb.or([
          eb(eb.refTuple('a_type', 'a_id'), 'in', erased(eb)),
          eb(eb.refTuple('b_type', 'b_id'), 'in', erased(eb)),
        ]),
      ),
  )
}

/** Every association of these records, live or soft-deleted. */
export const linksOfRecords = (qc: QueryContext, ids: readonly string[]): Read => {
  const db = loose(qc).with('records', () => setOf(qc, ids))
  const records = (eb: any) => eb.selectFrom('records').select('records.id')
  return readAll(
    db
      .selectFrom('associations')
      .select(['a_type', 'a_id', 'b_type', 'b_id', 'deleted_at'])
      .where((eb: any) => eb.or([eb('a_id', 'in', records(eb)), eb('b_id', 'in', records(eb))])),
  )
}

/**
 * D5, one pass (876.3, 876.4): a record is erased unless kept when it has at least one link or non-null reference and every one of them names a target.
 * A live record is judged by its live links, a soft-deleted one by all its links. `targets` never holds another candidate. An archived reference is a
 * pointer like a declared one (D27 (a)).
 */
function judgeRecords(
  candidates: readonly RecordRow[],
  links: readonly LinkRow[],
  tables: ReadonlyMap<string, readonly Reference[]>,
  targets: ReadonlySet<string>,
): RecordRef[] {
  const linksBy = new Map<string, { other: string; live: boolean }[]>()
  const add = (record: string, other: string, live: boolean) => {
    const list = linksBy.get(record)
    if (list) list.push({ other, live })
    else linksBy.set(record, [{ other, live }])
  }
  for (const l of links) {
    const a = key(l.a_type, l.a_id)
    const b = key(l.b_type, l.b_id)
    add(a, b, l.deleted_at === null)
    add(b, a, l.deleted_at === null)
  }
  return candidates.flatMap((row) => {
    const record = key(row.type, row.id)
    // A record D4 always erases is not listed again.
    if (targets.has(record)) return []
    const live = row.deleted_at === null
    const values = referenceValues(row)
    const pointers = [
      ...(linksBy.get(record) ?? []).filter((l) => !live || l.live).map((l) => l.other),
      ...(tables.get(row.type) ?? []).flatMap((ref, i) =>
        values[i] === null ? [] : [key(ref.target, values[i] as string)],
      ),
    ]
    const erased = pointers.length > 0 && pointers.every((p) => targets.has(p))
    return erased ? [{ type: row.type, id: row.id }] : []
  })
}

/** The tables D5 judges: notes (no reference column), tasks and the declared custom objects. An archived table's rows are not judged. */
export const judgedTables = (
  definitions: ErasureDefinitions,
  references: ReadonlyMap<string, readonly Reference[]>,
): RecordTable[] =>
  ['notes', 'tasks', ...definitions.definitions.map((d) => String(d.table))].map((table) => ({
    table,
    references: [...(references.get(table) ?? [])],
  }))

/**
 * D5 with D28 (a), the one judgement of the classifier and the engine ([[CORE893]] P2): of `candidates`, the records every one of whose pointers is a
 * target and which no row outside D4 (`always`) references. `inbound` is what those references mean.
 */
export function unlessKeptRecords(
  candidates: readonly RecordRow[],
  links: readonly LinkRow[],
  referring: readonly RecordRow[],
  references: ReadonlyMap<string, readonly Reference[]>,
  always: ReadonlySet<string>,
  targets: ReadonlySet<string>,
): { records: RecordRef[]; inbound: ReturnType<typeof judgeReferences> } {
  const inbound = judgeReferences(referring, references, always)
  // D28 (a), one pass (876.3): a record a row outside D4 names is kept, whether or not that row is itself erased.
  const records = judgeRecords(candidates, links, references, targets).filter(
    (r) => !inbound.named.has(key(r.type, r.id)),
  )
  return { records, inbound }
}

// ---- what is kept (D8 as amended) ----------------------------------------------------------------------

/** 884.4 (b): the other end of each link of a record D4 removes. */
const otherEnds = (links: readonly LinkRow[], erased: ReadonlySet<string>): string[] =>
  links.flatMap((l) => {
    const a = key(l.a_type, l.a_id)
    const b = key(l.b_type, l.b_id)
    return [...(erased.has(a) ? [b] : []), ...(erased.has(b) ? [a] : [])]
  })

/** The thread of each of these messages and interactions (null for a logged interaction): a kept one is counted as its thread (921.4). */
function threadsOf(qc: QueryContext, records: readonly RecordRef[]): Record<string, Read> {
  const ids = (type: string) => records.filter((r) => r.type === type).map((r) => r.id)
  return {
    messages: readAll(
      qc.db
        .selectFrom('messages')
        .select(['messages.id', 'messages.thread_id'])
        .where(memberOf(qc, 'messages', 'id', ids('messages'))),
    ),
    interactions: readAll(
      qc.db
        .selectFrom('interactions')
        .select(['interactions.id', 'interactions.thread_id'])
        .where(memberOf(qc, 'interactions', 'id', ids('interactions'))),
    ),
  }
}

// ---- the classifier ------------------------------------------------------------------------------

/**
 * Classifies what erasing `contactId` would do. Refuses `404 not_found` for an unknown id and `409 contact_merged`, naming the survivor, for a contact
 * that was merged into another.
 */
export async function classifyErasure(
  read: PrepareContext['read'],
  contactId: string,
  definitions: ErasureDefinitions,
): Promise<ErasureClassification> {
  const id = contactId.toLowerCase()
  const notFound = () => new ApiError(404, 'not_found', 'contact not found')
  if (!UUID.test(id)) throw notFound()

  const subject = await readBatch(read, 'erasure.subject', (qc) => subjectReads(qc, id))
  const named = subject.maybe('named') as { name: string | null; merged_into_id: string | null } | null
  if (!named) throw notFound()
  if (named.merged_into_id !== null) {
    const [survivor] = rowsOf<{ id: string }>(subject, 'survivor')
    throw new ApiError(409, 'contact_merged', `this contact was merged into ${survivor!.id}; erase that contact`)
  }
  const contacts = rowsOf<{ id: string; name: string | null }>(subject, 'contacts')
  const contactIds = contacts.map((c) => c.id)

  const theirs = await readBatch(read, 'erasure.identities', (qc) => ({
    identities: readAll(
      qc.db
        .selectFrom('identities')
        .select(['identities.id', 'identities.kind', 'identities.value'])
        .where(memberOf(qc, 'identities', 'contact_id', contactIds))
        .orderBy('identities.id'),
    ),
    foreign_keys: readAll(foreignKeysQuery(qc.db)),
  }))
  const identities = rowsOf<{ id: string; kind: string; value: string }>(theirs, 'identities')
  const referencing = recordTables(rowsOf<ForeignKeyRow>(theirs, 'foreign_keys'), definitions)
  const references = new Map(referencing.map((t) => [t.table, t.references]))
  const identityIds = identities.map((i) => i.id)
  const emails = identities.filter((i) => i.kind === 'email').map((i) => i.value)

  const found = await readBatch(read, 'erasure.direct', (qc) => ({
    participants: readAll(
      qc.db
        .selectFrom('interaction_participants')
        .select('interaction_participants.id')
        .where(memberOf(qc, 'interaction_participants', 'identity_id', identityIds)),
    ),
    threads: readAll(participantsOf(qc, 'thread', identityIds)),
    logged: readAll(participantsOf(qc, 'logged', identityIds)),
    meetings: readAll(attendeesOfTheirs(qc, identityIds)),
    onceInMeetings: readAll(
      meetingsOnceNaming(qc, sql`(select "value" from json_each(${JSON.stringify(identityIds)}))`),
    ),
    // 876.7: every address row with the value of an erased email identity, whatever connection and soft-deleted or not.
    blocked: readAll(
      qc.db
        .selectFrom('blocked_senders')
        .select('blocked_senders.id')
        .where('blocked_senders.kind', '=', 'address')
        .where(memberOf(qc, 'blocked_senders', 'value', emails)),
    ),
    // D29: any connection on one of the identities, whatever its status, disconnected ones too (882.7).
    connections: readAll(
      qc.db
        .selectFrom('connections')
        .select(['connections.identity_id', 'connections.id as connection_id'])
        .where(memberOf(qc, 'connections', 'identity_id', identityIds))
        .orderBy('connections.identity_id')
        .orderBy('connections.id'),
    ),
    anchored: readAll(
      qc.db
        .selectFrom('action_requests')
        .select('action_requests.id')
        .where(memberOf(qc, 'action_requests', 'contact_id', contactIds)),
    ),
    ...namingCounts(
      qc,
      contactIds,
      identities.map((i) => i.value),
    ),
    ...requiredRecords(qc, definitions, contactIds),
  }))

  const person = new Set(identityIds)
  const threads = judgeConversations(rowsOf<ParticipantRow>(found, 'threads'), person)
  const logged = judgeConversations(rowsOf<ParticipantRow>(found, 'logged'), person)
  const attended = rowsOf<ParticipantRow>(found, 'meetings')
  const meetings = judgeConversations(attended, person)
  const team = new Map([...threads.team, ...logged.team, ...meetings.team].map((t) => [t.identity_id, t]))
  const outside = new Map([...threads.outside, ...logged.outside, ...meetings.outside].map((o) => [o.identity_id, o]))
  const keptMeetings = new Set(meetings.withOthers)
  const attendeesCleared = attended.filter((a) => person.has(a.identity_id) && keptMeetings.has(a.conversation)).length
  // One they were taken off is kept: nothing says it was only theirs.
  for (const { id } of rowsOf<{ id: string }>(found, 'onceInMeetings'))
    if (!meetings.erase.includes(id)) keptMeetings.add(id)
  const required = rowsOf<RecordRef>(found, 'required')
    .map(({ type, id }) => ({ type, id }))
    .sort(byTypeThenId)
  // The records D4 removes that a link can name.
  const erased: RecordRef[] = [
    ...contactIds.map((i) => ({ type: 'contacts', id: i })),
    ...identityIds.map((i) => ({ type: 'identities', id: i })),
    ...required,
  ]

  // A conversation is the whole thread (D5): its interactions and its files go with it, so a record pointing at one points at an erased record (876.10).
  const parts = await readBatch(read, 'erasure.conversations', (qc) => ({
    interactions: readAll(
      qc.db
        .selectFrom('interactions')
        .select('interactions.id')
        .where(memberOf(qc, 'interactions', 'thread_id', threads.erase)),
    ),
    files: readAll(
      qc.db
        .selectFrom('message_attachments')
        .innerJoin('messages', 'messages.id', 'message_attachments.message_id')
        .select('message_attachments.file_id as id')
        .where('message_attachments.file_id', 'is not', null)
        .where(memberOf(qc, 'messages', 'thread_id', threads.erase)),
    ),
    links: erasedLinks(qc, erased),
  }))

  // What D5 counts as a record the erasure removes: never a note, a task or another record D5 itself judges (one pass).
  const targets = new Set<string>([
    ...contactIds.map((i) => key('contacts', i)),
    ...identityIds.map((i) => key('identities', i)),
    ...required.map((r) => key(r.type, r.id)),
    ...threads.erase.map((i) => key('threads', i)),
    ...logged.erase.map((i) => key('interactions', i)),
    ...meetings.erase.map((i) => key('calendar_events', i)),
    ...rowsOf<{ id: string }>(parts, 'interactions').map((r) => key('interactions', r.id)),
    ...rowsOf<{ id: string }>(parts, 'files').map((r) => key('files', r.id)),
  ])
  const targetIds = [...targets].map((t) => t.slice(t.indexOf(':') + 1))

  const tables = judgedTables(definitions, references)
  const candidates = rowsOf<RecordRow>(
    await readBatch(read, 'erasure.records', (qc) => ({ records: candidateRecords(qc, tables, targetIds) })),
    'records',
  )
  // D4's records: the contacts and the custom records erased whatever the owner keeps.
  const always = new Set([...contactIds.map((i) => key('contacts', i)), ...required.map((r) => key(r.type, r.id))])
  const around = await readBatch(read, 'erasure.record_references', (qc) => ({
    links: linksOfRecords(
      qc,
      candidates.map((c) => c.id),
    ),
    ...referringRecords(qc, referencing, [...contactIds, ...required.map((r) => r.id), ...candidates.map((c) => c.id)]),
  }))
  const { records: erasedRecords, inbound } = unlessKeptRecords(
    candidates,
    rowsOf<LinkRow>(around, 'links'),
    rowsOf<RecordRow>(around, 'referring'),
    references,
    always,
    targets,
  )
  const ofType = (type: string) => sortedIds(erasedRecords.filter((r) => r.type === type).map((r) => r.id))

  const links = rowsOf<LinkRow & { id: string }>(parts, 'links')
  // What the erasure removes (D4, D5 and the conversations' parts): never kept, and a reference from it is not nulled (921.7).
  const removed = new Set([...targets, ...erasedRecords.map((r) => key(r.type, r.id))])
  const toNull = inbound.toNull.filter((r) => !removed.has(key(r.type, r.id)))
  const unlessKept: ErasureClassification['unless_kept'] = {
    threads: threads.erase,
    interactions: logged.erase,
    notes: ofType('notes'),
    tasks: ofType('tasks'),
    calendar_events: meetings.erase,
    custom_records: erasedRecords.filter((r) => r.type !== 'notes' && r.type !== 'tasks').sort(byTypeThenId),
  }
  const refOf = (record: string): RecordRef => {
    const at = record.indexOf(':')
    return { type: record.slice(0, at), id: record.slice(at + 1) }
  }

  // D8 (b): the other end of each link of a D4 record, and each kept row a reference of which is nulled.
  const linked = [
    ...new Set([
      ...otherEnds(links, new Set(erased.map((r) => key(r.type, r.id)))),
      ...toNull.map((r) => key(r.type, r.id)),
    ]),
  ]
    .filter((record) => !removed.has(record))
    .map(refOf)
  const placed = await readBatch(read, 'erasure.kept', (qc) => threadsOf(qc, linked))
  const threadOf = new Map(
    [
      ...rowsOf<{ id: string; thread_id: string | null }>(placed, 'messages'),
      ...rowsOf<{ id: string; thread_id: string | null }>(placed, 'interactions'),
    ].map((r) => [r.id, r.thread_id]),
  )
  // D8 (a) and (b), each record once (921.4): a message, or an interaction of a thread, is its thread; one of an erased thread is not kept.
  const kept = new Set([
    ...threads.withOthers.map((i) => key('threads', i)),
    ...logged.withOthers.map((i) => key('interactions', i)),
    ...[...keptMeetings].map((i) => key('calendar_events', i)),
  ])
  for (const record of linked) {
    const thread = record.type === 'messages' || record.type === 'interactions' ? threadOf.get(record.id) : null
    if (thread) {
      if (!removed.has(key('threads', thread))) kept.add(key('threads', thread))
    } else if (record.type !== 'messages') kept.add(key(record.type, record.id))
  }

  const ids = (name: string) => sortedIds(rowsOf<{ id: string }>(found, name).map((r) => r.id))
  const count = (name: string) => Number(rowsOf<{ n: number }>(found, name)[0]!.n)
  return {
    person: { contact_id: id, name: named.name, contacts, identities },
    team: sortedIds(team.keys()).map((i) => team.get(i)!),
    outside: sortedIds(outside.keys()).map((i) => outside.get(i)!),
    always: {
      contacts: contactIds,
      identities: identityIds,
      custom_records: required,
      participants: ids('participants'),
      links: sortedIds(links.map((l) => l.id)),
      blocked_senders: ids('blocked'),
      action_requests: ids('anchored'),
    },
    unless_kept: unlessKept,
    attendees_cleared: attendeesCleared,
    kept: [...kept].map(refOf).sort(byTypeThenId),
    kept_counts: { action_requests: count('requests'), action_executions: count('executions') },
    references_to_null: toNull,
    blockers: {
      archived_references: inbound.blocked,
      connections: rowsOf<{ identity_id: string; connection_id: string }>(found, 'connections').map(
        ({ identity_id, connection_id }) => ({ identity_id, connection_id }),
      ),
    },
  }
}
