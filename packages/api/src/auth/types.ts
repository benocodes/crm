import type { StorageBinding } from '@vibase/storage'
import type { Role } from './roles.js'
import type { ScopeSet } from '../scopes.js'
import type { InternalEnv } from '../storage/internal.js'

/** `reserved`: set only on the reserved deploy agent's principal ([[AGT1043]] D3), from its stored row by the API-key authenticator; the operations that narrow for it read it (`auth/deploy-agent.ts`). */
export type Actor = { id: string; kind: 'user' | 'agent'; reserved?: 'deploy' }

export type Principal = {
  actor: Actor
  organizationId: string | null
  scopes: ScopeSet
  /** The organisation claim was unusable or the X-Organization-Id header contradicted it ([[CORE3]] D7). */
  organizationForbidden?: boolean
  /** The workspace role of a user, read from the token on this request ([[CORE64]] D10); absent for agents and on the Organizations path. */
  role?: Role
  /** The agent is a person's delegated agent for an OAuth client ([[CORE77]] D15): the credential is that person's token. Absent for every other principal. */
  delegated?: true
  /** The OAuth client of the token on the D1 workspace path ([[CORE77]] D14); absent for a session token and an API key. */
  clientId?: string
  /**
   * [[CORE662]] ([[CORE630]] D8): set only on the built-in provider, for an OAuth sign-in whose live authority (a CLI person: the role; an agent account: its record) holds scopes the token's
   * list lacks. `kind` says which caller it is, `missing` lists those scopes. Absent for a session, an API key, a first-party app, and when nothing is missing. It only ever feeds the refusal hint: it grants nothing.
   */
  signIn?: { kind: 'cli' | 'agent_account'; missing: readonly string[] }
}

/**
 * The [[CORE3]] seam: verifies a JWT-shaped bearer token and resolves the user principal (first sight,
 * organisation claim, role scopes). Throws ApiError (401/403/409). `storage` is the request's binding and `env` its
 * clock and id source ([[CORE41]] C2).
 */
export interface UserAuthenticator {
  authenticate(
    token: string,
    req: { storage: StorageBinding; organizationHeader: string | undefined; env: InternalEnv },
  ): Promise<Principal>
}
