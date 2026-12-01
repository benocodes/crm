// [[CORE199]] D10, D12 built by [[CORE201]]: the two checked-in lists of the registry filter contract. Plain data in package source, so the contract test
// checks them and discovery derives `indexed` from them at runtime (a column filter is indexed unless it is listed here).

/** A list x column filter whose `eq` D1 plan (default order) is not searched through an index that constrains that column, accepted with a reason. Exact: the contract fails on a missing, obsolete or unknown entry. */
export interface StatedFilterCost {
  readonly list: string
  readonly filter: string
  readonly reason: string
}
/** A hand-written registry list outside the filter rollout, with the reason. */
export interface FilterExemption {
  readonly list: string
  readonly reason: string
}

const COLUMN =
  "no (organization_id, column, id) index (D12): eq reads the organisation's live rows, hundreds to low thousands outside mail"
const MAIL =
  "no index constrains this column (D12): eq reads the organisation's live rows of a mail table, the largest tables; a measured slow filter gets an (organization_id, column, id) index at the next migration (D12)"
// Reasons that name an existing index are checked against the D1 migrations (every index and UNIQUE constraint of the table, partial ones included).
/** An index can be searched by this column alone (organization_id is always bound), but the plan at the default order searches the (organization_id, id) index instead, to avoid a sort. */
const kept = (index: string, shape: string) =>
  `${index} ${shape} can be searched by this column alone, but the plan at the default order searches the (organization_id, id) index instead, to avoid a sort, so eq reads the organisation's live rows; the D12 remedy is an (organization_id, column, id) index`
/** The only index with this column has columns before it: eq on this column alone cannot search it. */
const behind = (index: string, shape: string, need: string, remedy: string) =>
  `${index} ${shape} has this column after ${need}, so eq on this column alone cannot search it and reads the organisation's live rows; add ${need} to the filter, or (D12) ${remedy}`
/** The only indexes with this column are partial, and a bare eq does not imply their WHERE clause. */
const partial = (index: string, shape: string, where: string) =>
  `only the partial index ${index} ${shape} WHERE ${where} has this column, and a bare eq does not imply that condition, so eq reads the organisation's live rows; the D12 remedy is an (organization_id, column, id) index`
const SMALL =
  'the table holds a handful of rows per workspace (D12) and no index constrains this column: eq reads them all'
// [[CORE188]] D5: action_executions is read through `operation IN (the readable operations)`, so the planner searches the (organization_id, operation) index once
// per operation, and every other column is checked on those rows.
const EXECUTION =
  'the visibility predicate is operation IN (the readable operations): the planner searches the (organization_id, operation) index per operation and this column is checked on those rows'

export const STATED_FILTER_COSTS: readonly StatedFilterCost[] = [
  { list: 'tasks', filter: 'title', reason: COLUMN },
  { list: 'tasks', filter: 'description', reason: COLUMN },
  { list: 'tasks', filter: 'status', reason: COLUMN },
  { list: 'tasks', filter: 'due_at', reason: COLUMN },
  { list: 'tasks', filter: 'completed_at', reason: COLUMN },
  { list: 'tasks', filter: 'assignee_id', reason: COLUMN },
  { list: 'tasks', filter: 'created_by', reason: COLUMN },
  { list: 'tasks', filter: 'created_at', reason: COLUMN },
  { list: 'tasks', filter: 'updated_at', reason: COLUMN },
  { list: 'companies', filter: 'name', reason: COLUMN },
  {
    list: 'companies',
    filter: 'owner_id',
    reason: kept('idx_companies_organization_id_owner_id', '(organization_id, owner_id)'),
  },
  { list: 'companies', filter: 'created_by', reason: COLUMN },
  { list: 'companies', filter: 'created_at', reason: COLUMN },
  { list: 'companies', filter: 'updated_at', reason: COLUMN },
  { list: 'contacts', filter: 'name', reason: COLUMN },
  {
    list: 'contacts',
    filter: 'company_id',
    reason: kept('idx_contacts_organization_id_company_id', '(organization_id, company_id)'),
  },
  {
    list: 'contacts',
    filter: 'owner_id',
    reason: kept('idx_contacts_organization_id_owner_id', '(organization_id, owner_id)'),
  },
  { list: 'contacts', filter: 'merged_into_id', reason: COLUMN },
  { list: 'contacts', filter: 'created_by', reason: COLUMN },
  { list: 'contacts', filter: 'created_at', reason: COLUMN },
  { list: 'contacts', filter: 'updated_at', reason: COLUMN },
  {
    list: 'identities',
    filter: 'kind',
    reason: kept('idx_identities_address_unique', '(organization_id, kind, value) over live rows'),
  },
  { list: 'identities', filter: 'contact_id', reason: kept('idx_identities_contact_id', '(contact_id)') },
  { list: 'identities', filter: 'own', reason: COLUMN },
  { list: 'identities', filter: 'created_by', reason: COLUMN },
  { list: 'identities', filter: 'created_at', reason: COLUMN },
  { list: 'identities', filter: 'updated_at', reason: COLUMN },
  { list: 'notes', filter: 'title', reason: COLUMN },
  { list: 'notes', filter: 'content', reason: COLUMN },
  { list: 'notes', filter: 'created_by', reason: COLUMN },
  { list: 'notes', filter: 'created_at', reason: COLUMN },
  { list: 'notes', filter: 'updated_at', reason: COLUMN },
  { list: 'tags', filter: 'description', reason: COLUMN },
  { list: 'tags', filter: 'created_by', reason: COLUMN },
  { list: 'tags', filter: 'created_at', reason: COLUMN },
  { list: 'tags', filter: 'updated_at', reason: COLUMN },
  { list: 'pipelines', filter: 'created_by', reason: COLUMN },
  { list: 'pipelines', filter: 'created_at', reason: COLUMN },
  { list: 'pipelines', filter: 'updated_at', reason: COLUMN },
  {
    list: 'pipeline_stages',
    filter: 'name',
    reason: behind(
      'idx_pipeline_stages_live_name',
      '(organization_id, pipeline_id, name) over live rows',
      'pipeline_id',
      'an (organization_id, name, id) index',
    ),
  },
  { list: 'pipeline_stages', filter: 'kind', reason: COLUMN },
  { list: 'pipeline_stages', filter: 'position', reason: COLUMN },
  { list: 'pipeline_stages', filter: 'created_by', reason: COLUMN },
  { list: 'pipeline_stages', filter: 'created_at', reason: COLUMN },
  { list: 'pipeline_stages', filter: 'updated_at', reason: COLUMN },
  { list: 'deals', filter: 'name', reason: COLUMN },
  {
    list: 'deals',
    filter: 'pipeline_id',
    reason: kept('idx_deals_organization_id_pipeline_id', '(organization_id, pipeline_id)'),
  },
  {
    list: 'deals',
    filter: 'stage_id',
    reason: kept('idx_deals_organization_id_stage_id', '(organization_id, stage_id)'),
  },
  { list: 'deals', filter: 'amount_minor', reason: COLUMN },
  { list: 'deals', filter: 'currency', reason: COLUMN },
  { list: 'deals', filter: 'expected_close_date', reason: COLUMN },
  {
    list: 'deals',
    filter: 'owner_id',
    reason: kept('idx_deals_organization_id_owner_id', '(organization_id, owner_id)'),
  },
  {
    list: 'deals',
    filter: 'company_id',
    reason: kept('idx_deals_organization_id_company_id', '(organization_id, company_id)'),
  },
  { list: 'deals', filter: 'closed_at', reason: COLUMN },
  { list: 'deals', filter: 'created_by', reason: COLUMN },
  { list: 'deals', filter: 'created_at', reason: COLUMN },
  { list: 'deals', filter: 'updated_at', reason: COLUMN },
  {
    list: 'connections',
    filter: 'provider',
    reason: kept('idx_connections_live_account', '(organization_id, provider, account_id) over live rows'),
  },
  {
    list: 'connections',
    filter: 'account_id',
    reason: behind(
      'idx_connections_live_account',
      '(organization_id, provider, account_id) over live rows',
      'provider',
      'an (organization_id, account_id, id) index',
    ),
  },
  { list: 'connections', filter: 'identity_id', reason: SMALL },
  { list: 'connections', filter: 'owner_id', reason: kept('idx_connections_owner', '(owner_id)') },
  { list: 'connections', filter: 'status', reason: SMALL },
  { list: 'connections', filter: 'connected_at', reason: SMALL },
  { list: 'connections', filter: 'exclude_group_addresses', reason: SMALL },
  { list: 'connections', filter: 'exclude_personal_domains', reason: SMALL },
  { list: 'connections', filter: 'contact_creation', reason: SMALL },
  { list: 'connections', filter: 'created_by', reason: SMALL },
  { list: 'connections', filter: 'created_at', reason: SMALL },
  { list: 'connections', filter: 'updated_at', reason: SMALL },
  { list: 'blocked_senders', filter: 'value', reason: SMALL },
  { list: 'blocked_senders', filter: 'created_by', reason: SMALL },
  { list: 'blocked_senders', filter: 'created_at', reason: SMALL },
  { list: 'blocked_senders', filter: 'updated_at', reason: SMALL },
  { list: 'forms', filter: 'name', reason: SMALL },
  { list: 'forms', filter: 'enabled', reason: SMALL },
  { list: 'forms', filter: 'email_field', reason: SMALL },
  { list: 'forms', filter: 'phone_field', reason: SMALL },
  { list: 'forms', filter: 'name_field', reason: SMALL },
  { list: 'forms', filter: 'consent_text', reason: SMALL },
  { list: 'forms', filter: 'challenge', reason: SMALL },
  { list: 'forms', filter: 'created_by', reason: SMALL },
  { list: 'forms', filter: 'created_at', reason: SMALL },
  { list: 'forms', filter: 'updated_at', reason: SMALL },
  { list: 'threads', filter: 'channel', reason: MAIL },
  { list: 'threads', filter: 'subject', reason: MAIL },
  { list: 'threads', filter: 'created_by', reason: MAIL },
  { list: 'threads', filter: 'created_at', reason: MAIL },
  {
    list: 'messages',
    filter: 'thread_id',
    reason: kept('idx_messages_thread_occurred', '(organization_id, thread_id, occurred_at, id)'),
  },
  {
    list: 'messages',
    filter: 'channel',
    reason: kept('idx_messages_external_id_unique', '(organization_id, channel, external_id)'),
  },
  { list: 'messages', filter: 'kind', reason: MAIL },
  {
    list: 'messages',
    filter: 'external_id',
    reason: behind(
      'idx_messages_external_id_unique',
      '(organization_id, channel, external_id)',
      'channel',
      'an (organization_id, external_id, id) index',
    ),
  },
  { list: 'messages', filter: 'in_reply_to', reason: MAIL },
  { list: 'messages', filter: 'preview', reason: MAIL },
  { list: 'messages', filter: 'version', reason: MAIL },
  { list: 'messages', filter: 'retracted_at', reason: MAIL },
  { list: 'messages', filter: 'created_by', reason: MAIL },
  { list: 'messages', filter: 'created_at', reason: MAIL },
  { list: 'interactions', filter: 'kind', reason: MAIL },
  { list: 'interactions', filter: 'channel', reason: MAIL },
  { list: 'interactions', filter: 'direction', reason: MAIL },
  {
    list: 'interactions',
    filter: 'thread_id',
    reason: kept('idx_interactions_thread_occurred', '(organization_id, thread_id, occurred_at)'),
  },
  { list: 'interactions', filter: 'created_by', reason: MAIL },
  { list: 'interactions', filter: 'created_at', reason: MAIL },
  { list: 'files', filter: 'name', reason: COLUMN },
  { list: 'files', filter: 'mime_type', reason: COLUMN },
  { list: 'files', filter: 'size_bytes', reason: COLUMN },
  { list: 'files', filter: 'sha256', reason: kept('idx_files_sha256', '(organization_id, sha256)') },
  { list: 'files', filter: 'created_by', reason: COLUMN },
  { list: 'files', filter: 'created_at', reason: COLUMN },
  { list: 'contact_files', filter: 'created_by', reason: COLUMN },
  { list: 'contact_files', filter: 'created_at', reason: COLUMN },
  { list: 'contact_files', filter: 'updated_at', reason: COLUMN },
  { list: 'company_files', filter: 'created_by', reason: COLUMN },
  { list: 'company_files', filter: 'created_at', reason: COLUMN },
  { list: 'company_files', filter: 'updated_at', reason: COLUMN },
  { list: 'memberships', filter: 'role', reason: SMALL },
  { list: 'memberships', filter: 'created_by', reason: SMALL },
  { list: 'memberships', filter: 'created_at', reason: SMALL },
  { list: 'memberships', filter: 'updated_at', reason: SMALL },
  { list: 'agents', filter: 'name', reason: SMALL },
  { list: 'agents', filter: 'disabled_at', reason: SMALL },
  { list: 'agents', filter: 'created_by', reason: SMALL },
  { list: 'agents', filter: 'created_at', reason: SMALL },
  { list: 'agents', filter: 'updated_at', reason: SMALL },
  {
    list: 'agents',
    filter: 'auth_provider',
    reason: partial(
      'idx_agents_auth_subject_unique and idx_agents_auth_client_unique',
      '(auth_provider, ...)',
      'auth_subject IS NOT NULL, or auth_client_id IS NOT NULL',
    ),
  },
  {
    list: 'agents',
    filter: 'auth_subject',
    reason: partial('idx_agents_auth_subject_unique', '(auth_provider, auth_subject)', 'auth_subject IS NOT NULL'),
  },
  {
    list: 'agents',
    filter: 'auth_client_id',
    reason: partial(
      'idx_agents_auth_client_unique',
      '(auth_provider, auth_client_id, delegated_by)',
      'auth_client_id IS NOT NULL',
    ),
  },
  {
    list: 'agents',
    filter: 'delegated_by',
    reason: partial(
      'idx_agents_auth_client_unique',
      '(auth_provider, auth_client_id, delegated_by)',
      'auth_client_id IS NOT NULL',
    ),
  },
  {
    list: 'action_requests',
    filter: 'operation',
    reason: kept('idx_action_requests_organization_operation', '(organization_id, operation)'),
  },
  { list: 'action_requests', filter: 'reason', reason: COLUMN },
  { list: 'action_requests', filter: 'target_summary', reason: COLUMN },
  {
    list: 'action_requests',
    filter: 'contact_id',
    reason: kept('idx_action_requests_contact', '(organization_id, contact_id) where contact_id is not null'),
  },
  {
    list: 'action_requests',
    filter: 'thread_id',
    reason: kept('idx_action_requests_thread', '(organization_id, thread_id) where thread_id is not null'),
  },
  {
    list: 'action_requests',
    filter: 'interaction_id',
    reason: kept(
      'idx_action_requests_interaction',
      '(organization_id, interaction_id) where interaction_id is not null',
    ),
  },
  {
    list: 'action_requests',
    filter: 'dedup_key',
    reason: partial(
      'idx_action_requests_pending_dedup',
      '(organization_id, dedup_key)',
      "status = 'pending' AND dedup_key IS NOT NULL",
    ),
  },
  {
    list: 'action_requests',
    filter: 'expires_at',
    reason: partial('idx_action_requests_pending_expiry', '(expires_at)', "status = 'pending'"),
  },
  { list: 'action_requests', filter: 'decided_by', reason: COLUMN },
  { list: 'action_requests', filter: 'decided_at', reason: COLUMN },
  { list: 'action_requests', filter: 'decision_reason', reason: COLUMN },
  { list: 'action_requests', filter: 'superseded_by_id', reason: COLUMN },
  { list: 'action_requests', filter: 'error_code', reason: COLUMN },
  { list: 'action_requests', filter: 'error_message', reason: COLUMN },
  { list: 'action_requests', filter: 'executed_at', reason: COLUMN },
  {
    list: 'action_requests',
    filter: 'created_by',
    reason: kept('idx_action_requests_organization_created_by', '(organization_id, created_by)'),
  },
  { list: 'action_requests', filter: 'created_at', reason: COLUMN },
  { list: 'action_requests', filter: 'updated_at', reason: COLUMN },
  {
    list: 'action_executions',
    filter: 'created_by',
    reason: `${EXECUTION}; the only other index with this column, idx_action_executions_idempotency (organization_id, created_by, idempotency_key) WHERE idempotency_key IS NOT NULL, is partial`,
  },
  { list: 'action_executions', filter: 'authorised_by', reason: EXECUTION },
  {
    list: 'action_executions',
    filter: 'idempotency_key',
    reason: `${EXECUTION}; the only index with this column, idx_action_executions_idempotency (organization_id, created_by, idempotency_key) WHERE idempotency_key IS NOT NULL, is partial and has it after created_by`,
  },
  { list: 'action_executions', filter: 'error_code', reason: EXECUTION },
  { list: 'action_executions', filter: 'error_message', reason: EXECUTION },
  { list: 'action_executions', filter: 'deadline_at', reason: EXECUTION },
  { list: 'action_executions', filter: 'done_at', reason: EXECUTION },
  { list: 'action_executions', filter: 'created_at', reason: EXECUTION },
  { list: 'action_executions', filter: 'updated_at', reason: EXECUTION },
]

const HAND_WRITTEN =
  'a hand-written list with its own query, paged by association or user id, that no definition generates; it is exempt from sorting too (CORE170 D15)'
export const FILTER_EXEMPT_LISTS: readonly FilterExemption[] = [
  { list: 'associations', reason: `${HAND_WRITTEN}: oriented edges of an anchor, filtered by type and id` },
  { list: 'users', reason: `${HAND_WRITTEN}: users with a live membership` },
  {
    list: 'events',
    reason:
      'the change feed (API214): equality filters on type, resource_type and resource_id only (API6 D5), served by one prepared feed program rather than a definition',
  },
]
