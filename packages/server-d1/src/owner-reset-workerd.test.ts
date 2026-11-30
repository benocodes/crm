import { fileURLToPath } from 'node:url'
import { BASE, bundleWorker, startWorkerd, type Bundle, type Workerd } from '@vibase/auth/test'
import { uuidv7 } from '@vibase/storage'
import { openControlDb } from '@vibase/storage-d1'
import { seedMembership, seedPrincipal } from '@vibase/storage-d1/test/seed'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { ownerReset } from '../scripts/owner-reset.js'
import { bootstrapD1 } from './bootstrap-d1.js'
import { authKit } from './test/auth-kit.js'

// [[OPS735]] group 1 ([[OPS732]] D8's premise, 732.10): a reset link the owner-reset rules issue in Node, under a secret of their own, is accepted by the SHIPPED Worker (`src/worker.ts`, no test
// composition) serving the same two databases with a DIFFERENT `AUTH_SECRET`, and the run writes no `auth_jwks` row and changes none (a signing key encrypted under the run's secret would break
// every token the Worker signs).
const ENTRY = fileURLToPath(new URL('./worker.ts', import.meta.url))
const WORKER_SECRET = 'the-worker-own-auth-secret-the-command-never-sees-0123456789'
const EMAIL = 'owner@auth.test'
const OLD = 'the old password 123'
const NEW = 'the brand new password 456'

let bundle: Bundle
const started: Workerd[] = []
beforeAll(async () => {
  bundle = await bundleWorker(ENTRY)
}, 120_000)
afterAll(async () => {
  for (const w of started) await w.dispose()
  bundle?.dispose()
})

let ip = 0
const call = (w: Workerd, path: string, init: { body?: unknown; cookie?: string } = {}) =>
  w.call(path, { ...init, headers: { 'cf-connecting-ip': `198.51.100.${(ip++ % 250) + 1}` } })

/** A bootstrapped better-auth instance behind the shipped Worker, with one owner who has a password. The account is made in Node (a password hash does not depend on the secret): the shipped Worker admits no open sign-up. */
async function instance() {
  const w = await startWorkerd({
    bundle,
    bindings: { AUTH_PROVIDER: 'better-auth', AUTH_SECRET: WORKER_SECRET },
  })
  started.push(w)
  const boot = await bootstrapD1(
    w.d1,
    { organizationName: 'Acme', authProvider: 'better-auth', authOrgId: 'better-auth', publicBaseUrl: BASE },
    { control: openControlDb(w.control) },
  )
  const kit = authKit(w.control, { base: BASE, secret: WORKER_SECRET })
  const { userId } = await kit.signUp(EMAIL, 'Owner')
  const principal = uuidv7()
  await seedPrincipal(w.d1, {
    id: principal,
    kind: 'user',
    email: EMAIL,
    authProvider: 'better-auth',
    authSubject: userId,
  })
  await seedMembership(w.d1, { organizationId: boot.organizationId, userId: principal, role: 'owner' })
  return w
}

const jwks = async (w: Workerd) => JSON.stringify(await w.controlRows('select * from auth_jwks order by id'))

async function issue(w: Workerd): Promise<string> {
  const result = await ownerReset({
    record: { authProvider: 'better-auth', hasControl: true, publicBaseUrl: BASE },
    email: undefined,
    dryRun: false,
    withDatabases: (fn) => fn({ crm: w.d1, control: w.control }),
  })
  expect(result.kind).toBe('reset')
  const url = (result as { url: string }).url
  expect(url.startsWith(`${BASE}/app/reset-password#token=`)).toBe(true)
  return new URL(url).hash.replace(/^#token=/, '')
}

async function resetAndSignIn(w: Workerd, token: string): Promise<string> {
  const done = await call(w, '/auth/reset-password', { body: { token, newPassword: NEW } })
  expect(done.status, await done.clone().text()).toBe(200)
  const fresh = await call(w, '/auth/sign-in/email', { body: { email: EMAIL, password: NEW } })
  expect(fresh.status, await fresh.clone().text()).toBe(200)
  expect((await call(w, '/auth/sign-in/email', { body: { email: EMAIL, password: OLD } })).status).toBe(401)
  return fresh.headers.get('set-cookie')!.split(';')[0]!
}

describe('an owner-reset link on the shipped Worker, whose AUTH_SECRET the run never had', () => {
  it('(a) the Worker already has its signing key: the run leaves auth_jwks byte-identical; the link sets the password, and the Worker still signs with that key', async () => {
    const w = await instance()
    expect((await call(w, '/auth/jwks')).status).toBe(200)
    const before = await jwks(w)
    expect(JSON.parse(before)).toHaveLength(1)

    const token = await issue(w)
    expect(await jwks(w)).toBe(before)

    const cookie = await resetAndSignIn(w, token)
    // The key the Worker made before the run still opens under the Worker's own secret: it signs a session JWT.
    const signed = await call(w, '/auth/token', { cookie })
    expect(signed.status, await signed.clone().text()).toBe(200)
    expect(await jwks(w)).toBe(before)
  })

  it('(b) no signing key yet: the run writes no auth_jwks row; the link sets the password and the Worker makes its own key afterwards', async () => {
    const w = await instance()
    expect(await jwks(w)).toBe('[]')

    const token = await issue(w)
    expect(await jwks(w)).toBe('[]')

    const cookie = await resetAndSignIn(w, token)
    const signed = await call(w, '/auth/token', { cookie })
    expect(signed.status, await signed.clone().text()).toBe(200)
  })
})
