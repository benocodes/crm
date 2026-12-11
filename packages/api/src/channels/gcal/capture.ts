// [[CHN983]] D6, D7, D10, D14: one page of Google Calendar events into [[CORE980]]'s calendar events. A plain async function that the calendar run
// ([[CHN985]]) calls with each page it fetched; it knows nothing of Google's API, cursors or leases.
import {
  StatementFailed,
  UnitDriftError,
  defineOperation,
  execute,
  memberOf,
  readAll,
  readMaybe,
  unit,
  type Read,
  type Row,
  type StorageBinding,
  type StorageIdentity,
} from '@vibase/storage'
import { ApiError } from '../../errors.js'
import { resolveOperation } from '../../identity/resolve.js'
import {
  EXTERNAL_ID_MAX,
  calendarEvents,
  syncCalendarEvent,
  type CalendarEventRecord,
  type CalendarSyncResult,
} from '../../resources/calendar-events.js'
import { ScopeSet } from '../../scopes.js'
import { selectRecord, toRecord } from '../../storage/crud.js'
import type { PreparedEnv } from '../../storage/definition.js'
import { admissionRefusal, type AdmissionRefusal, type AdmissionSettings, type IdentityFact } from './admission.js'
import { mapGoogleEvent, type CalendarParticipant, type MappedEvent } from './mapper.js'
import type { GoogleEvent } from './types.js'

export interface CalendarCaptureDeps {
  binding: StorageBinding
  organizationId: string
  clock: () => Date
  newId: () => string
  randomBytes: (n: number) => Uint8Array
}

/** Why an event of the page was left out. `cancelled_unknown`: a cancellation of an event this connection never captured. */
export type CalendarSkipReason =
  | AdmissionRefusal
  | Extract<MappedEvent, { kind: 'skip' }>['reason']
  | 'cancelled_unknown'

/** Plain counts only, for the run to log (invariant 7): no ids, addresses or content. */
export interface CalendarPageCounts {
  /** Events created. */
  taken: number
  /** Events changed, or given this connection as a further source. */
  updated: number
  unchanged: number
  skipped: Partial<Record<CalendarSkipReason, number>>
  /** Events whose write failed; the others are written. */
  failed: number
}

/** `inactive`: the connection is gone, disconnected or not `active`, and nothing was written. */
export type CalendarPageResult = { outcome: 'inactive' } | ({ outcome: 'page' } & CalendarPageCounts)

const MAX_DRIFT_RETRIES = 2

interface PageState {
  ownerId: string
  mailbox: string
  settings: AdmissionSettings
  /** The page's event ids this connection already has a source for. */
  captured: Set<string>
  identities: Map<string, IdentityFact>
}

const slices = <T>(list: readonly T[], size: number): T[][] =>
  Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size))
const flag = (value: unknown): boolean => value === true || value === 1

/** What the page needs before it decides anything, in one read: the connection, the sources of its events and the identities of the people on them. */
async function readPage(
  deps: CalendarCaptureDeps,
  connectionId: string,
  externalIds: readonly string[],
  addresses: readonly string[],
): Promise<PageState | null> {
  const size = deps.binding.runtime.maxSetSize
  const idSlices = slices(externalIds, size)
  const addressSlices = slices(addresses, size)
  const op = defineOperation<PageState | null>({
    name: 'gcal.page_state',
    mutates: false,
    reads: (qc) => {
      const reads: Record<string, Read> = {
        connection: readMaybe(
          qc.db
            .selectFrom('connections')
            .innerJoin('identities', 'identities.id', 'connections.identity_id')
            .select([
              'connections.owner_id',
              'identities.value as mailbox',
              'connections.capture_private_events',
              'connections.capture_internal_events',
              'connections.capture_events_without_contact',
            ])
            .where('connections.id', '=', connectionId)
            .where('connections.status', '=', 'active')
            .where('connections.deleted_at', 'is', null),
        ),
      }
      idSlices.forEach((ids, i) => {
        reads[`sources:${i}`] = readAll(
          qc.db
            .selectFrom('calendar_event_sources')
            .select('calendar_event_sources.external_id')
            .where('calendar_event_sources.connection_id', '=', connectionId)
            .where(memberOf(qc, 'calendar_event_sources', 'external_id', ids)),
        )
      })
      addressSlices.forEach((values, i) => {
        reads[`identities:${i}`] = readAll(
          qc.db
            .selectFrom('identities')
            .leftJoin('contacts', (join) =>
              join.onRef('contacts.id', '=', 'identities.contact_id').on('contacts.deleted_at', 'is', null),
            )
            .select(['identities.value', 'identities.own', 'contacts.id as contact_id'])
            .where('identities.kind', '=', 'email')
            .where('identities.deleted_at', 'is', null)
            .where(memberOf(qc, 'identities', 'value', values)),
        )
      })
      return reads
    },
    build: (found) =>
      unit({
        steps: [],
        events: [],
        decode: () => {
          const connection = found.maybe('connection')
          if (!connection) return null
          const all = (prefix: string, n: number): Row[] =>
            Array.from({ length: n }, (_, i) => found.all(`${prefix}:${i}`)).flat()
          return {
            ownerId: String(connection.owner_id),
            mailbox: String(connection.mailbox),
            settings: {
              capture_private_events: flag(connection.capture_private_events),
              capture_internal_events: flag(connection.capture_internal_events),
              capture_events_without_contact: flag(connection.capture_events_without_contact),
            },
            captured: new Set(all('sources', idSlices.length).map((r) => String(r.external_id))),
            identities: new Map(
              all('identities', addressSlices.length).map((r) => [
                String(r.value),
                { own: flag(r.own), hasLiveContact: r.contact_id !== null },
              ]),
            ),
          }
        },
      }),
  })
  return (await execute(deps.binding, { kind: 'internal', organizationId: deps.organizationId }, op)).value
}

/** The connection's owner, who every unit of the page runs as ([[CHN5]] D21). */
function asOwner(deps: CalendarCaptureDeps, ownerId: string) {
  const identity: StorageIdentity = { kind: 'tenant', actorId: ownerId, organizationId: deps.organizationId }
  const env = (): PreparedEnv => ({
    actor: { id: ownerId, kind: 'user' },
    organizationId: deps.organizationId,
    scopes: ScopeSet.parse([]),
    now: deps.clock(),
    newId: deps.newId,
    randomBytes: deps.randomBytes,
  })
  return { identity, env }
}
type Owner = ReturnType<typeof asOwner>

/**
 * One new or already captured event: each person becomes an identity, never a contact (D7: a new address is stored unattached and a known one is left
 * as it is), then the event is made to match. The blocklist is about mail and is not asked.
 */
async function syncEvent(
  deps: CalendarCaptureDeps,
  owner: Owner,
  fields: Extract<MappedEvent, { kind: 'event' }>['fields'],
  participants: readonly CalendarParticipant[],
): Promise<CalendarSyncResult['outcome']> {
  const identityIds: string[] = []
  for (const some of slices(participants, deps.binding.runtime.maxSetSize)) {
    const resolved = await execute(
      deps.binding,
      owner.identity,
      resolveOperation(
        owner.env(),
        some.map((p) => ({ kind: 'email', value: p.address, mayCreateContact: false })),
      ),
    )
    identityIds.push(...resolved.value.map((r) => r.identity.id))
  }
  const attendees = participants.map(({ role, response, name }, i) => ({
    identity_id: identityIds[i]!,
    role,
    response,
    name,
  }))
  const synced = await execute(deps.binding, owner.identity, syncCalendarEvent(owner.env(), { ...fields, attendees }))
  return synced.value.outcome
}

/**
 * A cancellation of a captured event (D10): Google may send nothing but the id, so every field comes from the stored event. An attendee whose identity
 * has since been deleted is left out, since the sync takes live identities only. Null when this connection's source is gone.
 */
async function cancelEvent(
  deps: CalendarCaptureDeps,
  owner: Owner,
  connectionId: string,
  externalId: string,
): Promise<CalendarSyncResult['outcome'] | null> {
  const read = defineOperation<{ event: CalendarEventRecord; live: Set<string> } | null>({
    name: 'gcal.stored_event',
    mutates: false,
    reads: (qc) => {
      const eventId = qc.db
        .selectFrom('calendar_event_sources')
        .select('calendar_event_sources.event_id')
        .where('calendar_event_sources.connection_id', '=', connectionId)
        .where('calendar_event_sources.external_id', '=', externalId)
      return {
        event: readMaybe(
          selectRecord(calendarEvents, qc, owner.env(), undefined, { derived: false }).where(
            'calendar_events.id' as never,
            'in',
            eventId as never,
          ),
        ),
        live: readAll(
          qc.db
            .selectFrom('calendar_event_attendees')
            .innerJoin('identities', 'identities.id', 'calendar_event_attendees.identity_id')
            .select('identities.id')
            .where('identities.deleted_at', 'is', null)
            .where('calendar_event_attendees.event_id', 'in', eventId),
        ),
      }
    },
    build: (found) =>
      unit({
        steps: [],
        events: [],
        decode: () => {
          const row = found.maybe('event')
          if (!row) return null
          return {
            event: toRecord(calendarEvents, row) as CalendarEventRecord,
            live: new Set(found.all('live').map((r) => String(r.id))),
          }
        },
      }),
  })
  const stored = (await execute(deps.binding, owner.identity, read)).value
  if (!stored) return null
  const { title, start_at, end_at, all_day, location, attendees } = stored.event
  const synced = await execute(
    deps.binding,
    owner.identity,
    syncCalendarEvent(owner.env(), {
      connection_id: connectionId,
      external_id: externalId,
      title,
      start_at,
      end_at,
      all_day,
      status: 'cancelled',
      location,
      attendees: attendees.filter((a) => stored.live.has(a.identity_id)),
    }),
  )
  return synced.value.outcome
}

/** Runs one event's units again when a concurrent writer got in between: an identity created first, or the meeting changed. */
async function retryingDrift<T>(run: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run()
    } catch (err) {
      const raced = err instanceof UnitDriftError || (err instanceof StatementFailed && err.kind === 'unique')
      if (!raced || attempt >= MAX_DRIFT_RETRIES) throw err
    }
  }
}

/**
 * Captures one page for a connection under its three settings, one event at a time, as its owner. An event this connection has not captured is taken
 * when the admission rules allow it (D5); one it has is synced whatever they say (D6); a cancellation of one it never captured is ignored (D10). A
 * refused event writes nothing, not even an identity. An event that fails is counted and the rest are still written.
 */
export async function captureCalendarPage(
  deps: CalendarCaptureDeps,
  connectionId: string,
  events: readonly GoogleEvent[],
): Promise<CalendarPageResult> {
  const page = events.map((event) => ({
    id: event.id,
    // A cancellation is never mapped: its fields may be missing, and the stored ones are used.
    mapped: event.status === 'cancelled' ? null : mapGoogleEvent(event, connectionId),
  }))
  const state = await readPage(
    deps,
    connectionId,
    [...new Set(page.map((p) => p.id).filter((id) => id.length <= EXTERNAL_ID_MAX))],
    [...new Set(page.flatMap((p) => (p.mapped?.kind === 'event' ? p.mapped.participants.map((x) => x.address) : [])))],
  )
  if (!state) return { outcome: 'inactive' }
  const owner = asOwner(deps, state.ownerId)
  const counts: CalendarPageCounts = { taken: 0, updated: 0, unchanged: 0, skipped: {}, failed: 0 }
  const skip = (reason: CalendarSkipReason) => {
    counts.skipped[reason] = (counts.skipped[reason] ?? 0) + 1
  }
  const count = (outcome: CalendarSyncResult['outcome']) => {
    counts[outcome === 'created' ? 'taken' : outcome]++
  }

  for (const { id, mapped } of page) {
    try {
      if (mapped === null) {
        const outcome = state.captured.has(id)
          ? await retryingDrift(() => cancelEvent(deps, owner, connectionId, id))
          : null
        if (outcome === null) skip('cancelled_unknown')
        else count(outcome)
        continue
      }
      if (mapped.kind === 'skip') {
        skip(mapped.reason)
        continue
      }
      if (!state.captured.has(id)) {
        const refusal = admissionRefusal(mapped, state.settings, state.mailbox, state.identities)
        if (refusal !== null) {
          skip(refusal)
          continue
        }
      }
      count(await retryingDrift(() => syncEvent(deps, owner, mapped.fields, mapped.participants)))
      // A later entry of the same page (its deletion) is a change to a captured event.
      state.captured.add(id)
    } catch (err) {
      counts.failed++
      // A code or a class name only: nothing of the event is logged.
      const code = err instanceof ApiError ? err.code : err instanceof Error ? err.name : 'error'
      console.warn(`[gcal] an event was not captured: ${code}`)
    }
  }
  return { outcome: 'page', ...counts }
}
