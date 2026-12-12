// [[CHN870]] E2E (steps 1 to 5) and [[CHN861]] (steps 6 to 9, the accounts page): a mailbox purge end to end against a local Worker on `better-auth` (this worktree's local D1s and R2 from the real wrangler.jsonc), the
// owner signed in through the real pages, the API called as the signed-in page calls it. No request leaves localhost.
// Prerequisite, in packages/server-d1: FRESH local state (`rm -rf .wrangler/state`; the script consumes the owner invitation) and `.dev.vars` holding
// `e2e:auth-pages`' set (AUTH_PROVIDER=better-auth, AUTH_SECRET 32+ chars, PUBLIC_BASE_URL=http://localhost:8787, dummy AUTH_GOOGLE_CLIENT_ID /
// AUTH_GOOGLE_CLIENT_SECRET, AUTH_TRUSTED_ORIGINS=http://localhost:8788) PLUS CREDENTIALS_KEY=<base64 of 32 random bytes> and OAUTH_STATE_SECRET=<random>;
// NONE of GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GMAIL_TOPIC_NAME, GMAIL_PUSH_SUBSCRIPTION, GMAIL_PUSH_SERVICE_ACCOUNT. Then:
//   pnpm exec wrangler d1 migrations apply DB --local && pnpm exec wrangler d1 migrations apply CONTROL_DB --local
//   pnpm -C packages/server-d1 bootstrap -- --org E2E --auth-provider better-auth --public-base-url http://localhost:8787 --owner-email owner@e2e.test   (E2E_INVITE_URL = the URL it printed)
//   pnpm -C packages/server-d1 build && pnpm exec wrangler dev --local --port 8787 --test-scheduled     (wait until ready, then:)
//   E2E_INVITE_URL=<url> pnpm -C packages/server-d1 e2e:purge
//   stop the dev server, then:  pnpm exec tsx e2e/purge-check-r2.ts      (the R2 half of the expected end state, A's and C's; it must print "R2: PASS")
// [[CORE982]] ([[CORE980]] D17, D17a), in steps 2 and 5: the meeting only A reports goes, the one B also reports stays with B's source alone and one new
// `calendar_event.updated`, and the record counts one removed and one detached.
// [[CORE941]] ([[CORE919]] D3, D14): the purge no longer runs on the tick or in the request. The request that queues it dispatches it on `waitUntil` and the tick dispatches any job still queued; the job itself runs as an instance of
// the `JOBS` Workflow (`vb-jobs`, `JobWorkflow`) that `wrangler dev --local` runs on its local Workflows engine: that is a premise, and a job that never leaves `queued` stops the run. The Worker log shows `[dispatch] jobs: purge dispatched <id>` from
// the request and `[cron] * * * * *: purge dispatched <id>` or `held` from a tick, and no line of a purge running on the tick.
// `--test-scheduled` (wrangler 4.168.0, `wrangler dev --help`: "Test scheduled events by visiting /__scheduled in browser") serves
// `GET /__scheduled?cron=<expression>`, which runs the Worker's `scheduled` handler; the rail cron is `* * * * *`, sent as `cron=*+*+*+*+*`. Steps 4 and 8 send a tick on each poll (a dispatched job is held by its lease, so a tick is harmless) and
// fail if the route does not answer 200 or the purge never reaches done. `pnpm dev` is NOT enough: it has no `--test-scheduled`.
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import AxeBuilder from '@axe-core/playwright'
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test'

const INVITE_URL = process.env.E2E_INVITE_URL
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8787'
const PKG = fileURLToPath(new URL('..', import.meta.url))
const OUT = join(PKG, 'e2e-screenshots')
mkdirSync(OUT, { recursive: true })
const PASSWORD = 'a long enough password 123'
const MAILBOX_A = 'mailbox-a@e2e.test'
const MAILBOX_B = 'mailbox-b@e2e.test'
const MAILBOX_C = 'mailbox-c@e2e.test'
const PAGE_PATH = '/app/accounts'
const TAKES_LONG = 'This can take a while for a large mailbox. You can leave this page.'
const A_REMOVED =
  'Deleted 4 messages, 4 threads and 2 attachments. 1 message stayed because another mailbox or a form also has it.'

interface Parts {
  message: string
  thread: string
  interaction: string
  files: string[]
}
interface Seed {
  a: { id: string; mailbox: string }
  b: { id: string; mailbox: string }
  c: { id: string; mailbox: string }
  cRemoved: { messages: number; files: number }
  aOnly: Parts
  shared: Parts
  bOnly: Parts
  meetings: { aOnly: string; shared: string }
  removedIds: string[]
  removedMessages: number
  removedEvents: number
  gone: string[]
}

let context: BrowserContext
let page: Page
let seed: Seed
let purgeId: string
/** The events of the shared meeting before the purge. */
let sharedBefore: string[]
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
async function allEvents() {
  const events: { id: string; type: string; resource_id: string }[] = []
  let after: string | null = null
  do {
    const res: { status: number; body: { data: typeof events; next_cursor: string | null } } = await api(
      'events.list',
      {
        query: `limit=200${after ? `&after=${after}` : ''}`,
      },
    )
    expect(res.status).toBe(200)
    events.push(...res.body.data)
    after = res.body.next_cursor
  } while (after)
  return events
}
const localRows = (sql: string): Array<Record<string, unknown>> => {
  const out = execFileSync('pnpm', ['exec', 'wrangler', 'd1', 'execute', 'DB', '--local', '--json', '--command', sql], {
    cwd: PKG,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  return JSON.parse(out.slice(out.indexOf('[')))[0].results
}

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

test('2. the seed: mailboxes A, B and C with mail, readable before the purge', async () => {
  const out = execFileSync('pnpm', ['exec', 'tsx', 'e2e/seed-purge.ts', MAILBOX_A, MAILBOX_B, MAILBOX_C], {
    cwd: PKG,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const line = out.trim().split('\n').at(-1)!
  writeFileSync(join(OUT, 'purge-seed.json'), line)
  seed = JSON.parse(line) as Seed
  console.log(line)
  expect((await api('messages.get', { id: seed.aOnly.message })).status).toBe(200)
  expect((await api('files.get', { id: seed.aOnly.files[0]! })).status).toBe(200)
  const ids = ((await api('connections.list')).body.data as { id: string }[]).map((c) => c.id)
  expect(ids).toEqual(expect.arrayContaining([seed.a.id, seed.b.id, seed.c.id]))
  const meetings = await api('calendar_events.list', { query: `connection_id=${seed.a.id}` })
  expect(meetings.status, JSON.stringify(meetings.body)).toBe(200)
  expect((meetings.body.data as { id: string }[]).map((m) => m.id).sort()).toEqual(
    [seed.meetings.aOnly, seed.meetings.shared].sort(),
  )
  sharedBefore = (await allEvents()).filter((e) => e.resource_id === seed.meetings.shared).map((e) => e.id)
  expect(sharedBefore.length).toBeGreaterThan(0)
})

test('3. a wrong confirm is refused; the address queues the purge; asking again answers with the same record', async () => {
  const wrong = await api('connections.purge', { id: seed.a.id, body: { confirm: 'someone@e2e.test' } })
  expect([wrong.status, wrong.body.error.code]).toEqual([400, 'confirmation_mismatch'])
  expect((await api('connection_purges.list')).body.data).toEqual([])
  const first = await api('connections.purge', { id: seed.a.id, body: { confirm: MAILBOX_A } })
  expect(first.status, JSON.stringify(first.body)).toBe(202)
  expect(['queued', 'running', 'done']).toContain(first.body.status)
  purgeId = first.body.id
  // The request dispatched the job: it may already be done (a fast local Workflow), and then there is nothing to answer with. While it is unfinished the same record answers.
  if ((await api('connection_purges.get', { id: purgeId })).body.status !== 'done') {
    const again = await api('connections.purge', { id: seed.a.id, body: { confirm: MAILBOX_A } })
    expect([again.status, again.body.id], JSON.stringify(again.body)).toEqual([202, purgeId])
  }
})

test('4. the JOBS Workflow takes the purge to done; a tick on each poll only dispatches (within 30 polls)', async () => {
  test.setTimeout(180_000)
  let record = (await api('connection_purges.get', { id: purgeId })).body
  let ticks = 0
  while (record.status !== 'done' && ticks < 30) {
    const res = await page.request.get(`${BASE}/__scheduled?cron=*+*+*+*+*`)
    expect(res.status(), 'the --test-scheduled route').toBe(200)
    ticks++
    await page.waitForTimeout(2_000)
    record = (await api('connection_purges.get', { id: purgeId })).body
  }
  console.log(`status ${record.status} after ${ticks} tick(s): ${JSON.stringify(record.counts)}`)
  expect(record.status, `not done after ${ticks} ticks`).toBe('done')
})

test('5. A is listed only as disconnected, what only it brought is gone with its events, and what B holds stays', async () => {
  const connected = ((await api('connections.list')).body.data as { id: string }[]).map((c) => c.id)
  expect(connected.sort()).toEqual([seed.b.id, seed.c.id].sort())
  const disconnected = (
    (await api('connections.list', { query: 'state=disconnected' })).body.data as { id: string }[]
  ).map((c) => c.id)
  expect(disconnected).toEqual([seed.a.id])

  for (const [operation, id] of [
    ['messages.get', seed.aOnly.message],
    ['threads.get', seed.aOnly.thread],
    ['interactions.get', seed.aOnly.interaction],
    ...seed.aOnly.files.map((f) => ['files.get', f] as const),
  ] as const)
    expect((await api(operation, { id })).status, `${operation} ${id}`).toBe(404)

  expect((await api('calendar_events.get', { id: seed.meetings.aOnly })).status).toBe(404)
  const kept = await api('calendar_events.get', { id: seed.meetings.shared })
  expect(kept.status, JSON.stringify(kept.body)).toBe(200)
  expect(kept.body.sources.map((s: { connection_id: string }) => s.connection_id)).toEqual([seed.b.id])

  const events = await allEvents()
  expect(
    events.filter((e) => e.resource_id === seed.meetings.shared && !sharedBefore.includes(e.id)).map((e) => e.type),
  ).toEqual(['calendar_event.updated'])
  expect(events.length).toBeGreaterThan(0)
  expect(events.filter((v) => seed.removedIds.includes(v.resource_id))).toEqual([])

  expect((await api('messages.get', { id: seed.shared.message })).status).toBe(200)
  expect((await api('interactions.get', { id: seed.shared.interaction })).status).toBe(200)
  expect(localRows(`select connection_id from message_sources where message_id = '${seed.shared.message}'`)).toEqual([
    { connection_id: seed.b.id },
  ])
  expect((await api('messages.get', { id: seed.bOnly.message })).status).toBe(200)
  expect((await api('files.get', { id: seed.bOnly.files[0]! })).status).toBe(200)

  const record = (await api('connection_purges.get', { id: purgeId })).body
  expect(record.mailbox).toBe(MAILBOX_A)
  expect(record.counts).toEqual({
    messages_removed: seed.removedMessages,
    messages_detached: 1,
    threads_removed: seed.removedMessages,
    interactions_removed: seed.removedMessages,
    files_removed: 2,
    // Each removed message's body and original, and the one blob no other file uses.
    objects_deleted: seed.gone.length,
    events_scrubbed: seed.removedEvents,
    links_removed: 0,
    requests_detached: 0,
    calendar_events_removed: 1,
    calendar_events_detached: 1,
  })
})

// [[CHN861]] ([[CHN857]] D22): the accounts page, in the owner's signed-in browser.
const region = (name: string) => page.getByRole('region', { name })
const rowOf = (section: string, address: string) => region(section).getByRole('listitem').filter({ hasText: address })
// #916/#918: a connected row's actions are in its `Actions: <address>` menu; Remove mailbox and mail is an item of it.
const removeItem = async (address: string) => {
  await rowOf('Your accounts', address)
    .getByRole('button', { name: `Actions: ${address}` })
    .click()
  return page
    .getByRole('menu', { name: `Actions: ${address}` })
    .getByRole('menuitem', { name: 'Remove mailbox and mail' })
}
const axeBoth = async (name: string) => {
  for (const scheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    // A theme change runs the buttons' colour transitions: axe sampling one mid-way reports a contrast neither theme has.
    await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished)))
    await page.screenshot({ path: join(OUT, `${name}--${scheme}.png`), fullPage: true })
    // A modal hides the page behind it with aria-hidden while its controls stay in the DOM: axe flags that by design (writing-tests §7).
    const results = await new AxeBuilder({ page }).exclude('[data-aria-hidden]').analyze()
    expect(
      results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
      `axe ${name} ${scheme}`,
    ).toEqual([])
  }
  await page.emulateMedia({ colorScheme: 'light' })
}
/** At 375 px: no horizontal scroll, every row's actions inside their row, and an open dialog inside the viewport. */
async function narrow(name: string, rowsWithActions: number) {
  await page.setViewportSize({ width: 375, height: 800 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), name).toBe(true)
  // `includeHidden`: with the dialog open the page behind it is aria-hidden, and its rows must still fit.
  const rows = page.getByRole('main', { includeHidden: true }).locator('li:has(a, button)')
  let checked = 0
  for (const row of await rows.all()) {
    const actions = row.locator('a, button')
    if (!(await row.getByText(/@e2e\.test/).count())) continue
    const outer = (await row.boundingBox())!
    for (const action of await actions.all()) {
      const box = (await action.boundingBox())!
      expect(box.x, `${name} left`).toBeGreaterThanOrEqual(outer.x - 0.5)
      expect(box.x + box.width, `${name} right`).toBeLessThanOrEqual(outer.x + outer.width + 0.5)
      expect(box.y, `${name} top`).toBeGreaterThanOrEqual(outer.y - 0.5)
      expect(box.y + box.height, `${name} bottom`).toBeLessThanOrEqual(outer.y + outer.height + 0.5)
    }
    checked++
  }
  expect(checked, `${name}: mailbox rows with actions`).toBe(rowsWithActions)
  const dialog = page.getByRole('alertdialog')
  if (await dialog.count()) {
    const box = (await dialog.boundingBox())!
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(375)
    for (const part of await dialog.locator('input, button').all()) {
      const inner = (await part.boundingBox())!
      expect(inner.x).toBeGreaterThanOrEqual(box.x - 0.5)
      expect(inner.x + inner.width).toBeLessThanOrEqual(box.x + box.width + 0.5)
    }
  }
  await page.screenshot({ path: join(OUT, `${name}-375.png`), fullPage: true })
}

test('6. the accounts page: A is under Disconnected mailboxes as Removed; B and C each offer Remove mailbox and mail', async () => {
  await page.goto('about:blank')
  await page.goto(`${BASE}${PAGE_PATH}`)
  const a = rowOf('Disconnected mailboxes', MAILBOX_A)
  await expect(a.getByText('Removed', { exact: true })).toBeVisible()
  await expect(a.getByText(A_REMOVED)).toBeVisible()
  await expect(a.getByRole('button')).toHaveCount(0)
  for (const address of [MAILBOX_B, MAILBOX_C]) {
    await expect(await removeItem(address)).toBeVisible()
    await page.keyboard.press('Escape')
  }
})

test('7. Remove on C asks for the address; the row then reads Removing…, also after a reload (with step 9 at 375 px while the dialog is open)', async () => {
  await (await removeItem(MAILBOX_C)).click()
  const dialog = page.getByRole('alertdialog', { name: `Remove ${MAILBOX_C} and its mail?` })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
  const confirm = dialog.getByRole('button', { name: 'Remove', exact: true })
  const field = dialog.getByLabel(`Type ${MAILBOX_C} to confirm`)
  await expect(confirm).toBeDisabled()
  await field.fill(`${MAILBOX_C.toUpperCase()} `)
  await expect(confirm).toBeDisabled()
  await field.fill(MAILBOX_C.toUpperCase())
  await expect(confirm).toBeEnabled()
  await axeBoth('accounts-remove-dialog')
  await narrow('accounts-remove-dialog', 2)
  await confirm.click()
  await expect(dialog).toHaveCount(0)
  await page.setViewportSize({ width: 1280, height: 720 })
  const c = rowOf('Disconnected mailboxes', MAILBOX_C)
  // The request dispatched the job to a Workflow, which may finish before the page is read: the row reads Removing… until then and Removed after, never a button.
  const removing = async () => {
    // One retrying check over the row's text: a count() then an assertion races a Workflow that finishes between the two reads ([[CORE932]], 942.2).
    await expect(c).toHaveText(new RegExp(`Removing…[\\s\\S]*${TAKES_LONG}|Removed`))
    await expect(c.getByRole('button')).toHaveCount(0)
  }
  await removing()
  await expect(rowOf('Your accounts', MAILBOX_C)).toHaveCount(0)
  await page.reload()
  await removing()
})

test('8. the ticks finish C within 30; the page shows Removed without a reload', async () => {
  test.setTimeout(240_000)
  await page.evaluate(() => {
    ;(window as unknown as { sameDocument: boolean }).sameDocument = true
  })
  const done = async () =>
    ((await api('connection_purges.list', { query: 'limit=200' })).body.data as { mailbox: string; status: string }[])
      .filter((r) => r.mailbox === MAILBOX_C)
      .every((r) => r.status === 'done')
  let ticks = 0
  while (!(await done()) && ticks < 30) {
    const res = await page.request.get(`${BASE}/__scheduled?cron=*+*+*+*+*`)
    expect(res.status(), 'the --test-scheduled route').toBe(200)
    ticks++
    await page.waitForTimeout(2_000)
  }
  console.log(`C done: ${await done()} after ${ticks} tick(s)`)
  expect(await done(), `not done after ${ticks} ticks`).toBe(true)
  const c = rowOf('Disconnected mailboxes', MAILBOX_C)
  // The page's poll waits up to a minute.
  await expect(c.getByText('Removed', { exact: true })).toBeVisible({ timeout: 90_000 })
  await expect(
    c.getByText(
      `Deleted ${seed.cRemoved.messages} messages, ${seed.cRemoved.messages} threads and ${seed.cRemoved.files} attachments.`,
    ),
  ).toBeVisible()
  await expect(c.getByText('Removing…', { exact: true })).toHaveCount(0)
  await expect(c.getByRole('button')).toHaveCount(0)
  expect(await page.evaluate(() => (window as unknown as { sameDocument?: boolean }).sameDocument)).toBe(true)
})

test('9. axe clean in both themes; at 375 px no horizontal scroll and each row’s actions inside its row; two purges are done', async () => {
  await axeBoth('accounts-after-removal')
  await narrow('accounts-after-removal', 1)
  await page.setViewportSize({ width: 1280, height: 720 })
  const records = (await api('connection_purges.list', { query: 'limit=200' })).body.data as {
    mailbox: string
    status: string
  }[]
  expect(records.map((r) => [r.mailbox, r.status]).sort()).toEqual([
    [MAILBOX_A, 'done'],
    [MAILBOX_C, 'done'],
  ])
})
