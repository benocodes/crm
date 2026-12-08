import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execute, uuidv7 } from '@vibase/storage'
import { MIGRATIONS, d1Binding, openControlDb, writeControlMarker } from '@vibase/storage-d1'
import { createMigrationTracker, openLocalD1, recordMigrations } from '@vibase/storage-d1/test'
import { seedDeployment, seedPrincipal } from '@vibase/storage-d1/test/seed'
import { seedConversation } from '@vibase/api/test/messaging'
import { fakeR2Bucket } from '@vibase/api/test/objects'
import { bytesOf, FakeChannel } from '@vibase/api/test/channels'
import { nodeStreams } from '@vibase/api/test/streams'
import { mintClerkToken } from '@vibase/api/test/clerk'
import { EXTEND, openErasureKit, seedHeavyPerson } from '@vibase/api/test/erasure'
import { captureMessage, ensureConnection, tenantEnv } from '@vibase/api/test/capture'
import { captureMessages, fileBlobKey, messageBodyKey, r2ObjectStore, recordMessagesOperation } from '@vibase/api'
import { type D1WorkerEnv } from './compose.js'
import {
  bootstrapD1,
  NOW,
  clerkKit,
  meterD1,
  openWorkerD1,
  type ClerkKit,
  type D1Meter,
  type InvocationMeasure,
  type WorkerD1,
  composeD1Worker,
} from './test/kit.js'

// Spec CORE38 D11 (CORE47 P6-P8): what one request sends to D1, measured through the real composition (local Miniflare,
// not remote), set against Cloudflare's documented limits (fetched 2026-10-28):
//   D1 limits:      https://developers.cloudflare.com/d1/platform/limits/  (a db.batch() call counts as one query)
//   Worker limits:  https://developers.cloudflare.com/workers/platform/limits/
// CPU time is not measured here. Remote numbers belong to OPS4.

const FREE = { queries: 50, subrequests: 50, statementBytes: 100_000, parameters: 100, boundTextBytes: 2_000_000 }
const PAID = { queries: 1_000, subrequests: 10_000 }

/** Scenarios that exceed a Workers Free bound, with the measured value; they are held to the Paid bound instead (P8). */
const FREE_PLAN_EXCEPTIONS: Record<string, string> = {
  // None since [[CORE64]]: the D1 Worker has no directory webhook, so the two snapshot scenarios (201 queries, 302 subrequests) are gone.
}

/** The exact D1 query count of each scenario, pinned from the first green run: a new round trip is a reviewed change. */
const EXPECTED_QUERIES: Record<string, number> = {
  'cold-first-request': 5, // migration-state read ([[CORE61]] D6, once per isolate), the control gate's deployment read ([[CORE326]] P1, once per isolate; the control database's own reads are not metered), marker read, agent read, operation read (a bootstrap key is a control key since [[CORE356]]: its lookup and its stamp are control queries, not metered; was 6 with the CRM stamp)
  'key-auth-stamp': 2, // agent read, operation read (the key's lookup and stamp are control queries since [[CORE356]]; was 3)
  'key-auth-read': 2, // auth read, operation read
  'task-patch': 3, // auth read, operation read, operation write
  'resolve-100-new': 3,
  'resolve-100-existing': 2,
  'company-delete-100': 3,
  'contact-delete-100': 3,
  'messages-list-50': 2, // auth read, operation read (the embeds are in the same select)
  'messages-content': 2, // auth read, operation read; plus 1 object read
  'files-content': 2, // auth read, operation read; plus 1 object read
  'interactions-list-contact': 2,
  'merge-100-links': 3, // auth read, operation read batch, operation write batch
  'contact-delete-100-with-links': 3,
  'contact-delete-4000': 3, // [[CORE573]] D15: 4,000 identities in one delete, exactly the cascade cap (5,000 hit SQLITE_TOOBIG); the same three (auth read, operation read batch, operation write batch), whatever the set's size
  'capture-chunk-1': 2, // read batch, write batch (no route: the unit is run directly, CORE68 D55)
  'capture-chunk-100': 2, // the same two, at the cap: 100 messages, 100 distinct addresses, 100 stored attachments
  'pipeline-batch-25': 4, // CORE69 D16: pre-check read, CORE574 574.14: the chunk's fresh fingerprint re-read before content is stored, then the unit's read batch and write batch (25 new messages, one chunk; objects are R2, not D1)
  'pipeline-batch-25-existing': 3, // the same batch again: pre-check, then the unit's two batches (sources only)
}

let w: WorkerD1
let kit: ClerkKit
let meter: D1Meter
let now = NOW
let migrationNow = NOW.getTime()
let key: string
let worker: { fetch(req: Request): Promise<Response> }
const BASE = 'https://w.test'
const measures = new Map<string, InvocationMeasure & { outbound: number; status: number }>()

const bucket = fakeR2Bucket()
const env = (): D1WorkerEnv => ({ DB: meter.d1, BODIES: bucket, ...kit.env })
const fresh = () =>
  composeD1Worker(env(), { fetch: kit.fetch, clock: () => now, nowMs: () => migrationNow, newId: () => uuidv7(now) })
const req = (
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = { authorization: `Bearer ${key}` },
) => new Request(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
const send = async (method: string, path: string, body?: unknown) => {
  const res = await worker.fetch(req(method, path, body))
  return { status: res.status, json: res.status === 204 ? null : ((await res.json()) as any) }
}
/** Meters one request (setup is not metered). */
async function measure(keyName: string, run: () => Promise<{ status: number }>) {
  migrationNow += 6_000 // Cross the migration recheck window regardless of fixture setup speed.
  const callsBefore = kit.fetch.calls.length
  meter.start()
  const res = await run()
  const m = meter.take()
  const outbound = kit.fetch.calls.length - callsBefore
  measures.set(keyName, { ...m, outbound, status: res.status })
  console.log('MEASURE ' + JSON.stringify({ key: keyName, outbound, ...m }))
  return res
}
const count = async (sqlText: string) => Number(((await w.d1.prepare(sqlText).first()) as { n: number }).n)

beforeAll(async () => {
  w = await openWorkerD1()
  // Query budgets model a migrated deployment, including Wrangler's tracker.
  await createMigrationTracker(w.d1)
  await recordMigrations(
    w.d1,
    MIGRATIONS.map((m) => m.name),
  )
  kit = await clerkKit()
  meter = meterD1(w.d1)
  const r = await bootstrapD1(
    w.d1,
    { organizationName: 'Acme', agentName: 'bot', authOrgId: 'org_acme' },
    { now: NOW, newId: () => uuidv7(NOW) },
  )
  key = r.key
  worker = fresh()
}, 30_000)
afterAll(() => w?.dispose())

const SCENARIOS = [
  'cold-first-request',
  'key-auth-stamp',
  'key-auth-read',
  'task-patch',
  'resolve-100-new',
  'resolve-100-existing',
  'company-delete-100',
  'contact-delete-100',
  'messages-list-50',
  'messages-content',
  'files-content',
  'interactions-list-contact',
  'merge-100-links',
  'contact-delete-100-with-links',
  'contact-delete-4000',
  'capture-chunk-1',
  'capture-chunk-100',
  'pipeline-batch-25',
  'pipeline-batch-25-existing',
] as const
const EXPECTED_STATUS: Record<(typeof SCENARIOS)[number], number> = {
  'cold-first-request': 200,
  'key-auth-stamp': 200,
  'key-auth-read': 200,
  'task-patch': 200,
  'resolve-100-new': 200,
  'resolve-100-existing': 200,
  'company-delete-100': 204,
  'contact-delete-100': 204,
  'messages-list-50': 200,
  'messages-content': 200,
  'files-content': 200,
  'interactions-list-contact': 200,
  'merge-100-links': 200,
  'contact-delete-100-with-links': 204,
  'contact-delete-4000': 204,
  'capture-chunk-1': 200,
  'capture-chunk-100': 200,
  'pipeline-batch-25': 200,
  'pipeline-batch-25-existing': 200,
}

describe('measured limits (local Miniflare, one request = one invocation)', () => {
  it('runs every scenario and returns its success status', async () => {
    // cold: a fresh composition, first request (marker read + stamp)
    worker = fresh()
    await measure('cold-first-request', () => send('GET', '/api/v1/tasks'))

    // the stamp throttle: older than a minute, then within the minute
    now = new Date(now.getTime() + 2 * 60_000)
    await measure('key-auth-stamp', () => send('GET', '/api/v1/tasks'))
    await measure('key-auth-read', () => send('GET', '/api/v1/tasks'))

    const task = (await send('POST', '/api/v1/tasks', { title: 'one' })).json
    await measure('task-patch', () => send('PATCH', `/api/v1/tasks/${task.id}`, { title: 'two' }))

    const emails = Array.from({ length: 100 }, (_, i) => ({
      kind: 'email',
      value: `p${i}@measure.test`,
      name: `P${i}`,
    }))
    await measure('resolve-100-new', () => send('POST', '/api/v1/identities/resolve', { identities: emails }))
    await measure('resolve-100-existing', () => send('POST', '/api/v1/identities/resolve', { identities: emails }))

    const company = (await send('POST', '/api/v1/companies', { name: 'Big Co' })).json
    for (let i = 0; i < 100; i++) await send('POST', '/api/v1/contacts', { name: `C${i}`, company_id: company.id })
    await measure('company-delete-100', () => send('DELETE', `/api/v1/companies/${company.id}`))

    const contact = (await send('POST', '/api/v1/contacts', { name: 'Many' })).json
    for (let i = 0; i < 100; i++)
      await send('POST', '/api/v1/identities', { kind: 'email', value: `own${i}@measure.test`, contact_id: contact.id })
    await measure('contact-delete-100', () => send('DELETE', `/api/v1/contacts/${contact.id}`))

    // CORE25 C1 (D55): the read and merge scenarios. Conversations are seeded by direct inserts on the unmetered D1.
    const orgId = ((await w.d1.prepare('select organization_id as o from deployment').first()) as { o: string }).o
    // A user, not the first principal (an agent): a connection's owner is a user (CHN140 D31), and the seeded sources name a connection.
    const creator = uuidv7(now)
    await w.d1.batch([
      w.d1
        .prepare('insert into principals (id, kind, created_at) values (?, ?, ?)')
        .bind(creator, 'user', now.toISOString()),
      w.d1
        .prepare('insert into users (id, created_at, updated_at, email, email_verified) values (?, ?, ?, ?, 0)')
        .bind(creator, now.toISOString(), now.toISOString(), 'measure-owner@measure.test'),
    ])
    const insert = async (table: string, row: Record<string, unknown>) => {
      const full: Record<string, unknown> = {
        id: uuidv7(now),
        created_by: creator,
        created_at: now.toISOString(),
        ...row,
      }
      if (['identities', 'connections'].includes(table)) full.updated_at ??= now.toISOString()
      const cols = Object.keys(full)
      const vals = cols.map((c) =>
        typeof full[c] === 'boolean'
          ? full[c]
            ? 1
            : 0
          : full[c] !== null && typeof full[c] === 'object'
            ? JSON.stringify(full[c])
            : (full[c] ?? null),
      )
      await w.d1
        .prepare(
          `insert into "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) values (${cols.map(() => '?').join(', ')})`,
        )
        .bind(...vals)
        .run()
      return full
    }
    for (let i = 0; i < 50; i++) await seedConversation(insert, { attachments: 2, interaction: false })
    await measure('messages-list-50', () => send('GET', '/api/v1/messages?limit=50'))

    const withObjects = await seedConversation(insert, { attachments: 1, interaction: false })
    await bucket.put(messageBodyKey(withObjects.contentKey!, 1), '# Measured body')
    await bucket.put(fileBlobKey(withObjects.storageKeys[0]!), new Uint8Array([1, 2, 3]))
    bucket.gets.length = 0
    await measure('messages-content', () => send('GET', `/api/v1/messages/${withObjects.messageId}/content`))
    expect(bucket.gets).toEqual([messageBodyKey(withObjects.contentKey!, 1)])
    bucket.gets.length = 0
    await measure('files-content', async () => {
      const res = await worker.fetch(req('GET', `/api/v1/files/${withObjects.fileIds[0]}/content`))
      await res.arrayBuffer()
      return { status: res.status }
    })
    expect(bucket.gets).toEqual([fileBlobKey(withObjects.storageKeys[0]!)])

    const reader = (await send('POST', '/api/v1/contacts', { name: 'Reader' })).json
    const readerIdentity = (
      await send('POST', '/api/v1/identities', { kind: 'email', value: 'reader@measure.test', contact_id: reader.id })
    ).json
    for (let i = 0; i < 50; i++)
      await seedConversation(insert, { participants: [{ identityId: readerIdentity.id, role: 'from' }] })
    await measure('interactions-list-contact', () =>
      send('GET', `/api/v1/interactions?contact_id=${reader.id}&limit=50`),
    )

    const files = (await seedConversation(insert, { attachments: 100, interaction: false })).fileIds
    const survivor = (await send('POST', '/api/v1/contacts', { name: 'Survivor' })).json
    const source = (await send('POST', '/api/v1/contacts', {})).json
    // [[CORE805]]: a file on a contact is an association (a_type 'contacts' sorts before 'files').
    const fileLink = (contactId: string, fileId: string) =>
      send('POST', '/api/v1/associations', { a_type: 'contacts', a_id: contactId, b_type: 'files', b_id: fileId })
    for (const f of files) await fileLink(source.id, f)
    for (const f of files.slice(0, 50)) await fileLink(survivor.id, f)
    await measure('merge-100-links', () =>
      send('POST', `/api/v1/contacts/${survivor.id}/merge`, { source_id: source.id }),
    )

    const linked = (await send('POST', '/api/v1/contacts', { name: 'Linked' })).json
    const moreFiles = (await seedConversation(insert, { attachments: 100, interaction: false })).fileIds
    for (let i = 0; i < 100; i++)
      await send('POST', '/api/v1/identities', { kind: 'email', value: `lk${i}@measure.test`, contact_id: linked.id })
    for (const f of moreFiles) await fileLink(linked.id, f)
    await measure('contact-delete-100-with-links', () => send('DELETE', `/api/v1/contacts/${linked.id}`))

    // CORE573 D15: a contact with HUGE live identities (HUGE is CASCADE_MAX_SET_SIZE: a 5,000 set failed on D1 with SQLITE_TOOBIG, the event set's 2,268,891 bound bytes, so the cap is 4,000 (573.15)), seeded by batched direct inserts on the unmetered D1, deleted in one request.
    const HUGE = 4000
    const huge = (await send('POST', '/api/v1/contacts', { name: 'Huge' })).json
    const stamp = now.toISOString()
    const insertIdentity = w.d1.prepare(
      'insert into identities (id, created_at, updated_at, created_by, kind, value, contact_id, own) values (?, ?, ?, ?, ?, ?, ?, 0)',
    )
    for (let from = 0; from < HUGE; from += 100)
      await w.d1.batch(
        Array.from({ length: 100 }, (_, j) =>
          insertIdentity.bind(uuidv7(now), stamp, stamp, creator, 'email', `h${from + j}@huge.test`, huge.id),
        ),
      )
    await measure('contact-delete-4000', () => send('DELETE', `/api/v1/contacts/${huge.id}`))

    // One past the cap is refused and nothing changes.
    const over = (await send('POST', '/api/v1/contacts', { name: 'Over' })).json
    for (let from = 0; from <= HUGE; from += 100)
      await w.d1.batch(
        Array.from({ length: Math.min(100, HUGE + 1 - from) }, (_, j) =>
          insertIdentity.bind(uuidv7(now), stamp, stamp, creator, 'email', `o${from + j}@over.test`, over.id),
        ),
      )
    const refused = await send('DELETE', `/api/v1/contacts/${over.id}`)
    expect([refused.status, refused.json.error.code]).toEqual([400, 'set_limit_exceeded'])
    expect(
      await count(`select count(*) as n from identities where contact_id = '${over.id}' and deleted_at is null`),
    ).toBe(HUGE + 1)

    // CORE68 D55: the capture unit at 1 and at the cap (100 messages, 100 distinct addresses, 100 stored attachments), run through the metered binding.
    const binding = d1Binding(meter.d1, { organizationId: orgId, authProvider: 'clerk', authOrgId: 'org_acme' })
    // CHN140 D27: the sources name a connection, so the measured captures name one that exists.
    const captureConnection = uuidv7(now)
    await ensureConnection(binding, { organizationId: orgId, userId: creator }, captureConnection)
    const captureAt = (messages: ReturnType<typeof captureMessage>[]) => async () => {
      await execute(
        binding,
        { kind: 'tenant', actorId: creator, organizationId: orgId },
        recordMessagesOperation(tenantEnv({ organizationId: orgId, userId: creator, agentId: creator }, now), {
          source: { kind: 'connection', id: captureConnection },
          channel: 'email',
          messages,
        }),
      )
      return { status: 200 }
    }
    await measure('capture-chunk-1', captureAt([captureMessage(orgId, { attachments: 1 })]))
    const hundred = Array.from({ length: 100 }, (_, i) =>
      captureMessage(orgId, {
        attachments: 1,
        participants: [
          { kind: 'email', value: `s${i % 50}@measure.test`, role: 'from' },
          { kind: 'email', value: `r${i % 50}@measure.test`, role: 'to' },
        ],
      }),
    )
    await measure('capture-chunk-100', captureAt(hundred))

    // CORE69 D16: a page of 25 through the content pipeline (FakeChannel, memory-fast Node streams, the fake bucket), then the same page again.
    const channel = new FakeChannel(
      Array.from({ length: 25 }, (_, i) => ({
        providerMessageId: `pipe-${i}`,
        from: `ps${i}@measure.test`,
        to: [`pr${i}@measure.test`],
        attachments: [{ name: `p${i}.bin`, bytes: bytesOf(32, i) }],
      })),
    )
    const pageIds = Array.from({ length: 25 }, (_, i) => `pipe-${i}`)
    const pipelineConnection = uuidv7(now)
    await ensureConnection(binding, { organizationId: orgId, userId: creator }, pipelineConnection)
    const pipeline = () => async () => {
      await captureMessages(
        {
          binding,
          organizationId: orgId,
          actorId: creator,
          objects: r2ObjectStore(bucket),
          streams: nodeStreams(),
          clock: () => now,
          newId: () => uuidv7(now),
          randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
        },
        channel,
        { id: pipelineConnection },
        pageIds,
      )
      return { status: 200 }
    }
    await measure('pipeline-batch-25', pipeline())
    await measure('pipeline-batch-25-existing', pipeline())

    for (const k of SCENARIOS) expect(measures.get(k)?.status, k).toBe(EXPECTED_STATUS[k])
  }, 240_000) // the messaging scenarios seed ~700 rows and ~350 requests before they measure one

  it('every Free-plan exception names a scenario that still exceeds a Free bound', () => {
    for (const k of Object.keys(FREE_PLAN_EXCEPTIONS)) {
      const m = measures.get(k)
      expect(m, `${k} is not a scenario`).toBeDefined()
      expect(
        m!.queries > FREE.queries || m!.queries + m!.outbound > FREE.subrequests,
        `${k} no longer exceeds a Free bound: drop its exception`,
      ).toBe(true)
    }
  })

  it.each(SCENARIOS)('%s is within the Workers Free limits (or its named Paid exception)', (k) => {
    const m = measures.get(k)!
    const paid = k in FREE_PLAN_EXCEPTIONS
    expect(m.queries).toBeLessThanOrEqual(paid ? PAID.queries : FREE.queries)
    expect(m.queries + m.outbound).toBeLessThanOrEqual(paid ? PAID.subrequests : FREE.subrequests)
    expect(m.maxStatementBytes).toBeLessThanOrEqual(FREE.statementBytes)
    expect(m.maxParameters).toBeLessThanOrEqual(FREE.parameters)
    expect(m.maxBoundTextBytes).toBeLessThanOrEqual(FREE.boundTextBytes)
  })

  it.each(SCENARIOS)('%s sends exactly the pinned number of D1 queries', (k) => {
    expect(measures.get(k)!.queries).toBe(EXPECTED_QUERIES[k])
  })

  it('the cascades really ran at the cap', async () => {
    expect(
      await count("select count(*) as n from contacts where company_id is null and name like 'C%' and name <> 'Many'"),
    ).toBe(100)
    expect(
      await count(
        "select count(*) as n from identities where deleted_at is not null and own = 0 and value like 'own%'",
      ),
    ).toBe(100)
  })

  it('the large cascade really ran: every identity and its event is tombstoned (CORE573 D15)', async () => {
    expect(
      await count("select count(*) as n from identities where value like '%@huge.test' and deleted_at is not null"),
    ).toBe(4000)
    expect(
      await count("select count(*) as n from identities where value like '%@huge.test' and deleted_at is null"),
    ).toBe(0)
    expect(await count("select count(*) as n from events where type = 'identity.deleted'")).toBeGreaterThanOrEqual(4000)
  })

  it('the messaging scenarios really ran at their sizes', async () => {
    expect(await count('select count(*) as n from messages')).toBe(229) // 50 listed + the content scenarios' one + 50 interactions + the two attachment sets + the capture chunks' 1 and 100, the pipeline's 25
    expect(
      await count("select count(*) as n from associations where b_type = 'files' and deleted_at is not null"),
    ).toBe(50 + 100) // 50 duplicates, then the 100 of the deleted contact
  })
})

// CORE194 D14 (cycle 1): what the FTS5 trigram search indexes cost, on a fixture of N companies, N notes (title + ~150 words of content,
// about 1.3 KB) and N tasks, local Miniflare, `meta.rows_read` / `rows_written` of single statements. Facts, not thresholds: the numbers
// measured on 2026-11-09 are in the comments and in the cycle's RESULT.md; the assertions only pin the shape (a match is bounded by its
// page, an index write scans the index, an unindexed update does not).
describe('search index cost (CORE194 D14)', () => {
  const ORG = '0190b2c4-0000-7000-8000-00000000a001'
  const USER = '0190b2c4-0000-7000-8000-00000000b001'
  const AT = '2026-10-22T09:00:00.000Z'
  const sid = (n: number) => `0190b2c4-0000-7000-8000-${String(n).padStart(12, '0')}`
  const WORDS = [
    'renewal',
    'pricing',
    'contract',
    'invoice',
    'meeting',
    'quarterly',
    'onboarding',
    'proposal',
    'discount',
    'support',
    'integration',
    'security',
    'legal',
    'budget',
    'roadmap',
    'feedback',
  ]
  let seed = 7
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff)
  const text = (n: number) => Array.from({ length: n }, () => WORDS[rnd() % WORDS.length] + (rnd() % 50)).join(' ')

  it('reports rows read by a match and by index writes, and the index size against the base text', async () => {
    const local = await openLocalD1(['COST'])
    try {
      const d = local.bindings.COST!
      await seedDeployment(d, { organizationId: ORG })
      await seedPrincipal(d, { id: USER, kind: 'user' })
      const grow = async (from: number, to: number) => {
        for (let i = from; i < to; i += 100) {
          const st = []
          for (let j = i; j < Math.min(i + 100, to); j++) {
            st.push(
              d
                .prepare(
                  'INSERT INTO companies (id, created_by, created_at, updated_at, name, domain) VALUES (?, ?, ?, ?, ?, ?)',
                )
                .bind(sid(j + 1), USER, AT, AT, `Co ${text(2)}`, `d${j}.example`),
            )
            st.push(
              d
                .prepare(
                  'INSERT INTO notes (id, created_by, created_at, updated_at, title, content) VALUES (?, ?, ?, ?, ?, ?)',
                )
                .bind(sid(j + 1), USER, AT, AT, text(3), text(150)),
            )
            st.push(
              d
                .prepare(
                  'INSERT INTO tasks (id, created_by, created_at, updated_at, title, description) VALUES (?, ?, ?, ?, ?, ?)',
                )
                .bind(sid(j + 1), USER, AT, AT, text(4), text(20)),
            )
          }
          await d.batch(st)
        }
      }
      const meta = async (sql: string, ...b: unknown[]) =>
        (await d
          .prepare(sql)
          .bind(...b)
          .all()) as unknown as { results: unknown[]; meta: { rows_read: number; rows_written: number } }
      const match = (table: string, expr: string) =>
        meta(
          `SELECT t.id FROM ${table} t WHERE t.deleted_at IS NULL AND t.id IN (SELECT id FROM ${table}_search WHERE ${table}_search MATCH ?) ORDER BY t.id LIMIT 50`,
          expr,
        )
      const measure = async (n: number) => {
        const common = await match('notes', '"renewal7"') // a term in roughly 1 note in 50, first page of 50
        const rare = await match('notes', '"onboarding49 proposal3"') // two terms, no match
        const company = await match('companies', `"d${n - 1}.ex"`) // one company by domain substring
        const edit = await meta("UPDATE notes SET title = 'changed title here' WHERE id = ?", sid(Math.floor(n / 2)))
        const stamp = await meta(
          'UPDATE notes SET updated_at = ? WHERE id = ?',
          '2026-10-23T09:00:00.000Z',
          sid(Math.floor(n / 2) + 1),
        )
        const ins = await meta(
          'INSERT INTO notes (id, created_by, created_at, updated_at, title, content) VALUES (?, ?, ?, ?, ?, ?)',
          sid(90_000),
          USER,
          AT,
          AT,
          't',
          text(150),
        )
        const del = await meta('DELETE FROM notes WHERE id = ?', sid(90_000))
        return {
          n,
          matchCommon: [common.results.length, common.meta.rows_read],
          matchRare: [rare.results.length, rare.meta.rows_read],
          matchCompany: [company.results.length, company.meta.rows_read],
          editReads: edit.meta.rows_read,
          stampReads: stamp.meta.rows_read,
          insertWritten: ins.meta.rows_written,
          deleteReads: del.meta.rows_read,
        }
      }
      await grow(0, 500)
      const small = await measure(500)
      await grow(500, 1500)
      const large = await measure(1500)
      console.info('CORE194 search cost', JSON.stringify({ small, large }))
      // shape: a match reads on the order of its page, an indexed edit or delete reads a handful (keyed, CORE813), an unindexed update reads a handful
      expect(large.matchRare[1]).toBeLessThan(20)
      // CORE813 813.22: the delete is by rowid through search_keys, so an indexed edit no longer reads the whole index (it read about 1,500 at N = 1,500): it reads the same handful at both sizes.
      expect(large.editReads).toBe(small.editReads)
      expect(large.editReads).toBeLessThan(20)
      expect(large.stampReads).toBeLessThan(20)

      // size: the payload bytes of the FTS5 shadow tables (pragma page_count and dbstat are not available in workerd): `_data` holds the
      // trigram posting blocks, `_content` the stored copy of the indexed text (a standalone table), `_docsize` the per-row sizes.
      const num = async (sql: string) => ((await d.prepare(sql).all()).results as { v: number }[])[0]!.v
      const baseText = await num(
        'SELECT (SELECT sum(length(title) + length(content)) FROM notes) + (SELECT sum(length(name) + length(domain)) FROM companies) + (SELECT sum(length(title) + coalesce(length(description), 0)) FROM tasks) AS v',
      )
      let data = 0
      let content = 0
      let docsize = 0
      for (const t of ['companies', 'notes', 'tasks']) {
        data += await num(`SELECT coalesce(sum(length(block)), 0) AS v FROM ${t}_search_data`)
        docsize += await num(`SELECT coalesce(sum(length(sz)), 0) AS v FROM ${t}_search_docsize`)
      }
      content +=
        (await num('SELECT sum(length(c1) + length(c2)) AS v FROM notes_search_content')) +
        (await num('SELECT sum(length(c1) + length(c2)) AS v FROM companies_search_content')) +
        (await num('SELECT sum(length(c1) + length(coalesce(c2, ""))) AS v FROM tasks_search_content'))
      console.info(
        'CORE194 search size',
        JSON.stringify({
          baseText,
          postingBytes: data,
          storedTextBytes: content,
          docsizeBytes: docsize,
          postingOverText: +(data / baseText).toFixed(2),
          totalOverText: +((data + content + docsize) / baseText).toFixed(2),
        }),
      )
      expect(data).toBeGreaterThan(0)
    } finally {
      await local.dispose()
    }
  }, 180_000)
})

// CORE813 813.3 (CORE194 D5's deferred measurement): what the contacts index's identity triggers cost at 1,500 and 10,000 contacts (two identities
// each), local Miniflare, `meta.rows_read` / `rows_written`. Facts, not thresholds: no assertion gates the numbers; they are quoted in RESULT.md
// against 813.3's line (a captured message with four new addresses reading more than 100,000 rows at 10,000 contacts).
describe('contacts search index cost (CORE813 813.3)', () => {
  const ORG = '0190b2c4-0000-7000-8000-00000000a001'
  const USER = '0190b2c4-0000-7000-8000-00000000b001'
  const AT = '2026-10-22T09:00:00.000Z'
  const cid = (n: number) => `0190b2c4-0000-7000-8000-${String(n).padStart(12, '0')}`
  const iid = (n: number) => `0190b2c4-0000-7000-9000-${String(n).padStart(12, '0')}`

  it('records the rows read and written by an identity insert, a contact rename and a capture of four new addresses', async () => {
    const local = await openLocalD1(['COST'])
    try {
      const d = local.bindings.COST!
      await seedDeployment(d, { organizationId: ORG })
      await seedPrincipal(d, { id: USER, kind: 'user' })
      const addContact = (n: number, address: string) => [
        d
          .prepare('INSERT INTO contacts (id, created_by, created_at, updated_at, name) VALUES (?, ?, ?, ?, ?)')
          .bind(cid(n), USER, AT, AT, `Person ${n}`),
        d
          .prepare(
            "INSERT INTO identities (id, created_by, created_at, updated_at, kind, value, contact_id) VALUES (?, ?, ?, ?, 'email', ?, ?)",
          )
          .bind(iid(n), USER, AT, AT, address, cid(n)),
      ]
      const grow = async (from: number, to: number) => {
        for (let i = from; i < to; i += 100) {
          const st = []
          for (let j = i; j < Math.min(i + 100, to); j++) {
            st.push(...addContact(j + 1, `p${j}@grow.example`))
            st.push(
              d
                .prepare(
                  "INSERT INTO identities (id, created_by, created_at, updated_at, kind, value, contact_id) VALUES (?, ?, ?, ?, 'phone', ?, ?)",
                )
                .bind(iid(500_000 + j), USER, AT, AT, `+1555${String(1_000_000 + j)}`, cid(j + 1)),
            )
          }
          await d.batch(st)
        }
      }
      const meta = (r: unknown) => (r as { meta: { rows_read: number; rows_written: number } }).meta
      const measure = async (n: number) => {
        const insert = meta(
          await d
            .prepare(
              "INSERT INTO identities (id, created_by, created_at, updated_at, kind, value, contact_id) VALUES (?, ?, ?, ?, 'email', ?, ?)",
            )
            .bind(iid(900_000 + n), USER, AT, AT, `extra${n}@added.example`, cid(Math.floor(n / 2)))
            .run(),
        )
        const rename = meta(
          await d
            .prepare('UPDATE contacts SET name = ? WHERE id = ?')
            .bind(`Renamed ${n}`, cid(Math.floor(n / 3)))
            .run(),
        )
        // One real captured message with four new addresses (default sent_and_received policy) through the capture unit.
        const m = meterD1(d)
        const binding = d1Binding(m.d1, { organizationId: ORG, authProvider: 'clerk', authOrgId: 'org_x' })
        const conn = uuidv7(new Date(AT))
        await ensureConnection(binding, { organizationId: ORG, userId: USER }, conn)
        const msg = captureMessage(ORG, {
          participants: [1, 2, 3, 4].map((k) => ({
            kind: 'email' as const,
            value: `new${k}@capture${n}.example`,
            role: k === 1 ? ('from' as const) : ('to' as const),
          })),
        })
        // The capture's own resolve read scans identities (about two rows per identity, with or without the search triggers: unrelated to them); the triggers run in the write unit, so that batch's reads are measured apart.
        let unitRead = 0
        const batch0 = m.d1.batch.bind(m.d1)
        ;(m.d1 as { batch: unknown }).batch = async (sts: Parameters<typeof batch0>[0]) => {
          const r = await batch0(sts)
          if (r.some((x) => (x.meta as { rows_written?: number } | undefined)?.rows_written))
            unitRead += r.reduce((a, x) => a + ((x.meta as { rows_read?: number } | undefined)?.rows_read ?? 0), 0)
          return r
        }
        m.start()
        await execute(
          binding,
          { kind: 'tenant', actorId: USER, organizationId: ORG },
          recordMessagesOperation(tenantEnv({ organizationId: ORG, userId: USER, agentId: USER }, new Date(AT)), {
            source: { kind: 'connection', id: conn },
            channel: 'email',
            messages: [msg],
          }),
        )
        const taken = m.take()
        const capture = { read: taken.rowsRead, written: taken.rowsWritten, writeUnitRead: unitRead }
        return { n, identityInsert: insert, contactRename: rename, captureFourNew: capture }
      }
      await grow(0, 1500)
      const small = await measure(1500)
      await grow(1500, 10_000)
      const large = await measure(10_000)
      console.info('CORE813 contacts search cost', JSON.stringify({ small, large }))
      // 813.23: none of the three grows with the contact count (the search deletes are by rowid through search_keys, 813.22).
      expect(large.identityInsert.rows_read - small.identityInsert.rows_read).toBeLessThanOrEqual(50)
      expect(large.contactRename.rows_read - small.contactRename.rows_read).toBeLessThanOrEqual(50)
      expect(large.captureFourNew.writeUnitRead - small.captureFourNew.writeUnitRead).toBeLessThanOrEqual(50)
      expect(large.n).toBe(10_000)
    } finally {
      await local.dispose()
    }
  }, 300_000)
})

// [[CORE898]] group 3: one erasure request over the heaviest person the engine kit has (custom objects, extension references, tombstones, threads past a chunk), through
// the composed Worker as a signed-in owner. The classifier reads in several batches and the unit adds its own, so the whole request is held to Free's 50.
describe('an erasure request over the heaviest person (CORE898)', () => {
  /** The auth read, the unfinished check, the person as it stood, the classifier's batches, then the unit (its empty read and its commit). 12 until
   * [[CORE921]] took the classifier's titles batch away. */
  const ERASURE_REQUEST_QUERIES = 11

  it('fits the Workers Free limits at exactly the pinned number of queries', async () => {
    const erasure = await openErasureKit()
    try {
      await createMigrationTracker(erasure.e.d1!)
      await recordMigrations(
        erasure.e.d1!,
        MIGRATIONS.map((m) => m.name),
      )
      const { contact } = await seedHeavyPerson(erasure)
      const clerk = await clerkKit()
      await erasure.e.d1!.prepare('update deployment set auth_org_id = ?').bind(clerk.issuer.issuer).run()
      await writeControlMarker(openControlDb(erasure.e.control!), erasure.e.organizationId)
      const metered = meterD1(erasure.e.d1!)
      const app = composeD1Worker(
        { DB: metered.d1, CONTROL_DB: erasure.e.control!, BODIES: fakeR2Bucket(), ...clerk.env },
        { fetch: clerk.fetch, definitions: erasure.definitions.definitions, extend: EXTEND },
      )
      const token = await mintClerkToken(clerk.issuer, { sub: erasure.e.userSubject, extra: { vibase_role: 'owner' } })
      const post = (path: string, body: unknown) =>
        app.fetch(
          new Request(BASE + path, {
            method: 'POST',
            headers: { authorization: `Bearer ${token}` },
            body: JSON.stringify(body),
          }),
        )
      const seen = await post('/meta/v1/erasures/preview', { contact_id: contact })
      const preview = (await seen.json()) as any
      expect(seen.status, JSON.stringify(preview)).toBe(200)
      metered.start()
      const res = await post('/meta/v1/erasures', {
        contact_id: contact,
        confirm: preview.person.identities[0].value,
        expected_counts: preview.counts,
      })
      const m = metered.take()
      expect(res.status, await res.clone().text()).toBe(202)
      console.log('MEASURE ' + JSON.stringify({ key: 'erasure-request', ...m }))
      expect(m.queries).toBeLessThanOrEqual(FREE.queries)
      expect(m.maxStatementBytes).toBeLessThanOrEqual(FREE.statementBytes)
      expect(m.maxParameters).toBeLessThanOrEqual(FREE.parameters)
      expect(m.maxBoundTextBytes).toBeLessThanOrEqual(FREE.boundTextBytes)
      expect(m.queries).toBe(ERASURE_REQUEST_QUERIES)
    } finally {
      await erasure.close()
    }
  }, 120_000)
})
