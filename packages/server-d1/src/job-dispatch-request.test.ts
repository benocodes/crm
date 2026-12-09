import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { TickBudget, type JobInstances, type JobParams, type dispatchJob } from '@vibase/api'
import { seedGmailConnection } from '@vibase/api/test/gmail-sync'
import { fakeR2Bucket } from '@vibase/api/test/objects'
import {
  JOB_DISPATCH_COST,
  PURGE_REQUEST_COST,
  composeD1Worker,
  credentialStoreFor,
  type D1WorkerEnv,
} from './compose.js'
import { countD1 } from './count-d1.js'
import { readDeployment } from './init-deployment.js'
import { AUTH_BASE, AUTH_SECRET } from './test/auth-kit.js'
import { INSTANCE, KEY, openSettingsKit, type Person, type SettingsKit } from './test/connector-settings-kit.js'
import { seedMailbox, type SeededMailbox } from './test/mailbox.js'

// [[CORE941]] group 2 ([[CORE919]] D3, D14, P2, P3; before it [[CHN870]] group 4, the kick): a request that queued a purge (`connections.purge`) or an erasure (`erasures.create`) registers one `dispatchJob` on
// `waitUntil`, never awaited, after its unit commits, with the call budget the invocation has left after the request; any other answer registers none. The job itself runs in the `JOBS` Workflow, never in the request.

type DispatchOptions = Parameters<typeof dispatchJob>[0]

/** `dispatchJob` as the Worker calls it: recorded, and real unless `answer` says otherwise. */
const dispatched = vi.hoisted(() => ({
  calls: [] as { options: unknown; before: number }[],
  answer: null as null | ((options: any, real: (o: any) => Promise<unknown>) => Promise<unknown>),
}))
vi.mock('@vibase/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('@vibase/api')>()
  return {
    ...real,
    dispatchJob: async (options: DispatchOptions) => {
      dispatched.calls.push({ options, before: options.budget?.remaining() ?? Number.NaN })
      return dispatched.answer ? dispatched.answer(options, real.dispatchJob as never) : real.dispatchJob(options)
    },
  }
})

/** The `JOBS` binding as far as the jobs use it; Miniflare accepts a duplicate id, so the binding is a fake. */
function fakeJobs(over: Partial<JobInstances> = {}) {
  const created: { id: string; params: JobParams }[] = []
  const jobs: JobInstances & { created: typeof created } = {
    created,
    create: async (o) => void created.push(o),
    get: async () => {
      throw new Error('not found')
    },
    ...over,
  }
  return jobs
}

let k: SettingsKit
let owner: Person
let box: SeededMailbox
let lines: string[]
let jobs: ReturnType<typeof fakeJobs>

beforeAll(async () => {
  k = await openSettingsKit()
}, 30_000)
afterAll(() => k?.dispose())
beforeEach(async () => {
  dispatched.calls = []
  dispatched.answer = null
  lines = []
  jobs = fakeJobs()
  for (const m of ['log', 'info', 'warn', 'error'] as const)
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
  await k.reset()
  owner = await k.person('owner')
  box = await seedMailbox({ d1: k.w.d1, control: k.w.control }, { ownerId: owner.id, address: 'ann@acme.test' })
})
afterEach(() => vi.restoreAllMocks())

/** One purge request; the registered work is returned, not awaited. */
async function ask(
  worker: ReturnType<typeof composeD1Worker>,
  confirm = box.address,
  id = box.ids[0]!,
  token?: string,
) {
  const pending: Promise<unknown>[] = []
  const res = await worker.fetch(
    new Request(`${AUTH_BASE}/meta/v1/connections/${id}/purge`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token ?? (await owner.session())}`, 'content-type': 'application/json' },
      body: JSON.stringify({ confirm }),
    }),
    { waitUntil: (p) => void pending.push(p) },
  )
  return { status: res.status, body: (await res.json()) as any, pending }
}
const worker = (extra: Record<string, unknown> = {}, deps: Parameters<typeof composeD1Worker>[1] = {}) =>
  k.compose({ BODIES: fakeR2Bucket(), JOBS: jobs, ...extra }, deps)
const purgeRow = async () => (await k.sql('select * from connection_purges'))[0]
const dispatchLines = () => lines.filter((l) => l.startsWith('[dispatch]'))

/** A contact with one address, made as the owner over REST; the erasure request is that person's. */
async function person(worker_: ReturnType<typeof composeD1Worker>, email = 'pat@erase.test') {
  const token = await owner.session()
  const call = async (path: string, body: unknown) => {
    const res = await worker_.fetch(
      new Request(`${AUTH_BASE}${path}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
      { waitUntil: () => {} },
    )
    return { status: res.status, body: (await res.json()) as any }
  }
  const made = await call('/api/v1/contacts', { name: 'Pat Person' })
  expect(made.status, JSON.stringify(made.body)).toBe(201)
  const identity = await call('/api/v1/identities', { kind: 'email', value: email, contact_id: made.body.id })
  expect(identity.status, JSON.stringify(identity.body)).toBe(201)
  return { call, contactId: made.body.id as string, email }
}
/** One erasure request for that person, with the counts their preview showed; the registered work is returned, not awaited. */
async function eraseRequest(worker_: ReturnType<typeof composeD1Worker>, who: Awaited<ReturnType<typeof person>>) {
  const preview = await who.call('/meta/v1/erasures/preview', { contact_id: who.contactId })
  expect(preview.status, JSON.stringify(preview.body)).toBe(200)
  const pending: Promise<unknown>[] = []
  const res = await worker_.fetch(
    new Request(`${AUTH_BASE}/meta/v1/erasures`, {
      method: 'POST',
      headers: { authorization: `Bearer ${await owner.session()}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        contact_id: who.contactId,
        confirm: who.email,
        expected_counts: preview.body.counts,
      }),
    }),
    { waitUntil: (p) => void pending.push(p) },
  )
  return { status: res.status, body: (await res.json()) as any, pending }
}
const erasureRow = async () => (await k.sql('select * from erasures'))[0]

describe('the dispatch of a request that queued a purge', () => {
  it('registers exactly one waitUntil, whose dispatch starts after the unit committed, and does not wait for it', async () => {
    let release!: () => void
    let seen: unknown
    dispatched.answer = async () => {
      seen = await purgeRow()
      await new Promise<void>((go) => (release = go))
      return { outcome: 'idle' }
    }
    const res = await ask(worker())
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    expect(res.pending).toHaveLength(1)
    expect(dispatched.calls).toHaveLength(1)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    expect(seen).toMatchObject({ id: res.body.id, status: 'queued' })
    release()
    await Promise.all(res.pending)
  })

  it('the real dispatch claims the purge and creates one JOBS instance for it; no engine call runs in the request', async () => {
    const bucket = fakeR2Bucket()
    const res = await ask(worker({ BODIES: bucket }))
    await Promise.all(res.pending)
    expect(jobs.created).toHaveLength(1)
    expect(jobs.created[0]!.id).toBe(`job-${jobs.created[0]!.params.token}-0`)
    expect(jobs.created[0]!.params).toMatchObject({ kind: 'purge', job_id: res.body.id, seq: 0 })
    // The lease is the instance's; the purge itself is not run here.
    expect(await purgeRow()).toMatchObject({ lease_token: jobs.created[0]!.params.token })
    expect((await purgeRow()).status).not.toBe('done')
    expect(dispatchLines()).toEqual([`[dispatch] jobs: purge dispatched ${res.body.id}`])
  })

  it('passes the budget the request leaves, at least the dispatcher’s own cost, and no engine options', async () => {
    await Promise.all((await ask(worker())).pending)
    const options = dispatched.calls[0]!.options as DispatchOptions
    expect(dispatched.calls[0]!.before).toBe(50 - PURGE_REQUEST_COST)
    expect(Object.keys(options).sort()).toEqual(
      ['binding', 'budget', 'clock', 'definitions', 'jobs', 'log', 'newId'].sort(),
    )
    expect(50 - PURGE_REQUEST_COST).toBeGreaterThanOrEqual(JOB_DISPATCH_COST)
  })

  it('derives that number from CRON_TICK_BUDGET', async () => {
    await Promise.all((await ask(worker({ CRON_TICK_BUDGET: '300' }))).pending)
    expect(dispatched.calls[0]!.before).toBe(300 - PURGE_REQUEST_COST)
  })

  it.each([
    ['a refused request', async () => ask(worker(), 'wrong@acme.test'), 400],
    ['a request for an unknown connection', async () => ask(worker(), box.address, uuidv7()), 404],
    [
      'a second request (a replay)',
      async () => {
        await Promise.all((await ask(worker())).pending)
        dispatched.calls = []
        return ask(worker())
      },
      202,
    ],
  ])('%s registers none', async (_n, call, status) => {
    const res = await call()
    expect(res.status, JSON.stringify(res.body)).toBe(status)
    expect(res.pending).toEqual([])
    expect(dispatched.calls).toEqual([])
  })

  it('a drifted request (409) registers none', async () => {
    // Both attempts of the request drift: the row it is about to disconnect changes before each commit.
    let n = 0
    const sqlOf = new WeakMap<object, { sql: string; real: D1PreparedLike }>()
    const wrap = (sql: string, inner: D1PreparedLike): D1PreparedLike => {
      const out = {
        bind: (...v: unknown[]) => wrap(sql, inner.bind(...v)),
        run: () => inner.run(),
        all: () => inner.all(),
        first: () => inner.first(),
      } as D1PreparedLike
      sqlOf.set(out, { sql, real: inner })
      return out
    }
    const DB: D1Like = {
      prepare: (q: string) => wrap(q, k.w.d1.prepare(q)),
      async batch(statements: D1PreparedLike[]) {
        if (statements.some((s) => /insert into "connection_purges"/.test(sqlOf.get(s)?.sql ?? '')))
          await k.w.d1.prepare('update connections set updated_at = ?').bind(`2026-11-05T10:00:0${++n}.000Z`).run()
        return k.w.d1.batch(statements.map((s) => sqlOf.get(s)?.real ?? s))
      },
    }
    const { inheritPairing } = await import('./test/kit.js')
    const res = await ask(worker({ DB: inheritPairing(k.w.d1, DB) }))
    expect([res.status, res.body.error?.code], JSON.stringify(res.body)).toEqual([409, 'conflict'])
    expect(n).toBe(2)
    expect(res.pending).toEqual([])
    expect(dispatched.calls).toEqual([])
    expect(await purgeRow()).toBeUndefined()
  })

  it('a throwing dispatch leaves the 202 and logs one line with no address', async () => {
    dispatched.answer = async () => {
      throw new TypeError(`could not read ann@acme.test`)
    }
    const res = await ask(worker())
    expect(res.status).toBe(202)
    await Promise.all(res.pending)
    expect(dispatchLines()).toEqual(['[dispatch] jobs: dispatch failed: TypeError'])
    expect(lines.join('\n')).not.toContain('@')
  })

  it('a failed create leaves the 202, gives the lease up and logs the job and the code, no address', async () => {
    jobs = fakeJobs({
      create: async () => {
        throw Object.assign(new Error('ann@acme.test'), { code: 'workflows_down' })
      },
    })
    const res = await ask(worker())
    expect(res.status).toBe(202)
    await Promise.all(res.pending)
    expect(dispatchLines()).toEqual([
      '[dispatch] jobs: job dispatch: the instance was not created (workflows_down)',
      `[dispatch] jobs: purge create_failed ${res.body.id}`,
    ])
    expect(lines.join('\n')).not.toContain('@')
    expect(await purgeRow()).toMatchObject({ lease_token: null })
  })

  it('dispatches the oldest job of either kind: an older erasure is what the dispatch of a purge request takes', async () => {
    const contact = uuidv7()
    const erasureId = uuidv7()
    const at = '2026-10-01T00:00:00.000Z'
    await k.w.d1
      .prepare(
        "insert into erasures (id, contact_id, contact_ids, identity_ids, status, created_by, created_at, updated_at) values (?, ?, ?, '[]', 'queued', ?, ?, ?)",
      )
      .bind(erasureId, contact, JSON.stringify([contact]), owner.id, at, at)
      .run()
    const res = await ask(worker())
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    await Promise.all(res.pending)
    expect(dispatchLines()).toEqual([`[dispatch] jobs: erasure dispatched ${erasureId}`])
    expect(jobs.created.map((c) => [c.params.kind, c.params.job_id])).toEqual([['erasure', erasureId]])
    expect((await purgeRow()).status).toBe('queued')
  })

  it.each([
    ['BODIES', { BODIES: undefined }],
    ['JOBS', { JOBS: undefined }],
  ])('without the %s binding nothing is registered; the tick’s line says why', async (_n, extra) => {
    const res = await ask(worker(extra))
    expect(res.status).toBe(202)
    expect(res.pending).toEqual([])
    expect(dispatched.calls).toEqual([])
    expect(jobs.created).toEqual([])
  })
})

describe('the dispatch of a request that queued an erasure (D14, 879.1 superseded)', () => {
  it('registers exactly one waitUntil after the unit committed; the real dispatch creates one JOBS instance for the erasure', async () => {
    const w = worker()
    const who = await person(w)
    let seen: unknown
    dispatched.answer = async (options, real) => {
      seen = await erasureRow()
      return real(options)
    }
    const res = await eraseRequest(w, who)
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    expect(res.pending).toHaveLength(1)
    await Promise.all(res.pending)
    expect(seen).toMatchObject({ id: res.body.id, status: 'queued' })
    expect(dispatched.calls).toHaveLength(1)
    expect(dispatched.calls[0]!.before).toBe(50 - PURGE_REQUEST_COST)
    expect(jobs.created.map((c) => [c.params.kind, c.params.job_id])).toEqual([['erasure', res.body.id]])
    expect(dispatchLines()).toEqual([`[dispatch] jobs: erasure dispatched ${res.body.id}`])
    // No engine call ran in the request: the person's contact is soft-deleted by the unit, the rest waits for the instance.
    expect((await erasureRow()).status).not.toBe('done')
  })

  it('the request costs no more than PURGE_REQUEST_COST, and the whole invocation with its dispatch stays inside 50 (measured)', async () => {
    const spent = new TickBudget(1000)
    const w = composeD1Worker(
      {
        DB: countD1(k.w.d1, spent),
        CONTROL_DB: countD1(k.w.control, spent),
        BODIES: fakeR2Bucket(),
        JOBS: jobs,
        AUTH_PROVIDER: 'better-auth',
        AUTH_SECRET,
        ...INSTANCE,
      } as unknown as D1WorkerEnv,
      {},
    )
    const who = await person(w)
    const preview = await who.call('/meta/v1/erasures/preview', { contact_id: who.contactId })
    const token = await owner.session()
    let atRegistration = -1
    dispatched.answer = async (options, real) => {
      atRegistration = spent.used
      return real(options)
    }
    spent.used = 0
    const pending: Promise<unknown>[] = []
    const res = await w.fetch(
      new Request(`${AUTH_BASE}/meta/v1/erasures`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ contact_id: who.contactId, confirm: who.email, expected_counts: preview.body.counts }),
      }),
      { waitUntil: (p) => void pending.push(p) },
    )
    expect(res.status).toBe(202)
    await Promise.all(pending)
    // The measured cost of the dearest erasure request here: a change must be weighed against PURGE_REQUEST_COST.
    expect(atRegistration).toBe(MEASURED_ERASURE_REQUEST_COST)
    expect(atRegistration).toBeLessThanOrEqual(PURGE_REQUEST_COST)
    expect(jobs.created).toHaveLength(1)
    expect(spent.used + jobs.created.length).toBeLessThanOrEqual(50)
  })

  it('a replay (the person already has an unfinished erasure) and a refusal register none', async () => {
    const w = worker()
    const who = await person(w)
    expect((await eraseRequest(w, who)).status).toBe(202)
    dispatched.calls = []
    // The unit soft-deleted the contact: asking again finds the unfinished record and answers it.
    const again = await w.fetch(
      new Request(`${AUTH_BASE}/meta/v1/erasures`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await owner.session()}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          contact_id: who.contactId,
          confirm: who.email,
          expected_counts: { erase: {}, keep: {}, cleared: {} },
        }),
      }),
      { waitUntil: (p) => void dispatched.calls.push({ options: p, before: -1 }) },
    )
    expect(again.status).toBe(202)
    expect(dispatched.calls).toEqual([])
    const refused = await w.fetch(
      new Request(`${AUTH_BASE}/meta/v1/erasures`, {
        method: 'POST',
        headers: { authorization: `Bearer ${await owner.session()}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          contact_id: uuidv7(),
          confirm: 'x@y.test',
          expected_counts: { erase: {}, keep: {}, cleared: {} },
        }),
      }),
      { waitUntil: (p) => void dispatched.calls.push({ options: p, before: -1 }) },
    )
    expect(refused.status).toBeGreaterThanOrEqual(400)
    expect(dispatched.calls).toEqual([])
  })

  it('a throwing dispatch leaves the 202 and logs one line', async () => {
    const w = worker()
    const who = await person(w)
    dispatched.answer = async () => {
      throw new TypeError('could not read pat@erase.test')
    }
    const res = await eraseRequest(w, who)
    expect(res.status).toBe(202)
    await Promise.all(res.pending)
    expect(dispatchLines()).toEqual(['[dispatch] jobs: dispatch failed: TypeError'])
    expect(lines.join('\n')).not.toContain('@')
  })

  it.each([
    ['BODIES', { BODIES: undefined }],
    ['JOBS', { JOBS: undefined }],
  ])('without the %s binding nothing is registered', async (_n, extra) => {
    const w = worker(extra)
    const who = await person(w)
    const res = await eraseRequest(w, who)
    expect(res.status).toBe(202)
    expect(res.pending).toEqual([])
    expect(jobs.created).toEqual([])
  })
})

// The matrix of group 2: every operation that dispatches × every surface it is reachable on, read from its declaration (both are `surface: 'meta'`, `sessionOnly`, D1-only). A `meta` operation is reached by REST
// (`/meta/v1/...`, above) and by an MCP `tools/call`, which runs the same executor; the MCP caller here is the owner's session token, which a `sessionOnly` operation accepts.
describe('the matrix: operation x surface', () => {
  async function mcp(w: ReturnType<typeof composeD1Worker>, name: string, args: Record<string, unknown>) {
    const pending: Promise<unknown>[] = []
    const res = await w.fetch(
      new Request(`${AUTH_BASE}/mcp`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${await owner.session()}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }),
      { waitUntil: (p) => void pending.push(p) },
    )
    return { status: res.status, body: (await res.json()) as any, pending }
  }

  it('connections.purge over REST registers one (above); over MCP it registers one, the same executor', async () => {
    const w = worker()
    const res = await mcp(w, 'connections_purge', { id: box.ids[0], confirm: box.address })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.result.isError, JSON.stringify(res.body)).toBeFalsy()
    expect(res.pending).toHaveLength(1)
    await Promise.all(res.pending)
    expect(jobs.created.map((c) => c.params.kind)).toEqual(['purge'])
  })

  it('erasures.create over REST registers one (above); over MCP it registers one, the same executor', async () => {
    const w = worker()
    const who = await person(w)
    const preview = await who.call('/meta/v1/erasures/preview', { contact_id: who.contactId })
    const res = await mcp(w, 'erasures_create', {
      contact_id: who.contactId,
      confirm: who.email,
      expected_counts: preview.body.counts,
    })
    expect(res.status, JSON.stringify(res.body)).toBe(200)
    expect(res.body.result.isError, JSON.stringify(res.body)).toBeFalsy()
    expect(res.pending).toHaveLength(1)
    await Promise.all(res.pending)
    expect(jobs.created.map((c) => c.params.kind)).toEqual(['erasure'])
  })
})

describe('the budget number (P5)', () => {
  const PUSH_VARS = {
    GOOGLE_CLIENT_ID: 'fake-client-id.apps.test',
    GOOGLE_CLIENT_SECRET: 'fake-client-secret',
    GMAIL_TOPIC_NAME: 'projects/vb-p/topics/gmail.watch',
    GMAIL_PUSH_SUBSCRIPTION: 'projects/vb-p/subscriptions/gmail.push',
    GMAIL_PUSH_SERVICE_ACCOUNT: 'gmail-push@vb-p.iam.gserviceaccount.com',
    GMAIL_SYNC: { create: async () => {} },
  }

  /** A connected mailbox with a watch and a real sealed token, so the request stops the watch (the dearest request: push on). */
  async function watched() {
    const link = (await readDeployment(k.w.d1))!
    const now = new Date('2026-11-05T10:00:00.000Z')
    const id = await seedGmailConnection(
      {
        binding: d1Binding(k.w.d1, link),
        credentials: credentialStoreFor({ CONTROL_DB: k.w.control }),
        d1: k.w.d1,
        env: () => ({
          actor: { id: owner.id, kind: 'user' },
          organizationId: link.organizationId,
          scopes: undefined as never,
          now,
          newId: () => uuidv7(now),
          randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
        }),
      } as never,
      { key: KEY, refreshToken: 'refresh-1', mailbox: 'watched@acme.test' },
    )
    await k.w.d1
      .prepare(
        "insert into connection_watches (connection_id, address, expires_at, created_by, created_at) values (?, 'watched@acme.test', '2027-01-01T00:00:00.000Z', ?, ?)",
      )
      .bind(id, owner.id, now.toISOString())
      .run()
    return id
  }

  it('the request costs no more than PURGE_REQUEST_COST, and the dispatch it then makes stays inside what is left, the whole invocation inside 50', async () => {
    const id = await watched()
    const token = await owner.session()
    const spent = new TickBudget(1000)
    const google: string[] = []
    const bucket = fakeR2Bucket()
    const counting = composeD1Worker(
      {
        DB: countD1(k.w.d1, spent),
        CONTROL_DB: countD1(k.w.control, spent),
        BODIES: bucket,
        JOBS: jobs,
        AUTH_PROVIDER: 'better-auth',
        AUTH_SECRET,
        ...INSTANCE,
        ...PUSH_VARS,
      } as unknown as D1WorkerEnv,
      {
        fetch: (async (input: Parameters<typeof fetch>[0]) => {
          const url = new URL(String(input instanceof Request ? input.url : input))
          google.push(url.pathname)
          spent.spend(1)
          return url.pathname.endsWith('/stop')
            ? new Response(null, { status: 204 })
            : Response.json({ access_token: 'access-1', expires_in: 3600, token_type: 'Bearer' })
        }) as typeof fetch,
      },
    )
    let atRegistration = 0
    let run: { remaining: number; used: number } | null = null
    dispatched.answer = async (options, real) => {
      atRegistration = spent.used
      const before = options.budget.remaining()
      const out = await real(options)
      run = { remaining: before, used: before - options.budget.remaining() }
      return out
    }
    const res = await ask(counting, 'watched@acme.test', id, token)
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    expect(google, 'the watch was stopped').toHaveLength(2)
    await Promise.all(res.pending)
    // A cold isolate's first request, measured: a change here must be weighed against PURGE_REQUEST_COST.
    expect(atRegistration).toBe(MEASURED_REQUEST_COST)
    expect(atRegistration).toBeLessThanOrEqual(PURGE_REQUEST_COST)
    expect(run!.remaining).toBe(50 - PURGE_REQUEST_COST)
    expect(run!.used).toBeGreaterThan(0)
    expect(run!.used).toBeLessThanOrEqual(run!.remaining)
    expect(jobs.created).toHaveLength(1)
    // D1 queries on both databases plus outbound calls (spent) plus the Workflow create: the whole invocation.
    expect(spent.used + jobs.created.length).toBeLessThanOrEqual(50)
    expect((await purgeRow()).status).not.toBe('done')
  })

  it('while Google recording is on, the watch stop a purge makes is recorded, as a delete’s is (CHN5 D92)', async () => {
    const id = await watched()
    const token = await owner.session()
    const bucket = fakeR2Bucket()
    const recording = composeD1Worker(
      {
        DB: k.w.d1,
        CONTROL_DB: k.w.control,
        BODIES: bucket,
        JOBS: jobs,
        AUTH_PROVIDER: 'better-auth',
        AUTH_SECRET,
        ...INSTANCE,
        ...PUSH_VARS,
        GOOGLE_RECORDING_UNTIL: new Date(Date.now() + 3_600_000).toISOString(),
      } as unknown as D1WorkerEnv,
      {
        fetch: (async (input: Parameters<typeof fetch>[0]) =>
          String(input instanceof Request ? input.url : input).endsWith('/stop')
            ? new Response(null, { status: 204 })
            : Response.json({ access_token: 'access-1', expires_in: 3600, token_type: 'Bearer' })) as typeof fetch,
      },
    )
    dispatched.answer = async () => ({ outcome: 'idle' })
    const res = await ask(recording, 'watched@acme.test', id, token)
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    expect(res.pending).toHaveLength(1)
    expect([...bucket.objects.keys()].filter((key) => key.startsWith('_recordings/'))).not.toEqual([])
  })
})

/** What the dearest purge request spends: D1 queries on both databases (a batch is one) plus outbound calls. */
const MEASURED_REQUEST_COST = 14

/** What an erasure request spends before its dispatch is registered: D1 queries on both databases (a batch is one). */
const MEASURED_ERASURE_REQUEST_COST = 11
