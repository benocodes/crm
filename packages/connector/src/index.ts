// @vibase/connector (CHN1066 D4): the kit a connector is written with. Its runtime imports nothing from `@vibase/api` or any other package.
export { claimsIntersect, matchesClaim } from './claims.js'
export { defineConnector, defineProvider } from './define.js'
export { CAPABILITIES, CONNECTOR_CHANNELS, CONTRACT_VERSION } from './types.js'
export type {
  Capability,
  CapturedMessage,
  CaptureResult,
  Claim,
  ConnectorChannel,
  ConnectorConfig,
  ConnectorDeclaration,
  ConnectorHost,
  ConnectorTick,
  IngressResult,
  ProviderConfig,
  ProviderDeclaration,
  ProviderEvent,
  SettingDefinition,
  WorkflowClass,
} from './types.js'
