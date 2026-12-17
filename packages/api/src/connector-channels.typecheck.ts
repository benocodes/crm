// Type-level test (CHN1066 1066.37): the kit's channel type and `@vibase/api`'s connector channel list are the same type, both directions.
import type { ConnectorChannel } from '@vibase/connector'
import type { CONNECTOR_CHANNELS } from './vocabularies.js'

type Equals<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
export const same: Equals<ConnectorChannel, (typeof CONNECTOR_CHANNELS)[number]> = true
