import { z } from 'zod'
import { readMaybe } from '@vibase/storage'
import { ApiError } from '../errors.js'
import { formatScope } from '../scopes.js'
import { createOperation } from '../storage/crud.js'
import type { PreparedResource } from '../storage/definition.js'
import { normalizeBlockedAddress, normalizeBlockedDomain } from '../connections/capture-input.js'
import { definePreparedResource } from '../storage/definition.js'
import { withColumnSorts } from '../storage/sorts.js'
import { withColumnFilters } from '../storage/column-filters.js'

export type BlockedSenderRecord = {
  id: string
  connection_id: string | null
  kind: 'address' | 'domain'
  value: string
  created_by: string
  created_at: string
  updated_at: string
}

const record = z.object({
  id: z.uuid(),
  connection_id: z
    .uuid()
    .nullable()
    .describe(
      "The connection (mailbox) this entry applies to; null: the entry applies to every mailbox and every form of the instance. Anyone who can read blocked senders sees every entry, a mailbox's included.",
    ),
  kind: z
    .enum(['address', 'domain'])
    .describe('address: one sender (user@example.com); domain: every sender at a bare domain (example.com).'),
  value: z.string().describe('The address or domain, stored trimmed and lowercase.'),
  created_by: z.uuid().describe('The person who added the entry.'),
  created_at: z.string(),
  updated_at: z.string(),
})

// [[CHN410]] P4: the same two normalisers as a connection's own list (`connections.update`), so both accept and refuse the same values; `created_by` is never input.
const create = z.strictObject({
  kind: z.enum(['address', 'domain']).describe('address: one sender; domain: a bare domain, without subdomains.'),
  value: z.string().describe('An address (user@example.com) or a bare domain (example.com); stored lowercase.'),
  connection_id: z
    .uuid()
    .optional()
    .describe(
      'Omit to block for the whole instance (needs blocked_senders:write). Set it to one connection to block only that mailbox: you must own the connection (connections:write), whatever else you hold.',
    ),
})

const writes = (resource: string) => ({ resource, action: 'write' as const })
const missingScope = (resource: string) =>
  new ApiError(403, 'insufficient_scope', `requires ${formatScope(writes(resource))}`)

// The definition, for the create override below to build its own operation from: assigned right after `definePreparedResource` returns.
let self: PreparedResource<any, any> | undefined

/**
 * The blocklist ([[CHN406]] D8, [[CHN410]], [[CORE817]] D22): addresses and domains whose mail is not captured, instance-wide (`connection_id` null) or for one mailbox. Added and lifted by a
 * signed-in person (`humanOnly`, P1), authorised per row ([[CORE796]] 796.37, 817.7): an instance-wide row needs `blocked_senders:write` (owner-only, not agent-grantable); a mailbox's row
 * needs `connections:write` and the connection's own owner, whatever else the caller holds. The gate admits either scope and `override.create` and `hold` decide. Anyone holding
 * `blocked_senders:read` reads every entry (796.38). There is no update: lift an entry and add another.
 * A live duplicate (same kind and normalised value in one scope) is refused in the plan (`409 blocked_sender_exists`, P2, 817.3); the partial unique index is the commit-time backstop.
 * Delete is soft. Capture ([[CHN407]]) applies the null rows and its own connection's; a form applies the null rows only.
 * D1 only: every operation answers `501 not_implemented` on another engine.
 */
const blockedSendersDefinition = definePreparedResource({
  surface: 'meta',
  name: 'blocked_senders',
  eventName: 'blocked_sender',
  table: 'blocked_senders',
  d1Only: true,
  operations: ['list', 'get', 'create', 'delete'],
  notProposable: 'the blocklist is a decision of its owner and is not proposable',
  humanOnly: 'changing the blocklist needs a signed-in person',
  alsoWrittenBy: 'connections',
  descriptions: {
    list: "The blocklist: addresses and domains whose mail is not captured, for the whole instance (connection_id null) or for one mailbox. Everyone who can read blocked senders sees every entry, a mailbox's included. Filter by kind or by value (exact, lowercase). Example: vibase blocked-senders list --kind domain",
    get: 'One blocklist entry. Example: vibase blocked-senders get <id>',
    create:
      "Human only. Block an address or a domain: for the whole instance (leave connection_id out; needs blocked_senders:write, an owner) or for one mailbox (set connection_id; needs connections:write and that you own the connection, whatever else you hold). The value is stored lowercase; a domain is a bare hostname such as example.com (subdomains are not matched here). 409 blocked_sender_exists when the entry is already live in the same scope; 403 user_required for an agent; 404 for an unknown or disconnected connection; 403 not_connection_owner for someone else's. Example: vibase blocked-senders create --kind domain --value spam.example",
    delete:
      "Human only. Lift an entry (soft delete): an instance-wide one needs blocked_senders:write, a mailbox's needs connections:write and that you own the connection (still allowed after it is disconnected). 404 for an unknown or already lifted entry; 403 user_required for an agent; 403 not_connection_owner for someone else's mailbox. Example: vibase blocked-senders delete <id>",
  },
  record,
  create,
  // The create is built by the generic operation, after the scope of the row is checked (817.7): the body first (400), then the scope the row needs.
  override: {
    create: (env, input) => {
      const op = createOperation(self!, env, input)
      const connectionId = (input as { connection_id?: string }).connection_id
      if (!env.scopes.has(writes(connectionId === undefined ? 'blocked_senders' : 'connections')))
        throw missingScope(connectionId === undefined ? 'blocked_senders' : 'connections')
      return op
    },
  },
  // Delete: the generic operation 404s an unknown or lifted id first; then the row's own rule (817.2, 817.7). The owner of a disconnected connection may still lift its entries.
  hold: ({ qc, env, id }) => ({
    read: readMaybe(
      qc.db
        .selectFrom('blocked_senders')
        .leftJoin('connections', 'connections.id', 'blocked_senders.connection_id')
        .select(['blocked_senders.connection_id as connection_id', 'connections.owner_id as owner_id'])
        .where('blocked_senders.id', '=', id),
    ),
    refuse: (row) => {
      if (row?.connection_id == null) {
        if (!env.scopes.has(writes('blocked_senders'))) throw missingScope('blocked_senders')
        return
      }
      if (!env.scopes.has(writes('connections'))) throw missingScope('connections')
      if (row.owner_id !== env.actor.id)
        throw new ApiError(403, 'not_connection_owner', "only the connection's owner can change its blocked senders")
    },
    guard: () => null,
  }),
  // P3: the filter value is trimmed and lowercased, then matched exactly.
  filters: {
    kind: { schema: z.enum(['address', 'domain']) },
    value: { schema: z.string().min(1), normalize: (value) => String(value).trim().toLowerCase() },
  },
  prepare: ({ values }) => {
    const kind = values.kind as 'address' | 'domain'
    try {
      return {
        value:
          kind === 'address'
            ? normalizeBlockedAddress(values.value as string)
            : normalizeBlockedDomain(values.value as string),
      }
    } catch (err) {
      throw new ApiError(400, 'validation_error', `value: ${err instanceof Error ? err.message : 'invalid value'}`)
    }
  },
  conflicts: ({ qc, env, values }) => {
    const connectionId = (values.connection_id as string | undefined) ?? null
    const duplicate = {
      read: readMaybe(
        qc.db
          .selectFrom('blocked_senders')
          .select('blocked_senders.id')
          .where('blocked_senders.kind', '=', values.kind as 'address' | 'domain')
          .where('blocked_senders.value', '=', values.value as string)
          .where('blocked_senders.deleted_at', 'is', null)
          .where('blocked_senders.connection_id', connectionId === null ? 'is' : '=', connectionId)
          .limit(1),
      ),
      refuse: (row: { id?: unknown } | null) => {
        if (row)
          throw new ApiError(
            409,
            'blocked_sender_exists',
            `${String(values.kind)} ${String(values.value)} is already blocked (${String(row.id)})`,
          )
      },
    }
    if (connectionId === null) return [duplicate]
    // A mailbox's entry: the connection must be live (404) and the caller its owner (403), decided in the plan.
    return [
      {
        read: readMaybe(
          qc.db
            .selectFrom('connections')
            .select(['connections.owner_id'])
            .where('connections.id', '=', connectionId)
            .where('connections.deleted_at', 'is', null),
        ),
        refuse: (row: { owner_id?: unknown } | null) => {
          if (!row) throw new ApiError(404, 'not_found', 'connection not found')
          if (row.owner_id !== env.actor.id)
            throw new ApiError(
              403,
              'not_connection_owner',
              "only the connection's owner can change its blocked senders",
            )
        },
      },
      duplicate,
    ]
  },
})
self = blockedSendersDefinition

export const blockedSenders = withColumnFilters(withColumnSorts(blockedSendersDefinition, ['kind', 'value']))
