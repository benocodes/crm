---
name: api-routes
description: Patterns for Vibase's backend in packages/api — the operation registry (zod in/out, scope, prepare), prepared resource definitions with generic CRUD, commands, storage identities and bindings (Postgres or D1), the events outbox, Hono + Kysely routes, and integration tests on a production-like tenancy pool. Use when adding or changing an operation, a resource, a command, a route, middleware, or writing tests against the backend.
---

# API: operations, resources, routes

Reference for backend work in `packages/api`. The design is in `knowledge/architecture.md` (§3–§9, §11); this
skill is how to write it. It is a rewrite around Vibase's model of the predecessor's `api-routes`: the Hono and
Kysely mechanics carry over, the per-route bespoke style does not.

The shape, top down:

```
REST (@hono/zod-openapi)   MCP tools (Workers)   CLI (later)
          \                    |                   /
           +--- operation registry (zod in/out, scope, prepare) ---+
                          |
     resources (generic CRUD from a definition) + commands (merge, send, accept…)
                          |
   prepared unit: plan reads → typed statements, run by the storage binding as one identity
                          |
     Postgres (Hyperdrive, @vibase/storage-postgres) or D1 (@vibase/storage-d1) ── outbox: events (same unit)
```

**What exists:**
- **Service layer** ([[CORE12]]; prepared-only since [[CORE44]], the interactive `withContext` path is deleted):
  - `src/errors.ts` (`ApiError`, `mapStorageError`);
  - `src/scopes.ts` (`ScopeSet`);
  - `src/outbox.ts` (`eventStatement`, `eventSetStatement`: the only code that inserts into `events`);
  - `src/events/feed.ts` (`readStableFeed`: the one feed read on D1, paging by `events.seq` after an event-id cursor;
    `events` is append-only by trigger, and every D1 reader of events, tests, e2e and smoke scripts included, orders by
    `seq`, never `id` or `rowid`: ids are minted before commit, [[API105]]). `events.list`/`events.get`
    (`src/events/operations.ts`, `events:read`, D1 only) filter it in SQL through the registry's **event-type
    visibility map** (`registry.eventTypes()`): every definition's `eventName` maps to `scopeResourceOf(def)`;
    anything else that emits a `resourceType` must call `registry.registerEventType(type, { scope } | { scope, edge: true }
    | { invisible: reason })`, and an explicit entry wins over a definition's. A type with no entry is hidden (fail
    closed), and `src/events/visibility.integration.d1.test.ts` scans the source for `resourceType: '…'` literals and
    fails on an emitted type with no entry, so a new emitter must decide its visibility in the same change. An unknown
    `after` is `unknown_cursor` even when nothing is readable ([[API214]]). The map is the single gate for every
    reader (feed, `checkEventTypes` on webhook `event_types`, dispatch, the sender's send-time visibility read), so
    removing an entry retires a type everywhere at once: historic rows become invisible, the type is refused
    `unknown_event_type`, pending deliveries for it cancel `cancelled_scope` ([[CORE347]]: `webhook.*`). An entry
    may also declare `owner` (a per-row predicate, `FeedVisibility.owned`, [[API219]]); no production type uses it
    since [[CORE347]], it is kept for #217;
  - `src/storage/internal.ts` (`InternalEnv { now, newId }`, `internalEnv(opts)`: built per request from
    `AppOptions.clock`/`newId`, handed to auth, first sight, the directory and the webhook, [[CORE41]] P5);
  - `src/resources/define.ts` (shared helpers only: `crudActions`, `scopeResourceOf`, `resourcePath`, `parseInput`,
    `parseListQuery`); `src/storage/{definition,prepare,crud}.ts` (the prepared core); `src/resources/*.ts` (definitions).
- **Registry and HTTP** ([[CORE15]]):
  - `src/registry.ts` (`Registry`, `resourceOperations`, `toolName`);
  - `src/operations.ts` (`createVibaseRegistry`, where new resources and operations are added). Its options, such as
    `definitions` (custom objects, [[CORE315]] D23), must reach **every** builder: the app's, the rail's, the
    declared-scopes and cold registries in `server-d1/src/compose.ts`, the bootstraps and `desiredScopes` (find them with
    `git grep -n "createVibaseRegistry(" packages ':!*.test.ts'`); a missing one fails only on its own path. Proposable
    definitions register before the queue's operations, or `action_requests.create` does not list them;
  - the option `extend` ([[CORE559]]) builds the four extensible built-ins once (`createBuiltIns`,
    `src/resources/built-ins.ts`); the module constants (`contacts`, `deals`, ...) are the no-extend set. Hand-written
    paths take the composed definition as a trailing optional parameter that defaults to the constant, so a caller that
    forgets it compiles and silently serves core fields only. Paths that run outside a registry (the capture pipeline
    from the Gmail sync Workflow and webhooks, form ingress) get the set through their context from `composeD1Worker`;
    each such path has a test that turns red when the set is withheld. Grep the constant's importers *and* the callers
    of the functions that take it (`recordMessages`), not only the registry;
  - `src/rest/{app,errors,openapi}.ts` (`createApp`, `renderError`);
  - `src/auth/{types,api-keys,middleware}.ts`;
  - `src/bootstrap.ts` (`bootstrapOperation`, `bootstrap(storage, opts, env?)`: one internal unit, no events). The
    unit has no `api_keys` step on any engine ([[CORE329]]): the key is minted after the CRM commit through `env.keyStore` (the control
    `ApiKeyStorePort.create`, with its `api_key.created` audit row), and a `bootstrap` without a key store refuses before the
    unit runs (`bootstrapWorkspace` likewise when it makes an agent). A control failure after the CRM commit fails the run naming the agent and `api_keys.create` as
    the recovery; there is no resume path ([[CORE356]] P1/P2).
- **Postgres composition** (`@vibase/server-postgres`, enterprise, [[CORE36]] D22, since [[CORE44]]): every entry point
  that picks the Postgres runtime lives here, importing the app from the `@vibase/api` barrel.
  `packages/api` production code imports none of `pg`, `@vibase/db`, `@vibase/storage-postgres` or
  `@vibase/server-postgres` (AGENTS.md invariant 10):
  - `src/dev-server.ts` (`pnpm -C packages/server-postgres dev`; `AUTH_PROVIDER` empty runs agent-only);
  - `scripts/bootstrap.ts` (`pnpm -C packages/server-postgres bootstrap -- --org … --email … --agent …`);
  - `scripts/smoke-auth.ts`, `scripts/smoke-admin.ts` (below).
  The golden generator is not here: it is open code, `packages/api/scripts/golden.ts` (`pnpm -C packages/api
  golden:generate|check`, on D1, [[CORE72]]).
- **D1 composition** (`@vibase/server-d1`, open, [[CORE38]]): the self-hosted module Worker on one D1 binding `DB`.
  Its boundary rules (`server-d1/src`, `server-d1/scripts`) forbid every enterprise import with no allow-list.
  - `src/compose.ts` (`composeD1Worker(env, deps?)`, Node-testable): the organisation comes from the **deployment
    marker** (`readDeployment`), never from Worker vars. Only success is cached per isolate: an absent marker answers
    `503 not_initialised` and is re-read on the next request, so a bootstrap takes effect without a restart. A bad auth
    or CORS configuration fails closed (`500 internal` on every non-health route) and logs one line naming the variable,
    never its value. `GET /health` is outside the registry and reads the marker live. A missing `deployment`
    table counts as an absent marker.
  - **Migration gate** ([[CORE61]]): `fetch` runs in this order: `/health` → the two discovery documents ([[CORE84]]: `discoveryResponse`, answered unless `configError`, which is `500` there too) → the `behind` gate
    (`503 migrations_pending`; the two OpenAPI documents, `GET /api/v1/openapi.json` and `GET /meta/v1/openapi.json`, are exempt; the root `/openapi.json` no longer exists and answers like any unknown path: `503` while uninitialised or behind, `404` otherwise, [[API32]] D5) → the auth-config `500` → the marker. The state comes from
    `readMigrationState` (`@vibase/storage-d1`) against `MIGRATIONS`. It is cached per isolate once
    `current`/`ahead`, re-read at most every 5 s (`deps.nowMs`, not `deps.clock`) while `behind`/`unknown`, and
    never cached after a thrown read. `/health.migrations` reports it. The tracker read is one more query on a
    cold isolate.
  - `src/init-deployment.ts` (`initDeploymentOperation`: marker insert `ON CONFLICT DO NOTHING` plus `assertStep`, no
    events) and `src/bootstrap-d1.ts` (`bootstrapD1`: marker unit, then [[CORE41]]'s `bootstrap`; resumable).
  - `scripts/bootstrap.ts` (`pnpm -C packages/server-d1 bootstrap -- …`): local only. `getPlatformProxy` defaults
    `remoteBindings` to **`true`**, so the CLI always passes `false`; `scripts/bootstrap.test.ts` pins it.
  - `scripts/smoke-worker.ts` (`pnpm -C packages/server-d1 smoke:worker`): esbuild bundle run in workerd through
    Miniflare. `outboundService` is the fake Clerk and fails on any other host, which proves no real network call.
    Two workers that call each other (Vibase and a webhook receiver, `scripts/e2e-webhook-example.ts`, [[API221]]) go
    in one Miniflare (`workers: [...]`), each with an `outboundService` that routes the other's host to
    `mf.getWorker(name).fetch`; forward the request body as text (a stream body needs `duplex: 'half'`). Rebinding a
    secret learned mid-run (the webhook secret) is `mf.setOptions`; persisted D1, R2 and Workflow state survive it.
    Script code imports `miniflare` from its own pinned devDependency (4.x), never wrangler's transitive copy: wrangler
    4.149.0 depends on a Miniflare 5.x alpha with a different constructor. `release:check` ([[OPS210]]) runs the
    *installed* package's `worker/`, `assets/` and migrations in that Miniflare 4; the installed wrangler applies the
    migrations (`d1 migrations apply --local --persist-to <dir>`) and Miniflare reads `<dir>/v3/d1`.
  - The Worker runs with **`nodejs_compat`** for the built-in auth provider only ([[CORE243]] D2: Better Auth imports
    `node:crypto`). Keep Node built-ins out of `@vibase/api` production code anyway (Web Crypto only). `smoke:worker`
    fails on any `node:` import outside `ALLOWED_NODE_MODULES`
    (`packages/server-d1/scripts/node-imports.ts`); widening it is a reviewed decision, not a fix to make the smoke
    pass. The flag lives in `wrangler.jsonc`'s top level and in the release base config (`serverProblems` refuses one
    without it); every Miniflare that runs the real Worker sets `compatibilityFlags: ['nodejs_compat']`. A package
    whose entry imports Node built-ins at top level (`chat@4.43.0`) is a devDependency imported type-only;
    `production-boundary.test.ts` enforces that for `chat` ([[CORE69]] D25).
  - **Load the real Worker into Miniflare with an explicit module list** (`modules: [{ type: 'ESModule', path, contents }]`
    plus `modulesRoot`), not `modules: true` + `scriptPath`: Better Auth's Kysely adapter has an `import(variable)`
    that Miniflare's own module scan refuses (`ERR_MODULE_DYNAMIC_SPEC`), while wrangler and workerd accept it
    ([[CORE243]] D-j; `smoke-worker.ts`, `packages/release/scripts/check.ts`, `@vibase/auth/test`'s `startWorkerd`).
  - **The schema file is a `Text` module, `vibase.schema.json`** ([[CORE315]] D27, [[CORE543]]), imported once
    by `src/schema-file-text.ts` (typed `string`); the repo resolves the checked-in default `src/vibase.schema.json`.
    Wrangler keeps the import's name in a bundled build only with `preserve_file_names: true` (top level of
    `wrangler.jsonc`; otherwise it emits `<sha>-vibase.schema.json` and the release layout check refuses it). Every
    esbuild bundler of the Worker (the `@vibase/auth/test` harness, `smoke:worker`, the `e2e-*` scripts) loads it with
    `scripts/schema-file-text-plugin.ts`, or esbuild parses it as JSON and the Worker answers `503 schema_invalid`;
    a new bundler of `worker.ts` needs the plugin too. Deploys never touch the package directory: the generated config
    stages `worker.js` and the module in its temp directory with the `Text` rule.
  - **`CONTROL_DB` stays out of operations** ([[CORE259]] D5). Better Auth is composed on `CONTROL_DB` only, through
    `controlAuthDatabase` in `packages/storage-d1/src/control-store.ts`; `ControlDb` is opaque (not a `D1Like`), so
    `d1Binding(control)` does not typecheck. Only `server-d1/src/compose.ts`, `server-d1/src/bootstrap-d1.ts`,
    `server-d1/scripts/*` and the control store may name it (`packages/server-d1/src/control-boundary.test.ts`); a new
    reader is a spec decision. So every new control-store method goes in `control-store.ts` itself, never a sibling
    module, whatever it writes (a separate `oauth-client-store.ts` cost [[CORE623]] a move, 623.27). The boundary test greps text, comments included: a comment in `@vibase/api` that says
    `control-store` fails it ([[CORE288]]), and so does an error message naming the binding (say "control-plane
    database", [[CORE261]]). A control **read** takes a port the same way (`AuditPort` over `listControlAudit`,
    `packages/api/src/audit/port.ts`; `createApp({ audit })`; `ApiKeyControlPort` for API-key authentication, [[CORE350]]), and without one answers `501 provider_not_configured`
    after the scope check. An operation that must reach the control plane after its CRM unit takes a
    narrow port composition hands in (`InvitationsPort`, `MembersPort`) in a decorated `after` stage. In **every** auth
    mode ([[CORE326]], reversing the earlier `better-auth`-only rule) the Worker fails closed without the binding (`500`,
    log names `CONTROL_DB`), refuses an untracked or behind control database (`503 migrations_pending`) and an unpaired
    control marker (`500`, log `control database not paired`); `/health` stays CRM only. The control store (and so
    `audit.list`) exists on every D1 composition; only Better Auth's own ports (invitations, membership writes, reset
    link) stay `501 provider_not_configured` on `clerk`/unset. The cron ticks read `CONTROL_DB` only for the
    `better-auth` sweep (until #327). The gate reads the CRM `deployment` row once per isolate, so every cold-request
    query count in `measured-limits.test.ts` and `gmail-send.test.ts` rose by one ([[CORE326]] D8).
  - **Moving a CRM-backed program onto the control store** ([[CORE327]], `control-store.ts` webhook section). The
    control store never reads the CRM database and the two share no join (D8), so each CRM join in today's statement
    becomes a by-value parameter (`eligibleAgentIds`, `cursorEventId`) or a two-step read (the store returns ids,
    the caller reads CRM facts for them and treats a missing CRM row as "not live"); never copy CRM rows into control
    tables. Put the new methods in `control-store.ts` itself: a new file naming `ControlDb` needs a
    `control-boundary.test.ts` allow-list entry, a spec decision. Validation, sealing and scope checks stay in
    `@vibase/api`; the store takes ids, `now` and sealed values (as the invitation writes do). An owner-scoped write
    folds `ownerAgentId` into its WHERE and, when it changes nothing, splits `not_found` from `drifted` with one
    follow-up get. A guard that refuses a change must refuse its `control_audit` row too: guard the audit insert on the
    row's resulting state (`updated_at = now`). When a cursor-advancing batch also inserts rows, guard the inserts on
    the expected cursor as well, so a stale page writes nothing.
  - **Better Auth tokens on the API** ([[CORE243]] D8 as pinned by [[CORE244]]; `packages/api/src/auth/better-auth.ts`):
    the adapter's `roleSource` is `'membership'` (role read live from `memberships` per request, in the principal
    lookup's read-only unit; Clerk stays `'claim'`). Kinds: header `typ: at+jwt` (+ `client_id`) = OAuth access token;
    claim `vibase_token: "session"` (from `jwt.definePayload` in `@vibase/auth`, no `client_id`/`azp`) = session JWT;
    anything else (an OIDC ID token) is `401`. Better Auth 1.7.22 facts that bit: the `jwt` plugin's default `iss`/`aud`
    are the bare origin (set `issuer` = `<PUBLIC_BASE_URL>/auth`, `audience` = `PUBLIC_BASE_URL`); the provider refuses
    any scope it was not configured with, so the registry's declared scopes are passed in (`vaultScopes`); an access
    token is a JWT only when the client sends `resource=<PUBLIC_BASE_URL>`, otherwise it is opaque and refused. Key,
    profile, client-name and **client** reads go through the control store (`readAuthJwks`, `readAuthProfile`,
    `readOAuthClientName`, and `readOAuthClientBound` for [[CORE639]] D5: first-party or not, and the stored scope list, `null` =
    follows the first-party ceiling; composition passes it as the adapter's `readClient`, the authenticator caches it 60 s by
    client id on `env.now`, and a token whose client is gone is `401`). On the built-in provider a **first-party client's
    token is the person** (a user principal, `clientId` set, scopes = role met with the client's live list or the grantable
    ceiling; the token's own `scope` is no bound, [[CORE639]] D2, D3), every other non-CLI client stays a delegated agent,
    and an adapter without `fetchOAuthClient` keeps the old rule. A delegated agent carries `Principal.delegated: true`
    (the credential is a person's): a route that must refuse a person through an OAuth client (`session_required`)
    differently from an agent in its own right (`user_required`) reads `delegated` and `clientId`, not `kind` alone
    ([[CHN748]] 748.14, `connections/settings-endpoint.ts`). Its two writers, `revokeSubjectCredentials` ([[CORE288]]) and the repair sweep
    `runAuthSweep` ([[CORE289]]), are the only code outside the provider that names `auth_*` tables. "Only the control
    store" means the file `packages/storage-d1/src/control-store.ts`: `packages/server-d1/src/auth-machinery.test.ts`
    greps every non-test source for the table names, so a pure helper module in `storage-d1` that holds the SQL fails
    it. Keep shared pure logic table-free (parsers, classifiers) and the statements in the control store, exporting them
    from there when a script needs them ([[CORE289]]'s gate-fix round).
  - **Better Auth clients, DCR and discovery** ([[CORE243]] D10–D12 as built by [[CORE283]]; `packages/auth/src/auth.ts`,
    `packages/server-d1/src/compose.ts`). Resources are `PUBLIC_BASE_URL` and `PUBLIC_BASE_URL/mcp`; the adapter's
    `audience` is that list. Discovery's issuer, `resource` and protected-resource fields come from `PUBLIC_BASE_URL`,
    never the request host. `createAuthHandler` itself answers `/.well-known/oauth-authorization-server/auth` (path
    insertion); the Worker routes that path to it through the same gates as `/auth/*`, `better-auth` only. Better Auth
    1.7.22 facts that bit: DCR's default `application_type` is `web`, which refuses native clients' loopback redirects
    (set `clientRegistrationDefaultApplicationType: 'infer'`), and authorize reads `application_type` for that
    transport check and for loopback port matching, so a first-party client with an `http:` loopback redirect is
    stored `native` and the value is recomputed whenever `redirect_uris` change ([[CORE623]] D4, 623.40); an absent `token_endpoint_auth_method` means
    confidential, so public-only is a `before` hook on `/oauth2/register`; resource rows are written insert-only and
    a client's resource link has an FK to them, so a seed creates the resource rows first and keeps `allowedScopes`
    off them (a list there goes stale); a refresh can never widen the resource of the grant; the rate limiter with no
    `cf-connecting-ip` puts every caller in one shared `no-trusted-ip` bucket per path. Seed first-party rows through
    the library's adapter (`auth.$context.adapter`, `seedFirstPartyClient`), not SQL, and update only when the stored
    shape differs, so a converged re-run leaves `updated_at` alone.
  - **Better Auth hook points** ([[CORE287]], `packages/auth/src/auth.ts`; 1.7.22). `hooks.before` on a path runs
    before the password hash and before the library's own existing-email `422 USER_ALREADY_EXISTS`, so a gate that must
    not be an account-existence oracle sits there. `databaseHooks.user.create.before` is the one point EVERY account
    creation passes (its `ctx.body` is the request body): put the backstop there. `databaseHooks.session.create.before`
    runs on sign-up and every sign-in before the cookie: throwing an `APIError` answers that status with no
    `set-cookie`, so side effects that must succeed before a session (acceptance, repair) go there. The sign-up body
    schema passes unknown fields through (`invitation_token`); the **sign-in** body schema (`/sign-in/email`) is a
    stripping `z.object` (the hook sees only `{email,password,rememberMe}`), so a value a sign-in must carry goes in a
    request header (`vibase-invitation`, read from `ctx.headers`), proven by a test that probes the body ([[CORE302]]
    D1). A row Better Auth writes (`auth_users`, sessions) is stamped with the real clock, never Vibase's injected
    one: a test that fakes Vibase's clock must place its fixtures relative to the real account time. The auth package reaches Vibase only through a port
    the composition hands in (`InvitationAdmission`), never a database handle ([[CORE259]] D5).
  - **Better Auth in-process calls and captured tokens** ([[CORE288]], `packages/auth/src/auth.ts`; 1.7.22).
    `hooks.before` runs for in-process `auth.api.*` calls too (`dist/api/to-auth-endpoints.mjs`), and an in-process
    call has `ctx.request === undefined`: that is how a gate refuses a public route (`/request-password-reset`,
    `/forget-password`, `400 RESET_PASSWORD_DISABLED`) yet lets the server drive the same endpoint. Gate on both "no
    request" and a server-registered waiter, so neither alone opens it. To take a secret the library would mail
    (`sendResetPassword`'s `token`), register a per-address waiter before the call, resolve it in the callback, remove
    it in `finally`, serialise calls per address, and read the row's expiry back through the library's adapter; never
    take the library's `url`. One Better Auth instance serves both `/auth` and the in-process call (`createAuth`).
    Device-grant access tokens are stateless JWTs with no stored row: revocation cannot kill one, so a removed member's
    token stays denied only by the per-request membership read until it expires; what revocation can cut is sessions,
    refresh tokens and unredeemed device codes (an approved device code still mints a token).
  - **Invariants over a set of rows** (the last owner, [[CORE288]] D14 (c)): a plan-time read only picks the refusal
    (`409 last_owner`); the guard itself is a correlated predicate ANDed into the UPDATE (`... and exists (another live
    owner)`), so a lost race writes 0 rows, which is drift, and `replanOnDrift` re-reads and answers the plan-time
    refusal. A prior read alone lets two owners remove each other.
  - **Better Auth social sign-in** ([[CORE294]], `packages/auth/src/auth.ts`; 1.7.22). A value the server must carry
    across the provider redirect goes into the OAuth state's server context (`addOAuthServerContext` in a
    `hooks.before` on `/sign-in/social`) and is read back **only** from `getOAuthState().serverContext`: top-level
    state keys are the client's `additionalData`, attacker-chosen. `getOAuthState()` is readable inside
    `databaseHooks.user.create.before` on the callback (workerd included) and is `null` on every non-callback creation,
    which is how the backstop tells the two paths apart. An `APIError` with a `code` thrown there reaches
    `errorCallbackURL` as `?error=<code>`. Account linking by default also demands the *local* user's email be
    verified, which no password account here is (no verification mail): `requireLocalEmailVerified: false` with
    `trustedProviders: []` keeps the provider's `email_verified` as the only proof ([[UI246]] D8). Google's default
    scopes come out `email profile openid`; `disableDefaultScope` plus an explicit `scope` list gives a stated order.
    Its redirect flow calls only `https://oauth2.googleapis.com/token` and decodes the ID token unverified (JWKS only
    for the `idToken` body path), so a fake Google is one token endpoint minting an unsigned ID token.
  - **Commits across the CRM and control databases** ([[CORE259]] D9, [[CORE287]]): with "CRM program commits, then
    the control batch", repair must handle each partial state separately: neither half written (re-run both), and
    the CRM half written without the control half (finish the control batch only). A short-circuit on "already
    linked" silently drops the second case; CORE287's review had to add it.
  - **workerd streams** ([[CORE69]]): R2's `put` refuses a `ReadableStream` of unknown length (`TypeError`), so pipe a
    known-size stream through `FixedLengthStream(size)` and send an unknown-size one through `ObjectStore.putStream`
    (buffer to 5 MiB, else multipart). `crypto.DigestStream` and `FixedLengthStream` reach `@vibase/api` only as
    injected `StreamPrimitives` (`workerdStreams()`; Node versions in `@vibase/api/test`). Node fakes accept any
    stream, so only the smoke proves this path. A smoke-only entry (`scripts/smoke-pipeline-entry.ts`) may export
    only its handler; constants it shares with the smoke go in a sibling module.
  - **Provider bodies as JSON with one base64url member** (Gmail's `raw` and attachment `data`, [[CHN5]] D25): pipe the
    response body through `base64UrlMemberDecoder(member)` (`src/channels/gmail/decoder.ts`, a `TransformStream` that
    matches the member at JSON depth 1 only and errors on anything not base64url); never `res.json()` a body that
    can be megabytes. A client returning such a body returns `res.body` unread; its test asserts the stream was not
    consumed. `putStream` cancels its source (best effort) when `put` or `uploadPart` rejects (#121).
  - **Importing types from a transitive package** (`hast` through `hast-util-to-mdast`): pnpm's strict resolution
    hides it, so add its `@types/*` as an exact devDependency and add it to the Dependabot `chat` group with the
    runtime packages it versions with ([[CHN5]] cycle 1).
  - Test D1s come from `src/test/kit.ts` (a fresh in-memory D1 per test), so no clearing helper is needed.
  - **Per-request D1 budget** ([[CORE47]]). Workers Free allows 50 D1 queries per invocation (a `batch()` is one)
    and 50 subrequests, D1 queries and outbound fetches together. A prepared unit costs one read batch plus one
    write batch, so most requests send 2–4 queries. `src/measured-limits.test.ts` meters each scenario through
    `meterD1` (kit) and pins its exact query count in `EXPECTED_QUERIES`: a new round trip turns it red, and you
    re-pin it in the same change. A loop of units grows with its input. The directory snapshot runs one unit per
    first-seen member, 2k+3 queries and 3k+5 subrequests, so more than about 15 new members exceeds Free
    (follow-up #51). Prefer one set unit over a unit per row, and add a scenario when an operation's
    cost grows with its input.
    AGT165's fake-transport tick (100 expiries and 5 executions) costs 24 D1 queries, not the full cost
    of a real sender; keep that pin. A real transport is measured in the real Worker
    (`packages/server-d1/src/gmail-send.test.ts`) counting D1 plus every fetch, R2 call and Workflow start,
    and its production due cap is set from the **terminal** path: on the last attempt or deadline the rail
    dispatches and reconciles in one invocation (double refresh, send, metadata, search). Gmail measured
    65 calls at three sends, so production cron runs `dueLimit: 2` (worst case 27 D1 + 18 external = 45)
    while the generic default stays five (`knowledge/specs/008-AGT166-gmail-send/RETRO.md`).
  - **The cron tick's shared budget** ([[API7]] D24, API220). The per-minute invocation carries one
    `TickBudget` (`CRON_TICK_BUDGET`, default 50) built in `packages/server-d1/src/compose.ts`
    `railScheduled`: the phases get a counting D1 (`countD1`), a counting fetch (`countFetch`) and counting
    R2/Workflow bindings (`countCalls`), and only *ask* `remaining()` before a unit with a pinned cost. Count
    **every external call kind** the tick can make (fetch, R2 operations, Workflow `create`s), not only the
    ones your new phase makes: the first cut counted fetch alone, and the Gmail rail plus a webhook backlog
    measured 36 queries + 15 external = 51. A new phase in the tick, or a new binding call in an existing one,
    must go through these wrappers, and the proof is a test of the **composed** worst case (rail with a real
    transport plus every later phase saturated, as `gmail-send.test.ts`'s `API220 D24` test does), never each
    phase alone (`knowledge/specs/007-API220-webhook-delivery/RETRO.md`).
    **`CONTROL_DB` reads count too.** The tick's counting wrappers cover the CRM binding and the external calls,
    not the control handle, so a loader the tick calls that reads the control database (the Gmail settings loader on
    `connector_settings`) spends from the budget explicitly (`budget.spend(1)` per database-sourced `resolve()`, a cache
    hit included, since the caller cannot tell them apart). An uncounted read cost [[CHN747]] a review round (747.19).
    A port the tick builds over the control database takes the tick's **counted** `CONTROL_DB` (`countD1`) instead, as
    the send transport's credential store does; with no control database the port is unavailable, never absent, so
    the execution stays queued ([[CORE762]] 762.12). The measured tests meter `CONTROL_DB` beside `DB` and pin the
    two-database total, so a query that moves between the bindings neither drops out of the budget nor moves the
    total (762.15).
    The per-minute tick is ONE invocation for the rail and webhook dispatch (and the [[API220]] sender). Its D1
    budget is shared: size new cron work against the rail's 45 worst case, not alone. Dispatch costs at least one
    read per eligible subscription per tick, and up to 11 with a backlog
    (`knowledge/specs/007-API219-webhook-dispatch/RETRO.md`).
  - `pnpm -C packages/server-d1 open:check` copies the open packages into a temp workspace and installs,
    typechecks production code, tests and smoke-runs them there. A new directory under `packages/` must be
    classified in `scripts/open-check.ts` (`OPEN_PACKAGES`/`ENTERPRISE_PACKAGES`), or the check fails.
  - `README.md` is the self-hoster's document (quickstart, profile, measured limits, golden rule). Update it
    when a refusal, the cap or a measured number changes.
- **Human auth** ([[CORE3]] cycle 1):
  - `src/auth/adapter.ts` (`AuthAdapter`, `createAuthAdapter(env)`, `parseOriginList`), `src/auth/clerk.ts`;
  - `src/auth/first-sight.ts` (`lookupUserOperation`, `firstSightOperation`, `firstSightRecheckOperation`, and the
    wrappers `lookupUser(storage, …)`, `provisionUser(storage, adapter, subject, env)`), `src/auth/organization.ts`
    (`resolveActiveOrganization`), `src/auth/roles.ts` (`SCOPE_POLICY`, `scopesForRole`, `grantableScopes`),
    `src/auth/user-authenticator.ts` (`createUserAuthenticator`); `AuthFailure` lives in `src/auth/adapter.ts`;
  - `src/account/` (`me.get` only, a prepared account operation `meOperation(env)`; organisations and memberships
    come from Clerk, [[CORE29]]);
  - **D1 workspace sign-in** ([[CORE64]] cycle 1). `createApp({ workspace: { adapter? } })` is exclusive with
    `authAdapter`/`userAuthenticator`. `@vibase/server-d1` sets it for every composition, `AUTH_PROVIDER` unset
    included. It uses `createWorkspaceAuthAdapter` (never reads `CLERK_WEBHOOK_SECRET`) and
    `src/auth/workspace-authenticator.ts`. The role is read on every request from the claim `AUTH_ROLE_CLAIM`
    (default `vibase_role`) and mapped through `SCOPE_POLICY`. Vibase never reads or writes `memberships`
    for it. A missing, unknown or non-string role throws `403 organization_forbidden` before first
    sight, so a refused token writes nothing. `/inbound/clerk` is not mounted. `me.get` answers agents (the
    op flag `agents: true`), and memberships are synthesised from the role. `CLERK_AUTHORIZED_PARTIES` is
    optional on D1, because session tokens minted through Clerk's Backend API carry no `azp`. An `azp` that is
    present must still be listed. Bootstrap uses `src/bootstrap-workspace.ts` (no human, attributed to `system`).
  - **A check that depends on the auth provider is a required, named mode, never an optional dependency**
    ([[CORE572]] P2). The Gmail callback's browser-session check takes `gmail.session: CallbackSession`
    (`{ mode: 'better-auth', read }` or `{ mode: 'state-only' }`), required by the type, and `createApp` also throws
    when a Gmail surface omits it, so a composition (or a JS caller) that forgets the reader fails to build instead of
    falling open. The composition picks the mode from `AUTH_PROVIDER` in `compose.ts`; prove it through the composed
    Worker with an absence mutation (pass `state-only` for Better Auth: the cookie-less case must turn red,
    `packages/server-d1/src/compose-connect-session.test.ts`). A route outside `/auth` reads a Better Auth session only
    through `AuthService.sessionSubject(headers)` (Better Auth's own `getSession`: cookie name, `__Secure-` prefix,
    signature, expiry), never a hand-parsed cookie; a lookup that throws is retryable (`temporarily_unavailable`), never
    "no session". Its premise, the session cookie riding a cross-site top-level redirect, holds only while the cookie
    is `SameSite=Lax`: the Set-Cookie pin in that test turns red on `strict`.
  - **D1 agent principals** ([[CORE77]], migration `0007`). The workspace adapter returns `kind: 'session' | 'oauth'`;
    an OAuth token is marked by RFC 9068's `typ: at+jwt` header **or** a `client_id` claim (required), verified with
    the session key, no `aud`/`azp` check. Clerk's own scopes are dropped, the rest go through
    `fromProviderScope` (identity). Resolution lives in `src/auth/workspace-authenticator.ts` +
    `src/auth/agent-principals.ts`: one read-only lookup unit (user row, account agent by `auth_subject`, delegated
    agent by (client, human)); `AUTH_CLI_CLIENT_ID` acts as the human (role ∩ token); any other client is a
    delegated agent (token ∩ stored cap ∩ role ∩ grantable); role `agent` is an agent account (grants ∩ token for
    OAuth, grants for a session token). Kinds never convert (`403 organization_forbidden`); a disabled agent is
    `401`. First sight inserts `ON CONFLICT DO NOTHING`, gates the event on the insert, then asserts the stored id
    (the race loser re-looks up once, else `409`). The profile (`fetchProfile`, with `role`) is cached per isolate
    for 60 s by `env.now`; a `404` is cached as a refusal, any other failure is `500` and uncached. The client
    name comes from `GET /v1/oauth_applications?name_query=<client_id>` (Clerk documents that `name_query` also
    matches an exact `client_id`), falling back to the id. A scope term that is vacuous under `SCOPE_POLICY`
    (the role term) is tested with an injected `policy` option.
  - **Clerk OAuth facts seen live** ([[CORE77]] E2E): Clerk grants custom scopes that are "Not advertised" and
    absent from `scopes_supported`, so the issuer metadata is not the list of grantable scopes (Vibase
    publishes its own, [[CORE84]]). The DCR `registration_endpoint` is in `/.well-known/oauth-authorization-server`,
    not in `openid-configuration`.
  - **OAuth discovery** ([[CORE84]], `src/discovery.ts`): `GET`/`HEAD` of `/.well-known/vibase` (D21) and
    `/.well-known/oauth-protected-resource` (D22; `404` with no provider), exact paths, `Cache-Control: public,
    max-age=60`, `Access-Control-Allow-Origin: *`, URLs on the request's origin. A public document mounted before
    the gates must check `configError` itself: the config check sits after the migration gate, so moving a path
    earlier silently skips it. The `401` challenge (`WWW-Authenticate: Bearer resource_metadata="…"`, no `error=`)
    is one outer middleware in `createApp` that reads `c.res.status` after `next()` (so `onError`'s rendering is
    covered), active only with `workspace.adapter`; per-path setting missed paths in the absence mutation. Shared
    CORS exposes `WWW-Authenticate` (not safelisted). The goldens come from `d1GoldenBackend`'s `createApp`, which has
    no `workspace.adapter`, so workspace-adapter auth behaviour (the challenge, discovery) is pinned in `server-d1`
    tests, not goldens. A browser
    preflight (`OPTIONS`) on the documents falls through to the shared CORS policy (no `*`): the MCP adapter spec
    revisits it.
    The Organizations authenticator stays for `@vibase/server-postgres` and the engine-harness suites;
  - `packages/server-postgres/scripts/smoke-auth.ts` (`SMOKE_EXPECT_DATABASE=<db> pnpm -C packages/server-postgres smoke:auth`: local key pair, fake
    Clerk API, real app; it also runs the identity-model flow). It refuses to run unless `current_database()`
    equals `SMOKE_EXPECT_DATABASE`, because an exported `DATABASE_URL` overrides `--env-file` ([[CORE36]]).
- **Administration** ([[CORE3]] cycle 2, [[CORE27]]):
  - prepared definitions `src/resources/{memberships,agents,api-keys}.ts` since [[CORE40]] (`memberships` is
    read-only, written only by the directory sync; `agents` normalises scopes with `normalizeAgentScopes` in
    `prepare`, and its create is the concrete `createAgentOperation`; `api_keys.ts` is the record and the list grammar of the key operations, not a registered resource since [[CORE351]]; since [[CORE329]] it is a `defineGrammarResource` (`src/storage/definition.ts`): a list grammar for a table outside the CRM `Database` type (a control-plane table), carrying its own `columnKinds`, read through `columnKindsOf`. Use it, not a CRM table type, when a control operation needs the generic list grammar);
  - `src/admin/` (`users.list`, `users.get`: `adminOperations()`, prepared since [[CORE40]]; `api_keys.create|revoke|list|get` are control operations on an `ApiKeyStorePort` since [[CORE351]], `apiKeyOperations()` in `api-keys.ts`, one control batch with its `control_audit` row and no CRM write or event; `createApp({ apiKeys: { port, store } })`; no store: `501 provider_not_configured`);
  - `src/directory/` ([[CORE29]], on storage since [[CORE41]]): `repairMembership` (the token claim repairs one
    user's membership; `repairOperation`), `reconcileOrganization` (fetch-and-reconcile one Clerk organisation;
    `reconcilePlanOperation` then `reconcileOperation`, one unit with a constant statement count), `refreshUser`
    (`refreshUserOperation`, outcomes `updated | unchanged | unknown | conflict | unsupported`),
    `system-principal.ts` (`systemPrincipalRead`, `systemPrincipalSteps`: created lazily inside a unit that writes an
    event) and `clerkWebhookHandler(adapter, { clock?, newId? })`, mounted as `POST /inbound/clerk` by `createApp`
    only when an `authAdapter` is given. It is the first plain route: no auth middleware (the Svix signature is
    its credential), not in OpenAPI, `c.var.storage` only. Directory events are attributed to the system principal;
  - admin-kit (`src/test/admin-kit.ts`): `call(path, sub, { org })` mints the organisation claim from the copy
    (`claim` overrides, `header` sends `x-organization-id`), `webhook(payload)` posts a signed delivery,
    `seedOrg` links the organisation and mirrors it in the fake Clerk (`k.clerk.organizations`, `.members`);
  - `packages/server-postgres/scripts/smoke-admin.ts` (`SMOKE_EXPECT_DATABASE=<db> pnpm -C packages/server-postgres smoke:admin`, same scaffolding
    as `smoke-auth.ts`, with the same `SMOKE_EXPECT_DATABASE` guard since [[CORE40]]).
- **Test helpers** in `src/test/`:
  - `tenant.ts` (`seedTenant`: a Postgres organisation with an owner and an agent);
  - `storage.ts` (`pgStorage(db)`, `coldStorage()`: a binding whose `execute` throws, for apps that must run no
    unit; `probeUnit(value)`: a statement-free read unit for probe operations in routing and auth suites);
  - `keys.ts` (`seedApiKey`: a direct insert under `withServiceRole`, not the production path);
  - `auth-kit.ts` (`openAuthKit(engine)`, [[CORE41]]): the real authenticator and webhook over the fake Clerk on
    either engine's binding, a spy that records every unit (`ran`: name, identity, stats) and `armOn(name, hook)`
    for D1 drift in one named unit;
  - `user-auth.ts` (`mintTestUserToken`, `fakeUserAuthenticator`: a stand-in for the contract suite);
  - `clerk.ts` (`testIssuer`, `mintClerkToken`, `fakeClerkFetch`, `testClerkAdapter`: real verification
    with a locally generated RS256 key pair; no test calls Clerk);
  - `admin-kit.ts` (`useAdminKit()`: per-file setup for suites that need **real** roles: a real
    authenticator over the fake Clerk issuer, `call(path, sub, init)` per Clerk subject, `keyCall` per API
    key, `profile`, `seedOrg` (owner `o` and member `m`), `seedKeyedAgent`, `userId`, and `events()` in
    write order). Use it for any test that checks who may do what, instead of `fakeUserAuthenticator`;
  - `contract.ts` (`runContractSuite`);
  - `fixtures.ts`.
- **Not yet built:**
  - the Worker entry ([[OPS4]]).

## The registry and the REST adapter ([[CORE15]])

- **An operation** is `{ kind: 'tenant' | 'account' | 'control', name, summary, method, path, request?, validation?,
  response, prepare }`. `scope` is required on tenant operations; account operations take none and are
  for users only (`403 user_required`). An account operation is `prepare(env: AccountEnv, input)` returning a
  **read-only** prepared operation, run with the `account` storage identity ([[CORE41]] P12). One that must write
  becomes an internal unit with an explicit organisation instead.
  - **A `control` operation** ([[CORE245]], [[CORE243]] D14; `ControlOperation` in `src/registry.ts`) acts on the
    control plane, not the CRM: scope-checked like a tenant operation (its scopes count in `declaredScopes`), it runs
    `run(env, input)` against a narrow port its factory closes over (`InvitationsPort` in `src/invitations/port.ts`,
    implemented by composition over the control store), with no storage unit, no proposal and no CRM event. Where
    composition hands in no port (`clerk`, unset) it answers `501 provider_not_configured`; it stays registered on every
    provider, so there is one registry and one golden. Reuse this kind for the next control-plane resource
    (`audit.list`, [[CORE261]]) rather than adding another.
    Turning tenant operations into control operations ([[CORE337]], webhooks, `WebhooksPort` in
    `src/webhooks/port.ts`) changes more than the store: no `x-vibase-proposal` is emitted, `d1Only` goes (a
    composition without the port answers `501 provider_not_configured`, not `not_implemented`), and a list leaves the
    tenant hand-written lists (the exemption lists in `storage/filter-costs.ts`, `sort-costs.ts` and their contract
    tests shrink). Declare the port's record types in `@vibase/api` itself; never re-export the store's types from
    `@vibase/storage-d1` (the [[CORE337]] review finding). CRM facts the control write needs (an agent's scopes, the
    newest event id) are read before the control call through `ControlEnv.read(program)`, which refuses a mutating
    program; it is the only CRM access a control operation has.
    A control write that reads the row first and then calls a store method which re-reads it has two reads, so
    a racer can land between them: when the store's answer contradicts the operation's own read (the store says
    `already_revoked` but the read saw the key live), treat it as drift and plan again, never answer from the
    stale read ([[CORE351]] review: a racing revoke answered `200` with `revoked_at: null`). Prove it with the
    test's port interleave (wrap the port method, run the racer inside it, then call the real one).
  - `name` is dotted and lowercase (`contacts.merge`). It is the OpenAPI `operationId`, and `toolName`
    derives the CLI/MCP name from it (`contacts_merge`, at most 64 characters).
  - `surface` is required, `'api'` (records) or `'meta'` (configuration: agents, API keys, members, users, `me`,
    later the schema), by architecture principle 14's test; no default, so a missing one is a type error ([[API32]] D1).
    Generated CRUD inherits the definition's `surface`.
  - `path` uses OpenAPI form and is **surface-relative** (`/contacts/{id}/merge`); the wire path is
    `fullPath(op)` = `/api/v1` or `/meta/v1` + `path` (`src/surfaces.ts`). The router, both documents, the
    contract suite and the goldens use the full path; the duplicate-route check runs on it, so the same relative
    path may exist on both surfaces.
  - `register` throws at load on a bad name, an empty summary, a duplicate name or route, a 204 with a
    schema (or a non-204 without one), or an undeclared `{param}`.
- **Validation.** With `validation: 'adapter'` (the default), the adapter parses params, query and body
  with `request`; a failure is `400 validation_error`. Use `'handler'` only when the schema is chosen per
  request (generic CRUD, [[CORE10]]).
  - **Where the body sits in a refusal order.** A `'handler'` operation that refuses on who, existence and ownership
    parses the body after the actor check and before the read: a malformed body is `400` even for an unknown or
    someone else's row, which leaks nothing and matches the generic update. A spec stating an order names the body's
    place (`connections.update`, [[CHN406]] D6, `knowledge/specs/015-CHN409-connections-update/RETRO.md`).
  - The body is read as text and `JSON.parse`d. No `Content-Type` is required, so agents can
    `curl -d`.
  - Don't use `createRoute` validators: they answer with their own error shape and a 415.
  - Plain zod 4 schemas document fine through `registerPath`.
- **Order inside a handler:**
  1. parse the input;
  2. tenant operations: `organization_forbidden` (the principal's flag), then `organization_required`,
     then the one scope check (`403 insufficient_scope`, `requires <scope>`). Account operations ignore
     both organisation flags and see `env.organizationId: null` instead;
  3. `prepare(env, input)`, then `execute` with the operation's storage identity (`tenant` or `account`), errors
     through `mapStorageError`;
  4. respond with `c.json(result, status)`, or an empty 204.
  This order lives in `executeOperation` (`src/rest/app.ts`), which REST and MCP `tools/call` both call
  ([[API106]] D12). A new transport builds an `OperationInput` and calls it; it never re-implements the order.
- **`createApp({ storage: (c) => StorageBinding, registry?, authAdapter? | userAuthenticator? | workspace?, clock?, newId?, randomBytes?, corsOrigins?, version? })`** ([[CORE44]] C1: `storage` is required, there is no `db`).
  - `authAdapter` builds the real authenticator over the registry's declared scopes; `userAuthenticator`
    is for tests and custom setups; `workspace` is the D1 workspace authenticator ([[CORE64]]). Passing more than one throws, so a test can't silently run the fake.
  - `corsOrigins` empty or absent: no CORS middleware and no `Access-Control-*` header.
  - **Origin lists hold patterns** ([[API622]]): `CORS_ALLOWED_ORIGINS` and `AUTH_TRUSTED_ORIGINS` entries may be
    `scheme://*.<host>[:port]` (any depth, never the bare host). Every reader tests membership with
    `originMatches(entries, origin)` (`packages/api/src/origins.ts`; `early.ts` imports `@vibase/api/origins` to stay
    off the index), never `includes`, which silently ignores wildcards, and answers with the request's own `Origin` plus
    `Vary: Origin`. `parseOriginList` refuses `*` unless the caller passes `{ allowWildcard: true }`:
    `CLERK_AUTHORIZED_PARTIES` must not, because Clerk compares `azp` exactly. Better Auth's own matcher is not
    exported; `(await auth.$context).isTrustedOrigin(url)` reaches it, and `packages/auth/src/origin-parity.test.ts`
    runs the shared table through both. A new entry shape the two disagree on is refused by the grammar, never
    special-cased in `originMatches`. `CORS_ALLOWED_ORIGINS` also reaches two `/auth` paths, credential-free (OAuth
    register and token, [[API625]]); the `/auth` CORS order is in `mcp-auth-serving`. A new reader of the list takes
    the composition's parsed `corsOrigins` value (by reference, as `oauth_clients`' origin warning does), never a
    second parse of the env var, and proves it with a composition test handed `[]` ([[CORE628]] P1, M4). An origin
    taken from a URI is `new URL(uri).origin`, never a string slice: `originMatches` is case-sensitive and `URL`
    lower-cases scheme and host ([[CORE628]]).
  - The storage resolver runs once per request, in `app.use('*')` before auth, and never at construction. Auth,
    the operation and the webhook reuse that binding (`c.var.storage`).
  - Auth is mounted on each registry route, never on `*`. A plain route the caller adds to the returned
    app (`/health`, a webhook receiver) gets `c.var.storage`, no auth, and no OpenAPI entry.
  - **`d1Only`** on a resource definition or a hand-written operation ([[CHN140]], [[CHN5]] D63): `executeOperation`
    answers `501 not_implemented` on a non-D1 binding after the scope checks, before any unit. Use it for any table
    the Postgres adapter does not have, instead of a check in each handler; test it with `coldStorage()`. A proposable
    write cannot be `d1Only` (`Registry.register` refuses it): a proposable D1-only resource marks only list and get,
    and its writes are D1-only by their table ([[CORE315]] 315.43). Which registry runs what: an approved inline proposal
    executes on the **app's** registry; the rail's registry is what the cron tick reads (webhook dispatch's event types,
    agents' scopes), so prove that a resource reaches the rail through the tick, not through a proposal ([[CORE315]] 315.48).
  - **`humanOnly: '<reason>'`** on a resource definition ([[CHN410]] 410.7, 410.13; `requireHuman` in `src/registry.ts`):
    every generated write (create, update, delete) refuses a non-user actor with `403 user_required` first in `prepare`,
    after the scope check and before body validation or any read, whatever scopes the agent holds. Use it instead of an
    override per operation; the contract suite then enforces it. **`descriptions: { list?, get?, create?, update?,
    delete? }`** copies a description (a CLI-shaped example) onto the generated operation without hand-writing it.
  - **`after`** on a `TenantOperation` ([[CHN141]], [[CHN5]] D77): runs once the unit has committed, with its value,
    and returns the response (REST and MCP alike). Put any side effect outside the database there (creating a Workflow
    instance, a queue send), never inside the unit, so a rolled-back unit has no effect outside it. Its failure must
    leave the committed state meaningful and answer a stable code (`503 sync_unavailable` keeps the request for the
    cron); test both the success and the failure path, and that a failed unit never reaches `after`.
  - **`Registry.decorate(name, change)`** ([[CHN155]]) adds a hand-written stage (extra reads, an `after`) to a generated
    operation without forking it; name, method and path must not move. The decorated `decode` replaces the value `after`
    receives, so `after` must return the response itself (a delete's `undefined` → `204`): never let a decorator's internal
    value (a ciphertext read for the side effect) reach the response. Install it only when its side effect is configured.
  - **Generated delete `after` statements are not gated on D1** (#163): a prepared resource's `def.after` statements run
    even when the soft-delete drifts (the D1 runtime ignores `expect: 'affected'`), so a `409` can still have removed the
    machinery rows. Until #163 lands, never put a statement there whose loss leaves a live row broken without a test of
    the drift case.
  - **A plain route that verifies a remote-signed token** (`POST /inbound/gmail`, [[CHN5]] D87) does every local check
    first (bearer present, JWT-shaped, the header's `alg`) and only then fetches keys, so an unauthenticated caller cannot
    make the Worker call out per request; it reads the body only after the token passes, with a cap. For a sender that
    retries every non-2xx for days (Pub/Sub), a verified payload that cannot decode, or is oversized, is acknowledged
    (`204` and a log line), and only a transient failure (keys unreachable `503`, D1 `500`) asks for a retry.
    Google's signing keys come from **one cache per isolate** (`createGoogleKeyCache` in
    `src/connections/google-keys.ts`, [[CORE577]] D21), built once by `composeD1Worker` and passed to every app it
    builds, shared by push and the connect callback's ID-token check: keys reused 5 minutes, at most one fetch attempt
    a minute (success or failure), an unknown `kid` refetches only inside that bound, a failed fetch leaves no keys,
    concurrent callers share the in-flight fetch. A new route verifying a Google-signed token takes `keys` from it and
    never fetches the JWKS itself.
  - **`OperationInput.origin`** is the request's origin, set by REST only (MCP leaves it undefined, and
    `validateInput` preserves it). Read it only where a spec names the request origin as a fallback.
  - **The Google OAuth callback** (`GET /oauth/callback/google`, `src/connections/callback.ts`) is the second plain
    route: the signed state is its credential, every refusal is a fixed code (redirect parameter or built-in page)
    that writes nothing, and log lines carry the code or error class only. A new OAuth-style callback follows it.
  - **Machine endpoints follow two families** ([[API503]] D6, user ruling 504.12). A provider's browser redirect back
    after an OAuth connect is `/oauth/callback/<provider>`; a provider calling Vibase server-to-server (push,
    webhook) is `/inbound/<provider>`, with no kind segment. `<provider>` is the party whose console holds the URL
    (`/oauth/callback/microsoft`, `/inbound/zernio`). Sign-in stays under Better Auth's `/auth/callback/google`, and
    the browser form route `/f/<public_id>` is not in either family. Each path is one exported constant in `@vibase/api`
    (`CALLBACK_PATH`, `PUSH_PATH`, `CLERK_WEBHOOK_PATH`); redirect URIs, audiences, setup text and smokes derive from it,
    never a literal (`machine-path-literals.test.ts` enforces it). A retired path is removed, not aliased. The
    workspace app's bundle may hold no `@vibase/api` module (`scripts/build-app.test.ts`), so an app that calls such a
    path keeps its own exported copy, listed in the guard's `APP_COPIES` by file and exact line, and a server-d1 test
    holds the copy equal to the constant (`APP_GMAIL_SETTINGS_PATH`, CHN749 749.17).
  - `GET /api/v1/openapi.json` (`Vibase records API`) and `GET /meta/v1/openapi.json` (`Vibase meta API`) are
    unauthenticated; each lists only its surface's operations at full paths. There is no root document and no
    root resource path ([[API32]] D4, D5, D8). Machinery (`/health`, `/inbound/clerk`) stays at the root,
    unversioned, outside the registry (D7).
- **Errors.** `renderError` turns an `ApiError` into its own status and body. `run()` refuses a tenant operation
  with no organisation (`403 organization_required`) before any unit, so no tenancy error reaches it. Anything else is
  logged (`[api] unhandled`) and masked as `500 internal`. Unmatched routes and methods return
  `404 not_found`, `no such route`.
- **Resource definition knobs:**
  - `operations` (a CRUD subset; read-only definitions omit `create`/`update`);
  - `scopeResource` (share a scope, e.g. identities use `contacts:*`).
  - Routes are `resourcePath(def)`: `_` becomes `-`, so `api_keys` routes at `/api-keys`. A `__c` name splits
    into stem and suffix, only the stem is translated and `__c` is re-appended (`session_recordings__c` routes at
    `/session-recordings__c`); the CLI's `kebab` and the SDK's `memberNames` (camel stem, `sessionRecordings__c`)
    apply the same split. Operation ids, MCP tools, scopes, events and wire keys stay snake. Never build a custom
    object's path, command or member from its name by hand: go through these three functions ([[CORE692]] D1/D2).

## Operations: define once, expose everywhere

Every operation is one registry entry: a name, input and output zod schemas, the **scope** it requires, and
a `prepare(env, input)` that builds a prepared unit from the trusted environment and the input. REST routes and MCP tools are generated from the registry by
thin adapters, so the surfaces cannot drift apart and OpenAPI comes from the same schemas. Do not hand-write
a route or an MCP tool that bypasses the registry.

- Reads and writes go through the same registry. There is no second read path (no GraphQL, no direct table
  access from a handler).
- Commands are ordinary registry entries exposed as POST routes (`POST /api/v1/contacts/{id}/merge`), so they get
  scopes, MCP tools and OpenAPI for free.
- **The CLI derives its commands from a cached copy of the documents** (`packages/cli/src/derive.ts`, cache up to an hour
  old). Any change to how commands are derived, and any new resource, must be tested against a cache written *before* the
  change, for every invocation form (`vibase <resource>`, `vibase <resource> <action>`, `--help`): a stale cache must
  refresh once and answer as a fresh one. [[CORE130]]'s kebab-cased action threw `TypeError` on `vibase deals` with a
  pre-deals cache (`cli.integration.test.ts`, "a cache that predates deals" edits the cache file to build that state).
  A new list flag on a stale cache is refused as unknown by `parseInvocation`, so `main` refreshes once and re-parses
  against the live document ([[CORE136]]); it never sends the list without the flag it was asked for.
- **A CLI flag repeats only when its query parameter accepts an array of strings** (`anyOf`/`oneOf` with a string
  array, `acceptsStringList` in `packages/cli/src/derive.ts`, which must agree with the server's `acceptsList`): it gets
  `multiple: true`, each occurrence is sent as one raw query parameter in order, and help says `, may repeat`. Every
  other flag keeps `parseArgs` last-wins. Do not reuse the `json` flag type for this: it JSON-coerces array items, and a
  column filter must stay a raw string per occurrence. The CLI does not enforce server caps; it shows the server's `400`
  ([[CORE605]] 605.1, 605.5).
- **A retry that re-runs a parser must not consume one-shot input twice.** stdin (`--data -`) can be read once per
  process: the stale-cache re-parse in `packages/cli/src/cli.ts` reads it through a memoised `io.readStdin`
  (`stdin ??= deps.readStdin()`), so a genuine usage error (bad JSON) answers the same on a cached run as on a fresh
  one. Any new retry around input parsing reuses that `io`, never `deps.readStdin` directly ([[CORE136]] review).
- **A hand-written CLI command rides the derived one.** `vibase events tail` (`packages/cli/src/tail.ts`, [[API215]])
  finds the derived `events.list` command, checks its filters with `parseInvocation` (so a flag is exactly as strict as on
  `events list`), and sends through `sendRequest` in `packages/cli/src/http.ts`, the one place with the [[API6]] D18
  same-origin check and the bearer header. Never build a URL or an `authorization` header by hand. Dispatch it in
  `cli.ts` before the generic lookup, and add it to `resourceHelp`/`topHelp` beside the derived actions. A command that
  runs for long (`--follow`) resolves its credential **per request** (a `Credential` function: `ensureFresh`, one refresh
  and retry on `401`), never once at start, or an OAuth profile expires mid-run (D20).
- There is no Hono RPC (`hc`) typing: a registry built in a loop gives no static route types. A TypeScript
  consumer that needs typed calls uses `@vibase/sdk` (`packages/sdk`, [[DX603]]), generated from `/api/v1/openapi.json`
  and `/meta/v1/openapi.json` ([[CORE15]], [[API32]]).
- **Any change to an operation regenerates the SDK.** Its id, path, parameters, request or response schema, or any
  description that reaches the documents, changes `packages/sdk/src/generated/{operations,types}.ts`: run
  `pnpm -C packages/sdk generate` and commit the result, or `packages/sdk/src/generate/drift.test.ts` fails in the
  default suite (it names the command). The workspace-map fixture the SDK's type tests compile
  (`packages/sdk/src/generate/fixtures/workspace/`, [[DX604]]) is generated from the same documents and has its own
  drift check in `workspace.test.ts`: regenerate it too, from the repo root, with the command in `packages/sdk/GENERATING.md`
  (`... generate --schema packages/sdk/src/generate/fixtures/workspace.schema.json --out packages/sdk/src/generate/fixtures/workspace`).
  The documents type enum filter parameters and enum response fields as `string` (only request bodies carry the enum),
  so an SDK type negative on an enum belongs on a write. In `@vibase/sdk` only `src/generate/` may import `@vibase/api`
  (`src/boundary.test.ts`). Name it as a rider in the charter beside the wire snapshot
  (`knowledge/specs/038-DX603-typescript-sdk/RETRO.md`). The generator runs `openapi-typescript` 7.x, which cannot load
  under the workspace's TypeScript 7, so `@vibase/sdk` pins `typescript` 5.9.3 as its own devDependency (603.21).
- **The SDK types a call from data in the document, never from prose.** What the generator needs beyond the
  zod-derived schemas travels as an OpenAPI extension: `x-vibase-filter { kind, operators }` on each column-filter
  parameter ([[DX608]] D9) and `x-vibase-aggregate { sum, avg, min, max, group_by, money }` on each `<name>.aggregate`
  operation ([[DX616]] D1). The aggregate one is operation-level: emitted in `rest/openapi.ts` beside
  `x-vibase-proposal` from the optional `aggregate` (`AggregateSpec`) on the `Operation` (set in `registry.ts`), through
  `aggregateDocument(spec)` in `storage/aggregate.ts`, the same function `schema.get`'s `resource.aggregate` uses
  (616.11), so the two cannot drift. Operation-level `x-` fields do not reach MCP tool input schemas: the wire snapshot's
  `mcp-tools` digest stays put and only `openapi-api` moves. A new extension the generator reads also needs a fallback
  for a document without it (an older deployment), emitted exactly as before ([[DX616]] D2). A generic SDK method whose
  argument is optional is two call signatures (a no-argument one and a generic one): an optional-argument generic
  cannot default to a type that satisfies its own constraint (616.14, `AggregateMethod` in `packages/sdk/src/types.ts`).
- **workerd rejects `fetch(..., { redirect: 'error' })`** with a TypeError before sending. Client code that must run on
  Workers and never follow a redirect falls back to `redirect: 'manual'` and refuses a 3xx or `opaqueredirect` response
  itself, as the SDK does (`unexpected_redirect`, [[DX603]] D6, 603.23).

## Enqueued operations and the execution rail (AGT165)

`src/executions/enqueue.ts`'s `enqueuedOperation` builds the D1-only POST/202 operation used by both
direct calls and queued approvals. Its `authorise(env, args, ctx)` resolves final state and returns
commit guards; proposals validate the own input schema and resolve only when approved. The execution
stores the immutable arguments, resolution, authoriser and client reference. See [[AGT8]] D48–D62
and `knowledge/specs/008-AGT165-execution-rail/RETRO.md`.

- **Replay before authorise:** read `(organization_id, created_by, idempotency_key)` through `ctx.read`
  first. A matching operation-and-arguments hash returns the existing 202 receipt; a different hash
  is `409 idempotency_key_reused`. Neither calls `authorise`. Keep the in-unit lookup and unique-index
  guard as well: the early read alone cannot decide a concurrent same-key race.
- **One budget per claimed attempt:** every reconcile and dispatch receives the same `AbortSignal`
  and shares one deadline ending at least 10 s before the lease ends. Deduct time already spent claiming,
  pass the signal to each transport `fetch`, and race each promise against budget expiry; abort alone
  cannot bound a transport that never settles. Expiry is `unknown`, retaining the dispatch stamp;
  clear the timer in `finally`. Never restart the budget between reconcile and dispatch.
- **Preserve uncertainty:** missing registry metadata or a transport after a dispatch stamp is
  `outcome_unknown`; only an execution never stamped can be `provider_rejected`. Transport throws
  are unknown too; persist Vibase's fixed error sentence, never the provider's text.
- **A transport whose configuration can change at runtime is registered deferred** (`DeferredTransport`,
  `executions/transport.ts`, [[CHN737]] 737.48): the registry holds `{ resolve(): Promise<Transport | null> }`, the
  runner resolves it once per attempt, and `null` takes the no-transport branch above. Register it whenever its
  bindings exist; never decide presence once at composition from a configuration that an owner can change.
  A configuration that **cannot be read** is not "none": `resolve()` answers `TRANSPORT_UNAVAILABLE` (or throws), and
  the runner retries it (rail code `transport_unavailable`) after the deadline and attempts checks, before reconcile
  and the stamp, with no transport call; the cap and deadline end it with their usual words. Mapping a transient read
  failure to `null` fails a send for good ([[CHN737]] 737.52, [[CHN747]] 747.11, 747.12).
- **Provider configuration is loaded per use, never captured** ([[CHN737]] P1): Gmail paths (operations, callback,
  push route, transport, cron, each Workflow step) call the one `GmailLoader.load()` (`connections/gmail-loader.ts`)
  each time; tests hand `createApp` `fixedGmailLoader` (`test/gmail-loader.ts`). A suite that asserts the startup
  notices builds on `deploymentGmailLoader`, since `createApp` no longer logs them.
- **Authority is fixed at authorisation** for the current ten-minute deadline ([[AGT8]] D50/D62).
  The runner does not re-check scopes; the transport reports credential loss. Longer deadlines or
  scheduled sends require a new decision and an active-principal/write-scope check at claim.
- **Context links agree with the authoritative argument, at creation and again at approval.** A request's
  `interaction_id`/`thread_id` context must match the operation's own argument (`arguments.thread_id` for a
  reply), not an optional top-level copy; approval re-reads the stored context in its unit against the
  *effective* (edited) arguments, which also catches rows written before the check existed
  (`requireInteractionThread`, `action-requests/operations.ts`; AGT166 review R1, [[AGT8]] D20).
- **Authored bodies are descriptors** (`messaging/send-body.ts`, [[AGT8]] D64): rows, events, lists and
  receipts hold `{ sha256, size_bytes }`; only the authorised gets hydrate text. Decode with
  `new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })`: the default strips a leading BOM, so the
  bytes sent would differ from the bytes hashed.
- **One string `format` per zod field.** Chaining a second format (a `.regex` over `.email()`) erased
  `format: email` from OpenAPI and MCP; express extra restrictions with `.refine` and pin the discovery
  schema (`messaging/send-input.ts`).
- **Finish is the resource transition:** execution result, linked request outcome and their events
  commit in one lease-token-guarded unit as `authorised_by`. Claim/stamp/retry/recovery are the narrowly
  named exception to AGENTS.md invariant 5 ("Writes that emit no event" below); they emit no events and leave `updated_at` unchanged.

## Resources: declarative definitions, generic CRUD

A resource (contact, company, task, deal, interaction) is a definition: table, zod schema, scopes,
validators, and which fields agents may write. Generic create, read, update, delete and list run from the
definition inside the service context. **Every write for a resource goes through that layer; nothing else
inserts into its table.** Keep definitions small and give each one an escape hatch (a validator or a custom
handler); a generic layer that tries to express every behavior turns into a framework to fight.

Adding a resource also means adding it to the **contract suite** (see Testing); don't hand-write those
tests.

The definition is `definePreparedResource` (next section). Rules that hold for every definition:

- **A response that carries a secret is a hand-written operation over a read-only definition.** The
  generic create renders its event `after` from the stored record, so a create that returned a plaintext key
  would leak it into the outbox if the key were a column. `api_keys.create` ([[CORE27]] P6, [[CORE40]]; a control operation since [[CORE351]]) adds the plaintext only to its
  result; the control store never holds it.
- **An owner-scoped configuration object with no generic CRUD uses an unregistered definition as its record
  helper** (webhooks did, [[API7]] D22, until [[CORE337]] moved them to the control plane as control operations;
  the pattern stands for a CRM-held object). `webhooks/operations.ts` built `definePreparedResource({ …, operations: [] })` for
  `webhook_subscriptions` and never registers it: `selectRecord`, `toRecord`, `afterOf`, `receipt` and
  `resultStep` give the hand-written operations the same projection, event `after` and receipts as a resource,
  with no generated route and no event-type map entry (register the type yourself, `{ invisible }` until its
  visibility rule exists). Put the ownership predicate in every read, including the `before` read of each write,
  and re-check plan-time limits at commit time inside the insert (`INSERT … SELECT … WHERE <guard>`, machinery
  rows gated on `appliedPrev`, `replanOnDrift: true`) so a race answers the plan-time refusal (`409`), never a
  silent eleventh row.
- **Generic reads and writes name their columns** (the keys of `record`). A column left out of `record`
  (`api_keys.key_hash`, `content_key`) is never selected, never returned and never in an event, so
  column-level grants work ([[CORE15]]). Never select or return a whole row in `src/storage/crud.ts`.
- `definePreparedResource` throws at load on a bad `name`, a table with no physical schema, an unknown
  `agentWritable` field, and `delete` on a table without `deleted_at` (`src/storage/definition.test.ts`).
- **Embedded children** ([[CORE25]] D50): `embed: { <field>: { table, key, columns, orderBy } }` renders a child set
  into the record as a JSON array (`messages.attachments`, `interactions.participants`). The record schema names the
  field as an array; `columnsOf(def)` returns the physical columns only (record keys minus embed keys), `embedsOf(def)`
  the specs, and `afterOf(def)` is the `after` of an event (`{ table, columns, embeds }`), so the record and the event
  carry the same rendering from ONE helper (`embedJson` in `@vibase/storage`: Postgres `coalesce(jsonb_agg(... order by ...), '[]')`,
  D1 `json_group_array(json_object(...) ORDER BY ...)`, wrapped in `json(...)` inside `recordJson`). An empty set is `[]`,
  never null. Table, key, columns and order are checked against `COLUMN_KINDS` at the call site (types) and at load.
  `scalar: true` with exactly one column renders the bare values (`string[]`, `connections.capture_labels`,
  [[CHN406]]) instead of objects.
- **Custom filters** (named "join filters" in [[CORE25]] D51 and [[CORE129]]; renamed by [[CORE199]]): `customFilters: { <key>: { schema, normalize?, where(qc, value) } }` are list filters
  that are not columns (`interactions.contact_id`, `identity_id`, an `EXISTS` over a child table). A key may never be a
  column of the table nor also in `filters` (load-time throw); `where` is a synchronous Kysely/`sql` fragment ANDed into
  the list. `contact_id` joins through `identities` with `deleted_at IS NULL`, so it follows a merge and a deleted identity.
  A custom filter that reveals another resource or an edge declares the scopes it needs, `requires?: readonly Scope[]`
  (`tag_id` on companies, contacts and tasks requires `tags:read` then `associations:read`, `src/resources/tag-filter.ts`).
  The generic `listOperation` checks them in declaration order, before it builds the query, and answers `403
  insufficient_scope` naming the first missing scope. Never check them ad hoc in an override ([[CORE129]] D12a). An `EXISTS`
  over `associations` must match **both canonical sides** (the tag is `b` for companies, contacts and notes, `a` for tasks)
  and only live edges. Prove each with its own absence mutation. A filter that cannot use an index states `cost` on the
  custom filter (`CustomFilter.cost`), so discovery reports `indexed: false` with the reason ([[CORE549]] `additional_props`).
  To compare JSON numbers on D1, read them with SQLite's `->` operator (the number's JSON text as stored), never a cast.
- **Column filter grammar** ([[CORE199]] D2–D12, D18; deals by [[CORE200]], every generic list by [[CORE201]]; `src/storage/column-filters.ts`). A list
  opts in with `withColumnFilters(def, notes?)` (outermost wrapper, around `withColumnSorts`): every record column of a
  filterable kind (`uuid`, `text`, `integer`, `timestamp`, `boolean`; not `json`/`string_array`) except `organization_id`
  becomes `columnFilters[col] = { kind, nullable, schema?, normalize?, note? }`. On such a list the old `filters` map is
  **per-column options**, not the filter set: `schema` validates each scalar operand, `normalize` applies to `eq`, `in`
  items and comparisons, never to patterns. `notes` adds a sentence to one column's generated description. Load errors: an
  option or note key that is not a filterable column; a column named like a list parameter (`after`, `limit`, `sort`,
  `order`) or like a custom filter. Flow: `parseListQuery` (`resources/define.ts`) turns the raw string into one
  `Condition {not, op, value}` with `parseCondition`; `listOperation` (`storage/crud.ts`) compiles it with
  `compileCondition(qc, ref, kind, cond)`; `registry.ts` makes it one `string` query parameter / MCP argument, described by
  `describeColumnFilter` from `operatorsFor(kind, nullable)`. Never hand-write an operator list in a description; derive it
  from that table. Semantics: `not.<op>` is `not (<cond>)` and never matches null; `is` only on nullable columns; `in` is one
  bound parameter (`json_each(?)` on D1), 1–100 items; `ilike` is `LIKE … ESCAPE '\'` (ASCII folding), `like` is `GLOB`,
  `*` the only wildcard. **Collation:** on D1 `=` and comparisons use the column's declared collation. `deals.name` is
  BINARY, but `tags.name`, `pipelines.name` and `pipeline_stages.name` are `NOCASE`, so `eq`/`gt` on them fold ASCII case
  unless the expression says `COLLATE BINARY` (the `tag` custom filter does, `resources/tag-filter.ts`). That folding is
  kept on purpose ([[CORE199]] D18: search-before-create matches the `NOCASE` uniqueness); the compiler is unchanged and the
  generated description says "Comparison folds ASCII case" or "Comparison is by byte order" per column, from
  `NOCASE_COLUMNS` in `column-filters.ts`. A new `NOCASE` text column must be added there, or the filter contract fails
  (`collation-text`, checked against `sqlite_master` both ways). Check the migration before promising case-sensitivity
  ([[CORE200]] retro). A spec or charter rule that a list filter "matches exactly after normalising" describes the bare
  and `eq` forms only: `like`/`ilike` patterns stay on the column unnormalised ([[CHN410]] 410.12, `blocked_senders.value`);
  say so in the rule, or give the column a narrower option. Custom filters keep one raw value and no operators. A normaliser that depends on another filter
  (identities `value` on `kind`) reads `siblings`, the call's other plain equalities (bare or `eq.`).
  - **Every generic list adopts it; the registry filter contract enforces that** ([[CORE201]],
    `src/storage/filter-contract.integration.d1.test.ts`, checker `src/test/filter-contract.ts`, lists in
    `src/storage/filter-costs.ts`). Same shape as the sort contract: a generic list without `withColumnFilters` fails
    `no-column-filters`; a hand-written list needs a `FILTER_EXEMPT_LISTS` entry (`associations`, `users`); every list ×
    column filter whose `eq` plan at the default order does not search the list table through an index constraining that
    column needs a `STATED_FILTER_COSTS` entry, exact both ways (`missing-cost`, `obsolete-cost`, `unknown-cost`). Adding a
    record field to a generic resource adds a column filter, so it usually adds a stated entry. The list holds column filters
    only: custom filters (deals' association filter `linked_company_id`) are never in it, so renaming one moves no entry
    ([[CORE775]] 775.5). Reuse the reason constants
    (`COLUMN`, `MAIL`, `SMALL`, `EXECUTION`) and helpers (`kept`, `behind`, `partial`); a reason that names an index is a
    claim about the catalog, so check it against every index of the table, partial ones included, before writing it: the
    contract does not check reason text yet (#205), and [[CORE201]] spent two review rounds on false ones. An index meant
    to make `eq` on a column cheap at the default order (`ORDER BY id`) is `(organization_id, <col>, id)`: without
    `ANALYZE`, SQLite plans `(organization_id, <col>)` through `(organization_id, id)` instead (the `kept` case), while a
    partial unique `(organization_id, <col>)` index is searched ([[CORE541]] 541.3).
  - **Discovery** ([[CORE199]] D11): `schema.get`'s `resource.filters` is `[{ name, custom, kind, operators, indexed,
    description }]`, column filters in record field order, then custom filters in declaration order (`custom: true`,
    `kind: null`, `operators: []`, `indexed: null`). `indexed` = not in `STATED_FILTER_COSTS` (a `BuildInput` option,
    default the checked-in list), or for a custom object not in its definition's `statedFilterCosts` (derived by
    `defineCustomObject`: indexed exactly for reference and unique fields, [[CORE315]] D33). Every table entry carries
    `origin: "built_in" | "custom"` (custom iff the name ends `__c`) and `archived` (true only for a `__c` table with no
    declaration: `resource: null`, rows kept; [[CORE315]] D31). Exempt lists have no `resource` object. A new filter or
    table-entry field regenerates `schema.json`.
- **Aggregation over a filtered list** ([[CORE199]] D13–D16, D19; [[CORE202]]; `src/storage/aggregate.ts`,
  `aggregateOperation` in `src/storage/crud.ts`). A list opts in with `withAggregate(def, money?)`, the outermost wrapper
  around `withColumnFilters` (deals: `{ amount_minor: 'currency' }`); the registry then adds `<name>.aggregate` at
  `GET <list path>/aggregate`, registered after `list` and **before `get`** (the router matches in registration order, so
  after `get` the id route answers it with a 404). It takes the list's own filters through `filterFields(def)` and
  `filterPredicates`/`checkFilterScopes` (shared with `listOperation`, same `400`-then-`403` order), refuses
  `after`/`limit`/`sort`/`order`, and answers `{ count, sum?, avg?, min?, max?, currency? }` as a bare object. One
  `FUNCTION_KINDS` table (sum/avg: integer; min/max: integer, timestamp, text) validates the terms, generates the parameter
  descriptions and generates `schema.get`'s `resource.aggregate` (`null` on lists that did not opt in), so the three cannot
  drift; extend the table, never a description. Load errors: no column filters, a column or filter named
  `count|sum|avg|min|max`, a money field that is not integer → text. Everything is one statement: `count(*)`, the
  functions, and per money field `group_concat(distinct <currency>)` over non-null amounts, judged in `decode` (mixed →
  `400`). **Numeric limits:** the `> Number.MAX_SAFE_INTEGER` check is SQL beside each `sum`, but SQLite's `sum()` raises
  `integer overflow` past int64 before that check runs (a `500`; needs ~1025 deals at the per-row cap). A guard against a
  numeric limit must be computed in a type that cannot overflow (`total()`) or the engine error mapped (#208). The cost
  sentence in the operation description is generated, names no index, and is checked against `EXPLAIN QUERY PLAN`
  (`storage/aggregate-cost.integration.d1.test.ts`): keep it that way when a second list opts in.
  **Who opts in** ([[CORE615]] D1): the declared objects only. That is `EXTENSIBLE_OBJECTS` (contacts, companies,
  deals, tasks) plus every custom object, because `defineCustomObject` wraps them all. A test holds that set equal
  in both directions, and `notes` is the "excluded by design" negative. **A function with no field on a list is
  not a parameter of it** (D5): `aggregateParams` leaves it out of the query schema, and so out of the MCP tool and
  the CLI flags. Naming it is `400` `<fn>: <list> has no <kinds> field`. `schema.get` keeps the key as `[]`. An
  integer `__c` field brings `sum`/`avg` back for that workspace. The six aggregate parameter names
  (`group_by` included) are custom object `RESERVED_NAMES` (D6), so the load error above can never come from a
  schema file. The plan check runs per aggregatable list. It picks each filter's operand by trying samples through
  the list's own `prepare` (domain, enum and boolean filters refuse generic samples), not through `parseCondition`.
  **`group_by`** ([[CORE207]]): one or two fields, parsed by `parseGroupBy` against `GROUPABLE_KINDS` (uuid, text,
  integer, boolean column filters, never `id`); every refusal names the groupable fields, and a list with none has no
  `group_by` parameter. A grouped call is still one statement: the group columns, `GROUP BY`, an explicit
  `order by <f> asc nulls last` per field (SQLite puts nulls first by default), and `limit 201`, where a 201st row is a
  `400`, never a truncation. Because no group is ever dropped, the top-level `count` is the sum of the group counts; a
  future `having` or top-N would need its own count. The money rule and the `sum` overflow flag are judged per group
  in `decode`, and the refusal names the group as `field=value` pairs (`stage_id=<id>,currency=EUR`). The plan check
  compares the table read, not the index name: a grouped plan may pick a different index.
- **A repeated query parameter is refused on REST unless its declared schema accepts a list** (`readInput` in
  `src/rest/app.ts`, [[CORE129]] D10a, [[CORE602]] D3): Hono's `c.req.query()` keeps the first value, so `readInput` asks
  `acceptsList(schema)` (`storage/column-filters.ts`) of each query parameter's declared schema and reads those with
  `c.req.queries()`; any other `?x=a&x=b` is `400 validation_error` naming `x`. MCP's `splitArguments` (`mcp/tools.ts`)
  uses the same check: an array on a list-accepting argument passes through item by item, any other array is `400`
  (`argument <name> takes one value, not a list`). Today only column filters accept a list
  (`anyOf [string, array 1..4]`, `x-vibase-filter` on `.meta({ param })`, which the MCP tool schema strips). A new array
  parameter needs no exemption list: declare the schema. When a refusal moves from one layer to another (here from
  `parseListQuery` to `splitArguments`), grep the package's tests for the old message: tests in unrelated folders pin it
  (`deal-linking`, `tags` storage suites, [[CORE602]] gate-fix).
- **Derived fields** ([[CORE131]], `derived: { name: { kind, expression(qc, parent), requires?, filters? } }` on a
  definition; contacts' `last_contacted_at` / `last_interacted_at` in `src/resources/contact-activity.ts`): a read-only
  value computed by a correlated subquery, rendered by the crud core's `projection` only when the caller holds every
  `requires` scope (absent, not null, without it). **Never in events** (D2): `afterOf`/`columnsOf` exclude them, and
  `beforeRead` defaults to `{ derived: false }`, but **`selectRecord` defaults to derived on** (it serves get and list).
  So any read whose rows become an event's `before`/`after` must pass `{ derived: false }` explicitly: the cascade
  children in `src/identity/cascades.ts` missed it, and `companies.delete` leaked an `interactions:read` value into each
  unlinked contact's `contact.updated` ([[CORE131]] review F1). A new program that reads a resource with derived fields
  and emits its events (a cascade, a merge, a bulk op) needs a test that runs it as an actor holding the `requires`
  scope and asserts the keys absent from both sides of the event. Pin the D1 join order of a correlated derivation with
  `cross join` and assert the exact index lines of `EXPLAIN QUERY PLAN`, not just "SEARCH" (plain joins let SQLite start
  from the wide table, still a SEARCH, [[CORE131]] Decision 7). A derived field may share its name with a custom filter
  only when it lists that filter in its own `filters` (`deals.status`, [[CORE130]]); any other clash is a load-time throw.
- **Content fields** ([[API514]], `content: { fields, requires }` on a definition; `messages` declares `preview` and
  `attachments`, revealed by `messages:read`): stored columns a caller below `requires` must not see. They are absent,
  not null, from every output, and the record schema marks them optional. The one projection point is
  `src/storage/projection.ts` (`projectRecord`, `projectEvent`). Nothing else strips the keys. Today it has six callers:
  - list, both the plain and the keyset-sorted decode in `storage/crud.ts`;
  - get;
  - `getWithAssociations` in `associations/embed.ts`;
  - `events.list` and `events.get` (`eventFor` in `events/operations.ts`);
  - the webhook payload in `webhooks/sender.ts`, against the agent's stored scopes.

  Any new path that renders such a record, or decodes an event's `before`/`after`, calls it. It needs its own case in
  `content-projection.integration.d1.test.ts`, with an absence mutation. Stored events stay whole: projection happens
  at read time. A filter key or sort field that is a content field goes through `checkContentScope` before any query,
  which answers `403 insufficient_scope` naming `requires`. Schema discovery shows the declaration as a resource-level
  `content` key.
  Any parameter that names a field is a read of that field, not only filters and sorts: an aggregate's `group_by` and
  function fields (`min=<f>`) reveal its values too, and they do not call `checkContentScope` yet. No aggregatable list
  declares content fields today; before one does, close #618 ([[CORE207]] 207.19).
- **Sorting by a derived field** ([[CORE133]], `sorts: [...]` on a definition, cursor codec in `src/resources/sort-cursor.ts`,
  keyset in `src/storage/crud.ts` `afterPosition`). Only a list that declares `sorts` gets `sort` and `order`. On every
  other list, both stay unknown filters with the same message as before. A `sorts` name must be a non-boolean derived field
  (load-time throw); unadopted definitions keep this derived-only path. `null` is the oldest value and ties break on `id` in
  the request's direction. The keyset has four branches, one for each order and cursor-value-null pair. In `asc nulls
  first`, after a null: `(v is not null or id > c)`; after a value: `(v > x or (v = x and id > c))`. In `desc nulls last`,
  after a null: `(v is null and id < c)`; after a value: `(v < x or v is null or (v = x and id < c))`. The WHERE
  re-evaluates the derived expression (keep its `cross join` order; Postgres forbids a select alias there). ORDER BY uses
  the alias with `NULLS FIRST/LAST` spelled out. The cursor value comes from the raw row, the same text the predicate
  compares. Prove each branch and the `id` tie-break with its own absence mutation, over a walk at several page sizes
  where the breaks fall inside the nulls and inside a tie.
  - **Check order: every `400`, then every `403`.** `prepareListQuery` parses limit, sort, order, the cursor and the filters
    first. Custom-filter `requires` come next, then the sort field's `requires`, all before a query is built. A malformed
    cursor then reveals nothing about the caller's scopes, and a caller without the scope never receives a cursor that
    carries the value.
  - **Cursor typing is per list.** On a list that declares `sorts`, `after` and `next_cursor` are a plain `string`
    described as opaque (the cursor is `base64url(JSON [sort, order, value|null, id])`, accepted only with the same sort
    and order). Every other list keeps `uuid`. A sorted cursor typed `uuid` is a false contract that strict clients would
    refuse. Assert the typing on the sorted list and on at least two others, in OpenAPI and in the MCP tool schemas.
    A nullable `next_cursor` is emitted as `type: ['string', 'null']`, with no UUID format; `after` has `type: 'string'`.
    Pin both positive types and the absent UUID format on REST/MCP (`knowledge/specs/012-CORE174-mail-sort/RETRO.md`).
    The CLI never reads `format`, so it passes an opaque `--after` through.
  - The `sort` description carries the keyset caveat: values can rise between pages, so a record may repeat in `asc` or
    be missed in `desc`, and a complete walk uses the default order. Pin that the text reaches the OpenAPI document.
- **Column sort foundation** ([[CORE170]], `src/storage/sorts.ts`; public adoption belongs to [[CORE174]]/[[CORE175]]):
  `resolveSorts(metadata)` resolves convention columns (`id`, `created_at`, `updated_at` when present), then declared
  stored/derived names. Kinds come from `COLUMN_KINDS` or the derived declaration; unknown/non-record names,
  unsupported kinds, duplicates and convention repeats fail at load. `withColumnSorts(def, names)` opts in a copy,
  carrying `sorts` and `sortKinds`; omit `names` to retain existing derived sort declarations. CORE174 adopted it
  for messages/interactions; [[CORE175]] for every other generic list (contacts pass their derived names through the
  same call). **Discovery** ([[CORE187]]): `schema.get` gives each resource object `sorts: [{ name, kind, indexed }]`
  from `def.sortKinds` (key order = the order the list accepts), `indexed` = the `(def.name, sort)` pair is not in
  `STATED_SORT_COSTS`, and derived `sortable` reads the same set (`sortsOf` in `src/schema/build.ts`). A new resource
  or sort shows up there with no schema code; it does regenerate the `schema.json` golden.
  - **Every generic list must adopt it; the registry contract enforces that** (`src/storage/sort-contract.integration.d1.test.ts`,
    checker `src/test/sort-contract.ts`). Adding a resource or a sortable field means editing
    `src/storage/sort-costs.ts`: a list without `withColumnSorts` fails `no-sorts`; a hand-written `list` (its own
    query, not `${def.name}.list`) needs a `SORT_EXEMPT_LISTS` entry with a reason (today `associations` and `users`
    only, #188); every list × sort whose desc production plan has `USE TEMP B-TREE FOR ORDER BY` needs a
    `STATED_SORT_COSTS` entry, and one that becomes indexed must be removed (`obsolete-cost`). [[CORE187]] reads that
    list at runtime (`indexed` = not stated), so it stays plain data with no imports, and it ships in the Worker: the
    import cost +5.6 kB (60 entries plus three shared reason constants). New entries reuse those constants. A generic list that gains an
    `override.list` must be measured on its own query or treated as hand-written. The contract measures every list
    through its registered operation's `prepare` (full scopes, `order=desc`), so a list with its own predicate is
    measured on the query production runs ([[CORE188]] D6).
  - **A hand-written list with its own visibility adopts sorting through the shared path, not a second keyset**
    ([[CORE188]] D3): `withColumnSorts(def, [...])` on the definition, then serve the list with
    `listOperation(def, env, raw, restriction)` (`src/storage/crud.ts`), where `restriction` is a predicate
    `(qc) => Expression<SqlBool>` ANDed into both the sorted and unsorted query, or `'nothing'` (no read, empty page).
    Validation `400`s still come first. `action_executions.list` passes its readable-operations predicate this way.
    Sorted query/response fields come from `src/storage/sort-params.ts` (`sortedQueryFields`, `sortDescription`) for
    generated and hand-written lists alike. A list-specific sentence on the `sort` parameter goes in
    `PreparedResource.sortNote` (appended to the shared text only when set; every other list's text stays
    byte-identical). A restriction that needs a join (associations) is where this would need generalising.
  - `sort=id desc` is not always indexed: on `contact_files`, `company_files` and `memberships` SQLite prefers the
    partial live-row unique index and sorts in a temp B-tree (stated, [[CORE170]] C6). Read the plan, don't assume.
  - **An `(x, seq)` index serves `ORDER BY seq` for one value of `x` only.** With `x IN (a, b)` SQLite still searches the
    index but reads every match after the cursor and sorts it (`USE TEMP B-TREE FOR ORDER BY`), so a page over several
    values costs the whole matching range, not the page size. `idx_events_type_seq` behaves this way for the feed's
    `type in (...)` (webhook dispatch reads with a subscription's types), accepted because subscriptions start at the
    latest event ([[CORE773]] D12, 773.32/773.33). A charter that claims an index "reads in order" proves it for the
    multi-value case too.
  - A sorted-capable list's malformed `after` says `after must be a UUID (a sorted cursor needs the sort and order it
    came from)`. For an "unsorted list" or "invalid sort" example in a test, use an exempt hand-written list or
    `sort=no_such_field`, never a list that merely lacks adoption today (`knowledge/specs/012-CORE175-list-sort-rollout/RETRO.md`).
  - Order and compare the qualified native column/expression, with explicit `BINARY` text collation in both ORDER BY
    and keyset predicates. A stored column may default to `NOCASE`; a BINARY-default fixture cannot prove the override.
    Keep SQLite's natural null order (`ASC NULLS FIRST`, `DESC NULLS LAST`) for index use. `sort=id` needs one ordering
    term and one scalar continuation comparison, without a redundant tie-break.
  - The private raw sort-expression selection feeds the cursor before `toRecord` or record-schema transforms, and
    is stripped from the public record. Pin a raw timestamp literally while making its public projection differ.
    UUID cursor values normalize to lowercase; `sort=id` requires its value to equal its non-null row id.
  - Record exact D1 plans for the production query, including record projection and embedded collections. CORE174's
    messages `occurred_at` plain/thread use `idx_messages_occurred`/`idx_messages_thread_occurred`; interactions plain
    uses `idx_interactions_occurred`, all in both directions without an outer sort. Their embedded JSON aggregation
    still uses `USE TEMP B-TREE FOR json_group_array(ORDER BY)`: this internal sort does not make the list order
    unindexed. **Both mail `created_at` outer orders use `USE TEMP B-TREE FOR ORDER BY`** and remain stated costs.
    Match the exact outer-sort marker, not every temporary B-tree. No contact/thread-filtered interaction index
    claim follows from these plain plans (`knowledge/specs/012-CORE174-mail-sort/RETRO.md`).
- **A read-only resource written by a program** (`threads`, `messages`, `interactions`, `files`): `operations: ['list',
  'get']`, no `create`/`update`, no `deleted_at` on the table. Until the capture program exists (CORE25 cycle 2) the
  fixtures seed rows by direct insert: `seedConversation(insert, opts)` (`@vibase/api/test/messaging`, `src/test/messaging-kit.ts`)
  through `Engine.insert` or the contract kit's `insert`. Production code has no other writer.
- A `ReferenceTarget` may name `files` (no `deleted_at`, so never `live`). A link resource (`contact_files`) is create +
  soft delete only, with a `conflicts` read for the live pair (`409 link_exists`) and the partial unique index as backstop.
  The backstop answers the generic mapper's `409 conflict` (retryable), not the named code: the named code (`link_exists`,
  `domain_exists`, `tag_exists`) comes only from the `conflicts` pre-check. Removing the pre-check is the absence mutation that
  shows both layers (named code becomes `conflict`, never a `500`) ([[CORE129]] D4a).
- **Merge and delete know the links.** `CONTACT_REFERENCES` entries may carry `uniqueWith` (the re-point first soft-deletes
  the source rows that would duplicate a live survivor row, `<event>.deleted`, then moves the rest: both set statements are
  always emitted); `IDENTITY_REFERENCES` lists every FK onto `identities` with no re-point (`identity-catalog.integration.suite.ts`
  compares it to both engines). `cascadeDelete` takes several children in order (contact: identities then `contact_files`;
  company: contacts then `company_files`), each with the three set guards and its own set event.
  Since [[CORE556]], merge's catalog is `CONTACT_REFERENCES` plus `contactReferencesOf(definitions)`: one liveOnly entry per
  contacts reference on a custom object and per `__c` reference column on a built-in, each a set update and an
  `<event>.updated` set event rendered by the composed definition, and each part of the commit-time assertion. The
  composed definitions reach `mergeOperation` through `identityOperations(b, definitions)` from `createVibaseRegistry`;
  never build a merge without them. Merge tombstones the source **before** it fills the survivor, so a unique `__c` value
  can move inside one unit (the partial unique index covers live rows only), and nothing else in the unit may write the
  survivor's row before the fill (its stamp guard); that is why `extend.contacts` cannot reference contacts.
- **A new writer of contacts, companies, deals or tasks joins the adversarial contract** ([[CORE565]]). Any non-test
  module under `packages/api/src` that writes one of the four tables is found by
  `src/custom/adversarial-inventory.test.ts`, which looks for:
  - a literal `insertInto`, `updateTable` or `deleteFrom` on one of the four tables;
  - a raw `insert into`, `update` or `delete from` on one of them, with the table name quoted;
  - an `after: { table }` naming one of them;
  - a write verb on a variable table.

  The test fails until the module is in `COVERED_WRITERS` (`src/test/guarded-kit.ts`), with the suite that runs it on
  the guarded fixture: the row it creates holds each `__c` default and NULL elsewhere, and a second create through it
  does not collide. A variable-table writer that cannot touch the four tables goes in `EXCLUDED_DYNAMIC_WRITERS` with
  the reason. A system writer must never name an extension column (D8). An `extend` field is refused when it is both
  `unique` and defaulted (`unique_with_default`), since every system-created row would take the default.
- **Definition mechanisms added for deals and pipelines** ([[CORE130]], `src/resources/deals.ts`, `pipelines.ts`,
  `pipeline-stages.ts`). Reuse them; do not hand-roll a fourth shape:
  - **`createOnly: { field: hint }`** (`src/storage/prepare.ts`): `prepareUpdate` refuses a listed key *before* the strict
    update schema, `400 validation_error`, `<field> cannot be changed after creation; <hint>`. Without it the strict schema
    still refuses, but with `Unrecognized key`, so a test that only checks the status passes with the mechanism removed
    ([[CORE130]] M12b): assert the message, on every resource that uses it.
  - **`createComputed`**: columns of an `INSERT ... SELECT` taken from other rows in the same statement (a deal's
    `pipeline_id` and `closed_at` from its stage), beside the reference guards. Use it instead of a plan read whenever a
    stored value is derived from a referenced row: a plan read goes stale, the `SELECT` cannot. A command's `UPDATE ... SET`
    can do the same (`deals.move_stage`): the right-hand side sees the old row, and the target is re-checked in the `WHERE`.
  - **`hold` on `cascadeDelete`** (`src/identity/cascades.ts`): a delete refused while live rows point at the parent
    (`409 stage_in_use` / `pipeline_in_use`). The plan read counts and lists the first five ids for the message; the commit
    guard is `assertStep(not exists ...)` with the **same predicate** (`holdRows`), placed right after the parent's tombstone,
    so a row created between plan and commit aborts the unit. Each hold needs a race test and its own absence mutation.
  - **`childrenFirst`**: allocates the children's event ids before the parent's, so the feed (ordered by event id) shows
    children deleted, then the parent, while the physical insert order stays parent-first (children's statements are gated
    on the parent's event). Other cascades keep the old order, which their goldens pin.
  - Normalise input (upper-casing `currency`) in `prepare`, never with a zod `transform`: a transform cannot be rendered
    into the OpenAPI or MCP schema.
  - A command with `validation: 'adapter'` (`deals.move_stage`, `contacts.merge`) skips the body schema when the test kit
    calls `prepare` directly; test its bad-body cases over REST.
- **Associations** ([[CORE62]], `src/associations/`): a polymorphic edge `(a_type, a_id) ↔ (b_type, b_id)` stored once in
  canonical order. A table joins the graph with `associable: true` on its definition (load-time checks: an `id` column, a
  lowercase-identifier table name); the associable set and each type's read scope (`scopeResource`) come from the registry, and
  **a table name reaches SQL only from a definition, never from input**. The types are the **table names**
  (`contacts`, `tags`), and a side-path writer that links records (capture, a form submission) takes them from the
  definition too, never a hand-written literal: [[CHN428]] wrote `'contact'`/`'tag'`, no read matched, and nothing
  refused it (fixed in [[CHN432]], `packages/api/src/forms/submission.ts`). `cascadeDelete` soft-deletes an associable parent's live
  edges on either side automatically (`touches(table, id)` in `src/identity/cascades.ts`), so a new associable resource with a
  delete needs no extra code there, only a cascade test; `contacts.merge` re-points edges and lists `associations` in
  `CONTACT_NON_FK_REFERENCES`. Associations are custom operations over a prepared definition, not generic CRUD.
  **Per-type neighbour rules** ([[CORE129]] D8a): a definition may list `neighbours` (the associable types it may link to;
  `tags` lists companies, contacts, tasks, notes). The list is carried onto `EndpointType`, and `mayLink` checks it symmetrically, so
  both argument orders behave the same, before the scope checks: a refused pair is `400 validation_error` naming the allowed types,
  whatever the caller holds. `createVibaseRegistry` validates that every listed neighbour is associable (`assertNeighbours`). This
  is not done in `endpointTypesOf`, so partial test registries still build. `tags` ([[CORE129]], `src/resources/tags.ts`) is the
  second plain associable resource after notes; its members are association edges, not a join table.
  `notes` ([[CORE74]], `src/resources/notes.ts`) is a plain associable resource on generic CRUD whose `override.delete` is
  `cascadeDelete` with no children: the flag alone brings the edge cascade. **`include=associations`** on an associable
  `get` (D6) needs `associations:read` (else `403`), parses `include` inside `prepare` (unknown value `400 validation_error`),
  and reuses `orientedEdges` descending with limit 51 → 50 plus `associations_truncated`, filtering unreadable neighbour types
  in SQL so the cap counts only visible edges. Without the parameter the response is unchanged.
- **A D1-only table read by a shared write path breaks the dormant Postgres suites.** Postgres has no `associations` table, so
  every Postgres-path delete of a contact, company or task, and every contact merge, fails with `relation "associations" does not
  exist` ([[CORE62]]: 62 of 63 api failures); [[CORE74]] added `notes` (79 api failures, plus 4 storage-postgres schema
  parity and audit failures). That is accepted drift under AGENTS.md *Engines*: list the failing groups in the
  cycle's RESULT, keep Postgres compiling, never bend D1. The future Postgres adapter needs each such table with RLS.
- **Content operations** ([[CORE58]]): `src/messaging/content-operations.ts` holds `messages.content` (JSON, `messages:read`) and
  `files.content` (binary, `files:read`), registered in `createVibaseRegistry`. `SecretColumns` (`@vibase/storage`) now holds
  `messages.content_key` and `files.storage_key`: a record naming either is a compile error, and the operations read them with
  `selectColumns`, never `publicSelect`.

## Prepared resources: the storage seam ([[CORE35]])

Every operation is a **prepared operation**: a bounded program of typed Kysely statements that runs as one
atomic unit on Postgres (`@vibase/storage-postgres`, enterprise) or D1 (`@vibase/storage-d1`, open). The worked
example is `src/resources/tasks.ts`; the identity model, administration, auth, the directory and bootstrap
followed in [[CORE36]], [[CORE40]] and [[CORE41]]. Since [[CORE44]] it is the only path: there is no
interactive transaction, no `withContext` and no `executor` marker.

- **`definePreparedResource({ table, record, ... })`** (`src/storage/definition.ts`) infers the table from
  `table`. `RecordShape` makes every `record` key a public column of that table with a compatible type,
  so an unknown, secret or mistyped column is a compile error at the call. `computed` (a SQL expression
  over the stored row, e.g. the completion CASE) and `prepare` return values keyed and typed by column.
  Every hook is synchronous and DB-free. Prove each new call-site rule in
  `src/storage/definition.typecheck.ts`: an `@ts-expect-error` with a positive sibling, seen red.
  - **A table without `deleted_at` is hard-lived** ([[CORE40]] P4: `agents`, `api_keys`): the core adds no
    `deleted_at IS NULL`, the default operations are `list, get, create, update`, and listing `delete` throws.
    There is no `softDelete` flag on this path; the schema decides.
  - **A write field that is not a column is a hook input only** (P5): the core writes only `COLUMN_KINDS`
    keys, so `agents`' `disabled` drives `disabled_at` in `computed` and is never stored.
  - **`string_array` is a full column kind** (P6): Postgres binds `cast($n as text[])`; D1 stores JSON text
    (the runtime encodes a JS array) and `recordJson` renders it as `json(col)`, so an event's `after` holds a
    JSON array on both engines. Its column type is the decoded `string[]`, so a record typing it `z.string()`
    does not compile.
  - **A nullable `boolean` renders `null` in `recordJson` on D1** ([[CORE559]] 559.19; it rendered `false` through
    `iif` before). Nullable booleans arrive with custom and extension fields; pin `null`, not `false`, in an event's
    `after` for an unset one.
  - **A `json` column on D1 is decoded on every path separately** ([[CORE318]], `additional_props`): the generic
    write encodes the object as JSON text (`columnsOnly`), and the record read (`toRecord`), the event embed
    (`json(col)` in `recordJson`) and any hook that reads the before row as data (the contact-merge fill) each
    decode on their own. One missing decode leaves the other paths green, so prove each with its own absence
    mutation (`knowledge/specs/033-CORE318-property-bag/RESULT.md`, M4a, M4b, M7). A `json` column is not a
    filterable or sortable kind. A column added to the shared `Database` type with a database default is optional
    on insert, so the parked Postgres insert sites compile with no Postgres migration.
- **`TenantOperation.prepare` may be async** ([[CORE40]] P8): `run()` awaits it inside the try that
  maps errors. Use it only for work that cannot be a hook, such as hashing a minted secret.
  `PreparedEnv.randomBytes(n)` is the injected random source beside `now` and `newId()`
  (`AppOptions.randomBytes`, default `crypto.getRandomValues`), so a unit that mints a secret is
  deterministic in golden runs. The plaintext rides only in the result's `decode`, never in a statement, an
  event or a log.
- **There is one tenant operation shape** ([[CORE44]] P4). `run()` in `src/rest/app.ts` executes it through the
  binding from `createApp({ storage })`, which every composition must pass (the type requires it). Storage errors
  go through `mapStorageError`; anything it does not recognise passes through and is masked as `500`:
  - a foreign-key failure is `invalid_reference`;
  - drift, and a unique-index failure inside a unit (only a racing D1 writer can cause it), are `409 conflict`;
  - the cap is `set_limit_exceeded`;
  - a foreign organisation is `403 organization_forbidden`.
- **Generic writes compose three statements:** the mutation, `eventStatement` (an INSERT…SELECT that
  renders `after` from the stored row and is gated on the mutation having applied), and a result select
  gated on the event existing. Event `after` is therefore the stored row, never a recomputation.
- **An empty patch is a no-op** (existence check only, no event); **a same-value patch is a real update**
  (event, new `updated_at`; spec D22). A resource whose update requires at least one field refuses `{}` in its
  `override.update`, after the strict body parse and before the existence read (`400 validation_error`, so `{}` on
  an unknown id is `400`, not `404`); reference `packages/api/src/resources/forms.ts` ([[CHN420]] 420.26).
- **A plan-phase uniqueness check uses the unique index's own collation** (`name = ? COLLATE NOCASE` for a
  `NOCASE` index), never a JS `toLowerCase()`: `NOCASE` folds ASCII only, and a JS fold would refuse non-ASCII
  variants the index accepts. Pin one non-ASCII case in the test ([[CHN420]] 420.28).
- **The application owns every timestamp, on both engines** ([[CORE36]] D2). A unit stamps `created_at`,
  `updated_at`, `deleted_at` and its events' `created_at` from its one injected `now`. Postgres has no
  `set_updated_at` trigger any more (migration 006), so a writer that does not set `updated_at` leaves it
  unchanged. Never write `now()` in a program.
- **`references: { col: { table, live? } }`** (principals, companies, contacts; custom objects' reference fields,
  [[CORE315]] D21). `ReferenceTarget` is a discriminated union: a built-in table, whose kinds `referencePredicates`
  reads from `COLUMN_KINDS`, or ``{ table: `${string}__c`, custom: true }``, which always has `organization_id` and
  `deleted_at`; never let a `__c` name reach the built-in arm ([[CORE541]] review). The plan read
  (`400 invalid_reference`) and the commit guard use one predicate: id, plus `organization_id` when the
  target has it, plus `deleted_at IS NULL` when `live`. A create becomes `INSERT … SELECT … WHERE EXISTS`, an
  update gets an extra `WHERE EXISTS`; on D1 a vanished reference makes the write a no-op and the gated event
  and result turn it into drift (`409 conflict`, not `400`: a target soft-deleted between plan and commit, [[CORE775]]
  775.6). For a non-live entry the database's own foreign key also answers `400 invalid_reference`, so dropping the entry
  changes nothing a REST test sees: pin the `references` entries on the definitions (`declarations/builtin.test.ts`).
- **`conflicts`** (extension 5): refusals decided from extra plan reads, such as a company domain or an
  identity address that is already taken. It returns `{ read, refuse(row | null) }` pairs. It is synchronous
  and DB-free, it gets the prepared (normalised) values, and it runs after the reference checks. The partial
  unique index is the commit-time re-check; a unique failure inside a unit maps to the retryable
  `409 conflict` ([[CORE36]] P4).
- **`override`** replaces a generated action with a concrete program. Its input is `{ after, limit, filters }`
  for list, the id for get and delete, the body for create, and `{ id, body }` for update. The cascades
  (`src/identity/cascades.ts`) are the `override.delete` of companies, contacts, tasks and notes. `get` with
  `include=associations` goes to `getWithAssociations` (`src/associations/embed.ts`), **not** to `override.get`
  (`src/registry.ts`); no associable resource has an `override.get` today, and one that adds it must route the
  embedded view through it too ([[CORE74]] review).
- **An update whose new value depends on the stored row** (a delta such as `add_scopes`/`remove_scopes`)
  passes `merge(before)` to `updateOperation` (`src/storage/crud.ts`) from an `override.update`; never read the
  row yourself and then call the generic update, which reads again and loses a concurrent write. `merge`
  runs in `build` on the one `before` row whose `updated_at` stamp guards the UPDATE (drift → `409
  conflict`); returning `null` is an empty patch (no UPDATE, no event, the row as read, with no derived
  fields: a resource with `derived` must add them before reusing `merge`). Validate the body in the
  override at prepare time, before any read, so a bad delta for an unknown id is `400`, not `404`, and
  call `updateOperation` without `merge` when no delta key is present so the generic path and its goldens
  stay byte-identical. Reference: `updateAgentOperation` in `src/resources/agents.ts` ([[AGT186]] D5–D7).
- **Multi-statement units re-assert their plan at commit** ([[CORE36]] D4). On Postgres the org writer lock
  makes the plan authoritative; on D1 nothing does, so:
  - `assertStep(qc, cond)` aborts the unit as drift when `cond` is false (D1: an insert into the always-empty
    `unit_assertion` table with the named CHECK `unit_assertion_holds`; Postgres: `select cond as holds`);
  - `exactly(qc, step, n)` requires the step to touch exactly `n` rows (D1 adds an assertion on
    `changes() = n`, which must immediately follow the step);
  - **a set write is three guards:** restrict it to the PLANNED ids (`memberOf(qc, table, 'id', ids)`), wrap it
    in `exactly(n)`, then `assertStep(not exists <live row still matching the predicate>)`. The count alone
    misses a swap (one planned row gone, one unplanned row added): the unplanned row changes with no event.
    The set guard alone misses an addition. See `cascades.ts` and `merge.ts` ([[CORE36]] review).
  - **A statement that inserts no row resets D1's `changes()` to 0**, and so does a holding assertion. Never put
    an `appliedPrev`-gated statement (such as `eventStatement`) directly after an assertion. Gate it on an
    `exists (event id)` instead, or rely on the `exactly` before it.
    A delete-and-insert of a child list counts: a list replaced while empty deletes nothing. Put the parent's
    guarded UPDATE (which always changes one row) last before the event (`connections.update`, [[CHN409]] 409.10).
  - **A dependent write on a second resource rides the parent's guard.** When a resource's update or delete also
    writes a row only it may write (a form's agent principal: `forms.update` renames it, `forms.delete` disables it),
    splice the dependent UPDATE right after the parent's guarded mutation, gated on `changes()` of that mutation, then
    its event, then the parent's event; allocate the dependent event's id first so ids sort in write order. The parent's
    stamp is the one guard, which holds only because every other writer refuses the row (`409 form_principal` in
    `agents.update` and `api_keys.create`, decided from the plan read before any write). Emit the dependent event only
    when the row really changes (`packages/api/src/resources/forms.ts`, [[CHN423]] 423.8, 423.14).
    Find the parent's mutation by its step label (`first-mutation`), never by position: once child-list writes run
    before the parent's UPDATE, `steps[0]` is a child delete ([[CHN424]] 424.13).
  - **Check-then-write belongs inside the batch, not before it** ([[CORE245]], `packages/storage-d1/src/control-store.ts`).
    A guard read in its own query and acted on in a later `batch()` is a race: a concurrent writer lands in between.
    Put the guard in the write (`insert ... select ... where not exists (live same email)`), make the dependent row
    conditional on it (the audit row as `insert ... select ... from invitations where id = ?`, so it exists only if the
    change did, with `changes() = 1` of that update in its `where`: a guard on the value written alone, `accepted_at = ?`,
    also holds for a concurrent writer that wrote the same millisecond, which gave two `invitation.accepted` rows once statements
    really overlapped, #343, OPS340). The same hole opens with a guard on the *read stamp* (`updated_at = ?`):
    a racer that writes the same `now` leaves the stamp matching, so the dependent audit insert still needs
    `changes() = 1` of the update (`revokeApiKey`, [[CORE328]] review, with a `racing` test that sets the same
    instant). Read `meta.changes` of the guarded statement for the outcome. A guarded **delete** with an audit row runs the conditional audit insert *before* the delete (afterwards there
    is no row to select `detail` from) and uses that insert's `meta.changes` as the found signal (`deleteOAuthClient`,
    [[CORE623]] 623.26). Set-based changes go the same way
    (`update ... where role = 'owner' and <live>` rather than reading ids first). `reissueOwnerInvitation` still reads
    the live owner invitations before its batch (acceptable for a single-operator bootstrap; not for [[OPS249]]'s
    `owner-reset`).
  - **A write that spans the control and CRM databases reads control, then CRM, then writes one control batch, and
    bounds that batch against what the CRM read could not see** ([[CORE289]], `runAuthSweep`). Deletes of rows that
    may be created concurrently take a `created_at < <instant taken just before the CRM read>` bound (a session minted
    by an acceptance that commits mid-sweep survives); deletes justified by a condition that can flip re-check it
    inside the delete statement (the keeping-invitation clause), never only in the earlier read. A failed read or
    batch writes nothing; the next tick retries. Bind id lists across the two databases as one JSON array
    (`json_each(?)`), chunked, never one `?` per id (D1's 100-parameter cap). Count deletions by re-reading: D1's
    batch `changes` include FK cascades.
  - **A compare-and-set `UPDATE` that matches no row does not fail a `batch()`.** To learn whether it applied,
    follow it with a `result` step gated on `appliedPrev`. A cursor moved this way, with the rows it covers made
    idempotent by a unique pair `ON CONFLICT DO NOTHING`, guarantees "each row once, the cursor never moves back".
    It does not guarantee "the cursor ends at the newest page": a shorter overlapping page applied first wins and
    holds the cursor until the next run converges. State test obligations that way
    (`packages/api/src/webhooks/dispatch.ts`, `knowledge/specs/007-API219-webhook-dispatch/RETRO.md`).
  - **A compare-and-set on a JSON-array column matches the text read, so every writer must canonicalise.** The
    connector record's guard (`consented_scopes IS NULL` or `= <JSON of the list read>`, `expect: 'affected'`) holds
    only because the list is sorted and written with `JSON.stringify`; a writer producing other text makes the guard
    drift on every request. The loser of a race rolls back with no event and re-reads once. Test drift from `NULL` and
    from a stored value (`packages/api/src/auth/agent-principals.ts`, [[CORE666]] D8, row 666.30).
- **Sets cost a constant number of statements** ([[CORE36]] D5). Bind a set as ONE parameter with
  `jsonRows(qc, alias, columns, rows)` (D1 `json_each`, Postgres `jsonb_array_elements … with ordinality`), and
  emit its events with ONE `eventSetStatement` (ids and `before` in the parameter, `after` rendered from the
  stored rows). The statement-count test compares a set of 1 with a set of 10 on both engines. Current
  counts: company and contact delete 9, merge 12, resolve 7 on Postgres and 6 on D1. A program whose statements
  depend on which sets are non-empty (`resolveProgram` since [[CORE408]]: contacts, fresh identities, promotions)
  still binds each set as one parameter, so a caller that chunks input (capture's `captureChunks`) budgets only the
  binding's `maxSetSize` (100 items per set read), not statements or parameters. Prove it with one chunk at the cap
  where every set is non-empty ([[CORE417]], 417.7).
- **A field's meaning is described in more than one place.** The `schema.get` catalog (`src/schema/catalog.ts`), the
  resource record's zod `.describe()` (`src/resources/<name>.ts`) and an update operation's input zod each carry
  text that agents read. A cycle that changes what a field does updates all of them (`rg` the old text); [[CORE417]]
  updated only the catalog and took a review round to fix the other two.
- **Contacts, companies, deals and tasks are declared once** (`packages/api/src/declarations/<table>.ts`, [[CORE554]]).
  Their record, create and update schemas, column filters, sorts, update refusals, filter notes and `CATALOG` entries
  are derived from the declaration (`declarations/builtin.ts`); edit the declaration, never the resource file's zod.
  A field has two texts: `description` (the `schema.get` catalog) and `apiDescription` (the OpenAPI/MCP `.describe`),
  because they differ on the wire today. Wire order is not field order: the list's sorts and option-carrying filters
  come from the declaration's `sorts` and `filterOrder` lists, and a reorder is a wire change. Hand-written hooks
  (delete overrides, custom filters, derived fields, `prepare`, the deal aggregate) stay in the resource file. A value
  both a declaration and a hook need (an enum's values) is one exported const tuple beside the declaration
  (`TASK_STATUSES`, `DEAL_STATUSES`), never a second literal. `drift.integration.d1.test.ts` holds each declaration
  equal to the D1 migrations, and a test holds its derived kinds equal to `COLUMN_KINDS`. Every other built-in keeps
  its hand-written definition.
- **Concrete programs are `Program<T>` plan/build pairs** (`src/identity/program.ts`) with namespaced read
  keys (`resolve:`, `own:`, `merge:`), so [[CORE25]] can compose them later. `resolveProgram`,
  `ensureOwnProgram` and `mergeOperation` are the worked examples. **Composing one program into another**
  (`recordMessages` in `src/messaging/capture.ts`, [[CORE68]]): spread the inner `reads` into the outer's; in
  `build`, call the inner `build`, drop its `result` step and put its steps first (its events precede yours);
  `unit()` allows one `first-mutation` and one `first-event`, so label your own first INSERT and first event only
  when the inner program emitted no steps; the outer has no `result` step when `build` already knows the answer
  (`decode` returns it). Read what you need (`own`, say) through your own namespaced read, not the inner
  program's internal rows. Keep the statement count constant by emitting every set statement even for an
  empty set; filtering empty sets out changes the shape per chunk (M12).
- **Every unit runs as a `StorageIdentity` with a required `kind`** ([[CORE41]] C1). Composition code picks it, never
  request input:
  - `tenant` (`actorId`, `organizationId`): Postgres RLS role plus the org writer lock when it mutates; D1 refuses a
    foreign organisation before SQL;
  - `account` (`actorId`): a signed-in user's own cross-organisation **reads** (`me.get`). Postgres service role; a
    mutating account unit is refused with `StorageError` before SQL on both engines;
  - `internal` (`organizationId: string | null`): API-key auth, lookup, first sight, the directory, bootstrap.
    Postgres service role; the writer lock only when it mutates **and** names an organisation (a non-UUID is refused
    before SQL). D1 admits its own organisation or `null`, nothing else.
- **On Postgres the plan reads of an unlocked internal unit are not one snapshot** ([[CORE41]] review). With no writer
  lock (`organizationId: null`), each plan read is its own READ COMMITTED statement, run one at a time in insertion
  order. A concurrent commit can land between two reads. So order them so that every interleaving reads as a
  consistent state: first sight reads the **email before the subject**, because a winner commits both together, so
  "email held" implies a later subject read sees the winner. Reading the subject first misreported a same-subject race
  as `409 account_conflict` (found by the 20-trial concurrency suite). The commit-time guards (an `assertStep` on the
  row you meant to create, `expect`, `exactly`) are what make such a unit safe; the plan is only a hint. If two reads
  cannot be ordered safely, make them one statement.
- **A unit that runs inside sign-in retries drift once; webhook units do not** ([[CORE41]] P7, P8). First sight
  reruns as a read-only recheck (winner → login; email held → `409 account_conflict`; neither → `409 conflict`),
  and repair reruns the same unit with a fresh plan. A recheck that cannot write cannot loop. Reconcile and refresh
  map drift to `409 conflict` and let Svix redeliver.
- **Testing on both engines:** see `writing-tests` section 3 (engine in the file name: `.postgres.test.ts` / `.d1.test.ts`, a shared `.suite.ts` body; no flag or `skipIf`).

## The service context and tenancy

Every operation runs as one prepared unit under a storage identity carrying the actor (user or agent principal),
and, for tenant units, the organisation. The granted scopes are checked by `run()` before the unit. Tenancy is the **organisation**. The scoping wrappers in
`packages/db/src/tenancy.ts` (exported from `@vibase/db`) are the only code that sets role or session config:

| Wrapper | Use |
|---|---|
| `withOrganization(db, { principalId, organizationId }, fn)` | The default. Validates both ids (throws `TenancyContextError`, codes `missing_organization` / `missing_principal` / `invalid_id`) before opening a transaction, sets `app.organization_id` / `app.principal_id` with `set_config(…, true)`, then `SET LOCAL ROLE vault_authenticated`. |
| `withServiceRole(db, fn)` | `SET LOCAL ROLE vault_service` (BYPASSRLS), no tenant context. Auth lookups and cross-tenant maintenance only. |

The app connects as `vault_app` (`LOGIN NOINHERIT`, a member of both roles, no privileges of its own), so
a query outside a wrapper fails with `42501`. `vault_authenticated` has no `DELETE`/`TRUNCATE` anywhere,
only `SELECT, INSERT` on `events`, and nothing on `api_keys`. `vault_service` has `SELECT, INSERT, UPDATE`
(events `SELECT, INSERT`), no `DELETE`, and nothing on Kysely's tables.

Programs never call the wrappers or touch a transaction. The Postgres runtime picks the wrapper from the unit's
`StorageIdentity`: `withOrganization` for `tenant`, `withServiceRole` for `account` and `internal`. Only enterprise
packages and tests import `@vibase/db` (invariant 10); seeds run under `withServiceRole`.

- **Do not use a plain `db.transaction()` because "RLS isn't wired yet".** The role and gate exist; bypasses
  that rely on future-you remembering to switch back are dead on arrival.
- **Org-required operations guard first, then execute.** Return one consistent error shape and status for "no
  active organisation" across the whole API (decide it once in the first API cycle; the predecessor ended up with two
  shapes by route family and regretted it).
- **Keep tenancy transactions short** and never hold one across a storage call (see `hyperdrive-pg-rls`).

### Tenancy per engine ([[CORE35]] D6, D18)

| | Postgres (multi-tenant, cloud and enterprise) | D1 (single organisation, self-hosted MVP) |
|---|---|---|
| Boundary | `organization_id` is the RLS gate | the database itself |
| Enforcement | RLS in the same migration that creates the table; only the scoping wrappers set role or session config | `organizations.id` references the singleton deployment marker; every tenant table has a foreign key onto `organizations`; D1 always enforces foreign keys, so a second organisation cannot be stored |
| Shared programs | write `organization_id` | write `organization_id` too, but no D1 guarantee depends on it; RLS is not emulated |
| Foreign identity | refused by RLS (`42501`) | refused before any SQL by the storage layer |

Every tenant table on either engine also carries `user_id`/actor attribution.

## Principals and scopes

Agents are first-class principals with their own identity, credentials and **scopes** (which channels,
which contacts or companies, read vs. suggest). Every registry entry declares the scope it needs and the
service context enforces it, so scope checks are written once.

- **One Bearer credential per request, dispatched by shape** ([[CORE3]] D6, `src/auth/middleware.ts`).
  Routes are shared by users and agents, so there is no "one auth kind per route". The scheme is matched
  case-insensitively (`bearer` works). No cookies are read.
  - A JWT-shaped token (three base64url segments) goes to the `UserAuthenticator` seam. With no
    authenticator configured, it is `401`. The real authenticator verifies the token with no network call
    (`AuthAdapter.verify` returns a failure reason, which the single 401 log line carries; the response is
    always `401 invalid or expired credentials`). It then looks up the user (SELECT only), provisions it
    on first sight, resolves the organisation and derives scopes from the role.
  - **The authenticator never throws for organisation problems**: it cannot know the operation kind. It
    returns `organizationId: null`, and sets `organizationForbidden` when the token's organisation claim is
    unusable (unmapped role, a newer soft-deletion in the copy) or the header contradicts it. `run` turns that
    into the 403 (see the order above). **One exception, D1 only** ([[CORE36]] D19, [[CORE41]] P13): a D1 serves
    one provider organisation, so a token claiming another `(provider, externalId)` than the binding's
    `authProvider`/`authOrgId` is `403 organization_forbidden` right after `verify`: no lookup, no fetch, no SQL.
    That decision is about the deployment, not the operation. The webhook acknowledges a D1 delivery for another
    organisation `200` with no fetch. Golden names it as the one engine difference.
  - A user's active organisation is the token's `o` claim; `X-Organization-Id` is only a cross-check, compared
    case-insensitively for users and agents (the [[CORE2]] upper-case-UUID lesson).
  - Anything else is an API key: `vk_` plus 32 random bytes in base64url, stored as SHA-256 hex, looked up
    in one internal unit (`apiKeyAuthOperation`, hashed before the unit) together with its agent. Revoked keys,
    expired keys (`expires_at <= now`, compared in the program against the injected clock) and disabled agents all
    return the same `401 invalid or expired credentials`.
  - An agent that sends an `X-Organization-Id` other than its own gets `403 organization_forbidden`.
  - A 401 logs at most an 8-character token prefix, once (the middleware logs an authenticator's 401;
    authenticators don't log their own).
- **A user's scopes come from their role on every request; they are never stored** ([[CORE3]] D8).
  - **Every declared scope needs a row in `SCOPE_POLICY`** (`src/auth/roles.ts`: `{ member, agentGrantable }`).
    A catalog test requires the policy's keys to equal `registry.declaredScopes()` exactly, so a cycle that
    declares a scope fails CI until it decides both flags in the same change. Owners hold every declared
    scope. A scope without a row is held by no member and granted to no agent (fail closed).
  - **A new declared scope is not in a remote Clerk instance until `setup:remote` runs there** ([[OPS65]]):
    `scopes_supported` advertises it at once, and `vibase login` requests every advertised scope ([[API6]] D19).
    Name the mirror run as owed for each env in the retro and SPRINT.md (`events:read`, [[API214]]).
  - **A new scope also goes into the Clerk dev instance by hand** (decision 481.1): define it in the dashboard (OAuth
    applications > Scopes) as Advertised and add it to Settings > "Allowed scopes for dynamic clients", else
    `e2e:mcp-oauth` leg 2 fails with `InvalidClientMetadataError: Invalid scope requested`.
  - Human-only scopes (`agentGrantable: false`) are never granted to an agent; bootstrap refuses them.
  - **"Not a default grant" covers every place Vibase picks scopes the owner did not name** ([[CORE261]]
    review round 1): Clerk setup's C7 `default_scopes`, Better Auth's `clientRegistrationDefaultScopes`, the
    bootstrap default agent (`bootstrap.ts`, `bootstrap-workspace.ts`), and the `/mcp` 401 challenge's `scope` hint
    (`discovery.ts`: spec-following MCP clients request exactly that value). All four use
    `defaultGrantScopes(declared)` (`src/auth/roles.ts`, list `NOT_DEFAULT_GRANT`); `scopes_supported` and the
    registration allowed list stay on `grantableScopes`, so the scope can still be named. A new such scope is one list
    entry; grep `grantableScopes(` for any new default-picking site. Better Auth 1.7.22 stores a registered client's
    scopes as default ∪ allowed and, given no scope, authorizes the whole ceiling; so `endpointGate` (`packages/auth/src/auth.ts`)
    fills an `/oauth2/authorize` scope that is absent or blank with the registration default list (`registrationScopes(...).defaults`,
    one source) before the library reads it, for every client and both session states; a named scope is never touched (#330).
    **Authorize has two parameter sources:** Better Auth 1.7.22 accepts `/oauth2/authorize` as GET or form POST and reads
    only the body on a POST, so a before-hook that rewrites authorize parameters returns `{ context: { query } }` on a GET
    and `{ context: { body } }` on a POST (never mutates `ctx.query`), and a test covers each; otherwise a form POST
    bypasses it ([[CORE330]] review round 1).
- **Owner-granted resource authority** ([[AGT8]] D1, D30, D31; shipped in cycle 1): three actions,
  `<resource>:read`, `<resource>:request_approval`, `<resource>:write`. Write includes request_approval; read
  stays independent. A user or agent with target write authority can approve. Do not reintroduce a
  human-only decision scope or a separate mutation catalog.
  - **Closure, then intersection, in the authenticators** (`closeScopes` / `ScopeSet.closed`, `src/scopes.ts`):
    every list is closed under `write => request_approval` before it is met with another (token, owner cap, role,
    agent-grantable), so a request_approval token over a write cap proposes only. The sites are the API-key branch
    of `authMiddleware`, `meet` in `workspace-authenticator.ts`, `scopesForRole`, and the test stand-in
    authenticator. `ScopeSet.parse` stays exact and requirement checks stay exact; a new credential path must
    close its set, or a write-only principal cannot propose. Stored grants are never expanded. A list computed
    *for* a token (an account's sign-in bound, `approvalBound` in `src/auth/agent-principals.ts`,
    [[CORE662]], [[CORE673]]) closes the same way against the declared set before it meets anything: met from the record's literal
    scopes it drops `x:request_approval` that the agent holds live through `x:write`, and a refusal hint then advises a
    sign-in that cannot help.
  - **`read ⇒ read_metadata` closes only against the declared set** ([[API518]] P1): `closeScopes(list, declared)`
    adds `x:read_metadata` for `x:read` only when `declared` contains it, and adds nothing with `declared` absent.
    The grammar has no resource list, so an ungated rule would put `contacts:read_metadata` into every set.
    `write ⇒ request_approval` needs no `declared`. Since [[API516]] the test stand-in (`test/user-auth.ts`) closes
    against `createVibaseRegistry().declaredScopes()`, as production does; a stand-in that closed without `declared`
    would refuse every `messages:read` caller on the lowered reads, and would hide any closure gap. A new test
    authenticator closes the same way.
  - **A definition's read action** ([[API516]] D7): `readAction` (`'read' | 'read_metadata'`, default `read`) beside
    `scopeResource`, read only through `readActionOf(def)` (`resources/define.ts`). List, get, aggregate, the
    association endpoint type, `Registry.eventTypes()`'s `EventTypeDecl.action` and schema `read_scope` all derive from
    it; `messages` and `threads` declare `read_metadata`. A requirement that guards content, authored inputs or sending
    names `messages:read` explicitly and never derives from the definition ([[API514]] D8).
  - **Stored agent scopes become a set only through `agentScopeSet(registry, stored)`**
    (`webhooks/crm-reads.ts`, [[API518]]): it applies the well-formed filter first, so one bad stored scope never
    throws a dispatch, and then closes against `registry.declaredScopes()`. Dispatch, the sender and the webhook
    operations use it. A new check that `ScopeSet.parse`s stored scopes itself skips the closure, and nothing errors.
  - **The scope grammar has five copies** (`scopes.ts`, `auth/scope-areas.ts`, `webhooks/operations.ts`,
    `webhooks/crm-reads.ts`, `server-d1`'s `ui/consent-model.ts`). A new action widens every one; find them with
    `git grep -nE "request_approval\|write|'request_approval'"`. A filtering copy that misses the action drops the
    scope without any error. Once a scope string is valid grammar but undeclared, it is refused as `unknown scope`,
    not `invalid scope`.
  - **Text Vibase composes from stored rows follows the caller's read scope, value by value.** `request_approval`
    implies nothing about `read`, so a summary, label or subject that `create` reads from a target record and returns
    to a proposer is a read of that record: use the stored value only when the proposer holds the target resource's
    read action (`readActionOf`), else name the record by its id ([[AGT588]] D8, rulings 588.31 and 588.34,
    `packages/api/src/action-requests/summary.ts`). A spec that interpolates stored values into a response names the
    scope each value needs.
  - **Every tenant operation that is not a GET declares `proposal`** (`{ eligible: true, target?, alsoRequires? }`
    or `{ eligible: false, reason }`); `Registry.register` refuses one without it, and `proposal.test.ts` pins the
    eligible list. A generated resource that must not be proposed sets `notProposable: '<reason>'` on its
    definition. An eligible operation must take a `write` scope and run inline (no `after`, `objects` or `d1Only`).
  - **An operation whose authority depends on its input** (the `action_requests` decision commands) carries
    `scope: null` plus `authority`, and checks the target's scope inside `prepare`, naming it in the 403. The
    executor skips its scope check for such an operation, so every path in `prepare` must check before it
    builds anything.
  - **Plan reads in `prepare`**: `prepare(env, input, ctx)` gets `ctx.read(program)` (a read-only unit on the
    request's storage identity), and `replanOnDrift: true` makes the executor plan and run once more on
    `UnitDriftError`, then `409 conflict` (D28). A retry around a unit that can **create an identity** (a capture unit
    resolving a new address) must also retry a unique-index `StatementFailed`: two racing first writes both insert the
    identity, and the loser fails on the unique index before the commit-time assertion can report drift
    (`packages/api/src/forms/submission.ts`, [[CHN428]] 428.12).
  - **Composing another operation's program into one unit** (approval, `action-requests/operations.ts`): build
    the target's `PreparedOperation`, take its reads and steps, demote its `result` step, and gate your own
    transition on the target's event rows existing (`count(*) from events where id in (...)`), so a target whose
    guarded statements no-oped leaves no decision. **A D1 unit cannot write a value derived from its own result
    select**: the batch is fixed at build time, so record what the build knows (the target's event receipts),
    not the target's response body.
- **A resource write outside its prepared program** (a module-local `update`/`insert` on `agents` or `memberships`,
  [[OPS392]] 392.16) is acceptable only when the unit guards it by its snapshot values (a drifted row aborts the
  whole unit), emits its today-shaped event gated on the write (`eventStatement`), and has an `assertStep` that the
  event row exists, so a write that no-oped leaves no event and a missing event aborts the unit.
- **A provisioner that creates a parent and a child on first sight** (`src/auth/first-sight.ts`, [[CORE41]] P7): any
  network call (the profile fetch) and normalisation **before** the unit. Then plan-read every unique key the insert
  can collide on, insert the parent with an app-minted id, the child with `ON CONFLICT DO NOTHING`, and
  `assertStep` that the child row for the natural key carries **this** parent's id. A race loser inserts nothing,
  fails the assertion and drifts; the whole unit rolls back, so no orphan parent remains on either engine. No key lock.
- **Error classes live in a leaf module** (`errors.ts`, or the seam's own module such as `auth/adapter.ts`),
  never next to their main thrower. `AuthFailure` once sat in `user-authenticator.ts`, and `first-sight.ts`
  imported it back, an import cycle; it now lives in `auth/adapter.ts` beside `VerifyFailure` ([[CORE27]] P12).

## Every write emits an event

A write appends an event row (`task.created`, `contact.updated`, with `before` and `after`) to the `events`
table **in the same transaction**. Hooks, webhooks, the agent cursor and the audit trail all read that one
table. Because the event commits with the write, a crash between commit and delivery cannot lose it (the predecessor's in-memory after-commit kick could, and needed recovery crons). Commands emit through the same outbox.
`before`/`after` scalars into a jsonb column need `JSON.stringify` (see `db-schema-and-migrations`).
Writes that are not resources are the named exceptions below.

### Writes that emit no event

This is the full list behind AGENTS.md invariant 5 (it has no count: it grows by spec decision). A write may
skip the event only when it is not a resource and a row here names it. A new exception needs a spec decision
and a new row here. If such a write has a tenant-visible consequence (a membership, a connection's status),
that consequence still emits its event.

| Write | Who writes it, and the limits | Decision |
|---|---|---|
| Identity bookkeeping: `principals`; `users` on first sight, on a provider profile refresh and on invitation acceptance; `users.auth_provider`/`auth_subject` re-pointed to the new provider by the hq auth migration's apply (`auth:migrate:remote apply`, one guarded unit that also writes the events of the memberships and agents it touches); the CRM `deployment` row's `auth_provider` moved from the snapshot's value to `better-auth` by the same unit, guarded by that value, `auth_org_id` unchanged (D14); `auth:migrate:remote revert` is the inverse unit (users and relinked agent accounts back, marker back to `clerk`, guarded by the value apply left; `agent.updated` and `membership.deleted` events as `system`; nothing in `CONTROL_DB`) ([[OPS394]]) | the identity paths; the migration's apply and revert | [[CORE3]] D12, [[CORE41]] P11, [[CORE287]] P3, [[OPS250]] D13, D14, D8 ([[OPS392]], [[OPS393]], [[OPS394]]) |
| Channel machinery tables: subscriptions, sync state and cursors | the channel adapters | [[CHN5]] D22 |
| The provider-id maps `message_sources` and `thread_sources` | capture | [[CORE25]] D17 |
| Whatever the dev/ops `bootstrap` script writes | `bootstrap` only | [[CORE15]] |
| Execution lease columns: `action_executions.attempts`, `next_attempt_at`, `lease_until`, `lease_token`, `dispatched_at`, `last_error_code`, and the `queued`/`claimed` status they move between | claim, dispatch stamp, retry scheduling and lease recovery, without changing `updated_at`. Creation and the final outcome of an execution, and the linked request's `executed`/`failed`, are resources: they emit `action_execution.created`, `.completed`, `.failed` and `action_request.executed`, `.failed` | [[AGT8]] D56 |
| The D1 full-text search indexes (`<table>_search` FTS5 tables) | triggers on the base table only, never a program, an operation or a script | [[CORE194]] D5 |
| `messages.content_sha256` reset to NULL on every row (the capture fingerprint, never exposed, [[CORE574]] P3). **The rule: any release that changes what the pipeline stores as a message's subject, sender or rendered body (a mapper change, a character rule) resets the fingerprints in a migration of that release**, so messages stored before it still match later copies (a NULL fingerprint is "existing", [[CORE574]] D6). The migration lifts the `messages_append_only` guard for this one `UPDATE` and recreates it | the release's migration only (`0029_reset_content_sha256.sql`); no program, operation or script | [[AGT588]] D5 ([[CHN193]]) |
| The CRM reference tables `identity_kinds`, `channels`, `message_kinds`, `interaction_kinds` and `connection_providers`: instance-wide reference data (no `organization_id`, no attribution) | their rows are seeded by the CRM genesis ([[CORE758]] D3) and only genesis (later, a migration) changes them: no operation, program, script or `bootstrap` writes them and no operation reads them; test kits never empty them (`clearD1` keeps their rows, from the one list `CRM_REFERENCE_TABLES` in `@vibase/storage-d1/test`, which the conventions test also reads) | [[CORE721]] D13, [[CORE773]] D11 |
| The control-plane database `CONTROL_DB` | see below | [[CORE259]] |

**The control-plane database.** Its tables are deployment-scoped (one control database per deployment; the three
secret tables, `webhook_secrets`, `connector_settings` and `connection_credentials`, each carry an
`organization_id`, as `control_deployment`, `invitations`, `api_keys` and the other `webhook_*` tables do), emit no
CRM event and sit outside the `updated_at` rules. The binding is named only by composition, `bootstrap` (and its
`owner-reset` twin), `vibase-server owner-reset` ([[OPS307]]), the control store and the release tooling
(binding-to-directory mapping; tracker reads in the local `release:check` only, [[OPS260]])
(`control-boundary.test.ts`, [[CORE259]] D5). No program and no operation reaches `CONTROL_DB` itself; it may call a
port that composition builds from the control store (the Gmail settings loader, the credential store; [[CORE758]] D8).

- **`auth_*`**, the built-in auth provider's tables (control migration 0001, [[CORE259]]; the CRM copy from
  0018 is dropped by CRM 0019, [[OPS260]]). The `auth_` prefix is reserved and hidden from schema discovery
  ([[CORE243]] D5). Their only writers:
  - Better Auth's handler at `/auth`;
  - `bootstrap`'s idempotent seed of the first-party `vibase-cli` client and its two resource rows, through
    Better Auth's own adapter in-process, never hand-written SQL ([[CORE283]]);
  - the same Better Auth instance's in-process reset request behind an owner-issued reset link
    (`issueResetToken` in `@vibase/auth`, writing the verification row, [[CORE288]]). Its second caller is the
    operator command `owner-reset`, which composes the same instance in the operator's process against the
    remote control database ([[OPS307]]);
  - the control store's `revokeSubjectCredentials`: one control batch of hand-written deletes of a removed
    member's `auth_sessions`, `auth_oauth_access_tokens`, `auth_oauth_refresh_tokens` and `auth_device_codes`
    with its `user.sessions_revoked` audit row, atomic with it ([[CORE288]]);
  - the control store's repair sweep `runAuthSweep` (the one-minute rail cron on `better-auth`): one control
    batch of hand-written deletes of the credentials of linked subjects without authority, created before the
    sweep's CRM read, and of stale unlinked `auth_users` rows ([[CORE289]], [[CORE259]] D10); on every sweep, in the
    same batch and capped at 500 per table oldest first, it also deletes device codes past `expires_at` and
    dynamically registered clients never used (`user_id` and `reference_id` null, not a first-party id, over 7 days
    old, no token or consent names them; [[CORE577]] D20). It writes no
    `control_audit` row and nothing in the CRM database; its counts are read-only `SELECT`s from the two
    status commands;
  - Better Auth's own adapter inside the `/auth` before-hook, narrowing an agent account's pending device code (`auth_device_codes.scope`) when the device page claims it and again at approval, to its scopes met with its record in
    the CRM (read live through the `approvalBound` port, closed on a failing read). No event, no `control_audit` row (machinery that grants nothing: the token only lists what the record already holds); the consent page's
    narrowing (an agent account to its record, a person to their role, [[CORE673]]) edits the request and writes nothing of its own. It never writes the agent's record ([[CORE662]], [[CORE630]] D11, ruling 630.87);
  - Better Auth's own adapter inside the `/auth` before-hook at `/oauth2/authorize` (GET and POST), converging the `scopes` of a dynamically registered client (`user_id` and `reference_id` null, a stored list, not disabled)
    to itself plus the registration allowed list, only when an entry is missing and never removing one, so a connector that registered before a scope existed can ask for it. No event, no `control_audit` row (machinery that
    grants nothing: the consent page and the record still decide); one `[oauth-client-scopes]` log line; a failed read or write is logged and the request goes on ([[CORE661]], [[CORE630]] D9);
  - later, [[OPS250]]'s migration tool.
- **`control_deployment`**, the control marker: written only by `bootstrap`.
- **`invitations` and `control_audit`** (control migration 0002, [[CORE245]], [[CORE259]] D12): written only
  by the control store, one control batch per change and its audit row; `control_audit` is append-only by
  trigger. One caller is pre-auth: the browser claim, `POST /auth/claim` (`packages/server-d1/src/claim.ts`,
  [[CORE733]] D5), which issues the first-owner invitation through `reissueOwnerInvitation` over a narrow port
  and writes nothing in the CRM database.
- **`auth_oauth_clients`, `auth_oauth_client_resources` and `auth_oauth_resources`: first-party OAuth clients** ([[CORE623]] D5, D6, D9): also written by the control store's `createOAuthClient`, `updateOAuthClient` and `deleteOAuthClient`
  (`packages/storage-d1/src/control-store.ts`), hand-written SQL in Better Auth's own encodings (the resource rows only when absent, as the seed does), proven by a real authorize, token and refresh round
  trip in workerd. A client is first-party when its `reference_id` is the organisation id and its `user_id` is null; the methods read and change only such rows, so a registered client, `vibase-cli` and another
  organisation's row are never touched. Each change is one control batch with its `oauth_client.created` / `oauth_client.updated` / `oauth_client.deleted` `control_audit` row (`target_type` `oauth_client`,
  `target_id` the client id, `detail` the name, redirect URIs, scopes and `skip_consent`: after for create and update, before for delete), written only when the guarded row matched; delete is the revocation (the
  foreign keys cascade tokens, consents and links). No operation calls them yet ([[CORE623]] cycles 2 and 3).
- **`webhook_subscriptions`, `webhook_secrets`, `webhook_dispatch_state` and `webhook_deliveries`** (control
  migration 0004, [[CORE327]], switched on by [[CORE337]], [[CORE259]] D3, D8, D9 (c), D12): written only by the
  control store's webhook methods, reached through the `WebhooksPort`. A subscription change (create, update,
  delete, rotate secret) is one control batch with its `webhook.*` `control_audit` row (the URL's origin only,
  never the path or a secret) and emits **no** CRM event. Machinery (dispatch state, deliveries, leases,
  attempts, the sender's records) writes no audit row and no event. Facts that live in the CRM (an agent's
  eligibility and scopes, the newest event's id, the events and agents of a claimed delivery) are read from the
  CRM by the caller and handed to the store by value; the store never reads the CRM database. `webhook_secrets`
  is append-only by trigger.
- **`api_keys`** (control migration 0005, [[CORE328]], [[CORE259]] D3, D8, D11, D12): **read** by API-key
  authentication since [[CORE350]], through `ApiKeyControlPort` (`findByHash`, `readState`, `stampUsed`;
  `packages/api/src/auth/api-key-control.ts`, `createApp({ apiKeys })`, built in `server-d1/src/compose.ts`):
  control only ([[CORE329]], [[CORE259]] D17): a hash control does not hold is `null`, with no CRM read, and with no
  port (the parked Postgres composition) every key is `null`; the key's agent is then read from the CRM; the stamp goes to control. The per-isolate cache
  holds only the immutable (key id, agent id, organisation id) per hash and belongs to the authenticator `createApp`
  builds (one per composed app, never module state); revocation, expiry, the agent's `disabled_at` and scopes are
  read on every request, so a warm isolate answers as a cold one. The four `api_keys.*` operations write and read control only since [[CORE351]]; since [[CORE356]] so do every other writer (`bootstrap`, `bootstrapWorkspace`, `bootstrapD1` local and `--remote`, both setup front-ends, the e2e scripts through `scripts/e2e-keys.ts`); CRM migration 0020 ([[CORE329]]) dropped the CRM `api_keys` and the four `webhook_*` tables, so the control plane holds the only copies. The usage stamp (`last_used_at`) is a `CONTROL_DB` write with no audit row and no event. Written only by the control store's key methods: `insertApiKey`
  and `revokeApiKey` are each one control batch with their `api_key.created` / `api_key.revoked` `control_audit`
  row (`detail` holds `agent_id`, `prefix`, `expires_at`, never the key, its hash or any part of it);
  `stampApiKeyUsed` writes `last_used_at` only, at most once a minute, never `updated_at`, with no audit row
  (machinery, as the CRM stamp). `organization_id`, `agent_id` and `created_by` are CRM ids held by value, no FK.
- **`connector_settings`** (control migration 0002, [[CHN737]] D1, D11, [[CHN747]]): a connector's settings, secrets
  sealed under `CREDENTIALS_KEY` by the caller. Written only by the control store's connector methods
  (`applyConnectorSettings`, `deleteConnectorSettings`), through the port the composition hands over; each change is one
  control batch with its `connector_settings.updated` / `connector_settings.deleted` `control_audit` row (`target_type`
  `connector`, `target_id` the connector, `detail` the names set, cleared and secrets replaced, never a value) and
  emits **no** CRM event. Their one caller is the owner endpoint, `GET`/`PUT`/`DELETE /connector-settings/gmail`
  (`connections/settings-endpoint.ts`, a root route over `ConnectorSettingsPort`, no operation; [[CHN737]] D7, [[CHN748]]),
  which then drops the isolate's loader copy. The store never sees the key. The
  Gmail loader reads the table through `readConnectorSettings`, handed to it as a function. A connection's own status
  change still emits its event.
- **`connection_credentials`** (control genesis, [[CORE758]] D6, D12, D13): the sealed refresh token of a connected
  account; the newest row by `created_at`, then `id`, is the current one. Written only by the credential port's
  functions in the control store (`insertConnectionCredential`, `rotateConnectionCredential`, one control batch;
  `deleteOtherConnectionCredentials`, `deleteConnectionCredential`, `deleteAllConnectionCredentials`). The port is
  `CredentialStore` (`packages/api/src/connections/credential-store.ts`), built by `credentialStoreFor` in
  `server-d1/src/compose.ts`, which binds the instance's organisation; every statement filters on it. Its callers:
  the OAuth callback, the token resolver and the connection delete. A connect is two writes, so its order is the
  guarantee and lives in one place, `connectMailbox` (`connections/connect-mailbox.ts`: the credential first, then
  the CRM unit, then compensation; the kits and local scripts connect through it too). The delete removes the rows
  only after its CRM unit has committed. The CRM database has no table of that name ([[CORE763]]). A write adds
  **no** `control_audit` row and emits **no** CRM event: connect and delete are recorded by their CRM events. The
  connection, organisation and creator are CRM ids held by value, no FK. The store never sees the key.

## Response shape and errors

- Success returns the resource or result per the operation's output schema; creates return `201`;
  accepted-for-later work returns `202`.
- Errors: a stable machine code plus a short message (`{ error: { code, message } }`), mapped to `400`
  validation, `401` unauthenticated, `403` missing scope or organisation, `404` not found (also for
  cross-tenant ids; RLS makes them indistinguishable by design), `409` conflict, `413` too large.
- Idempotent replay of a confirm- or ack-style call returns success with a status marker rather than a 4xx.
- Validate with the operation's zod schema; never `c.req.json<T>()` and trust the shape, because agents are
  third-party callers.
- Let unexpected errors propagate to the error middleware; don't wrap handlers in `try/catch → 500
  internal`.

**Public routes outside the registry are the exception** (`handleFormIngress`, `packages/api/src/forms/ingress.ts`,
[[CHN421]] D1, [[CHN429]]). Such a handler is a function of a `Request` and injected ports (storage, verifier,
limiters, clock, ids) returning a `Response`, and it **never throws**: every awaited step, including the reads
before the main `try`, maps a failure to an answer (`503 temporarily_unavailable`, logged). Review round 1 of
CHN429 found the form read outside the `try` (429.14). Its answers carry CORS headers only after the origin has
been judged; earlier refusals (`405/415/413/429/404`) carry none. Rate limits run before the first database read,
and a counting binding (`execute` wrapped to count) proves it in tests.

## Logging

`console.log` / `console.warn` with `[tag]` prefixes. Log sizes and counts, not per-request success lines
(Hono's `logger()` already emits one per request, skipped under `VITEST`). Auth failures log method, path,
whether credentials were present and a truncated token prefix. **Never log full tokens**, and never log
message bodies or addresses at info level (customer communications are personal data).

## The MCP adapter ([[API106]])

`POST /mcp` (`src/mcp/`) is root machinery, not an operation: stateless, one JSON-RPC message in, JSON out.
- **Tools come from the registry** (`deriveTools`): every operation except `output: 'binary'` ones, named by
  `toolName`, a flat input schema (params, query and body fields as siblings; a name collision is an
  error at derivation). A new operation is a tool with no MCP code. `tools/list` filters by `isVisible` (the caller's scopes,
  human-only meta operations never shown to agents) and runs no storage unit.
- **`splitArguments`** sends path and query values over as strings (REST coerces them), the rest into the body;
  an unknown name goes into an object body (a strict schema refuses it) or, with no body, is
  `400 validation_error`. Execution is `executeOperation`, so errors, scopes and events are REST's.
- **Status codes ([[API117]]):** an envelope fault (`-32700`, `-32600`: the body is not one JSON-RPC message) is
  HTTP `400` with `id: null` (`envelopeFault` in `src/mcp/handler.ts`); an error answering a well-formed request
  (`-32601`, `-32602`) is HTTP `200` with the id echoed, because the SDK client discards the body of any non-2xx and
  would lose the code. The SDK interop test in `packages/server-d1/src/mcp.test.ts` (an unknown method rejects with
  `McpError -32601`) is what pins the `200`; a new request-level error belongs on the `200` side. Transport refusals are plain HTTP with the REST error body
  (`400` version, `401`, `403 origin_forbidden`, `405`, `413`, `415`). An `ApiError` from an operation is a tool
  result with `isError: true`.
- **Origin** is checked in a `/mcp` middleware registered before CORS (an absent `Origin` passes, a present one
  must match `corsOrigins` through `originMatches`); `MCP-Protocol-Version` is in the CORS `allowHeaders`.
- **The instructions text (`src/mcp/instructions.ts`) is pinned:** a test fails if it names a tool that doesn't
  exist. Renaming an operation it mentions means editing the text.
- **The reference client is the referee.** `@modelcontextprotocol/sdk` is an exact-pinned devDependency of
  `@vibase/server-d1` only; its `Client` runs against `composeD1Worker` in `src/mcp.test.ts`, and `smoke:worker`
  checks the bundle does not contain it. Never import it from `packages/api/src` or `src/worker.ts`.

## A static page on the API origin ([[UI30]])

The app and auth pages are the pattern for any page the Worker serves (one entry, `packages/server-d1/src/static-serving.ts`, [[UI510]]; `/connect` was the first, deleted at [[UI476]], and from [[UI507]] is a plain `404`):
- **Every page is a row of one page table** (`PAGE_TABLE` in `src/app/paths.ts`: exact path plus bundle, [[UI504]] D1).
  The app's pages are `/app/home`, `/app/accounts`, `/app/agents` ([[UI507]]), the auth pages `/app/sign-in`, `/app/invite`,
  `/app/reset-password`, `/app/consent`, `/app/device` ([[UI510]]) and the pre-auth `/app/setup` (the claim, [[CORE742]]:
  adding an auth page moves the pins in `paths.ts`, `static-serving-auth.test.ts`, `app-urls.test.ts` and the `main.tsx`
  case `auth-page-urls.test.ts` requires). A read an auth page makes on every load before it renders (discovery, the
  claim state) gets a default answer in `src/ui/fake-fetch.ts`, kept out of `calls`, so suites that do not route it do
  not silently take its failure path (742.11); `APP_PAGE_PATHS` and `AUTH_PAGE_PATHS` are `readonly` views
  derived from the table, and every reader (Worker, dev server, sign-in allow-list, config list, `release:check`,
  `smoke:worker`) reads it, never a copied list. A page is its path exactly: under `/app`, `GET`/`HEAD` of a page is the
  bundle's `index.html` and another method `405`; `GET`/`HEAD` of `/`, `/app` and `/app/` is a static `302 /app/home`
  (query dropped), another method on `/app` and `/app/` `405`, and every other `/app/` path (`/app/home/`, `/app/home/x`,
  `/app/unknown`, `/app/app.js`) is the JSON `404` for any method, decided before the binding (which would answer a
  folder path with an `index.html`). Without the binding every one of them is `404` ([[UI507]] P4, 507.8). A page that
  moves leaves no redirect behind: the old path leaves `run_worker_first` and becomes an ordinary unknown path for the
  router (`404` on a ready Worker, `503` before migrations, P5). A built URL that names a page (a sign-in landing, a
  `return_to`, Clerk's sign-out return, an OAuth `callbackURL` default, the connect return) is pinned to a table entry
  by a test, plus a source scan for the old quoted literal (`src/app/app-urls.test.ts`; across packages, `src/app/auth-page-urls.test.ts`
  reads `@vibase/auth`'s exported `LOGIN_PAGE_PATH`/`CONSENT_PAGE_PATH`/`DEVICE_PAGE_PATH` and `@vibase/api`'s link builders,
  [[UI510]]). "Derived from the table" means read from it, or pinned to it by a test that goes red when the entry changes:
  a constant that merely equals an entry is the drift the table prevents (510.19).
- **Workers Static Assets with `run_worker_first` for the page paths and `/assets/*`.** `assets` is the one block every
  env inherits (unlike `vars`, `d1_databases`, `r2_buckets`, `routes`). The list is derived, never typed: from
  [[UI510]] it is exactly `APP_RUN_WORKER_FIRST` (`/`, `/app`, `/app/*`, `/assets/*`), and the real `wrangler.jsonc`, the setup and release fixtures and both
  `static_routing` lists (`smoke:worker`, `release:check`) equal it (`src/wrangler-config.test.ts`, 507.9). Every static file is at
  `/assets/<bundle>/<file>` ([[UI504]] D3): the build writes it at its URL path inside the binding directory
  (`dist/assets/assets/<bundle>/…`, package `assets/assets/<bundle>/…`), so no file exists at any other path and an old
  or unknown path reaches the Worker and is `404`. One prefix constant (`ASSET_PREFIX`, with `APP_BUNDLE`/`UI_BUNDLE`,
  `src/app/paths.ts`) is read by the serving entry, the Vite config, the build and the `run_worker_first` list.
  **A build must clear every old layout folder** (`buildPage` removes every top-level entry of its output but
  `assets/`): a path that left `run_worker_first` is answered by the binding first, so a stale file from an older build
  would be served there ([[UI504]] P3, `scripts/build.test.ts` seeds the old layout). **The binding answers a folder
  path with its `index.html`**, so the Worker refuses `/assets/<bundle>/`, `…/index.html` and an unknown bundle as the
  JSON `404` before it calls the binding; a file of an enabled bundle is `GET`/`HEAD` through the binding, other
  methods `405`, and without the binding every `/assets/` path is `404` ([[UI504]] P1, 504.20). Prove a binding
  behaviour in workerd (`smoke:worker`), not only in the Node fake. In `smoke:worker`, Miniflare serves it with
  `assets: { directory, binding, routerConfig: { has_user_worker: true, static_routing: { user_worker: [...] } } }`.
- **The Worker sets the security headers on every response kind** (HTML, asset, `308`, `404`, `405`): a CSP
  built per request from `CLERK_ISSUER`, `nosniff`, a referrer policy, and `no-store` on HTML. Test them
  in an `afterEach` over every response the test saw, so a new branch cannot skip them.
- **The page answers before the migration, marker and configuration gates.** It is static, and the API calls it
  makes meet those gates.
- **The page is an API client:** a Bearer session token per request, only existing operations, values
  rendered as text (`textContent`), with a source guard against markup sinks and browser storage. DOM tests
  run under `happy-dom` per file (`// @vitest-environment happy-dom`).
- **Clerk's `signOut()` with no `redirectUrl` lands on the origin root**, which is the API's 404. Pass the page's
  own path. Only a real browser run caught this.
- **The sign-in seam is chosen in one pure function of discovery** (`selectSeam` in `src/app/session/seam.ts`, [[UI297]]):
  `clerk` with a publishable key gives `windowClerk`, `better-auth` gives `betterAuthSession` (same-origin `fetch`, no
  third-party script), and anything else gives `null`, which means unavailable. The controller's only availability
  check is "has a seam". The composition hands the app server an issuer only on `clerk`, so every other provider gets
  the `'self'`-only CSP. Test that through the composed Worker: an `appCsp` unit test cannot see what `compose.ts`
  passes.
- **A failed action keeps the page's state and adds an error line.** It never reuses a state that names a different
  failure ([[UI297]] review). A rejected sign-out once became the refused-*load* state, which told a signed-in person
  that sign-in could not load and hid their agents.
- **One error slot, several sources: a stale error must not mask a fresh one** ([[CORE294]] review). `error={a ?? b}`
  shows `a` forever once set. Read a one-shot error from the address (an OAuth callback's `?error=`) into state once
  and drop it from the URL with `history.replaceState`; every submit clears the other sources' errors before it runs.
  The test: error A shown, then action B fails, B's message is the one on the page.
- **Several pages in one bundle** ([[UI246]], [[UI510]]): a bundle's pages are its rows of the page table, and the
  bundle's client routing reads them (`AUTH_PAGE_PATHS` in `src/ui/main.tsx`). A provider-specific bundle is an option of
  the one serving entry (`serveStatic`'s `builtIn`), decided before `/auth` and every other gate: off `better-auth` its
  pages and its `/assets/ui/` files are the JSON `404 not_found` for any method, with the security headers (510.10). A bundle's `index.html` is reachable only
  through the page paths. The pages are a separate React
  Vite page build (`scripts/build-ui.ts` over the shared `scripts/vite-pages.ts`, [[UI446]], [[UI489]]) whose module-list test proves `react`, `react-dom` and
  `@vibase/ui/components` and no `preact` or Preact-layer module, with a Worker-bundle check that holds no `preact`,
  no `react` page code and no page module. `/connect` and the old app paths are `404` ([[UI476]], [[UI507]]); the Preact layer is gone ([[UI447]]).
- **A React page mounts synchronously** (`src/ui/main.tsx`): `flushSync(() => root.render(...))`. React 19's
  `root.render` is scheduled where Preact's `render` was synchronous, so a page that reads and strips a token from the
  URL fragment during its first render left it in the address at load (UI446 E2E, auth-pages step 7). Pinned by
  `src/ui/main.ui.test.tsx` (red under plain `root.render`).
- **The page's API client returns `{ status, code }` only** (`src/ui/auth-api.ts`): a server `message` never reaches
  a component, so no page can render server text. Codes map to the page's own copy, pinned by tests. Better Auth's
  OAuth and device endpoints answer `{ error, error_description }`, not `{ code, message }`: `code` falls back to
  `error`, and the description is never read ([[UI247]] D6). A success that answers `{ redirect: true, url }` is
  validated in the client (`isFollowable`: `http:`/`https:`, absolute or origin-relative). A bad URL becomes a failure
  (`invalid_redirect`), so a page only ever navigates to a validated URL.
- **A `return_to` is an allow-list of exact pathnames on the page's origin** (`src/ui/continuation.ts`). The raw value
  must also be rooted (`/…`) or an absolute same-origin URL. A same-origin check alone admits `/devices` and
  `/auth/device` (the UI247 absence mutation M3).
- **A page that needs a constant from `@vibase/api`** (the scope catalogue) imports a dependency-free leaf through a
  subpath export (`@vibase/api/scope-descriptions`), never the index. `scripts/build-ui.test.ts` pins the page bundle's
  `@vibase/api` module ids to exactly that leaf ([[UI247]] D5).
- **The pages' CSP is one value, `PAGE_CSP` in `@vibase/ui/csp`** (`packages/ui/src/csp.ts`, a plain string with no
  imports); `server-d1`'s `UI_CSP` is that value, never a copy ([[UI445]] D6). It is the one `@vibase/ui` module the
  Worker bundle may hold: `scripts/build-ui.test.ts` ("the Worker bundle") allows exactly `../ui/src/csp.ts` and
  refuses every other ui module. Any new Worker-side import from `@vibase/ui` turns that test red, so run it with
  your affected tests; UI445's only gate-fix round was this test (445.24, 445.25).
- **`server-d1`'s pages build on Vite, not through `@vibase/ui/build`** ([[UI489]]): `scripts/vite-pages.ts` is the one config factory (root `src/`, base `/assets/` with Vite's `outDir` `<out>/assets`, so a built file's URL is its path, [[UI504]] 504.19; `@vitejs/plugin-react` and `@tailwindcss/vite`, fixed output names, no `vite.config.*` at the package root); each page has `src/<page>/styles.css` (`@import "@vibase/ui/styles.css" source(none); @source "./";`, the `source(none)` keeps Tailwind from scanning both pages). `buildPage` forces `NODE_ENV=production` for the build and restores it: Vite and `@vitejs/plugin-react` take the mode from `NODE_ENV` when it is set, vitest sets `test`, and the build tests then measured React's development build (app 185 KB gzipped against 121 KB, 489.17). One file per page is proven by the exact file-list test, not by refusing `import(` in the text: react-router's unreached `import(e.module)` stays in the app bundle, and a reachable `import()` emits a second chunk that turns the file list red ([[UI489]] D3). `pnpm dev` is a Vite dev server on :5173 in front of `wrangler dev` on :8787 (`scripts/dev.ts`, `scripts/dev-server.ts`): it owns only the page paths (from `APP_PAGE_PATHS`/`UI_PAGE_PATHS`, never a list), the bundles' sources under `/assets/<bundle>/` and Vite's own paths, and pipes every other request to the Worker unchanged (`Host`, `Origin`, `Cookie`; redirects not followed), so a new Worker route needs no dev-server change. Its middleware is registered from a plugin's `configureServer`, because Vite's base middleware runs first and would refuse every path outside `/assets/` ([[UI504]] 504.25); the local Worker must trust `http://localhost:5173` (`.dev.vars.example`). Dev pages carry no CSP: CSP is proven on the built pages on :8787. `pnpm dev:worker` is the Worker alone. The gallery (`packages/ui`) still uses the helper below until [[UI490]].
- **React pages in `packages/ui`'s gallery build through `@vibase/ui/build`** (`packages/ui/build/`, [[UI445]] D8): the esbuild options
  (automatic JSX on `react`, `process.env.NODE_ENV` defined as `"production"`) and `buildStylesheet({ outFile,
  sources })`, which runs the Tailwind 4 CLI on `src/styles.css`. The CLI has no source flag, so the helper writes a
  temp input CSS that `@import`s `src/styles.css` and adds an absolute `@source` per extra directory; a missing
  directory throws before the CLI runs. Biome lints Tailwind's `@theme`, `@custom-variant` and `@source` only with
  `css.parser.tailwindDirectives` on (`biome.json`). `@source` on an absent directory is tolerated.
- **A composite styles its controls from the shared primitives** (`buttonVariants` or the `Button` composite from
  `packages/ui/src/components/ui/button.tsx`, `focusRing` from `ui/focus-ring.ts`), never a copied class string: a
  copy passes every test and drifts later, and under the consistent-by-construction rule it is a forked component
  ([[UI458]] review, 458.25). **Props that only make sense together are a union**, not two optionals
  (`{ max?: undefined; maxMessage?: undefined } | { max: number; maxMessage: string }`), pinned by an `@ts-expect-error`
  test under the package typecheck; two optionals let a caller set a limit whose refusal has no text (458.26).

## Large bytes and object storage

- `ObjectStore` (`src/objects/store.ts`, [[CORE58]]) is `put`, `get`, `delete`: `r2ObjectStore(bucket)` over the structural
  `R2BucketLike` (no `@cloudflare/workers-types` import) and `memoryObjectStore()` for tests. No Node built-in: production
  `@vibase/api` runs in workerd (`smoke:worker` and `open:check` are the checks). `AppOptions.objects` carries it; the D1 Worker
  builds it from an optional `BODIES` binding. Postgres holds a pointer and metadata only.
- The key layout ([[CORE25]] D23) is pure functions in `src/messaging/r2-keys.ts`: `content_key` is
  `orgs/<org>/messages/<channel>/<sha256 hex of external_id>` (no trailing slash), the body `<content_key>/v<version>/body.md`,
  `storage_key` `orgs/<org>/files/<object id>` and the bytes `<storage_key>/blob`. Reader and writer both import them.
- **Objects are read after the unit.** An operation declares `objects(value, store)`: its read unit returns the hidden key to the
  stage only (never into a response or event), and the app calls the stage once the unit has finished, so a unit never calls R2.
  A composition without a store answers `503 objects_unavailable` after the scope checks and before any unit.
- **Binary output.** `output: 'binary'` (status 200, no response schema, an `objects` stage) returns a `BinaryBody`;
  the app sets `Content-Type` (`safeContentType`: `type/subtype` or `application/octet-stream`), `Content-Length`,
  `Content-Disposition` (`contentDisposition`: ASCII fallback plus RFC 5987 `filename*`), `X-Content-Type-Options: nosniff` and
  `Content-Security-Policy: sandbox`. `mime_type` and `name` come from a mail sender: never put them in a header raw.
  A sanitiser for an untrusted header value rejects the **whole** value on any control character before it parses
  anything: cutting `text/html; charset=utf-8\r\nx: y` at `;` first would have accepted it as `text/html` ([[CORE58]]
  review ruling).
- A Worker request body caps at 100 MB; anything a browser uploads goes browser ↔ R2 over presigned URLs,
  and validation moves to a separate "complete" call that `head`s and sniffs what actually landed.
- **Never hold a DB transaction across a storage call.** Do the DB work, close the transaction, then call
  R2. On delete, remove the row first and the object after commit, best-effort: an orphaned object is
  harmless, a row pointing at missing bytes is not.
- A dependency that throws without its env goes on the context as a **lazy getter**, so sibling routes keep
  working on a box without that env.

## Untrusted content (mail, uploads, provider resources)

- **Input never sets recursion depth.** Anyone who can email a connected mailbox controls the HTML and the MIME tree.
  Walk them iteratively (an explicit stack) or under a named bound: the Gmail mapper parses HTML with `parse5`
  (iterative), flattens elements past `MAX_HTML_DEPTH` (256) into their nearest kept ancestor with their text, and
  ignores parts past `MAX_MIME_DEPTH` (32) multipart levels (`packages/api/src/channels/gmail/mapper.ts`, [[CORE571]]
  D1, D4). Every later stage (prune, `toMdast`, `toPlainText`, `stringifyMarkdown`) recurses and is safe only because
  the tree reaching it is bounded. The former `hast-util-from-html` path overflowed Node's stack on a 5,000-deep body.
- **A content failure is a skip, a transport failure throws** (`ChannelPort.readMessage`, [[CORE571]] D2). Mapping is
  deterministic, so a throw there fails every retry of the page and the cursor never moves. An adapter catches only
  around the pure mapping and returns `{ skip: 'unreadable' }`; the provider calls (the fetch, the lazy raw and
  attachment reads) stay outside the catch, so throttles, `invalid_grant` and 5xx keep their classification. The skip
  logs one warning with ids and the error's `name` only, never its message or any content (D3).
- **A sender-chosen header is a claim, never a fact Vibase records as its own** ([[CORE571]] D5, D6; cycle
  [[CORE574]]). `From` and `Message-ID` are written by whoever sends the mail. Direction comes only from the caller's
  `direction` or the provider's sent flag (`sent_by_connection`, Gmail's `SENT` label), never from "the From is an own
  identity". Dedup on `(channel, external_id)` also needs `messages.content_sha256` to match (stored null matches);
  a mismatch is captured as its own message under the adapter's per-connection `facts.fallback_external_id`, and an
  existing fallback id is existing whatever the fingerprint (P4). The rule lives in one `decide()` in
  `packages/api/src/messaging/pipeline.ts`; any new site that treats an id as "already stored" goes through it.
- **Decide before writing to a key derived from what you are deciding.** Message content lands in R2 at a key derived
  from the external id before the unit commits, so the pipeline re-reads the chunk's stored fingerprints right before
  storing content (574.14); a pre-check alone let a second mail overwrite the first's body. A window remains between
  that read and the commit (two captures racing on one id), closed only by a key not derived from the id alone (#591).
- **Store what a reader sees, decided by a pure walk** ([[AGT588]] D1 to D4, cycle [[CHN193]]). The mapper's `prune`
  drops `template`, the `hidden` attribute and an element whose own inline style says `display:none`, `opacity:0` or a
  zero height with `overflow:hidden`, with its subtree; comments go and any `html` mdast node left is removed; an `img`
  becomes its alt text. **Inherited CSS properties are carried down, not treated as a subtree drop:** `font-size:0`
  and `visibility:hidden` hide text until a descendant's own style resets them, because a `font-size:0` wrapper with
  sized children is the normal inline-block gap fix in mail templates (dropping it lost visible text, caught at review).
  Before adding a hiding form, ask whether a child can override it, and give the test matrix a reset case for it.
  Invisible characters (zero-width, bidi controls, tag characters) are stripped by `stripInvisibleFromMessage`
  (`packages/api/src/channels/invisible-characters.ts`) right after `readMessage` in the pipeline and in
  `captureFormSubmission`, before the preview and the fingerprint; a new channel inherits it only through one of those.
  Any change to what is stored as subject, sender or body resets `content_sha256` in a migration of that release
  ("Writes that emit no event"); `messages` is append-only, so that migration drops and recreates
  `messages_append_only` around its `UPDATE`, and its test asserts the trigger is back.
- **A column that hashes content is a content oracle.** `content_sha256` is a `SecretColumns` member and is left out
  of `schema.get` entirely by `UNLISTED_COLUMNS` (`packages/api/src/schema/build.ts`), unlike `content_key`, which is
  listed as `exposed: false`. Never add such a column to a resource's fields, filters, sorts or event payloads.
  The same holds for a machinery column on a resource table (`agents.consented_scopes`, [[CORE666]] D4): in
  `UNLISTED_COLUMNS`, out of the resource's zod record, so no answer, event payload or `schema.get` carries it; prove
  it with an absence mutation that projects the column into the record.

## Testing

Test-writing rules live in the `writing-tests` skill: red first, the contract suite and fixtures, golden
fixtures and both-engine suites, absence mutations, event-order assertions, no leaked state, flakes. Tenancy
in tests is in `writing-tests` section 6.

## Verifying against a local dev server

A foreign process on the dev port, or a watcher that outlived its child, can keep serving old code while
your edits never run. That reads as a logic bug and costs real debugging time. Before re-reading your diff,
compare the port holder's start time with the file's mtime:

```bash
lsof -nP -iTCP:<port> -sTCP:LISTEN -t | xargs ps -o pid=,lstart=,command=
```

If the process predates the edit, restart it. If the holder started recently and you didn't start it,
another session may be using this checkout: run an isolated second instance on another `PORT` against the
same dev database, scope every fixture row to explicit ids you generate (not rows you found by browsing),
and delete them when done. Before any smoke that reads through a running server, confirm which database it
is actually on: an already-exported `DATABASE_URL` overrides `--env-file`.

## Concurrency patterns

- Upsert with `ON CONFLICT` (`onConflict((oc) => oc.columns([...]).doUpdateSet({...}))` or `.doNothing()`)
  instead of SELECT-then-INSERT. Use `excluded.<col>` via `sql\`excluded.col\`` when the new value depends on
  the incoming row. A partial unique index needs its predicate repeated in the conflict clause.
- Hot counters and "greatest of" columns: a raw-SQL update, not read-modify-write.
- **No fire-and-forget queries in a request.** A query that outlives the response needs `waitUntil` in a
  Worker, races the per-request pool teardown, and interleaves with the next test's truncate.
  - Throttle an observability write and await it instead. For example, `last_used_at` is updated at most
    once a minute, in the key-auth unit, guarded `last_used_at IS NULL OR < cutoff`, with no `expect` (a racer may
    have stamped it), no event and no `updated_at` ([[CORE15]], [[CORE36]] D17).
- `sql.ref(alias)` emits a quoted identifier; if the surrounding raw SQL declares an unquoted alias, pass its
  folded lowercase spelling or Postgres says `42P01`.
- **Kysely 0.27's `JoinBuilder` has no `orOn`.** An OR inside a join needs `.on((eb) => eb.or([...]))`.
  (Vibase has no canonical-contact alias to join across: contacts are people and identities are
  addresses, [[CORE2]] D1.)
- **Find-or-create needs no key lock** ([[CORE36]] D3, [[CORE41]]: `lockKeys` is deleted). On Postgres the org
  writer lock serialises tenant writers; an internal unit with no organisation has no lock, and its commit-time
  assertion makes a racing loser abort whole (see "A provisioner …" above). On D1 the atomic batch plus the unique
  index does the same (`409 conflict` or the sign-in retry, no orphan parent).
- **Canonicalise ids before comparing or sorting them in JS.** `z.uuid()` accepts upper case, Postgres
  treats both cases as one uuid, JS string comparison does not. An upper-cased self-merge got past an
  `===` guard into a CHECK violation (an unmapped 500), and a case-sensitive sort can invert a lock order
  ([[CORE2]] review). Lower-case at the top of the command.

## Things to avoid

- Importing `db`, `@vibase/db` or a runtime package in `packages/api` production code (the boundary test fails).
- Inserting into a resource's table from anywhere but its service layer.
- A route or MCP tool that bypasses the registry.
- Re-declaring middleware-set context variables on a route's `Hono<{ Variables }>`.
- Unit tests that mock the Hono context; use an integration test against the real DB.
- Normalizing a stored string value (an error code, a status) without first grepping the OLD spelling across
  **every** package, not just the one being touched.
- Re-writing, in a script or another package, the rule the Worker uses to accept a configuration value (a key's
  encoding, an integer's range). Export the Worker's parser from `@vibase/api` and call it, mapping its problem
  *names* to the message: a hand copy drifts (OPS150: setup's lenient base64 accepted URL-safe and unpadded
  `CREDENTIALS_KEY`s that `parseGmailConfig` rejects, so setup would have put a key the Worker then refuses).
