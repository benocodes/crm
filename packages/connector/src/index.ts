// @vibase/connector (CHN1066 D4): the kit a connector is written with. Its runtime imports nothing from `@vibase/api` or any other package.
export { claimsIntersect, matchesClaim, routeEvent } from './claims.js'
export { defineConnector, defineProvider } from './define.js'
export { createFakeHost } from './fake-host.js'
export type { FakeConnection, FakeHost, FakeHostOptions, FakeHostRecord } from './fake-host.js'
export { ConnectorHostError } from './host-error.js'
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
  ConnectorHostErrorCode,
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
  WorkflowBinding,
  WorkflowClass,
} from './types.js'
