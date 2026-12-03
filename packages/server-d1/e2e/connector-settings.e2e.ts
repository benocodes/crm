// [[CHN749]], [[UI828]] E2E: the owner sets up and changes Gmail on /app/accounts?channel=gmail and removes it from the Channels card on /app/accounts, in a real browser over a real Better Auth owner sign-in against a local Worker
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
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test'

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
const expectInside = async (outer: Locator, part: Locator, name: string) => {
  const box = (await outer.boundingBox())!
  const b = (await part.boundingBox())!
  expect(b.x, `${name}: left edge inside the card`).toBeGreaterThanOrEqual(box.x)
  expect(b.x + b.width, `${name}: right edge inside the card`).toBeLessThanOrEqual(box.x + box.width)
  expect(b.y, `${name}: top inside the card`).toBeGreaterThanOrEqual(box.y)
  expect(b.y + b.height, `${name}: bottom inside the card`).toBeLessThanOrEqual(box.y + box.height)
}
/** At 375 px: no horizontal scroll, and the row's badge and actions sit inside the card's box (a scroll check alone passes clipped content). */
const narrowCard = async (name: string) => {
  await page.setViewportSize({ width: 375, height: 800 })
  await noScroll()
  const row = channelRows().getByRole('listitem')
  const parts = [
    row.getByText('Set up', { exact: true }),
    row.getByRole('link', { name: 'Edit: Gmail' }),
    row.getByRole('button', { name: 'Remove: Gmail' }),
  ]
  for (const part of parts) await expectInside(card(), part, name)
  await page.screenshot({ path: join(SHOTS, `${name}--375.png`), fullPage: true })
  await page.setViewportSize({ width: 1280, height: 720 })
}
/** At 375 px: no horizontal scroll, and the fields are not squeezed (a scroll check alone passes a collapsed column, writing-tests §7). */
const narrow = async (name: string) => {
  await page.setViewportSize({ width: 375, height: 800 })
  await noScroll()
  const box = await clientId().boundingBox()
  expect(box?.width ?? 0, `the client ID field's width, ${name}`).toBeGreaterThan(200)
  await page.screenshot({ path: join(SHOTS, `${name}--375.png`), fullPage: true })
  await page.setViewportSize({ width: 1280, height: 720 })
}

/** The setup view: the page titled Gmail. */
const panel = () => page.getByRole('region', { name: 'Gmail', exact: true })
const card = () => page.getByRole('region', { name: 'Channels', exact: true })
const channelRows = () => card().getByRole('list', { name: 'Channels', exact: true })
const clientId = () => panel().getByLabel('Client ID', { exact: true })
const secretField = () => panel().getByLabel('Client secret', { exact: true })
const connectButtons = () => page.getByRole('button', { name: 'Connect Gmail' })
const accounts = () => page.getByRole('region', { name: 'Your accounts', exact: true })
const accountsConnect = () => accounts().getByRole('button', { name: 'Connect Gmail' })
const accountsSentence = () => accounts().getByText(SENTENCE, { exact: true })
const SENTENCE = 'Set up a channel above to connect an account.'
/** [[UI830]]: Connect Gmail once on the page, in Your accounts (none in the header), and no sentence. */
const expectConnectInAccounts = async () => {
  await expect(accountsConnect()).toBeVisible()
  await expect(connectButtons()).toHaveCount(1)
  await expect(accounts().getByText(SENTENCE)).toHaveCount(0)
}
/** [[UI830]]: the sentence in Your accounts in place of the button. */
const expectSentenceInAccounts = async () => {
  await expect(accountsSentence()).toBeVisible()
  await expect(connectButtons()).toHaveCount(0)
}
/** At 375 px: no horizontal scroll, and the card's button or sentence sits inside the card's box. */
const narrowAccounts = async (name: string, part: Locator) => {
  await page.setViewportSize({ width: 375, height: 800 })
  await noScroll()
  await expectInside(accounts(), part, name)
  await page.screenshot({ path: join(SHOTS, `${name}--375.png`), fullPage: true })
  await page.setViewportSize({ width: 1280, height: 720 })
}
const dialog = () => page.getByRole('alertdialog')
const press = (name: string) => panel().getByRole('button', { name, exact: true }).click()
const SAVED = 'Saved. It takes effect within a minute.'
const openAccounts = async () => {
  await visit('/app/accounts')
  await expect(card()).toBeVisible({ timeout: 20_000 })
  await expect(card()).not.toContainText('Loading channels…')
}
const openGmail = async () => {
  await visit('/app/accounts?channel=gmail')
  await expect(clientId()).toBeVisible({ timeout: 20_000 })
}
const backToAccounts = async () => {
  await panel().getByRole('link', { name: 'Back to Connected accounts' }).click()
  await page.waitForURL((u) => u.pathname === '/app/accounts' && u.search === '')
  await expect(card()).not.toContainText('Loading channels…')
}
const expectNoChannel = async () => {
  await expect(card()).toContainText('No channel set up yet.')
  await expect(channelRows()).toHaveCount(0)
  await expect(card().getByRole('button', { name: 'Add', exact: true })).toBeVisible()
}
const expectChannelRow = async () => {
  const row = channelRows().getByRole('listitem')
  await expect(row).toHaveCount(1)
  await expect(row.getByText('Gmail', { exact: true })).toBeVisible()
  await expect(row.getByText('Set up', { exact: true })).toBeVisible()
  await expect(row.getByRole('link', { name: 'Edit: Gmail' })).toHaveAttribute('href', '/app/accounts?channel=gmail')
  await expect(row.getByRole('button', { name: 'Remove: Gmail' })).toBeVisible()
  await expect(card().getByRole('button', { name: 'Add', exact: true })).toHaveCount(0)
}
const expectSetUp = async () => {
  await expect(panel()).toContainText('Gmail is not set up yet.')
  await expect(secretField()).toBeVisible()
  await expect(panel().getByRole('button', { name: /Remove/ })).toHaveCount(0)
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

test('1. the owner claims the invitation and signs up: the Channels card has no channel, and Add, then Set up, opens the set-up form with the redirect URI', async () => {
  expect(INVITE_URL, 'E2E_INVITE_URL').toBeTruthy()
  await visit(INVITE_URL!)
  await page.getByLabel('Name').fill('Owner Person')
  await page.getByLabel('Email').fill('owner@e2e.test')
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Create account' }).click()
  await page.waitForURL((u) => u.pathname === '/app/home')
  await openAccounts()
  await expectNoChannel()
  // The absence of Connect Gmail is read once the lists are drawn.
  await expect(accounts()).toContainText('No account connected yet')
  await expectSentenceInAccounts()
  await axeBoth('channels-empty')
  await card().getByRole('button', { name: 'Add', exact: true }).click()
  const setUp = card().getByRole('link', { name: 'Set up: Gmail' })
  await expect(setUp).toHaveAttribute('href', '/app/accounts?channel=gmail')
  await axeBoth('channels-add')
  await setUp.click()
  await page.waitForURL((u) => u.pathname === '/app/accounts' && u.search === '?channel=gmail')
  await expect(clientId()).toBeVisible({ timeout: 20_000 })
  await expectSetUp()
  await expect(panel()).toContainText(`${BASE}/oauth/callback/google`)
  await expect(panel().getByRole('button', { name: 'Copy redirect URI' })).toBeVisible()
  await expect(secretField()).toHaveAttribute('type', 'password')
  await expect(panel().getByText('Push (optional)')).toBeVisible()
  await expect(panel().getByLabel('Pub/Sub topic')).toBeHidden()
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
  await openGmail()
  await expectSetUp()
})

test('4. saving configures Gmail: the secret reads "set" and is nowhere in the page, the card shows its row, and Connect Gmail uses the saved client', async () => {
  await clientId().fill(CLIENT_ID)
  await secretField().fill(SECRET)
  await press('Save')
  await expect(panel()).toContainText(SAVED)
  await expectConfigured(CLIENT_ID)
  await noSecretInPage()
  await openGmail()
  await expectConfigured(CLIENT_ID)
  await noSecretInPage()
  await expect(panel()).toContainText(`${BASE}/inbound/gmail`)
  await axeBoth('gmail-configured')
  await narrow('gmail-configured')
  await backToAccounts()
  await expectChannelRow()
  await expectConnectInAccounts()
  await axeBoth('channels-configured')
  await narrowCard('channels-configured')
  await narrowAccounts('accounts-connect-button', accountsConnect())

  await page.route('https://accounts.google.com/o/oauth2/v2/auth**', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>Google stub</title><p>stub</p>',
    }),
  )
  await accountsConnect().click()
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
  await expect(accounts()).toContainText(MAILBOX)
  await expectConnectInAccounts()
})

test('6. Edit opens the configured form, and changing the client asks, naming the mailbox and reconnecting: Cancel keeps the old one, confirming saves', async () => {
  await card().getByRole('link', { name: 'Edit: Gmail' }).click()
  await page.waitForURL((u) => u.search === '?channel=gmail')
  await expectConfigured(CLIENT_ID)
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
  await openGmail()
  await expectConfigured(CLIENT_ID)

  await change()
  await dialog().getByRole('button', { name: 'Change client' }).click()
  await expect(panel()).toContainText(SAVED)
  await expect(dialog()).toHaveCount(0)
  await openGmail()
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

test('8. Remove on the row asks, saying the mailbox resumes with the same client; confirming leaves no row, Add offers Gmail, and the mailbox stays', async () => {
  await openAccounts()
  await expectChannelRow()
  await card().getByRole('button', { name: 'Remove: Gmail' }).click()
  await expect(dialog()).toContainText('1 connected mailbox')
  await expect(dialog()).toContainText('resume when the same Google client is set again')
  await expect(dialog()).not.toContainText(/reconnect/i)
  await axeBoth('gmail-remove-dialog')
  await dialog().getByRole('button', { name: 'Remove', exact: true }).click()
  await expect(card()).toContainText('Removed. It takes effect within a minute.')
  await expect(dialog()).toHaveCount(0)
  await expectNoChannel()
  await expectSentenceInAccounts()
  await narrowAccounts('accounts-sentence', accountsSentence())
  // The page takes clicks again after a dialog whose opener is gone.
  await card().getByRole('button', { name: 'Add', exact: true }).click()
  await expect(card().getByRole('link', { name: 'Set up: Gmail' })).toBeVisible()
  await axeBoth('channels-removed')
  await openAccounts()
  await expectNoChannel()
  await expect(accounts()).toContainText(MAILBOX)
  await expectSentenceInAccounts()
  await openGmail()
  await expectSetUp()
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
