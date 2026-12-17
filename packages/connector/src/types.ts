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

export interface ProviderConfig {
  id: string
  settings?: readonly SettingDefinition[]
  /** Verify the request with the provider's settings and turn its body into events. */
  ingress?: (request: Request, settings: Readonly<Record<string, string>>) => Promise<IngressResult> | IngressResult
}

export interface ProviderDeclaration extends ProviderConfig {
  readonly kind: 'vibase.provider'
  readonly version: 1
}

/** A message a connector pushes to core's capture (D16): plain data and bytes. */
export interface CapturedMessage {
  provider_message_id: string
  text: string
  html?: string
  [key: string]: unknown
}

export interface CaptureResult {
  captured: number
  existing: number
  skipped: number
}

/** D15: the per-call host object core binds to the calling connector. Types only here. */
export interface ConnectorHost {
  capture(connectionId: string, messages: readonly CapturedMessage[]): Promise<CaptureResult>
  setStatus(connectionId: string, status: string, reason?: string): Promise<void>
  connections(): Promise<readonly { id: string; capabilities: readonly Capability[]; address?: string }[]>
  settings(): Promise<Readonly<Record<string, string>>>
  credentials(connectionId: string): Promise<unknown>
  storeCredential(connectionId: string, credential: unknown): Promise<void>
  workflow(name: string): unknown
}

/** A Workflow class a connector brings (D9); the entry re-exports it under its own name. */
export type WorkflowClass = abstract new (...args: never[]) => unknown

export interface ConnectorTick {
  every_minutes: number
  run: (host: ConnectorHost) => Promise<void> | void
}

type Handler<A extends unknown[] = [host: ConnectorHost, ...rest: unknown[]]> = (...args: A) => unknown

export interface ConnectorConfig {
  id: string
  provider: ProviderDeclaration
  channels: readonly [ConnectorChannel, ...ConnectorChannel[]]
  capabilities: readonly [Capability, ...Capability[]]
  receives?: Claim
  connect: Handler
  send?: Handler
  reconcile?: Handler
  inject?: Handler
  disconnected?: Handler
  handle?: (event: ProviderEvent, host: ConnectorHost) => Promise<void> | void
  workflows?: Readonly<Record<string, WorkflowClass>>
  tick?: ConnectorTick
}

export interface ConnectorDeclaration extends ConnectorConfig {
  readonly kind: 'vibase.connector'
  readonly version: 1
}
