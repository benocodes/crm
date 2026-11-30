// Test support ([[CORE733]]): a claimable Better Auth instance (bootstrap with no owner email) behind the composed Worker on both real D1 databases, and the reads the claim and first-owner suites share.
import { createHash } from 'node:crypto'
import { uuidv7 } from '@vibase/storage'
import { createMigrationTracker, recordMigrations } from '@vibase/storage-d1/test'
import { MIGRATIONS, createInvitation, openControlDb, type D1Like } from '@vibase/storage-d1'
import { composeD1Worker, type D1WorkerEnv } from '../compose.js'
import { AUTH_BASE, AUTH_SECRET } from './auth-kit.js'
import { bootstrapD1, type WorkerPair } from './kit.js'

export const PASSWORD = 'a long enough password 123'
export const DAY = 86_400_000

export const rows = async (d1: D1Like, text: string, ...binds: unknown[]) =>
  ((
    await d1
      .prepare(text)
      .bind(...binds)
      .all()
  ).results ?? []) as Array<Record<string, any>>

/** Every row of every table that can show a write; Better Auth's rate-limit counters and signing keys move on their own. */
export const dump = async (d1: D1Like) => {
  const tables = (
    await rows(
      d1,
      "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' and name not like '_cf_%' and name not like 'auth_rate%' and name not like 'auth_jwks'",
    )
  ).map((r) => r.name as string)
  const all: Record<string, unknown[]> = {}
  for (const t of tables) all[t] = await rows(d1, `select * from "${t}" order by 1`)
  return all
}

export const tokenOf = (url: string) => new URL(url).hash.replace(/^#token=/, '')

/** Empties both databases and bootstraps the D10 starting state: an organisation on better-auth with no human and no invitation. */
export async function resetClaimable(w: WorkerPair): Promise<{ organizationId: string; systemId: string }> {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  await createMigrationTracker(w.d1)
  await recordMigrations(
    w.d1,
    MIGRATIONS.map((m) => m.name),
  )
  const r = await bootstrapD1(
    w.d1,
    { organizationName: 'Acme', authProvider: 'better-auth', authOrgId: 'better-auth', publicBaseUrl: AUTH_BASE },
    { control: openControlDb(w.control) },
  )
  const systemId = (await rows(w.d1, "select id from principals where kind = 'system'"))[0]!.id as string
  return { organizationId: r.organizationId, systemId }
}

let ip = 0
export type Send = (
  path: string,
  init?: {
    method?: string
    body?: unknown
    raw?: string
    contentType?: string
    cookie?: string
    bearer?: string
    headers?: Record<string, string>
  },
) => Promise<Response>

export function betterAuthWorker(env: Partial<D1WorkerEnv> & Pick<D1WorkerEnv, 'DB' | 'CONTROL_DB'>): Send {
  const wk = composeD1Worker({
    AUTH_PROVIDER: 'better-auth',
    AUTH_SECRET,
    PUBLIC_BASE_URL: AUTH_BASE,
    ...env,
  })
  return (path, init = {}) => {
    const body = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body))
    const contentType = init.contentType ?? (init.body === undefined ? undefined : 'application/json')
    ip++
    return wk.fetch(
      new Request(AUTH_BASE + path, {
        method: init.method ?? (body === undefined ? 'GET' : 'POST'),
        headers: {
          origin: AUTH_BASE,
          'cf-connecting-ip': `203.0.${Math.floor(ip / 200) % 200}.${(ip % 200) + 1}`,
          ...(contentType === undefined ? {} : { 'content-type': contentType }),
          ...(init.cookie ? { cookie: init.cookie } : {}),
          ...(init.bearer ? { authorization: `Bearer ${init.bearer}` } : {}),
          ...init.headers,
        },
        body,
      }),
    )
  }
}

export const signUp = (send: Send, email: string, token: string) =>
  send('/auth/sign-up/email', { body: { name: 'Ann Tester', email, password: PASSWORD, invitation_token: token } })

/** A sign-in carrying an invitation token in the `vibase-invitation` header ([[CORE302]]). */
export const signInWithToken = (send: Send, email: string, token: string) =>
  send('/auth/sign-in/email', { body: { email, password: PASSWORD }, headers: { 'vibase-invitation': token } })

/** A live invitation written straight into the control store (so no claim or reissue revokes the others). */
export async function invite(
  w: WorkerPair,
  a: { organizationId: string; email: string; role: 'owner' | 'member'; createdBy: string },
): Promise<{ id: string; token: string }> {
  const now = Date.now()
  const id = uuidv7()
  const token = `token-${id}`
  const out = await createInvitation(openControlDb(w.control), {
    id,
    auditId: uuidv7(),
    organizationId: a.organizationId,
    email: a.email,
    role: a.role,
    tokenHash: createHash('sha256').update(token).digest('hex'),
    expiresAt: new Date(now + 7 * DAY).toISOString(),
    createdBy: a.createdBy,
    now: new Date(now).toISOString(),
  })
  if (out !== 'created') throw new Error(`invite: ${out}`)
  return { id, token }
}
