// Type fixtures ([[CORE35]] Step 1.1): compile-time proof that the generic helpers keep checking. Not a
// Vitest file (never discovered); `pnpm typecheck` includes it. Every `@ts-expect-error` sits on the exact
// offending expression and has a positive sibling; no `any` is involved around a call.
import { type Expression, type ExpressionBuilder, type SqlBool } from 'kysely'
import {
  eq,
  projectAs,
  publicSelect,
  selectColumns,
  type ColumnOf,
  type PublicColumn,
  type QueryContext,
  type StorageDatabase,
  type StorageIdentity,
  type SyncHook,
  type Table,
  type ValueOf,
} from './index.js'

declare const qc: QueryContext

// --- positive siblings -------------------------------------------------------------------------------

const okSelect = selectColumns(qc, 'tasks', ['id', 'title', 'status'])
const okFilter = eq('tasks', 'status', 'open')
const okNullable = eq('tasks', 'assignee_id', null)
const okPublic = publicSelect(qc, 'agents', ['id', 'name'])
const okProjection = projectAs<{ id: string }>()(selectColumns(qc, 'tasks', ['id', 'title']))

// The inferred output of a helper is the exact Pick of the table's row.
async function inferred() {
  const rows = await okSelect.execute()
  const first: { id: string; title: string; status: 'open' | 'done' } = rows[0]!
  // @ts-expect-error title is a string, not a number
  const wrong: number = first.title
  return [first, wrong]
}
type StatusValue = ValueOf<'tasks', 'status'>
const status: StatusValue = 'done'
const columns: ColumnOf<'tasks'> = 'completed_at'
const publicColumns: PublicColumn<'agents'> = 'name'

// --- negative cases ----------------------------------------------------------------------------------

// unknown table
// @ts-expect-error 'nope' is not a table
selectColumns(qc, 'nope', ['id'])

// unknown column
// @ts-expect-error 'nope' is not a column of tasks
selectColumns(qc, 'tasks', ['nope'])

// a column of another table
// @ts-expect-error name belongs to agents, not tasks
selectColumns(qc, 'tasks', ['name'])

// [[CORE809]] D15: an execution's outcome is stored once, on action_executions
const okOutcome = selectColumns(qc, 'action_executions', ['result', 'error_code', 'error_message', 'done_at'])
const okRequest = selectColumns(qc, 'action_requests', ['status', 'decided_at'])
// @ts-expect-error executed_at is no longer a column of action_requests
selectColumns(qc, 'action_requests', ['executed_at'])
// @ts-expect-error result is no longer a column of action_requests
selectColumns(qc, 'action_requests', ['result'])
// @ts-expect-error error_code is no longer a column of action_requests
selectColumns(qc, 'action_requests', ['error_code'])

// wrong value type
// @ts-expect-error title is text
eq('tasks', 'title', 5)
// @ts-expect-error status is 'open' | 'done'
eq('tasks', 'status', 'blocked')
// @ts-expect-error assignee_id is a string or null, never undefined
eq('tasks', 'assignee_id', undefined)

// absent alias (Kysely's own checking, reachable through the exported context)
// @ts-expect-error 'tasks' is not in scope once the table is aliased to t
qc.db.selectFrom('tasks as t').select('tasks.title')

// incompatible projection
// @ts-expect-error id is a string, the record asks for a number
projectAs<{ id: number }>()(selectColumns(qc, 'tasks', ['id']))
// @ts-expect-error the projection lacks the record's `title`
projectAs<{ id: string; title: string }>()(selectColumns(qc, 'tasks', ['id']))

// secret column in a public projection
// @ts-expect-error content_key is a secret column
publicSelect(qc, 'messages', ['id', 'content_key'])

// async hook where a synchronous one is required
declare function defineHook<R extends object>(hook: SyncHook<{ title: string }, R>): void
defineHook((input) => ({ title: input.title }))
// @ts-expect-error a hook may not return a Promise
defineHook(async (input) => ({ title: input.title }))

// an extension guard referencing another table's column
declare function guard<T extends Table>(
  table: T,
  make: (eb: ExpressionBuilder<StorageDatabase, T>) => Expression<SqlBool>,
): void
guard('tasks', (eb) => eb('tasks.title', '=', 'x'))
// @ts-expect-error companies is not in scope of a tasks guard
guard('tasks', (eb) => eb('companies.name', '=', 'x'))
// @ts-expect-error a tasks guard may not read agents.name
guard('tasks', (eb) => eb('agents.name', '=', 'x'))

// --- storage identities (CORE41 C1) ---------------------------------------------------------------------

const okTenantIdentity: StorageIdentity = { kind: 'tenant', actorId: 'a', organizationId: 'o' }
const okAccountIdentity: StorageIdentity = { kind: 'account', actorId: 'a' }
const okInternalIdentity: StorageIdentity = { kind: 'internal', organizationId: null }
const okInternalOrganisation: StorageIdentity = { kind: 'internal', organizationId: 'o' }

// a tenant identity must say which boundary it crosses
// @ts-expect-error `kind` is required
const noKind: StorageIdentity = { actorId: 'a', organizationId: 'o' }
// an account identity names no organisation
// @ts-expect-error an account identity has no organizationId
const accountWithOrganisation: StorageIdentity = { kind: 'account', actorId: 'a', organizationId: 'o' }

export {
  okTenantIdentity,
  okAccountIdentity,
  okInternalIdentity,
  okInternalOrganisation,
  noKind,
  accountWithOrganisation,
}
export { inferred, okFilter, okNullable, okOutcome, okRequest, okProjection, okPublic, publicColumns, status, columns }

// hidden messaging columns ([[CORE58]] P5)
// @ts-expect-error content_key is a secret column of messages
publicSelect(qc, 'messages', ['content_key'])
// @ts-expect-error storage_key is a secret column of files
publicSelect(qc, 'files', ['storage_key'])
export const okHidden = selectColumns(qc, 'messages', ['id', 'content_key'])
export const okPublicMessages = publicSelect(qc, 'messages', ['id', 'version'])

// [[CORE329]]: the control-plane tables are not in the CRM `StorageDatabase`; selecting from any of them is a compile error (each directive goes unused, so the typecheck fails, if a type is restored).
// @ts-expect-error api_keys lives in the control plane
qc.db.selectFrom('api_keys')
// @ts-expect-error webhook_subscriptions lives in the control plane
qc.db.selectFrom('webhook_subscriptions')
// @ts-expect-error webhook_secrets lives in the control plane
qc.db.selectFrom('webhook_secrets')
// @ts-expect-error webhook_dispatch_state lives in the control plane
qc.db.selectFrom('webhook_dispatch_state')
// @ts-expect-error webhook_deliveries lives in the control plane
qc.db.selectFrom('webhook_deliveries')
// [[CORE763]] P3: the connection's credential is a control-plane table too, so a query helper refuses it as a CRM table. No column is named, so only the table can be the error.
// @ts-expect-error 'connection_credentials' is not a CRM Table
selectColumns(qc, 'connection_credentials', [])
