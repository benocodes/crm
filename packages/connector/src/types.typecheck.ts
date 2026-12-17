// Type-level tests (CHN1066 D4), run by `pnpm -C packages/connector typecheck`. Each negative has a positive sibling.
import { defineConnector, defineProvider } from './index.js'

const provider = defineProvider({ id: 'acme' })
const connect = async () => undefined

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
