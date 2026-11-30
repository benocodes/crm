// [[CORE733]] D7, D10 (CORE742's E2E): an instance nobody owns is claimed in a real browser against a local Worker on `better-auth`, worktree-local D1s (CRM and control from the real wrangler.jsonc).
// Prerequisite: FRESH local state (`.wrangler/state` of this checkout, never a developer's), both databases migrated
// (`wrangler d1 migrations apply DB --local`, then `CONTROL_DB`), `.dev.vars` with AUTH_PROVIDER=better-auth, AUTH_SECRET (32+ characters) and PUBLIC_BASE_URL=http://localhost:8787 (no email binding needed), then
// `pnpm -C packages/server-d1 bootstrap -- --org E2E --auth-provider better-auth --public-base-url http://localhost:8787` (NO --owner-email: no human, no invitation) and `pnpm dev` running.
// Run: pnpm -C packages/server-d1 e2e:claim. The pages are opened at `http://localhost:8787` exactly (Better Auth trusts PUBLIC_BASE_URL only).
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import AxeBuilder from '@axe-core/playwright'
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'

const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8787'
const PKG = fileURLToPath(new URL('..', import.meta.url))
const SHOTS = join(PKG, 'e2e-screenshots')
mkdirSync(SHOTS, { recursive: true })
const PASSWORD = 'a long enough password 123'
const OWNED = 'This instance already has an owner.'
const CLAIM_BUTTON = 'Claim this instance'

const rows = (db: 'DB' | 'CONTROL_DB', sql: string): Array<Record<string, unknown>> => {
  const out = execFileSync('pnpm', ['exec', 'wrangler', 'd1', 'execute', db, '--local', '--json', '--command', sql], {
    cwd: PKG,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  return (JSON.parse(out.slice(out.indexOf('['))) as Array<{ results: Array<Record<string, unknown>> }>)[0]!.results
}

const violations: string[] = []
interface Person {
  context: BrowserContext
  page: Page
}
const open = async (browser: Browser): Promise<Person> => {
  const context = await browser.newContext()
  const page = await context.newPage()
  page.on('console', (m) => /content security policy/i.test(m.text()) && violations.push(m.text()))
  return { context, page }
}
let first: Person
let owner: Person
let later: Person
let firstInvitation = ''

test.describe.configure({ mode: 'serial' })
test.beforeAll(async ({ browser }) => {
  first = await open(browser)
  owner = await open(browser)
  later = await open(browser)
})
test.afterAll(async () => {
  expect(violations, 'no CSP violation in the console').toEqual([])
  for (const p of [first, owner, later]) await p.context.close()
})

const axeAndShot = async (page: Page, name: string, scheme: 'light' | 'dark') => {
  await page.emulateMedia({ colorScheme: scheme })
  await page.screenshot({ path: join(SHOTS, `${name}--${scheme}.png`), fullPage: true })
  const results = await new AxeBuilder({ page }).analyze()
  expect(
    results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
    `axe ${name} ${scheme}`,
  ).toEqual([])
}
const axeBoth = async (page: Page, name: string) => {
  await axeAndShot(page, name, 'light')
  await axeAndShot(page, name, 'dark')
  await page.emulateMedia({ colorScheme: 'light' })
}
/** At 375 px: nothing scrolls sideways, and the field and button are whole, on screen and not collapsed. */
const fits375 = async (page: Page, name: string) => {
  const size = page.viewportSize()!
  await page.setViewportSize({ width: 375, height: 812 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375)
  const field = (await page.getByLabel('Email').boundingBox())!
  const button = (await page.getByRole('button', { name: CLAIM_BUTTON }).boundingBox())!
  expect(field.width).toBeGreaterThanOrEqual(200)
  for (const box of [field, button]) {
    expect(box.x).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width).toBeLessThanOrEqual(375)
  }
  await page.screenshot({ path: join(SHOTS, `${name}--375.png`), fullPage: true })
  await page.setViewportSize(size)
}
/** Claims `email` on the setup page in front of `page`; returns the invitation URL the claim answered (the page removes the fragment from the address once it has it). */
const claim = async (page: Page, email: string): Promise<string> => {
  let answered = ''
  await page.route('**/auth/claim', async (route) => {
    if (route.request().method() !== 'POST') return route.continue()
    const response = await route.fetch()
    expect(response.status()).toBe(201)
    answered = ((await response.json()) as { url: string }).url
    await route.fulfill({ response })
  })
  await page.getByLabel('Email').fill(email)
  await page.getByRole('button', { name: CLAIM_BUTTON }).click()
  await page.waitForURL((u) => u.pathname === '/app/invite')
  await expect(page.getByRole('button', { name: 'Create account' })).toBeVisible()
  await page.unroute('**/auth/claim')
  expect(new URL(page.url()).hash).toBe('')
  expect(answered.startsWith(`${BASE}/app/invite#token=`)).toBe(true)
  return answered
}
const signUp = async (page: Page, name: string, email: string) => {
  await page.getByLabel('Name').fill(name)
  await page.getByLabel('Email').fill(email)
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Create account' }).click()
}
const sessionOf = (page: Page) => page.evaluate(async () => (await fetch('/auth/get-session')).json())

test('A. the unowned instance says it is claimable, uncached', async ({ request }) => {
  const res = await request.get('/auth/claim')
  expect(res.status()).toBe(200)
  expect(await res.json()).toEqual({ claimable: true })
  expect(res.headers()['cache-control']).toBe('no-store')
})

test('B. opening the instance root and choosing Sign in ends on /app/setup with the form: axe clean light and dark, whole at 375 px', async () => {
  const { page } = first
  const seen: string[] = []
  page.on('framenavigated', (f) => {
    if (f === page.mainFrame()) seen.push(new URL(f.url()).pathname + new URL(f.url()).search)
  })
  await page.goto('/')
  // Home does not redirect on its own: a visitor without a session gets its signed-out card (742.13).
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.waitForURL((u) => u.pathname === '/app/setup')
  await expect(page.getByRole('button', { name: CLAIM_BUTTON })).toBeVisible()
  console.log(`B: navigations: ${seen.join(' -> ')}`)
  expect(seen).toContain('/app/sign-in?return_to=/app/home')
  expect(new URL(page.url()).search).toBe('')
  expect(await page.title()).toBe('Claim this instance - Vibase')
  await expect(page.getByLabel('Email')).toBeVisible()
  await expect(page.getByText(/becomes its owner/)).toBeVisible()
  await axeBoth(page, 'setup-claimable')
  await fits375(page, 'setup-claimable')
})

test('C. a first claim lands on the invitation page; it is not accepted', async () => {
  firstInvitation = await claim(first.page, 'first@e2e.test')
})

test('D. a second claim takes over, and its owner signs up and lands signed in on /app/home', async () => {
  const { page } = owner
  await page.goto('/app/setup')
  await claim(page, 'owner@e2e.test')
  await signUp(page, 'Owner Person', 'owner@e2e.test')
  await page.waitForURL((u) => u.pathname === '/app/home')
  expect(((await sessionOf(page)) as { user: { email: string } }).user.email).toBe('owner@e2e.test')
})

test("E. the first claim's link is dead: sign-up is refused and no session results", async () => {
  const { page } = first
  await page.goto('about:blank')
  await page.goto(firstInvitation)
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/auth/sign-up/email')
  await signUp(page, 'First Person', 'first@e2e.test')
  const status = (await answered).status()
  expect(status).toBeGreaterThanOrEqual(400)
  const alert = page.getByRole('alert')
  await expect(alert).toBeVisible()
  console.log(`E: sign-up answered ${status}; the page shows: ${await alert.textContent()}`)
  expect(await sessionOf(page)).toBeNull()
  expect(new URL(page.url()).pathname).toBe('/app/invite')
})

test('F. the claim is closed: / then Sign in stays on the sign-in form, /app/setup names the owner, and POST is 409 already_claimed', async ({
  request,
}) => {
  const state = await request.get('/auth/claim')
  expect(await state.json()).toEqual({ claimable: false })
  const { page } = later
  const read = page.waitForResponse((r) => new URL(r.url()).pathname === '/auth/claim')
  await page.goto('/')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await read
  await expect(page.getByLabel('Password')).toBeVisible()
  expect(new URL(page.url()).pathname).toBe('/app/sign-in')
  await page.goto('/app/setup')
  await expect(page.getByText(OWNED)).toBeVisible()
  await expect(page.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/app/sign-in')
  await expect(page.getByLabel('Email')).toHaveCount(0)
  await axeBoth(page, 'setup-claimed')
  const refused = await request.post('/auth/claim', { data: { email: 'late@e2e.test' }, headers: { origin: BASE } })
  expect(refused.status()).toBe(409)
  expect(((await refused.json()) as { error: { code: string } }).error.code).toBe('already_claimed')
})

test('G. the rows: one live owner; the first invitation revoked, the second accepted, nothing for the late claim', async () => {
  const owners = rows('DB', "select count(*) as n from memberships where role = 'owner' and deleted_at is null")
  expect(owners).toEqual([{ n: 1 }])
  const invitations = rows(
    'CONTROL_DB',
    'select email, role, accepted_at is not null as accepted, revoked_at is not null as revoked from invitations order by email',
  )
  console.log(`G: ${JSON.stringify(invitations)}`)
  expect(invitations).toEqual([
    { email: 'first@e2e.test', role: 'owner', accepted: 0, revoked: 1 },
    { email: 'owner@e2e.test', role: 'owner', accepted: 1, revoked: 0 },
  ])
})
