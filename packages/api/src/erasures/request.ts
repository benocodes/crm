// [[CORE898]] ([[CORE875]] D10, D12, D13 as amended by 898.2; 898.3 to 898.7): `erasures.create`, the request that makes an erasure reachable. DESTRUCTIVE and
// irreversible in effect: the record it queues is what the job runner removes a person by (`engine.ts`). A workspace owner in a signed-in session (`sessionOnly`
// and the owner check) confirms one of the person's addresses against the counts they were shown. One unit soft-deletes the person's live contacts and
// identities, with the delete events their own delete programs render, and inserts the queued record.
//
// It does NOT call `contacts.delete`: that program cascades the contact's live links, and the engine judges D5 and D8 (b) over live links, so the person's
// links stay live until the engine's link phase. Nothing is kicked after the commit (879.1): the minute cron claims the record.
//
// The classifier reads in several batches and cannot run inside one unit, so the person is read first, before the recompute, and the unit asserts at commit that
// their contacts (the merge closure, as it is then) and the identities on them are exactly those, every column. On a conflict with another request, the insert
// does nothing (the one unfinished erasure per contact is the partial unique index's) and the unit aborts as drift too.
import { sql, type Kysely, type SqlBool } from 'kysely'
import { z } from 'zod'
import {
  assertStep,
  codecs,
  defineOperation,
  exactly,
  memberOf,
  readAll,
  recordColumns,
  step,
  unit,
  type ColumnKind,
  type EventReceipt,
  type Row,
  type Step,
} from '@vibase/storage'
import { asciiLower } from '../ascii.js'
import { ApiError } from '../errors.js'
import { eventSetStatement, eventStatement } from '../outbox.js'
import type { PrepareContext, TenantOperation } from '../registry.js'
import { parseInput } from '../resources/define.js'
import { erasures, type ErasureRecord } from '../resources/erasures.js'
import { identities } from '../resources/identities.js'
import { afterOf, columnsOf, receipt, toRecord } from '../storage/crud.js'
import { columnKindsOf, physicalTable, type PreparedEnv, type PreparedResource } from '../storage/definition.js'
import { classifyErasure, mergeClosure, type ErasureClassification, type ErasureDefinitions } from './classify.js'
import { LEFT_TO_YOU, OUT_OF_REACH } from './descriptions.js'
import { fingerprint, unchanged } from './guards.js'
import { countsOf, previewOperation, previewSchema, requireWorkspaceOwner, wire } from './preview.js'

/** As many entries as the preview lists of one type (875.75). */
const MAX_CHOICES = 500

const choice = z.strictObject({
  type: z.string().describe('The record type, as the preview names it.'),
  id: z.string(),
})
const choices = z
  .array(choice)
  .max(MAX_CHOICES)
  .refine((list) => new Set(list.map(entryKey)).size === list.length, 'an entry is given twice')

const body = z.strictObject({
  contact_id: z.string().describe('The contact to erase, live or deleted: the one that was previewed.'),
  confirm: z
    .string()
    .describe(
      "One of the person's addresses as the preview lists them, typed to confirm (their contact id when they have none). ASCII case is ignored; nothing is trimmed.",
    ),
  keep: choices.describe(
    "Items of the preview's erase lists with keepable true, to keep instead. Up to 500, each once.",
  ),
  erase: choices.describe(
    "Items of the preview's review lists with erasable true, to erase as well. Up to 500, each once.",
  ),
  expected_counts: z
    .record(z.string(), z.number().int().nonnegative())
    .describe("The preview's counts, as shown to the person who confirms."),
})
type Body = z.infer<typeof body>
type Choice = z.infer<typeof choice>

function entryKey({ type, id }: { type: string; id: string }) {
  return `${type}:${id.toLowerCase()}`
}

const DESCRIPTION = [
  "Irreversible. Erases one person: their contact (and every contact merged into it), their addresses, what is only about them and what you mark, with the copies in events. Preview first with erasures.preview and send back its counts. At once the person's contacts and addresses are deleted (they leave every list and search); the rest is removed in the background. Answers 202 with the erasures record (queued); read erasures.get to follow it. While an erasure of the contact is unfinished, asking again answers with that record.",
  "Who may call it: a workspace owner, a person in a signed-in session, with contacts:write. Refusals, none of which writes anything: 401 without a credential; agents (API keys and agent accounts) 403 user_required; MCP connectors and the vibase CLI, like every token issued to an OAuth client, 403 session_required; a member who is not a workspace owner 403 owner_required; 400 validation_error; 404 not_found for an unknown contact; 409 contact_merged, naming the survivor; 409 archived_reference and 409 identity_in_use, naming what the preview's blockers name; 400 confirmation_mismatch; 409 preview_changed, with the new preview in error.preview, when the counts differ or the person changed while the request ran; 400 invalid_selection, listing in error.entries each entry of keep or erase that is not a listed item that may be chosen. It cannot be proposed. On an instance with no signed-in people (--auth none) it is unavailable.",
  OUT_OF_REACH,
  LEFT_TO_YOU,
].join(' ')

/** A refusal that carries what the page needs beside the code and the message. */
class DetailedRefusal extends ApiError {
  constructor(
    status: 400 | 409,
    code: string,
    message: string,
    private readonly extra: Record<string, unknown>,
  ) {
    super(status, code, message)
  }
  override toBody() {
    return { error: { code: this.code, message: this.message, ...this.extra } }
  }
}

/** 898.5: the contact's erasure that is not done, if there is one. */
async function unfinishedOf(ctx: PrepareContext, contactId: string): Promise<ErasureRecord | null> {
  return ctx.read(
    defineOperation<ErasureRecord | null>({
      name: 'erasures.create.unfinished',
      mutates: false,
      reads: (qc) => ({
        unfinished: readAll(
          qc.db
            .selectFrom('erasures')
            .select(columnsOf(erasures).map((c) => sql.ref(`erasures.${c}`).as(c)))
            .where('erasures.contact_id', '=', contactId)
            .where('erasures.status', '<>', 'done'),
        ),
      }),
      build: (found) => {
        const [row] = found.all('unfinished')
        const record = row ? (toRecord(erasures, row as Row) as unknown as ErasureRecord) : null
        return unit({ steps: [], events: [], decode: () => record })
      },
    }),
  )
}

// ---- the person as read ---------------------------------------------------------------------------------

/** One of the person's rows: as its delete event's `before` shows it, whether it is live, and the guard's text of every column. */
interface Subject {
  record: Record<string, unknown>
  live: boolean
  fp: string
}
interface Person {
  contacts: Subject[]
  identities: Subject[]
}

type Loose = Kysely<any>
const loose = (qc: { db: unknown }) => qc.db as Loose

/** The merge closure's contacts and the identities on them, as the database has them at the time of the query. */
function subjectsOf(qc: { db: unknown }, contactId: string) {
  const db = loose(qc)
  return {
    contacts: () => mergeClosure(db, contactId),
    identities: () =>
      db
        .selectFrom('identities')
        .where('identities.contact_id', 'in', mergeClosure(db, contactId).select('contacts.id')),
  }
}

/** Every column the definition knows, `deleted_at` and the extension fields included. */
const textOf = (def: PreparedResource) => fingerprint(def.table, Object.keys(columnKindsOf(def)))

async function readPerson(ctx: PrepareContext, definitions: ErasureDefinitions, contactId: string): Promise<Person> {
  const { contacts } = definitions.builtIns
  return ctx.read(
    defineOperation<Person>({
      name: 'erasures.create.person',
      mutates: false,
      reads: (qc) => {
        const of = (def: PreparedResource, query: any) =>
          readAll(
            query
              .select([
                ...recordColumns(
                  qc,
                  physicalTable(def),
                  columnsOf(def),
                  '',
                  columnKindsOf(def) as Record<string, ColumnKind>,
                ),
                sql<number>`${sql.ref(`${def.table}.deleted_at`)} is null`.as('__live'),
                textOf(def).as('__fp'),
              ])
              .orderBy(`${def.table}.id`),
          )
        const subjects = subjectsOf(qc, contactId)
        return { contacts: of(contacts, subjects.contacts()), identities: of(identities, subjects.identities()) }
      },
      build: (found) => {
        const of = (def: PreparedResource, name: string): Subject[] =>
          (found.all(name) as unknown as Row[]).map(({ __live, __fp, ...row }) => ({
            record: toRecord(def, row as Row) as unknown as Record<string, unknown>,
            live: Number(__live) === 1,
            fp: __fp as string,
          }))
        const person = { contacts: of(contacts, 'contacts'), identities: of(identities, 'identities') }
        return unit({ steps: [], events: [], decode: () => person })
      },
    }),
  )
}

// ---- the judgement --------------------------------------------------------------------------------------

/** P2's refusals past the recompute, in order; nothing has been written. */
async function judge(ctx: PrepareContext, definitions: ErasureDefinitions, c: ErasureClassification, asked: Body) {
  const { archived_references, connections } = c.blockers
  if (archived_references.length > 0)
    throw new ApiError(
      409,
      'archived_reference',
      `an archived field still references this person: ${archived_references.map((r) => `${r.object}.${r.field} (${r.count})`).join(', ')}; declare it again and preview again`,
    )
  if (connections.length > 0)
    throw new ApiError(
      409,
      'identity_in_use',
      `a connection uses one of their addresses: ${connections.map((r) => `identity ${r.identity_id} (connection ${r.connection_id})`).join(', ')}; detach the address from the contact, mark it your own and preview again`,
    )
  // P6: one of their values; their contact's id when they have none.
  const values = c.person.identities.map((i) => i.value)
  const accepted = values.length > 0 ? values : [c.person.contact_id]
  const typed = asciiLower(asked.confirm)
  if (!accepted.some((v) => asciiLower(v) === typed))
    throw new ApiError(400, 'confirmation_mismatch', "confirm must be one of the person's addresses")
  if (!sameCounts(countsOf(c, definitions), asked.expected_counts)) throw await previewChanged(ctx, definitions, c)
  const unlisted = unlistedOf(c, definitions, asked)
  if (unlisted.length > 0)
    throw new DetailedRefusal(
      400,
      'invalid_selection',
      'an entry is not an item of the preview that may be chosen: keep takes erase items with keepable true, erase takes review items with erasable true',
      { entries: unlisted },
    )
}

const sameCounts = (a: Record<string, number>, b: Record<string, number>) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.entries(a).every(([k, v]) => Object.hasOwn(b, k) && b[k] === v)

async function previewChanged(ctx: PrepareContext, definitions: ErasureDefinitions, c: ErasureClassification) {
  const preview = previewSchema.parse(await ctx.read(previewOperation(c, definitions)))
  return new DetailedRefusal(
    409,
    'preview_changed',
    'what the erasure would do has changed; nothing was erased. Check the new preview and confirm again',
    { preview },
  )
}

/** P5: the entries that are not on their list of the preview as the wire has it, cut included. */
function unlistedOf(c: ErasureClassification, definitions: ErasureDefinitions, asked: Body) {
  const shown = wire(c, definitions)
  const may = {
    keep: new Set(shown.erase.flatMap((l) => l.items.filter((i) => i.keepable).map((i) => entryKey({ ...l, ...i })))),
    erase: new Set(shown.review.flatMap((l) => l.items.filter((i) => i.erasable).map((i) => entryKey({ ...l, ...i })))),
  }
  return (['keep', 'erase'] as const).flatMap((list) =>
    asked[list].filter((e) => !may[list].has(entryKey(e))).map(({ type, id }) => ({ list, type, id })),
  )
}

// ---- the unit -------------------------------------------------------------------------------------------

function requestUnit(
  env: PreparedEnv,
  definitions: ErasureDefinitions,
  contactId: string,
  person: Person,
  asked: Body,
) {
  const at = codecs.timestamp.write(env.now)
  const id = env.newId()
  const stored = (list: Choice[]) => list.map((e) => ({ type: e.type, id: e.id.toLowerCase() }))
  const ids = (subjects: Subject[]) => subjects.map((s) => s.record.id as string)
  const record: ErasureRecord = {
    id,
    contact_ids: [contactId, ...ids(person.contacts).filter((c) => c !== contactId)],
    identity_ids: ids(person.identities),
    status: 'queued',
    kept: stored(asked.keep),
    erased_from_review: stored(asked.erase),
    created_by: env.actor.id,
    created_at: at,
    updated_at: at,
    finished_at: null,
  }
  const { contacts } = definitions.builtIns
  const gone = [
    { def: contacts, rows: person.contacts },
    { def: identities, rows: person.identities },
  ].map(({ def, rows }) => ({
    def: def as PreparedResource,
    events: rows
      .filter((s) => s.live)
      .map((s) => ({ eventId: env.newId(), resourceId: s.record.id as string, before: s.record })),
  }))
  const eventId = env.newId()
  return defineOperation<ErasureRecord>({
    name: 'erasures.create',
    mutates: true,
    reads: () => ({}),
    build: (_found, qc) => {
      const subjects = subjectsOf(qc, contactId)
      // P3: the guards come first, over the rows as they are before anything is written.
      const steps: Step[] = [
        unchanged(qc, subjects.contacts().select(textOf(contacts).as('fp')), person.contacts),
        unchanged(qc, subjects.identities().select(textOf(identities).as('fp')), person.identities),
      ]
      const events: EventReceipt[] = []
      for (const { def, events: deleted } of gone) {
        if (deleted.length === 0) continue
        const deletedIds = deleted.map((e) => e.resourceId)
        steps.push(
          ...exactly(
            qc,
            step(
              loose(qc)
                .updateTable(def.table)
                .set({ deleted_at: at, updated_at: at })
                .where(memberOf(qc, physicalTable(def) as 'contacts', 'id', deletedIds))
                .where(sql<SqlBool>`${sql.ref(`${def.table}.deleted_at`)} is null`),
            ),
            deleted.length,
          ),
          step(
            eventSetStatement(qc, {
              at,
              actorId: env.actor.id,
              type: `${def.eventName}.deleted`,
              resourceType: def.eventName,
              after: null,
              rows: deleted,
            }),
          ),
        )
        events.push(...deleted.map((e) => receipt(def, e.eventId, 'deleted', e.resourceId)))
      }
      steps.push(
        step(
          qc.db
            .insertInto('erasures')
            .values({
              id,
              contact_id: contactId,
              contact_ids: JSON.stringify(record.contact_ids),
              identity_ids: JSON.stringify(record.identity_ids),
              status: record.status,
              kept: JSON.stringify(record.kept),
              erased_from_review: JSON.stringify(record.erased_from_review),
              created_by: record.created_by,
              created_at: at,
              updated_at: at,
            } as never)
            // P4: a conflict with another request's unfinished erasure inserts nothing, and the assertion below is the drift.
            .onConflict((oc) => oc.doNothing()),
        ),
        step(
          eventStatement(qc, {
            id: eventId,
            at,
            actorId: env.actor.id,
            type: 'erasure.created',
            resourceType: 'erasure',
            resourceId: id,
            before: null,
            after: afterOf(erasures),
          }),
        ),
        assertStep(
          qc,
          sql<SqlBool>`exists ${qc.db.selectFrom('erasures').select('erasures.id').where('erasures.id', '=', id)}`,
        ),
      )
      events.push(receipt(erasures, eventId, 'created', id))
      return unit({ steps, events, decode: () => record })
    },
  })
}

/** The record there already is, as the operation's answer: nothing is written. */
const existing = (record: ErasureRecord) =>
  defineOperation<ErasureRecord>({
    name: 'erasures.create',
    mutates: false,
    reads: () => ({}),
    build: () => unit({ steps: [], events: [], decode: () => record }),
  })

export function erasureCreateOperation(definitions: ErasureDefinitions): TenantOperation {
  const asked = (input: unknown) => {
    const parsed = parseInput(body, input) as Body
    return { parsed, contactId: parsed.contact_id.toLowerCase() }
  }
  return {
    kind: 'tenant',
    surface: 'meta',
    name: 'erasures.create',
    summary: 'Erase a person’s data. Irreversible',
    description: DESCRIPTION,
    tags: ['erasures'],
    method: 'post',
    path: '/erasures',
    scope: { resource: 'contacts', action: 'write' },
    sessionOnly: true,
    proposal: {
      eligible: false,
      reason: "erasing a person's data is a workspace owner's own act and is not proposable",
    },
    // The input is read after the caller is judged (885.3).
    validation: 'handler',
    d1Only: true,
    request: { body },
    response: { status: 202, schema: erasures.record },
    prepare: async (env, input, ctx) => {
      requireWorkspaceOwner(env)
      const { parsed, contactId } = asked(input.body)
      const unfinished = await unfinishedOf(ctx!, contactId)
      if (unfinished) return existing(unfinished)
      // Read before the recompute, so the unit's guard covers everything from here to the commit. An unknown id reads nothing and the classifier refuses it.
      const person = await readPerson(ctx!, definitions, contactId)
      const classification = await classifyErasure(ctx!.read, contactId, definitions)
      await judge(ctx!, definitions, classification, parsed)
      return requestUnit(env, definitions, contactId, person, parsed)
    },
    // The unit wrote nothing: another request queued this erasure first, or the person changed after they were read.
    drifted: async (_env, input, ctx) => {
      const { contactId } = asked(input.body)
      const unfinished = await unfinishedOf(ctx, contactId)
      if (unfinished) return unfinished
      // A contact merged away or gone in between is refused as the recompute refuses it.
      throw await previewChanged(ctx, definitions, await classifyErasure(ctx.read, contactId, definitions))
    },
  }
}
