// The owner's endpoint for a connector's settings ([[CHN737]] D7-D10, [[CHN748]]): a root route, not a registry operation, so no OpenAPI entry, MCP tool or scope reaches it. It names no control
// handle: the composition hands it a port over the control store. No answer, refusal, log line or audit row of it holds a secret's plaintext or sealed text.
import { z } from 'zod'
import type { Context } from 'hono'
import { sql } from 'kysely'
import { defineOperation, execute, readMaybe, unit } from '@vibase/storage'
import type { Principal } from '../auth/types.js'
import { ApiError, type ErrorStatus } from '../errors.js'
import type { AppEnv } from '../rest/app.js'
import { PUSH_PATH } from '../channels/gmail/push.js'
import { credentialsKeyOf } from './config.js'
import { GMAIL_DEFINITION, checkGmailSettings, openSecret, sealSetting } from './connector-settings.js'
import { deploys, judgeGmailSource } from './gmail-loader.js'
import { CALLBACK_PATH } from './operations.js'

export const GMAIL_SETTINGS_PATH = '/connector-settings/gmail'
const CONNECTOR = GMAIL_DEFINITION.connector

/** A setting as it is stored: a secret's `value` is its sealed text. */
export interface ConnectorSettingValue {
  name: string
  value: string
  secret: boolean
  keyVersion: number | null
}
export interface ConnectorSettingRow extends ConnectorSettingValue {
  updatedAt: string
  updatedBy: string
}
export interface ConnectorSettingsDeletion {
  connector: string
  /** The owner's user id: the audit actor. */
  actorId: string
  auditId: string
  now: string
}
export interface ConnectorSettingsChange extends ConnectorSettingsDeletion {
  organizationId: string
  set: readonly ConnectorSettingValue[]
  clear: readonly string[]
}
/** The control store's connector methods ([[CHN737]] D11): each write is one batch with its audit row. */
export interface ConnectorSettingsPort {
  read(connector: string): Promise<ConnectorSettingRow[]>
  apply(change: ConnectorSettingsChange): Promise<void>
  delete(deletion: ConnectorSettingsDeletion): Promise<void>
}
export interface ConnectorSettingsRuntime {
  port: ConnectorSettingsPort
  /** The Worker's variables: whether the deployment is Gmail's source, its plain settings there, and the instance values. */
  env: Record<string, string | undefined>
  /** Drops this isolate's kept configuration, after a write ([[CHN737]] D5). */
  invalidate(): void
}

/** A refusal whose body carries more than a code and a message: setting names, missing names or a count, never a value. */
class SettingsRefusal extends ApiError {
  constructor(
    status: ErrorStatus,
    code: string,
    message: string,
    private readonly extra: Record<string, unknown>,
  ) {
    super(status, code, message)
  }
  override toBody() {
    return { error: { code: this.code, message: this.message, ...this.extra } }
  }
}

/**
 * [[CHN737]] D7, [[CHN748]] P1: only an owner signed in with a session token. An agent (an API key, an agent account) is `user_required`. A token issued to an OAuth client is `session_required`, the
 * `vibase` CLI's and a connector's included: a connector's resolves to the person's delegated agent, which is why `delegated` is asked before the actor's kind. Cookies are never read.
 */
function requireOwnerSession(p: Principal): string {
  if (p.actor.kind !== 'user' && !p.delegated)
    throw new ApiError(403, 'user_required', 'this operation requires a signed-in user')
  if (p.clientId !== undefined)
    throw new ApiError(403, 'session_required', 'this needs a signed-in session, not a token issued to an OAuth client')
  if (p.organizationForbidden) throw new ApiError(403, 'organization_forbidden', 'not a member of that organisation')
  if (p.organizationId === null) throw new ApiError(403, 'organization_required', 'an organisation is required')
  if (p.role !== 'owner') throw new ApiError(403, 'owner_required', 'only an owner of the workspace may do this')
  return p.organizationId
}

/** The organisation's Gmail connections that are not disconnected, whatever their status (D8); read from the CRM database, never by the store. */
async function countConnections(c: Context<AppEnv>, organizationId: string): Promise<number> {
  const op = defineOperation<number>({
    name: 'connector_settings.count_connections',
    mutates: false,
    reads: (qc) => ({
      counted: readMaybe(
        qc.db
          .selectFrom('connections')
          .select(sql<number>`count(*)`.as('n'))
          .where('connections.organization_id', '=', organizationId)
          .where('connections.provider', '=', 'google')
          .where('connections.deleted_at', 'is', null),
      ),
    }),
    build: (found) =>
      unit({ steps: [], events: [], decode: () => Number((found.maybe('counted') as { n?: unknown } | null)?.n ?? 0) }),
  })
  const identity = { kind: 'tenant' as const, actorId: c.var.principal.actor.id, organizationId }
  return (await execute(c.var.storage, identity, op)).value
}

/** What each write does to the connected mailboxes ([[CHN737]] D10, 749.1): another client strands their tokens; a removal leaves them to resume under the same client. */
const AFTER_CHANGE = {
  client: 'will each have to be reconnected',
  removal: 'will stop syncing and resume when the same client is set again',
}
const connectionsExist = (count: number, after: keyof typeof AFTER_CHANGE) =>
  new SettingsRefusal(
    409,
    'connections_exist',
    `${count} connected mailbox(es) ${AFTER_CHANGE[after]}: confirm with confirm_reconnect`,
    { connections: count },
  )

/** The names of the instance values a stored secret and a connect need that are absent or malformed (D8), never a value. */
function missingInstanceValues(env: Record<string, string | undefined>): string[] {
  const { key, keyVersion } = credentialsKeyOf(env)
  return [
    ...(key === null ? ['CREDENTIALS_KEY'] : []),
    ...(keyVersion === null ? ['CREDENTIALS_KEY_VERSION'] : []),
    ...(env.OAUTH_STATE_SECRET?.trim() ? [] : ['OAUTH_STATE_SECRET']),
  ]
}

const nullable = z.string().nullish()
const plainSettings = GMAIL_DEFINITION.settings.filter((s) => !s.secret)
const secretSettings = GMAIL_DEFINITION.settings.filter((s) => s.secret)
const PUT_BODY = z.strictObject({
  settings: z.strictObject(Object.fromEntries(plainSettings.map((s) => [s.name, nullable]))),
  secrets: z.strictObject(Object.fromEntries(secretSettings.map((s) => [s.name, z.string().optional()]))).optional(),
  confirm_reconnect: z.boolean().optional(),
})

/** The media type, then the body's shape ([[CHN748]] P2). The message names the places that are wrong, never what was sent. */
async function readPutBody(c: Context<AppEnv>): Promise<z.infer<typeof PUT_BODY>> {
  if ((c.req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase() !== 'application/json')
    throw new ApiError(415, 'unsupported_media_type', 'Content-Type must be application/json')
  let json: unknown
  try {
    json = JSON.parse(await c.req.text())
  } catch {
    throw new ApiError(400, 'validation_error', 'request body is not valid JSON')
  }
  const parsed = PUT_BODY.safeParse(json)
  if (parsed.success) return parsed.data
  const places = [...new Set(parsed.error.issues.map((i) => i.path.join('.') || 'body'))]
  throw new ApiError(
    400,
    'validation_error',
    `the request body does not have the expected shape at ${places.join(', ')}`,
  )
}

export interface ConnectorSettingsHandlerDeps {
  runtime: ConnectorSettingsRuntime
  /** Whether the `GMAIL_SYNC` binding is present: push is on only with it. */
  syncBound: boolean
  clock: () => Date
  newId: () => string
  randomBytes: (n: number) => Uint8Array
}

/** `GET`, `PUT` and `DELETE` of Gmail's settings, behind the `/v1` authenticator. */
export function gmailSettingsHandler(deps: ConnectorSettingsHandlerDeps) {
  const { port, env } = deps.runtime
  /** The stored rows, or none read at all when the deployment is the source. */
  const storedRows = async () => (deploys(env) ? [] : await port.read(CONNECTOR))

  /** D8's view of whichever source is in force. */
  async function view(c: Context<AppEnv>, connections: number) {
    const deployment = deploys(env)
    const rows = await storedRows()
    const load = await judgeGmailSource(env, deployment ? { kind: 'deployment' } : { kind: 'database', rows }, {
      syncBound: deps.syncBound,
    })
    const { key, keyVersion } = credentialsKeyOf(env)
    const settings = Object.fromEntries(
      plainSettings.map((s) => {
        // A row stored sealed is never shown, whatever its name.
        const value = deployment
          ? env[s.env]?.trim() || null
          : (rows.find((r) => r.name === s.name && !r.secret)?.value ?? null)
        return [s.name, value]
      }),
    )
    const secrets: Record<string, { set: boolean; usable: boolean }> = {}
    for (const s of secretSettings) {
      if (deployment) {
        const set = Boolean(env[s.env]?.trim())
        secrets[s.name] = { set, usable: set }
        continue
      }
      const row = rows.find((r) => r.name === s.name)
      const usable = row?.secret ? 'value' in (await openSecret(key, keyVersion, row)) : false
      secrets[s.name] = { set: row !== undefined, usable }
    }
    const latest = rows.reduce<ConnectorSettingRow | undefined>(
      (a, r) => (a === undefined || r.updatedAt > a.updatedAt ? r : a),
      undefined,
    )
    const missing = missingInstanceValues(env)
    const base = env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, '') || new URL(c.req.url).origin
    return {
      connector: CONNECTOR,
      source: load.source,
      settings,
      secrets,
      status: {
        configured: load.config !== null,
        push: load.pushOn,
        problems: [...new Set([...load.problems, ...load.pushProblems])],
      },
      instance: { ready: missing.length === 0, missing },
      redirect_uri: `${base}${CALLBACK_PATH}`,
      push_endpoint: `${base}${PUSH_PATH}`,
      connections,
      updated_at: latest?.updatedAt ?? null,
      updated_by: latest?.updatedBy ?? null,
    }
  }

  /** D9. Every refusal comes before the one write, in [[CHN748]] P2's order. */
  async function write(c: Context<AppEnv>, organizationId: string): Promise<number> {
    const body = await readPutBody(c)
    if (deploys(env))
      throw new ApiError(409, 'set_by_deployment', "Gmail is set by this deployment's variables, which win")
    const missing = missingInstanceValues(env)
    if (missing.length > 0)
      throw new SettingsRefusal(
        409,
        'instance_keys_missing',
        `this instance is missing ${missing.join(', ')}: run vibase-server upgrade`,
        { missing },
      )
    const rows = await port.read(CONNECTOR)
    // Values are stored trimmed, as `setup` stores them. An omitted or null plain setting is cleared; an omitted secret is kept.
    const values: Record<string, string | undefined> = {}
    for (const [name, value] of Object.entries({ ...body.settings, ...body.secrets }))
      if (typeof value === 'string') values[name] = value.trim()
    const problems = checkGmailSettings(values, {
      secretStored: rows.some((r) => r.name === 'client_secret'),
    })
    if (problems.length > 0)
      throw new SettingsRefusal(
        400,
        'validation_error',
        `invalid connector settings: ${problems.map((p) => p.setting).join(', ')}`,
        { details: problems },
      )
    const connections = await countConnections(c, organizationId)
    const storedClient = rows.find((r) => r.name === 'client_id' && !r.secret)?.value
    if (
      storedClient !== undefined &&
      storedClient !== values.client_id &&
      connections > 0 &&
      body.confirm_reconnect !== true
    )
      throw connectionsExist(connections, 'client')

    const { key, keyVersion } = credentialsKeyOf(env)
    const set: ConnectorSettingValue[] = []
    for (const s of GMAIL_DEFINITION.settings) {
      const value = values[s.name]
      if (value === undefined) continue
      set.push(
        s.secret
          ? { name: s.name, ...(await sealSetting(key!, keyVersion!, value, deps.randomBytes(12))) }
          : { name: s.name, value, secret: false, keyVersion: null },
      )
    }
    await port.apply({
      connector: CONNECTOR,
      organizationId,
      actorId: c.var.principal.actor.id,
      auditId: deps.newId(),
      now: deps.clock().toISOString(),
      set,
      clear: plainSettings
        .map((s) => s.name)
        .filter((name) => values[name] === undefined && rows.some((r) => r.name === name)),
    })
    deps.runtime.invalidate()
    return connections
  }

  /** D10. Allowed under the deployment source too: it only clears stale rows there. */
  async function remove(c: Context<AppEnv>, organizationId: string): Promise<number> {
    const connections = await countConnections(c, organizationId)
    if (connections > 0 && c.req.query('confirm_reconnect') !== 'true') throw connectionsExist(connections, 'removal')
    await port.delete({
      connector: CONNECTOR,
      actorId: c.var.principal.actor.id,
      auditId: deps.newId(),
      now: deps.clock().toISOString(),
    })
    deps.runtime.invalidate()
    return connections
  }

  return async (c: Context<AppEnv>): Promise<Response> => {
    const organizationId = requireOwnerSession(c.var.principal)
    const method = c.req.method
    const connections =
      method === 'PUT'
        ? await write(c, organizationId)
        : method === 'DELETE'
          ? await remove(c, organizationId)
          : await countConnections(c, organizationId)
    return c.json(await view(c, connections))
  }
}
