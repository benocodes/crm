import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { sealToken, ScopeSet, TickBudget, r2ObjectStore } from '@vibase/api'
import { connectMailbox } from '../../api/src/connections/connect-mailbox.js'
import { FakeGmail } from '@vibase/api/test/gmail'
import { gmailFixture } from '@vibase/api/test/gmail-fixtures'
import { fakeR2Bucket } from '@vibase/api/test/objects'
import { rig, SERVER } from '../../cli/src/test/harness.js'
import { mintOAuthToken } from '@vibase/api/test/clerk'
import { createMigrationTracker, namedInSchema, recordMigrations } from '@vibase/storage-d1/test'
import { MIGRATIONS } from '@vibase/storage-d1'
import { mintClerkToken } from '@vibase/api/test/clerk'
import {
  bootstrapD1,
  clerkKit,
  openWorkerD1,
  meterD1,
  type WorkerD1,
  type ClerkKit,
  composeD1Worker,
} from './test/kit.js'
import { d1Binding } from '@vibase/storage-d1'
import { runGmailSync } from '@vibase/api/test/gmail-sync'
import { nodeStreams } from '@vibase/api/test/streams'
import { credentialStoreFor } from './compose.js'

let w: WorkerD1, ck: ClerkKit, connection: string, owner: string, org: string, token: string
let spoilFirstConfirmation = false
const confirmedOnce = new Set<string>()
let now = new Date(),
  mail: FakeGmail,
  bucket = fakeR2Bucket(),
  fetches = 0,
  starts = 0
const key = new Uint8Array(32).fill(11)
const keyEncoded = btoa(String.fromCharCode(...key))
const f: typeof fetch = async (input, init) => {
  fetches++
  const url = new URL(String(input))
  if (url.hostname === 'oauth2.googleapis.com')
    return Response.json({ access_token: 'fake-access', refresh_token: `rotated-fake-refresh-${fetches}` })
  if (url.hostname === 'gmail.googleapis.com') {
    const res = await mail.handle(new Request(String(input), init), (t) => t === 'fake-access')
    if (
      spoilFirstConfirmation &&
      url.searchParams.get('format') === 'metadata' &&
      url.pathname.includes('/messages/sent-')
    ) {
      const m = (await res.json()) as any
      if (!confirmedOnce.has(m.id)) {
        confirmedOnce.add(m.id)
        m.payload.headers = [{ name: 'Message-ID', value: '<unconfirmed@example.test>' }]
      }
      return Response.json(m)
    }
    return res
  }
  if (url.hostname === 'hook.test') return new Response(null, { status: 200 })
  return ck.fetch(input, init)
}
const env = (db = w.d1) => ({
  ...ck.env,
  DB: db,
  BODIES: bucket,
  // [[CORE941]]: the job stage only dispatches, and only with the `JOBS` binding; bound, an idle tick costs the dispatcher's one claim read, as the purge stage's did.
  JOBS: { create: async () => {}, get: async () => Promise.reject(new Error('not found')) },
  GOOGLE_CLIENT_ID: 'fake-client',
  GOOGLE_CLIENT_SECRET: 'fake-secret',
  OAUTH_STATE_SECRET: 'fake-state-secret',
  CREDENTIALS_KEY: keyEncoded,
  GMAIL_SYNC: {
    create: async () => {
      starts++
    },
  },
})
const worker = (db = w.d1) => composeD1Worker(env(db), { fetch: f, clock: () => now })
const req = async (wk: ReturnType<typeof worker>, method: string, path: string, body?: unknown) => {
  const pending: Promise<unknown>[] = []
  const res = await wk.fetch(
    new Request('https://vibase.test' + path, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }),
    {
      waitUntil: (p) => {
        pending.push(p)
      },
    },
  )
  await Promise.all(pending)
  return { status: res.status, body: (await res.json()) as any }
}
const direct = (wk: ReturnType<typeof worker>, i = 0) =>
  req(wk, 'POST', '/api/v1/messages/send', {
    connection_id: connection,
    mode: 'new',
    subject: 'Outbound',
    to: ['recipient@example.test'],
    body: `PRIVATE_OUTBOUND_${i}`,
    idempotency_key: `worker-${i}`,
  })
const sql = async (s: string) => (await w.d1.prepare(s).all()).results as any[]
beforeAll(async () => {
  w = await openWorkerD1()
  ck = await clerkKit()
})
afterAll(() => w.dispose())
beforeEach(async () => {
  await w.reset()
  await w.d1.prepare('drop table if exists d1_migrations').run()
  now = new Date()
  fetches = starts = 0
  spoilFirstConfirmation = false
  confirmedOnce.clear()
  bucket = fakeR2Bucket()
  mail = new FakeGmail(
    // Dated relative to this test's own `now` (token minting needs a message inside the backfill window measured from it).
    [gmailFixture('plain', (s) => ({ ...s, internalDate: now.getTime() - 86_400_000 }))],
    { profile: { emailAddress: 'owner@vibase.test', historyId: '1000' } },
  )
  const boot = await bootstrapD1(w.d1, {
    organizationName: 'Send test',
    agentName: 'seed-agent',
    authOrgId: ck.issuer.issuer,
  })
  org = boot.organizationId
  token = await mintClerkToken(ck.issuer, { sub: 'user_send_owner', extra: { vibase_role: 'owner' } })
  ck.profiles.set('user_send_owner', {
    ...(await import('@vibase/api/test/clerk')).clerkUser({
      id: 'user_send_owner',
      email: 'owner@vibase.test',
      role: 'owner',
    }),
  })
  const me = await req(worker(), 'GET', '/meta/v1/me')
  owner = me.body.principal.id
  const binding = d1Binding(w.d1, { organizationId: org, authProvider: 'clerk', authOrgId: ck.issuer.issuer })
  const e = {
    actor: { id: owner, kind: 'user' as const },
    organizationId: org,
    scopes: ScopeSet.parse([]),
    now,
    newId: uuidv7,
    randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
  }
  connection = (
    await connectMailbox({ binding: binding, credentials: credentialStoreFor({ CONTROL_DB: w.control }) }, e, {
      google_sub: 'send-worker-owner',
      mailbox: 'owner@vibase.test',
      own_addresses: ['owner@vibase.test'],
      granted_scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
      sealed: await sealToken(key, 'fake-refresh', crypto.getRandomValues(new Uint8Array(12))),
      key_version: 1,
      cursor: '1000',
    })
  ).connection_id
})
it('the real Worker waitUntil and cron both resolve Gmail, without history writes by the sender', async () => {
  const wk = worker()
  const first = await direct(wk)
  expect(first.status).toBe(202)
  expect((await sql('select status from action_executions'))[0].status).toBe('done')
  expect(mail.sendRequests).toHaveLength(1)
  expect(starts).toBe(1)
  expect(await sql('select * from messages')).toEqual([])
  const noKick = await wk.fetch(
    new Request('https://vibase.test/api/v1/messages/send', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        connection_id: connection,
        mode: 'new',
        subject: 'Cron',
        to: ['recipient@example.test'],
        body: 'CRON_PRIVATE',
        idempotency_key: 'cron',
      }),
    }),
  )
  expect(noKick.status).toBe(202)
  await wk.scheduled({ cron: '* * * * *' })
  expect(mail.sendRequests).toHaveLength(2)
  expect((await sql("select count(*) as n from action_executions where status='done'"))[0].n).toBe(2)
  expect(JSON.stringify(await sql('select * from events'))).not.toContain('PRIVATE')
})
it('production tick caps real Gmail work at two and the next tick serves the remainder, counting D1, R2, refresh, send and Workflow traffic', async () => {
  await createMigrationTracker(w.d1)
  await recordMigrations(
    w.d1,
    MIGRATIONS.map((m) => m.name),
  )
  const wk = worker()
  const binding = d1Binding(w.d1, { organizationId: org, authProvider: 'clerk', authOrgId: ck.issuer.issuer })
  const captured = await runGmailSync(
    {
      binding,
      credentials: credentialStoreFor({ CONTROL_DB: w.control }),
      organizationId: org,
      objects: r2ObjectStore(bucket),
      streams: nodeStreams(),
      config: {
        clientId: 'fake-client',
        clientSecret: 'fake-secret',
        credentialsKey: key,
        keyVersion: 1,
        backfillDays: 30,
        attachmentMaxBytes: 1024,
      },
      fetch: f,
      clock: () => now,
      newId: uuidv7,
      randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
    },
    connection,
  )
  expect(captured.captured).toBe(1)
  const thread = (await sql('select id from threads'))[0].id
  // Drop kicks through the actual API, leaving durable executions for the cron.
  for (let i = 0; i < 4; i++) {
    const r = await wk.fetch(
      new Request('https://vibase.test/api/v1/messages/send', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          connection_id: connection,
          mode: 'reply',
          thread_id: thread,
          to: Array.from({ length: 50 }, (_, j) => `recipient${j}@example.test`),
          body: 'x'.repeat(65536),
          idempotency_key: `cap-${i}`,
        }),
      }),
    )
    expect(r.status).toBe(202)
  }
  for (let i = 0; i < 100; i++)
    await req(wk, 'POST', '/api/v1/action-requests', {
      operation: 'tasks.create',
      arguments: { title: `expire-${i}` },
      reason: 'expiry',
      expires_at: new Date(now.getTime() + 1000).toISOString(),
    })
  now = new Date(now.getTime() + 2000)
  // [[CORE337]]: the webhook phases query the control database too; its statements spend the same budget, so they are metered and added.
  const meter = meterD1(w.d1),
    controlMeter = meterD1(w.control),
    cold = composeD1Worker({ ...env(meter.d1), CONTROL_DB: controlMeter.d1 }, { fetch: f, clock: () => now })
  fetches = starts = 0
  const getBefore = bucket.gets.length
  meter.start()
  controlMeter.start()
  const spend = vi.spyOn(TickBudget.prototype, 'spend')
  await cold.scheduled({ cron: '* * * * *' })
  const spent = spend.mock.calls.reduce((n, [k]) => n + (k ?? 1), 0)
  spend.mockRestore()
  const crm = meter.take()
  const m = { ...crm, queries: crm.queries + controlMeter.take().queries }
  const external = fetches + starts + (bucket.gets.length - getBefore)
  console.log('MEASURE ' + JSON.stringify({ key: 'gmail-tick-100-2', ...m, external, total: m.queries + external }))
  expect(mail.sendRequests).toHaveLength(2)
  expect(m.queries + external).toBeLessThanOrEqual(50)
  expect({ queries: m.queries, external, total: m.queries + external }).toEqual({
    queries: 29,
    external: 10,
    total: 39,
  }) // API220: 22 + the webhook sender's one claim read (no subscription here, so no write and no fetch); CORE337: + the tick's cold control gate (migration state, deployment, marker) and the dispatcher's control read; CHN868, CORE941: + the idle job stage's one claim read (its dispatch with `JOBS` bound); CHN986: + the calendar stage's one read of what is due (nothing here granted the calendar)
  // [[CORE337]] P2: the credential reads and rotations, now control queries, are spent from the tick's budget like the rest.
  expect(spent).toBe(m.queries + external)
  expect(m.maxParameters).toBeLessThanOrEqual(100)
  expect(m.maxStatementBytes).toBeLessThanOrEqual(100000)
  expect((await sql("select count(*) as n from action_requests where status='expired'"))[0].n).toBe(100)
  await cold.scheduled({ cron: '* * * * *' })
  expect(mail.sendRequests).toHaveLength(4)
})

it('real Worker direct/approved cold paths count D1, object put/get, Gmail, refresh rotation and Workflow starts', async () => {
  await createMigrationTracker(w.d1)
  await recordMigrations(
    w.d1,
    MIGRATIONS.map((m) => m.name),
  )
  // [[CORE758]] D11: the credential read and its rotation are control queries, so both databases are metered (each is a D1 subrequest of the invocation).
  const m = meterD1(w.d1),
    cm = meterD1(w.control),
    metered = () => composeD1Worker({ ...env(m.d1), CONTROL_DB: cm.d1 }, { fetch: f, clock: () => now }),
    wk = metered()
  m.start()
  cm.start()
  fetches = starts = 0
  let io = bucket.gets.length + bucket.calls.length
  const r = await direct(wk, 77)
  expect(r.status).toBe(202)
  let measured = m.take(),
    control = cm.take().queries,
    external = fetches + starts + bucket.gets.length + bucket.calls.length - io
  console.log(
    'MEASURE ' +
      JSON.stringify({ key: 'gmail-direct', ...measured, control, external, total: measured.queries + external }),
  )
  expect(measured.queries + control + external).toBeLessThanOrEqual(50)
  expect({ queries: measured.queries, external, total: measured.queries + external }).toEqual({
    queries: 14, // +1 for the control gate's deployment read, once per isolate ([[CORE326]] P1); -2, the credential read and rotation, now control queries ([[CORE762]]); was 15
    external: 5,
    total: 19,
  })
  const pending = await req(wk, 'POST', '/api/v1/action-requests', {
    operation: 'messages.send',
    arguments: {
      connection_id: connection,
      mode: 'new',
      subject: 'Approved',
      to: ['recipient@example.test'],
      body: 'REVIEW_MEASURE_CANARY',
    },
    reason: 'review',
  })
  expect(pending.status).toBe(201)
  const cold = metered()
  m.start()
  cm.start()
  fetches = starts = 0
  io = bucket.gets.length + bucket.calls.length
  const a = await req(cold, 'POST', `/api/v1/action-requests/${pending.body.id}/approve`, {})
  expect(a.status).toBe(200)
  measured = m.take()
  control = cm.take().queries
  external = fetches + starts + bucket.gets.length + bucket.calls.length - io
  console.log(
    'MEASURE ' +
      JSON.stringify({ key: 'gmail-approved', ...measured, control, external, total: measured.queries + external }),
  )
  expect(measured.queries + control + external).toBeLessThanOrEqual(50)
  expect({ queries: measured.queries, external, total: measured.queries + external }).toEqual({
    queries: 13, // +1 for the control gate's deployment read ([[CORE326]] P1); -1, the credential read, now a control query ([[CORE762]]: this refresh returns the stored token, so nothing rotates); was 13
    external: 6,
    total: 19,
  })
  expect(mail.sendRequests).toHaveLength(2)
})
it('generated CLI invokes messages send from real OpenAPI; API-key caps and OAuth delegated/CLI token caps bound authority', async () => {
  const wk = worker()
  const create = async (name: string, scopes: string[]) => {
    const a = await req(wk, 'POST', '/meta/v1/agents', { name, scopes })
    expect(a.status).toBe(201)
    const key = await req(wk, 'POST', '/meta/v1/api-keys', { agent_id: a.body.id })
    expect(key.status).toBe(201)
    return { id: a.body.id, key: key.body.key }
  }
  const writer = await create('cli-writer', ['messages:write']),
    proposal = await create('key-proposal', ['messages:request_approval'])
  const cli = rig({ fetch: (request) => wk.fetch(request) })
  try {
    expect((await cli.run(['login', '--api-key', '--server', SERVER], { stdin: writer.key + '\n' })).code).toBe(0)
    const sent = await cli.run([
      'messages',
      'send',
      '--data',
      JSON.stringify({
        connection_id: connection,
        mode: 'new',
        subject: 'CLI',
        to: ['recipient@example.test'],
        body: 'CLI_PRIVATE_CANARY',
        idempotency_key: 'cli-generated',
      }),
    ])
    expect(sent.code, sent.stderr).toBe(0)
    expect(JSON.parse(sent.stdout)).toMatchObject({ operation: 'messages.send', status: 'queued' })
    expect(sent.stdout).not.toContain('CLI_PRIVATE_CANARY')
  } finally {
    cli.dispose()
  }
  const ownerToken = token
  token = proposal.key
  expect((await direct(wk, 81)).status).toBe(403)
  token = writer.key
  expect((await req(wk, 'GET', '/api/v1/messages')).status).toBe(403)
  const connectRefused = await req(wk, 'POST', '/meta/v1/connections/authorize', { provider: 'google' })
  expect([connectRefused.status, connectRefused.body.error.code]).toEqual([403, 'insufficient_scope'])
  const cliWorker = composeD1Worker({ ...env(), AUTH_CLI_CLIENT_ID: 'client_send_cli' }, { fetch: f, clock: () => now })
  for (const clientId of ['client_send_cli', 'client_send_dcr']) {
    ck.clients.set(clientId, 'Send test client')
    for (const [scope, status] of [
      ['messages:request_approval', 403],
      ['messages:write', 202],
    ] as const) {
      token = await mintOAuthToken(ck.issuer, { sub: 'user_send_owner', clientId, scope, now })
      const out = await direct(cliWorker, clientId === 'client_send_cli' ? 82 : 83)
      expect(out.status).toBe(status)
    }
  }
  // Owner cap narrows the independent key too.
  token = ownerToken
  expect(
    (await req(wk, 'PATCH', `/meta/v1/agents/${writer.id}`, { scopes: ['messages:request_approval'] })).status,
  ).toBe(200)
  token = writer.key
  expect((await direct(wk, 84)).status).toBe(403)
  token = ownerToken
})

it('cold scheduled reconciliation counts real refresh/search/confirmation and never repeats the uncertain POST', async () => {
  await createMigrationTracker(w.d1)
  await recordMigrations(
    w.d1,
    MIGRATIONS.map((m) => m.name),
  )
  mail.loseSendResponses = 1
  mail.delaySentSearches = 1
  const wk = worker()
  const r = await direct(wk, 91)
  expect(r.status).toBe(202)
  expect(mail.sendRequests).toHaveLength(1)
  const m = meterD1(w.d1),
    cm = meterD1(w.control)
  for (const seconds of [31, 61]) {
    now = new Date(now.getTime() + seconds * 1000)
    const cold = composeD1Worker({ ...env(m.d1), CONTROL_DB: cm.d1 }, { fetch: f, clock: () => now })
    fetches = starts = 0
    const io = bucket.gets.length + bucket.calls.length
    m.start()
    cm.start()
    await cold.scheduled({ cron: '* * * * *' })
    const crm = m.take()
    const measured = { ...crm, queries: crm.queries + cm.take().queries }
    const external = fetches + starts + bucket.gets.length + bucket.calls.length - io
    console.log(
      'MEASURE ' +
        JSON.stringify({
          key: `gmail-reconcile-${seconds}`,
          ...measured,
          external,
          total: measured.queries + external,
        }),
    )
    expect(measured.queries + external).toBeLessThanOrEqual(50)
    expect(mail.sendRequests).toHaveLength(1)
  }
  expect((await sql('select status from action_executions'))[0].status).toBe('done')
  expect(starts).toBe(1)
})

it('API220 D24: the Gmail rail worst case plus a webhook backlog stays within 50 counting D1 queries, fetches, Workflow starts and R2 reads, at the default budget', async () => {
  await createMigrationTracker(w.d1)
  await recordMigrations(
    w.d1,
    MIGRATIONS.map((m) => m.name),
  )
  const wk = worker()
  const binding = d1Binding(w.d1, { organizationId: org, authProvider: 'clerk', authOrgId: ck.issuer.issuer })
  const captured = await runGmailSync(
    {
      binding,
      credentials: credentialStoreFor({ CONTROL_DB: w.control }),
      organizationId: org,
      objects: r2ObjectStore(bucket),
      streams: nodeStreams(),
      config: {
        clientId: 'fake-client',
        clientSecret: 'fake-secret',
        credentialsKey: key,
        keyVersion: 1,
        backfillDays: 30,
        attachmentMaxBytes: 1024,
      },
      fetch: f,
      clock: () => now,
      newId: uuidv7,
      randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
    },
    connection,
  )
  expect(captured.captured).toBe(1)
  const thread = (await sql('select id from threads'))[0].id
  // Ten subscriptions of the seeded agent (which may read events and tasks) and three task events each of them must be sent: more than the tick can finish after the rail's Gmail work.
  const agent = (await sql("select id from agents where name='seed-agent'"))[0].id
  await w.d1
    .prepare('update agents set scopes = ? where id = ?')
    .bind(JSON.stringify(['events:read', 'tasks:read']), agent)
    .run()
  for (let i = 0; i < 10; i++)
    expect(
      (
        await req(wk, 'POST', '/meta/v1/webhooks', {
          url: `https://hook.test/${i}`,
          event_types: ['task.created'],
          agent_id: agent,
        })
      ).status,
    ).toBe(201)
  for (let i = 0; i < 3; i++)
    expect((await req(wk, 'POST', '/api/v1/tasks', { title: `backlog ${i}` })).status).toBe(201)
  for (let i = 0; i < 4; i++) {
    const r = await wk.fetch(
      new Request('https://vibase.test/api/v1/messages/send', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          connection_id: connection,
          mode: 'reply',
          thread_id: thread,
          to: Array.from({ length: 50 }, (_, j) => `recipient${j}@example.test`),
          body: 'x'.repeat(65536),
          idempotency_key: `wh-${i}`,
        }),
      }),
    )
    expect(r.status).toBe(202)
  }
  for (let i = 0; i < 100; i++)
    await req(wk, 'POST', '/api/v1/action-requests', {
      operation: 'tasks.create',
      arguments: { title: `expire-${i}` },
      reason: 'expiry',
      expires_at: new Date(now.getTime() + 1000).toISOString(),
    })
  now = new Date(now.getTime() + 2000)
  const meter = meterD1(w.d1),
    controlMeter = meterD1(w.control),
    cold = composeD1Worker({ ...env(meter.d1), CONTROL_DB: controlMeter.d1 }, { fetch: f, clock: () => now })
  fetches = starts = 0
  const getBefore = bucket.gets.length
  meter.start()
  controlMeter.start()
  await cold.scheduled({ cron: '* * * * *' })
  const crm = meter.take()
  const m = { ...crm, queries: crm.queries + controlMeter.take().queries }
  const external = fetches + starts + (bucket.gets.length - getBefore)
  console.log(
    'MEASURE ' + JSON.stringify({ key: 'gmail-rail-plus-webhooks', ...m, external, total: m.queries + external }),
  )
  expect(mail.sendRequests.length).toBeGreaterThan(0)
  expect(m.queries + external).toBeLessThanOrEqual(50)
  expect(
    (
      ((await w.control.prepare('select count(*) as n from webhook_deliveries').all()).results as any[])[0] as {
        n: number
      }
    ).n,
  ).toBeGreaterThan(0)
})
it('production cap includes dispatch plus immediate terminal reconciliation, with 100 expiries and rotating refreshes', async () => {
  await createMigrationTracker(w.d1)
  await recordMigrations(
    w.d1,
    MIGRATIONS.map((m) => m.name),
  )
  const wk = worker()
  const binding = d1Binding(w.d1, { organizationId: org, authProvider: 'clerk', authOrgId: ck.issuer.issuer })
  await runGmailSync(
    {
      binding,
      credentials: credentialStoreFor({ CONTROL_DB: w.control }),
      organizationId: org,
      objects: r2ObjectStore(bucket),
      streams: nodeStreams(),
      config: {
        clientId: 'fake-client',
        clientSecret: 'fake-secret',
        credentialsKey: key,
        keyVersion: 1,
        backfillDays: 30,
        attachmentMaxBytes: 1024,
      },
      fetch: f,
      clock: () => now,
      newId: uuidv7,
      randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
    },
    connection,
  )
  const thread = (await sql('select id from threads'))[0].id
  for (let i = 0; i < 3; i++) {
    const r = await wk.fetch(
      new Request('https://vibase.test/api/v1/messages/send', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          connection_id: connection,
          mode: 'reply',
          thread_id: thread,
          to: Array.from({ length: 50 }, (_, j) => `r${j}@example.test`),
          body: 'x'.repeat(65536),
          idempotency_key: `terminal-${i}`,
        }),
      }),
    )
    expect(r.status).toBe(202)
  }
  // Four prior definite refusals: the last allowed POST can still be uncertain, forcing a final reconcile now.
  await w.d1.prepare('update action_executions set attempts=4').run()
  for (let i = 0; i < 100; i++)
    await req(wk, 'POST', '/api/v1/action-requests', {
      operation: 'tasks.create',
      arguments: { title: `terminal-expire-${i}` },
      reason: 'expiry',
      expires_at: new Date(now.getTime() + 1000).toISOString(),
    })
  now = new Date(now.getTime() + 2000)
  spoilFirstConfirmation = true
  const meter = meterD1(w.d1),
    controlMeter = meterD1(w.control),
    cold = composeD1Worker({ ...env(meter.d1), CONTROL_DB: controlMeter.d1 }, { fetch: f, clock: () => now })
  fetches = starts = 0
  const io = bucket.gets.length + bucket.calls.length
  meter.start()
  controlMeter.start()
  await cold.scheduled({ cron: '* * * * *' })
  const crm = meter.take()
  const measured = { ...crm, queries: crm.queries + controlMeter.take().queries }
  const external = fetches + starts + bucket.gets.length + bucket.calls.length - io
  console.log(
    'MEASURE ' +
      JSON.stringify({ key: 'gmail-terminal-tick', ...measured, external, total: measured.queries + external }),
  )
  expect(measured.queries + external).toBeLessThanOrEqual(50)
  expect({ queries: measured.queries, external, total: measured.queries + external }).toEqual({
    queries: 29,
    external: 10,
    total: 39,
  }) // API220: 22 + the webhook sender's one claim read (no subscription here, so no write and no fetch); CORE337: + the tick's cold control gate (migration state, deployment, marker) and the dispatcher's control read; CHN868, CORE941: + the idle job stage's one claim read (its dispatch with `JOBS` bound); CHN986: + the calendar stage's one read of what is due (nothing here granted the calendar)
  expect(mail.sendRequests).toHaveLength(2)
  expect(starts).toBe(2)
  expect((await sql("select count(*) n from action_executions where status='done'"))[0].n).toBe(2)
  await cold.scheduled({ cron: '* * * * *' })
  expect(mail.sendRequests).toHaveLength(3)
})

it('a send reads and rotates the credential in the control database; there is no CRM table of that name', async () => {
  const stored = async () =>
    (await w.control.prepare('select id, connection_id from connection_credentials').all()).results as any[]
  const before = await stored()
  expect(before).toHaveLength(1)
  const r = await direct(worker())
  expect(r.status).toBe(202)
  expect(mail.sendRequests).toHaveLength(1)
  const after = await stored()
  expect(after).toHaveLength(1)
  expect(after[0].connection_id).toBe(connection)
  expect(after[0].id).not.toBe(before[0].id)
  expect(await namedInSchema(w.d1, 'connection_credentials')).toEqual([])
})

it('a tick without a control database leaves the execution queued and calls neither Google nor Gmail', async () => {
  await createMigrationTracker(w.d1)
  await recordMigrations(
    w.d1,
    MIGRATIONS.map((m) => m.name),
  )
  // No waitUntil: nothing starts after commit, so the execution is left for the cron.
  const res = await worker().fetch(
    new Request('https://vibase.test/api/v1/messages/send', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        connection_id: connection,
        mode: 'new',
        subject: 'Queued',
        to: ['recipient@example.test'],
        body: 'queued',
        idempotency_key: 'no-control',
      }),
    }),
  )
  expect(res.status).toBe(202)
  fetches = 0
  await composeD1Worker({ ...env(), CONTROL_DB: undefined }, { fetch: f, clock: () => now }).scheduled({
    cron: '* * * * *',
  })
  expect(mail.sendRequests).toEqual([])
  expect(fetches).toBe(0)
  expect((await sql('select status from action_executions'))[0].status).toBe('queued')
})
