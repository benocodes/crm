// @vibase/connector (CHN1066 D4): the kit a connector is written with. Its runtime imports nothing from `@vibase/api` or any other package.
export { claimsIntersect, matchesClaim, routeEvent } from './claims.js'
export { defineConnector, defineProvider } from './define.js'
export { CAPABILITIES, CONNECTOR_CHANNELS, CONTRACT_VERSION } from './types.js'
export type {
  Capability,
  CapturedAttachment,
  CapturedMessage,
  CapturedParticipant,
  CaptureResult,
  Claim,
  ConnectAnswer,
  ConnectInput,
  ConnectionStatus,
  ConnectorChannel,
  ConnectorConfig,
  ConnectorDeclaration,
  ConnectorHost,
  ConnectorTick,
  DisconnectedConnection,
  HostConnection,
  IngressRefusal,
  IngressResult,
  InjectInput,
  OutboundPost,
  ProviderConfig,
  ProviderDeclaration,
  ProviderEvent,
  ReconcileOutcome,
  SendInput,
  SendOutcome,
  SettingDefinition,
  WorkflowClass,
} from './types.js'
