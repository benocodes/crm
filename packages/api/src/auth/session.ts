import { ApiError } from '../errors.js'
import type { Principal } from './types.js'

/**
 * [[CHN737]] D7, [[CHN748]] P1: only a person signed in with a session token. An agent (an API key, an agent account) is `user_required`. A token issued to an
 * OAuth client is `session_required`, the `vibase` CLI's and a connector's included: a connector's resolves to the person's delegated agent, which is why
 * `delegated` is asked before the actor's kind. Cookies are never read. The one rule of the connector settings route and of a `sessionOnly` operation
 * (`connections.purge`, [[CHN857]] D17).
 */
export function requireSessionPerson(p: Principal): void {
  if (p.actor.kind !== 'user' && !p.delegated)
    throw new ApiError(403, 'user_required', 'this operation requires a signed-in user')
  if (p.clientId !== undefined || p.delegated)
    throw new ApiError(403, 'session_required', 'this needs a signed-in session, not a token issued to an OAuth client')
}
