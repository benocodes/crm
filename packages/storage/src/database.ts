import type { ColumnType, Selectable, UpdateType } from 'kysely'

/**
 * The portable table types ([[CORE35]]): what the typed builders see on BOTH engines. They model the real
 * driver differences instead of hiding them: a timestamp is read as `Date` (Postgres) or text (D1) and is
 * always written as ISO-8601 UTC text; ids are minted by the application (D9), so no column is `Generated`.
 * Postgres' generated types stay authoritative for its own connection; the parity tests bind these types to
 * the physical schemas (storage-postgres and storage-d1 each have one).
 */
export type Timestamp = ColumnType<Date | string, string, string>
export type NullableTimestamp = ColumnType<Date | string | null, string | null, string | null>
/** JSON as read: an object (Postgres jsonb) or text (D1); written as JSON text. */
export type JsonValue = ColumnType<unknown, string | null, string | null>
/**
 * [[CORE318]] D1: the property bag, as the DECODED flat object (`toRecord` decodes the D1 text) and written as JSON text. Optional on insert: the
 * column defaults to `{}`, so a writer that names no bag, and the parked Postgres adapter's insert sites, still compile.
 */
export type AdditionalPropsColumn = ColumnType<Record<string, string | number | boolean>, string | undefined, string>
/** A boolean as read: `boolean` (Postgres) or 0/1 (D1); written as a boolean (the D1 runtime encodes it 1/0). */
export type BooleanColumn = ColumnType<boolean | number, boolean, boolean>
/**
 * A text array: Postgres `text[]`, D1 a JSON array of text (the runtime encodes a JS array on write, and `toRecord`
 * decodes on read). The column type models the DECODED value (`string[]`), like the public record does, so a record
 * that mistypes the column (`z.string()`) is a compile error; the raw D1 text never reaches a typed consumer.
 */
export type StringArrayColumn = ColumnType<string[], readonly string[], readonly string[]>
export type NullableStringArrayColumn = ColumnType<
  string[] | null,
  readonly string[] | null | undefined,
  readonly string[] | null
>

/**
 * An integer as the DECODED number (CORE25 P5): Postgres `integer` and `bigint` (`pg` returns bigint as text, decoded in
 * `toRecord`), D1 `INTEGER`. Written as a JS number; a byte size above 2^53 is refused by the codec.
 */
export type IntegerColumn = ColumnType<number, number, number>
export type NullableIntegerColumn = ColumnType<number | null, number | null, number | null>

/** The channels of threads, messages and interactions, one per row of `channels`; `@vibase/api`'s `CHANNELS` is the list in code. */
export type ChannelColumn = 'email' | 'form' | 'linkedin' | 'x' | 'github' | 'discord' | 'phone' | 'video' | 'in_person'
/** One per row of `interaction_kinds`; `@vibase/api`'s `INTERACTION_KINDS` is the list in code. */
export type InteractionKindColumn =
  | 'message'
  | 'reaction'
  | 'meeting'
  | 'call'
  | 'dm'
  | 'follow'
  | 'connection_request'
  | 'connection_accepted'
  | 'comment'

export interface OrganizationsTable {
  id: string
  name: string
  auth_provider: string | null
  auth_org_id: string | null
  created_at: Timestamp
  updated_at: Timestamp
}
export interface PrincipalsTable {
  id: string
  kind: 'user' | 'agent' | 'system'
  created_at: Timestamp
}
export interface EventsTable {
  /** D1 only ([[API105]] D16): the commit-order key SQLite assigns at insert; Postgres keeps `id` as the key. Never written by a program. */
  seq?: number
  id: string
  created_at: Timestamp
  type: string
  resource_type: string
  resource_id: string
  actor_id: string
  before: JsonValue
  after: JsonValue
  /** D1 only ([[CHN857]] D12): set by the purge scrub, which empties `before` and `after`. No program inserts it and no record shows it. */
  scrubbed_at: ColumnType<Date | string | null, never, string>
}
export interface TasksTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  title: string
  description: string | null
  status: 'open' | 'done'
  due_at: NullableTimestamp
  completed_at: NullableTimestamp
  assignee_id: string | null
  created_by: string
  deleted_at: NullableTimestamp
  additional_props: AdditionalPropsColumn
}
export interface CompaniesTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string
  deleted_at: NullableTimestamp
  name: string
  domain: string | null
  owner_id: string | null
  additional_props: AdditionalPropsColumn
}
export interface ContactsTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string
  deleted_at: NullableTimestamp
  name: string | null
  company_id: string | null
  merged_into_id: string | null
  owner_id: string | null
  additional_props: AdditionalPropsColumn
  /** D1 only (migration 0003, [[CORE135]] D12). Optional on insert: the database default `0` is a contact not flagged. */
  do_not_contact: ColumnType<boolean | number, boolean | undefined, boolean>
}
/** The kinds `identities.kind` holds, one per row of `identity_kinds`; `@vibase/api`'s `IDENTITY_KINDS` is the list in code, pinned equal by its `address-kind.typecheck.ts`. */
export type IdentityKindColumn = 'email' | 'phone' | 'linkedin' | 'x' | 'github' | 'instagram' | 'facebook' | 'tiktok'
export interface IdentitiesTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string
  deleted_at: NullableTimestamp
  kind: IdentityKindColumn
  value: string
  contact_id: string | null
  own: BooleanColumn
}
/** Instance-wide reference data ([[CORE721]] D13): the identity kinds `identities.kind` references. Only the CRM genesis writes it ([[CORE758]] D3); no operation reads it. */
export interface IdentityKindsTable {
  kind: string
}
/** One per row of `message_categories` ([[CORE135]] D13a); `@vibase/api`'s `MESSAGE_CATEGORIES` is the list in code. D1 only. */
export interface MessageCategoriesTable {
  category: string
}
/** The CRM reference tables of [[CORE773]] D7, as `identity_kinds`: only the CRM genesis writes them and no operation reads them; `@vibase/api`'s vocabulary constants are pinned equal to their rows. D1 only. */
export interface ChannelsTable {
  channel: string
}
export interface MessageKindsTable {
  kind: string
}
export interface InteractionKindsTable {
  kind: string
}
export interface ConnectionProvidersTable {
  provider: string
}
export interface AssociationRelationsTable {
  relation: string
}
export interface UsersTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  email: string
  name: string | null
  auth_provider: string | null
  auth_subject: string | null
  email_verified: BooleanColumn
}
export interface MembershipsTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  user_id: string
  role: 'owner' | 'member'
  created_by: string
  deleted_at: NullableTimestamp
}
export interface AgentsTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  name: string
  scopes: StringArrayColumn
  disabled_at: NullableTimestamp
  created_by: string
  /** The identity provider that owns the next two columns ([[CORE77]] D23); null for an API-key agent. D1 only: the Postgres adapter has no such columns. */
  auth_provider: string | null
  /** An agent account: the provider user whose role is `agent`. */
  auth_subject: string | null
  /** A delegated agent: the OAuth client the human consented to (with `delegated_by`). */
  auth_client_id: string | null
  delegated_by: string | null
  /** [[CORE666]] D4: a delegated agent's latest sign-in's list (closed, agent-grantable); machinery, never in the record, an answer or an event. D1 only: null for every other agent and before 0031. */
  consented_scopes: NullableStringArrayColumn
  /** [[DX1015]] D2: the automation (its file's base name) this agent belongs to; null for every other agent, unique among the others. D1 only (migration 0010): the Postgres adapter has no such column. */
  automation_name: string | null
  /** [[AGT1043]] D1: `'deploy'` marks the reserved deploy agent; null for every other agent, unique among the others. D1 only (migration 0011): the Postgres adapter has no such column. */
  reserved: string | null
}

// ---- the messaging model (CORE25 D44): capture tables are append-only, the two link tables are soft-deleted ----------
export interface ThreadsTable {
  id: string
  created_at: Timestamp
  created_by: string
  channel: ChannelColumn
  subject: string | null
}
export interface MessagesTable {
  id: string
  created_at: Timestamp
  created_by: string
  thread_id: string
  channel: ChannelColumn
  kind: 'message' | 'reaction'
  external_id: string
  in_reply_to: string | null
  occurred_at: Timestamp
  preview: string
  content_key: string | null
  /** [[CORE574]] D6: the capture fingerprint (lowercase hex SHA-256); null on old rows, reactions and forms. Never exposed (a secret column). */
  content_sha256: string | null
  version: IntegerColumn
  retracted_at: NullableTimestamp
}
export interface InteractionsTable {
  id: string
  created_at: Timestamp
  created_by: string
  kind: InteractionKindColumn
  channel: ChannelColumn
  direction: 'inbound' | 'outbound'
  occurred_at: Timestamp
  thread_id: string | null
  message_id: string | null
  /** [[CORE135]] D1a (D1 only): the columns migration `0002` added; the optional ones have a database default. */
  summary: ColumnType<string | null, string | null | undefined, string | null>
  external_ref: ColumnType<string | null, string | null | undefined, string | null>
  origin: ColumnType<'captured' | 'logged', 'captured' | 'logged' | undefined, 'captured' | 'logged'>
  updated_at: Timestamp
  deleted_at: ColumnType<Date | string | null, string | null | undefined, string | null>
}
export interface FilesTable {
  id: string
  created_at: Timestamp
  created_by: string
  name: string
  mime_type: string
  size_bytes: IntegerColumn
  sha256: string
  storage_key: string
}
/** [[CORE74]] ([[CORE62]] D17): a Markdown note; D1 only (no Postgres table). */
export interface NotesTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  title: string | null
  content: string
  created_by: string
  deleted_at: NullableTimestamp
}
/** [[CORE129]] D2: a named list; membership is an association. D1 only (no Postgres table). `name` is unique among live tags per organisation, case-insensitively. */
export interface TagsTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  name: string
  description: string | null
  created_by: string
  deleted_at: NullableTimestamp
}
/** [[CORE130]] D2: a named sales process. D1 only (no Postgres table). `name` is unique among live pipelines per organisation, case-insensitively. */
export interface PipelinesTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  name: string
  created_by: string
  deleted_at: NullableTimestamp
}
/** [[CORE130]] D2-D4: one step of a pipeline. `kind` is fixed at creation; `position` orders the stages and is not unique. D1 only. */
export interface PipelineStagesTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  pipeline_id: string
  name: string
  kind: 'open' | 'won' | 'lost'
  position: number
  created_by: string
  deleted_at: NullableTimestamp
}
/** [[CORE130]] D2, D7, D9: a potential sale in one stage. `pipeline_id` is the stage's (composite foreign key); `closed_at` is set by the vault (D11). D1 only. */
export interface DealsTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  name: string
  pipeline_id: string
  stage_id: string
  amount_minor: number | null
  currency: string | null
  expected_close_date: string | null
  owner_id: string | null
  company_id: string | null
  closed_at: NullableTimestamp
  created_by: string
  deleted_at: NullableTimestamp
  additional_props: AdditionalPropsColumn
}
/**
 * [[CHN5]] D3, D31: a grant to one Google account, owned by a user. D1 only. `account_id` is Google's `sub`; `granted_scopes` is a
 * JSON array of text. `last_synced_at` and `last_error_code` are joined into the read ([[CHN5]] D42), not stored here.
 */
export interface ConnectionsTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string
  deleted_at: NullableTimestamp
  /** `google`, or the provider id of the connector that owns the row ([[CHN1069]] D11): a key onto `connection_providers`. */
  provider: string
  account_id: string
  identity_id: string
  owner_id: string
  status: 'active' | 'reauth_required' | 'suspended'
  granted_scopes: StringArrayColumn
  connected_at: Timestamp
  /** [[CHN1069]] D11 (migration 0012): the installed connector that owns the row; NULL for a built-in (`google`). Both or neither with `capabilities`. */
  connector: string | null
  /** [[CHN1069]] D11: what the connection can do (a JSON array of capability names, `capture` and `send`); NULL for a built-in, whose capabilities are derived on read. */
  capabilities: NullableStringArrayColumn
  /** [[CHN406]] D1: the capture settings that are scalars (defaults change nothing, D12). D1 only; the lists are the two child tables below. */
  exclude_group_addresses: BooleanColumn
  exclude_personal_domains: BooleanColumn
  contact_creation: 'sent_and_received' | 'sent' | 'none'
  /** [[CHN983]] D4: the calendar capture settings, off by default. D1 only. */
  capture_private_events: ColumnType<boolean | number, boolean | undefined, boolean>
  capture_internal_events: ColumnType<boolean | number, boolean | undefined, boolean>
  capture_events_without_contact: ColumnType<boolean | number, boolean | undefined, boolean>
}
/** [[CHN406]] D2, D4: the Gmail label ids a connection captures; never empty (the migration and the connect callback insert INBOX and SENT). Part of the connection record; no events of its own. D1 only. */
export interface ConnectionCaptureLabelsTable {
  id: string
  connection_id: string
  label_id: string
  created_at: Timestamp
}
/** [[CHN406]] D8, [[CORE817]] D22: blocked senders, instance-wide (`connection_id` null: applied to every mailbox and every form) or one mailbox's own. Soft-deleted; one live (connection_id or null, kind, value). D1 only. */
export interface BlockedSendersTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string
  deleted_at: NullableTimestamp
  connection_id: string | null
  kind: 'address' | 'domain'
  value: string
}
/** [[CHN420]] D1, D3, D6, D7, D10: a website form. Its id is also its principal's (`agents.id`, D3); `public_id` is minted by the vault and never changes. D1 only (no Postgres migration). */
export interface FormsTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string
  deleted_at: NullableTimestamp
  name: string
  public_id: string
  enabled: BooleanColumn
  email_field: string | null
  phone_field: string | null
  name_field: string | null
  consent_text: string | null
  /** The visitor check: `none` or `turnstile` (migration 0027). */
  challenge: 'none' | 'turnstile'
}
/** [[CHN420]] D8: the browser origins a form accepts (written whole by forms.create and forms.update, [[CHN424]]). D1 only. */
export interface FormAllowedOriginsTable {
  id: string
  form_id: string
  origin: string
  created_at: Timestamp
}
/** [[CHN5]] D14: the Gmail `watch` registration of a connection. Machinery; nothing writes it until CHN141. D1 only. */
export interface ConnectionWatchesTable {
  connection_id: string
  created_by: string
  created_at: Timestamp
  address: string
  expires_at: Timestamp
}
/**
 * [[CHN1013]] D1-D3: one row per sync stream of a connection (mail, calendar, any later feed): its lease, request flag, cursor, page token and last error.
 * Keyed by `(connection_id, stream)`; `stream` is free text owned by code. Machinery. D1 only.
 */
export interface ConnectionSyncStreamsTable {
  connection_id: string
  stream: string
  cursor: string | null
  page_token: string | null
  last_synced_at: NullableTimestamp
  full_sync_at: NullableTimestamp
  settings_digest: string | null
  sync_requested_at: NullableTimestamp
  lease_until: NullableTimestamp
  run_id: string | null
  last_started_at: NullableTimestamp
  last_success_at: NullableTimestamp
  last_error_code: string | null
  last_error_at: NullableTimestamp
  created_by: string
  created_at: Timestamp
}
/** [[CORE62]] D1-D2: an undirected edge between two records, stored once in canonical order; D1 only (no Postgres table). */
export interface AssociationsTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string
  deleted_at: NullableTimestamp
  a_type: string
  a_id: string
  b_type: string
  b_id: string
  relation: 'related_to'
}
export interface InteractionParticipantsTable {
  id: string
  created_at: Timestamp
  created_by: string
  interaction_id: string
  identity_id: string
  role: 'from' | 'to' | 'cc' | 'bcc'
  /** [[CORE810]] D17: the display name the channel gave for this address in this role; null when it gave none. */
  name: string | null
}
/** [[CORE980]] D2 (D1 only): a meeting on a calendar. Written by `syncCalendarEvent` alone. */
export interface CalendarEventsTable {
  id: string
  title: string | null
  start_at: Timestamp
  end_at: Timestamp
  all_day: BooleanColumn
  status: 'confirmed' | 'tentative' | 'cancelled'
  location: string | null
  ical_uid: string | null
  /** D7: when the meeting was booked; only ever moves earlier. */
  booked_at: Timestamp
  created_by: string
  created_at: Timestamp
  updated_at: Timestamp
}
/** [[CORE980]] D6 (D1 only): who attends a meeting, by identity. */
export interface CalendarEventAttendeesTable {
  id: string
  event_id: string
  identity_id: string
  role: 'organizer' | 'attendee'
  response: 'needs_action' | 'accepted' | 'declined' | 'tentative'
  name: string | null
  created_by: string
  created_at: Timestamp
}
/** [[CORE980]] D8 (D1 only): a provider that reports a meeting, and its id for it. */
export interface CalendarEventSourcesTable {
  id: string
  event_id: string
  connection_id: string
  external_id: string
  created_by: string
  created_at: Timestamp
}
export interface MessageAttachmentsTable {
  id: string
  created_at: Timestamp
  created_by: string
  message_id: string
  position: IntegerColumn
  file_id: string | null
  type: 'image' | 'file' | 'video' | 'audio'
  name: string | null
  mime_type: string | null
  size_bytes: NullableIntegerColumn
  inline: BooleanColumn
  content_id: string | null
  fetch_status: 'stored' | 'pending' | 'failed' | 'skipped'
  fetch_metadata: JsonValue
  fetch_error: string | null
}
export interface MessageSourcesTable {
  id: string
  created_at: Timestamp
  created_by: string
  message_id: string
  /** Exactly one of `connection_id` and `form_id` is set ([[CHN421]] D10). */
  connection_id: string | null
  form_id: string | null
  provider_message_id: string
  provider_thread_id: string
}
export interface ThreadSourcesTable {
  id: string
  created_at: Timestamp
  created_by: string
  thread_id: string
  /** Exactly one of `connection_id` and `form_id` is set ([[CHN421]] D10). */
  connection_id: string | null
  form_id: string | null
  provider_thread_id: string
}

/** [[AGT8]] D3: an action request (D1 only). `arguments`, `edited_arguments`, `evidence` and `result` are JSON. */
export interface ActionRequestsTable {
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string
  operation: string
  arguments: JsonValue
  edited_arguments: JsonValue
  status: 'pending' | 'approved' | 'rejected' | 'withdrawn' | 'expired' | 'superseded' | 'executed' | 'failed'
  reason: string
  evidence: JsonValue
  contact_id: string | null
  thread_id: string | null
  interaction_id: string | null
  dedup_key: string | null
  expires_at: Timestamp
  decided_by: string | null
  decided_at: NullableTimestamp
  decision_reason: string | null
  superseded_by_id: string | null
  /** [[AGT588]] D7: the server-written one-line summary of the request as proposed; null on a request created before 0030. */
  target_summary: string | null
}

/**
 * [[AGT8]] D11, D59: a durable asynchronous execution (D1 only). `arguments`, `resolution` and `result` are JSON. The lease columns (`attempts`,
 * `next_attempt_at`, `lease_until`, `lease_token`, `dispatched_at`, `last_error_code`) are machinery: written without an event ([[AGT8]] D56).
 */
export interface ActionExecutionsTable {
  connection_id: string | null
  id: string
  created_at: Timestamp
  updated_at: Timestamp
  created_by: string
  authorised_by: string
  action_request_id: string | null
  operation: string
  arguments: JsonValue
  resolution: JsonValue
  status: 'queued' | 'claimed' | 'done' | 'failed'
  client_ref: string
  idempotency_key: string | null
  input_hash: string
  deadline_at: Timestamp
  dispatched_at: NullableTimestamp
  done_at: NullableTimestamp
  attempts: IntegerColumn
  next_attempt_at: Timestamp
  lease_until: NullableTimestamp
  lease_token: string | null
  last_error_code: string | null
  result: JsonValue
  error_code: string | null
  error_message: string | null
}

/** [[CHN857]] D10 (D1 only): the ids a purge may remove or scrub, within one unit; only the purge chunk writes it. */
export interface PurgeStagedTable {
  id: string
}
/** [[CHN857]] D18 (D1 only): one purge of one mailbox. `progress`, the lease and the last error are machinery. */
export interface ConnectionPurgesTable {
  id: string
  provider: string
  account_id: string
  connection_id: string
  mailbox: string
  status: 'queued' | 'running' | 'done'
  counts: JsonValue
  progress: ColumnType<unknown, string | undefined, string>
  lease_until: NullableTimestamp
  lease_token: string | null
  last_error_code: string | null
  last_error_at: NullableTimestamp
  /** [[CORE929]] D17: consecutive failed runs; machinery, never returned. */
  failures: ColumnType<number, number | undefined, number>
  /** [[CORE929]] D17: when the job may be claimed again (null: now); machinery, never returned. */
  retry_at: NullableTimestamp
  finished_at: NullableTimestamp
  created_by: string
  created_at: Timestamp
  updated_at: Timestamp
}
/** [[CHN857]] D16 (D1 only): an R2 key (a blob) or prefix (a message's) a purge still has to delete. */
export interface ConnectionPurgeObjectsTable {
  purge_id: string
  key: string
  kind: 'message_prefix' | 'blob'
}

/**
 * [[CORE875]] D17, D19 (D1 only): one erasure of one person. `contact_id` has no foreign key; `contact_ids` starts with it. `progress`, the lease and the
 * last error are machinery. `erasures.create` queues one ([[CORE898]]).
 */
export interface ErasuresTable {
  id: string
  contact_id: string
  contact_ids: JsonValue
  identity_ids: JsonValue
  status: 'queued' | 'done'
  progress: ColumnType<unknown, string | undefined, string>
  lease_until: NullableTimestamp
  lease_token: string | null
  last_error_code: string | null
  last_error_at: NullableTimestamp
  /** [[CORE929]] D17: consecutive failed runs; machinery, never returned. */
  failures: ColumnType<number, number | undefined, number>
  /** [[CORE929]] D17: when the job may be claimed again (null: now); machinery, never returned. */
  retry_at: NullableTimestamp
  finished_at: NullableTimestamp
  created_by: string
  created_at: Timestamp
  updated_at: Timestamp
}
/** [[CORE875]] D17 (D1 only): an R2 key (a blob) or prefix (a message's) an erasure still has to delete. */
export interface ErasureObjectsTable {
  erasure_id: string
  key: string
  kind: 'message_prefix' | 'blob'
}

export interface StorageDatabase {
  erasures: ErasuresTable
  erasure_objects: ErasureObjectsTable
  purge_staged: PurgeStagedTable
  connection_purges: ConnectionPurgesTable
  connection_purge_objects: ConnectionPurgeObjectsTable
  action_executions: ActionExecutionsTable
  action_requests: ActionRequestsTable
  organizations: OrganizationsTable
  principals: PrincipalsTable
  events: EventsTable
  tasks: TasksTable
  companies: CompaniesTable
  contacts: ContactsTable
  identities: IdentitiesTable
  users: UsersTable
  memberships: MembershipsTable
  agents: AgentsTable
  threads: ThreadsTable
  messages: MessagesTable
  interactions: InteractionsTable
  files: FilesTable
  associations: AssociationsTable
  notes: NotesTable
  tags: TagsTable
  pipelines: PipelinesTable
  pipeline_stages: PipelineStagesTable
  deals: DealsTable
  connections: ConnectionsTable
  connection_capture_labels: ConnectionCaptureLabelsTable
  blocked_senders: BlockedSendersTable
  forms: FormsTable
  form_allowed_origins: FormAllowedOriginsTable
  connection_watches: ConnectionWatchesTable
  connection_sync_streams: ConnectionSyncStreamsTable
  interaction_participants: InteractionParticipantsTable
  message_attachments: MessageAttachmentsTable
  message_sources: MessageSourcesTable
  thread_sources: ThreadSourcesTable
  calendar_events: CalendarEventsTable
  calendar_event_attendees: CalendarEventAttendeesTable
  calendar_event_sources: CalendarEventSourcesTable
  identity_kinds: IdentityKindsTable
  channels: ChannelsTable
  message_kinds: MessageKindsTable
  interaction_kinds: InteractionKindsTable
  connection_providers: ConnectionProvidersTable
  association_relations: AssociationRelationsTable
  message_categories: MessageCategoriesTable
}

export type Table = keyof StorageDatabase & string
export type RowOf<T extends Table> = Selectable<StorageDatabase[T]>
export type ColumnOf<T extends Table> = keyof RowOf<T> & string
/** The value a column accepts in a predicate or an update. */
export type ValueOf<T extends Table, C extends ColumnOf<T>> = UpdateType<
  StorageDatabase[T][C & keyof StorageDatabase[T]]
>

/** Columns that must never appear in a public projection, per table. */
export interface SecretColumns {
  /** [[CORE25]] D23: the object keys never appear in a read schema; the content operations read them with `selectColumns`. */
  messages: 'content_key' | 'content_sha256'
  files: 'storage_key'
}
export type PublicColumn<T extends Table> = Exclude<
  ColumnOf<T>,
  T extends keyof SecretColumns ? SecretColumns[T] : never
>

export type ColumnKind = 'uuid' | 'text' | 'timestamp' | 'json' | 'boolean' | 'string_array' | 'integer'
/** Every table exists physically on both engines (CORE40 migrated the last type-only table; CORE329 removed the control-plane tables, api_keys and the webhook ones). */
export type PhysicalTable = Table

/**
 * Per column: how the value is bound, cast, read and rendered into record JSON. Doubles as the column
 * inventory the schema-parity tests compare to the physical tables; `satisfies` makes a missing or extra
 * column a compile error.
 */
export const COLUMN_KINDS = {
  organizations: {
    id: 'uuid',
    name: 'text',
    auth_provider: 'text',
    auth_org_id: 'text',
    created_at: 'timestamp',
    updated_at: 'timestamp',
  },
  principals: { id: 'uuid', kind: 'text', created_at: 'timestamp' },
  events: {
    seq: 'integer',
    id: 'uuid',
    created_at: 'timestamp',
    type: 'text',
    resource_type: 'text',
    resource_id: 'uuid',
    actor_id: 'uuid',
    before: 'json',
    after: 'json',
    scrubbed_at: 'timestamp',
  },
  purge_staged: { id: 'uuid' },
  connection_purges: {
    id: 'uuid',
    provider: 'text',
    account_id: 'text',
    connection_id: 'uuid',
    mailbox: 'text',
    status: 'text',
    counts: 'json',
    progress: 'json',
    lease_until: 'timestamp',
    lease_token: 'text',
    last_error_code: 'text',
    last_error_at: 'timestamp',
    failures: 'integer',
    retry_at: 'timestamp',
    finished_at: 'timestamp',
    created_by: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
  },
  connection_purge_objects: { purge_id: 'uuid', key: 'text', kind: 'text' },
  erasures: {
    id: 'uuid',
    contact_id: 'uuid',
    contact_ids: 'json',
    identity_ids: 'json',
    status: 'text',
    progress: 'json',
    lease_until: 'timestamp',
    lease_token: 'text',
    last_error_code: 'text',
    last_error_at: 'timestamp',
    failures: 'integer',
    retry_at: 'timestamp',
    finished_at: 'timestamp',
    created_by: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
  },
  erasure_objects: { erasure_id: 'uuid', key: 'text', kind: 'text' },
  tasks: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    title: 'text',
    description: 'text',
    status: 'text',
    due_at: 'timestamp',
    completed_at: 'timestamp',
    assignee_id: 'uuid',
    created_by: 'uuid',
    deleted_at: 'timestamp',
    additional_props: 'json',
  },
  companies: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    created_by: 'uuid',
    deleted_at: 'timestamp',
    name: 'text',
    domain: 'text',
    owner_id: 'uuid',
    additional_props: 'json',
  },
  contacts: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    created_by: 'uuid',
    deleted_at: 'timestamp',
    name: 'text',
    company_id: 'uuid',
    merged_into_id: 'uuid',
    owner_id: 'uuid',
    additional_props: 'json',
    do_not_contact: 'boolean',
  },
  identity_kinds: { kind: 'text' },
  channels: { channel: 'text' },
  message_kinds: { kind: 'text' },
  interaction_kinds: { kind: 'text' },
  connection_providers: { provider: 'text' },
  association_relations: { relation: 'text' },
  message_categories: { category: 'text' },
  identities: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    created_by: 'uuid',
    deleted_at: 'timestamp',
    kind: 'text',
    value: 'text',
    contact_id: 'uuid',
    own: 'boolean',
  },
  users: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    email: 'text',
    name: 'text',
    auth_provider: 'text',
    auth_subject: 'text',
    email_verified: 'boolean',
  },
  memberships: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    user_id: 'uuid',
    role: 'text',
    created_by: 'uuid',
    deleted_at: 'timestamp',
  },
  agents: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    name: 'text',
    scopes: 'string_array',
    disabled_at: 'timestamp',
    created_by: 'uuid',
    auth_provider: 'text',
    auth_subject: 'text',
    auth_client_id: 'text',
    delegated_by: 'uuid',
    consented_scopes: 'string_array',
    automation_name: 'text',
    reserved: 'text',
  },
  threads: {
    id: 'uuid',
    created_at: 'timestamp',
    created_by: 'uuid',
    channel: 'text',
    subject: 'text',
  },
  messages: {
    id: 'uuid',
    created_at: 'timestamp',
    created_by: 'uuid',
    thread_id: 'uuid',
    channel: 'text',
    kind: 'text',
    external_id: 'text',
    in_reply_to: 'text',
    occurred_at: 'timestamp',
    preview: 'text',
    content_key: 'text',
    content_sha256: 'text',
    version: 'integer',
    retracted_at: 'timestamp',
  },
  interactions: {
    id: 'uuid',
    created_at: 'timestamp',
    created_by: 'uuid',
    kind: 'text',
    channel: 'text',
    direction: 'text',
    occurred_at: 'timestamp',
    thread_id: 'uuid',
    message_id: 'uuid',
    summary: 'text',
    external_ref: 'text',
    origin: 'text',
    updated_at: 'timestamp',
    deleted_at: 'timestamp',
  },
  files: {
    id: 'uuid',
    created_at: 'timestamp',
    created_by: 'uuid',
    name: 'text',
    mime_type: 'text',
    size_bytes: 'integer',
    sha256: 'text',
    storage_key: 'text',
  },
  notes: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    title: 'text',
    content: 'text',
    created_by: 'uuid',
    deleted_at: 'timestamp',
  },
  tags: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    name: 'text',
    description: 'text',
    created_by: 'uuid',
    deleted_at: 'timestamp',
  },
  pipelines: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    name: 'text',
    created_by: 'uuid',
    deleted_at: 'timestamp',
  },
  pipeline_stages: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    pipeline_id: 'uuid',
    name: 'text',
    kind: 'text',
    position: 'integer',
    created_by: 'uuid',
    deleted_at: 'timestamp',
  },
  deals: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    name: 'text',
    pipeline_id: 'uuid',
    stage_id: 'uuid',
    amount_minor: 'integer',
    currency: 'text',
    expected_close_date: 'text',
    owner_id: 'uuid',
    company_id: 'uuid',
    closed_at: 'timestamp',
    created_by: 'uuid',
    deleted_at: 'timestamp',
    additional_props: 'json',
  },
  connections: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    created_by: 'uuid',
    deleted_at: 'timestamp',
    provider: 'text',
    account_id: 'text',
    identity_id: 'uuid',
    owner_id: 'uuid',
    status: 'text',
    granted_scopes: 'string_array',
    connected_at: 'timestamp',
    connector: 'text',
    capabilities: 'string_array',
    exclude_group_addresses: 'boolean',
    exclude_personal_domains: 'boolean',
    contact_creation: 'text',
    capture_private_events: 'boolean',
    capture_internal_events: 'boolean',
    capture_events_without_contact: 'boolean',
  },
  connection_capture_labels: {
    id: 'uuid',
    connection_id: 'uuid',
    label_id: 'text',
    created_at: 'timestamp',
  },
  blocked_senders: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    created_by: 'uuid',
    deleted_at: 'timestamp',
    connection_id: 'uuid',
    kind: 'text',
    value: 'text',
  },
  forms: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    created_by: 'uuid',
    deleted_at: 'timestamp',
    name: 'text',
    public_id: 'text',
    enabled: 'boolean',
    email_field: 'text',
    phone_field: 'text',
    name_field: 'text',
    consent_text: 'text',
    challenge: 'text',
  },
  form_allowed_origins: {
    id: 'uuid',
    form_id: 'uuid',
    origin: 'text',
    created_at: 'timestamp',
  },
  connection_watches: {
    connection_id: 'uuid',
    created_by: 'uuid',
    created_at: 'timestamp',
    address: 'text',
    expires_at: 'timestamp',
  },
  connection_sync_streams: {
    connection_id: 'uuid',
    stream: 'text',
    cursor: 'text',
    page_token: 'text',
    last_synced_at: 'timestamp',
    full_sync_at: 'timestamp',
    settings_digest: 'text',
    sync_requested_at: 'timestamp',
    lease_until: 'timestamp',
    run_id: 'text',
    last_started_at: 'timestamp',
    last_success_at: 'timestamp',
    last_error_code: 'text',
    last_error_at: 'timestamp',
    created_by: 'uuid',
    created_at: 'timestamp',
  },
  associations: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    created_by: 'uuid',
    deleted_at: 'timestamp',
    a_type: 'text',
    a_id: 'uuid',
    b_type: 'text',
    b_id: 'uuid',
    relation: 'text',
  },
  interaction_participants: {
    id: 'uuid',
    created_at: 'timestamp',
    created_by: 'uuid',
    interaction_id: 'uuid',
    identity_id: 'uuid',
    role: 'text',
    name: 'text',
  },
  message_attachments: {
    id: 'uuid',
    created_at: 'timestamp',
    created_by: 'uuid',
    message_id: 'uuid',
    position: 'integer',
    file_id: 'uuid',
    type: 'text',
    name: 'text',
    mime_type: 'text',
    size_bytes: 'integer',
    inline: 'boolean',
    content_id: 'text',
    fetch_status: 'text',
    fetch_metadata: 'json',
    fetch_error: 'text',
  },
  message_sources: {
    id: 'uuid',
    created_at: 'timestamp',
    created_by: 'uuid',
    message_id: 'uuid',
    connection_id: 'uuid',
    form_id: 'uuid',
    provider_message_id: 'text',
    provider_thread_id: 'text',
  },
  action_requests: {
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    created_by: 'uuid',
    operation: 'text',
    arguments: 'json',
    edited_arguments: 'json',
    status: 'text',
    reason: 'text',
    evidence: 'json',
    contact_id: 'uuid',
    thread_id: 'uuid',
    interaction_id: 'uuid',
    dedup_key: 'text',
    expires_at: 'timestamp',
    decided_by: 'uuid',
    decided_at: 'timestamp',
    decision_reason: 'text',
    superseded_by_id: 'uuid',
    target_summary: 'text',
  },
  action_executions: {
    connection_id: 'uuid',
    id: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
    created_by: 'uuid',
    authorised_by: 'uuid',
    action_request_id: 'uuid',
    operation: 'text',
    arguments: 'json',
    resolution: 'json',
    status: 'text',
    client_ref: 'text',
    idempotency_key: 'text',
    input_hash: 'text',
    deadline_at: 'timestamp',
    dispatched_at: 'timestamp',
    done_at: 'timestamp',
    attempts: 'integer',
    next_attempt_at: 'timestamp',
    lease_until: 'timestamp',
    lease_token: 'text',
    last_error_code: 'text',
    result: 'json',
    error_code: 'text',
    error_message: 'text',
  },
  thread_sources: {
    id: 'uuid',
    created_at: 'timestamp',
    created_by: 'uuid',
    thread_id: 'uuid',
    connection_id: 'uuid',
    form_id: 'uuid',
    provider_thread_id: 'text',
  },
  calendar_events: {
    id: 'uuid',
    title: 'text',
    start_at: 'timestamp',
    end_at: 'timestamp',
    all_day: 'boolean',
    status: 'text',
    location: 'text',
    ical_uid: 'text',
    booked_at: 'timestamp',
    created_by: 'uuid',
    created_at: 'timestamp',
    updated_at: 'timestamp',
  },
  calendar_event_attendees: {
    id: 'uuid',
    event_id: 'uuid',
    identity_id: 'uuid',
    role: 'text',
    response: 'text',
    name: 'text',
    created_by: 'uuid',
    created_at: 'timestamp',
  },
  calendar_event_sources: {
    id: 'uuid',
    event_id: 'uuid',
    connection_id: 'uuid',
    external_id: 'text',
    created_by: 'uuid',
    created_at: 'timestamp',
  },
} as const satisfies { [T in PhysicalTable]: { [C in ColumnOf<T>]: ColumnKind } }
