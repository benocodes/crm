// Test support: a signed-in owner on the REAL Better Auth composition, for the suites that call a user-only operation (`connections.create`) through the composed Worker. Bootstraps a Better Auth deployment
// (no human is created, CORE283), signs an owner up through the real library and seeds its CRM principal and membership; `token()` is the owner's session JWT, a bearer the Worker accepts.
import { uuidv7 } from '@vibase/storage'
import { openControlDb } from '@vibase/storage-d1'
import { seedMembership, seedPrincipal } from '@vibase/storage-d1/test/seed'
import { createVibaseRegistry } from '@vibase/api'
import type { D1WorkerEnv } from '../compose.js'
import { AUTH_BASE, AUTH_SECRET, authKit } from './auth-kit.js'
import { bootstrapD1, NOW, type WorkerPair } from './kit.js'

export interface BetterAuthOwner {
  /** The Worker's variables for this provider besides `DB`: spread into `{ DB: w.d1, ...owner.env }`. */
  readonly env: Pick<D1WorkerEnv, 'CONTROL_DB' | 'AUTH_PROVIDER' | 'AUTH_SECRET' | 'PUBLIC_BASE_URL'>
  token(): Promise<string>
}

/** Bootstraps the (empty, reset) pair as a Better Auth deployment and signs an owner in. Call after `w.reset()`; then record the migrations. */
export async function betterAuthOwner(w: WorkerPair): Promise<BetterAuthOwner> {
  await bootstrapD1(
    w.d1,
    { organizationName: 'Acme', authProvider: 'better-auth', authOrgId: 'org_acme', publicBaseUrl: AUTH_BASE },
    { now: NOW, newId: () => uuidv7(NOW), control: openControlDb(w.control) },
  )
  const kit = authKit(w.control, { scopes: createVibaseRegistry().declaredScopes() })
  const email = 'owner@x.test'
  const { userId, cookie } = await kit.signUp(email)
  const id = uuidv7(NOW)
  await seedPrincipal(w.d1, { id, kind: 'user', email, authProvider: 'better-auth', authSubject: userId })
  await seedMembership(w.d1, { userId: id, role: 'owner' })
  return {
    env: { CONTROL_DB: w.control, AUTH_PROVIDER: 'better-auth', AUTH_SECRET, PUBLIC_BASE_URL: AUTH_BASE } as never,
    token: () => kit.sessionJwt(cookie),
  }
}
