// Test support ([[CHN748]]): the composed D1 Worker on the REAL Better Auth composition, with the owner's, a member's and an agent account's tokens, a fake Google, and a record of every
// statement that names `connector_settings` (control database) or the `connections` table (CRM database).
import { uuidv7 } from '@vibase/storage'
import { createMigrationTracker, recordMigrations } from '@vibase/storage-d1/test'
import { seedAgent, seedMembership, seedPrincipal } from '@vibase/storage-d1/test/seed'
import { MIGRATIONS, openControlDb, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { createVibaseRegistry } from '@vibase/api'
import { seedFirstPartyClient } from '@vibase/auth'
import { composeD1Worker, type D1WorkerEnv } from '../compose.js'
import { AUTH_BASE, AUTH_SECRET, authKit, type AuthKit } from './auth-kit.js'
import { bootstrapD1, inheritPairing, NOW, openWorkerPair, type WorkerPair } from './kit.js'

export const KEY = new Uint8Array(32).fill(11)
export const INSTANCE = {
  OAUTH_STATE_SECRET: 'fake-state-secret',
  CREDENTIALS_KEY: Buffer.from(KEY).toString('base64'),
  PUBLIC_BASE_URL: AUTH_BASE,
}
export const SETTINGS_URL = '/connector-settings/gmail'
export const declared = createVibaseRegistry().declaredScopes()

export type Env = Record<string, unknown>
export interface Person {
  /** The CRM principal id. */
  id: string
  cookie: string
  session(): Promise<string>
}

/** Every statement matching `match`, as it runs. */
function watch(real: D1Like, match: RegExp, seen: string[]): D1Like {
  const inners = new WeakMap<object, D1PreparedLike>()
  const wrap = (q: string, inner: D1PreparedLike): D1PreparedLike => {
    const note = () => void (match.test(q) && seen.push(q))
    const out = {
      bind: (...v: unknown[]) => wrap(q, inner.bind(...v)),
      run: async () => (note(), inner.run()),
      all: async () => (note(), inner.all()),
      first: async () => (note(), inner.first()),
    } as D1PreparedLike
    inners.set(out, inner)
    sql.set(out, note)
    return out
  }
  const sql = new WeakMap<object, () => void>()
  return {
    prepare: (q: string) => wrap(q, real.prepare(q)),
    batch: (b: D1PreparedLike[]) => {
      for (const s of b) sql.get(s)?.()
      return real.batch(b.map((s) => inners.get(s) ?? s))
    },
  } as D1Like
}

export async function openSettingsKit() {
  const w: WorkerPair = await openWorkerPair()
  /** Statements naming `connector_settings`, on the control database. */
  const settingsStatements: string[] = []
  /** Statements naming the `connections` table, on the CRM database. */
  const connectionStatements: string[] = []
  let kit: AuthKit
  let orgId = ''
  let bootUser = ''
  let bootKey = ''
  let n = 0

  async function reset() {
    await w.reset()
    await w.d1.prepare('drop table if exists d1_migrations').run()
    await createMigrationTracker(w.d1)
    await recordMigrations(
      w.d1,
      MIGRATIONS.map((m) => m.name),
    )
    const r = await bootstrapD1(
      w.d1,
      { organizationName: 'Acme', email: 'boot@x.test', agentName: 'bot', authProvider: 'none', authOrgId: 'org_acme' },
      { now: NOW, newId: () => uuidv7(NOW), control: openControlDb(w.control) },
    )
    orgId = r.organizationId
    bootUser = r.userId!
    bootKey = r.key
    await seedFirstPartyClient(w.control, { baseURL: AUTH_BASE })
    kit = authKit(w.control, { scopes: declared })
    settingsStatements.length = 0
    connectionStatements.length = 0
  }

  /** The composed Worker: Better Auth, the instance values, and no Gmail variable unless `extra` names one. A key set to `undefined` in `extra` removes it. */
  const compose = (extra: Env = {}, deps: Parameters<typeof composeD1Worker>[1] = {}) =>
    composeD1Worker(
      {
        DB: inheritPairing(w.d1, watch(w.d1, /\bconnections\b/, connectionStatements)),
        CONTROL_DB: watch(w.control, /\bconnector_settings\b/, settingsStatements),
        AUTH_PROVIDER: 'better-auth',
        AUTH_SECRET,
        ...INSTANCE,
        ...extra,
      } as unknown as D1WorkerEnv,
      deps,
    )

  async function person(role: 'owner' | 'member'): Promise<Person> {
    const email = `${role}-${++n}@x.test`
    const { userId, cookie } = await kit.signUp(email)
    const id = uuidv7(NOW)
    await seedPrincipal(w.d1, { id, kind: 'user', email, authProvider: 'better-auth', authSubject: userId })
    await seedMembership(w.d1, { organizationId: orgId, userId: id, role })
    return { id, cookie, session: () => kit.sessionJwt(cookie) }
  }
  /** An agent account that signs in itself. */
  async function agentAccount(scopes: string[]) {
    const { userId, cookie } = await kit.signUp(`agent-${++n}@x.test`)
    const id = uuidv7(NOW)
    await seedAgent(w.d1, { id, organizationId: orgId, createdBy: bootUser, scopes })
    await w.d1
      .prepare('update agents set auth_provider = ?, auth_subject = ? where id = ?')
      .bind('better-auth', userId, id)
      .run()
    return { id, cookie, session: () => kit.sessionJwt(cookie) }
  }
  const sql = async <T = any>(q: string, db: D1Like = w.d1) => (await db.prepare(q).all()).results as T[]
  return {
    w,
    reset,
    compose,
    person,
    agentAccount,
    sql,
    controlSql: <T = any>(q: string) => sql<T>(q, w.control),
    settingsStatements,
    connectionStatements,
    get kit() {
      return kit
    },
    get orgId() {
      return orgId
    },
    get apiKey() {
      return bootKey
    },
    dispose: () => w.dispose(),
  }
}
export type SettingsKit = Awaited<ReturnType<typeof openSettingsKit>>

export interface Answer {
  status: number
  body: any
  /** The raw response text. */
  text: string
  headers: Headers
}
/** One request to the composed Worker; the after-response work is awaited. */
export async function request(
  worker: ReturnType<typeof composeD1Worker>,
  method: string,
  path: string,
  init: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {},
): Promise<Answer> {
  const pending: Promise<unknown>[] = []
  const body = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body))
  const res = await worker.fetch(
    new Request(AUTH_BASE + path, {
      method,
      headers: {
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...init.headers,
      },
      ...(body === undefined ? {} : { body }),
    }),
    { waitUntil: (p) => void pending.push(p) },
  )
  await Promise.all(pending)
  const text = await res.text()
  let parsed: unknown = null
  try {
    parsed = text === '' ? null : JSON.parse(text)
  } catch {
    parsed = text
  }
  return { status: res.status, body: parsed, text, headers: res.headers }
}
