// Type-level tests (CHN1066 D4), run by `pnpm -C packages/connector typecheck`. Each negative has a positive sibling.
import { defineConnector, defineProvider } from './index.js'
import type { ConnectAnswer, ConnectInput } from './index.js'

const provider = defineProvider({ id: 'acme' })
const connect = async (input: ConnectInput): Promise<ConnectAnswer> => ({
  account_id: input.address,
  capabilities: input.capabilities,
})

export const ok = defineConnector({
  id: 'acme-mail',
  provider,
  channels: ['email'],
  capabilities: ['capture', 'send'],
  connect,
})
export const emptyCapabilities = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  // @ts-expect-error a connector declares at least one capability
  capabilities: [],
  connect,
})
export const unknownCapability = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  // @ts-expect-error not a capability
  capabilities: ['teleport'],
  connect,
})
export const unknownChannel = defineConnector({
  id: 'x',
  provider,
  // @ts-expect-error form is core's own channel and no connector carries it
  channels: ['form'],
  capabilities: ['capture'],
  connect,
})

// CHN1070 group 2 (1069.3): the handlers are typed. Each negative has the positive sibling above or below it.
import type { CapturedMessage, ConnectorHost } from './index.js'

export const typedConnect = defineConnector({
  id: 'typed',
  provider,
  channels: ['email'],
  capabilities: ['capture', 'send'],
  connect: async (input) => ({ account_id: input.address, capabilities: input.capabilities }),
  send: async (input, host) => {
    void input.connection_id
    void (await host.connections())
    return { kind: 'sent', result: {} }
  },
  inject: async (input, host) => {
    void input.subject
    void host
  },
  reconcile: async (input, host) => {
    void input.client_ref
    void host
    return { kind: 'not_found' }
  },
  disconnected: async (connection) => {
    void connection.id
  },
})
export const refusingConnect = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect: async () => ({ refused: { code: 'no', message: 'no' } }),
})
export const badConnect = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  // @ts-expect-error connect answers an account or a refusal, never a bare string
  connect: async () => 'ok',
})
export const sendWithoutHost = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['send'],
  connect,
  // @ts-expect-error send's second argument is the host, not a string
  send: async (_input: { connection_id: string }, _host: string) => ({ kind: 'sent', result: {} }),
})
export const injectWithoutHost = defineConnector({
  id: 'x',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  connect,
  // @ts-expect-error inject's second argument is the host, not a number
  inject: async (_input: { subject: string }, _host: number) => undefined,
})

const base = {
  provider_thread_id: 't',
  external_id: '<a@x>',
  in_reply_to: null,
  thread_hints: [],
  occurred_at: '2026-12-01T00:00:00.000Z',
  subject: null,
  participants: [{ kind: 'email', value: 'a@x.test', role: 'from' }],
  sent_by_connection: false,
  text: 'hi',
  attachments: [],
  original: { bytes: new Uint8Array(), ext: 'eml', content_type: 'message/rfc822' },
} as const
export const fullMessage: CapturedMessage = { ...base, provider_message_id: 'p1' }
// @ts-expect-error a captured message names its provider message id
export const noProviderId: CapturedMessage = { ...base }
export const stringBytes: CapturedMessage = {
  ...base,
  provider_message_id: 'p1',
  // @ts-expect-error the raw original is bytes, not a string
  original: { bytes: 'raw', ext: 'eml', content_type: 'message/rfc822' },
}
export const stringAttachment: CapturedMessage = {
  ...base,
  provider_message_id: 'p1',
  // @ts-expect-error an attachment carries its bytes
  attachments: [{ mime_type: 'text/plain', bytes: 'abc' }],
}
export async function hostTyped(host: ConnectorHost): Promise<void> {
  await host.capture('c', [fullMessage])
  // @ts-expect-error a status is one of the three the host accepts
  await host.setStatus('c', 'closed')
}
