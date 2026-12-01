// [[CHN749]] E2E: the owner sets up, changes and removes Gmail on /app/accounts, in a real browser over a real Better Auth owner sign-in against a local Worker
// (this worktree's local D1s from the real wrangler.jsonc). No request leaves localhost: a Playwright route answers `accounts.google.com`, so no token exchange runs.
// Prerequisite: FRESH local state (`rm -rf .wrangler/state` in packages/server-d1; the script consumes the owner invitation, and `seed-connection.ts` and `bootstrap` open only that default state), and
// `.dev.vars` holding `e2e:auth-pages`' set (AUTH_PROVIDER=better-auth, AUTH_SECRET 32+ chars, PUBLIC_BASE_URL=http://localhost:8787, dummy AUTH_GOOGLE_CLIENT_ID / AUTH_GOOGLE_CLIENT_SECRET,
// AUTH_TRUSTED_ORIGINS=http://localhost:8788) PLUS CREDENTIALS_KEY=<base64 of 32 random bytes> and OAUTH_STATE_SECRET=<random>; NONE of GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GMAIL_TOPIC_NAME,
// GMAIL_PUSH_SUBSCRIPTION, GMAIL_PUSH_SERVICE_ACCOUNT, and no CONNECT_RETURN_URL.
// Then, in packages/server-d1, migrate BOTH local databases before bootstrap:
//   pnpm exec wrangler d1 migrations apply DB --local && pnpm exec wrangler d1 migrations apply CONTROL_DB --local
//   pnpm -C packages/server-d1 bootstrap -- --org E2E --auth-provider better-auth --public-base-url http://localhost:8787 --owner-email owner@e2e.test   (E2E_INVITE_URL = the URL it printed)
//   pnpm -C packages/server-d1 dev     (wait for its build, then:)
//   E2E_INVITE_URL=<url> pnpm -C packages/server-d1 e2e:connector-settings
// The page must be opened at `http://localhost:8787` exactly (not 127.0.0.1): Better Auth's origin check trusts PUBLIC_BASE_URL only. Stop the dev server afterwards.
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import AxeBuilder from '@axe-core/playwright'
import { expect, test, type BrowserContext, type Page } from '@playwright/test'

const INVITE_URL = process.env.E2E_INVITE_URL
const BASE = process.env.E2E_BASE_URL ?? 'http://localhost:8787'
const PKG = fileURLToPath(new URL('..', import.meta.url))
const SHOTS = join(PKG, 'e2e-screenshots')
mkdirSync(SHOTS, { recursive: true })
const PASSWORD = 'a long enough password 123'
const CLIENT_ID = 'e2e.apps.googleusercontent.com'
const OTHER_CLIENT_ID = 'e2e2.apps.googleusercontent.com'
const SECRET = 'e2e-secret-1'
const SECOND_SECRET = 'e2e-secret-2'
const MAILBOX = 'mailbox@e2e.test'

const violations: string[] = []
let context: BrowserContext
let page: Page
test.describe.configure({ mode: 'serial' })
test.beforeAll(async ({ browser }) => {
  context = await browser.newContext()
  page = await context.newPage()
  page.on('console', (m) => /content security policy/i.test(m.text()) && violations.push(m.text()))
})
test.afterAll(async () => {
  expect(violations, 'no CSP violation in the console').toEqual([])
  await context.close()
})

const axeAndShot = async (name: string, scheme: 'light' | 'dark') => {
  await page.emulateMedia({ colorScheme: scheme })
  // A colour axe catches after a click may be hover (writing-tests §7): the pointer is parked off the controls.
  await page.mouse.move(0, 0)
  // A dialog portals outside the app's no-transition wrapper, so its buttons are mid-colour just after the scheme flips: wait for what is animating (writing-tests §7).
  await page.evaluate(() => Promise.all(document.getAnimations().map((a) => a.finished)))
  await page.screenshot({ path: join(SHOTS, `${name}--${scheme}.png`), fullPage: true })
  const results = await new AxeBuilder({ page }).analyze()
  expect(
    results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`),
    `axe ${name} ${scheme}`,
  ).toEqual([])
}
const axeBoth = async (name: string) => {
  await axeAndShot(name, 'light')
  await axeAndShot(name, 'dark')
  await page.emulateMedia({ colorScheme: 'light' })
}
const visit = async (url: string) => {
  await page.goto('about:blank')
  await page.goto(url)
}
const noScroll = async () =>
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
/** At 375 px: no horizontal scroll, and the fields are not squeezed (a scroll check alone passes a collapsed column, writing-tests §7). */
const narrow = async (name: string) => {
  await page.setViewportSize({ width: 375, height: 800 })
  await noScroll()
  const box = await clientId().boundingBox()
  expect(box?.width ?? 0, `the client ID field's width, ${name}`).toBeGreaterThan(200)
  await page.screenshot({ path: join(SHOTS, `${name}--375.png`), fullPage: true })
  await page.setViewportSize({ width: 1280, height: 720 })
}

const panel = () => page.getByRole('region', { name: 'Gmail', exact: true })
const clientId = () => panel().getByLabel('Client ID', { exact: true })
const secretField = () => panel().getByLabel('Client secret', { exact: true })
const connectButtons = () => page.getByRole('button', { name: 'Connect Gmail' })
const mailboxes = () => page.getByRole('region', { name: 'Your mailboxes' })
const dialog = () => page.getByRole('alertdialog')
const press = (name: string) => panel().getByRole('button', { name, exact: true }).click()
const SAVED = 'Saved. It takes effect within a minute.'
const openAccounts = async () => {
  await visit('/app/accounts')
  await expect(clientId()).toBeVisible({ timeout: 20_000 })
}
const expectSetUp = async () => {
  await expect(panel()).toContainText('Gmail is not set up yet.')
  await expect(secretField()).toBeVisible()
  await expect(panel().getByRole('button', { name: 'Remove Gmail' })).toHaveCount(0)
}
const expectConfigured = async (id: string) => {
  await expect(clientId()).toHaveValue(id)
  await expect(panel().getByText('set', { exact: true })).toBeVisible()
  await expect(panel().getByRole('button', { name: 'Replace secret' })).toBeVisible()
  await expect(secretField()).toHaveCount(0)
}
const noSecretInPage = async () => {
  const html = await page.content()
  const values = await page.locator('input').evaluateAll((inputs) => inputs.map((i) => (i as HTMLInputElement).value))
  for (const s of [SECRET, SECOND_SECRET]) {
    expect(html).not.toContain(s)
    expect(values.join('\n')).not.toContain(s)
  }
}

test('1. the owner claims the invitation and signs up: /app/accounts shows the set-up form with the redirect URI and no Connect Gmail', async () => {
  expect(INVITE_URL, 'E2E_INVITE_URL').toBeTruthy()
  await visit(INVITE_URL!)
  await page.getByLabel('Name').fill('Owner Person')
  await page.getByLabel('Email').fill('owner@e2e.test')
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Create account' }).click()
  await page.waitForURL((u) => u.pathname === '/app/home')
  await openAccounts()
  await expectSetUp()
  await expect(panel()).toContainText(`${BASE}/oauth/callback/google`)
  await expect(panel().getByRole('button', { name: 'Copy redirect URI' })).toBeVisible()
  await expect(secretField()).toHaveAttribute('type', 'password')
  await expect(panel().getByText('Push (optional)')).toBeVisible()
  await expect(panel().getByLabel('Pub/Sub topic')).toBeHidden()
  // The absence of Connect Gmail is read once the lists are drawn.
  await expect(mailboxes()).toContainText('No mailbox connected yet')
  await expect(connectButtons()).toHaveCount(0)
  await axeBoth('gmail-setup')
  await narrow('gmail-setup')
})

test('2. cookies are never read: a same-origin request with the session cookie and no bearer answers 401', async () => {
  expect((await context.cookies(BASE)).length, 'the signed-in browser holds cookies').toBeGreaterThan(0)
  const status = await page.evaluate(
    async () => (await fetch('/connector-settings/gmail', { credentials: 'include' })).status,
  )
  expect(status).toBe(401)
})

test('3. a value that is not a client ID is refused at its field, and a reload still shows the set-up form', async () => {
  await clientId().fill('not-a-client-id')
  await secretField().fill(SECRET)
  await press('Save')
  await expect(clientId()).toHaveAttribute('aria-invalid', 'true')
  await expect(panel()).toContainText('client_id: does not end in .apps.googleusercontent.com')
  await expect(clientId()).toHaveValue('not-a-client-id')
  await expect(secretField()).toHaveValue('')
  await axeBoth('gmail-setup-refused')
  await openAccounts()
  await expectSetUp()
})

test('4. saving configures Gmail: the secret reads "set" and is nowhere in the page, and Connect Gmail uses the saved client', async () => {
  await clientId().fill(CLIENT_ID)
  await secretField().fill(SECRET)
  await press('Save')
  await expect(panel()).toContainText(SAVED)
  await expectConfigured(CLIENT_ID)
  await noSecretInPage()
  await openAccounts()
  await expectConfigured(CLIENT_ID)
  await noSecretInPage()
  await expect(panel()).toContainText(`${BASE}/inbound/gmail`)
  await expect(connectButtons().first()).toBeVisible()
  await axeBoth('gmail-configured')
  await narrow('gmail-configured')

  await page.route('https://accounts.google.com/o/oauth2/v2/auth**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>Google stub</title><p>stub</p>',
    }),
  )
  await mailboxes().getByRole('button', { name: 'Connect Gmail' }).click()
  await page.waitForURL('https://accounts.google.com/**')
  const u = new URL(page.url())
  expect(`${u.origin}${u.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth')
  expect(u.searchParams.get('client_id')).toBe(CLIENT_ID)
  expect(u.searchParams.get('redirect_uri')).toBe(`${BASE}/oauth/callback/google`)
  expect(page.url()).not.toContain(SECRET)
  await page.unroute('https://accounts.google.com/o/oauth2/v2/auth**')
})

test('5. a connected mailbox is listed', async () => {
  execFileSync('pnpm', ['exec', 'tsx', 'e2e/seed-connection.ts', MAILBOX], {
    cwd: PKG,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  await openAccounts()
  await expect(mailboxes()).toContainText(MAILBOX)
})

test('6. changing the client asks, naming the mailbox and reconnecting: Cancel keeps the old one, confirming saves', async () => {
  const change = async () => {
    await clientId().fill(OTHER_CLIENT_ID)
    await press('Save')
    await expect(dialog()).toContainText('1 connected mailbox')
    await expect(dialog()).toContainText('Each mailbox must reconnect')
  }
  await change()
  await axeBoth('gmail-change-client-dialog')
  await dialog().getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog()).toHaveCount(0)
  await openAccounts()
  await expectConfigured(CLIENT_ID)

  await change()
  await dialog().getByRole('button', { name: 'Change client' }).click()
  await expect(panel()).toContainText(SAVED)
  await expect(dialog()).toHaveCount(0)
  await openAccounts()
  await expectConfigured(OTHER_CLIENT_ID)
})

test('7. replacing the secret only does not ask', async () => {
  await press('Replace secret')
  await secretField().fill(SECOND_SECRET)
  await press('Save')
  await expect(panel()).toContainText(SAVED)
  await expect(dialog()).toHaveCount(0)
  await expectConfigured(OTHER_CLIENT_ID)
  await noSecretInPage()
})

test('8. Remove asks, saying the mailbox resumes with the same client; confirming brings back the set-up form and keeps the mailbox', async () => {
  await press('Remove Gmail')
  await expect(dialog()).toContainText('1 connected mailbox')
  await expect(dialog()).toContainText('resume when the same Google client is set again')
  await expect(dialog()).not.toContainText(/reconnect/i)
  await axeBoth('gmail-remove-dialog')
  await dialog().getByRole('button', { name: 'Remove' }).click()
  await expect(panel()).toContainText('Removed. It takes effect within a minute.')
  await expect(dialog()).toHaveCount(0)
  await expectSetUp()
  // The page takes clicks again after a dialog whose opener is gone.
  await clientId().click()
  await expect(clientId()).toBeFocused()
  await openAccounts()
  await expectSetUp()
  await expect(mailboxes()).toContainText(MAILBOX)
  await expect(connectButtons()).toHaveCount(0)
})

test('9. the control database holds no setting, and the audit rows name three updates and one removal, never the secret', async () => {
  const query = (sql: string): Array<Record<string, unknown>> => {
    const out = execFileSync(
      'pnpm',
      ['exec', 'wrangler', 'd1', 'execute', 'CONTROL_DB', '--local', '--json', '--command', sql],
      { cwd: PKG, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
    )
    return JSON.parse(out.slice(out.indexOf('[')))[0].results
  }
  expect(query('select connector, name from connector_settings')).toEqual([])
  const audits = query("select action, detail from control_audit where target_id = 'gmail' order by at, id")
  expect(audits.map((a) => a.action)).toEqual([
    'connector_settings.updated',
    'connector_settings.updated',
    'connector_settings.updated',
    'connector_settings.deleted',
  ])
  const details = audits.map((a) => String(a.detail)).join('\n')
  for (const s of [SECRET, SECOND_SECRET]) expect(details).not.toContain(s)
})
