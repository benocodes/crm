import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { d1Binding, type D1Like, type D1PreparedLike } from '@vibase/storage-d1'
import { TickBudget, PURGE_TICK_CHUNK_SIZE, JOB_TICK_MAX_KEYS, type runNextJob } from '@vibase/api'
import { seedGmailConnection } from '@vibase/api/test/gmail-sync'
import { fakeR2Bucket } from '@vibase/api/test/objects'
import { PURGE_REQUEST_COST, composeD1Worker, credentialStoreFor, type D1WorkerEnv } from './compose.js'
import { countD1 } from './count-d1.js'
import { readDeployment } from './init-deployment.js'
import { AUTH_BASE, AUTH_SECRET } from './test/auth-kit.js'
import { INSTANCE, KEY, openSettingsKit, type Person, type SettingsKit } from './test/connector-settings-kit.js'
import { seedMailbox, type SeededMailbox } from './test/mailbox.js'

// [[CHN870]] group 4 ([[CHN857]] §E, P5, P6, 868.16): the kick. A request that queued a purge registers one `runNextJob` on `waitUntil`, never awaited,
// with the call budget the invocation has left after the request; any other answer registers none.

type JobRunOptions = Parameters<typeof runNextJob>[0]

/** The runner as the Worker calls it: recorded, and real unless `answer` says otherwise. */
const kick = vi.hoisted(() => ({
  calls: [] as { options: unknown; before: number }[],
  answer: null as null | ((options: any, real: (o: any) => Promise<unknown>) => Promise<unknown>),
}))
vi.mock('@vibase/api', async (importOriginal) => {
  const real = await importOriginal<typeof import('@vibase/api')>()
  return {
    ...real,
    runNextJob: async (options: JobRunOptions) => {
      kick.calls.push({ options, before: options.budget?.remaining() ?? Number.NaN })
      return kick.answer ? kick.answer(options, real.runNextJob as never) : real.runNextJob(options)
    },
  }
})

let k: SettingsKit
let owner: Person
let box: SeededMailbox
let lines: string[]

beforeAll(async () => {
  k = await openSettingsKit()
}, 30_000)
afterAll(() => k?.dispose())
beforeEach(async () => {
  kick.calls = []
  kick.answer = null
  lines = []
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
  k.compose({ BODIES: fakeR2Bucket(), ...extra }, deps)
const purgeRow = async () => (await k.sql('select * from connection_purges'))[0]
const kickLines = () => lines.filter((l) => l.startsWith('[kick]'))

describe('the kick', () => {
  it('registers exactly one waitUntil, whose run starts after the unit committed, and does not wait for it', async () => {
    let release!: () => void
    let seen: unknown
    kick.answer = async () => {
      seen = await purgeRow()
      await new Promise<void>((go) => (release = go))
      return { outcome: 'idle' }
    }
    const res = await ask(worker())
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    expect(res.pending).toHaveLength(1)
    expect(kick.calls).toHaveLength(1)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    expect(seen).toMatchObject({ id: res.body.id, status: 'queued' })
    release()
    await Promise.all(res.pending)
  })

  it('the real runner, kicked, takes a purge of a mailbox with no mail to done', async () => {
    const res = await ask(worker())
    await Promise.all(res.pending)
    expect((await purgeRow()).status).toBe('done')
    expect(kickLines()).toEqual([`[kick] connections.purge: purge done ${res.body.id}`])
  })

  it('passes the budget the request leaves, the tick’s chunk and key sizes and the runner’s own time budget', async () => {
    await Promise.all((await ask(worker())).pending)
    const options = kick.calls[0]!.options as JobRunOptions
    expect(kick.calls[0]!.before).toBe(50 - PURGE_REQUEST_COST)
    expect([options.chunkSize, options.maxKeys, options.timeBudgetMs]).toEqual([
      PURGE_TICK_CHUNK_SIZE,
      JOB_TICK_MAX_KEYS,
      undefined,
    ])
  })

  it('derives that number from CRON_TICK_BUDGET', async () => {
    await Promise.all((await ask(worker({ CRON_TICK_BUDGET: '300' }))).pending)
    expect(kick.calls[0]!.before).toBe(300 - PURGE_REQUEST_COST)
  })

  it.each([
    ['a refused request', async () => ask(worker(), 'wrong@acme.test'), 400],
    ['a request for an unknown connection', async () => ask(worker(), box.address, uuidv7()), 404],
    [
      'a second request',
      async () => {
        // The first request's run is answered without running, so its purge is still unfinished.
        kick.answer = async () => ({ outcome: 'idle' })
        await Promise.all((await ask(worker())).pending)
        kick.calls = []
        return ask(worker())
      },
      202,
    ],
  ])('%s registers none', async (_n, call, status) => {
    const res = await call()
    expect(res.status, JSON.stringify(res.body)).toBe(status)
    expect(res.pending).toEqual([])
    expect(kick.calls).toEqual([])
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
    expect(kick.calls).toEqual([])
    expect(await purgeRow()).toBeUndefined()
  })

  it('a throwing kick leaves the 202 and logs one line with no address', async () => {
    kick.answer = async () => {
      throw new TypeError(`could not read ann@acme.test`)
    }
    const res = await ask(worker())
    expect(res.status).toBe(202)
    await Promise.all(res.pending)
    expect(kickLines()).toEqual(['[kick] connections.purge: purge stage failed: TypeError'])
    expect(lines.join('\n')).not.toContain('@')
  })

  it('a failed run is logged with the purge id and code', async () => {
    kick.answer = async () => ({ outcome: 'failed', kind: 'purge', job_id: (await purgeRow()).id, code: 'drift' })
    const res = await ask(worker())
    await Promise.all(res.pending)
    expect(kickLines()).toEqual([`[kick] connections.purge: purge failed ${res.body.id} (drift)`])
  })

  it('runs the oldest job of either kind: an older erasure is what the kick of a purge request takes', async () => {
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
    expect(kickLines()).toEqual([`[kick] connections.purge: erasure done ${erasureId}`])
    expect((await k.sql('select status from erasures'))[0].status).toBe('done')
    expect((await purgeRow()).status).toBe('queued')
  })

  it('without a BODIES bucket nothing is registered; the cron stage says why', async () => {
    const res = await ask(k.compose({ BODIES: undefined }))
    expect(res.status).toBe(202)
    expect(res.pending).toEqual([])
    expect(kick.calls).toEqual([])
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

  it('the request costs no more than PURGE_REQUEST_COST, and the run it then kicks stays inside what is left', async () => {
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
    kick.answer = async (options, real) => {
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
    expect((await purgeRow()).status).toBe('done')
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
    kick.answer = async () => ({ outcome: 'idle' })
    const res = await ask(recording, 'watched@acme.test', id, token)
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    expect(res.pending).toHaveLength(1)
    expect([...bucket.objects.keys()].filter((key) => key.startsWith('_recordings/'))).not.toEqual([])
  })
})

/** What the dearest purge request spends: D1 queries on both databases (a batch is one) plus outbound calls. */
const MEASURED_REQUEST_COST = 14
