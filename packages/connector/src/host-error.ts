import type { ConnectorHostErrorCode } from './types.js'

/** A refusal by a host (1072.8): the fake host throws it, with the same codes core's host does. `message` names the rule, never a message's content or a credential. */
export class ConnectorHostError extends Error {
  override name = 'ConnectorHostError'
  constructor(
    readonly code: ConnectorHostErrorCode,
    message: string,
  ) {
    super(message)
  }
}
