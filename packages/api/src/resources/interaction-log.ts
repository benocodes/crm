import { sql, type Expression, type SqlBool } from 'kysely'
import {
  UnitDriftError,
  assertStep,
  codecs,
  defineOperation,
  exactly,
  jsonRows,
  readAll,
  readMaybe,
  step,
  ts,
  unit,
  type PreparedOperation,
  type QueryContext,
  type Row,
} from '@vibase/storage'
import { ApiError } from '../errors.js'
import { eventStatement } from '../outbox.js'
import { afterOf, beforeRead, receipt, resultStep, toRecord } from '../storage/crud.js'
import type { PreparedEnv, PreparedResource } from '../storage/definition.js'
import { canonicalId, checkCreateOnly } from '../storage/prepare.js'
import { parseInput } from './define.js'

// The writes of a `logged` interaction, each one unit: `interactions.create` ([[CORE847]], [[CORE135]] D4 to D8, D10) and `interactions.update`
// ([[CORE848]] D9, D10). Hand-written programs because the generic ones write no child rows (and the generic create has no `ON CONFLICT`).

/** The clock may run ahead of the caller's by this much; later is a plan, not a touch ([[CORE135]] D5). */
const FUTURE_ALLOWANCE_MS = 5 * 60 * 1000

type Participant = { identity_id: string; role: 'from' | 'to' | 'cc' | 'bcc' }

const invalid = (message: string) => new ApiError(400, 'validation_error', message)

/** The stored form of `occurred_at` (UTC milliseconds), refused when it is later than the unit's clock plus the allowance. */
function occurredAt(env: PreparedEnv, input: string): string {
  const at = new Date(input)
  // An offset can push the first or last year out of the four digits the column's CHECK reads.
  if (!/^\d{4}-/.test(Number.isNaN(at.getTime()) ? '' : at.toISOString())) throw invalid('occurred_at: out of range')
  if (at.getTime() > env.now.getTime() + FUTURE_ALLOWANCE_MS)
    throw new ApiError(400, 'occurred_in_future', 'occurred_at is more than five minutes in the future')
  return at.toISOString()
}

/** The participants as given: ids lowercased, no `(identity_id, role)` pair twice, with a row id each and the distinct identities. */
function participantSet(env: PreparedEnv, input: unknown) {
  const participants = (input as Participant[]).map((p) => ({
    identity_id: p.identity_id.toLowerCase(),
    role: p.role,
  }))
  const pairs = new Set<string>()
  for (const p of participants) {
    const pair = `${p.identity_id} ${p.role}`
    if (pairs.has(pair)) throw invalid(`participants: identity ${p.identity_id} is given twice with the role ${p.role}`)
    pairs.add(pair)
  }
  return {
    identityIds: [...new Set(participants.map((p) => p.identity_id))],
    rows: participants.map((p) => ({ id: env.newId(), ...p })),
  }
}
type ParticipantSet = ReturnType<typeof participantSet>

/** The one predicate of "these identities are live", for the plan read and the commit guards alike. */
const liveParticipants = (qc: QueryContext, set: ParticipantSet) =>
  qc.db
    .selectFrom('identities')
    .where('identities.deleted_at', 'is', null)
    .where('identities.id', 'in', (eb) =>
      eb
        .selectFrom(
          jsonRows(
            qc,
            'r',
            { identity_id: 'uuid' },
            set.identityIds.map((identity_id) => ({ identity_id })),
          ),
        )
        .select(sql<string>`${sql.ref('r.identity_id')}`.as('identity_id')),
    )

const participantsRead = (qc: QueryContext, set: ParticipantSet) =>
  readAll(liveParticipants(qc, set).select(['identities.id', 'identities.own']))

/** The plan refusals of a participant list: every identity live, and at least one not our own ([[CORE135]] D5). */
function checkParticipants(set: ParticipantSet, found: readonly Row[]): void {
  const live = new Map(found.map((r) => [String(r.id), r.own === true || r.own === 1]))
  const absent = set.identityIds.find((i) => !live.has(i))
  if (absent !== undefined)
    throw new ApiError(400, 'invalid_reference', `participants: identity ${absent} does not exist`)
  if ([...live.values()].every((own) => own))
    throw new ApiError(400, 'needs_counterpart', 'participants: at least one identity must not be one of your own')
}

/** The commit guards of a participant list ([[CORE135]] D5, 847.2): every identity still live, and one of them still not our own. */
const participantGuards = (qc: QueryContext, set: ParticipantSet) => [
  assertStep(
    qc,
    sql<SqlBool>`${liveParticipants(qc, set).select((eb) => eb.fn.countAll().as('n'))} = ${set.identityIds.length}`,
  ),
  assertStep(
    qc,
    sql<SqlBool>`exists ${liveParticipants(qc, set).where('identities.own', '=', false).select('identities.id')}`,
  ),
]

/** The participant rows of the interaction, in the order given, with a null `name` ([[CORE135]] D6). */
function insertParticipants(qc: QueryContext, env: PreparedEnv, id: string, at: string, set: ParticipantSet) {
  const rows = jsonRows(qc, 'r', { id: 'uuid', identity_id: 'uuid', role: 'text' }, set.rows)
  return qc.db
    .insertInto('interaction_participants')
    .columns(['id', 'created_at', 'created_by', 'interaction_id', 'identity_id', 'role', 'name'])
    .expression((eb) =>
      eb
        .selectFrom(rows)
        .select([
          sql<string>`${sql.ref('r.id')}`.as('id'),
          sql<string>`${at}`.as('created_at'),
          sql<string>`${env.actor.id}`.as('created_by'),
          sql<string>`${id}`.as('interaction_id'),
          sql<string>`${sql.ref('r.identity_id')}`.as('identity_id'),
          sql<Participant['role']>`${sql.ref('r.role')}`.as('role'),
          sql<null>`null`.as('name'),
        ])
        .orderBy(sql`${sql.ref('r.ord')}`),
    )
}

/** Another writer holds `(channel, external_ref)` ([[CORE135]] D7). */
const exists = (channel: string, id: unknown) =>
  new ApiError(
    409,
    'interaction_exists',
    `an interaction with this external_ref already exists on ${channel} (${String(id)})`,
  )

export function logInteraction<R extends { id: string }>(
  def: PreparedResource<PreparedResource['table'], R>,
  env: PreparedEnv,
  input: unknown,
): PreparedOperation<R> {
  // Not `prepareCreate`: its timestamp codec refuses a form the schema accepts (no seconds) with an error that is not a 400.
  const parsed = parseInput(def.create!, input)
  const occurred = occurredAt(env, parsed.occurred_at as string)
  const participants = participantSet(env, parsed.participants)
  const kind = parsed.kind as string
  const channel = parsed.channel as string
  const externalRef = (parsed.external_ref as string | undefined) ?? null
  const id = env.newId()
  const eventId = env.newId()
  const at = codecs.timestamp.write(env.now)

  const winner = (qc: QueryContext) =>
    qc.db
      .selectFrom('interactions')
      .select('interactions.id')
      .where('interactions.channel', '=', channel as never)
      .where('interactions.external_ref', '=', externalRef)
      .where('interactions.deleted_at', 'is', null)
      .limit(1)

  return defineOperation<R>({
    name: `${def.name}.create`,
    mutates: true,
    reads: (qc) => ({
      identities: participantsRead(qc, participants),
      ...(externalRef === null ? {} : { winner: readMaybe(winner(qc)) }),
    }),
    build: (found, qc) => {
      checkParticipants(participants, found.all('identities'))
      const existing = externalRef === null ? null : found.maybe('winner')
      if (existing) throw exists(channel, existing.id)

      const insert = qc.db
        .insertInto('interactions')
        .values({
          id,
          kind: kind as never,
          channel: channel as never,
          direction: parsed.direction as 'inbound' | 'outbound',
          occurred_at: occurred,
          origin: 'logged',
          summary: (parsed.summary as string | undefined) ?? null,
          external_ref: externalRef,
          thread_id: null,
          message_id: null,
          created_by: env.actor.id,
          created_at: at,
          updated_at: at,
        })
        // The partial unique index of (channel, external_ref) ([[CORE135]] D7): a racing loser inserts no row, never a constraint error (invariant 3).
        .onConflict((oc) =>
          oc
            .columns(['channel', 'external_ref'])
            .where('external_ref', 'is not', null)
            .where('deleted_at', 'is', null)
            .doNothing(),
        )
      return unit({
        steps: [
          ...participantGuards(qc, participants),
          // No row inserted means another writer took the pair since the plan read: the unit aborts as drift, and the operation's second plan reads the winner (`replanOnDrift`).
          ...exactly(qc, step(insert, 'first-mutation'), 1),
          step(insertParticipants(qc, env, id, at, participants)),
          step(
            eventStatement(qc, {
              id: eventId,
              at,
              actorId: env.actor.id,
              type: `${def.eventName}.created`,
              resourceType: def.eventName,
              resourceId: id,
              before: null,
              after: afterOf(def),
            }),
            'first-event',
          ),
          resultStep(def, qc, env, id, eventId),
        ],
        events: [receipt(def, eventId, 'created', id)],
        decode: (rows) => {
          if (rows.length === 0) throw new UnitDriftError(`${def.name}.create`)
          return toRecord(def, rows[0]!)
        },
      })
    },
  })
}

type Patch = {
  kind?: string
  channel?: string
  direction?: 'inbound' | 'outbound'
  occurred_at?: string
  participants?: Participant[]
  summary?: string | null
}

/**
 * `interactions.update` ([[CORE848]], [[CORE135]] D9): patches a `logged` row, replaces its participants when given, and emits one
 * `interaction.updated`. One assertion holds the row (live, unchanged since the plan read, and logged) before anything is written, so a
 * drifted unit writes nothing; a drift is `409 conflict`, as for every update.
 */
export function updateLoggedInteraction<R extends { id: string }>(
  def: PreparedResource<PreparedResource['table'], R>,
  env: PreparedEnv,
  rawId: string,
  input: unknown,
): PreparedOperation<R> {
  checkCreateOnly(def, input)
  const parsed = parseInput(def.update!, input) as Patch
  if (Object.keys(parsed).length === 0) throw invalid('at least one field to change is required')
  const { participants: given, occurred_at, ...columns } = parsed
  const occurred = occurred_at === undefined ? {} : { occurred_at: occurredAt(env, occurred_at) }
  const replacement = given === undefined ? null : participantSet(env, given)
  const id = canonicalId(def, rawId)
  const eventId = env.newId()
  const at = codecs.timestamp.write(env.now)
  const holdOf = (qc: QueryContext) => def.hold!({ qc, env, op: 'update', id, values: columns })
  const channel = parsed.channel

  // A new channel can meet another live row holding this row's `external_ref` ([[CORE135]] D7); a racing writer is stopped by the unique index.
  const winner = (qc: QueryContext) =>
    qc.db
      .selectFrom('interactions')
      .select('interactions.id')
      .where('interactions.channel', '=', channel as never)
      .where('interactions.id', '<>', id)
      .where('interactions.deleted_at', 'is', null)
      .where('interactions.external_ref', '=', (eb) =>
        eb.selectFrom('interactions as mine').select('mine.external_ref').where('mine.id', '=', id),
      )
      .limit(1)

  return defineOperation<R>({
    name: `${def.name}.update`,
    mutates: true,
    reads: (qc) => ({
      before: beforeRead(def, qc, env, id),
      hold: holdOf(qc).read,
      ...(replacement ? { identities: participantsRead(qc, replacement) } : {}),
      ...(channel === undefined ? {} : { winner: readMaybe(winner(qc)) }),
    }),
    build: (found, qc) => {
      const row = found.maybe('before')
      if (!row) throw new ApiError(404, 'not_found', `${def.eventName} not found`)
      const { __stamp, ...rest } = row as Record<string, unknown>
      const before = toRecord(def, rest)
      const hold = holdOf(qc)
      hold.refuse(found.maybe('hold'))
      if (replacement) checkParticipants(replacement, found.all('identities'))
      const existing = channel === undefined ? null : found.maybe('winner')
      if (existing) throw exists(channel!, existing.id)

      const unchanged = qc.db
        .selectFrom('interactions')
        .select('interactions.id')
        .where('interactions.id', '=', id)
        .where('interactions.deleted_at', 'is', null)
        .where(sql<SqlBool>`${ts.exact(qc, 'interactions.updated_at')} = ${String(__stamp)}`)
        .where(hold.guard(before as Record<string, unknown>)!)
      const update = qc.db
        .updateTable('interactions')
        .set({ ...columns, ...occurred, updated_at: at } as never)
        .where('interactions.id', '=', id)

      return unit({
        steps: [
          ...(replacement ? participantGuards(qc, replacement) : []),
          assertStep(qc, sql<SqlBool>`exists ${unchanged}`),
          ...(replacement
            ? [
                step(qc.db.deleteFrom('interaction_participants').where('interaction_id', '=', id)),
                step(insertParticipants(qc, env, id, at, replacement)),
              ]
            : []),
          step(update, 'first-mutation', { expect: 'affected' }),
          step(
            eventStatement(qc, {
              id: eventId,
              at,
              actorId: env.actor.id,
              type: `${def.eventName}.updated`,
              resourceType: def.eventName,
              resourceId: id,
              before: before as Record<string, unknown>,
              after: afterOf(def),
            }),
            'first-event',
          ),
          resultStep(def, qc, env, id, eventId),
        ],
        events: [receipt(def, eventId, 'updated', id)],
        decode: (rows) => {
          if (rows.length === 0) throw new UnitDriftError(`${def.name}.update`)
          return toRecord(def, rows[0]!)
        },
      })
    },
  })
}
