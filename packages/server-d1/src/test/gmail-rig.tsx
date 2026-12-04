// Test support for the Channels card and the channel setup view suites ([[UI828]], [[CHN749]]): the Gmail views the server answers, the real API client
// over a fake fetch, and the DOM helpers. The endpoint's path comes from the app's one copy ([[API503]] D2); each suite pins its own literal.
import axe from 'axe-core'
import { expect } from 'vitest'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { APP_GMAIL_SETTINGS_PATH, createApi } from '../app/session/api.js'
import type { GmailSettingsView } from '../app/session/types.js'
import { AccountsPage } from '../app/accounts/accounts.js'

export const ME = 'user-me'
export const RW = ['connections:read', 'connections:write']
export const REDIRECT = 'https://w.test/oauth/callback/google'
export const PUSH_URL = 'https://w.test/inbound/gmail'
export const SECRET = 'SECRET-CANARY-1'
export const PUSH = {
  topic_name: 'projects/p/topics/t',
  push_subscription: 'projects/p/subscriptions/s',
  push_service_account: 'push@p.iam.gserviceaccount.com',
}
export const NO_PUSH = { topic_name: null, push_subscription: null, push_service_account: null }
export const CLIENT = 'a.apps.googleusercontent.com'

export const setupView = (over: Partial<GmailSettingsView> = {}): GmailSettingsView => ({
  connector: 'gmail',
  source: 'database',
  settings: { client_id: null, ...NO_PUSH },
  secrets: { client_secret: { set: false, usable: false } },
  status: { configured: false, push: false, problems: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'] },
  instance: { ready: true, missing: [] },
  redirect_uri: REDIRECT,
  push_endpoint: PUSH_URL,
  connections: 0,
  updated_at: null,
  updated_by: null,
  ...over,
})
export const configuredView = (over: Partial<GmailSettingsView> = {}): GmailSettingsView =>
  setupView({
    settings: { client_id: CLIENT, ...NO_PUSH },
    secrets: { client_secret: { set: true, usable: true } },
    status: { configured: true, push: false, problems: [] },
    updated_at: '2026-12-01T10:00:00.000Z',
    updated_by: ME,
    ...over,
  })
export const deploymentView = (over: Partial<GmailSettingsView> = {}): GmailSettingsView =>
  configuredView({ source: 'deployment', updated_at: null, updated_by: null, ...over })
export const keysMissingView = (): GmailSettingsView =>
  setupView({ instance: { ready: false, missing: ['CREDENTIALS_KEY', 'OAUTH_STATE_SECRET'] } })

export interface Reply {
  status: number
  body?: unknown
}
export const ok = (body: unknown): Reply => ({ status: 200, body })
export const refusal = (status: number, code: string, extra: Record<string, unknown> = {}): Reply => ({
  status,
  body: { error: { code, message: `server says ${code}`, ...extra } },
})
interface Call {
  method: string
  url: string
  body: any
}
export type Script = Reply | 'throw' | (() => Reply | Promise<Reply>)

/** The real client over a fake fetch. `gmail` answers the settings endpoint: one script per method, a list consumed in order (the last one repeats). */
export function rig(
  gmail: Partial<Record<'GET' | 'PUT' | 'DELETE', Script | Script[]>> = { GET: ok(setupView()) },
  options: { connections?: () => unknown[]; authorize?: Reply } = {},
) {
  const calls: Call[] = []
  const queues = new Map<string, Script[]>(Object.entries(gmail).map(([m, s]) => [m, Array.isArray(s) ? [...s] : [s]]))
  const api = createApi({
    origin: 'https://w.test',
    getToken: async () => 't',
    fetch: (async (input: string, init: RequestInit = {}) => {
      const url = new URL(String(input))
      const method = init.method ?? 'GET'
      const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
      calls.push({ method, url: url.pathname + url.search, body })
      const reply = async (): Promise<Reply> => {
        if (url.pathname === APP_GMAIL_SETTINGS_PATH) {
          const queue = queues.get(method)!
          const script = queue.length > 1 ? queue.shift()! : queue[0]!
          if (script === 'throw') throw new Error('network')
          return typeof script === 'function' ? script() : script
        }
        if (url.pathname === '/meta/v1/connections/authorize')
          return options.authorize ?? refusal(501, 'provider_not_configured')
        if (url.pathname === '/meta/v1/connections')
          return ok({
            data: url.searchParams.get('state') === 'disconnected' ? [] : (options.connections?.() ?? []),
            next_cursor: null,
          })
        if (url.pathname === '/meta/v1/connection-purges') return ok({ data: [], next_cursor: null })
        if (method === 'DELETE') return { status: 204 }
        return ok({ value: 'amy@x.test' })
      }
      const r = await reply()
      return new Response(r.status === 204 ? null : JSON.stringify(r.body), { status: r.status })
    }) as unknown as typeof fetch,
  })
  const gmailCalls = () => calls.filter((c) => c.url.startsWith(APP_GMAIL_SETTINGS_PATH))
  const writes = () => gmailCalls().filter((c) => c.method !== 'GET')
  return { api, calls, gmailCalls, writes }
}
export const show = (r: ReturnType<typeof rig>, role = 'owner', scopes = RW) =>
  render(<AccountsPage api={r.api} userId={ME} workspaceRole={role} scopes={scopes} navigate={() => {}} />)

export const panel = () => screen.findByRole('region', { name: 'Gmail' })
export const field = (name: string) => screen.getByLabelText(name, { exact: true }) as HTMLInputElement
export const queryField = (name: string) => screen.queryByLabelText(name, { exact: true }) as HTMLInputElement | null
export const button = (name: string) => screen.getByRole('button', { name })
export const queryButton = (name: string) => screen.queryByRole('button', { name })
export const errorOf = (input: HTMLInputElement) =>
  (input.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ')
export const pushGroup = () => screen.getByText('Push (optional)').closest('details') as HTMLDetailsElement
export const type = async (input: HTMLInputElement, text: string) => {
  const user = userEvent.setup()
  await user.clear(input)
  if (text) await user.type(input, text)
}
export const click = (name: string) => userEvent.setup().click(button(name))
export const dialog = () => screen.findByRole('alertdialog')
export const noDialog = () => waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
export const inDialog = async (name: string) =>
  userEvent.setup().click(within(await dialog()).getByRole('button', { name }))
export const noViolations = async () => {
  const results = await axe.run(document.body, { rules: { 'color-contrast': { enabled: false } } })
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`)).toEqual([])
}
export const settle = () => new Promise((r) => setTimeout(r, 20))
/** The whole document as markup, and every input's current value. */
export const everythingRendered = () =>
  [document.documentElement.outerHTML, ...[...document.querySelectorAll('input')].map((i) => i.value)].join('\n')

export const connection = (id: string) => ({
  id,
  provider: 'google',
  account_id: `sub-${id}`,
  created_at: '2026-11-01T10:00:00.000Z',
  disconnected_at: null,
  owner_id: ME,
  identity_id: `i-${id}`,
  status: 'active',
  last_synced_at: null,
  last_error_code: null,
})

/** A Radix modal hides the rest of the page; happy-dom's axe flags the controls behind it, so they are left out (writing-tests §7). */
export async function noViolationsInDialog() {
  const results = await axe.run(
    { include: [document.body], exclude: [['[data-aria-hidden]']] },
    { rules: { 'color-contrast': { enabled: false } } },
  )
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`)).toEqual([])
}
