// [[UI246]] PLAN, E2E: the three auth pages in a real browser against a local Worker on `better-auth`, worktree-local D1s (CRM and control from the real wrangler.jsonc).
// Prerequisite: fresh local state, both databases migrated, `.dev.vars` with AUTH_PROVIDER=better-auth, AUTH_SECRET (32+ characters) and PUBLIC_BASE_URL=http://localhost:8787,
// [[CORE294]] adds the Google leg (steps 2b, 5b, 5c): the same `.dev.vars` also carries DUMMY `AUTH_GOOGLE_CLIENT_ID` and `AUTH_GOOGLE_CLIENT_SECRET` (any non-empty strings, this Worker only; no request reaches Google: a Playwright route
// answers `accounts.google.com` locally, and the callback is proven in workerd, not here). Every other step runs unchanged with Google configured.
// [[UI255]] adds step 9: the same `.dev.vars` also carries `AUTH_TRUSTED_ORIGINS=http://localhost:8788`.
// `bootstrap --org E2E --auth-provider better-auth --public-base-url http://localhost:8787 --owner-email owner@e2e.test` (E2E_INVITE_URL = the URL it printed), `pnpm dev` running.
import { execFileSync } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import AxeBuilder from '@axe-core/playwright'
import { expect, test, type BrowserContext, type Locator, type Page } from '@playwright/test'

const INVITE_URL = process.env.E2E_INVITE_URL
const PKG = fileURLToPath(new URL('..', import.meta.url))
const SHOTS = join(PKG, 'e2e-screenshots')
mkdirSync(SHOTS, { recursive: true })
const PASSWORD = 'a long enough password 123'
const REDIRECT_URI = 'http://localhost:8787/auth/callback/google'
const EXACT_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; form-action 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"

const controlRows = (sql: string): Array<Record<string, unknown>> => {
  const out = execFileSync(
    'pnpm',
    ['exec', 'wrangler', 'd1', 'execute', 'CONTROL_DB', '--local', '--json', '--command', sql],
    { cwd: PKG, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] },
  )
  const parsed = JSON.parse(out.slice(out.indexOf('['))) as Array<{ results: Array<Record<string, unknown>> }>
  return parsed[0]!.results
}

// One browser context for the whole run: the session cookie made by the sign-up in step 3 is what steps 4 to 6 use (Playwright's per-test `page` would start each step signed out).
const violations: string[] = []
let context: BrowserContext
let page: Page
test.beforeAll(async ({ browser }) => {
  context = await browser.newContext()
  page = await context.newPage()
  page.on('console', (m) => /content security policy/i.test(m.text()) && violations.push(m.text()))
})
test.afterAll(async () => {
  expect(violations, 'no CSP violation in the console').toEqual([])
  await context.close()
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

test.describe.configure({ mode: 'serial' })

/** `e2e/seed-connection.ts` for mailbox@e2e.test, which prints the connection's id last. */
const seedConnection = (...flags: string[]): string =>
  execFileSync('pnpm', ['exec', 'tsx', 'e2e/seed-connection.ts', 'mailbox@e2e.test', ...flags], {
    cwd: PKG,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  })
    .trim()
    .split('\n')
    .pop()!

/** At 375 px nothing of the group leaves the viewport and the page does not scroll sideways; then back to the desktop size. */
const calendarFitsPhone = async (group: Locator, state: string) => {
  await page.setViewportSize({ width: 375, height: 800 })
  await expect(group).toBeVisible()
  expect(
    await group.evaluate((el) =>
      [el, ...el.querySelectorAll('*')]
        .map((node) => node.getBoundingClientRect())
        .filter((box) => box.width > 0 && (box.left < 0 || box.right > window.innerWidth))
        .map((box) => `${box.left}..${box.right}`),
    ),
    `the Calendar group fits 375 px: ${state}`,
  ).toEqual([])
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await page.screenshot({ path: join(SHOTS, `app-accounts-calendar-${state}--375.png`), fullPage: true })
  await page.setViewportSize({ width: 1280, height: 720 })
}

/** A fresh page load of `url`: a navigation that only changes the fragment of the current page would not reload it (a link opened from an email is always a new load). */
const visit = async (url: string) => {
  await page.goto('about:blank')
  await page.goto(url)
}

test('1. /invite with no fragment: an explanation and no form', async () => {
  await visit('/app/invite')
  await expect(page.getByText(/needs the invitation link/)).toBeVisible()
  await expect(page.getByLabel('Email')).toHaveCount(0)
  await axeBoth(page, 'invite-no-token')
})

test('2. the owner URL: the fragment leaves the address; another email is refused in a focused alert; nothing is written', async () => {
  expect(INVITE_URL, 'E2E_INVITE_URL: the URL bootstrap printed').toBeTruthy()
  await visit(INVITE_URL!)
  await expect(page.getByLabel('Email')).toBeVisible()
  const url = new URL(page.url())
  expect(url.pathname).toBe('/app/invite')
  expect(url.hash).toBe('')
  await page.getByLabel('Name').fill('Other Person')
  await page.getByLabel('Email').fill('other@e2e.test')
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Create account' }).click()
  const alert = page.getByRole('alert')
  await expect(alert).toContainText('This invitation cannot be used')
  await expect(alert).toBeFocused()
  await axeBoth(page, 'invite-form-error')
  expect(controlRows('select count(*) as n from auth_users')[0]!.n).toBe(0)
})

/** Answers the navigation to Google locally and returns the URLs it was asked for. */
const fakeGoogleDoor = async () => {
  const seen: string[] = []
  await page.route('https://accounts.google.com/**', (route) => {
    seen.push(route.request().url())
    return route.fulfill({
      status: 200,
      contentType: 'text/html',
      body: '<!doctype html><title>fake google</title><h1>fake google</h1>',
    })
  })
  return seen
}
const expectGoogleDoor = (seen: string[], token?: string) => {
  expect(seen).toHaveLength(1)
  const u = new URL(seen[0]!)
  expect(`${u.origin}${u.pathname}`).toBe('https://accounts.google.com/o/oauth2/v2/auth')
  expect(u.searchParams.get('redirect_uri')).toBe(REDIRECT_URI)
  expect(u.searchParams.get('scope')).toBe('openid email profile')
  if (token) expect(seen[0]).not.toContain(token)
}

test('2b. [CORE294] the invitation link shows the Google button; clicking it goes to Google with the D7 redirect URI and scope, and the token is in no part of the URL', async () => {
  await visit(INVITE_URL!)
  const button = page.getByRole('button', { name: 'Continue with Google' })
  await expect(button).toBeVisible()
  await axeBoth(page, 'invite-google')
  const seen = await fakeGoogleDoor()
  const token = new URLSearchParams(new URL(INVITE_URL!).hash.replace(/^#/, '')).get('token')!
  await button.click()
  await page.waitForURL('https://accounts.google.com/**')
  expectGoogleDoor(seen, token)
  await page.unroute('https://accounts.google.com/**')
  expect(controlRows('select count(*) as n from auth_users')[0]!.n).toBe(0)
})

test('3. the invited address signs up (case-insensitive) and lands on the signed-in view', async () => {
  await visit(INVITE_URL!)
  await page.getByLabel('Name').fill('Owner Person')
  await page.getByLabel('Email').fill('Owner@E2E.test')
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Create account' }).click()
  // A finished sign-up lands on /app/home (UI461 D3), where the person is signed in; /sign-in then shows the signed-in view.
  await page.waitForURL((u) => u.pathname === '/app/home')
  await visit('/app/sign-in')
  await expect(page.getByText('Signed in as owner@e2e.test')).toBeVisible()
  await axeBoth(page, 'sign-in-signed-in')
})

test('4. the browser session mints a token the API accepts: the owner, role owner', async () => {
  await visit('/app/sign-in')
  await expect(page.getByText('Signed in as owner@e2e.test')).toBeVisible()
  const me = await page.evaluate(async () => {
    const t = (await (await fetch('/auth/token')).json()) as { token: string }
    const res = await fetch('/meta/v1/me', { headers: { authorization: `Bearer ${t.token}` } })
    return { jwt: t.token.split('.').length, status: res.status, body: await res.json() }
  })
  expect(me.jwt).toBe(3)
  expect(me.status).toBe(200)
  expect(JSON.stringify(me.body)).toContain('owner@e2e.test')
  expect(JSON.stringify(me.body)).toMatch(/"role":"owner"/)
})

test('5. sign out returns to the form and the session is gone', async () => {
  await visit('/app/sign-in')
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page.getByLabel('Email')).toBeVisible()
  expect(await page.evaluate(async () => (await fetch('/auth/get-session')).json())).toBeNull()
  await axeBoth(page, 'sign-in-form')
})

test('5b. [CORE294] /sign-in shows the Google button; clicking it goes to Google with the D7 redirect URI and scope', async () => {
  await visit('/app/sign-in')
  const button = page.getByRole('button', { name: 'Continue with Google' })
  await expect(button).toBeVisible()
  await axeBoth(page, 'sign-in-google')
  const seen = await fakeGoogleDoor()
  await button.click()
  await page.waitForURL('https://accounts.google.com/**')
  expectGoogleDoor(seen)
  await page.unroute('https://accounts.google.com/**')
})

test('5c. [CORE294] a failed callback: invitation_required shows the refusal message; any other error one generic message, with nothing of the code or description on the page', async () => {
  await visit('/app/sign-in?error=invitation_required')
  await expect(page.getByRole('alert')).toContainText('This invitation cannot be used')
  await expect(page.getByRole('alert')).toBeFocused()
  await axeBoth(page, 'sign-in-google-refused')
  await visit('/app/sign-in?error=x&error_description=' + encodeURIComponent('<b>pwned</b>'))
  await expect(page.getByRole('alert')).toContainText('Google sign-in did not complete')
  await expect(page.getByRole('alert')).toBeFocused()
  const body = await page.locator('body').innerText()
  expect(body).not.toContain('pwned')
  expect(await page.locator('b').count()).toBe(0)
  expect(body).not.toMatch(/\bx\b/)
  await axeBoth(page, 'sign-in-google-failed')
})

test('6. a wrong password is the one message; the right one signs in', async () => {
  await visit('/app/sign-in')
  const attempt = async (password: string) => {
    await page.getByLabel('Email').fill('owner@e2e.test')
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: 'Sign in' }).click()
  }
  await attempt('not the right password')
  const alert = page.getByRole('alert')
  await expect(alert).toBeVisible()
  let text = await alert.textContent()
  if (/Too many attempts/.test(text ?? '')) {
    // Better Auth's 10 s sign-in window: wait it out and say so (RESULT.md reports the 429).
    console.log('NOTE: a 429 appeared on the wrong-password attempt; waited 11 s')
    await page.waitForTimeout(11_000)
    await attempt('not the right password')
    text = await page.getByRole('alert').textContent()
  }
  expect(text).toBe('The email or password is wrong.')
  await expect(page.getByRole('alert')).toBeFocused()
  await attempt(PASSWORD)
  if (
    await page
      .getByText(/Too many attempts/)
      .isVisible()
      .catch(() => false)
  ) {
    console.log('NOTE: a 429 appeared on the right-password attempt; waited 11 s')
    await page.waitForTimeout(11_000)
    await attempt(PASSWORD)
  }
  // With no return_to a finished sign-in continues to /app/home (UI461 D3); /sign-in then shows the signed-in view.
  await page.waitForURL((u) => u.pathname === '/app/home')
  await visit('/app/sign-in')
  await expect(page.getByText('Signed in as owner@e2e.test')).toBeVisible()
})

test('7. /reset-password: no fragment explains; a bogus token with matching passwords is the invalid-link message', async () => {
  await visit('/app/reset-password')
  await expect(page.getByText(/needs the reset link/)).toBeVisible()
  await expect(page.getByLabel('New password', { exact: true })).toHaveCount(0)
  await visit('/app/reset-password#token=bogus')
  expect(new URL(page.url()).hash).toBe('')
  await page.getByLabel('New password', { exact: true }).fill(PASSWORD)
  await page.getByLabel('Confirm new password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Set new password' }).click()
  await expect(page.getByRole('alert')).toContainText('invalid, expired or already used')
  await axeBoth(page, 'reset-form-error')
})

test('8. every page and the bundle carry the exact headers', async ({ request }) => {
  for (const path of ['/app/sign-in', '/app/invite', '/app/reset-password', '/assets/ui/app.js', '/assets/ui/ui.css']) {
    const res = await request.get(path)
    expect(res.status(), path).toBe(200)
    const h = res.headers()
    expect(h['content-security-policy'], path).toBe(EXACT_CSP)
    expect(h['x-content-type-options'], path).toBe('nosniff')
    expect(h['referrer-policy'], path).toBe('strict-origin-when-cross-origin')
    if (path === '/assets/ui/app.js' || path === '/assets/ui/ui.css') continue
    expect(h['cache-control'], path).toBe('no-store')
  }
  expect((await request.get('/app/sign-in/', { maxRedirects: 0 })).status()).toBe(404)
  // [[UI504]] D6: the old file paths are gone (the router's 404 for /ui/*, the static 404 for /app/*).
  for (const path of ['/ui/app.js', '/ui/ui.css', '/app/app.js', '/app/app.css', '/app/index.html'])
    expect((await request.get(path, { maxRedirects: 0 })).status(), path).toBe(404)
})

// [[UI255]] D3, D7, D8: a trusted app origin. The Worker's `.dev.vars` also carries `AUTH_TRUSTED_ORIGINS=http://localhost:8788` (inert for every step above). The "app" is a stub page a throwaway node listener serves on
// `http://localhost:8788/` (Playwright's `page.route` cannot: Chrome's Local Network Access check refuses a loopback fetch from a fulfilled page): it reads the session from `/auth/get-session` and signs out through `POST /auth/sign-out`, both credentialed and cross-origin. localhost ports are same-site, so the
// host-only cookie of `localhost:8787` is sent with `credentials: 'include'`.
const APP = 'http://localhost:8788/'
const STUB = `<!doctype html><meta charset="utf-8"><title>stub app</title><p id="who">loading</p><button id="out">Sign out</button>
<script>
const api = 'http://localhost:8787'
const who = document.getElementById('who')
const show = async () => {
  try {
    const r = await fetch(api + '/auth/get-session', { credentials: 'include' })
    const s = await r.json()
    who.textContent = s && s.user ? s.user.email : 'signed out'
  } catch (e) { who.textContent = 'error: ' + e }
}
document.getElementById('out').onclick = async () => {
  const r = await fetch(api + '/auth/sign-out', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json' }, body: '{}' })
  who.textContent = r.ok ? 'sign-out ok' : 'sign-out failed ' + r.status
  if (r.ok) await show()
}
show()
</script>`

test('9. [UI255] a trusted app origin: credentialed CORS on /auth, sign-in returns to it, sign-out works; an untrusted return_to stays on /sign-in', async () => {
  // A real listener, not `page.route`: Chrome's Local Network Access check refuses a loopback fetch from a page that Playwright fulfilled (its address space is not loopback): "Permission was denied for this request to access the `loopback` address space".
  const stub = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(STUB)
  })
  await new Promise<void>((resolve) => stub.listen(8788, 'localhost', resolve))
  try {
    await context.clearCookies()
    await visit(APP)
    await expect(page.locator('#who')).toHaveText('signed out')

    const signInAs = async (target: string) => {
      await visit(`/app/sign-in?return_to=${encodeURIComponent(target)}`)
      await page.getByLabel('Email').fill('owner@e2e.test')
      await page.getByLabel('Password').fill(PASSWORD)
      await page.getByRole('button', { name: 'Sign in' }).click()
    }
    await signInAs(APP)
    if (
      await page
        .getByText(/Too many attempts/)
        .isVisible()
        .catch(() => false)
    ) {
      console.log('NOTE: a 429 appeared on the app sign-in; waited 11 s')
      await page.waitForTimeout(11_000)
      await page.getByRole('button', { name: 'Sign in' }).click()
    }
    await page.waitForURL(APP)
    await expect(page.locator('#who')).toHaveText('owner@e2e.test')

    await page.locator('#out').click()
    await expect(page.locator('#who')).toHaveText('signed out')

    // An origin that is not trusted: Better Auth refuses the callbackURL, the page shows its ordinary error, stays on /sign-in, and no session exists.
    await context.clearCookies()
    await page.waitForTimeout(11_000) // Better Auth's 10 s sign-in window
    await signInAs('http://localhost:9999/')
    await expect(page.getByRole('alert')).toBeVisible()
    expect(new URL(page.url()).pathname).toBe('/app/sign-in')
    const session = await page.evaluate(async () => (await fetch('/auth/get-session')).json())
    expect(session).toBeNull()
  } finally {
    stub.close()
  }
})

// [[UI460]] E2E (legs added after step 9, on the same fresh state, after the owner has signed up in step 3): the workspace app. Step 9 ends signed out. The app is served under APP_CSP (style-src with 'unsafe-inline', every
// other directive the auth pages'), so the exact-policy checks of steps 8 and 9 are untouched: the pages keep PAGE_CSP.
const APP_CSP_EXACT =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self'; form-action 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'"

test('10. [UI460] signed out: / redirects to /app/home, the sign-in card has no sidebar and Sign in goes to /sign-in?return_to=/app/home; /app/home/ is 404, /home and /connect are 404, /assets/app/app.js is 200 and /app/app.js is 404', async ({
  request,
}) => {
  await context.clearCookies()
  const root = await request.get('/', { maxRedirects: 0 })
  expect(root.status()).toBe(302)
  expect(root.headers().location).toBe('/app/home')
  expect(root.headers()['content-security-policy']).toBe(APP_CSP_EXACT)
  await visit('/')
  expect(new URL(page.url()).pathname).toBe('/app/home')
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in to Vibase' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
  await expect(page.getByRole('navigation')).toHaveCount(0)
  expect(page.url()).toMatch(/\/app\/home$/) // nothing navigated on load
  await axeBoth(page, 'app-signed-out')
  const asset = await request.get('/assets/app/app.js')
  expect(asset.status()).toBe(200)
  expect(asset.headers()['content-security-policy']).toBe(APP_CSP_EXACT)
  expect((await request.get('/app/app.js')).status()).toBe(404)
  expect((await request.get('/app/home/')).status()).toBe(404)
  // [[UI507]] D2, D6: /app and /app/ redirect to Home; the old app paths and /connect are gone.
  for (const path of ['/app', '/app/']) {
    const r = await request.get(path, { maxRedirects: 0 })
    expect(r.status(), path).toBe(302)
    expect(r.headers().location, path).toBe('/app/home')
  }
  for (const path of ['/home', '/accounts', '/agents', '/connect', '/connect?x=1', '/connect/x'])
    expect((await request.get(path, { maxRedirects: 0 })).status(), path).toBe(404)
  // Sign in from a page URL that carries a query: only the path comes back as return_to.
  await visit('/app/home?utm=x')
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.waitForURL('**/sign-in?**')
  expect(new URL(page.url()).searchParams.get('return_to')).toBe('/app/home')
  // UI461 D3: the allow-list names the app pages, so a finished sign-in returns to /app/home.
  await page.waitForTimeout(11_000) // Better Auth's 10 s sign-in window
  await page.getByLabel('Email').fill('owner@e2e.test')
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.waitForURL((u) => u.pathname === '/app/home')
})

test('11. [UI460] signed in: the shell with Home current, Welcome to your CRM and Who you are, the title, the headers, no CSP violation, axe clean in both themes, every entry inside the viewport at 375 px', async ({
  request,
}) => {
  await visit('/app/home')
  const nav = page.getByRole('navigation', { name: 'Workspace' })
  await expect(nav.getByRole('link', { name: 'Home' })).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Welcome to your CRM')
  const who = page.getByRole('region', { name: 'Who you are' })
  await expect(who).toContainText('owner@e2e.test')
  await expect(who).toContainText('owner')
  await expect(who).toContainText('E2E')
  await expect(page).toHaveTitle('Home · Vibase')
  const res = await page.request.get('/app/home')
  const h = res.headers()
  expect(h['content-security-policy']).toBe(APP_CSP_EXACT)
  expect(h['x-content-type-options']).toBe('nosniff')
  expect(h['referrer-policy']).toBe('strict-origin-when-cross-origin')
  expect(h['cache-control']).toBe('no-store')
  await axeBoth(page, 'app-home')
  await page.setViewportSize({ width: 375, height: 800 })
  await visit('/app/home')
  await expect(nav.getByRole('link', { name: 'Home' })).toBeVisible()
  const links = await nav
    .getByRole('link')
    .evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top)))
  // [[UI459]] D1: with a third entry (Agents) the row of links wraps below `md` (UI443 D8 lets it), so the check is that every entry stays inside the viewport and is not covered, not that they share one line.
  expect(links.length, 'Home, Connected accounts, Agents and Erasures').toBe(4)
  expect(
    await nav
      .getByRole('link')
      .evaluateAll((els) =>
        els.every((e) => e.getBoundingClientRect().left >= 0 && e.getBoundingClientRect().right <= window.innerWidth),
      ),
    'every entry is inside the viewport',
  ).toBe(true)
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    'no horizontal scroll',
  ).toBe(true)
  await axeBoth(page, 'app-home-375')
  await page.setViewportSize({ width: 1280, height: 720 })
  void request
})

test('11b. [UI461] Home on the fresh instance: Get started above Who you are, Connect an agent with the login command, the MCP URL and the API-key line; Check again keeps the prompt and sends only GETs; axe clean in both themes, no horizontal scroll at 375 px', async () => {
  await visit('/app/home')
  const started = page.getByRole('region', { name: 'Get started' })
  await expect(started).toBeVisible()
  const who = page.getByRole('region', { name: 'Who you are' })
  const [a, b] = [await started.boundingBox(), await who.boundingBox()]
  expect(a!.y, 'Get started is above Who you are').toBeLessThan(b!.y)
  const prompt = page.getByRole('region', { name: 'Connect an agent' })
  await expect(prompt).toContainText('vibase login --server http://localhost:8787')
  const blocks = await prompt.locator('pre code').allTextContents()
  // discovery advertises mcp only when the adapter does: if it does, the URL is the Worker's /mcp.
  if (blocks.some((t) => t.includes('/mcp'))) expect(blocks).toContain('http://localhost:8787/mcp')
  expect(blocks.some((t) => t.includes('vibase login --api-key'))).toBe(true)
  await axeBoth(page, 'app-home-first-steps')
  const methods: string[] = []
  const onRequest = (r: { method(): string }) => methods.push(r.method())
  page.on('request', onRequest)
  await prompt.getByRole('button', { name: 'Check again' }).click()
  await page.waitForResponse((r) => r.url().includes('/meta/v1/agents'))
  page.off('request', onRequest)
  await expect(prompt).toBeVisible()
  expect(methods.length).toBeGreaterThan(0)
  expect(
    methods.every((m) => m === 'GET'),
    `only GET requests: ${methods.join(',')}`,
  ).toBe(true)
  await page.setViewportSize({ width: 375, height: 800 })
  await visit('/app/home')
  await expect(prompt).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await axeBoth(page, 'app-home-first-steps-375')
  await page.setViewportSize({ width: 1280, height: 720 })
})

test('11c. [UI467] Connected accounts: the sidebar row opens /app/accounts with it current and the title; an empty Your accounts and, with no Gmail configured, the sentence pointing at the Channels card in place of Connect Gmail; the connect return is shown once and removed from the URL; axe clean in both themes, no horizontal scroll at 375 px', async () => {
  await visit('/app/home')
  const nav = page.getByRole('navigation', { name: 'Workspace' })
  await nav.getByRole('link', { name: 'Connected accounts' }).click()
  await page.waitForURL((u) => u.pathname === '/app/accounts')
  await expect(nav.getByRole('link', { name: 'Connected accounts' })).toHaveAttribute('aria-current', 'page')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Connected accounts')
  await expect(page).toHaveTitle('Connected accounts · Vibase')
  const yours = page.getByRole('region', { name: 'Your accounts' })
  await expect(yours).toContainText('No account connected yet')
  await expect(page.getByRole('region', { name: "Other members' accounts" })).toHaveCount(0)
  // The script's Worker has no Gmail connect configuration: the owner is offered no Connect Gmail ([[CHN749]] P6), anywhere on the page.
  await expect(yours).toContainText('Set up a channel above to connect an account.')
  await expect(page.getByRole('button', { name: 'Connect Gmail' })).toHaveCount(0)
  await axeBoth(page, 'app-accounts-empty')
  // The callback's return: the error is shown with its code, removed from the URL (other parameters kept), and gone after a reload.
  await visit('/app/accounts?error=consent_denied&x=1')
  // This Worker has no instance keys, so the Channels card has an alert of its own: the return's alert is picked by its code.
  const returned = page.getByRole('alert').filter({ hasText: 'consent_denied' })
  await expect(returned).toContainText('The connection was cancelled at Google. Nothing was connected.')
  await expect(page).toHaveURL((u) => u.pathname === '/app/accounts' && u.search === '?x=1')
  await axeBoth(page, 'app-accounts-return-error')
  await page.reload()
  await expect(yours).toContainText('No account connected yet')
  await expect(returned).toHaveCount(0)
  await visit('/app/accounts?connection_id=0190b2c4-0000-7000-8000-000000000001')
  await expect(page.getByRole('status')).toContainText('Mailbox connected.')
  await expect(page).toHaveURL((u) => u.pathname === '/app/accounts' && u.search === '')
  await page.setViewportSize({ width: 375, height: 800 })
  await visit('/app/accounts')
  await expect(yours).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await axeBoth(page, 'app-accounts-375')
  await page.setViewportSize({ width: 1280, height: 720 })
})

test('11d. [UI468] a mailbox: Settings, Sync now and Disconnect in its row menu (#916); Sync now says this instance cannot sync; the settings view edits and saves; Disconnect is confirmed and returns to the list; axe clean in both themes on the list, the form and the open dialog', async () => {
  // The REAL connect program, in-process against the script's own local D1 (e2e/seed-connection.ts): an active connection owned by the owner, mailbox@e2e.test, labels INBOX and Label_1.
  const id = seedConnection()
  await visit('/app/accounts')
  const yours = page.getByRole('region', { name: 'Your accounts' })
  const row = yours.getByRole('listitem').filter({ hasText: 'mailbox@e2e.test' })
  await expect(row).toContainText('Connected')
  // #916: the row's actions are in its menu.
  const actions = row.getByRole('button', { name: 'Actions: mailbox@e2e.test' })
  await actions.click()
  const menu = page.getByRole('menu', { name: 'Actions: mailbox@e2e.test' })
  await expect(menu.getByRole('menuitem', { name: 'Settings' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'Sync now' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'Disconnect' })).toBeVisible()
  await axeBoth(page, 'app-accounts-list-menu')
  await page.keyboard.press('Escape')
  await expect(menu).toHaveCount(0)
  await expect(actions).toBeFocused()
  await axeBoth(page, 'app-accounts-list')
  // This Worker has no GOOGLE_CLIENT_ID: connections.sync answers 501, shown on that row.
  await actions.click()
  await menu.getByRole('menuitem', { name: 'Sync now' }).click()
  await expect(row.getByRole('status')).toContainText('Gmail is not set up on this instance')
  await axeBoth(page, 'app-accounts-sync-501')
  // Settings: the owner's form.
  await actions.click()
  await menu.getByRole('menuitem', { name: 'Settings' }).click()
  await page.waitForURL((u) => u.pathname === '/app/accounts' && u.search === `?connection=${id}`)
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('mailbox@e2e.test')
  await expect(page).toHaveTitle('mailbox@e2e.test · Connected accounts · Vibase')
  await expect(page.getByRole('switch', { name: 'Inbox' })).toBeChecked()
  await expect(page.getByRole('switch', { name: 'Sent' })).not.toBeChecked()
  await expect(page.getByRole('list', { name: 'Other labels' })).toContainText('Label_1')
  const save = page.getByRole('button', { name: 'Save' })
  await expect(save).toBeDisabled()
  await axeBoth(page, 'app-accounts-settings')
  await page.setViewportSize({ width: 375, height: 800 })
  await visit(`/app/accounts?connection=${id}`)
  await expect(save).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await axeBoth(page, 'app-accounts-settings-375')
  await page.setViewportSize({ width: 1280, height: 720 })
  // Edit and save: the blocked sender is stored lowercase and the form shows what was stored.
  await page.getByLabel('Blocked addresses and domains').fill('Spam@Example.com')
  await page.getByRole('button', { name: 'Add blocked sender' }).click()
  await page.getByRole('radio', { name: 'Nobody' }).check()
  await expect(save).toBeEnabled()
  await save.click()
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible()
  await expect(page.getByRole('list', { name: 'Blocked addresses and domains' })).toContainText('spam@example.com')
  await expect(save).toBeDisabled()
  await axeBoth(page, 'app-accounts-settings-saved')
  await page.reload()
  await expect(page.getByRole('list', { name: 'Blocked addresses and domains' })).toContainText('spam@example.com')
  await expect(page.getByRole('radio', { name: 'Nobody' })).toBeChecked()
  await expect(page.getByRole('switch', { name: 'Inbox' })).toBeChecked()
  await expect(page.getByRole('list', { name: 'Other labels' })).toContainText('Label_1')
  // [[CHN986]]: the Calendar group. This grant has no calendar permission: the sentence and Reconnect, which is not clicked (it would leave for Google).
  const calendar = page.getByRole('region', { name: 'Calendar' })
  await expect(calendar).toContainText('Calendar access was not granted')
  await expect(calendar.getByRole('button', { name: 'Reconnect' })).toBeVisible()
  await expect(calendar.getByRole('switch')).toHaveCount(0)
  await axeBoth(page, 'app-accounts-calendar-not-granted')
  await calendarFitsPhone(calendar, 'not-granted')
  // Reconnected with the permission: three switches, off; one turned on is saved and kept.
  expect(seedConnection('--calendar')).toBe(id)
  await visit(`/app/accounts?connection=${id}`)
  await expect(calendar.getByRole('switch')).toHaveCount(3)
  for (const toggle of await calendar.getByRole('switch').all()) await expect(toggle).not.toBeChecked()
  await expect(calendar).not.toContainText('Calendar access was not granted')
  await axeBoth(page, 'app-accounts-calendar')
  await calendarFitsPhone(calendar, 'switches')
  const privateEvents = calendar.getByRole('switch', { name: 'Capture private events' })
  await privateEvents.click()
  await expect(save).toBeEnabled()
  await save.click()
  await expect(page.getByRole('status').filter({ hasText: 'Saved.' })).toBeVisible()
  await page.reload()
  await expect(privateEvents).toBeChecked()
  await expect(calendar.getByRole('switch', { name: 'Capture events with no existing contact' })).not.toBeChecked()
  // Disconnect: focus starts on Cancel, Escape closes with focus back on the opener, then confirm.
  const disconnect = page.getByRole('button', { name: 'Disconnect', exact: true })
  await disconnect.click()
  const dialog = page.getByRole('alertdialog', { name: 'Disconnect mailbox@e2e.test?' })
  await expect(dialog).toContainText('Mail already captured stays in the CRM.')
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
  // The pointer rests where the opener was; a layout change can put it over the dialog's destructive button, whose hover colour (an existing contrast finding in dark) is not what this leg checks.
  await page.mouse.move(0, 0)
  await page.waitForTimeout(400) // the dialog is portalled outside the no-transition wrapper: let its colour change finish
  await axeBoth(page, 'app-accounts-disconnect-dialog')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(disconnect).toBeFocused()
  await disconnect.click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Disconnect', exact: true }).click()
  await page.waitForURL((u) => u.pathname === '/app/accounts' && u.search === '')
  await expect(page.getByRole('region', { name: 'Your accounts' })).toContainText('No account connected yet')
  await axeBoth(page, 'app-accounts-after-disconnect')
  // The disconnected id is no longer a mailbox.
  await visit(`/app/accounts?connection=${id}`)
  await expect(page.getByText('This mailbox is not connected.')).toBeVisible()
  await axeBoth(page, 'app-accounts-settings-not-connected')
})

test('11e. [UI459] Agents: the sidebar row opens /app/agents; the list above Connect an agent; an API-key agent, one with no permissions and a form agent; Disable is confirmed, Enable is at once; axe clean in both themes, no horizontal scroll at 375 px', async () => {
  await visit('/app/home')
  // The owner's agents and form, through the API with the session's own token (as leg 4 does).
  const made = await page.evaluate(async () => {
    const t = (await (await fetch('/auth/token')).json()) as { token: string }
    const post = async (path: string, body: unknown) => {
      const res = await fetch(path, {
        method: 'POST',
        headers: { authorization: `Bearer ${t.token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      return { status: res.status, body: (await res.json()) as { id: string } }
    }
    return {
      scoped: await post('/meta/v1/agents', {
        name: 'e2e-scoped',
        scopes: ['contacts:read', 'contacts:write', 'tasks:read'],
      }),
      bare: await post('/meta/v1/agents', { name: 'e2e-bare', scopes: [] }),
      form: await post('/meta/v1/forms', { name: 'E2E form' }),
    }
  })
  expect([made.scoped.status, made.bare.status, made.form.status]).toEqual([201, 201, 201])
  await page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Agents' }).click()
  await page.waitForURL((u) => u.pathname === '/app/agents')
  await expect(
    page.getByRole('navigation', { name: 'Workspace' }).getByRole('link', { name: 'Agents' }),
  ).toHaveAttribute('aria-current', 'page')
  await expect(page).toHaveTitle('Agents · Vibase')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Agents')
  const list = page.getByRole('list', { name: 'Connected agents' })
  // The page loads its list after the first paint: wait for it before reading the section order.
  await expect(list).toBeVisible({ timeout: 30_000 })
  await expect(page.getByRole('heading', { level: 2 })).toHaveText(['Connected agents', 'Connect an agent'])
  const scoped = list.getByRole('listitem').filter({ hasText: 'e2e-scoped' })
  await expect(scoped).toContainText('Enabled')
  await expect(scoped).toContainText('API-key agent')
  await expect(scoped).toContainText('Permissions: contacts (read, write), tasks (read)')
  const bare = list.getByRole('listitem').filter({ hasText: 'e2e-bare' })
  await expect(bare).toContainText('No permissions yet')
  await expect(bare).toContainText(`vibase agents update ${made.bare.body.id} --scopes`)
  const form = list.getByRole('listitem').filter({ hasText: 'Website form E2E form' })
  await expect(form).toContainText('Managed by its form')
  await expect(form.getByRole('button')).toHaveCount(0)
  await axeBoth(page, 'app-agents-list')
  // Disable is confirmed: focus starts on Cancel, Escape closes it with focus back on Disable.
  const disable = scoped.getByRole('button', { name: 'Disable: e2e-scoped' })
  await disable.click()
  const dialog = page.getByRole('alertdialog', { name: 'Disable e2e-scoped?' })
  await expect(dialog).toContainText('stops working at once')
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await axeBoth(page, 'app-agents-disable-dialog')
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(disable).toBeFocused()
  await disable.click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Disable', exact: true }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Disabled e2e-scoped.' })).toBeVisible()
  const rows = await list.getByRole('listitem').evaluateAll((els) => els.map((e) => e.textContent ?? ''))
  expect(
    rows.findIndex((r) => r.includes('e2e-scoped')),
    'the disabled agent sorts below the enabled ones',
  ).toBeGreaterThan(rows.findIndex((r) => r.includes('e2e-bare')))
  await expect(list.getByRole('listitem').filter({ hasText: 'e2e-scoped' })).toContainText('Disabled')
  await axeBoth(page, 'app-agents-disabled')
  await page.reload()
  const after = list.getByRole('listitem').filter({ hasText: 'e2e-scoped' })
  await expect(after).toContainText('disabled')
  // Enable acts at once.
  await after.getByRole('button', { name: 'Enable: e2e-scoped' }).click()
  await expect(page.getByRole('status').filter({ hasText: 'Enabled e2e-scoped.' })).toBeVisible()
  await expect(
    list.getByRole('listitem').filter({ hasText: 'e2e-scoped' }).getByRole('button', { name: 'Disable: e2e-scoped' }),
  ).toBeVisible()
  await page.setViewportSize({ width: 375, height: 800 })
  await visit('/app/agents')
  await expect(list).toBeVisible()
  // [[UI459]] review: a row's detail keeps a readable width at 375 px and the row's actions wrap below it instead of squeezing it.
  const bareRow = list.getByRole('listitem').filter({ hasText: 'e2e-bare' })
  const pre = (await bareRow.locator('pre').first().boundingBox())!
  const rowBox = (await bareRow.boundingBox())!
  const btn = (await bareRow.getByRole('button', { name: 'Disable: e2e-bare' }).boundingBox())!
  expect(pre.width, 'the grant command is at least 200 px wide').toBeGreaterThanOrEqual(200)
  expect(pre.width, 'and at least half the row').toBeGreaterThanOrEqual(rowBox.width / 2)
  const apart =
    btn.x >= pre.x + pre.width ||
    btn.x + btn.width <= pre.x ||
    btn.y >= pre.y + pre.height ||
    btn.y + btn.height <= pre.y
  expect(apart, 'the Disable button does not overlap the grant command').toBe(true)
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    'no horizontal scroll',
  ).toBe(true)
  await axeBoth(page, 'app-agents-375')
  await page.setViewportSize({ width: 1280, height: 720 })
})

test('12. [UI460] Sign out from the shell shows the sign-in card, and reloading /app/home stays signed out', async () => {
  await visit('/app/home')
  await page.getByRole('button', { name: 'Sign out' }).click()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
  await expect(page.getByRole('navigation')).toHaveCount(0)
  await page.reload()
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
  expect(await page.evaluate(async () => (await fetch('/auth/get-session')).json())).toBeNull()
})

test('13. [UI467] signed out: /app/accounts shows the Sign in card; Sign in goes to /sign-in?return_to=/app/accounts and a finished sign-in lands on /app/accounts', async () => {
  await visit('/app/accounts')
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible()
  await expect(page.getByRole('navigation')).toHaveCount(0)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.waitForURL('**/sign-in?**')
  expect(page.url()).toContain('return_to=/app/accounts')
  await page.waitForTimeout(11_000) // Better Auth's 10 s sign-in window
  await page.getByLabel('Email').fill('owner@e2e.test')
  await page.getByLabel('Password').fill(PASSWORD)
  await page.getByRole('button', { name: 'Sign in' }).click()
  await page.waitForURL((u) => u.pathname === '/app/accounts')
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Connected accounts')
})
