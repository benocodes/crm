import { OpenAPIHono } from '@hono/zod-openapi'
import type { Context } from 'hono'
import { cors } from 'hono/cors'
import { UnitDriftError, execute, uuidv7, type StorageBinding } from '@vibase/storage'
import type { AuthAdapter } from '../auth/adapter.js'
import { mcpChallenge, resourceMetadataChallenge } from '../discovery.js'
import { authMiddleware } from '../auth/middleware.js'
import { requireSessionPerson } from '../auth/session.js'
import { createApiKeyAuthenticator, type ApiKeyControlRuntime } from '../auth/api-key-control.js'
import type { Principal, UserAuthenticator } from '../auth/types.js'
import { createUserAuthenticator } from '../auth/user-authenticator.js'
import { createProfileCache, createWorkspaceAuthenticator, workspaceRole } from '../auth/workspace-authenticator.js'
import { SCOPE_POLICY, type Role, type ScopePolicy } from '../auth/roles.js'
import { googleCallbackHandler, noCallbackRoute, type CallbackSession } from '../connections/callback.js'
import type { CredentialStore } from '../connections/credential-store.js'
import type { GmailSyncInstances } from '../sync/request.js'
import type { GmailLoader, GmailUse } from '../connections/gmail-loader.js'
import { PUSH_PATH, gmailPushHandler } from '../channels/gmail/push.js'
import {
  GMAIL_SETTINGS_PATH,
  gmailSettingsHandler,
  type ConnectorSettingsRuntime,
} from '../connections/settings-endpoint.js'
import { createGoogleKeyCache, type GoogleKeyCache } from '../connections/google-keys.js'
import { CLERK_WEBHOOK_PATH, clerkWebhookHandler } from '../directory/webhook.js'
import { CALLBACK_PATH } from '../connections/operations.js'
import { GOOGLE_ENDPOINTS, type GoogleEndpoints } from '../connections/google.js'
import { ApiError, mapStorageError } from '../errors.js'
import { acceptsList } from '../storage/column-filters.js'
import { createVibaseRegistry } from '../operations.js'
import type { InstalledConnector } from '../connections/installed.js'
import type { ConnectorHostApi } from '../connectors/host.js'
import type { ExtendDeclarations } from '../custom/extend.js'
import type { AuditRuntime } from '../audit/port.js'
import type { InvitationsRuntime } from '../invitations/port.js'
import type { OAuthClientsRuntime } from '../oauth-clients/port.js'
import type { MembersRuntime } from '../members/port.js'
import { webhooksConfigNotice, type WebhooksRuntime } from '../webhooks/config.js'
import type { ObjectStore } from '../objects/store.js'
import {
  validateOperationInput,
  type AnyResource,
  type BinaryBody,
  type Operation,
  type OperationInput,
  type PrepareContext,
  type Registry,
} from '../registry.js'
import { proposalHint } from '../proposal.js'
import { signInHint } from '../auth/sign-in-hint.js'
import { hydrateSendRecord, requireSendStore } from '../messaging/send-body.js'
import { runExecution } from '../executions/runner.js'
import type { TransportRegistry } from '../executions/transport.js'
import { ScopeSet, formatScope } from '../scopes.js'
import { internalEnv } from '../storage/internal.js'
import { renderError, renderNotFound } from './errors.js'
import { contentDisposition } from './binary.js'
import { SURFACES, SURFACE_PREFIX, SURFACE_TITLE, fullPath, openApiPath } from '../surfaces.js'
import { originMatches } from '../origins.js'
import { MCP_PATH, mcpMethodNotAllowed, mcpPost } from '../mcp/handler.js'
import { documentEvents, documentOperation, honoPath, registerSecurityScheme, withoutEvents } from './openapi.js'

/** The Gmail surface of an app ([[CHN5]] D58, [[CHN737]] D5). Every Gmail use calls `load`; a null `config` is "unconfigured": the callback answers 404 and `connections.authorize` 501. */
export interface GmailAppOptions extends GmailLoader {
  /** [[CORE572]] P2: how the callback binds the browser to the person who started the connect, named by the composition from the auth provider; `createApp` refuses a Gmail surface without it. */
  session: CallbackSession
  /** [[CORE758]] D8: the credential store the callback writes to ([[CORE762]] P3). `connections.delete` gets it by `AppOptions.credentials`, not from here. */
  credentials: CredentialStore
  /** Google's endpoints; default the real ones. Injected in tests and the workerd smoke. */
  endpoints?: GoogleEndpoints
  /** The `fetch` every Google and Gmail call uses; default the global one. */
  fetch?: typeof fetch
  /** The Google signing-key cache of push and the callback's ID-token check ([[CORE577]] D21). The composition passes one per isolate; default: one per app, on `fetch` and the app's clock. */
  keys?: GoogleKeyCache
  /** The `users/me` base of the Gmail API; default Gmail's. */
  gmailBaseUrl?: string
  /** The role source of the callback's re-check ([[CHN5]] D33). Default: the workspace adapter's cached profile read ([[CORE77]] D12); none without a provider. */
  roleOf?: (authSubject: string) => Promise<Role | null>
  /** The scope policy the role re-check applies; default the vault's. */
  policy?: ScopePolicy
  /** [[UI469]] D5: the page of this instance the callback returns to when `CONNECT_RETURN_URL` is unset (the composition passes `/app/accounts` when it serves the app). Absent: the built-in result page. */
  defaultReturnPath?: string
  /**
   * The `GMAIL_SYNC` Workflow binding ([[CHN141]] D75). Absent: `connections.sync` answers `501 provider_not_configured` and the callback requests no sync. Push ([[CHN5]] D87) is on for a use only
   * when its load has `push` and `config` AND this is set; otherwise `POST /inbound/gmail` answers 404 and no watch is registered.
   */
  instances?: GmailSyncInstances
}
export type AppEnv = { Variables: { principal: Principal; storage: StorageBinding } }
export interface AppOptions {
  /**
   * The storage binding for this request, chosen by trusted composition code, never by request input. Resolved once
   * per request, before auth, and reused by auth, the operation and the webhook handlers ([[CORE36]] D16).
   */
  storage: (c: Context) => StorageBinding
  registry?: Registry
  /** Custom or test setups. Absent (and no `authAdapter`) means JWT-shaped tokens are 401. */
  userAuthenticator?: UserAuthenticator
  /** [[CORE3]]: builds the real authenticator over this registry's declared scopes. Exclusive with `userAuthenticator`. */
  authAdapter?: AuthAdapter
  /**
   * A single-workspace composition (the D1 Worker, [[CORE64]] D24): the organisation is the deployment's, the role comes from the
   * token's claim, `/inbound/clerk` is not mounted and `me.get` answers agents. `adapter` is the workspace adapter, absent when
   * the deployment is API-key only. Exclusive with `authAdapter` and `userAuthenticator`.
   */
  workspace?: {
    adapter?: AuthAdapter /** The first-party CLI's OAuth client id ([[CORE77]] D14); unset: none. */
    cliClientId?: string
  }
  /** Injected clock and id source for prepared units (tests and golden fixtures). Default: real time, UUIDv7. */
  clock?: () => Date
  newId?: () => string
  /** The random source of units that mint a secret (`api_keys.create`). Default: `crypto.getRandomValues` (CORE40 P8). */
  randomBytes?: (n: number) => Uint8Array
  /** Allowed CORS origins ([[CORE3]] C4). Empty or absent: no CORS middleware, no `Access-Control-*` header. */
  corsOrigins?: readonly string[]
  /** `info.version` in the document. */
  version?: string
  /** The Gmail connect surface ([[CHN5]] D9, D58). Absent: unconfigured. D1 only; the routes answer `501` on another engine. */
  gmail?: GmailAppOptions
  /** [[CORE762]] P1: the credential store of the registry's `connections.delete`, with or without a Gmail surface. Absent or null: no control store, and the delete leaves credentials alone. Ignored when `registry` is given. */
  credentials?: CredentialStore | null
  /** [[CHN737]] D7: the owner's connector settings endpoint, mounted only when the composition hands this (D1). Absent or null: no such route. */
  connectorSettings?: ConnectorSettingsRuntime | null
  /**
   * [[AGT8]] D13, D49: the execution rail of this app. `transports` are the ones the runner resolves by name; the kick after an authorisation starts the runner
   * through `start` (default: the request's `waitUntil`). Absent: nothing starts after commit and the per-minute cron is the only entry.
   */
  executions?: { transports: TransportRegistry; start?: (run: () => Promise<unknown>) => void }
  /**
   * [[CORE941]] ([[CORE919]] D3, D14): one `dispatchJob`, which a request that queued a purge or an erasure starts on `waitUntil`. It never rejects. Absent: the per-minute
   * tick is the only entry.
   */
  jobDispatch?: () => Promise<void>
  /** [[API7]] D12, D13: the webhook configuration from `parseWebhooksConfig` (the credentials key, the insecure-URL switch) and its problems (names only, logged once). Absent: unconfigured; `create` and `rotate_secret` answer `501 webhooks_not_configured`. Ignored when `registry` is given. */
  webhooks?: { runtime: WebhooksRuntime; problems?: readonly string[] }
  /** [[CORE245]] P2: the control-plane port of the invitation operations (built-in auth provider only). Absent: they answer `501 provider_not_configured`. Ignored when `registry` is given. */
  invitations?: InvitationsRuntime | null
  /** [[CORE627]]: the first-party OAuth client operations' runtime (built-in auth provider only). Absent or null: they answer `501 provider_not_configured`. Ignored when `registry` is given. */
  oauthClients?: OAuthClientsRuntime | null
  /** [[CORE288]]: the membership writes' control-plane port (and the reset link's origin); absent or null: they answer `501 provider_not_configured`. */
  members?: MembersRuntime | null
  /** [[CORE261]]: the audit log's read port; absent or null (the parked Postgres composition only; every D1 composition has it, [[CORE326]] P3): `audit.list` answers `501 provider_not_configured`. Ignored when `registry` is given. */
  audit?: AuditRuntime | null
  /** [[CORE350]] P5: the control plane's API-key port; keys are looked up there only ([[CORE329]]: the CRM `api_keys` is gone). Absent or null (the parked Postgres composition): every key is unknown. */
  apiKeys?: ApiKeyControlRuntime | null
  /** [[CHN1069]] (1069.2): the installed connectors, handed to the registry this app builds (see `createVibaseRegistry`). Ignored when `registry` is given. */
  connectors?: readonly InstalledConnector[]
  /** [[CHN1071]] D19, D22: builds the host bound to one installed connector, for `messages.inject` and the `disconnected` call. Ignored when `registry` is given. */
  connectorHost?: (connector: InstalledConnector) => ConnectorHostApi
  /** Extra operations registered before the queue's (Node tests; see `createVibaseRegistry`). Ignored when `registry` is given. */
  extraOperations?: (registry: Registry) => void
  /** [[CORE315]] D23: the custom objects' definitions (`defineCustomObject`), registered in the registry this app builds. Ignored when `registry` is given. */
  definitions?: readonly AnyResource[]
  /** [[CORE559]] P1: the validated `extend` of the schema file, handed to the registry this app builds (see `createVibaseRegistry`). Ignored when `registry` is given. */
  extend?: ExtendDeclarations
  /** The object store of operations with an object stage ([[CORE25]] D52). Absent: those operations answer `503 objects_unavailable`. */
  objects?: ObjectStore
}

async function readInput(c: Context<AppEnv>, op: Operation): Promise<OperationInput> {
  const params: Record<string, unknown> = c.req.param()
  const origin = new URL(c.req.url).origin
  const query: Record<string, unknown> = c.req.query()
  // [[CORE129]] D10a (any repeated query parameter): a repeated query parameter is refused, never answered with whichever value the router keeps (the first).
  // [[CORE602]] D1, D3: except a column filter, which the operation's declared query schema says accepts a list: its occurrences are the conditions.
  const declared = op.request?.query?.shape as Record<string, unknown> | undefined
  for (const [key, values] of Object.entries(c.req.queries())) {
    if (values.length <= 1) continue
    if (declared && Object.hasOwn(declared, key) && acceptsList(declared[key])) {
      query[key] = values
      continue
    }
    throw new ApiError(
      400,
      'validation_error',
      `query parameter "${key}" was given ${values.length} times; send it once`,
    )
  }
  let body: unknown
  if (op.method === 'post' || op.method === 'patch') {
    const text = await c.req.text()
    if (text !== '') {
      try {
        body = JSON.parse(text)
      } catch {
        throw new ApiError(400, 'validation_error', 'request body is not valid JSON')
      }
    }
  }
  return { params, query, body, origin }
}

type Injected = Pick<
  AppOptions,
  'clock' | 'newId' | 'randomBytes' | 'objects' | 'workspace' | 'executions' | 'jobDispatch'
> & {
  registry: Registry
}

const run = async (c: Context<AppEnv>, op: Operation, injected: Injected): Promise<unknown> =>
  executeOperation(c, op, await readInput(c, op), injected)

/**
 * The after-commit kick of the execution rail ([[AGT8]] D13, D49): starts the runner on one execution, best effort. A kick that throws, is dropped by the
 * runtime or finds no execution context changes nothing the caller was told: the execution stays queued and the per-minute cron runs it.
 */
function kickRunner(c: Context<AppEnv>, injected: Injected, executionId: string): void {
  const rail = injected.executions
  if (!rail || c.var.storage.kind !== 'd1') return
  const clock = injected.clock ?? (() => new Date())
  const deps = {
    binding: c.var.storage,
    registry: injected.registry,
    transports: rail.transports,
    clock,
    newId: () => uuidv7(clock()),
  }
  const run = () =>
    runExecution(deps, executionId).then(
      () => undefined,
      (err) =>
        console.error(`[rail] execution ${executionId} failed to run: ${err instanceof Error ? err.name : 'error'}`),
    )
  try {
    if (rail.start) rail.start(run)
    else c.executionCtx.waitUntil(run())
  } catch {
    // No execution context, or the runtime refused: the cron is the guarantee.
  }
}

/**
 * The after-commit dispatch of a purge or an erasure ([[CORE941]], [[CORE919]] D3, D14): one `dispatchJob` on `waitUntil`, never awaited here. A composition without
 * the `JOBS` Workflow, a request with no execution context or a runtime that refuses change nothing the caller was told: the per-minute tick dispatches the job.
 */
function startJobDispatch(c: Context<AppEnv>, injected: Injected): void {
  if (!injected.jobDispatch) return
  try {
    c.executionCtx.waitUntil(injected.jobDispatch())
  } catch {
    // The cron is the guarantee.
  }
}

/**
 * The executor both REST and MCP `tools/call` run ([[API106]] D12): scope checks, the account-operation rule, `prepare`, the storage
 * unit, events and error mapping. `input` is already read; adapter-validated operations are validated first, as REST does.
 */
async function executeOperation(
  c: Context<AppEnv>,
  op: Operation,
  rawInput: OperationInput,
  injected: Injected,
): Promise<unknown> {
  const input = validateOperationInput(op, rawInput)
  const principal = c.var.principal
  if (op.kind === 'account') {
    if (principal.actor.kind !== 'user' && !(op.agents && injected.workspace)) {
      throw new ApiError(403, 'user_required', 'this operation requires a signed-in user')
    }
    const storage = c.var.storage
    // Scopes only mean something inside an organisation; an unusable claim or a contradicted header is no organisation here.
    const organizationId = principal.organizationForbidden ? null : principal.organizationId
    const env = {
      actor: principal.actor,
      organizationId,
      scopes: organizationId === null ? ScopeSet.parse([]) : principal.scopes,
      now: (injected.clock ?? (() => new Date()))(),
      ...(injected.workspace
        ? {
            workspace: {
              role: principal.actor.kind === 'user' ? (principal.role ?? null) : null,
              clientId: principal.clientId ?? null,
            },
          }
        : {}),
    }
    try {
      return (await execute(storage, { kind: 'account', actorId: principal.actor.id }, op.prepare(env, input))).value
    } catch (err) {
      throw mapStorageError(err)
    }
  }
  if (principal.organizationForbidden) {
    throw new ApiError(403, 'organization_forbidden', 'not a member of that organisation')
  }
  if (principal.organizationId === null) {
    throw new ApiError(
      403,
      'organization_required',
      'an organisation is required (sign in with an active organisation)',
    )
  }
  // [[CHN857]] D17: who may call a session-only operation is judged before its scope, which a connector's or the CLI's token may lack.
  if (op.kind === 'tenant' && op.sessionOnly) requireSessionPerson(principal)
  const { actor, organizationId, scopes } = principal
  const storage = c.var.storage
  const clock = injected.clock ?? (() => new Date())
  const now = clock()
  const env = {
    actor,
    ...(injected.objects ? { objects: injected.objects } : {}),
    organizationId,
    scopes,
    ...(principal.role ? { role: principal.role } : {}),
    now,
    newId: injected.newId ?? (() => uuidv7(now)),
    randomBytes: injected.randomBytes ?? ((n: number) => crypto.getRandomValues(new Uint8Array(n))),
  }
  // [[CORE245]] P2: a control operation (the control plane's invitations): the same scope refusal, no storage unit, no proposal hint, no CRM event.
  if (op.kind === 'control') {
    if (!scopes.has(op.scope)) {
      // [[CORE662]] D8: a caller whose live authority holds the scope and whose sign-in lacks it is told to sign in again.
      const hint = signInHint(principal, op.scope)
      throw new ApiError(403, 'insufficient_scope', `requires ${formatScope(op.scope)}${hint ? `; ${hint}` : ''}`)
    }
    return op.run(
      {
        actor,
        organizationId,
        scopes,
        now,
        newId: env.newId,
        randomBytes: env.randomBytes,
        read: async (program) => {
          if (program.mutates) throw new Error('ControlEnv.read runs read-only programs')
          return (await execute(storage, { kind: 'tenant', actorId: actor.id, organizationId }, program)).value
        },
      },
      input,
    )
  }
  if (op.scope !== null && !scopes.has(op.scope) && !(op.alsoScope && scopes.has(op.alsoScope))) {
    // The one refusal path of REST and MCP alike: a caller that can propose this call is told how ([[AGT8]] D42).
    const hint = await proposalHint(op, env, input)
    // [[CORE662]] D8: and, when a new sign-in would fix it, told so after any proposal hint.
    const signIn = signInHint(principal, op.scope)
    throw new ApiError(
      403,
      'insufficient_scope',
      `requires ${formatScope(op.scope)}${hint ? `; ${hint}` : ''}${signIn ? `; ${signIn}` : ''}`,
    )
  }
  // [[CHN5]] D29: a D1-only operation on another engine is not implemented there; refused after the scope checks, before any unit runs.
  if (op.d1Only && c.var.storage.kind !== 'd1')
    throw new ApiError(501, 'not_implemented', 'this operation is implemented for D1 only')
  // D52: a composition without a store refuses before any unit runs; the scope checks above stay the first refusals.
  if (op.objects && !injected.objects) {
    throw new ApiError(503, 'objects_unavailable', 'object storage is not configured')
  }
  const identity = { kind: 'tenant', actorId: actor.id, organizationId } as const
  const ctx: PrepareContext = { read: async (program) => (await execute(storage, identity, program)).value }
  let value: unknown
  try {
    // `prepare` may be async (it can hash a secret) and may refuse with an ApiError: both map like a storage error.
    // [[AGT8]] D28: a decision command whose unit drifted is planned afresh and run once more; a second drift is `409 conflict`.
    const attempt = async () => (await execute(storage, identity, await op.prepare(env, input, ctx))).value
    try {
      value = await attempt()
    } catch (err) {
      if (!(err instanceof UnitDriftError)) throw err
      if (op.drifted) value = await op.drifted(env, input, ctx)
      else if (op.replanOnDrift) value = await attempt()
      else throw err
    }
  } catch (err) {
    throw mapStorageError(err)
  }
  // The after-commit stage ([[CHN141]]): outside the storage error mapping too; it throws the ApiError it means.
  if (op.after)
    value = await op.after(value, {
      kick: (executionId) => kickRunner(c, injected, executionId),
      dispatchNextJob: () => startJobDispatch(c, injected),
    })
  // AGT166: the existing post-read object seam, restricted to authored send gets. Other operation arguments retain their existing behavior.
  if (
    (op.name === 'action_requests.get' || op.name === 'action_executions.get') &&
    (value as { operation?: string }).operation === 'messages.send'
  )
    return hydrateSendRecord(value, requireSendStore(injected.objects), env.organizationId)
  // The object stage runs after the unit, outside the storage error mapping: an ApiError propagates, anything else is masked.
  return op.objects ? op.objects(value, injected.objects!) : value
}

export function createApp(options: AppOptions): OpenAPIHono<AppEnv> {
  if ([options.authAdapter, options.userAuthenticator, options.workspace].filter(Boolean).length > 1) {
    throw new Error('createApp: pass only one of authAdapter, userAuthenticator and workspace')
  }
  const gmail = options.gmail
  // [[CHN737]] D5, P3: asked on each use, never kept. Push counts only with Gmail and this app's `GMAIL_SYNC` binding.
  const gmailUse = async (): Promise<GmailUse> => {
    if (!gmail) return { config: null, push: null }
    const { config, push, unreadable } = await gmail.load()
    return { config, push: config && gmail.instances ? push : null, ...(unreadable ? { unreadable } : {}) }
  }
  const registry =
    options.registry ??
    createVibaseRegistry({
      operations: options.extraOperations,
      ...(options.definitions ? { definitions: options.definitions } : {}),
      ...(options.extend ? { extend: options.extend } : {}),
      ...(options.connectors ? { connectors: options.connectors } : {}),
      ...(options.connectorHost ? { connectorHost: options.connectorHost } : {}),
      ...(options.credentials ? { credentials: options.credentials } : {}),
      ...(options.invitations ? { invitations: options.invitations } : {}),
      ...(options.oauthClients ? { oauthClients: options.oauthClients } : {}),
      ...(options.members ? { members: options.members } : {}),
      ...(options.audit ? { audit: options.audit } : {}),
      ...(options.apiKeys?.store ? { apiKeys: options.apiKeys.store } : {}),
      ...(options.webhooks ? { webhooks: options.webhooks.runtime } : {}),
      connections: {
        load: gmailUse,
        ...(gmail?.endpoints ? { endpoints: gmail.endpoints } : {}),
        ...(gmail?.instances ? { instances: gmail.instances } : {}),
        ...(gmail?.fetch ? { fetch: gmail.fetch } : {}),
        ...(gmail?.gmailBaseUrl ? { gmailBaseUrl: gmail.gmailBaseUrl } : {}),
      },
    })
  if (options.webhooks?.problems && options.webhooks.problems.length > 0)
    console.warn(webhooksConfigNotice(options.webhooks.problems))
  const profiles = options.workspace?.adapter ? createProfileCache(options.workspace.adapter) : null
  const userAuthenticator =
    options.userAuthenticator ??
    (options.authAdapter
      ? createUserAuthenticator({ adapter: options.authAdapter, declaredScopes: registry.declaredScopes() })
      : options.workspace?.adapter
        ? createWorkspaceAuthenticator({
            adapter: options.workspace.adapter,
            declaredScopes: registry.declaredScopes(),
            cliClientId: options.workspace.cliClientId,
            profiles: profiles!,
          })
        : undefined)
  const app = new OpenAPIHono<AppEnv>()
  app.onError(renderError)
  app.notFound(renderNotFound)
  const corsOrigins = options.corsOrigins ?? []
  // [[API106]] D20: the transport's DNS-rebinding rule. No Origin (server-side clients) passes; any Origin must be on the CORS list,
  // so an empty list refuses every browser. Before the CORS middleware, so a refused origin gets no CORS answer either.
  app.use(MCP_PATH, async (c, next) => {
    const origin = c.req.header('origin')
    if (origin !== undefined && !originMatches(corsOrigins, origin))
      return c.json({ error: { code: 'origin_forbidden', message: 'this origin may not call the MCP endpoint' } }, 403)
    await next()
  })
  if (corsOrigins.length > 0) {
    app.use(
      '*',
      cors({
        origin: (origin) => (originMatches(corsOrigins, origin) ? origin : null),
        // [[CHN737]] D7: CORS as `/v1`; the settings route is the one that also takes `PUT`.
        allowMethods: (_origin, c) => [
          'GET',
          'POST',
          'PATCH',
          'DELETE',
          ...(options.connectorSettings && c.req.path === GMAIL_SETTINGS_PATH ? ['PUT'] : []),
        ],
        allowHeaders: ['Authorization', 'X-Organization-Id', 'Content-Type', 'MCP-Protocol-Version'],
        exposeHeaders: ['WWW-Authenticate'],
        maxAge: 600,
      }),
    )
  }
  // [[CORE64]] D22: with a provider configured, every 401 points at the protected-resource metadata. A thrown ApiError is already
  // rendered by `onError` when control returns here.
  if (options.workspace?.adapter) {
    app.use('*', async (c, next) => {
      await next()
      if (c.res.status !== 401) return
      // [[API106]] D14: only the exact /mcp path carries the MCP challenge; every other path keeps [[CORE84]]'s.
      const url = new URL(c.req.url)
      c.res.headers.set(
        'WWW-Authenticate',
        url.pathname === MCP_PATH
          ? mcpChallenge(url.origin, registry.declaredScopes())
          : resourceMetadataChallenge(url.origin),
      )
    })
  }
  app.use('*', async (c, next) => {
    c.set('storage', options.storage(c))
    await next()
  })

  registerSecurityScheme(app)
  const injected: Injected = {
    clock: options.clock,
    newId: options.newId,
    randomBytes: options.randomBytes,
    objects: options.objects,
    workspace: options.workspace,
    executions: options.executions,
    jobDispatch: options.jobDispatch,
    registry,
  }
  const auth = authMiddleware({
    userAuthenticator,
    env: () => internalEnv(options),
    declaredScopes: registry.declaredScopes(),
    authenticateKey: createApiKeyAuthenticator({ port: options.apiKeys?.port ?? null }),
  })
  for (const op of registry.operations()) {
    documentOperation(app, op)
    app.on(op.method.toUpperCase(), honoPath(fullPath(op)), auth, async (c) => {
      const result = await run(c, op, injected)
      if (op.response.status === 204) return c.body(null, 204)
      if (op.output === 'binary') {
        const file = result as BinaryBody
        return c.body(file.body, 200, {
          'content-type': file.contentType,
          'content-length': String(file.size),
          'content-disposition': contentDisposition(file.filename),
          'x-content-type-options': 'nosniff',
          'content-security-policy': 'sandbox',
        })
      }
      return c.json(result as never, op.response.status)
    })
  }

  documentEvents(app, registry)

  // [[CHN737]] D7: a root route, not an operation: no OpenAPI entry, MCP tool or scope. The credential is the bearer token, authenticated as for `/v1`.
  if (options.connectorSettings)
    app.on(
      ['GET', 'PUT', 'DELETE'],
      GMAIL_SETTINGS_PATH,
      auth,
      gmailSettingsHandler({
        runtime: options.connectorSettings,
        syncBound: gmail?.instances !== undefined,
        clock: options.clock ?? (() => new Date()),
        newId: options.newId ?? (() => uuidv7(options.clock?.() ?? new Date())),
        randomBytes: options.randomBytes ?? ((n) => crypto.getRandomValues(new Uint8Array(n))),
      }),
    )

  // [[API106]] D1, D12: root machinery, not an operation. GET and DELETE answer 405 without a credential (there is no stream or session).
  app.post(
    MCP_PATH,
    auth,
    mcpPost({
      registry,
      version: options.version ?? '0.0.0-dev',
      workspace: options.workspace !== undefined,
      execute: (c, op, input) => executeOperation(c, op, input, injected),
    }),
  )
  app.all(MCP_PATH, mcpMethodNotAllowed)

  // [[CHN5]] D9: the Google OAuth callback. A plain route at the root: the browser carries no bearer token, the signed state is its credential.
  // [[CORE572]] P2: a Gmail surface without a named session mode does not build, so a composition that forgets the reader can never fall open.
  if (gmail && !gmail.session) throw new Error('createApp: gmail.session is required (better-auth or state-only)')
  const gmailSession: CallbackSession = gmail?.session ?? { mode: 'state-only' }
  // [[CORE577]] D21: ONE key cache for push and the callback. The composition passes its per-isolate one; without it, this app's own.
  const googleFetch: typeof fetch = gmail?.fetch ?? ((input, init) => fetch(input, init))
  const googleKeys: GoogleKeyCache =
    gmail?.keys ?? createGoogleKeyCache({ fetch: googleFetch, now: options.clock ?? (() => new Date()) })
  // Without a Gmail surface there is no credential store to hand the handler ([[CORE762]] P3), and nothing it could do.
  const callback = !gmail
    ? noCallbackRoute
    : googleCallbackHandler({
        session: gmailSession,
        credentials: gmail.credentials,
        load: gmailUse,
        endpoints: gmail?.endpoints ?? GOOGLE_ENDPOINTS,
        keys: googleKeys,
        fetch: googleFetch,
        ...(gmail?.gmailBaseUrl ? { gmailBaseUrl: gmail.gmailBaseUrl } : {}),
        ...(gmail?.defaultReturnPath ? { defaultReturnPath: gmail.defaultReturnPath } : {}),
        roleOf:
          gmail?.roleOf ??
          (profiles
            ? async (subject) => {
                const profile = await profiles.profileOf(subject, (options.clock ?? (() => new Date()))().getTime())
                return profile ? workspaceRole(profile.role) : null
              }
            : null),
        policy: gmail?.policy ?? SCOPE_POLICY,
        ...(gmail?.instances ? { instances: gmail.instances } : {}),
        declaredScopes: registry.declaredScopes(),
        storage: options.storage,
        clock: options.clock,
        newId: options.newId,
        randomBytes: options.randomBytes,
      })
  app.get(CALLBACK_PATH, callback)

  // [[CHN5]] D15, D87: Pub/Sub's push. A plain route at the root: its credential is the OIDC bearer token, checked first.
  app.post(
    PUSH_PATH,
    gmailPushHandler({
      load: gmailUse,
      keys: googleKeys,
      ...(gmail?.instances ? { instances: gmail.instances } : {}),
      storage: options.storage,
      clock: options.clock,
      newId: options.newId,
    }),
  )

  // Plain route, not an operation: the Svix signature is its only credential, and it is not documented.
  if (options.authAdapter)
    app.post(
      CLERK_WEBHOOK_PATH,
      clerkWebhookHandler(options.authAdapter, { clock: options.clock, newId: options.newId }),
    )

  // [[API32]] D4: one document per surface, unauthenticated; there is no root document (D5).
  for (const surface of SURFACES) {
    app.get(openApiPath(surface), (c) => {
      const all = app.getOpenAPI31Document({
        openapi: '3.1.0',
        info: { title: SURFACE_TITLE[surface], version: options.version ?? '0.0.0-dev' },
      }) as { paths?: Record<string, unknown>; webhooks?: unknown; components?: { schemas?: Record<string, unknown> } }
      const prefix = SURFACE_PREFIX[surface] + '/'
      const paths = Object.fromEntries(Object.entries(all.paths ?? {}).filter(([p]) => p.startsWith(prefix)))
      // [[DX990]] D1: the events are in the document whose surface lists them.
      return c.json({ ...(surface === 'api' ? all : withoutEvents(all)), paths })
    })
  }
  return app
}
