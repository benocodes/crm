// The fake host (CHN1072, 1070.9): what a connector author tests against. Seeded connections, settings and credentials; it records what the connector did and refuses what core's host refuses, with the same codes.
import { ConnectorHostError } from './host-error.js'
import type {
  Capability,
  CapturedMessage,
  CaptureResult,
  ConnectionStatus,
  ConnectorHost,
  HostConnection,
  WorkflowBinding,
} from './types.js'

/** At most this many messages per capture call, as core's host. */
const CAPTURE_MAX_MESSAGES = 25
const STATUSES: readonly ConnectionStatus[] = ['active', 'reauth_required', 'suspended']

export interface FakeConnection {
  id: string
  capabilities: readonly Capability[]
  /** `active` unless given. */
  status?: ConnectionStatus
  address?: string
}

export interface FakeHostOptions {
  connections?: readonly FakeConnection[]
  /** What `host.settings()` answers. */
  settings?: Readonly<Record<string, string>>
  /** The credential of each connection id; a connection with none answers `null`. */
  credentials?: Readonly<Record<string, unknown>>
  /** The names of the Workflows the connector declares: `host.workflow(name)` answers a binding for these and refuses any other name. */
  workflows?: readonly string[]
}

/** What the connector did through the host, in order. */
export interface FakeHostRecord {
  captures: Array<{ connection_id: string; messages: readonly CapturedMessage[] }>
  statuses: Array<{ connection_id: string; status: ConnectionStatus; reason?: string }>
  storedCredentials: Array<{ connection_id: string; credential: unknown }>
  workflowCreations: Array<{ name: string; options: { id?: string; params?: unknown } | undefined }>
}

export interface FakeHost extends ConnectorHost {
  readonly recorded: FakeHostRecord
}

export function createFakeHost(options: FakeHostOptions = {}): FakeHost {
  const connections = new Map(
    (options.connections ?? []).map((c) => [c.id, { ...c, status: c.status ?? ('active' as ConnectionStatus) }]),
  )
  const credentials = new Map(Object.entries(options.credentials ?? {}))
  const declared = new Set(options.workflows ?? [])
  const captured = new Map<string, Set<string>>()
  const recorded: FakeHostRecord = { captures: [], statuses: [], storedCredentials: [], workflowCreations: [] }

  const own = (id: unknown) => {
    const c = typeof id === 'string' ? connections.get(id) : undefined
    if (!c) throw new ConnectorHostError('connection_not_found', 'no such live connection')
    return c
  }

  return {
    recorded,
    async capture(connectionId: string, messages: readonly CapturedMessage[]): Promise<CaptureResult> {
      const c = own(connectionId)
      if (c.status !== 'active') throw new ConnectorHostError('connection_not_active', `the connection is ${c.status}`)
      if (!c.capabilities.includes('capture'))
        throw new ConnectorHostError('capability_missing', 'the connection does not hold capture')
      if (!Array.isArray(messages)) throw new ConnectorHostError('invalid_message', 'messages must be a list')
      if (messages.length > CAPTURE_MAX_MESSAGES)
        throw new ConnectorHostError('too_many_messages', `at most ${CAPTURE_MAX_MESSAGES} messages per call`)
      recorded.captures.push({ connection_id: connectionId, messages })
      const held = captured.get(connectionId) ?? new Set<string>()
      captured.set(connectionId, held)
      let fresh = 0
      let existing = 0
      for (const id of new Set(messages.map((m) => m.provider_message_id))) {
        if (held.has(id)) existing++
        else {
          held.add(id)
          fresh++
        }
      }
      return { captured: fresh, existing, skipped: 0 }
    },
    async setStatus(connectionId: string, status: ConnectionStatus, reason?: string): Promise<void> {
      if (!STATUSES.includes(status))
        throw new ConnectorHostError('invalid_status', `a status is one of ${STATUSES.join(', ')}`)
      const c = own(connectionId)
      c.status = status
      recorded.statuses.push({ connection_id: connectionId, status, ...(reason === undefined ? {} : { reason }) })
    },
    async connections(): Promise<readonly HostConnection[]> {
      return [...connections.values()].map((c) => ({
        id: c.id,
        capabilities: c.capabilities,
        ...(c.address === undefined ? {} : { address: c.address }),
      }))
    },
    async settings() {
      return { ...(options.settings ?? {}) }
    },
    async credentials(connectionId: string) {
      own(connectionId)
      return credentials.has(connectionId) ? credentials.get(connectionId) : null
    },
    async storeCredential(connectionId: string, credential: unknown): Promise<void> {
      own(connectionId)
      if (credential === undefined || credential === null)
        throw new ConnectorHostError('invalid_credential', 'a credential is a value, not nothing')
      credentials.set(connectionId, credential)
      recorded.storedCredentials.push({ connection_id: connectionId, credential })
    },
    workflow(name: string): WorkflowBinding {
      if (!declared.has(name))
        throw new ConnectorHostError('workflow_unknown', `this connector declares no Workflow named ${name}`)
      return {
        create: async (createOptions) => {
          recorded.workflowCreations.push({ name, options: createOptions })
          return { id: createOptions?.id ?? `${name}-${recorded.workflowCreations.length}` }
        },
        get: async (id) => ({ id }),
      }
    },
  }
}
