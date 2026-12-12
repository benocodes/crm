import { sql, type SqlBool } from 'kysely'
import { z } from 'zod'
import {
  UnitDriftError,
  assertStep,
  codecs,
  defineOperation,
  exactly,
  jsonRows,
  memberOf,
  readAll,
  readMaybe,
  step,
  ts,
  unit,
  type PreparedOperation,
  type QueryContext,
  type Row,
  type Step,
} from '@vibase/storage'
import { ApiError } from '../errors.js'
import { eventSetStatement } from '../outbox.js'
import { afterOf, receipt, resultStep, selectRecord, toRecord } from '../storage/crud.js'
import { definePreparedResource, type PreparedEnv } from '../storage/definition.js'
import { withColumnFilters } from '../storage/column-filters.js'
import { withColumnSorts } from '../storage/sorts.js'
import { parseInput } from './define.js'

// [[CORE980]]: a meeting on a calendar, as a calendar provider reports it. `syncCalendarEvent` writes it; agents read it ([[CORE982]]). Its rows leave
// only through a connection purge (`connections/purge-engine.ts`) or an erasure (`erasures/engine.ts`).

/** The closed vocabularies, held by the CHECKs of migration `0007` (D5, D6). */
const STATUSES = ['confirmed', 'tentative', 'cancelled'] as const
const ROLES = ['organizer', 'attendee'] as const
const RESPONSES = ['needs_action', 'accepted', 'declined', 'tentative'] as const
/** The bounds of the `_length` CHECKs of migration `0007`; a capture adapter cuts or leaves out what is over them. */
export const TITLE_MAX = 500
export const LOCATION_MAX = 1000
export const ICAL_UID_MAX = 1000
export const NAME_MAX = 500
/** A Google event id reaches 1,024 characters ([[CHN983]], 983.22). */
export const EXTERNAL_ID_MAX = 1024
/** D6: refused above this by the command; the database has no such bound. */
export const ATTENDEES_MAX = 200

const attendee = z.object({
  identity_id: z.uuid(),
  role: z.enum(ROLES),
  response: z.enum(RESPONSES),
  name: z.string().nullable(),
})
type Attendee = z.output<typeof attendee>

/**
 * The record of a calendar event, as `get` and `list` answer it and as events carry it in `before` and `after` (D15): `attendees` ordered by role then
 * identity id, `sources` in the order they attached.
 */
const record = z.object({
  id: z.uuid(),
  title: z.string().nullable(),
  start_at: z.string().describe('When it starts (UTC). An all-day event starts at 00:00 of its first day.'),
  end_at: z.string().describe('When it ends (UTC). An all-day event ends at 00:00 of the day after its last.'),
  all_day: z.boolean(),
  status: z.enum(STATUSES).describe('A cancelled meeting stays, marked cancelled.'),
  location: z.string().nullable().describe('Where it is; often the video link.'),
  ical_uid: z.string().nullable().describe('The iCalendar UID, when the provider reports one.'),
  booked_at: z.string().describe('When the meeting was booked or first put on a calendar.'),
  attendees: z
    .array(attendee)
    .describe('Who attends, by identity: the contact behind an attendee is the identity’s contact.'),
  sources: z
    .array(z.object({ connection_id: z.uuid(), external_id: z.string() }))
    .describe('The connections that report the meeting, each with the id its provider uses for it.'),
  created_by: z.uuid(),
  created_at: z.string().describe('When Vibase first heard of it; use booked_at for when it was booked.'),
  updated_at: z.string(),
})
export type CalendarEventRecord = z.output<typeof record>

const lower = (v: unknown) => (v as string).toLowerCase()

/**
 * Read-only ([[CORE980]] D11, D14): list and get under `calendar_events:read`; no create, update, delete or proposal. `contact_id` follows the
 * identities that are live now, as `interactions.contact_id` does (D12).
 */
const definition = definePreparedResource({
  surface: 'api',
  name: 'calendar_events',
  eventName: 'calendar_event',
  // Written by calendar sync, purge and erasure.
  emits: ['created', 'updated'],
  table: 'calendar_events',
  associable: true,
  scopeResource: 'calendar_events',
  d1Only: true,
  operations: ['list', 'get'],
  descriptions: {
    list: 'Meetings on the connected calendars: when each starts and ends, whether it is confirmed, tentative or cancelled, when it was booked and who attends. To ask whether a contact has booked a meeting since a time, filter contact_id and booked_at (add status=neq.cancelled to leave out cancelled ones). Upcoming meetings: start_at=gte.<now> with sort=start_at and order=asc. Example: vibase calendar-events list --contact-id <id> --booked-at gte.2026-12-01T09:00:00Z',
    get: 'One meeting with its attendees (by identity) and the connections that report it. Example: vibase calendar-events get <id>',
  },
  record,
  embed: {
    attendees: {
      table: 'calendar_event_attendees',
      key: 'event_id',
      columns: ['identity_id', 'role', 'response', 'name'],
      orderBy: ['role', 'identity_id'],
    },
    sources: {
      table: 'calendar_event_sources',
      key: 'event_id',
      columns: ['connection_id', 'external_id'],
      orderBy: ['created_at', 'id'],
    },
  },
  filters: { status: { schema: z.enum(STATUSES) } },
  customFilters: {
    identity_id: {
      schema: z.uuid(),
      normalize: lower,
      where: (_qc, value) =>
        sql<boolean>`exists (select 1 from "calendar_event_attendees" as "a" where "a"."event_id" = "calendar_events"."id" and "a"."identity_id" = ${value as string})`,
    },
    contact_id: {
      schema: z.uuid(),
      normalize: lower,
      where: (_qc, value) =>
        sql<boolean>`exists (select 1 from "calendar_event_attendees" as "a" join "identities" as "i" on "i"."id" = "a"."identity_id" where "a"."event_id" = "calendar_events"."id" and "i"."contact_id" = ${value as string} and "i"."deleted_at" is null)`,
    },
    connection_id: {
      schema: z.uuid(),
      normalize: lower,
      where: (_qc, value) =>
        sql<boolean>`exists (select 1 from "calendar_event_sources" as "s" where "s"."event_id" = "calendar_events"."id" and "s"."connection_id" = ${value as string})`,
    },
  },
})

export const calendarEvents = withColumnFilters(withColumnSorts(definition, ['start_at', 'booked_at']))

/** The stored form of an instant (UTC milliseconds), or null when it has none (an offset can push a year out of the four digits the CHECKs read). */
export function storedInstant(value: string): string | null {
  const at = new Date(value)
  const iso = Number.isNaN(at.getTime()) ? '' : at.toISOString()
  return /^\d{4}-/.test(iso) ? iso : null
}
const instant = z.iso.datetime({ offset: true }).refine((v) => storedInstant(v) !== null, 'out of range')
const externalId = z.string().min(1).max(EXTERNAL_ID_MAX)

const syncInput = z
  .strictObject({
    connection_id: z.uuid(),
    external_id: externalId,
    replaces_external_id: externalId.optional(),
    ical_uid: z.string().min(1).max(ICAL_UID_MAX).nullish(),
    title: z.string().min(1).max(TITLE_MAX).nullable(),
    start_at: instant,
    end_at: instant,
    all_day: z.boolean(),
    status: z.enum(STATUSES),
    location: z.string().min(1).max(LOCATION_MAX).nullable(),
    booked_at: instant.optional(),
    attendees: z
      .array(
        z.strictObject({
          identity_id: z.uuid(),
          role: z.enum(ROLES),
          response: z.enum(RESPONSES),
          name: z.string().min(1).max(NAME_MAX).nullable(),
        }),
      )
      .max(ATTENDEES_MAX),
  })
  .superRefine((v, ctx) => {
    const refuse = (path: string, message: string) => ctx.addIssue({ code: 'custom', path: [path], message })
    if (storedInstant(v.end_at)! < storedInstant(v.start_at)!) refuse('end_at', 'must not be before start_at')
    if (v.attendees.filter((a) => a.role === 'organizer').length > 1)
      refuse('attendees', 'at most one attendee is the organizer')
    if (new Set(v.attendees.map((a) => a.identity_id.toLowerCase())).size !== v.attendees.length)
      refuse('attendees', 'an identity is given twice')
  })

export type CalendarSyncInput = z.input<typeof syncInput>
export type CalendarSyncResult = { outcome: 'created' | 'updated' | 'unchanged'; event: CalendarEventRecord }

/** One comparable text per attendee set, whatever order it came in. */
const attendeeSet = (list: readonly Attendee[]) =>
  JSON.stringify(
    list
      .map((a) => [a.identity_id, a.role, a.response, a.name])
      .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
  )

/**
 * Makes the meeting match the provider's current view of it ([[CORE980]] D16). Internal: on no surface, called by a capture adapter with its own
 * principal in `env`. The adapter resolves or creates the attendees' identities first.
 *
 * The row is the one holding the source `(connection_id, external_id)`, else the one holding `(connection_id, replaces_external_id)` (that source is
 * re-keyed to `external_id`), else the one with this `ical_uid` (a new source is attached), else a new row. Every field then follows the input, except
 * that `booked_at` only moves earlier (D7), an absent `ical_uid` keeps the stored one, and an `ical_uid` another event holds is not taken. When
 * nothing differs, nothing is written and nothing is emitted.
 *
 * `400 validation_error` for a bad input, `400 invalid_reference` for a connection that is not live or an identity that is not. State that changes
 * between the plan read and the commit aborts the unit with `UnitDriftError`, leaving nothing written: run it again.
 */
export function syncCalendarEvent(env: PreparedEnv, input: unknown): PreparedOperation<CalendarSyncResult> {
  const parsed = parseInput(syncInput, input) as z.output<typeof syncInput>
  const def = calendarEvents
  const connectionId = parsed.connection_id.toLowerCase()
  const external = parsed.external_id
  const replaces = parsed.replaces_external_id ?? null
  const uid = parsed.ical_uid ?? null
  const reportedBooking = parsed.booked_at === undefined ? null : storedInstant(parsed.booked_at)!
  const attendees = parsed.attendees.map((a) => ({ ...a, identity_id: a.identity_id.toLowerCase() }))
  const identityIds = attendees.map((a) => a.identity_id)
  const fields = {
    title: parsed.title,
    start_at: storedInstant(parsed.start_at)!,
    end_at: storedInstant(parsed.end_at)!,
    all_day: parsed.all_day,
    status: parsed.status,
    location: parsed.location,
  }
  const at = codecs.timestamp.write(env.now)
  const newId = env.newId()
  const sourceId = env.newId()
  const attendeeRows = attendees.map((a) => ({ id: env.newId(), ...a }))
  const eventId = env.newId()

  const liveConnection = (qc: QueryContext) =>
    qc.db
      .selectFrom('connections')
      .select('connections.id')
      .where('connections.id', '=', connectionId)
      .where('connections.deleted_at', 'is', null)
  const liveIdentities = (qc: QueryContext) =>
    qc.db
      .selectFrom('identities')
      .where('identities.deleted_at', 'is', null)
      .where(memberOf(qc, 'identities', 'id', identityIds))
  const sourceOf = (qc: QueryContext, providerId: string) =>
    qc.db
      .selectFrom('calendar_event_sources')
      .select(['calendar_event_sources.id', 'calendar_event_sources.event_id'])
      .where('calendar_event_sources.connection_id', '=', connectionId)
      .where('calendar_event_sources.external_id', '=', providerId)
  const holderOf = (qc: QueryContext, icalUid: string) =>
    qc.db.selectFrom('calendar_events').select('calendar_events.id').where('calendar_events.ical_uid', '=', icalUid)
  /** The records of every event the three matches could name, each with the stamp that guards an update of it. */
  const candidates = (qc: QueryContext) => {
    const bySource = qc.db
      .selectFrom('calendar_event_sources')
      .select('calendar_event_sources.event_id')
      .where('calendar_event_sources.connection_id', '=', connectionId)
      .where('calendar_event_sources.external_id', 'in', replaces === null ? [external] : [external, replaces])
    return selectRecord(def, qc, env, undefined, { derived: false })
      .select(ts.exact(qc, 'calendar_events.updated_at').as('__stamp'))
      .where(
        sql<SqlBool>`(${sql.ref('calendar_events.id')} in ${bySource} or ${sql.ref('calendar_events.ical_uid')} = ${uid})`,
      )
  }

  const absent = (qc: QueryContext, providerId: string) =>
    assertStep(qc, sql<SqlBool>`not exists ${sourceOf(qc, providerId)}`)
  /** What every write relied on: the connection and each attendee's identity are still live. */
  const liveGuards = (qc: QueryContext): Step[] => [
    assertStep(qc, sql<SqlBool>`exists ${liveConnection(qc)}`),
    assertStep(
      qc,
      sql<SqlBool>`${liveIdentities(qc).select((eb) => eb.fn.countAll().as('n'))} = ${identityIds.length}`,
    ),
  ]
  /** The source this sync adds. A racing writer of the same pair makes it insert nothing, and the unit aborts (never a constraint error). */
  const attachSource = (qc: QueryContext, id: string) =>
    exactly(
      qc,
      step(
        qc.db
          .insertInto('calendar_event_sources')
          .values({
            id: sourceId,
            event_id: id,
            connection_id: connectionId,
            external_id: external,
            created_by: env.actor.id,
            created_at: at,
          })
          .onConflict((oc) => oc.columns(['connection_id', 'external_id']).doNothing()),
      ),
      1,
    )
  const insertAttendees = (qc: QueryContext, id: string) => {
    const rows = jsonRows(
      qc,
      'r',
      { id: 'uuid', identity_id: 'uuid', role: 'text', response: 'text', name: 'text' },
      attendeeRows,
    )
    return step(
      qc.db
        .insertInto('calendar_event_attendees')
        .columns(['id', 'event_id', 'identity_id', 'role', 'response', 'name', 'created_by', 'created_at'])
        .expression((eb) =>
          eb
            .selectFrom(rows)
            .select([
              sql<string>`${sql.ref('r.id')}`.as('id'),
              sql<string>`${id}`.as('event_id'),
              sql<string>`${sql.ref('r.identity_id')}`.as('identity_id'),
              sql<Attendee['role']>`${sql.ref('r.role')}`.as('role'),
              sql<Attendee['response']>`${sql.ref('r.response')}`.as('response'),
              sql<string | null>`${sql.ref('r.name')}`.as('name'),
              sql<string>`${env.actor.id}`.as('created_by'),
              sql<string>`${at}`.as('created_at'),
            ]),
        ),
    )
  }
  /** The tail of a write: the one event (D15), rendered from the stored rows after every other statement, and the record as the answer. */
  const written = (
    qc: QueryContext,
    steps: Step[],
    id: string,
    outcome: 'created' | 'updated',
    before: Record<string, unknown> | null,
  ) =>
    unit<CalendarSyncResult>({
      steps: [
        ...steps,
        // Not `eventStatement`: it is gated on the previous statement having changed a row, which an empty attendee list does not. The guards and
        // `exactly` above abort the unit unless the change happened.
        step(
          eventSetStatement(qc, {
            at,
            actorId: env.actor.id,
            type: outcome === 'created' ? `${def.eventName}.created` : `${def.eventName}.updated`,
            resourceType: def.eventName,
            after: afterOf(def),
            rows: [{ eventId, resourceId: id, before }],
          }),
          'first-event',
        ),
        resultStep(def, qc, env, id, eventId),
      ],
      events: [receipt(def, eventId, outcome, id)],
      decode: (rows) => {
        if (rows.length === 0) throw new UnitDriftError('calendar_events.sync')
        return { outcome, event: toRecord(def, rows[0]!) as CalendarEventRecord }
      },
    })

  return defineOperation<CalendarSyncResult>({
    name: 'calendar_events.sync',
    mutates: true,
    reads: (qc) => ({
      connection: readMaybe(liveConnection(qc)),
      identities: readAll(liveIdentities(qc).select('identities.id')),
      source: readMaybe(sourceOf(qc, external)),
      ...(replaces === null ? {} : { replaced: readMaybe(sourceOf(qc, replaces)) }),
      ...(uid === null ? {} : { holder: readMaybe(holderOf(qc, uid)) }),
      candidates: readAll(candidates(qc)),
    }),
    build: (found, qc) => {
      if (!found.maybe('connection'))
        throw new ApiError(400, 'invalid_reference', `connection_id: connection ${connectionId} is not connected`)
      const live = new Set(found.all('identities').map((r) => String(r.id)))
      const missing = identityIds.find((i) => !live.has(i))
      if (missing !== undefined)
        throw new ApiError(400, 'invalid_reference', `attendees: identity ${missing} does not exist`)

      const source = found.maybe('source')
      const replaced = replaces === null ? null : found.maybe('replaced')
      const holder = uid === null ? null : found.maybe('holder')
      const matched = (source?.event_id ?? replaced?.event_id ?? holder?.id ?? null) as string | null

      if (matched === null) {
        const insert = qc.db
          .insertInto('calendar_events')
          .values({
            id: newId,
            ...fields,
            ical_uid: uid,
            booked_at: reportedBooking ?? at,
            created_by: env.actor.id,
            created_at: at,
            updated_at: at,
          })
          // A racing writer of the same UID: no row is inserted and the unit aborts.
          .onConflict((oc) => oc.column('ical_uid').where('ical_uid', 'is not', null).doNothing())
        return written(
          qc,
          [
            ...liveGuards(qc),
            // The replaced meeting appeared since the plan read: creating now would leave two of it.
            ...(replaces === null ? [] : [absent(qc, replaces)]),
            ...exactly(qc, step(insert, 'first-mutation'), 1),
            ...attachSource(qc, newId),
            insertAttendees(qc, newId),
          ],
          newId,
          'created',
          null,
        )
      }

      const row = found.all('candidates').find((r) => r.id === matched) as Row
      const { __stamp, ...rest } = row as Record<string, unknown>
      const before = toRecord(def, rest as Row) as CalendarEventRecord
      // D9: a UID another event holds stays that event's.
      const uidIsElsewhere = holder !== null && holder.id !== matched
      const next = {
        ...fields,
        ical_uid: uid === null || uidIsElsewhere ? before.ical_uid : uid,
        // D7: only ever earlier.
        booked_at: reportedBooking !== null && reportedBooking < before.booked_at ? reportedBooking : before.booked_at,
      }
      const sourceChange = source ? null : replaced ? 'rekey' : 'attach'
      const fieldsChanged = (Object.keys(next) as (keyof typeof next)[]).some((k) => next[k] !== before[k])
      const attendeesChanged = attendeeSet(attendees) !== attendeeSet(before.attendees)
      if (sourceChange === null && !fieldsChanged && !attendeesChanged)
        return unit<CalendarSyncResult>({
          steps: [],
          events: [],
          decode: () => ({ outcome: 'unchanged', event: before }),
        })

      const unchangedRow = qc.db
        .selectFrom('calendar_events')
        .select('calendar_events.id')
        .where('calendar_events.id', '=', matched)
        .where(sql<SqlBool>`${ts.exact(qc, 'calendar_events.updated_at')} = ${String(__stamp)}`)
      const takesUid = next.ical_uid !== before.ical_uid
      return written(
        qc,
        [
          ...liveGuards(qc),
          assertStep(qc, sql<SqlBool>`exists ${unchangedRow}`),
          ...(takesUid ? [assertStep(qc, sql<SqlBool>`not exists ${holderOf(qc, next.ical_uid!)}`)] : []),
          ...(sourceChange === 'rekey'
            ? [
                absent(qc, external),
                step(
                  qc.db
                    .updateTable('calendar_event_sources')
                    .set({ external_id: external })
                    .where('calendar_event_sources.id', '=', String(replaced!.id)),
                ),
              ]
            : []),
          ...(sourceChange === 'attach'
            ? [...(replaces === null ? [] : [absent(qc, replaces)]), ...attachSource(qc, matched)]
            : []),
          ...(attendeesChanged
            ? [
                step(qc.db.deleteFrom('calendar_event_attendees').where('event_id', '=', matched)),
                insertAttendees(qc, matched),
              ]
            : []),
          step(
            qc.db
              .updateTable('calendar_events')
              .set({ ...next, updated_at: at })
              .where('calendar_events.id', '=', matched),
            'first-mutation',
            { expect: 'affected' },
          ),
        ],
        matched,
        'updated',
        before,
      )
    },
  })
}
