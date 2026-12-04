// [[CHN870]] ([[CHN857]] D17, D18, D20): `connections.purge`, the request that makes the purge reachable. DESTRUCTIVE in effect: the record it queues is what
// the runner removes mail by. A person signed in to a session (`sessionOnly`), the mailbox's owner or a workspace owner, confirms the mailbox's address. One
// unit disconnects the account's live row (exactly what `connections.delete` does to it, by that operation's own program) and inserts the `queued` record.
import { sql, type SqlBool } from 'kysely'
import { z } from 'zod'
import {
  UnitDriftError,
  assertStep,
  codecs,
  defineOperation,
  readAll,
  step,
  unit,
  type Found,
  type PreparedOperation,
  type QueryContext,
  type Row,
} from '@vibase/storage'
import { ApiError } from '../errors.js'
import { eventStatement } from '../outbox.js'
import type { TenantOperation } from '../registry.js'
import { connectionPurges, type ConnectionPurgeRecord } from '../resources/connection-purges.js'
import { parseInput } from '../resources/define.js'
import { afterOf, columnsOf, receipt, toRecord } from '../storage/crud.js'
import type { PreparedEnv } from '../storage/definition.js'

const params = z.strictObject({ id: z.uuid() })
const body = z.strictObject({
  confirm: z
    .string()
    .describe(
      "The mailbox's address (the account's own, not an alias), typed to confirm. ASCII case is ignored; nothing is trimmed.",
    ),
})

interface AccountRow {
  id: string
  provider: string
  account_id: string
  owner_id: string
  deleted_at: string | null
  mailbox: string
}
interface Account {
  /** Every connection row of the named row's account, newest first; none when the id names no row. */
  rows: AccountRow[]
  unfinished: ConnectionPurgeRecord | null
}

/** The reads of the account the id's row belongs to (D5: the mailbox is the unit), live and disconnected rows alike. */
const accountReads = (qc: QueryContext, id: string) => {
  /** The row of `table` is of the same account as the named connection row. */
  const named = (table: 'connections' | 'connection_purges') => {
    const row = qc.db
      .selectFrom('connections as named')
      .select('named.id')
      .where('named.id', '=', id)
      .where(sql<SqlBool>`"named"."provider" = ${sql.ref(`${table}.provider`)}`)
      .where(sql<SqlBool>`"named"."account_id" = ${sql.ref(`${table}.account_id`)}`)
    return sql<SqlBool>`exists ${row}`
  }
  return {
    'purge:rows': readAll(
      qc.db
        .selectFrom('connections')
        .innerJoin('identities', 'identities.id', 'connections.identity_id')
        .select([
          'connections.id',
          'connections.provider',
          'connections.account_id',
          'connections.owner_id',
          'connections.deleted_at',
          'identities.value as mailbox',
        ])
        .where(named('connections'))
        .orderBy('connections.created_at', 'desc')
        .orderBy('connections.id', 'desc'),
    ),
    'purge:unfinished': readAll(
      qc.db
        .selectFrom('connection_purges')
        .select(columnsOf(connectionPurges).map((c) => sql.ref(`connection_purges.${c}`).as(c)))
        .where('connection_purges.status', '<>', 'done')
        .where(named('connection_purges')),
    ),
  }
}

const accountOf = (found: Found): Account => {
  const unfinished = found.all('purge:unfinished')[0]
  return {
    rows: found.all('purge:rows') as unknown as AccountRow[],
    unfinished: unfinished ? (toRecord(connectionPurges, unfinished as Row) as unknown as ConnectionPurgeRecord) : null,
  }
}

/** Lower-cases A to Z only: a Unicode folding would accept a different address (the Kelvin sign lowercases to "k"). */
const asciiLower = (s: string) => s.replace(/[A-Z]/g, (c) => c.toLowerCase())

/** P1, P2, after the session and scope checks of the executor: the row exists, the caller may remove this mailbox, and typed its address. */
function judge(env: PreparedEnv, account: Account, confirm: string) {
  // The newest row says who owns the mailbox and what its address is now.
  const newest = account.rows[0]
  if (!newest) throw new ApiError(404, 'not_found', 'connection not found')
  if (env.role !== 'owner' && newest.owner_id !== env.actor.id)
    throw new ApiError(
      403,
      'not_connection_owner',
      "only the mailbox's owner or a workspace owner can remove a mailbox",
    )
  if (asciiLower(confirm) !== asciiLower(newest.mailbox))
    throw new ApiError(400, 'confirmation_mismatch', "confirm must be the mailbox's address")
  return { newest, live: account.rows.find((r) => r.deleted_at === null) ?? null, unfinished: account.unfinished }
}

/** P4: the account's live row set is as read: that row, unchanged (as its disconnect asks it), and no other live one. */
function liveAsRead(qc: QueryContext, of: AccountRow, live: AccountRow | null, stamp: unknown) {
  const liveRows = qc.db
    .selectFrom('connections')
    .select('connections.id')
    .where('connections.provider', '=', of.provider as 'google')
    .where('connections.account_id', '=', of.account_id)
    .where('connections.deleted_at', 'is', null)
  if (!live) return assertStep(qc, sql<SqlBool>`not exists ${liveRows}`)
  const others = liveRows.where('connections.id', '<>', live.id)
  const asRead = liveRows
    .where('connections.id', '=', live.id)
    .where(sql<SqlBool>`"connections"."updated_at" = ${String(stamp)}`)
  return assertStep(qc, sql<SqlBool>`not exists ${others} and exists ${asRead}`)
}

interface Outcome {
  record: ConnectionPurgeRecord
  /** A new record was inserted by this request: the one case that is kicked. */
  queued: boolean
  /** What the disconnect's after-commit stage takes; undefined when nothing was disconnected. */
  cleanup?: unknown
}

/**
 * `disconnect` is the registry's `connections.delete`, with its cleanup stage where the composition has a credential store: the request disconnects by that
 * operation's program and stage, never by a copy of them ([[CHN857]] D20).
 */
export function purgeRequestOperation(disconnect: () => TenantOperation): TenantOperation {
  return {
    kind: 'tenant',
    surface: 'meta',
    name: 'connections.purge',
    summary: 'Remove a mailbox from the workspace with the mail only it brought. Irreversible',
    description:
      "Irreversible. Removes the mailbox (every connection of this account, connected or not) and, in the background, deletes from Vibase the mail only it brought: messages, threads, attachments and their history. Contacts, identities, notes, deals, tasks and mail another mailbox or a form also holds stay. A connected mailbox is disconnected first. Human only, from a signed-in session: the mailbox's owner or a workspace owner. Agents (API keys and agent accounts) are refused with 403 user_required; MCP connectors and the vibase CLI, like every token issued to an OAuth client, with 403 session_required. Send confirm, the mailbox's address. Answers 202 with the connection_purges record (queued); read connection_purges.get to follow it. While a purge of the mailbox is unfinished, asking again answers with that record. 404 for an id naming no connection; 403 not_connection_owner for someone else's mailbox; 400 confirmation_mismatch.",
    tags: ['connections'],
    method: 'post',
    path: '/connections/{id}/purge',
    scope: { resource: 'connections', action: 'write' },
    sessionOnly: true,
    proposal: {
      eligible: false,
      reason: "removing a mailbox and its mail is a person's own act and is not proposable",
    },
    validation: 'handler',
    d1Only: true,
    // A unit that drifted (the mailbox reconnected, disconnected or changed, or another request queued its purge) is planned afresh from what is there now.
    replanOnDrift: true,
    request: { params, body },
    response: { status: 202, schema: connectionPurges.record },
    prepare: async (env, input, ctx) => {
      const id = String(parseInput(params, input.params).id).toLowerCase()
      const confirm = String(parseInput(body, input.body).confirm)
      // Planned first: which row to disconnect decides the program. A refused request builds no disconnect, so it reads no credential.
      const planned = judge(
        env,
        await ctx!.read(
          defineOperation<Account>({
            name: 'connections.purge.plan',
            mutates: false,
            reads: (qc) => accountReads(qc, id),
            build: (found) => {
              const account = accountOf(found)
              return unit({ steps: [], events: [], decode: () => account })
            },
          }),
        ),
        confirm,
      )
      const target = planned.unfinished ? null : planned.live
      const deletion = target
        ? { op: disconnect(), input: { params: { id: target.id }, query: {}, body: undefined } }
        : null
      const disconnecting = deletion
        ? ((await deletion.op.prepare(env, deletion.input, ctx)) as PreparedOperation<unknown>)
        : null
      const purgeId = env.newId()
      const eventId = env.newId()
      const at = codecs.timestamp.write(env.now)
      return defineOperation<Outcome>({
        name: 'connections.purge',
        mutates: true,
        reads: (qc) => ({ ...disconnecting?.reads(qc), ...accountReads(qc, id) }),
        build: (found, qc) => {
          // Judged again on the unit's own reads: the mailbox may have moved to another owner since the plan.
          const { newest, live, unfinished } = judge(env, accountOf(found), confirm)
          if (unfinished) return unit({ steps: [], events: [], decode: () => ({ record: unfinished, queued: false }) })
          // The live row is not the one planned for (a reconnect, a disconnect): plan again.
          if ((live?.id ?? null) !== (target?.id ?? null)) throw new UnitDriftError('connections.purge')
          const disconnected = disconnecting?.build(found, qc)
          const record: ConnectionPurgeRecord = {
            id: purgeId,
            provider: newest.provider as ConnectionPurgeRecord['provider'],
            account_id: newest.account_id,
            connection_id: id,
            mailbox: newest.mailbox,
            status: 'queued',
            counts: null,
            created_by: env.actor.id,
            created_at: at,
            updated_at: at,
            finished_at: null,
          }
          const { counts: _counts, finished_at: _finished, ...row } = record
          const stamp = live ? (found.maybe('before') as Row).__stamp : null
          return unit({
            steps: [
              liveAsRead(qc, newest, live, stamp),
              ...(disconnected?.steps ?? []),
              // The one unfinished purge of an account is the partial unique index's to keep: a conflict inserts nothing, and the assertion below is the drift.
              step(
                qc.db
                  .insertInto('connection_purges')
                  .values(row as never)
                  .onConflict((oc) => oc.doNothing()),
              ),
              step(
                eventStatement(qc, {
                  id: eventId,
                  at,
                  actorId: env.actor.id,
                  type: 'connection_purge.created',
                  resourceType: 'connection_purge',
                  resourceId: purgeId,
                  before: null,
                  after: afterOf(connectionPurges),
                }),
              ),
              assertStep(
                qc,
                sql<SqlBool>`exists ${qc.db.selectFrom('connection_purges').select('connection_purges.id').where('connection_purges.id', '=', purgeId)}`,
              ),
            ],
            events: [...(disconnected?.events ?? []), receipt(connectionPurges, eventId, 'created', purgeId)],
            decode: (rows, f) => ({ record, queued: true, cleanup: disconnected?.decode(rows, f) }),
          })
        },
      })
    },
    // After the commit: the disconnect's credential delete and watch stop, then the kick.
    after: async (value, ctx) => {
      const { record, queued, cleanup } = value as Outcome
      if (cleanup !== undefined) await disconnect().after?.(cleanup, ctx)
      if (queued) ctx.kickPurge()
      return record
    },
  }
}
