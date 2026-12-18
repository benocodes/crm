import { enqueuedOperation } from '../executions/enqueue.js'
import { sendInput } from './send-input.js'
import { sql, type SqlBool } from 'kysely'
import { defineOperation, memberOf, readAll, readMaybe, unit, type QueryContext, type Row } from '@vibase/storage'
import type { InstalledConnector } from '../connections/installed.js'
import type { Authorisation, PrepareContext } from '../registry.js'
import type { PreparedEnv } from '../storage/definition.js'
import { ApiError } from '../errors.js'

export function requireReplyRead(env: PreparedEnv, args: Record<string, unknown>): void {
  if (args.mode === 'reply' && !env.scopes.has({ resource: 'messages', action: 'read' }))
    throw new ApiError(403, 'insufficient_scope', 'requires messages:read')
}
export const SEND_GRANTS = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
]
export function sendConnectionQuery(id: string) {
  return sql<Row>`select c.id, c.identity_id, c.owner_id, c.account_id, c.updated_at, c.granted_scopes, i.value as mailbox
    from connections c join identities i on i.id=c.identity_id
    where c.id=${id} and c.provider='google' and c.status='active' and c.deleted_at is null
      and i.kind='email' and i.own=1 and i.deleted_at is null
      and exists(select 1 from json_each(c.granted_scopes) where value=${SEND_GRANTS[0]})
      and exists(select 1 from json_each(c.granted_scopes) where value=${SEND_GRANTS[1]})`
}
/**
 * [[CHN1071]] D21: a connector's connection that can send: live, `active`, with a connector, holding `send` and its own `email` identity. Whether the connector is installed and carries `email` is the caller's check
 * (it is not in the database); the row is pinned by the guard like the Gmail one.
 */
export function connectorSendQuery(id: string) {
  return sql<Row>`select c.id, c.identity_id, c.owner_id, c.account_id, c.updated_at, c.granted_scopes, c.connector, c.capabilities, i.value as mailbox
    from connections c join identities i on i.id=c.identity_id
    where c.id=${id} and c.connector is not null and c.status='active' and c.deleted_at is null
      and i.kind='email' and i.own=1 and i.deleted_at is null
      and exists(select 1 from json_each(c.capabilities) where value='send')`
}
export function sendAnchorQuery(connection: string, thread: string) {
  return sql<Row>`select m.id as message_id,m.external_id,s.id as source_id,s.provider_message_id,s.provider_thread_id,m.occurred_at
    from messages m join message_sources s on s.message_id=m.id
    where m.thread_id=${thread} and m.kind='message' and m.retracted_at is null and s.connection_id=${connection}
      and exists(select 1 from thread_sources t where t.thread_id=m.thread_id and t.connection_id=s.connection_id and t.provider_thread_id=s.provider_thread_id)
    order by m.occurred_at desc,m.id desc limit 1`
}

/**
 * [[CORE135]] D13: the addresses whose live `email` identity belongs to a live contact with `do_not_contact`. `memberOf` binds the list as one value (D1
 * allows 100 parameters a statement); the addresses are compared as stored, both sides lower-case already.
 */
export function flaggedRecipientsQuery(qc: QueryContext, addresses: readonly string[]) {
  return qc.db
    .selectFrom('identities')
    .innerJoin('contacts', 'contacts.id', 'identities.contact_id')
    .select('identities.value as address')
    .where('identities.kind', '=', 'email')
    .where(memberOf(qc, 'identities', 'value', addresses))
    .where('identities.deleted_at', 'is', null)
    .where('contacts.deleted_at', 'is', null)
    .where('contacts.do_not_contact', '=', 1)
}
const recipientsOf = (args: Record<string, unknown>): string[] =>
  [args.to, args.cc, args.bcc].flatMap((list) => (list ?? []) as string[])

async function authorise(
  connectors: readonly InstalledConnector[],
  env: PreparedEnv,
  args: Record<string, unknown>,
  ctx: PrepareContext,
): Promise<Authorisation> {
  requireReplyRead(env, args)
  const id = String(args.connection_id)
  const google = sendConnectionQuery(id)
  const connector = connectorSendQuery(id)
  const anchor = args.mode === 'reply' ? sendAnchorQuery(id, String(args.thread_id)) : null
  // [[CORE135]] D13: every category but `service` is checked, so a category this code does not know is refused to a flagged contact, never let through.
  const recipients = recipientsOf(args)
  const checked = args.category !== 'service'
  const planned = await ctx.read(
    defineOperation<{ google: Row | null; connector: Row | null; anchor: Row | null; flagged: readonly Row[] }>({
      name: 'messages.send.authorise',
      mutates: false,
      reads: (qc) => ({
        google: readMaybe(google.compile(qc.db)),
        connector: readMaybe(connector.compile(qc.db)),
        ...(anchor ? { anchor: readMaybe(anchor.compile(qc.db)) } : {}),
        ...(checked ? { flagged: readAll(flaggedRecipientsQuery(qc, recipients)) } : {}),
      }),
      build: (found) =>
        unit({
          steps: [],
          events: [],
          decode: () => ({
            google: found.maybe('google'),
            connector: found.maybe('connector'),
            anchor: anchor ? found.maybe('anchor') : null,
            flagged: found.all('flagged'),
          }),
        }),
    }),
  )
  // A connector's connection counts only when its connector is installed now and carries `email` (D21); the answer for anything else is today's code.
  const installed = planned.connector
    ? connectors.find((i) => i.id === planned.connector!.connector && i.channels.includes('email'))
    : undefined
  const c = planned.google ?? (installed ? planned.connector : null)
  const connection = planned.google ? google : connector
  if (!c) throw new ApiError(409, 'connection_cannot_send', 'connection cannot send')
  if (anchor && !planned.anchor)
    throw new ApiError(409, 'no_sendable_connection', 'thread has no sendable anchor on this connection')
  // After the connection and the anchor (853.2). The message names addresses only: the sender may not hold contacts:read.
  if (planned.flagged.length > 0) {
    const refused = new Set(planned.flagged.map((row) => String(row.address)))
    throw new ApiError(
      409,
      'recipient_do_not_contact',
      `do not contact: ${recipients.filter((address) => refused.has(address)).join(', ')}. A message that is not outreach takes category: service`,
    )
  }
  const a = planned.anchor
  // Pin every selected fact, including the independently mutable source and identity rows. The same selector in the guard also pins latest eligibility.
  // The recipients are not a pinned fact: the guard asks again at commit, so a flag set or an identity moved in between aborts the unit.
  const guards = (qc: QueryContext) => [
    planned.google
      ? sql<SqlBool>`exists(select 1 from (${connection}) c where c.identity_id=${c.identity_id} and c.owner_id=${c.owner_id} and c.account_id=${c.account_id} and c.updated_at=${c.updated_at} and c.granted_scopes=${c.granted_scopes} and c.mailbox=${c.mailbox})`
      : sql<SqlBool>`exists(select 1 from (${connection}) c where c.identity_id=${c.identity_id} and c.owner_id=${c.owner_id} and c.account_id=${c.account_id} and c.updated_at=${c.updated_at} and c.granted_scopes=${c.granted_scopes} and c.mailbox=${c.mailbox} and c.connector=${c.connector} and c.capabilities=${c.capabilities})`,
    ...(a && anchor
      ? [
          sql<SqlBool>`exists(select 1 from (${anchor}) a where a.message_id=${a.message_id} and a.external_id=${a.external_id} and a.source_id=${a.source_id} and a.provider_message_id=${a.provider_message_id} and a.provider_thread_id=${a.provider_thread_id} and a.occurred_at=${a.occurred_at})`,
        ]
      : []),
    ...(checked ? [sql<SqlBool>`not exists ${flaggedRecipientsQuery(qc, recipients)}`] : []),
  ]
  return {
    clientRefDomain: String(c.mailbox).split('@')[1],
    resolution: {
      connection_id: id,
      owner_id: c.owner_id,
      mailbox: c.mailbox,
      connector: planned.google ? null : c.connector,
      ...(a ? { anchor: a } : {}),
    },
    guards,
  }
}

export function messageSendOperation(connectors: readonly InstalledConnector[] = []) {
  const op = enqueuedOperation({
    name: 'messages.send',
    summary: 'Send plain-text email',
    description:
      "Sends from a connected Gmail mailbox or from a connector's connection that can send (an installed connector's, as schema.get lists it). A send is category outreach unless you pass category: service, and outreach to a recipient whose contact has do_not_contact is 409 recipient_do_not_contact.",
    path: '/messages/send',
    scope: { resource: 'messages', action: 'write' },
    readScope: { resource: 'messages', action: 'read' },
    transport: 'gmail',
    transportFor: (resolution) => (typeof resolution.connector === 'string' ? 'connector' : 'gmail'),
    input: sendInput,
    authorise: (env, args, ctx) => authorise(connectors, env, args, ctx),
  })
  op.proposal = {
    eligible: true,
    alsoRequires:
      'Reply requires messages:read. New mail needs no read scope. Connection credentials remain human-managed.',
  }
  return op
}
