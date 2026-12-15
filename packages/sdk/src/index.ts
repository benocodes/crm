export { createClient } from './client.js'
export type { Filter, FilterEntry, FilterSpecs } from './filters.js'
export { serialiseFilter } from './filters.js'
export { sessionToken, type SessionTokenOptions } from './session.js'
export { isVibaseError, VibaseError } from './errors.js'
export type { BuiltInEvents, BuiltInEventsLists, BuiltInOperations } from './generated/types.js'
/** Every event type a webhook subscription can name, with its resource type and action (DX990 D6). */
export { builtInEvents, builtInOperations } from './generated/operations.js'
/** The helper types a generated workspace map is written with (DX604 D3). */
export type { ArgsOf, ItemOf, ResultOf, WithFilters } from './typing.js'
/** The helper types that read an event map (DX990 D7). */
export type { AnyEventOf, EventOf, EventTypeOf } from './typing.js'
export type {
  ActionRequest,
  All,
  Auth,
  CallOptions,
  Client,
  ClientOptions,
  EventTable,
  Method,
  OperationEntry,
  OperationMap,
  OperationShape,
  OperationTable,
  Propose,
  Proposal,
} from './types.js'
export {
  browserSignIn,
  type BrowserSignIn,
  type BrowserSignInOptions,
  type StorageLike,
} from './sign-in.js'
