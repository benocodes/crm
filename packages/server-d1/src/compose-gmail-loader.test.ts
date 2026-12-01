import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import {
  CALLBACK_PATH,
  ScopeSet,
  parseGmailConfig,
  parsePushConfig,
  sealToken,
  type GmailLoad,
  type GmailLoader,
} from '@vibase/api'
import { FakeGmail } from '@vibase/api/test/gmail'
import { FAKE_GOOGLE_ORIGIN, FakeGoogle } from '@vibase/api/test/google'
import { fakeR2Bucket } from '@vibase/api/test/objects'
import { nodeStreams } from '@vibase/api/test/streams'
import { makeWorkerdStepShim } from '@vibase/api/test/workerd-boundary'
import { clerkUser, mintClerkToken } from '@vibase/api/test/clerk'
import { d1Binding } from '@vibase/storage-d1'
import { connectMailbox } from '../../api/src/connections/connect-mailbox.js'
import { bootstrapD1, clerkKit, composeD1Worker, openWorkerD1, type ClerkKit, type WorkerD1 } from './test/kit.js'
import { credentialStoreFor } from './compose.js'

// [[CHN737]] charter group 2 (D5: "every Gmail path awaits the loader on each use"; P1, P2, P3): one composed Worker whose loader's answer changes between two
// uses of each path, in both orders. The Worker's variables hold no Gmail value, so only the loader (the P5 seam) can configure anything.
const KEY = new Uint8Array(32).fill(11)
const ENV = {
  GOOGLE_CLIENT_ID: 'fake-client',
  GOOGLE_CLIENT_SECRET: 'fake-secret',
  OAUTH_STATE_SECRET: 'fake-state-secret',
  CREDENTIALS_KEY: Buffer.from(KEY).toString('base64'),
}
const PUSH_ENV = {
  GMAIL_TOPIC_NAME: 'projects/p/topics/gmail.watch',
  GMAIL_PUSH_SUBSCRIPTION: 'projects/p/subscriptions/gmail.push',
  GMAIL_PUSH_SERVICE_ACCOUNT: 'push@p.iam.gserviceaccount.com',
  PUBLIC_BASE_URL: 'https://vibase.test',
}
const BASE = 'https://vibase.test'
const SYNC_CRON = '*/15 * * * *'

const UNCONFIGURED: GmailLoad = {
  source: 'none',
  config: null,
  problems: [],
  push: null,
  pushProblems: [],
  pushOn: false,
}
const configured = (push: boolean): GmailLoad => ({
  source: 'deployment',
  config: parseGmailConfig(ENV).config!,
  problems: [],
  push: push ? parsePushConfig(PUSH_ENV).config! : null,
  pushProblems: [],
  pushOn: push,
})

let answer: GmailLoad = UNCONFIGURED
/** Moves the composed Worker's clock ahead, for a retry that is due later. */
let offsetMs = 0
const loader: GmailLoader = { load: async () => answer }

let w: WorkerD1,
  ck: ClerkKit,
  google: FakeGoogle,
  mail: FakeGmail,
  bucket = fakeR2Bucket()
let owner: string, org: string, token: string, connection: string
let created: Array<{ id: string; params: { connection_id: string } }>
let lines: string[]

const fakeFetch: typeof fetch = async (input, init) => {
  const req = new Request(input as RequestInfo, init)
  const url = new URL(req.url)
  if (url.hostname === 'oauth2.googleapis.com')
    return google.fetch(`${FAKE_GOOGLE_ORIGIN}${url.pathname}${url.search}`, {
      method: req.method,
      headers: req.headers,
      body: req.method === 'POST' ? await req.text() : undefined,
    })
  if (url.hostname === 'gmail.googleapis.com') return mail.handle(req, (t) => google.isAccessToken(t))
  return ck.fetch(input, init)
}
const workerEnv = () => ({
  ...ck.env,
  DB: w.d1,
  BODIES: bucket,
  GMAIL_SYNC: {
    create: async (o: { id: string; params: { connection_id: string } }) => void created.push(o),
  },
})
/** One composed Worker per test: every "second use" below is a second use of the same Worker. */
let worker: ReturnType<typeof composeD1Worker>
const compose = () =>
  composeD1Worker(workerEnv(), {
    fetch: fakeFetch,
    gmailLoader: loader,
    streams: nodeStreams(),
    clock: () => new Date(Date.now() + offsetMs),
  })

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

beforeAll(async () => {
  w = await openWorkerD1()
  ck = await clerkKit()
  google = await FakeGoogle.create({ clientId: ENV.GOOGLE_CLIENT_ID, clientSecret: ENV.GOOGLE_CLIENT_SECRET })
}, 30_000)
afterAll(() => w?.dispose())
afterEach(() => vi.restoreAllMocks())

beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  answer = UNCONFIGURED
  offsetMs = 0
  created = []
  lines = []
  for (const k of ['log', 'info', 'warn', 'error'] as const)
    vi.spyOn(console, k).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
  bucket = fakeR2Bucket()
  mail = new FakeGmail([], { profile: { emailAddress: 'owner@vibase.test', historyId: '1000' } })
  mail.watchClock = () => Date.now()
  const boot = await bootstrapD1(w.d1, {
    organizationName: 'Loader test',
    agentName: 'seed-agent',
    authOrgId: ck.issuer.issuer,
  })
  org = boot.organizationId
  token = await mintClerkToken(ck.issuer, { sub: 'user_loader_owner', extra: { vibase_role: 'owner' } })
  ck.profiles.set(
    'user_loader_owner',
    clerkUser({ id: 'user_loader_owner', email: 'owner@vibase.test', role: 'owner' }),
  )
  worker = compose()
  owner = (await call('GET', '/meta/v1/me')).body.principal.id
  const now = new Date()
  connection = (
    await connectMailbox(
      {
        binding: d1Binding(w.d1, { organizationId: org, authProvider: 'clerk', authOrgId: ck.issuer.issuer }),
        credentials: credentialStoreFor({ CONTROL_DB: w.control }, org),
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
        google_sub: 'loader-owner',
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

/** Both orders: off then on, and on then off (what cycle c's DELETE relies on). */
const ORDERS = [
  ['unconfigured, then configured', [false, true]],
  ['configured, then unconfigured', [true, false]],
] as const

/** Runs `use` twice on the one Worker, the loader answering `on ? configured : unconfigured` for each. */
async function twice(
  order: readonly [boolean, boolean],
  push: boolean,
  use: (on: boolean, n: number) => Promise<void>,
) {
  for (const [n, on] of order.entries()) {
    answer = on ? configured(push) : UNCONFIGURED
    await use(on, n)
  }
}

describe.each(ORDERS)('%s: every path follows the answer of this use', (_label, order) => {
  it('connections.authorize (handler)', async () => {
    await twice(order, false, async (on) => {
      const res = await call('POST', '/meta/v1/connections/authorize', { provider: 'google' })
      if (on) {
        expect(res.status).toBe(200)
        expect(new URL(res.body.authorize_url).searchParams.get('client_id')).toBe(ENV.GOOGLE_CLIENT_ID)
      } else expect([res.status, res.body.error.code]).toEqual([501, 'provider_not_configured'])
    })
  })

  it('connections.sync (handler)', async () => {
    await twice(order, false, async (on) => {
      const before = created.length
      const res = await call('POST', `/meta/v1/connections/${connection}/sync`)
      if (on) {
        expect(res.status).toBe(202)
        expect(created).toHaveLength(before + 1)
      } else {
        expect([res.status, res.body.error.code]).toEqual([501, 'provider_not_configured'])
        expect(created).toHaveLength(before)
      }
    })
  })

  it('the OAuth callback (handler)', async () => {
    await twice(order, false, async (on) => {
      const res = await worker.fetch(new Request(`${BASE}${CALLBACK_PATH}`))
      const text = await res.text()
      if (on) {
        expect(res.status).toBe(400)
        expect(text).toContain('<code>state_invalid</code>')
      } else expect([res.status, JSON.parse(text).error.code]).toEqual([404, 'not_found'])
    })
  })

  it('POST /inbound/gmail (handler, P3)', async () => {
    await twice(order, true, async (on) => {
      const res = await worker.fetch(new Request(`${BASE}/inbound/gmail`, { method: 'POST', body: '{}' }))
      expect(res.status).toBe(on ? 401 : 404)
    })
  })

  it('connections.delete stops the watch only when this use says push is on (handler)', async () => {
    // The order is the push answer; the delete itself needs no Gmail, so both answers keep Gmail configured.
    const on = order[1]
    answer = configured(order[0])
    await w.d1
      .prepare(
        'insert into connection_watches (connection_id, organization_id, created_by, created_at, address, expires_at) values (?, ?, ?, ?, ?, ?)',
      )
      .bind(connection, org, owner, new Date().toISOString(), 'owner@vibase.test', '2030-01-01T00:00:00.000Z')
      .run()
    answer = configured(on)
    const res = await call('DELETE', `/meta/v1/connections/${connection}`)
    expect(res.status).toBe(204)
    expect(mail.calls.filter((c) => c.op === 'stop')).toHaveLength(on ? 1 : 0)
  })

  it('a send through the rail (transport, P2): no transport, or a Gmail send', async () => {
    await twice(order, false, async (on, n) => {
      const sentBefore = mail.sendRequests.length
      const res = await call('POST', '/api/v1/messages/send', {
        connection_id: connection,
        mode: 'new',
        subject: `Loader ${n}`,
        to: ['recipient@example.test'],
        body: `LOADER_BODY_${n}`,
        idempotency_key: `loader-${n}`,
      })
      expect(res.status).toBe(202)
      const row = (await sql('select * from action_executions order by id desc limit 1'))[0]
      if (on) {
        expect(row.status).toBe('done')
        expect(mail.sendRequests).toHaveLength(sentBefore + 1)
      } else {
        // Today's no-transport outcome: failed with provider_rejected and never stamped as dispatched.
        expect([row.status, row.error_code, row.dispatched_at]).toEqual(['failed', 'provider_rejected', null])
        expect(mail.sendRequests).toHaveLength(sentBefore)
      }
    })
  })

  it('the cron’s sync requests (cron)', async () => {
    await twice(order, false, async (on) => {
      const before = created.length
      lines.length = 0
      await w.d1.prepare('update connection_sync_state set sync_requested_at = null, last_success_at = null').run()
      await worker.scheduled({ cron: SYNC_CRON, scheduledTime: Date.now() })
      expect(lines.some((l) => l.includes(SYNC_CRON) && l.includes('Gmail work skipped'))).toBe(!on)
      expect(created.length - before).toBe(on ? 1 : 0)
    })
  })

  it('the cron’s watch renewal (cron)', async () => {
    // Gmail stays configured; what changes between the ticks is push.
    for (const on of order) {
      answer = configured(on)
      await w.d1.prepare('delete from connection_watches').run()
      const before = mail.calls.filter((c) => c.op === 'watch').length
      await worker.scheduled({ cron: SYNC_CRON, scheduledTime: Date.now() })
      expect(mail.calls.filter((c) => c.op === 'watch').length - before).toBe(on ? 1 : 0)
    }
  })

  it('a Workflow step’s runtime (step)', async () => {
    await twice(order, false, async (on) => {
      const run = worker.runGmailSyncWorkflow({ payload: { connection_id: connection } }, makeWorkerdStepShim().step)
      if (on) await expect(run).resolves.toMatchObject({ end: 'complete' })
      else await expect(run).rejects.toThrow('Gmail is not configured on this deployment')
    })
  })
})

describe('an execution already dispatched when Gmail goes (P2)', () => {
  it('ends as with no transport: outcome_unknown, with no second send', async () => {
    answer = configured(false)
    // The send reaches Gmail and the answer is lost: the execution stays queued, stamped as dispatched.
    mail.failWhen((c) => c.op === 'send', new Error('response lost'))
    await call('POST', '/api/v1/messages/send', {
      connection_id: connection,
      mode: 'new',
      subject: 'Lost',
      to: ['recipient@example.test'],
      body: 'LOADER_LOST',
      idempotency_key: 'loader-lost',
    })
    const queued = (await sql('select * from action_executions'))[0]
    expect([queued.status, queued.dispatched_at === null]).toEqual(['queued', false])
    const attempts = mail.calls.length
    answer = UNCONFIGURED
    offsetMs = 60 * 60_000
    await worker.scheduled({ cron: '* * * * *' })
    const row = (await sql('select * from action_executions'))[0]
    expect([row.status, row.error_code]).toEqual(['failed', 'outcome_unknown'])
    expect(mail.calls).toHaveLength(attempts)
  })
})

describe('one use, one answer (P1)', () => {
  it('each Workflow step asks again: Gmail removed after the first steps stops the run at the next one', async () => {
    answer = configured(false)
    const shim = makeWorkerdStepShim()
    const names: string[] = []
    const step = {
      ...shim.step,
      do: (async (name: string, a: unknown, b?: unknown) => {
        names.push(name)
        if (names.length === 3) answer = UNCONFIGURED
        return (shim.step.do as (...args: unknown[]) => Promise<unknown>)(name, ...(b ? [a, b] : [a]))
      }) as typeof shim.step.do,
      sleep: shim.step.sleep.bind(shim.step),
    }
    await expect(worker.runGmailSyncWorkflow({ payload: { connection_id: connection } }, step)).rejects.toThrow(
      'Gmail is not configured on this deployment',
    )
    expect(names.length).toBe(3)
  })
})
