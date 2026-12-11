// [[CORE904]], [[CORE880]] E2E: one erasure end to end, driven through the `/app/erasures` page, against a local Worker on `better-auth` (this worktree's local D1s and R2 from the real wrangler.jsonc): the owner signed
// in through the real pages, the API called as the signed-in page calls it (a token minted from the session, sent as a bearer; the API reads no cookie), the
// job taken to done by the `JOBS` Workflow ([[CORE941]], [[CORE919]] D3, D14). No request leaves localhost.
// [[CORE982]] ([[CORE980]] D18, D18a), in steps 2, 3 and 7: M1 (P and the mailbox) is erased whole; M2 (P, Q and the mailbox) stays without P.
// The erasure is not run on the tick or in the request: the request that queues it dispatches it on `waitUntil` and the tick dispatches any job still queued; the job runs as an instance of `vb-jobs` (`JobWorkflow`) on `wrangler dev --local`'s
// local Workflows engine, a premise: a job that never leaves `queued` stops the run. The Worker log shows `[dispatch] jobs: erasure dispatched <id>` and, from a tick, `dispatched` or `held`, and no line of an erasure running on the tick.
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
// `cron=*+*+*+*+*`. Step 5 sends a tick on each poll (a dispatched job is held by its lease, so a tick is harmless) and fails if the route does not answer 200 or the erasure never reaches done. `pnpm dev` has no `--test-scheduled`.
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
  meetings: { only: string; shared: string }
  ownIdentityId: string
  startedAt: string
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
  counts: { erase: Record<string, number>; keep: Record<string, number>; cleared: Record<string, number> }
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
/** D30 as amended (921.14): the API's text, which the page shows verbatim. */
const LEFT_TO_YOU =
  'Left to you: kept records may still mention the person, and Vibase does not search free text for them, so find and remove mentions of them yourself (in notes, tasks, deals, companies, custom fields and the text of kept messages). Delete the person’s data in Gmail and in every other system that feeds Vibase or holds a copy. Mail left in Gmail can be captured again by a later sync or reconnect, and new mail with them is captured as anyone’s. An opt-out on the contact (do not contact) and a blocked-sender entry for their address are erased with them, so they no longer stop mail or sends. A custom record that requires the person’s contact (a required reference, at any depth) is erased with them, and the preview counts them by type.'
const section = (name: string) => page.getByRole('region', { name, exact: true })
/** No horizontal scroll at 375 px, then back to the desktop size. */
async function fitsPhone(state: string) {
  await page.setViewportSize({ width: 375, height: 800 })
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    `no horizontal scroll at 375 px: ${state}`,
  ).toBe(true)
  await page.screenshot({ path: join(OUT, `erasure-${state}-375.png`), fullPage: true })
  await page.setViewportSize({ width: 1280, height: 720 })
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
    ['calendar_events.get', seed.meetings.only],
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
  const booked = await api('calendar_events.list', {
    query: `contact_id=${seed.p.contactId}&booked_at=gte.${seed.startedAt}`,
  })
  expect(booked.status, JSON.stringify(booked.body)).toBe(200)
  expect((booked.body.data as { id: string }[]).map((m) => m.id).sort()).toEqual(
    [seed.meetings.only, seed.meetings.shared].sort(),
  )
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

test('3. preview: 200, counts only: T1, the note, P’s contact and identity, T2 kept and the blocked sender; the page, found by P’s address, shows the same and no item', async () => {
  const res = await api('erasures.preview', { body: { contact_id: seed.p.contactId } })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  preview = res.body as Preview
  console.log(JSON.stringify(preview.counts))
  // [[CORE921]] (921.6, 921.8): counts by type, and no item list.
  expect(Object.keys(preview)).not.toContain('erase')
  expect(Object.keys(preview)).not.toContain('review')
  expect(preview.counts.erase).toMatchObject({ contacts: 1, identities: 1, threads: 1, notes: 1, calendar_events: 1 })
  expect(preview.counts.keep).toMatchObject({ threads: 1, calendar_events: 1 })
  expect(preview.counts.cleared).toMatchObject({ blocked_senders: 1 })
  expect(preview.person.identities.map((i) => i.value)).toEqual([seed.p.address])
  expect(preview.team.map((i) => i.value)).toContain(MAILBOX)
  expect(preview.outside.map((i) => i.value)).toEqual([seed.q.address])
  expect(preview.blockers).toEqual({ archived_references: [], connections: [] })

  await page.goto(`${BASE}/app/erasures`)
  const nav = page.getByRole('navigation', { name: 'Workspace' })
  await expect(nav.getByRole('link')).toHaveCount(4)
  await expect(nav.getByRole('link', { name: 'Erasures' })).toHaveAttribute('aria-current', 'page')
  await expect(page).toHaveTitle('Erasures · Vibase')
  await page.getByLabel('Name or email address').fill(seed.p.address)
  await page.getByRole('button', { name: 'Search' }).click()
  await page.getByRole('button', { name: `Choose: ${seed.p.name}` }).click()
  await expect(section('The person')).toContainText(seed.p.address)
  await expect(section('Counted as your team')).toContainText(MAILBOX)
  await expect(section('Other people in their conversations')).toContainText(seed.q.address)
  const erasedLines = section('Will be erased').getByRole('listitem')
  // One line per non-zero type (921.38), the person's contact and address first.
  await expect(erasedLines).toHaveCount(Object.values(preview.counts.erase).filter((n) => n > 0).length)
  await expect(erasedLines.nth(0)).toHaveText('Contacts: 1')
  await expect(erasedLines.nth(1)).toHaveText('Addresses: 1')
  for (const line of ['Conversations: 1', 'Meetings: 1', 'Notes: 1'])
    await expect(section('Will be erased')).toContainText(line)
  const kept = section('Kept, with them removed')
  await expect(kept).toContainText('Kept records may still mention them.')
  await expect(kept.getByRole('listitem').first()).toHaveText('Conversations: 1')
  await expect(kept).toContainText('1 blocked-sender entry (the block on their address is erased too')
  // No item title and nothing to choose.
  for (const title of ['E2E only-theirs', 'About them only']) await expect(page.getByText(title)).toHaveCount(0)
  await expect(page.getByRole('checkbox')).toHaveCount(0)
  await expect(section('Before you erase')).toContainText(LEFT_TO_YOU)
  await expect(section('Cannot erase yet')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Erase…' })).toBeEnabled()
  await fitsPhone('preview')
})

const create = (confirm: string, over: Record<string, unknown> = {}) =>
  api('erasures.create', {
    body: { contact_id: seed.p.contactId, confirm, expected_counts: preview.counts, ...over },
  })

test('4. a body with keep and a wrong confirm are refused with nothing written; the page’s typed confirmation queues the erasure; asking again answers with the same record', async () => {
  const before = (await events()).map((e) => e.id)
  // [[CORE921]] (921.9): there is no selection to send.
  const selected = await create(seed.p.address, { keep: [] })
  expect([selected.status, selected.body.error.code]).toEqual([400, 'validation_error'])
  const wrong = await create('someone@e2e.test')
  expect([wrong.status, wrong.body.error.code]).toEqual([400, 'confirmation_mismatch'])
  expect(await listAll('erasures.list')).toEqual([])
  expect((await events()).map((e) => e.id)).toEqual(before)
  expect((await api('contacts.get', { id: seed.p.contactId })).status).toBe(200)

  await page.getByRole('button', { name: 'Erase…' }).click()
  const dialog = page.getByRole('alertdialog')
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
  const erase = dialog.getByRole('button', { name: 'Erase', exact: true })
  await expect(erase).toBeDisabled()
  const typed = dialog.getByRole('textbox')
  await typed.fill('someone@e2e.test')
  await expect(erase).toBeDisabled()
  await typed.fill(seed.p.address.toUpperCase())
  await expect(erase).toBeEnabled()
  await erase.click()
  await expect(dialog).toHaveCount(0)
  // The request dispatched the job to a Workflow ([[CORE941]]), which may finish before the script reads anything: the page says Queued or Done, the record is queued or done.
  await expect(section('Erasure')).toContainText(/Queued|Done/)

  const [record, ...more] = await listAll<{ id: string; status: string }>('erasures.list')
  expect(more).toEqual([])
  expect(['queued', 'done']).toContain(record!.status)
  erasureId = record!.id
  // While the job is unfinished the same record answers; a Workflow that has already finished it leaves nothing to ask again about.
  const stillQueued = (await api('erasures.get', { id: erasureId })).body.status !== 'done'
  const again = stillQueued ? await create(seed.p.address) : null
  if (again) expect([again.status, again.body.id], JSON.stringify(again.body)).toEqual([202, erasureId])
  expect(namesThem(again ? [record, again.body] : [record]), 'the create and list answers').toBe(false)

  // Read from the database, not events.list: a finished job has already scrubbed these events, which then no longer list.
  const deletes = localRows(
    `select id, type from events where resource_id in ('${seed.p.contactId}', '${seed.p.identityId}') and type like '%.deleted'`,
  ) as { id: string; type: string }[]
  expect(deletes.map((e) => e.type).sort()).toEqual(['contact.deleted', 'identity.deleted'])
  for (const e of deletes) toScrub.add(e.id)
})

test('5. the JOBS Workflow takes the erasure to done (a tick on each poll only dispatches, within 30 polls); the open page follows, and past erasures name nobody', async () => {
  test.setTimeout(180_000)
  let record = (await api('erasures.get', { id: erasureId })).body
  let ticks = 0
  while (record.status !== 'done' && ticks < 30) {
    const res = await page.request.get(`${BASE}/__scheduled?cron=*+*+*+*+*`)
    expect(res.status(), 'the --test-scheduled route').toBe(200)
    ticks++
    await page.waitForTimeout(2_000)
    record = (await api('erasures.get', { id: erasureId })).body
  }
  console.log(`status ${record.status} after ${ticks} tick(s): ${JSON.stringify(record)}`)
  expect(record.status, `not done after ${ticks} ticks`).toBe('done')

  // The page was not reloaded: its own poll finds it (2 s doubling to 60 s).
  await expect(section('Erasure')).toContainText('Done', { timeout: 70_000 })
  await expect(section('Erasure')).toContainText(LEFT_TO_YOU)
  await fitsPhone('done')
  const rows = page.getByRole('list', { name: 'Past erasures' }).getByRole('listitem')
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('Done')
  await expect(rows).toContainText('You')
  await page.reload()
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('You')
  expect(namesThem(await page.locator('body').textContent()), 'the page names P after a reload').toBe(false)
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

  const meeting = await api('calendar_events.get', { id: seed.meetings.shared })
  expect(meeting.status, JSON.stringify(meeting.body)).toBe(200)
  expect(meeting.body.attendees.map((a: { identity_id: string }) => a.identity_id).sort()).toEqual(
    [seed.ownIdentityId, seed.q.identityId].sort(),
  )
  expect(namesThem(meeting.body)).toBe(false)
  const ofMeeting = await eventsOf(seed.meetings.shared)
  expect(ofMeeting.map((e) => e.type)).toEqual(['calendar_event.updated'])
  expect(namesThem(ofMeeting)).toBe(false)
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
  // 906.5 ([[CORE875]] D31): nothing else listed names P either, a kept mailbox's `connection.updated` events included.
  const others = (await events()).filter(namesThem).map((e) => `${e.type} ${e.resource_id}`)
  expect(others, 'other visible events naming P').toEqual([])
})
