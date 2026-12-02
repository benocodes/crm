import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { ScopeSet, TickBudget, sealSetting, sealToken } from '@vibase/api'
import { FakeGmail } from '@vibase/api/test/gmail'
import { FAKE_GOOGLE_ORIGIN, FakeGoogle } from '@vibase/api/test/google'
import { fakeR2Bucket } from '@vibase/api/test/objects'
import { nodeStreams } from '@vibase/api/test/streams'
import { clerkUser, mintClerkToken } from '@vibase/api/test/clerk'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { makeWorkerdStepShim } from '@vibase/api/test/workerd-boundary'
import { connectMailbox } from '../../api/src/connections/connect-mailbox.js'
import type { D1WorkerEnv } from './compose.js'
import { AUTH_BASE, AUTH_SECRET } from './test/auth-kit.js'
import { bootstrapD1, clerkKit, composeD1Worker, openWorkerD1, type ClerkKit, type WorkerD1 } from './test/kit.js'
import { credentialStoreFor } from './compose.js'

// [[CHN737]] D4-D6 ([[CHN747]] groups 5 and 6): the composed Worker with no Gmail variable answers from the control database's `connector_settings`, sealed under its own key; the deployment's
// variables still win; the database pair never turns Google sign-in on; a failed read ends neither a send nor a push. Rows are seeded with raw SQL.
const KEY = new Uint8Array(32).fill(11)
const INSTANCE = {
  OAUTH_STATE_SECRET: 'fake-state-secret',
  CREDENTIALS_KEY: Buffer.from(KEY).toString('base64'),
  PUBLIC_BASE_URL: 'https://vibase.test',
}
const DB_CLIENT = { id: 'db-client.apps.googleusercontent.com', secret: 'db-client-secret' }
const DB_PUSH = {
  topic_name: 'projects/db/topics/gmail.watch',
  push_subscription: 'projects/db/subscriptions/gmail.push',
  push_service_account: 'push@db.iam.gserviceaccount.com',
}
const DEPLOYED = { GOOGLE_CLIENT_ID: 'env-client.apps.googleusercontent.com', GOOGLE_CLIENT_SECRET: 'env-secret' }
const BASE = 'https://vibase.test'
const RAIL = '* * * * *'

let w: WorkerD1, ck: ClerkKit, google: FakeGoogle, mail: FakeGmail
let owner: string, org: string, token: string, connection: string
let offsetMs: number
let broken: boolean
let queries: string[]
let urls: string[]
let lines: string[]
let bucket = fakeR2Bucket()

/** The control database as the Worker sees it: every statement that names `connector_settings` is recorded, and fails while `broken`. */
function watchedControl(real: D1Like): D1Like {
  const inners = new WeakMap<object, D1PreparedLike>()
  const wrap = (q: string, inner: D1PreparedLike): D1PreparedLike => {
    const guard = () => {
      if (!/connector_settings/.test(q)) return
      queries.push(q)
      if (broken) throw new Error('D1_ERROR: the control database is unavailable')
    }
    const out = {
      bind: (...v: unknown[]) => wrap(q, inner.bind(...v)),
      run: async () => (guard(), inner.run()),
      all: async () => (guard(), inner.all()),
      first: async () => (guard(), inner.first()),
    } as D1PreparedLike
    inners.set(out, inner)
    return out
  }
  return {
    prepare: (q: string) => wrap(q, real.prepare(q)),
    batch: (b: D1PreparedLike[]) => real.batch(b.map((s) => inners.get(s) ?? s)),
  } as D1Like
}

const fakeFetch: typeof fetch = async (input, init) => {
  const req = new Request(input as RequestInfo, init)
  const url = new URL(req.url)
  urls.push(req.url)
  if (url.hostname === 'oauth2.googleapis.com')
    return google.fetch(`${FAKE_GOOGLE_ORIGIN}${url.pathname}${url.search}`, {
      method: req.method,
      headers: req.headers,
      body: req.method === 'POST' ? await req.text() : undefined,
    })
  if (url.hostname === 'gmail.googleapis.com') return mail.handle(req, (t) => google.isAccessToken(t))
  return ck.fetch(input, init)
}
const compose = (extra: Partial<D1WorkerEnv> = {}) =>
  composeD1Worker(
    {
      ...ck.env,
      DB: w.d1,
      CONTROL_DB: watchedControl(w.control),
      BODIES: bucket,
      GMAIL_SYNC: { create: async () => undefined },
      ...INSTANCE,
      ...extra,
    },
    { fetch: fakeFetch, streams: nodeStreams(), clock: () => new Date(Date.now() + offsetMs) },
  )
let worker: ReturnType<typeof composeD1Worker>

const call = async (method: string, path: string, body?: unknown) => {
  const pending: Promise<unknown>[] = []
  const res = await worker.fetch(
    new Request(BASE + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    { waitUntil: (p) => void pending.push(p) },
  )
  await Promise.all(pending)
  const text = await res.text()
  return { status: res.status, body: (text === '' ? null : JSON.parse(text)) as any }
}
const sql = async (s: string) => (await w.d1.prepare(s).all()).results as any[]
const send = (key: string) =>
  call('POST', '/api/v1/messages/send', {
    connection_id: connection,
    mode: 'new',
    subject: key,
    to: ['recipient@example.test'],
    body: `BODY_${key}`,
    idempotency_key: key,
  })
const lastExecution = async () => (await sql('select * from action_executions order by id desc limit 1'))[0]

async function putRows(rows: Record<string, string>, secret?: string) {
  const insert = (name: string, value: string, isSecret: number, version: number | null) =>
    w.control
      .prepare(
        'insert into connector_settings (connector, name, value, secret, key_version, updated_at, updated_by) values (?, ?, ?, ?, ?, ?, ?)',
      )
      .bind('gmail', name, value, isSecret, version, new Date().toISOString(), owner)
      .run()
  for (const [name, value] of Object.entries(rows)) await insert(name, value, 0, null)
  if (secret !== undefined) {
    const sealed = await sealSetting(KEY, 1, secret, crypto.getRandomValues(new Uint8Array(12)))
    await insert('client_secret', sealed.value, 1, sealed.keyVersion)
  }
}
const dbRows = () => putRows({ client_id: DB_CLIENT.id, ...DB_PUSH }, DB_CLIENT.secret)

beforeAll(async () => {
  w = await openWorkerD1()
  ck = await clerkKit()
  google = await FakeGoogle.create({ clientId: DB_CLIENT.id, clientSecret: DB_CLIENT.secret })
}, 30_000)
afterAll(() => w?.dispose())
afterEach(() => vi.restoreAllMocks())

beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  offsetMs = 0
  broken = false
  queries = []
  urls = []
  lines = []
  for (const k of ['log', 'info', 'warn', 'error'] as const)
    vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
  bucket = fakeR2Bucket()
  mail = new FakeGmail([], { profile: { emailAddress: 'owner@vibase.test', historyId: '1000' } })
  const boot = await bootstrapD1(w.d1, {
    organizationName: 'Database settings',
    agentName: 'seed-agent',
    authOrgId: ck.issuer.issuer,
  })
  org = boot.organizationId
  token = await mintClerkToken(ck.issuer, { sub: 'user_db_owner', extra: { vibase_role: 'owner' } })
  ck.profiles.set('user_db_owner', clerkUser({ id: 'user_db_owner', email: 'owner@vibase.test', role: 'owner' }))
  worker = compose()
  owner = (await call('GET', '/meta/v1/me')).body.principal.id
  const now = new Date()
  connection = (
    await connectMailbox(
      {
        binding: d1Binding(w.d1, { organizationId: org, authProvider: 'clerk', authOrgId: ck.issuer.issuer }),
        credentials: credentialStoreFor({ CONTROL_DB: w.control }),
      },

      {
        actor: { id: owner, kind: 'user' },
        organizationId: org,
        scopes: ScopeSet.parse([]),
        now,
        newId: () => uuidv7(now),
        randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
      },
      {
        google_sub: 'db-owner',
        mailbox: 'owner@vibase.test',
        own_addresses: ['owner@vibase.test'],
        granted_scopes: [
          'https://www.googleapis.com/auth/gmail.readonly',
          'https://www.googleapis.com/auth/gmail.send',
        ],
        sealed: await sealToken(KEY, google.issueRefreshToken(), crypto.getRandomValues(new Uint8Array(12))),
        key_version: 1,
        cursor: '1000',
      },
    )
  ).connection_id
})

const authorize = () => call('POST', '/meta/v1/connections/authorize', { provider: 'google' })
const push = (headers: Record<string, string> = {}) =>
  worker.fetch(new Request(`${BASE}/inbound/gmail`, { method: 'POST', headers, body: '{}' }))
/** RS256 header, three segments: what the push handler would fetch Google's keys for. */
const JWT_SHAPED = `Bearer ${Buffer.from('{"alg":"RS256","kid":"k"}').toString('base64url')}.e30.c2ln`

describe('no Gmail variables: the control database configures Gmail (P7)', () => {
  it('the connect operation answers with the database client, and a send resolves the transport and opens the secret', async () => {
    await dbRows()
    const res = await authorize()
    expect(res.status).toBe(200)
    expect(new URL(res.body.authorize_url).searchParams.get('client_id')).toBe(DB_CLIENT.id)
    expect((await send('db-send')).status).toBe(202)
    // The fake Google accepts only the database client's id and secret for a refresh.
    expect([(await lastExecution()).status, mail.sendRequests.length]).toEqual(['done', 1])
    expect(queries.length).toBeGreaterThan(0)
    expect(queries.every((q) => /^select\b/i.test(q))).toBe(true)
  })

  it('no rows: not configured, with no "set or fix" notice', async () => {
    const res = await authorize()
    expect([res.status, res.body.error.code]).toEqual([501, 'provider_not_configured'])
    expect(lines.filter((l) => l.includes('set or fix'))).toEqual([])
  })

  it('nothing is read at composition, and one read serves the uses inside 30 s', async () => {
    await dbRows()
    expect(queries).toEqual([])
    await authorize()
    await authorize()
    await push()
    expect(queries).toHaveLength(1)
    offsetMs = 31_000
    await authorize()
    expect(queries).toHaveLength(2)
  })

  it('push comes from the rows too: on is 401 for a request with no bearer, no push rows is 404', async () => {
    await dbRows()
    expect((await push()).status).toBe(401)
    await w.control.prepare("delete from connector_settings where name like '%push%' or name = 'topic_name'").run()
    worker = compose()
    expect((await push()).status).toBe(404)
  })
})

describe('the rail tick counts the loader’s control read ([[API7]] D24, decision 747.19)', () => {
  /** A send with no execution context: nothing runs it after the response, so it is due at the next tick. */
  const queue = async (key: string) => {
    const res = await worker.fetch(
      new Request(`${BASE}/api/v1/messages/send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          connection_id: connection,
          mode: 'new',
          subject: key,
          to: ['recipient@example.test'],
          body: `BODY_${key}`,
          idempotency_key: key,
        }),
      }),
    )
    expect(res.status).toBe(202)
  }
  /** One tick over two due Gmail executions: what its budget was charged, and how often it read the table. */
  const tick = async (name: string) => {
    await queue(`${name}-1`)
    await queue(`${name}-2`)
    const sent = mail.sendRequests.length
    queries = []
    const spend = vi.spyOn(TickBudget.prototype, 'spend')
    await worker.scheduled({ cron: RAIL })
    const budgets = new Set(spend.mock.contexts as TickBudget[])
    spend.mockRestore()
    expect(mail.sendRequests.length - sent).toBe(2)
    expect(budgets.size).toBe(1)
    return { used: [...budgets][0]!.used, reads: queries.length }
  }

  it('under the database source each resolve costs one of the budget, a cache hit included; under the deployment source none does', async () => {
    // The same client from either source, so the two ticks do the same work. A first tick warms what an isolate and a deployment do once.
    const deployed = { GOOGLE_CLIENT_ID: DB_CLIENT.id, GOOGLE_CLIENT_SECRET: DB_CLIENT.secret }
    worker = compose(deployed)
    await tick('warm')
    worker = compose(deployed)
    const fromDeployment = await tick('deployment')
    await dbRows()
    worker = compose()
    const fromDatabase = await tick('database')
    // Two resolves, one real read: the second is a cache hit and is charged too.
    expect([fromDeployment.reads, fromDatabase.reads]).toEqual([0, 1])
    expect(fromDatabase.used - fromDeployment.used).toBe(2)
  })
})

describe('the deployment’s variables win (D4)', () => {
  it('with conflicting rows the variables are used, and the table is never read', async () => {
    await dbRows()
    worker = compose(DEPLOYED)
    const res = await authorize()
    expect(res.status).toBe(200)
    expect(new URL(res.body.authorize_url).searchParams.get('client_id')).toBe(DEPLOYED.GOOGLE_CLIENT_ID)
    await push()
    await worker.scheduled({ cron: '*/15 * * * *', scheduledTime: Date.now() })
    expect(queries).toEqual([])
  })
})

describe('the database pair never turns Google sign-in on (D6)', () => {
  it('Better Auth with the rows and no AUTH_GOOGLE_*: sign-in methods are password only, while Gmail is configured from them', async () => {
    await dbRows()
    const builtIn = composeD1Worker(
      {
        DB: w.d1,
        CONTROL_DB: watchedControl(w.control),
        AUTH_PROVIDER: 'better-auth',
        AUTH_SECRET,
        BODIES: bucket,
        GMAIL_SYNC: { create: async () => undefined },
        ...INSTANCE,
        PUBLIC_BASE_URL: AUTH_BASE,
      },
      { fetch: fakeFetch },
    )
    // A use of the Gmail surface first, so a loaded configuration is there to be (wrongly) borrowed.
    expect((await builtIn.fetch(new Request(`${AUTH_BASE}/inbound/gmail`, { method: 'POST' }))).status).not.toBe(503)
    const doc = (await (await builtIn.fetch(new Request(`${AUTH_BASE}/.well-known/vibase`))).json()) as any
    expect(doc.auth.sign_in_methods).toEqual(['password'])
    // And the provider itself: Google sign-in cannot be started.
    const start = await builtIn.fetch(
      new Request(`${AUTH_BASE}/auth/sign-in/social`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: AUTH_BASE, 'cf-connecting-ip': '203.0.113.9' },
        body: JSON.stringify({ provider: 'google', callbackURL: '/app/sign-in' }),
      }),
    )
    expect(start.status).toBe(404)
    expect(await start.text()).not.toContain(DB_CLIENT.id)
  })
})

describe('737.52: a failed settings read ends nothing (P6)', () => {
  it('a send is retried, unstamped and uncalled, and goes through once the read answers', async () => {
    await dbRows()
    broken = true
    expect((await send('broken-send')).status).toBe(202)
    const row = await lastExecution()
    expect([row.status, row.dispatched_at, row.error_code, row.last_error_code]).toEqual([
      'queued',
      null,
      null,
      'transport_unavailable',
    ])
    expect(mail.sendRequests).toHaveLength(0)
    expect(lines).toContain('[gmail] connector_settings unreadable: Error')
    broken = false
    // Past the 30 s backoff, inside the execution's deadline.
    offsetMs = 60_000
    await worker.scheduled({ cron: RAIL })
    expect([(await lastExecution()).status, mail.sendRequests.length]).toEqual(['done', 1])
  })

  it('POST /inbound/gmail answers 503 settings_unavailable before any bearer or JWKS work', async () => {
    await dbRows()
    broken = true
    const attempts: Array<Record<string, string>> = [{}, { authorization: JWT_SHAPED }]
    for (const headers of attempts) {
      const res = await push(headers)
      expect(res.status).toBe(503)
      expect(((await res.json()) as any).error.code).toBe('settings_unavailable')
    }
    expect(urls.filter((u) => u.includes('googleapis.com'))).toEqual([])
    expect(lines.filter((l) => l.startsWith('[gmail-push]'))).toEqual([])
  })

  it('a readable push-off is still 404', async () => {
    await putRows({ client_id: DB_CLIENT.id }, DB_CLIENT.secret)
    expect((await push({ authorization: JWT_SHAPED })).status).toBe(404)
  })

  it('an interactive caller takes the unconfigured branch and a later call succeeds (P6c)', async () => {
    await dbRows()
    broken = true
    const res = await authorize()
    expect([res.status, res.body.error.code]).toEqual([501, 'provider_not_configured'])
    broken = false
    expect((await authorize()).status).toBe(200)
  })
})

// [[CORE803]] 803.2, 803.3 (obligation 4): every composition path that reads organisation rows from the control database passes the pairing condition (control marker = CRM marker) before its first control read, and a
// path that cannot prove it answers as its sibling does: the rail tick's sends wait (retried), the Gmail cron skips, a Workflow step throws (retried). The matrix is path x unpaired marker (another organisation, none);
// `queries` records every statement naming `connector_settings`, so "before the first read" is asserted as none.
describe('the control pairing guards the Gmail paths (803.3)', () => {
  /** The control database as it would answer with a marker naming `marker` (null: none): the kit's auto-pairing rewrites a deleted marker, so the marker read is answered here and the rows stay as they are. */
  const withMarker = (real: D1Like, marker: string | null): D1Like =>
    ({
      prepare: (q: string) => {
        if (!/^select organization_id from control_deployment/.test(q)) return real.prepare(q)
        const stub = {
          bind: () => stub,
          run: async () => ({ success: true }),
          all: async () => ({ results: marker === null ? [] : [{ organization_id: marker }] }),
          first: async () => (marker === null ? null : { organization_id: marker }),
        }
        return stub as unknown as D1PreparedLike
      },
      batch: (b: D1PreparedLike[]) => real.batch(b),
    }) as D1Like
  const UNPAIRED = {
    'another organisation': () => ({ CONTROL_DB: watchedControl(withMarker(w.control, uuidv7())) }),
    'no marker': () => ({ CONTROL_DB: watchedControl(withMarker(w.control, null)) }),
  } as const
  const quiet = () =>
    expect(
      queries,
      'no control statement named connector_settings, no org table was read before the pairing held',
    ).toEqual([])

  describe.each(Object.entries(UNPAIRED))('control marker: %s', (_label, unpaired) => {
    it('rail tick: a due send waits, retried by a later tick once paired; the loader reads nothing from control', async () => {
      await dbRows()
      worker = compose()
      const queued = await worker.fetch(
        new Request(`${BASE}/api/v1/messages/send`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({
            connection_id: connection,
            mode: 'new',
            subject: 'unpaired',
            to: ['recipient@example.test'],
            body: 'BODY_unpaired',
            idempotency_key: 'unpaired',
          }),
        }),
      )
      expect(queued.status).toBe(202)
      queries = []
      offsetMs = 60_000
      worker = compose(unpaired())
      await worker.scheduled({ cron: RAIL })
      quiet()
      expect(mail.sendRequests).toHaveLength(0)
      expect((await lastExecution()).status).toBe('queued')
      // Paired again, a later tick sends it.
      offsetMs = 120_000
      worker = compose()
      await worker.scheduled({ cron: RAIL })
      expect([(await lastExecution()).status, mail.sendRequests.length]).toEqual(['done', 1])
    })

    it('Gmail cron: skipped naming the control plane, before the loader reads', async () => {
      await dbRows()
      queries = []
      worker = compose(unpaired())
      await worker.scheduled({ cron: '*/15 * * * *' })
      quiet()
      expect(lines.filter((l) => l.includes('skipped, control plane: not_paired'))).toHaveLength(1)
    })

    it('Gmail sync Workflow step: throws (retried by the Workflow), before the loader reads', async () => {
      await dbRows()
      queries = []
      worker = compose(unpaired())
      await expect(
        worker.runGmailSyncWorkflow({ payload: { connection_id: connection } }, makeWorkerdStepShim().step),
      ).rejects.toThrow(/control plane not_paired/)
      quiet()
    })
  })

  it('paired, the same cron and Workflow read the settings (the guard is the pairing, not the path)', async () => {
    await dbRows()
    queries = []
    worker = compose()
    await worker.scheduled({ cron: '*/15 * * * *' })
    expect(queries.length).toBeGreaterThan(0)
  })
})
