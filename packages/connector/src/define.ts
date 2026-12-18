import { CONTRACT_VERSION } from './types.js'
import type { ConnectorConfig, ConnectorDeclaration, ProviderConfig, ProviderDeclaration } from './types.js'

/** D4: a provider's declaration (its settings and its ingress); the connectors of one provider share this one object. */
export function defineProvider(config: ProviderConfig): ProviderDeclaration {
  return Object.freeze({ ...config, kind: 'vibase.provider', version: CONTRACT_VERSION })
}

/** D4: one connector's declaration. `provider` is the provider declaration object itself, kept by reference. */
export function defineConnector(config: ConnectorConfig): ConnectorDeclaration {
  return Object.freeze({ ...config, kind: 'vibase.connector', version: CONTRACT_VERSION })
}
