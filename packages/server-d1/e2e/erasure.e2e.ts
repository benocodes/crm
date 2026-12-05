// [[CORE904]] E2E: one erasure end to end against a local Worker on `better-auth` (this worktree's local D1s and R2 from the real wrangler.jsonc): the owner signed
// in through the real pages, the API called as the signed-in page calls it (a token minted from the session, sent as a bearer; the API reads no cookie), the
// minute cron driving the job to done. No request leaves localhost.
// Prerequisite, in packages/server-d1: FRESH local state (`rm -rf .wrangler/state`; the script consumes the owner invitation) and `.dev.vars` holding
// `e2e:auth-pages`' set (AUTH_PROVIDER=better-auth, AUTH_SECRET 32+ chars, PUBLIC_BASE_URL=http://localhost:8787, dummy AUTH_GOOGLE_CLIENT_ID /
// AUTH_GOOGLE_CLIENT_SECRET, AUTH_TRUSTED_ORIGINS=http://localhost:8788) PLUS CREDENTIALS_KEY=<base64 of 32 random bytes> and OAUTH_STATE_SECRET=<random>;
// NONE of GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GMAIL_TOPIC_NAME, GMAIL_PUSH_SUBSCRIPTION, GMAIL_PUSH_SERVICE_ACCOUNT. Then:
//   pnpm exec wrangler d1 migrations apply DB --local && pnpm exec wrangler d1 migrations apply CONTROL_DB --local
//   pnpm -C packages/server-d1 bootstrap -- --org E2E --auth-provider better-auth --public-base-url http://localhost:8787 --owner-email owner@e2e.test   (E2E_INVITE_URL = the URL it printed)
//   pnpm -C packages/server-d1 build && pnpm exec wrangler dev --local --port 8787 --test-scheduled     (wait until ready, then:)
//   E2E_INVITE_URL=<url> pnpm -C packages/server-d1 e2e:erasure
//   stop the dev server, then:  pnpm exec tsx e2e/erasure-check-r2.ts      (the R2 half of the expected end state; it must print "R2: PASS")
// `--test-scheduled` serves `GET /__scheduled?cron=<expression>`, which runs the Worker's `scheduled` handler; the rail cron is `* * * * *`, sent as
// `cron=*+*+*+*+*`. Step 5 fails if the route does not answer 200 or the ticks never take the erasure to done. `pnpm dev` has no `--test-scheduled`.
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'

const INVITE_URL = process.env.E2E_INVITE_URL
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8787'
const PKG = fileURLToPath(new URL('..', import.meta.url))
const OUT = join(PKG, 'e2e-screenshots')
mkdirSync(OUT, { recursive: true })
const PASSWORD = 'a long enough password 123'
const MAILBOX = 'owner-mailbox@e2e.test'

interface Person {
  address: string
  name: string
  contactId: string
  identityId: string
}
interface Parts {
  message: string
  thread: string
  interaction: string
  files: string[]
}
interface Seed {
  p: Person
  q: Person
  t1: Parts
  t2: Parts
  scrubbedEventIds: string[]
  withoutEvents: string[]
  connection: string
}
interface Event {
  id: string
  type: string
  resource_type: string
  resource_id: string
  before: unknown
  after: unknown
}
interface Preview {
  person: { contact_id: string; name: string | null; identities: { id: string; value: string }[] }
  team: { value: string }[]
  outside: { value: string }[]
  erase: { type: string; items: { id: string }[] }[]
  counts: Record<string, number>
  blockers: { archived_references: unknown[]; connections: unknown[] }
}

let context: BrowserContext
let page: Page
let seed: Seed
let noteId: string
let blockedId: string
let preview: Preview
let erasureId: string
/** Every event an erasure of P must leave scrubbed: the seed's, then the REST-written records' and the request's own deletes. */
const toScrub = new Set<string>()
/** operationId -> path template, from the documents the Worker serves. */
const paths = new Map<string, { method: string; path: string }>()
test.describe.configure({ mode: 'serial' })
test.beforeAll(async ({ browser }) => {
  context = await browser.newContext()
  page = await context.newPage()
})
test.afterAll(async () => {
  await context.close()
})

/** One call as the signed-in page makes it: a fresh token from the session, sent as a bearer. */
async function api(operation: string, args: { id?: string; query?: string; body?: unknown } = {}) {
  const op = paths.get(operation)
  expect(op, `${operation} is in the served OpenAPI`).toBeTruthy()
  const url = op!.path.replace('{id}', args.id ?? '') + (args.query ? `?${args.query}` : '')
  return page.evaluate(
    async ({ method, url, body }) => {
      const t = (await (await fetch('/auth/token')).json()) as { token: string }
      const res = await fetch(url, {
        method,
        headers: { authorization: `Bearer ${t.token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      const text = await res.text()
      return { status: res.status, body: text ? JSON.parse(text) : null }
    },
    { method: op!.method.toUpperCase(), url, body: args.body },
  )
}
async function listAll<T>(operation: string): Promise<T[]> {
  const all: T[] = []
  let after: string | null = null
  do {
    const res: { status: number; body: { data: T[]; next_cursor: string | null } } = await api(operation, {
      query: `limit=200${after ? `&after=${after}` : ''}`,
    })
    expect(res.status, `${operation} ${JSON.stringify(res.body)}`).toBe(200)
    all.push(...res.body.data)
    after = res.body.next_cursor
  } while (after)
  return all
}
const events = () => listAll<Event>('events.list')
const eventsOf = async (...resourceIds: string[]) => (await events()).filter((e) => resourceIds.includes(e.resource_id))
const localRows = (sql: string): Array<Record<string, unknown>> => {
  const out = execFileSync('pnpm', ['exec', 'wrangler', 'd1', 'execute', 'DB', '--local', '--json', '--command', sql], {
    cwd: PKG,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  return JSON.parse(out.slice(out.indexOf('[')))[0].results
}
/** Whether a value, as it would go on the wire, holds P's address or name. */
const namesThem = (value: unknown) => {
  const text = JSON.stringify(value).toLowerCase()
  return text.includes(seed.p.address) || text.includes(seed.p.name.toLowerCase())
}
/** What P's erasure removes, as the API reads it. */
const erased = () =>
  [
    ['contacts.get', seed.p.contactId],
    ['identities.get', seed.p.identityId],
    ['notes.get', noteId],
    ['threads.get', seed.t1.thread],
    ['messages.get', seed.t1.message],
    ['interactions.get', seed.t1.interaction],
    ...seed.t1.files.map((f) => ['files.get', f] as const),
  ] as const

test('1. the owner claims the invitation, signs out and signs in through the sign-in page; the paths come from the served OpenAPI', async () => {
  expect(INVITE_URL, 'E2E_INVITE_URL').toBeTruthy()
  await page.goto(INVITE_URL!)
  await page.getByLabel('Name').fill('Owner Person')
  await page.getByLabel('Email').fill('owner@e2e.test')
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Create account' }).click()
  await page.waitForURL((u) => u.pathname === '/app/home')
  await page.goto('about:blank')
  await page.goto(`${BASE}/app/sign-in`)
  await page.getByRole('button', { name: 'Sign out' }).click()
  await page.getByLabel('Email').fill('owner@e2e.test')
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.waitForURL((u) => u.pathname === '/app/home')
  for (const doc of ['/api/v1/openapi.json', '/meta/v1/openapi.json']) {
    const served = await (await page.request.get(`${BASE}${doc}`)).json()
    for (const [path, methods] of Object.entries(
      served.paths as Record<string, Record<string, { operationId: string }>>,
    ))
      for (const [method, op] of Object.entries(methods)) paths.set(op.operationId, { method, path })
  }
  expect((await api('me.get')).status).toBe(200)
})

test('2. the initial state: the mailbox, P and Q with T1 and T2, a note linked only to P, a block on P’s address', async () => {
  const out = execFileSync('pnpm', ['exec', 'tsx', 'e2e/seed-erasure.ts', MAILBOX], {
    cwd: PKG,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const line = out.trim().split('\n').at(-1)!
  writeFileSync(join(OUT, 'erasure-seed.json'), line)
  seed = JSON.parse(line) as Seed
  console.log(line)

  const note = await api('notes.create', { body: { title: 'About them only', content: `Call ${seed.p.name} back.` } })
  expect(note.status, JSON.stringify(note.body)).toBe(201)
  noteId = note.body.id
  const linked = await api('associations.create', {
    body: { a_type: 'notes', a_id: noteId, b_type: 'contacts', b_id: seed.p.contactId },
  })
  expect(linked.status, JSON.stringify(linked.body)).toBe(201)
  // The blocked sender's production writer: the mailbox owner's own settings.
  const blocked = await api('connections.update', {
    id: seed.connection,
    body: { blocked_senders: [{ kind: 'address', value: seed.p.address }] },
  })
  expect(blocked.status, JSON.stringify(blocked.body)).toBe(200)
  const rows = await listAll<{ id: string; value: string }>('blocked_senders.list')
  expect(rows.map((r) => r.value)).toEqual([seed.p.address])
  blockedId = rows[0]!.id

  for (const [operation, id] of erased()) expect((await api(operation, { id })).status, operation).toBe(200)
  expect((await api('threads.get', { id: seed.t2.thread })).status).toBe(200)
  const t2 = await api('interactions.get', { id: seed.t2.interaction })
  expect(t2.body.participants.map((v: { identity_id: string }) => v.identity_id)).toContain(seed.p.identityId)

  const visible = await events()
  for (const id of seed.scrubbedEventIds)
    expect(
      visible.map((e) => e.id),
      `seed event ${id}`,
    ).toContain(id)
  const written = visible.filter((e) => [noteId, blockedId].includes(e.resource_id))
  expect(written.map((e) => e.type).sort()).toEqual(['blocked_sender.created', 'note.created'])
  for (const id of [...seed.scrubbedEventIds, ...written.map((e) => e.id)]) toScrub.add(id)
  console.log(`seed events to scrub: ${seed.scrubbedEventIds.length}; records without an event: ${seed.withoutEvents}`)
  // Each of these must be an event that exists now, or its scrub check would prove nothing.
  for (const id of [seed.p.contactId, seed.p.identityId, seed.t1.thread, seed.t1.message, seed.t2.interaction])
    expect(
      visible.some((e) => toScrub.has(e.id) && e.resource_id === id),
      `an event of ${id} is listed`,
    ).toBe(true)
  expect(namesThem(visible.filter((e) => toScrub.has(e.id))), 'the events to scrub hold P before').toBe(true)
})

test('3. preview: 200, with T1, the note, P’s contact and identity and the blocked sender', async () => {
  const res = await api('erasures.preview', { body: { contact_id: seed.p.contactId } })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  preview = res.body as Preview
  console.log(JSON.stringify(preview.counts))
  expect(preview.counts).toMatchObject({
    erase_contacts: 1,
    erase_identities: 1,
    erase_threads: 1,
    erase_notes: 1,
    blocked_senders: 1,
    keep_threads: 1,
  })
  const listed = Object.fromEntries(preview.erase.map((l) => [l.type, l.items.map((i) => i.id)]))
  expect(listed).toMatchObject({
    contacts: [seed.p.contactId],
    identities: [seed.p.identityId],
    threads: [seed.t1.thread],
    notes: [noteId],
  })
  expect(preview.person.identities.map((i) => i.value)).toEqual([seed.p.address])
  expect(preview.team.map((i) => i.value)).toContain(MAILBOX)
  expect(preview.outside.map((i) => i.value)).toEqual([seed.q.address])
  expect(preview.blockers).toEqual({ archived_references: [], connections: [] })
})

const create = (confirm: string) =>
  api('erasures.create', {
    body: { contact_id: seed.p.contactId, confirm, keep: [], erase: [], expected_counts: preview.counts },
  })

test('4. a wrong confirm is refused with nothing written; the address queues the erasure; asking again answers with the same record', async () => {
  const before = (await events()).map((e) => e.id)
  const wrong = await create('someone@e2e.test')
  expect([wrong.status, wrong.body.error.code]).toEqual([400, 'confirmation_mismatch'])
  expect(await listAll('erasures.list')).toEqual([])
  expect((await events()).map((e) => e.id)).toEqual(before)
  expect((await api('contacts.get', { id: seed.p.contactId })).status).toBe(200)

  const first = await create(seed.p.address)
  expect(first.status, JSON.stringify(first.body)).toBe(202)
  expect(first.body.status).toBe('queued')
  erasureId = first.body.id
  const again = await create(seed.p.address)
  expect([again.status, again.body.id], JSON.stringify(again.body)).toEqual([202, erasureId])
  expect(namesThem([first.body, again.body]), 'the create answers').toBe(false)

  const deletes = (await eventsOf(seed.p.contactId, seed.p.identityId)).filter((e) => e.type.endsWith('.deleted'))
  expect(deletes.map((e) => e.type).sort()).toEqual(['contact.deleted', 'identity.deleted'])
  for (const e of deletes) toScrub.add(e.id)
})

test('5. the scheduled ticks take the erasure to done within 30 of them', async () => {
  let record = (await api('erasures.get', { id: erasureId })).body
  let ticks = 0
  while (record.status !== 'done' && ticks < 30) {
    const res = await page.request.get(`${BASE}/__scheduled?cron=*+*+*+*+*`)
    expect(res.status(), 'the --test-scheduled route').toBe(200)
    ticks++
    record = (await api('erasures.get', { id: erasureId })).body
  }
  console.log(`status ${record.status} after ${ticks} tick(s): ${JSON.stringify(record)}`)
  expect(record.status, `not done after ${ticks} ticks`).toBe('done')
})

test('6. done: one erasure.updated after erasure.created, and neither they nor the erasure answers name P', async () => {
  const record = (await api('erasures.get', { id: erasureId })).body
  expect(record.status).toBe('done')
  expect(record.finished_at).toBeTruthy()
  expect([record.contact_ids, record.identity_ids]).toEqual([[seed.p.contactId], [seed.p.identityId]])
  const own = (await events()).filter((e) => e.resource_id === erasureId)
  expect(own.map((e) => e.type)).toEqual(['erasure.created', 'erasure.updated'])
  const one = await Promise.all(own.map((e) => api('events.get', { id: e.id })))
  const listed = await listAll('erasures.list')
  expect(listed).toHaveLength(1)
  expect(namesThem([record, listed, own, one.map((r) => r.body)])).toBe(false)
})

test('7. what was only about P answers 404 and the block is gone; T2 is kept without P, with one new interaction.updated', async () => {
  for (const [operation, id] of erased()) expect((await api(operation, { id })).status, `${operation} ${id}`).toBe(404)
  expect(await listAll('blocked_senders.list')).toEqual([])

  expect((await api('threads.get', { id: seed.t2.thread })).status).toBe(200)
  expect((await api('messages.get', { id: seed.t2.message })).status).toBe(200)
  const interaction = await api('interactions.get', { id: seed.t2.interaction })
  expect(interaction.status).toBe(200)
  const participants = interaction.body.participants.map((v: { identity_id: string }) => v.identity_id)
  expect(participants).not.toContain(seed.p.identityId)
  expect(participants).toContain(seed.q.identityId)
  expect(namesThem(interaction.body)).toBe(false)
  const ofKept = await eventsOf(seed.t2.interaction)
  expect(ofKept.map((e) => e.type)).toEqual(['interaction.updated'])
  expect(namesThem(ofKept)).toBe(false)
  expect((await api('contacts.get', { id: seed.q.contactId })).status).toBe(200)
})

test('8. every listed event reads back scrubbed: on no surface, its content emptied in the database', async () => {
  const visible = new Set((await events()).map((e) => e.id))
  for (const id of toScrub) {
    expect(visible.has(id), `event ${id} in events.list`).toBe(false)
    expect((await api('events.get', { id })).status, `events.get ${id}`).toBe(404)
  }
  const rows = localRows(
    `select id, "before", "after", scrubbed_at from events where id in (${[...toScrub].map((id) => `'${id}'`).join(', ')})`,
  )
  expect(rows).toHaveLength(toScrub.size)
  expect(rows.filter((r) => r.before !== null || r.after !== null || !r.scrubbed_at)).toEqual([])
  console.log(`scrubbed events checked: ${toScrub.size}`)
  // 904.3: a report, not an assertion: [[CORE875]] D7 keeps some events, so what else still names P is listed for a person to read.
  const others = (await events()).filter(namesThem).map((e) => `${e.type} ${e.resource_id}`)
  console.log(`other visible events naming P: ${others.length ? others.join('; ') : 'none'}`)
})
