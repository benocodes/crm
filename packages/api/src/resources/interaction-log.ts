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
  unit,
  type PreparedOperation,
  type QueryContext,
} from '@vibase/storage'
import { ApiError } from '../errors.js'
import { eventStatement } from '../outbox.js'
import { afterOf, receipt, resultStep, toRecord } from '../storage/crud.js'
import type { PreparedEnv, PreparedResource } from '../storage/definition.js'
import { parseInput } from './define.js'

// `interactions.create` ([[CORE847]], [[CORE135]] D4 to D8, D10): one `logged` row, its participants and `interaction.created` in one unit.
// A hand-written program because the generic create writes no child rows and has no `ON CONFLICT`.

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

export function logInteraction<R extends { id: string }>(
  def: PreparedResource<PreparedResource['table'], R>,
  env: PreparedEnv,
  input: unknown,
): PreparedOperation<R> {
  // Not `prepareCreate`: its timestamp codec refuses a form the schema accepts (no seconds) with an error that is not a 400.
  const parsed = parseInput(def.create!, input)
  const occurred = occurredAt(env, parsed.occurred_at as string)
  const participants = (parsed.participants as Participant[]).map((p) => ({
    identity_id: p.identity_id.toLowerCase(),
    role: p.role,
  }))
  const pairs = new Set<string>()
  for (const p of participants) {
    const pair = `${p.identity_id} ${p.role}`
    if (pairs.has(pair)) throw invalid(`participants: identity ${p.identity_id} is given twice with the role ${p.role}`)
    pairs.add(pair)
  }
  const identityIds = [...new Set(participants.map((p) => p.identity_id))]
  const kind = parsed.kind as string
  const channel = parsed.channel as string
  const externalRef = (parsed.external_ref as string | undefined) ?? null
  const id = env.newId()
  const eventId = env.newId()
  const participantRows = participants.map((p) => ({ id: env.newId(), ...p }))
  const at = codecs.timestamp.write(env.now)

  // The one predicate of "these identities are live", for the plan read and the commit guards alike.
  const liveParticipants = (qc: QueryContext) =>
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
              identityIds.map((identity_id) => ({ identity_id })),
            ),
          )
          .select(sql<string>`${sql.ref('r.identity_id')}`.as('identity_id')),
      )
  const missing = (id: string) => new ApiError(400, 'invalid_reference', `participants: identity ${id} does not exist`)
  const needsCounterpart = () =>
    new ApiError(400, 'needs_counterpart', 'participants: at least one identity must not be one of your own')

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
      identities: readAll(liveParticipants(qc).select(['identities.id', 'identities.own'])),
      ...(externalRef === null ? {} : { winner: readMaybe(winner(qc)) }),
    }),
    build: (found, qc) => {
      const live = new Map(found.all('identities').map((r) => [String(r.id), r.own === true || r.own === 1]))
      const absent = identityIds.find((i) => !live.has(i))
      if (absent !== undefined) throw missing(absent)
      if ([...live.values()].every((own) => own)) throw needsCounterpart()
      const existing = externalRef === null ? null : found.maybe('winner')
      if (existing)
        throw new ApiError(
          409,
          'interaction_exists',
          `an interaction with this external_ref already exists on ${channel} (${String(existing.id)})`,
        )

      const holds = (condition: Expression<SqlBool>) => assertStep(qc, condition)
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
      const set = jsonRows(qc, 'r', { id: 'uuid', identity_id: 'uuid', role: 'text' }, participantRows)
      const insertParticipants = qc.db
        .insertInto('interaction_participants')
        .columns(['id', 'created_at', 'created_by', 'interaction_id', 'identity_id', 'role', 'name'])
        .expression((eb) =>
          eb
            .selectFrom(set)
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
      return unit({
        steps: [
          // Commit guards ([[CORE135]] D5, 847.2): every identity still live, and one of them still not our own.
          holds(sql<SqlBool>`${liveParticipants(qc).select((eb) => eb.fn.countAll().as('n'))} = ${identityIds.length}`),
          holds(
            sql<SqlBool>`exists ${liveParticipants(qc).where('identities.own', '=', false).select('identities.id')}`,
          ),
          // No row inserted means another writer took the pair since the plan read: the unit aborts as drift, and the operation's second plan reads the winner (`replanOnDrift`).
          ...exactly(qc, step(insert, 'first-mutation'), 1),
          step(insertParticipants),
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
