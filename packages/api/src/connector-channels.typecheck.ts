// Type-level test (CHN1066 1066.37): the kit's channel type and `@vibase/api`'s connector channel list are the same type, both directions.
import type { ConnectorChannel } from '@vibase/connector'
import type { CONNECTOR_CHANNELS } from './vocabularies.js'

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
export const same: Equals<ConnectorChannel, (typeof CONNECTOR_CHANNELS)[number]> = true

// CHN1070 group 2 (1069.18): the kit's declaration assigns to `@vibase/api`'s structural `InstalledConnector`, with its `handle`, `receives` and its provider's `ingress` members, and a declaration the kit
// would refuse (a connector id that is not a string) does not.
import type { ConnectorDeclaration } from '@vibase/connector'
import type { InstalledConnector } from './connections/installed.js'

export const declarationIsInstalled = (c: ConnectorDeclaration): InstalledConnector => c
export const noDeclaration = (): InstalledConnector =>
  // @ts-expect-error a plain object is not a declaration: its connect answers nothing the host understands
  ({ id: 1, provider: { id: 'p' }, channels: ['email'], capabilities: ['capture'], connect: () => undefined })
