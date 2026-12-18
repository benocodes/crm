// The connect unit ([[CHN5]] D9, D10, D26, D31, D55, D56): everything the OAuth callback writes to the CRM database, as ONE prepared unit acting as the user.
// On D1 a unit is one batch, so the connection, its cursor, its sync-state row, the own identities and every event
// exist together or not at all. The credential is not part of it: it is in the control database, written before this unit by `connectMailbox` ([[CORE758]] D9). Composition: each address runs [[CORE2]]'s `ensureOwnProgram` (its statements and events), then the
// connection statement (insert, or the reconnect update, stamp-guarded), then the machinery rows. Assertions abort the whole batch as
// drift when an expected event is missing, so a stale plan never leaves half a connect behind.
import { sql, type SqlBool } from 'kysely'
import {
  Found,
  UnitDriftError,
  assertStep,
  codecs,
  defineOperation,
  readMaybe,
  step,
  ts,
  unit,
  type EventReceipt,
  type PreparedOperation,
  type QueryContext,
  type Row,
  type Step,
} from '@vibase/storage'
import { eventStatement } from '../outbox.js'
import { watchUpsertStep } from '../channels/gmail/watch.js'
import { ensureOwnProgram } from '../identity/resolve.js'
import { normalizeIdentityValue } from '../identity/normalize.js'
import { connections } from '../resources/connections.js'
import { DEFAULT_CAPTURE_LABELS } from './capture-settings.js'
import { MAIL_STREAM } from '../sync/streams.js'
import { noCaptureOwner } from './capture-owner.js'
import { afterOf, selectRecord, toRecord } from '../storage/crud.js'
import type { PreparedEnv } from '../storage/definition.js'

export interface ConnectInput {
  /** The id the account's credential was stored under ([[CORE758]] D9): a new connection's id, or the live connection's. A live row with another id is drift. */
  connection_id: string
  /** The Google account's stable id (the ID token's `sub`). */
  google_sub: string
  /** The profile's address: the connection's own identity. Must be one of `own_addresses`. */
  mailbox: string
  /** The addresses that become own: the profile address and each verified send-as address. */
  own_addresses: readonly string[]
  /** The scopes Google says were granted. */
  granted_scopes: readonly string[]
  /** The profile's history id: the cursor a new connection starts from (a reconnect keeps its own). */
  cursor: string
  /** The watch's `expiration` as an ISO timestamp ([[CHN5]] D89): when set, the unit upserts the connection's `connection_watches` row. */
  watch_expires_at?: string
}
export interface ConnectResult {
  connection_id: string
  created: boolean
}

/** [[CHN868]] ([[CHN857]] D21): the account has a purge that is not `done`, so it is not connected. Nothing was written. */
export class PurgeInProgress extends Error {
  override name = 'PurgeInProgress'
  constructor() {
    super('a purge of this account is not finished')
  }
}

/** The records of a purge of this account (Google's by default, [[CHN1069]]: a connector's provider) that is not `done`. */
export const unfinishedPurge = (qc: QueryContext, accountId: string, provider = 'google') =>
  qc.db
    .selectFrom('connection_purges')
    .select('connection_purges.id')
    .where('connection_purges.provider', '=', provider)
    .where('connection_purges.account_id', '=', accountId)
    .where('connection_purges.status', '<>', 'done')

/** Whether the account is being purged: what the callback asks before it writes anything, and `connectMailbox` after its unit drifted. */
export function purgeUnfinishedOperation(accountId: string): PreparedOperation<boolean> {
  return defineOperation<boolean>({
    name: 'connections.connect_purge',
    mutates: false,
    reads: (qc) => ({ purge: readMaybe(unfinishedPurge(qc, accountId).limit(1)) }),
    build: (found) => unit({ steps: [], events: [], decode: () => Boolean(found.maybe('purge')) }),
  })
}

const EXISTING = 'connect:existing'
const sub = (i: number, key: string): string => `connect:a${i}:${key}`
const bare = (s: Step): Step => ({ query: s.query, ...(s.expect ? { expect: s.expect } : {}) })
const eventExists = (id: string) => sql<SqlBool>`exists (select 1 from "events" where "events"."id" = ${id})`

export function connectOperation(env: PreparedEnv, input: ConnectInput): PreparedOperation<ConnectResult> {
  const mailbox = normalizeIdentityValue('email', input.mailbox)
  const addresses = [...new Set(input.own_addresses.map((a) => normalizeIdentityValue('email', a)))]
  if (!addresses.includes(mailbox)) throw new Error('the mailbox must be one of the own addresses')
  const programs = addresses.map((value) => ensureOwnProgram(env, { kind: 'email', value }))
  const actor = env.actor.id
  const at = codecs.timestamp.write(env.now)
  const newConnectionId = input.connection_id
  const eventId = env.newId()
  const scopes = [...input.granted_scopes]
  const identityOfMailbox = sql<string>`(select "identities"."id" from "identities" where "identities"."kind" = 'email' and "identities"."value" = ${mailbox} and "identities"."deleted_at" is null)`

  return defineOperation<ConnectResult>({
    name: 'connections.connect',
    mutates: true,
    reads: (qc) => ({
      [EXISTING]: readMaybe(
        selectRecord(connections, qc, env, undefined, { derived: false })
          .where(sql<SqlBool>`${sql.ref('connections.provider')} = 'google'`)
          .where(sql<SqlBool>`${sql.ref('connections.account_id')} = ${input.google_sub}`)
          .select(ts.exact(qc, 'connections.updated_at').as('__stamp')),
      ),
      ...Object.assign(
        {},
        ...programs.map((p, i) => Object.fromEntries(Object.entries(p.reads(qc)).map(([k, v]) => [sub(i, k), v]))),
      ),
    }),
    build: (found, qc) => {
      const row = found.maybe(EXISTING)
      // [[CORE758]] D9: the live row is not the one the credential was stored under (another connect of this account committed in between).
      if (row && String(row.id) !== newConnectionId) throw new UnitDriftError('connections.connect')
      // [[CHN868]] P5: asserted at commit, so a purge queued since the callback asked aborts the whole unit.
      const steps: Step[] = [assertStep(qc, sql<SqlBool>`not exists ${unfinishedPurge(qc, input.google_sub)}`)]
      const events: EventReceipt[] = []
      // 1. The own identities: each program's statements and events, in address order; its result select is not ours.
      programs.forEach((p, i) => {
        const reads = Object.fromEntries(Object.keys(p.reads(qc)).map((k) => [k, found.all(sub(i, k))]))
        const built = p.build(Found.ofRows(reads), qc)
        steps.push(...built.steps.filter((s) => s.label !== 'result').map(bare))
        for (const e of built.events) {
          events.push(e)
          // A stale plan (the identity changed since the read) skips its event: abort the whole unit as drift rather than connect without it.
          steps.push(assertStep(qc, eventExists(e.id)))
        }
      })
      // [[CHN1069]] D13: a connector's connection that captures this mailbox keeps it; asserted at commit, after the own identities, so a connector connected since the callback's read aborts the unit.
      steps.push(assertStep(qc, noCaptureOwner(qc, mailbox, 'connector')))
      // 2. The connection: a new row, or the live row of the same Google account updated (D31, D56).
      let existingId: string | null = null
      if (!row) {
        steps.push(
          step(
            qc.db.insertInto('connections').values({
              id: newConnectionId,
              created_at: at,
              updated_at: at,
              created_by: actor,
              provider: 'google',
              account_id: input.google_sub,
              identity_id: identityOfMailbox as never,
              owner_id: actor,
              status: 'active',
              granted_scopes: scopes,
              connected_at: at,
              exclude_group_addresses: true,
              exclude_personal_domains: true,
              contact_creation: 'sent',
            }),
            'first-mutation',
          ),
          // The default capture labels ([[CHN406]] D4, D12), before the event so `connection.created`'s `after` renders them from the stored rows. A reconnect (the else branch) keeps whatever rows exist.
          ...DEFAULT_CAPTURE_LABELS.map((labelId) =>
            bare(
              step(
                qc.db.insertInto('connection_capture_labels').values({
                  id: env.newId(),
                  connection_id: newConnectionId,
                  label_id: labelId,
                  created_at: at,
                }),
              ),
            ),
          ),
          step(
            eventStatement(qc, {
              id: eventId,
              at,
              actorId: actor,
              type: 'connection.created',
              resourceType: 'connection',
              resourceId: newConnectionId,
              before: null,
              after: afterOf(connections),
            }),
            'first-event',
          ),
        )
      } else {
        const { __stamp, ...rest } = row as Record<string, unknown>
        const before = toRecord(connections, rest as Row)
        existingId = before.id
        steps.push(
          step(
            qc.db
              .updateTable('connections')
              .set({
                owner_id: actor,
                status: 'active',
                granted_scopes: scopes,
                connected_at: at,
                updated_at: at,
                identity_id: identityOfMailbox as never,
              })
              .where('connections.id', '=', before.id)
              .where('connections.deleted_at', 'is', null)
              .where(sql<SqlBool>`${ts.exact(qc, 'connections.updated_at')} = ${String(__stamp)}`),
            'first-mutation',
            { expect: 'affected' },
          ),
          step(
            eventStatement(qc, {
              id: eventId,
              at,
              actorId: actor,
              type: 'connection.updated',
              resourceType: 'connection',
              resourceId: before.id,
              before,
              after: afterOf(connections),
            }),
            'first-event',
          ),
        )
      }
      const id = existingId ?? newConnectionId
      events.push({
        id: eventId,
        type: existingId ? 'connection.updated' : 'connection.created',
        resourceType: 'connection',
        resourceId: id,
      })
      steps.push(assertStep(qc, eventExists(eventId)))
      // 3. The machinery (D26, [[CHN1013]] D6): mail's stream row, with the history id as its cursor (kept on a reconnect: a new history id would open a gap); an
      // old error is cleared on every stream row of the connection, mail's and any other's.
      steps.push(
        bare(
          step(
            qc.db
              .insertInto('connection_sync_streams')
              .values({
                connection_id: id,
                stream: MAIL_STREAM,
                created_by: actor,
                created_at: at,
                cursor: input.cursor,
              })
              .onConflict((oc) => oc.columns(['connection_id', 'stream']).doNothing()),
          ),
        ),
      )
      if (existingId)
        steps.push(
          bare(
            step(
              qc.db
                .updateTable('connection_sync_streams')
                .set({ last_error_code: null, last_error_at: null })
                .where('connection_id', '=', id),
            ),
          ),
        )
      // 3b. The watch row ([[CHN5]] D89), when the callback registered one: an upsert, so a live reconnect refreshes the row it had.
      if (input.watch_expires_at)
        steps.push(
          bare(
            watchUpsertStep(qc, {
              connectionId: id,
              ownerId: actor,
              address: mailbox,
              at,
              expiresAt: input.watch_expires_at,
            }),
          ),
        )
      // 4. The result: the connection, proven by its event.
      steps.push(
        step(
          qc.db
            .selectFrom('connections')
            .select('connections.id')
            .where('connections.id', '=', id)
            .where(eventExists(eventId)),
          'result',
        ),
      )
      return unit({
        steps,
        events,
        decode: (rows) => {
          if (rows.length === 0) throw new UnitDriftError('connections.connect')
          return { connection_id: id, created: existingId === null }
        },
      })
    },
  })
}
