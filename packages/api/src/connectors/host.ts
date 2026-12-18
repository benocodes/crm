// The host ([[CHN1070]] D15, D16): the plain object core builds per call and binds to the calling connector. A connector reaches core only through it: it captures pushed messages through the existing pipeline, sets a
// connection's status, lists its own connections and reads its provider's settings and its connections' credentials through ports composition builds. Every method acts only on this connector's live connections and refuses
// any other by name, with no write and no event. The scoping is for correctness and tests, not a security boundary: a connector is as trusted as core (1066.10).
//
// Nothing here names the control binding or the sealing key: the settings and credential ports are handed in (`ConnectorHostPorts`), built by the composition from the control store.
import { sql, type SqlBool } from 'kysely'
import type { ConnectorHostErrorCode } from '@vibase/connector'
import { z } from 'zod'
import {
  UnitDriftError,
  assertStep,
  defineOperation,
  execute,
  readMaybe,
  readSet,
  step,
  ts,
  unit,
  type EventReceipt,
  type Row,
  type StorageBinding,
  type StorageIdentity,
} from '@vibase/storage'
import type { ChannelMessage, ChannelPort } from '../channels/port.js'
import { sourced } from '../channels/gmail/sync.js'
import { htmlToMdast, textToMdast } from '../channels/gmail/mapper.js'
import { toPlainText } from '../channels/markdown.js'
import { captureFilter } from '../connections/capture-filter.js'
import { captureSettingsRead, type CaptureSettings } from '../connections/capture-settings.js'
import { captureMessages, type PipelineContext } from '../messaging/pipeline.js'
import type { BuiltIns } from '../resources/built-ins.js'
import type { StreamPrimitives } from '../messaging/streams.js'
import type { ObjectStore } from '../objects/store.js'
import { eventStatement } from '../outbox.js'
import { connections } from '../resources/connections.js'
import { ScopeSet } from '../scopes.js'
import { afterOf, selectRecord, toRecord } from '../storage/crud.js'
import type { PreparedEnv } from '../storage/definition.js'

/** What the host's error codes are (1070.12): the kit's one union, so the fake host an author tests against and this host cannot drift at compile time (1072.8). */
export type { ConnectorHostErrorCode }

/** A refusal by the host. `message` names the rule, never a message's content or a credential. */
export class ConnectorHostError extends Error {
  override name = 'ConnectorHostError'
  constructor(
    readonly code: ConnectorHostErrorCode,
    message: string,
  ) {
    super(message)
  }
}

/** D17 (1070.6): what the host needs of the control plane, built by the composition from the control store. */
export interface ConnectorHostPorts {
  /** The values stored under a provider id, secrets unsealed; `{}` when none is set. */
  settings(providerId: string): Promise<Record<string, string>>
  /** The connection's newest credential, unsealed; null when it has none. */
  credential(connectionId: string): Promise<unknown | null>
  /** Seals and stores a credential for the connection, replacing the earlier ones; attributed to `createdBy` (the connection's owner). No event. */
  storeCredential(connectionId: string, createdBy: string, credential: unknown): Promise<void>
}

export interface ConnectorHostDeps {
  binding: StorageBinding
  organizationId: string
  objects: ObjectStore
  streams: StreamPrimitives
  clock: () => Date
  newId: () => string
  randomBytes: (n: number) => Uint8Array
  attachmentMaxBytes?: number
  builtIns?: BuiltIns
  ports: ConnectorHostPorts
  /** [[CHN1072]] 1072.6: the env's Workflow binding of one connector's declared key (`connectorWorkflowBinding`), read by the composition; absent or undefined when the env has none. */
  workflowBinding?: (connectorId: string, key: string) => unknown
}

/** The part of an installed connector the host is bound to. */
export interface HostBinding {
  readonly id: string
  readonly provider: { readonly id: string }
  /** The Workflow classes the connector declares, by key: only the keys are read here. */
  readonly workflows?: Readonly<Record<string, unknown>>
}

/** [[CHN1072]] D9 (1072.3): the env binding of a connector's Workflow, `CONNECTOR_<ID>_<KEY>` upper-cased with `-` as `_`. The generated config names it; the host reads it. */
export const connectorWorkflowBinding = (connectorId: string, key: string): string =>
  `CONNECTOR_${connectorId}_${key}`.toUpperCase().replaceAll('-', '_')

/** The host's methods, structurally the kit's `ConnectorHost` (this package's only use of `@vibase/connector` is the type-only import of the error-code union; a type test holds the two assignable). */
export interface ConnectorHostApi {
  capture(
    connectionId: string,
    messages: readonly unknown[],
  ): Promise<{ captured: number; existing: number; skipped: number }>
  setStatus(connectionId: string, status: string, reason?: string): Promise<void>
  connections(): Promise<Array<{ id: string; capabilities: string[]; address?: string }>>
  settings(): Promise<Record<string, string>>
  credentials(connectionId: string): Promise<unknown>
  storeCredential(connectionId: string, credential: unknown): Promise<void>
  workflow(name: string): {
    create(options?: { id?: string; params?: unknown }): Promise<unknown>
    get(id: string): Promise<unknown>
  }
}

/** D16: at most this many messages per call. */
export const CAPTURE_MAX_MESSAGES = 25
const STATUSES = ['active', 'reauth_required', 'suspended'] as const

interface ConnectionRow {
  id: string
  provider: string
  connector: string | null
  capabilities: string[] | null
  status: string
  deleted_at: string | null
  owner_id: string
  address: string
}

const bytes = z.instanceof(Uint8Array)
// a message participant is an address or a number: the two kinds a channel message carries, a subset of IDENTITY_KINDS
const PARTICIPANT_KINDS = ['email', 'phone'] as const
const participant = z.strictObject({
  kind: z.enum(PARTICIPANT_KINDS),
  value: z.string().min(1),
  name: z.string().optional(),
  role: z.enum(['from', 'to', 'cc', 'bcc']),
})
const captured = z.strictObject({
  provider_message_id: z.string().min(1).max(1024),
  provider_thread_id: z.string().min(1).max(1024),
  external_id: z.string().min(1).max(1024),
  fallback_external_id: z.string().min(1).max(1024).optional(),
  in_reply_to: z.string().min(1).nullable(),
  thread_hints: z.array(z.string().min(1)).max(20),
  occurred_at: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}T/)
    .refine((v) => !Number.isNaN(Date.parse(v))),
  subject: z.string().nullable(),
  participants: z
    .array(participant)
    .min(1)
    .refine((ps) => ps.some((p) => p.role === 'from')),
  sent_by_connection: z.boolean(),
  text: z.string(),
  html: z.string().optional(),
  attachments: z.array(
    z.strictObject({
      name: z.string().optional(),
      mime_type: z.string().min(1),
      bytes,
      inline: z.boolean().optional(),
      content_id: z.string().nullable().optional(),
    }),
  ),
  original: z.strictObject({ bytes, ext: z.enum(['eml', 'json']), content_type: z.string().min(1) }),
})
type Captured = z.infer<typeof captured>

const attachmentType = (mime: string): 'image' | 'video' | 'audio' | 'file' => {
  const m = mime.toLowerCase()
  return m.startsWith('image/') ? 'image' : m.startsWith('video/') ? 'video' : m.startsWith('audio/') ? 'audio' : 'file'
}

/** The in-memory port over the messages of one call (D16): `readMessage` answers the passed message, `fetchAttachment` its passed bytes. */
function memoryPort(connectionId: string, messages: readonly Captured[]): ChannelPort {
  const byId = new Map(messages.map((m) => [m.provider_message_id, m]))
  const channelMessage = (m: Captured): ChannelMessage => {
    const formatted = { type: 'root' as const, children: (m.html ? htmlToMdast(m.html) : textToMdast(m.text)) as never }
    const occurred = new Date(m.occurred_at)
    return {
      message: {
        id: `${connectionId}:${m.provider_message_id}`,
        threadId: `${connectionId}:${m.provider_thread_id}`,
        text: toPlainText(formatted),
        formatted,
        metadata: { dateSent: occurred, edited: false },
        attachments: m.attachments.map((a, i) => ({
          type: attachmentType(a.mime_type),
          ...(a.name ? { name: a.name } : {}),
          mimeType: a.mime_type,
          size: a.bytes.length,
          fetchMetadata: { message: m.provider_message_id, index: String(i) },
        })),
      },
      facts: {
        channel: 'email',
        kind: 'message',
        external_id: m.external_id,
        ...(m.fallback_external_id === undefined ? {} : { fallback_external_id: m.fallback_external_id }),
        in_reply_to: m.in_reply_to,
        thread_hints: [...m.thread_hints],
        provider_message_id: m.provider_message_id,
        provider_thread_id: m.provider_thread_id,
        occurred_at: occurred.toISOString(),
        subject: m.subject,
        participants: m.participants.map((p) => ({
          kind: p.kind,
          value: p.value,
          ...(p.name === undefined ? {} : { name: p.name }),
          role: p.role,
        })),
        sent_by_connection: m.sent_by_connection,
        attachments: m.attachments.map((a, position) => ({
          position,
          inline: a.inline === true,
          content_id: a.content_id ?? null,
        })),
      },
      raw: {
        ext: m.original.ext,
        content_type: m.original.content_type,
        size: m.original.bytes.length,
        open: async () => m.original.bytes,
      },
    }
  }
  return {
    channel: 'email',
    readMessage: async (_conn, id) => {
      const m = byId.get(id)
      return m ? channelMessage(m) : { skip: 'unknown_message' }
    },
    fetchAttachment: async (_conn, md) => {
      const data = byId.get(md.message ?? '')?.attachments[Number(md.index)]?.bytes
      if (!data) throw new Error('the attachment was not passed')
      return { body: new Response(data as BodyInit).body as ReadableStream<Uint8Array>, size: data.length }
    },
  }
}

const num = (v: unknown): string => (v === null || v === undefined ? '' : String(v))

export function createConnectorHost(deps: ConnectorHostDeps, connector: HostBinding): ConnectorHostApi {
  const internal: StorageIdentity = { kind: 'internal', organizationId: deps.organizationId }
  const asOwner = (ownerId: string): StorageIdentity => ({
    kind: 'tenant',
    actorId: ownerId,
    organizationId: deps.organizationId,
  })

  /** One read: the connection with its owner and its own address, and its capture settings. Null when there is no such connection. */
  async function load(id: string): Promise<{ row: ConnectionRow; settings: CaptureSettings | null } | null> {
    const op = defineOperation<{ row: ConnectionRow | null; settings: CaptureSettings | null }>({
      name: 'connectors.host_connection',
      mutates: false,
      reads: (qc) => ({
        row: readMaybe(
          sql`select c.id as id, c.provider as provider, c.connector as connector, c.capabilities as capabilities, c.status as status, c.deleted_at as deleted_at, c.owner_id as owner_id, i.value as address
            from connections c join identities i on i.id = c.identity_id where c.id = ${id}`.compile(qc.db),
        ),
        settings: captureSettingsRead(qc, id).read,
      }),
      build: (found, qc) =>
        unit({
          steps: [],
          events: [],
          decode: () => {
            const r = found.maybe('row')
            return {
              row: r ? rowOf(r) : null,
              settings: captureSettingsRead(qc, id).decode(found.maybe('settings')),
            }
          },
        }),
    })
    const { row, settings } = (await execute(deps.binding, internal, op)).value
    return row ? { row, settings } : null
  }

  /** The connection when it is one of this connector's live connections; a named refusal otherwise (another connector's, a built-in one, a deleted one, an unknown id). */
  async function own(id: unknown): Promise<{ row: ConnectionRow; settings: CaptureSettings | null }> {
    if (typeof id !== 'string' || id === '') throw new ConnectorHostError('connection_not_found', 'no such connection')
    const found = await load(id)
    if (!found || found.row.deleted_at !== null)
      throw new ConnectorHostError('connection_not_found', 'no such live connection')
    if (found.row.connector !== connector.id)
      throw new ConnectorHostError('connection_not_owned', `the connection is not one of ${connector.id}'s`)
    return found
  }

  async function capture(connectionId: string, input: readonly unknown[]) {
    const { row, settings } = await own(connectionId)
    if (row.status !== 'active')
      throw new ConnectorHostError('connection_not_active', `the connection is ${row.status}`)
    if (!row.capabilities?.includes('capture'))
      throw new ConnectorHostError('capability_missing', 'the connection does not hold capture')
    if (!Array.isArray(input)) throw new ConnectorHostError('invalid_message', 'messages must be a list')
    if (input.length > CAPTURE_MAX_MESSAGES)
      throw new ConnectorHostError('too_many_messages', `at most ${CAPTURE_MAX_MESSAGES} messages per call`)
    const messages: Captured[] = []
    input.forEach((m, i) => {
      const parsed = captured.safeParse(m)
      if (!parsed.success)
        throw new ConnectorHostError(
          'invalid_message',
          `message ${i} is not a captured message (${parsed.error.issues[0]?.path.join('.') || 'shape'})`,
        )
      messages.push(parsed.data)
    })
    if (messages.length === 0 || settings === null) return { captured: 0, existing: 0, skipped: 0 }
    const unique = [...new Set(messages.map((m) => m.provider_message_id))]
    const held = await sourced(deps, connectionId, unique)
    const fresh = unique.filter((id) => !held.has(id))
    const ctx: PipelineContext = {
      binding: deps.binding,
      organizationId: deps.organizationId,
      actorId: row.owner_id,
      objects: deps.objects,
      streams: deps.streams,
      clock: deps.clock,
      newId: deps.newId,
      randomBytes: deps.randomBytes,
      ...(deps.attachmentMaxBytes ? { attachmentMaxBytes: deps.attachmentMaxBytes } : {}),
      ...(deps.builtIns ? { builtIns: deps.builtIns } : {}),
    }
    const result = await captureMessages(ctx, memoryPort(connectionId, messages), { id: connectionId }, fresh, {
      exclude: captureFilter(settings, row.address),
      contactCreation: settings.contact_creation,
    })
    return {
      captured: result.captured,
      existing: held.size + result.existing,
      skipped: Object.values(result.skipped).reduce((a, b) => a + b, 0),
    }
  }

  async function setStatus(connectionId: string, status: string, reason?: string): Promise<void> {
    if (!(STATUSES as readonly string[]).includes(status))
      throw new ConnectorHostError('invalid_status', `a status is one of ${STATUSES.join(', ')}`)
    const { row } = await own(connectionId)
    if (row.status === status) return
    const env: PreparedEnv = {
      actor: { id: row.owner_id, kind: 'user' },
      organizationId: deps.organizationId,
      scopes: ScopeSet.parse([]),
      now: deps.clock(),
      newId: deps.newId,
      randomBytes: deps.randomBytes,
    }
    const at = env.now.toISOString()
    const eventId = env.newId()
    const eventExists = sql<SqlBool>`exists (select 1 from "events" where "events"."id" = ${eventId})`
    const op = defineOperation<void>({
      name: 'connectors.host_set_status',
      mutates: true,
      reads: (qc) => ({
        connection: readMaybe(
          selectRecord(connections, qc, env, undefined, { derived: false })
            .where(sql<SqlBool>`${sql.ref('connections.id')} = ${connectionId}`)
            .where(sql<SqlBool>`${sql.ref('connections.connector')} = ${connector.id}`)
            .where(sql<SqlBool>`${sql.ref('connections.status')} <> ${status}`)
            .select(ts.exact(qc, 'connections.updated_at').as('__stamp')),
        ),
      }),
      build: (found, qc) => {
        const r = found.maybe('connection')
        if (!r) return unit({ steps: [], events: [], decode: () => undefined })
        const { __stamp, ...rest } = r as Record<string, unknown>
        const before = toRecord(connections, rest as Row)
        const receipt: EventReceipt = {
          id: eventId,
          type: 'connection.updated',
          resourceType: 'connection',
          resourceId: before.id,
        }
        return unit({
          steps: [
            step(
              qc.db
                .updateTable('connections')
                .set({ status: status as (typeof STATUSES)[number], updated_at: at })
                .where('connections.id', '=', before.id)
                .where('connections.deleted_at', 'is', null)
                .where('connections.connector', '=', connector.id)
                .where(sql<SqlBool>`${ts.exact(qc, 'connections.updated_at')} = ${String(__stamp)}`),
              'first-mutation',
              { expect: 'affected' },
            ),
            step(
              eventStatement(qc, {
                id: eventId,
                at,
                actorId: row.owner_id,
                type: 'connection.updated',
                resourceType: 'connection',
                resourceId: before.id,
                before,
                after: afterOf(connections),
              }),
              'first-event',
            ),
            assertStep(qc, eventExists),
          ],
          events: [receipt],
          decode: () => undefined,
        })
      },
    })
    for (let attempt = 0; ; attempt++) {
      try {
        await execute(deps.binding, asOwner(row.owner_id), op)
        break
      } catch (err) {
        // Another writer changed the row between plan and commit: the retry re-reads (a row already in the status writes nothing).
        if (err instanceof UnitDriftError && attempt < 2) continue
        throw err
      }
    }
    // 1070.3: the reason is logged by connector name and never stored (connections has no column for it).
    console.warn(
      `[connector] ${connector.id}: connection ${connectionId} is now ${status}${reason ? ` (${reason.slice(0, 120)})` : ''}`,
    )
  }

  return {
    capture,
    setStatus,
    async connections() {
      const op = defineOperation<ConnectionRow[]>({
        name: 'connectors.host_connections',
        mutates: false,
        reads: (qc) => ({
          rows: readSet(
            sql`select c.id as id, c.provider as provider, c.connector as connector, c.capabilities as capabilities, c.status as status, c.deleted_at as deleted_at, c.owner_id as owner_id, i.value as address
              from connections c join identities i on i.id = c.identity_id
              where c.connector = ${connector.id} and c.deleted_at is null order by c.connected_at, c.id`.compile(
              qc.db,
            ),
          ),
        }),
        build: (found) => unit({ steps: [], events: [], decode: () => found.all('rows').map(rowOf) }),
      })
      return (await execute(deps.binding, internal, op)).value.map((r) => ({
        id: r.id,
        capabilities: r.capabilities ?? [],
        address: r.address,
      }))
    },
    settings: () => deps.ports.settings(connector.provider.id),
    async credentials(connectionId) {
      await own(connectionId)
      return deps.ports.credential(connectionId)
    },
    async storeCredential(connectionId, credential) {
      const { row } = await own(connectionId)
      if (credential === undefined || credential === null)
        throw new ConnectorHostError('invalid_credential', 'a credential is a value, not nothing')
      await deps.ports.storeCredential(connectionId, row.owner_id, credential)
    },
    workflow(name: string) {
      if (typeof name !== 'string' || !connector.workflows || !Object.hasOwn(connector.workflows, name))
        throw new ConnectorHostError('workflow_unknown', `${connector.id} declares no Workflow named ${String(name)}`)
      const binding = deps.workflowBinding?.(connector.id, name)
      if (binding === undefined || binding === null)
        throw new ConnectorHostError('workflow_unavailable', `the Workflow ${name} has no binding on this instance`)
      return binding as ReturnType<ConnectorHostApi['workflow']>
    },
  }
}

function rowOf(r: Row): ConnectionRow {
  const caps = r.capabilities
  return {
    id: String(r.id),
    provider: String(r.provider),
    connector: r.connector === null || r.connector === undefined ? null : String(r.connector),
    capabilities:
      caps === null || caps === undefined ? null : ((typeof caps === 'string' ? JSON.parse(caps) : caps) as string[]),
    status: String(r.status),
    deleted_at: r.deleted_at === null || r.deleted_at === undefined ? null : num(r.deleted_at),
    owner_id: String(r.owner_id),
    address: String(r.address),
  }
}
