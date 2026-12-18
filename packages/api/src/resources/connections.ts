import { sql, type Expression } from 'kysely'
import { z } from 'zod'
import type { QueryContext } from '@vibase/storage'
import { definePreparedResource, type DerivedDecl } from '../storage/definition.js'
import { withColumnSorts } from '../storage/sorts.js'
import { withColumnFilters } from '../storage/column-filters.js'
import { LEASE_MS } from '../sync/lease.js'
import { CALENDAR_STREAM, MAIL_STREAM } from '../sync/streams.js'

export type ConnectionRecord = {
  id: string
  provider: string
  /** [[CHN1069]] D20: the installed connector that owns the connection; null for a built-in (Google) one. */
  connector: string | null
  /** [[CHN1069]] D20: what the connection can do. A read always has it; null only in an event of a built-in connection (stored NULL, derived on read). */
  capabilities: string[] | null
  account_id: string
  identity_id: string
  owner_id: string
  status: 'active' | 'reauth_required' | 'suspended'
  granted_scopes: string[]
  connected_at: string
  capture_labels: string[]
  blocked_senders: Array<{ kind: 'address' | 'domain'; value: string }>
  exclude_group_addresses: boolean
  exclude_personal_domains: boolean
  contact_creation: 'sent_and_received' | 'sent' | 'none'
  capture_private_events: boolean
  capture_internal_events: boolean
  capture_events_without_contact: boolean
  created_by: string
  created_at: string
  updated_at: string
  last_synced_at?: string | null
  last_error_code?: string | null
  syncing?: boolean
  disconnected_at?: string | null
  calendar_last_synced_at?: string | null
  calendar_last_error_code?: string | null
}

/** [[CHN983]] D4, D5: what each calendar setting does, said once: the record schema, `connections.update`'s body and the schema catalog (`schema.get`) use them. */
export const CALENDAR_SETTING_DESCRIPTIONS = {
  capture_private_events:
    'Whether Google Calendar events marked private or confidential are captured; false by default, which leaves them out. Applies to Google Calendar capture only.',
  capture_internal_events:
    'Whether Google Calendar events with nobody from outside are captured, ones with only you included; false by default. Outside means an address that is not one of your own and not on the connected address’s domain (a personal-mail domain such as gmail.com is nobody’s team). Applies to Google Calendar capture only.',
  capture_events_without_contact:
    'Whether Google Calendar events are captured when nobody from outside on them is a contact yet; false by default, which takes an event only when at least one outside participant already has a contact. No contact is created either way. Applies to Google Calendar capture only.',
} as const

/** [[CHN983]] D16: the meaning of the two derived calendar fields, said once. */
export const CALENDAR_LAST_SYNCED_DESCRIPTION =
  'When Google Calendar was last brought up to date; null until a calendar sync has finished. Derived, read-only.'
export const CALENDAR_LAST_ERROR_DESCRIPTION =
  'A short code for the last Google Calendar sync failure; null when the last run was fine or none ran. Derived, read-only.'

/** [[CHN1069]] D20: what `connector` and `capabilities` mean, said once: the record schema and the schema catalog (`schema.get`) both use them. */
export const CONNECTOR_DESCRIPTION =
  'The installed connector that owns the connection (its id, as `schema.get` lists under connectors); null for a built-in Google connection.'
export const CAPABILITIES_DESCRIPTION =
  'What the connection can do: capture (its mail is read into Vibase), send (mail goes out through it), bulk_send, delivery_events. For a connector connection, the capabilities chosen at connect; for a Google connection, derived from its grants: capture, and send when both send grants are held.'
/** The send grants of a Google connection ([[CHN1069]] D20): the same pair `messages.send` requires of the connection. */
const GOOGLE_SEND_GRANTS = [
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.send',
] as const

/** The meaning of `disconnected_at`, said once: the record schema and the schema catalog (`schema.get`) both use it ([[CHN857]] D4). */
export const DISCONNECTED_AT_DESCRIPTION =
  'When the mailbox was disconnected; null while connected. Only connections.list with state=disconnected shows a disconnected mailbox. Derived, read-only.'

/** The meaning of `syncing`, said once: the record schema and the schema catalog (`schema.get`) both use it ([[UI827]] D1). */
export const SYNCING_DESCRIPTION =
  'Whether a sync of this mailbox is running or about to start: a run holds the sync lease, or a request made in the last 5 minutes is waiting for one. A run that stopped without finishing can leave this true for up to 5 minutes. Derived, read-only.'

const record = z.object({
  id: z.uuid(),
  provider: z
    .string()
    .describe('The provider of the account: google, or the provider id of the connector that connected it.'),
  connector: z.string().nullable().describe(CONNECTOR_DESCRIPTION),
  capabilities: z.array(z.string()).nullable().describe(CAPABILITIES_DESCRIPTION),
  account_id: z
    .string()
    .describe("The provider's stable id for the account (Google's `sub`). Not the address: an address can change."),
  identity_id: z.uuid().describe("The own identity that is the connected mailbox's address."),
  owner_id: z
    .uuid()
    .describe(
      'The user who owns the connection now; the person whose approval sends from it. A reconnect by another person moves it.',
    ),
  status: z
    .enum(['active', 'reauth_required', 'suspended'])
    .describe(
      'active works; reauth_required when the provider refused the stored grant; suspended when the owner is no longer admitted. A reconnect makes it active again.',
    ),
  granted_scopes: z.array(z.string()).describe('The OAuth scopes the person granted at the provider.'),
  connected_at: z.string().describe('When the connection was made or last reconnected.'),
  capture_labels: z
    .array(z.string())
    .describe(
      'The Gmail label ids whose messages are captured, sorted; INBOX and SENT by default and never empty ([[CHN406]] D4). Change them with connections.update.',
    ),
  blocked_senders: z
    .array(z.object({ kind: z.enum(['address', 'domain']), value: z.string() }))
    .describe(
      "This connection's own blocked addresses and domains, sorted by kind then value (lowercase); none by default. They are the live blocked_senders rows with this connection_id, shown to anyone who can read the connection; instance-wide entries (no connection_id) are not listed here.",
    ),
  exclude_group_addresses: z
    .boolean()
    .describe('Whether mail from group addresses is left out of capture; true by default for a new connection.'),
  exclude_personal_domains: z
    .boolean()
    .describe('Whether mail from personal-mail domains is left out of capture; true by default for a new connection.'),
  contact_creation: z
    .enum(['sent_and_received', 'sent', 'none'])
    .describe(
      'Which captured mail gives an address a contact: sent (the default for a new connection) only the recipients of mail this mailbox sent, sent_and_received every counterparty, none nobody. An address that gets no contact is recorded unattached. Applies to mail captured from now on.',
    ),
  capture_private_events: z.boolean().describe(CALENDAR_SETTING_DESCRIPTIONS.capture_private_events),
  capture_internal_events: z.boolean().describe(CALENDAR_SETTING_DESCRIPTIONS.capture_internal_events),
  capture_events_without_contact: z.boolean().describe(CALENDAR_SETTING_DESCRIPTIONS.capture_events_without_contact),
  created_by: z.uuid(),
  created_at: z.string(),
  updated_at: z.string(),
  last_synced_at: z
    .string()
    .nullable()
    .optional()
    .describe('When the mailbox was last brought up to date; null until a sync has finished. Derived, read-only.'),
  last_error_code: z
    .string()
    .nullable()
    .optional()
    .describe(
      'A short code for the last sync failure; null when the last run was fine or none ran. Derived, read-only.',
    ),
  syncing: z.boolean().optional().describe(SYNCING_DESCRIPTION),
  disconnected_at: z.string().nullable().optional().describe(DISCONNECTED_AT_DESCRIPTION),
  calendar_last_synced_at: z.string().nullable().optional().describe(CALENDAR_LAST_SYNCED_DESCRIPTION),
  calendar_last_error_code: z.string().nullable().optional().describe(CALENDAR_LAST_ERROR_DESCRIPTION),
})

/** The correlated scalar of a derived field: one indexed lookup of the connection's row for one stream ([[CHN1013]] D9). */
const fromMachinery =
  (stream: string, column: string) =>
  (_qc: QueryContext, parent: (column: string) => Expression<unknown>): Expression<unknown> =>
    sql`(select ${sql.ref(`connection_sync_streams.${column}`)} from connection_sync_streams where connection_sync_streams.connection_id = ${parent('id')} and connection_sync_streams.stream = ${stream})`

/**
 * [[UI827]] D2-D5: true for an active connection whose sync lease is ahead of now, or whose recorded request is waiting to be served: made within
 * the last `LEASE_MS` and later than both the last success and the last error. `exists`, so a connection with no state row reads false, never null.
 * "Now" is D1's clock, compared as text with the stored ISO stamps (D3); SQLite only, the resource is `d1Only` (D6).
 */
const syncing = (_qc: QueryContext, parent: (column: string) => Expression<unknown>): Expression<unknown> => {
  const now = sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`
  const windowStart = sql`strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ${`-${LEASE_MS / 1000} seconds`})`
  return sql`exists (select 1 from connection_sync_streams s
    where s.connection_id = ${parent('id')} and s.stream = ${MAIL_STREAM} and ${parent('status')} = 'active'
      and (s.lease_until > ${now}
        or (s.sync_requested_at > ${windowStart}
          and (s.last_success_at is null or s.sync_requested_at > s.last_success_at)
          and (s.last_error_at is null or s.sync_requested_at > s.last_error_at))))`
}

/** [[CHN1069]] D20: the stored array for a connector's connection; for a built-in one, `capture` and, with both send grants, `send`. The value is JSON text, as the column is stored. */
const capabilitiesOnRead = (_qc: QueryContext, parent: (column: string) => Expression<unknown>): Expression<unknown> =>
  sql`coalesce(${parent('capabilities')}, case when ${parent('connector')} is null then
    case when ${sql.join(
      GOOGLE_SEND_GRANTS.map(
        (grant) => sql`exists (select 1 from json_each(${parent('granted_scopes')}) where value = ${grant})`,
      ),
      sql` and `,
    )} then '["capture","send"]' else '["capture"]' end end)`

const derived = {
  last_synced_at: { kind: 'timestamp', expression: fromMachinery(MAIL_STREAM, 'last_synced_at') },
  last_error_code: { kind: 'text', expression: fromMachinery(MAIL_STREAM, 'last_error_code') },
  syncing: { kind: 'boolean', expression: syncing },
  // The row's `deleted_at` ([[CHN857]] D4): derived, so no event carries it.
  disconnected_at: { kind: 'timestamp', expression: (_qc, parent) => parent('deleted_at') },
  calendar_last_synced_at: { kind: 'timestamp', expression: fromMachinery(CALENDAR_STREAM, 'last_success_at') },
  calendar_last_error_code: { kind: 'text', expression: fromMachinery(CALENDAR_STREAM, 'last_error_code') },
} as const satisfies Record<string, DerivedDecl>

/**
 * Connections ([[CHN5]] D3, D20, D42): a grant to one Google account or one connector's account, read and disconnect only. There is no generated create or update route: a connection
 * comes into being in the OAuth callback's unit (`connect.ts`) or in `connections.create`'s (`create.ts`, [[CHN1069]]), the only writers besides the sync engine's status changes. Delete soft-deletes it
 * and removes its three machinery rows in the same unit (D26). Its credentials are in the control database and go once that unit has committed
 * (`withDeleteCleanup`, [[CORE758]] D10): a secret has no history worth keeping. Captured messages and sources stay (D27).
 * D1 only (D29): on another engine every operation answers `501 not_implemented`.
 */
export const connections = withColumnFilters(
  withColumnSorts(
    definePreparedResource({
      notProposable: 'connection management is not proposable',
      surface: 'meta',
      name: 'connections',
      eventName: 'connection',
      // Written by connect, settings, sync and erasure.
      emits: ['created', 'updated'],
      table: 'connections',
      d1Only: true,
      operations: ['list', 'get', 'delete'],
      deletedState: {
        description:
          'connected (default) lists the connected mailboxes; disconnected lists the disconnected ones, newest disconnected first unless sort is given. A cursor belongs to the state it came from.',
      },
      descriptions: {
        delete:
          'Disconnect a mailbox: capture stops and its sign-in is forgotten; everything captured stays. To remove the mail too, use connections.purge.',
      },
      derived,
      readAs: { capabilities: capabilitiesOnRead },
      embed: {
        capture_labels: {
          table: 'connection_capture_labels',
          key: 'connection_id',
          columns: ['label_id'],
          orderBy: ['label_id'],
          scalar: true,
        },
        blocked_senders: {
          table: 'blocked_senders',
          key: 'connection_id',
          columns: ['kind', 'value'],
          orderBy: ['kind', 'value'],
          live: true,
        },
      },
      record,
      after: ({ qc, op, id }) => {
        if (op !== 'delete') return []
        return [
          {
            query: qc.db.deleteFrom('connection_watches').where('connection_id', '=', id),
          },
          // Every stream's row, mail's, calendar's and any later one ([[CHN1013]] D10).
          {
            query: qc.db.deleteFrom('connection_sync_streams').where('connection_id', '=', id),
          },
        ]
      },
    }),
    ['last_synced_at'],
  ),
)
