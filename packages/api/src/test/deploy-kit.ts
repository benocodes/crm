// Test-only: never import from non-test code. The harness of the deploy-agent suites ([[AGT1043]]): the D1 engine as the CRM database, a migrated control database beside it holding both the API-key store and the
// webhook store, the real REST app with the composed API-key authenticator, an owner (a user with explicit token scopes), and raw readers of both databases.
import { uuidv7 } from '@vibase/storage'
import { apiKeyStore, openControlDb, webhookStore, type D1Like } from '@vibase/storage-d1'
import { clearD1, openLocalD1, type LocalD1 } from '@vibase/storage-d1/test'
import { createApiKeyAuthenticator } from '../auth/api-key-control.js'
import type { Principal } from '../auth/types.js'
import { generateApiKey } from '../auth/api-keys.js'
import { createVibaseRegistry } from '../operations.js'
import { createApp } from '../rest/app.js'
import type { WebhooksRuntime } from '../webhooks/config.js'
import { openD1Engine, type Engine } from './engines.js'
import { fakeUserAuthenticator, mintTestUserToken } from './user-auth.js'
import { KEY_BYTES, URL_OK } from './webhook-kit.js'

export { URL_OK }
export const NOW = new Date('2026-12-15T10:00:00.000Z')
export const OWNER_SCOPES = [
  'agents:read',
  'agents:write',
  'webhooks:read',
  'webhooks:write',
  'events:read',
  'tasks:read',
]
export interface Res {
  status: number
  text: string
  body: any
}

export interface DeployKit {
  e: Engine
  control: D1Like
  app: ReturnType<typeof createApp>
  /** The owner (the seeded user) with `scopes` (default: agents and webhooks). */
  owner(method: string, path: string, body?: unknown, scopes?: string[]): Promise<Res>
  /** A token-authenticated agent caller (an agent with explicit token scopes, as the webhook suites use). */
  asAgent(agentId: string, scopes: string[], method: string, path: string, body?: unknown): Promise<Res>
  /** A request authenticated by the API key `key`. */
  withKey(key: string, method: string, path: string, body?: unknown): Promise<Res>
  /** A request with an API key through an app composed as the D1 Worker is (`workspace`: `me.get` answers agents). */
  withKeyWorkspace(key: string, method: string, path: string): Promise<Res>
  /** The principal the composed API-key authenticator builds for `key` (null when it refuses). */
  principalOf(key: string): Promise<Principal | null>
  /** Seeds the reserved agent by raw SQL (stored `scopes` as given, default the four) and a key for it in control; returns both. */
  seedDeploy(storedScopes?: string[]): Promise<{ id: string; key: string; keyId: string }>
  /** A plain agent (`automation` null) or an automation agent, by raw SQL; returns its id. */
  seedAgent(automation?: string | null, scopes?: string[]): Promise<string>
  /** A key row for `agentId` in control, by raw SQL; returns the plaintext key and its id. */
  ctlKey(agentId: string): Promise<{ key: string; id: string }>
  ctl<T = Record<string, any>>(sqlText: string, ...binds: unknown[]): Promise<T[]>
  crm<T = Record<string, any>>(sqlText: string, ...binds: unknown[]): Promise<T[]>
  /** What a refused call must leave unchanged. */
  snapshot(): Promise<{ agents: number; principals: number; events: number; keys: number; audit: number; subs: number }>
  close(): Promise<void>
  reset(): Promise<void>
}

export async function openDeployKit(): Promise<DeployKit> {
  const e = await openD1Engine()
  const local: LocalD1 = await openLocalD1(['control'], { control: ['control'] })
  const control = local.bindings.control!
  const keys = apiKeyStore(openControlDb(control))
  const hooks = webhookStore(openControlDb(control))
  const runtime: WebhooksRuntime = { key: { bytes: KEY_BYTES, version: 3 }, allowInsecureUrls: false, port: hooks }
  const registry = createVibaseRegistry({ apiKeys: keys, webhooks: runtime } as never)
  const kit = {} as DeployKit
  const build = () =>
    createApp({
      registry,
      storage: () => e.binding,
      userAuthenticator: fakeUserAuthenticator(),
      apiKeys: { port: keys, store: keys } as never,
      clock: () => NOW,
      newId: () => uuidv7(NOW),
    })
  const read = async (db: D1Like, sqlText: string, binds: unknown[]) =>
    ((
      await db
        .prepare(sqlText)
        .bind(...binds)
        .all()
    ).results ?? []) as any[]
  const send = async (headers: Record<string, string>, method: string, path: string, body?: unknown): Promise<Res> => {
    const res = await kit.app.request(path, {
      method,
      headers: { ...headers, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const text = await res.text()
    return { status: res.status, text, body: text ? JSON.parse(text) : null }
  }
  const AT = NOW.toISOString()
  Object.assign(kit, {
    e,
    control,
    app: build(),
    async reset() {
      await e.reset()
      await clearD1(control)
      kit.app = build()
    },
    owner: (method: string, path: string, body?: unknown, scopes: string[] = OWNER_SCOPES) =>
      send(
        {
          authorization: `Bearer ${mintTestUserToken({ userId: e.userId, organizationId: e.organizationId, scopes, kind: 'user' })}`,
        },
        method,
        path,
        body,
      ),
    asAgent: (agentId: string, scopes: string[], method: string, path: string, body?: unknown) =>
      send(
        {
          authorization: `Bearer ${mintTestUserToken({ userId: agentId, organizationId: e.organizationId, scopes, kind: 'agent' })}`,
        },
        method,
        path,
        body,
      ),
    withKey: (key: string, method: string, path: string, body?: unknown) =>
      send({ authorization: `Bearer ${key}` }, method, path, body),
    async withKeyWorkspace(key: string, method: string, path: string) {
      const app = createApp({
        registry,
        storage: () => e.binding,
        workspace: {},
        apiKeys: { port: keys, store: keys } as never,
        clock: () => NOW,
        newId: () => uuidv7(NOW),
      })
      const res = await app.request(path, { method, headers: { authorization: `Bearer ${key}` } })
      const text = await res.text()
      return { status: res.status, text, body: text ? JSON.parse(text) : null }
    },
    principalOf: (key: string) => createApiKeyAuthenticator({ port: keys })(e.binding, key, e.env() as never),
    async seedAgent(automation: string | null = null, scopes: string[] = []) {
      const id = uuidv7()
      await e.d1!.batch([
        e.d1!.prepare('INSERT INTO principals (id, kind, created_at) VALUES (?, ?, ?)').bind(id, 'agent', AT),
        e
          .d1!.prepare(
            'INSERT INTO agents (id, created_at, updated_at, name, scopes, created_by, automation_name) VALUES (?, ?, ?, ?, ?, ?, ?)',
          )
          .bind(id, AT, AT, `agent-${id.slice(-4)}`, JSON.stringify(scopes), e.userId, automation),
      ])
      return id
    },
    async seedDeploy(storedScopes: string[] = ['agents:read', 'agents:write', 'webhooks:read', 'webhooks:write']) {
      const id = uuidv7()
      await e.d1!.batch([
        e.d1!.prepare('INSERT INTO principals (id, kind, created_at) VALUES (?, ?, ?)').bind(id, 'agent', AT),
        e
          .d1!.prepare(
            "INSERT INTO agents (id, created_at, updated_at, name, scopes, created_by, reserved) VALUES (?, ?, ?, 'vibase-deploy', ?, ?, 'deploy')",
          )
          .bind(id, AT, AT, JSON.stringify(storedScopes), e.userId),
      ])
      const k = await kit.ctlKey(id)
      return { id, key: k.key, keyId: k.id }
    },
    async ctlKey(agentId: string) {
      const { key, hash, prefix } = await generateApiKey((n) => crypto.getRandomValues(new Uint8Array(n)))
      const id = uuidv7()
      await control
        .prepare(
          'insert into api_keys (id, created_at, updated_at, agent_id, key_hash, prefix, last_used_at, revoked_at, expires_at, created_by) values (?, ?, ?, ?, ?, ?, null, null, null, ?)',
        )
        .bind(id, AT, AT, agentId, hash, prefix, e.userId)
        .run()
      return { key, id }
    },
    ctl: (sqlText: string, ...binds: unknown[]) => read(control, sqlText, binds),
    crm: (sqlText: string, ...binds: unknown[]) => read(e.d1!, sqlText, binds),
    async snapshot() {
      const n = async (db: D1Like, table: string) =>
        ((await db.prepare(`select count(*) as n from ${table}`).first()) as { n: number }).n
      return {
        agents: await n(e.d1!, 'agents'),
        principals: await n(e.d1!, 'principals'),
        events: await n(e.d1!, 'events'),
        keys: await n(control, 'api_keys'),
        audit: await n(control, 'control_audit'),
        subs: await n(control, 'webhook_subscriptions'),
      }
    },
    close: async () => {
      await e.close()
      await local.dispose()
    },
  })
  return kit
}
