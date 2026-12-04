// [[CORE876]] ([[CORE875]] D1 to D6, 876.2 to 876.7): the erasure classifier. Given one contact it answers who the person is, who the team is, and which records an erasure
// always removes, removes unless the owner keeps them, and keeps (counted). A wrong answer here later means a wrong, irreversible deletion, so when a rule leaves room the record
// is NOT listed for erasure.
//
// It is a READ over the D1 binding and writes nothing: no row, no event. Nothing outside tests calls it yet (`classify-callers.test.ts`; #882's `erasures.preview` is the first).
// It is not a snapshot: it reads in a few batches, and the engine (#878) judges again by rule inside the unit that removes.
//
// Bounded on D1 (876.6): for one schema it sends the same statements whatever the person holds; every set read by an earlier batch travels as ONE JSON parameter; nothing is
// refused for size. All custom tables are read by one statement each way (D4, D5) as a nested `UNION ALL`, because D1 allows 5 terms in one compound SELECT.
import { sql, type Expression, type Kysely, type SqlBool } from 'kysely'
import {
  defineOperation,
  execute,
  jsonRows,
  memberOf,
  readAll,
  readMaybe,
  unit,
  type D1Binding,
  type Found,
  type QueryContext,
  type Read,
} from '@vibase/storage'
import { ApiError } from '../errors.js'
import { contactReferencesOf } from '../identity/merge.js'
import type { AnyResource } from '../registry.js'
import type { BuiltInLookup } from '../resources/built-ins.js'
import { notes } from '../resources/notes.js'
import type { ReferenceTarget } from '../storage/definition.js'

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
  /** D4. `action_requests` are the ones whose `contact_id` an erasure sets to null. */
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
    custom_records: RecordRef[]
  }
  /** D6. */
  kept_counts: { threads: number; interactions: number; action_requests: number; action_executions: number }
  /** D28 (c): declared references from a row D4 does not erase to a record it does. */
  references_to_null: { type: string; id: string; field: string; target: RecordRef }[]
  /** D27 (b), D29: what stands in the way of the erasure. */
  blockers: {
    archived_references: { object: string; field: string; count: number }[]
    connections: { identity_id: string; connection_id: string }[]
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** D1 limits a function's arguments, so a row's references come back as this many JSON arrays of this many columns (a declaration has at most 90 fields). */
const REF_ARRAYS = 3
const REF_ARRAY_SIZE = 30
/** D1's most terms in one compound SELECT. */
const UNION_TERMS = 5

// Custom tables are not members of the typed schema, so their statements are built untyped.
type Loose = Kysely<any>
const loose = (qc: QueryContext): Loose => qc.db as never as Loose

const key = (type: string, id: string) => `${type}:${id}`
const chunks = <T>(values: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(values.length / size) }, (_, i) => values.slice(i * size, (i + 1) * size))
const rowsOf = <T>(found: Found, name: string) => found.all(name) as unknown as T[]
const sortedIds = (ids: Iterable<string>) => [...new Set(ids)].sort()
const byTypeThenId = (a: RecordRef, b: RecordRef) => (key(a.type, a.id) < key(b.type, b.id) ? -1 : 1)

/** One batch of reads: a unit with no statement of its own. */
async function readBatch(
  binding: D1Binding,
  name: string,
  reads: (qc: QueryContext) => Record<string, Read>,
): Promise<Found> {
  const operation = defineOperation<Found>({
    name,
    mutates: false,
    reads,
    build: (found) => unit({ steps: [], events: [], decode: () => found }),
  })
  return (await execute(binding, { kind: 'internal', organizationId: binding.organizationId }, operation)).value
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
function unionOf(db: Loose, terms: any[]): any {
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
    // The named contact and everything merged into it, transitively; soft deletion is not looked at.
    contacts: readAll(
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
        .select(['contacts.id', 'contacts.name'])
        .orderBy('contacts.id'),
    ),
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
const EXECUTION_TEXT = ['arguments', 'resolution']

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

interface RecordTable {
  table: string
  /** Every declared reference to a record. A principal (an assignee, an owner) is not a record about anyone (876.11). */
  references: { column: string; target: string }[]
}

const recordTable = (def: AnyResource): RecordTable => ({
  table: String(def.table),
  references: Object.entries((def.references ?? {}) as Record<string, ReferenceTarget | undefined>).flatMap(
    ([column, ref]) => (ref && ref.table !== 'principals' ? [{ column, target: ref.table as string }] : []),
  ),
})

/**
 * D4: the custom records whose REQUIRED reference to contacts names one of them, live or soft-deleted. Built from the merge catalog of references to
 * contacts; a built-in's extension reference is nullable in its table, so it is never one.
 */
function requiredRecords(
  qc: QueryContext,
  { builtIns, definitions }: ErasureDefinitions,
  contactIds: readonly string[],
): Record<string, Read> {
  const required = new Map<string, string[]>()
  for (const entry of contactReferencesOf([builtIns.companies, builtIns.deals, builtIns.tasks, ...definitions])) {
    if (entry.def.declaration?.fields[entry.column]?.required !== true) continue
    required.set(entry.table, [...(required.get(entry.table) ?? []), entry.column])
  }
  if (required.size === 0) return {}
  // The terms are built from a handle with no `with`: Kysely would repeat the clause inside each of them.
  const db = loose(qc)
  const terms = [...required].map(([table, columns]) =>
    db
      .selectFrom(table)
      .select([sql.lit(table).as('type'), `${table}.id`])
      .where((eb: any) =>
        anyOf(
          eb,
          columns.map((c) => eb(`${table}.${c}`, 'in', eb.selectFrom('people').select('people.id'))),
        ),
      ),
  )
  const outer = db.with('people', () => setOf(qc, contactIds))
  return { required: readAll(outer.selectFrom(unionOf(db, terms).as('r')).selectAll()) }
}

interface CandidateRow {
  type: string
  id: string
  deleted_at: string | null
  r0: string
  r1: string
  r2: string
}

/**
 * Every note, task and custom record that points at a target, by a link (live or soft-deleted) or by a reference column: the only ones D5 can erase.
 * One statement over all those tables, each row with all its references.
 */
function candidateRecords(qc: QueryContext, tables: readonly RecordTable[], targets: readonly string[]): Read {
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
  const terms = tables.map(({ table, references }) => {
    const arrays = chunks(references, REF_ARRAY_SIZE)
    return db
      .selectFrom(table)
      .select([
        sql.lit(table).as('type'),
        `${table}.id`,
        `${table}.deleted_at`,
        ...Array.from({ length: REF_ARRAYS }, (_, i) =>
          sql<string>`json_array(${sql.join((arrays[i] ?? []).map((r) => sql.ref(`${table}.${r.column}`)))})`.as(
            `r${i}`,
          ),
        ),
      ])
      .where((eb: any) =>
        anyOf(eb, [
          eb(`${table}.id`, 'in', eb.selectFrom('linked').select('linked.id')),
          ...references.map((r) => eb(`${table}.${r.column}`, 'in', eb.selectFrom('targets').select('targets.id'))),
        ]),
      )
  })
  return readAll(outer.selectFrom(unionOf(db, terms).as('c')).selectAll())
}

interface LinkRow {
  a_type: string
  a_id: string
  b_type: string
  b_id: string
  deleted_at: string | null
}

/** Every association of these records, live or soft-deleted. */
const linksOfRecords = (qc: QueryContext, ids: readonly string[]): Read => {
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
 * A live record is judged by its live links, a soft-deleted one by all its links. `targets` never holds another candidate.
 */
function judgeRecords(
  candidates: readonly CandidateRow[],
  links: readonly LinkRow[],
  tables: readonly RecordTable[],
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
  const referencesOf = new Map(tables.map((t) => [t.table, t.references]))
  return candidates.flatMap((row) => {
    const record = key(row.type, row.id)
    // A record D4 always erases is not listed again.
    if (targets.has(record)) return []
    const live = row.deleted_at === null
    const values = [row.r0, row.r1, row.r2].flatMap((json) => JSON.parse(json) as (string | null)[])
    const pointers = [
      ...(linksBy.get(record) ?? []).filter((l) => !live || l.live).map((l) => l.other),
      ...referencesOf
        .get(row.type)!
        .flatMap((ref, i) => (values[i] === null ? [] : [key(ref.target, values[i] as string)])),
    ]
    const erased = pointers.length > 0 && pointers.every((p) => targets.has(p))
    return erased ? [{ type: row.type, id: row.id }] : []
  })
}

// ---- the classifier ------------------------------------------------------------------------------

/**
 * Classifies what erasing `contactId` would do. Refuses `404 not_found` for an unknown id and `409 contact_merged`, naming the survivor, for a contact
 * that was merged into another.
 */
export async function classifyErasure(
  binding: D1Binding,
  contactId: string,
  definitions: ErasureDefinitions,
): Promise<ErasureClassification> {
  const id = contactId.toLowerCase()
  const notFound = () => new ApiError(404, 'not_found', 'contact not found')
  if (!UUID.test(id)) throw notFound()

  const subject = await readBatch(binding, 'erasure.subject', (qc) => subjectReads(qc, id))
  const named = subject.maybe('named') as { name: string | null; merged_into_id: string | null } | null
  if (!named) throw notFound()
  if (named.merged_into_id !== null) {
    const [survivor] = rowsOf<{ id: string }>(subject, 'survivor')
    throw new ApiError(409, 'contact_merged', `this contact was merged into ${survivor!.id}; erase that contact`)
  }
  const contacts = rowsOf<{ id: string; name: string | null }>(subject, 'contacts')
  const contactIds = contacts.map((c) => c.id)

  const identities = rowsOf<{ id: string; kind: string; value: string }>(
    await readBatch(binding, 'erasure.identities', (qc) => ({
      identities: readAll(
        qc.db
          .selectFrom('identities')
          .select(['identities.id', 'identities.kind', 'identities.value'])
          .where(memberOf(qc, 'identities', 'contact_id', contactIds))
          .orderBy('identities.id'),
      ),
    })),
    'identities',
  )
  const identityIds = identities.map((i) => i.id)
  const emails = identities.filter((i) => i.kind === 'email').map((i) => i.value)

  const found = await readBatch(binding, 'erasure.direct', (qc) => ({
    participants: readAll(
      qc.db
        .selectFrom('interaction_participants')
        .select('interaction_participants.id')
        .where(memberOf(qc, 'interaction_participants', 'identity_id', identityIds)),
    ),
    threads: readAll(participantsOf(qc, 'thread', identityIds)),
    logged: readAll(participantsOf(qc, 'logged', identityIds)),
    // D4: live links with an erased contact or identity at either end.
    links: readAll(
      qc.db
        .selectFrom('associations')
        .select('associations.id')
        .where('associations.deleted_at', 'is', null)
        .where((eb) =>
          eb.or(
            (
              [
                ['contacts', contactIds],
                ['identities', identityIds],
              ] as const
            ).flatMap(([type, ids]) => [
              eb.and([eb('associations.a_type', '=', type), memberOf(qc, 'associations', 'a_id', ids)]),
              eb.and([eb('associations.b_type', '=', type), memberOf(qc, 'associations', 'b_id', ids)]),
            ]),
          ),
        ),
    ),
    // 876.7: every address row with the value of an erased email identity, whatever connection and soft-deleted or not.
    blocked: readAll(
      qc.db
        .selectFrom('blocked_senders')
        .select('blocked_senders.id')
        .where('blocked_senders.kind', '=', 'address')
        .where(memberOf(qc, 'blocked_senders', 'value', emails)),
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
  const team = new Map([...threads.team, ...logged.team].map((t) => [t.identity_id, t]))
  const outside = new Map([...threads.outside, ...logged.outside].map((o) => [o.identity_id, o]))
  const required = rowsOf<RecordRef>(found, 'required')
    .map(({ type, id }) => ({ type, id }))
    .sort(byTypeThenId)

  // A conversation is the whole thread (D5): its interactions and its files go with it, so a record pointing at one points at an erased record (876.10).
  const parts = await readBatch(binding, 'erasure.conversations', (qc) => ({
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
  }))

  // What D5 counts as a record the erasure removes: never a note, a task or another record D5 itself judges (one pass).
  const targets = new Set<string>([
    ...contactIds.map((i) => key('contacts', i)),
    ...identityIds.map((i) => key('identities', i)),
    ...required.map((r) => key(r.type, r.id)),
    ...threads.erase.map((i) => key('threads', i)),
    ...logged.erase.map((i) => key('interactions', i)),
    ...rowsOf<{ id: string }>(parts, 'interactions').map((r) => key('interactions', r.id)),
    ...rowsOf<{ id: string }>(parts, 'files').map((r) => key('files', r.id)),
  ])
  const targetIds = [...targets].map((t) => t.slice(t.indexOf(':') + 1))

  const tables = [notes as AnyResource, definitions.builtIns.tasks, ...definitions.definitions].map(recordTable)
  const candidates = rowsOf<CandidateRow>(
    await readBatch(binding, 'erasure.records', (qc) => ({ records: candidateRecords(qc, tables, targetIds) })),
    'records',
  )
  const links = rowsOf<LinkRow>(
    await readBatch(binding, 'erasure.record_links', (qc) => ({
      links: linksOfRecords(
        qc,
        candidates.map((c) => c.id),
      ),
    })),
    'links',
  )
  const erasedRecords = judgeRecords(candidates, links, tables, targets)
  const ofType = (type: string) => sortedIds(erasedRecords.filter((r) => r.type === type).map((r) => r.id))

  const ids = (name: string) => sortedIds(rowsOf<{ id: string }>(found, name).map((r) => r.id))
  const count = (name: string) => Number(rowsOf<{ n: number }>(found, name)[0]!.n)
  return {
    person: { contact_id: id, name: named.name, contacts, identities },
    team: sortedIds(team.keys()).map((i) => team.get(i)!),
    outside: sortedIds(outside.keys()).map((i) => outside.get(i)!),
    always: {
      contacts: contactIds,
      identities: identityIds,
      participants: ids('participants'),
      links: ids('links'),
      blocked_senders: ids('blocked'),
      custom_records: required,
      action_requests: ids('anchored'),
    },
    unless_kept: {
      threads: threads.erase,
      interactions: logged.erase,
      notes: ofType('notes'),
      tasks: ofType('tasks'),
      custom_records: erasedRecords.filter((r) => r.type !== 'notes' && r.type !== 'tasks').sort(byTypeThenId),
    },
    kept_counts: {
      threads: threads.withOthers.length,
      interactions: logged.withOthers.length,
      action_requests: count('requests'),
      action_executions: count('executions'),
    },
    references_to_null: [],
    blockers: { archived_references: [], connections: [] },
  }
}
