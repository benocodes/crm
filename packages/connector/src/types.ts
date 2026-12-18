// The connector contract, version 1 (CHN1066 D4). Types only: the host's implementation is core's (CHN1070). Plain data in, plain data out: nothing here names a class
// of core's, so a connector is testable against a fake host.

/** The contract version `defineConnector` writes and the deploy reads. */
export const CONTRACT_VERSION = 1 as const

/** What a connection can do (1066.7, 1066.8). */
export const CAPABILITIES = ['capture', 'send', 'bulk_send', 'delivery_events'] as const
export type Capability = (typeof CAPABILITIES)[number]

/** Core's channel names a connector may carry. `@vibase/api` exports the same list (`CONNECTOR_CHANNELS`); a type-level test there holds the two equal (1066.37). */
export const CONNECTOR_CHANNELS = ['email'] as const
export type ConnectorChannel = (typeof CONNECTOR_CHANNELS)[number]

/** A provider event as the provider's `ingress` turns a request into one: plain data. */
export interface ProviderEvent {
  /** The provider's own event type. */
  type?: string
  [key: string]: unknown
}

/** D8: the events a connector receives. No `where` claims every event of the provider; a connector with no `receives` claims none. */
export interface Claim {
  where?: Readonly<Record<string, readonly string[]>>
}

/** One setting of a provider (D17): its name, whether it is a secret and whether it is required. */
export interface SettingDefinition {
  name: string
  secret?: boolean
  required?: boolean
  check?: (value: string) => string | undefined
}

/** What an `ingress` hands the kit: the provider's verified events. */
export interface IngressResult {
  events: readonly ProviderEvent[]
}

/** CHN1070 D18 (1070.8): an `ingress` refuses the request with a `4xx` of its choosing (a failed signature); the kit answers it as `{ error: { code, message } }` and routes nothing. */
export interface IngressRefusal {
  refused: { status: number; code: string; message?: string }
}

export interface ProviderConfig {
  id: string
  settings?: readonly SettingDefinition[]
  /** Verify the request with the provider's settings and turn its body into events. */
  ingress?: (
    request: Request,
    settings: Readonly<Record<string, string>>,
  ) => Promise<IngressResult | IngressRefusal> | IngressResult | IngressRefusal
}

export interface ProviderDeclaration extends ProviderConfig {
  readonly kind: 'vibase.provider'
  readonly version: 1
}

/** One participant of a captured message: `ChannelFacts`' participant (an email address or a phone number, normalised by core). */
export interface CapturedParticipant {
  kind: 'email' | 'phone'
  value: string
  name?: string
  role: 'from' | 'to' | 'cc' | 'bcc'
}

/** An attachment with its bytes (D16: nothing is fetched later). */
export interface CapturedAttachment {
  name?: string
  mime_type: string
  bytes: Uint8Array
  inline?: boolean
  content_id?: string | null
}

/**
 * A message a connector pushes to core's capture (D16, 1070.1): `ChannelFacts`' fields (the channel is the connector's declared one), the body as `text` and optional `html`, attachments with their bytes and the raw
 * original as bytes with its `ext` and `content_type`. Plain data: core stores the body, the original and the attachments in R2 through the pipeline.
 */
export interface CapturedMessage {
  /** The provider's own id of the message; a second capture of it on the same connection is `existing`. */
  provider_message_id: string
  provider_thread_id: string
  /** The message's id as Vibase threads by it: an email's `Message-ID`, or the provider's id for a channel with none. */
  external_id: string
  /** An id for this very provider message, used when `external_id` is reused with different content (see `ChannelFacts`). */
  fallback_external_id?: string
  in_reply_to: string | null
  /** At most 20, nearest first. */
  thread_hints: readonly string[]
  /** An ISO instant. */
  occurred_at: string
  subject: string | null
  participants: readonly CapturedParticipant[]
  /** True for a message the connection sent (its sent copy, D21). */
  sent_by_connection: boolean
  text: string
  html?: string
  attachments: readonly CapturedAttachment[]
  original: { bytes: Uint8Array; ext: 'eml' | 'json'; content_type: string }
}

export interface CaptureResult {
  captured: number
  existing: number
  skipped: number
}

/** A connection's status: what `host.setStatus` accepts (D15). */
export type ConnectionStatus = 'active' | 'reauth_required' | 'suspended'

/** One of the calling connector's live connections, as `host.connections()` lists it. */
export interface HostConnection {
  id: string
  capabilities: readonly Capability[]
  address?: string
}

/** D15: the per-call host object core binds to the calling connector. Types only here. */
export interface ConnectorHost {
  /** At most 25 messages per call; the connection must be this connector's, `active` and hold `capture`. */
  capture(connectionId: string, messages: readonly CapturedMessage[]): Promise<CaptureResult>
  /** The reason is logged by name, never stored (1070.3). */
  setStatus(connectionId: string, status: ConnectionStatus, reason?: string): Promise<void>
  connections(): Promise<readonly HostConnection[]>
  settings(): Promise<Readonly<Record<string, string>>>
  credentials(connectionId: string): Promise<unknown>
  storeCredential(connectionId: string, credential: unknown): Promise<void>
  /** The binding of a Workflow this connector declared under `name` (D15, 1072.6); `workflow_unknown` for any other name, `workflow_unavailable` when the binding is missing. */
  workflow(name: string): WorkflowBinding
}

/** The part of a Workflow binding a connector uses (D15): start an instance, or look one up. Plain data in; the instance is Cloudflare's. */
export interface WorkflowBinding {
  create(options?: { id?: string; params?: unknown }): Promise<unknown>
  get(id: string): Promise<unknown>
}

/**
 * A Workflow class a connector brings (D9). The entry exports it under its class name, wrapped by core (1072.2): core constructs it with the Workflow's own `ctx` and `env` and calls `run(event, step, host)` with the host bound to
 * this connector as the third argument. A plain class, because the reader loads the declaration in Node, where `cloudflare:workers` does not exist (1072.10).
 */
export type WorkflowClass = abstract new (
  ...args: never[]
) => { run(event: never, step: never, host: ConnectorHost): unknown }

/** D9 (1072.4): `every_minutes` is an integer from 1 to 1440; `run` is called with the host bound to the connector when the scheduled UTC minute since the epoch divides by it, and only dispatches (invariant 11). */
export interface ConnectorTick {
  every_minutes: number
  run: (host: ConnectorHost) => Promise<void> | void
}

/** What core calls `connect` with (CHN1069 D12): the address and a non-empty subset of the connector's capabilities. */
export interface ConnectInput {
  address: string
  capabilities: readonly [Capability, ...Capability[]]
}

/** `connect`'s answer (1069.4): the account, with a non-empty subset of the requested capabilities; or a refusal core answers as `422` with its code. */
export type ConnectAnswer =
  | { account_id: string; display_name?: string; capabilities: readonly [Capability, ...Capability[]] }
  | { refused: { code: string; message: string } }

/** CORE69's `OutboundPost`: the authorised content of one send. */
export interface OutboundPost {
  from: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  text: string
  client_ref: string
  provider_thread_id: string | null
  provider_anchor_id: string | null
  anchor_external_id?: string
  in_reply_to?: string
  references?: string[]
}

/** D21: what `send` and `reconcile` are given. */
export interface SendInput {
  connection_id: string
  post: OutboundPost
  client_ref: string
}

/** D21: the rail's `DispatchOutcome`. */
export type SendOutcome =
  | { kind: 'sent'; result: Record<string, unknown> }
  | { kind: 'not_sent'; code: 'retryable'; retryAfterMs?: number; message?: string }
  | {
      kind: 'not_sent'
      code: 'reauth_required' | 'permission_missing' | 'anchor_missing' | 'provider_rejected'
      message?: string
    }
  | { kind: 'unknown'; message?: string }

/** D21: the rail's `ReconcileOutcome`. */
export type ReconcileOutcome =
  | { kind: 'found'; result: Record<string, unknown> }
  | { kind: 'not_found' }
  | { kind: 'unknown' }

/** D19: what `inject` is given: the inbound mail to fabricate, with the reply's anchor resolved by core. */
export interface InjectInput {
  connection_id: string
  from: { address: string; name?: string }
  to: readonly string[]
  cc?: readonly string[]
  subject: string
  text: string
  occurred_at: string
  /** The message this answers: its `external_id` (the RFC `Message-ID`) and thread hints, resolved from a Vibase message id. */
  in_reply_to?: { external_id: string; thread_hints: readonly string[] }
}

/** D22: the connection `disconnected` is told about. */
export interface DisconnectedConnection {
  id: string
  account_id: string
  capabilities: readonly Capability[]
}

export interface ConnectorConfig {
  id: string
  provider: ProviderDeclaration
  channels: readonly [ConnectorChannel, ...ConnectorChannel[]]
  capabilities: readonly [Capability, ...Capability[]]
  receives?: Claim
  connect: (input: ConnectInput) => Promise<ConnectAnswer> | ConnectAnswer
  send?: (input: SendInput, host: ConnectorHost) => Promise<SendOutcome> | SendOutcome
  reconcile?: (input: SendInput, host: ConnectorHost) => Promise<ReconcileOutcome> | ReconcileOutcome
  inject?: (input: InjectInput, host: ConnectorHost) => Promise<void> | void
  disconnected?: (connection: DisconnectedConnection, host?: ConnectorHost) => Promise<void> | void
  handle?: (event: ProviderEvent, host: ConnectorHost) => Promise<void> | void
  workflows?: Readonly<Record<string, WorkflowClass>>
  tick?: ConnectorTick
}

export interface ConnectorDeclaration extends ConnectorConfig {
  readonly kind: 'vibase.connector'
  readonly version: 1
}

/** What the host's error codes are (1070.12, 1072.8): lower snake case, named, never carrying content. The one union: core's host and the kit's fake host both throw it. */
export type ConnectorHostErrorCode =
  | 'connection_not_found'
  | 'connection_not_owned'
  | 'connection_not_active'
  | 'capability_missing'
  | 'too_many_messages'
  | 'invalid_message'
  | 'invalid_status'
  | 'invalid_credential'
  | 'workflow_unknown'
  | 'workflow_unavailable'
  | 'credentials_key_missing'
  | 'settings_unreadable'
