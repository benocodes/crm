// @vitest-environment happy-dom
import axe from 'axe-core'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createApi } from '../session/api.js'
import type { GmailSettingsView } from '../session/types.js'
import { AccountsPage } from './accounts.js'

// [[CHN737]] D14 ([[CHN749]] groups 1-5, P1-P6): the owner's Gmail panel over the real API client and a fake fetch, so each request's method, path and body is what the app would send.
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/app/accounts')
})
beforeEach(() => history.replaceState(null, '', '/app/accounts'))

const ME = 'user-me'
const RW = ['connections:read', 'connections:write']
const PATH = '/connector-settings/gmail'
const REDIRECT = 'https://w.test/oauth/callback/google'
const PUSH_URL = 'https://w.test/inbound/gmail'
const SECRET = 'SECRET-CANARY-1'
const PUSH = {
  topic_name: 'projects/p/topics/t',
  push_subscription: 'projects/p/subscriptions/s',
  push_service_account: 'push@p.iam.gserviceaccount.com',
}
const NO_PUSH = { topic_name: null, push_subscription: null, push_service_account: null }
const CLIENT = 'a.apps.googleusercontent.com'

const setupView = (over: Partial<GmailSettingsView> = {}): GmailSettingsView => ({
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
const configuredView = (over: Partial<GmailSettingsView> = {}): GmailSettingsView =>
  setupView({
    settings: { client_id: CLIENT, ...NO_PUSH },
    secrets: { client_secret: { set: true, usable: true } },
    status: { configured: true, push: false, problems: [] },
    updated_at: '2026-12-01T10:00:00.000Z',
    updated_by: ME,
    ...over,
  })
const deploymentView = (over: Partial<GmailSettingsView> = {}): GmailSettingsView =>
  configuredView({ source: 'deployment', updated_at: null, updated_by: null, ...over })
const keysMissingView = (): GmailSettingsView =>
  setupView({ instance: { ready: false, missing: ['CREDENTIALS_KEY', 'OAUTH_STATE_SECRET'] } })

interface Reply {
  status: number
  body?: unknown
}
const ok = (body: unknown): Reply => ({ status: 200, body })
const refusal = (status: number, code: string, extra: Record<string, unknown> = {}): Reply => ({
  status,
  body: { error: { code, message: `server says ${code}`, ...extra } },
})
interface Call {
  method: string
  url: string
  body: any
}
type Script = Reply | 'throw' | (() => Reply | Promise<Reply>)

/** The real client over a fake fetch. `gmail` answers the settings endpoint: one script per method, a list consumed in order (the last one repeats). */
function rig(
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
        if (url.pathname === PATH) {
          const queue = queues.get(method)!
          const script = queue.length > 1 ? queue.shift()! : queue[0]!
          if (script === 'throw') throw new Error('network')
          return typeof script === 'function' ? script() : script
        }
        if (url.pathname === '/meta/v1/connections/authorize')
          return options.authorize ?? refusal(501, 'provider_not_configured')
        if (url.pathname === '/meta/v1/connections')
          return ok({ data: options.connections?.() ?? [], next_cursor: null })
        if (method === 'DELETE') return { status: 204 }
        return ok({ value: 'amy@x.test' })
      }
      const r = await reply()
      return new Response(r.status === 204 ? null : JSON.stringify(r.body), { status: r.status })
    }) as unknown as typeof fetch,
  })
  const gmailCalls = () => calls.filter((c) => c.url.startsWith(PATH))
  const writes = () => gmailCalls().filter((c) => c.method !== 'GET')
  return { api, calls, gmailCalls, writes }
}
const show = (r: ReturnType<typeof rig>, role = 'owner', scopes = RW) =>
  render(<AccountsPage api={r.api} userId={ME} workspaceRole={role} scopes={scopes} navigate={() => {}} />)

const panel = () => screen.findByRole('region', { name: 'Gmail' })
const field = (name: string) => screen.getByLabelText(name, { exact: true }) as HTMLInputElement
const queryField = (name: string) => screen.queryByLabelText(name, { exact: true }) as HTMLInputElement | null
const button = (name: string) => screen.getByRole('button', { name })
const queryButton = (name: string) => screen.queryByRole('button', { name })
const errorOf = (input: HTMLInputElement) =>
  (input.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id)?.textContent ?? '')
    .join(' ')
const pushGroup = () => screen.getByText('Push (optional)').closest('details') as HTMLDetailsElement
const type = async (input: HTMLInputElement, text: string) => {
  const user = userEvent.setup()
  await user.clear(input)
  if (text) await user.type(input, text)
}
const click = (name: string) => userEvent.setup().click(button(name))
const dialog = () => screen.findByRole('alertdialog')
const noDialog = () => waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
const inDialog = async (name: string) => userEvent.setup().click(within(await dialog()).getByRole('button', { name }))
const noViolations = async () => {
  const results = await axe.run(document.body, { rules: { 'color-contrast': { enabled: false } } })
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`)).toEqual([])
}
const settle = () => new Promise((r) => setTimeout(r, 20))
/** The whole document as markup, and every input's current value. */
const everythingRendered = () =>
  [document.documentElement.outerHTML, ...[...document.querySelectorAll('input')].map((i) => i.value)].join('\n')

describe('the four states (group 1: D14, P2)', () => {
  it('nothing stored: the set-up form with the client ID, a password secret field, push collapsed, the redirect URI with a copy button; no Remove', async () => {
    show(rig())
    const region = await panel()
    await waitFor(() => expect(field('Client ID')).toBeTruthy())
    expect(field('Client ID').value).toBe('')
    expect(field('Client secret').type).toBe('password')
    expect(field('Client secret').getAttribute('autocomplete')).toBe('new-password')
    expect(pushGroup().open).toBe(false)
    for (const name of ['Pub/Sub topic', 'Push subscription', 'Push service account'])
      expect(pushGroup().contains(field(name))).toBe(true)
    expect(region.textContent).toContain(REDIRECT)
    expect(button('Copy redirect URI')).toBeTruthy()
    expect(button('Save')).toBeTruthy()
    expect(queryButton('Remove Gmail')).toBeNull()
    expect(queryButton('Replace secret')).toBeNull()
    await noViolations()
  })

  it('stored settings: the values, the secret as "set" behind Replace, the redirect URI and push endpoint, Remove', async () => {
    show(rig({ GET: ok(configuredView({ settings: { client_id: CLIENT, ...PUSH } })) }))
    const region = await panel()
    await waitFor(() => expect(field('Client ID').value).toBe(CLIENT))
    expect(field('Pub/Sub topic').value).toBe(PUSH.topic_name)
    expect(field('Push subscription').value).toBe(PUSH.push_subscription)
    expect(field('Push service account').value).toBe(PUSH.push_service_account)
    expect(queryField('Client secret')).toBeNull()
    expect(within(region).getByText('set')).toBeTruthy()
    expect(button('Replace secret')).toBeTruthy()
    expect(region.textContent).toContain(REDIRECT)
    expect(region.textContent).toContain(PUSH_URL)
    expect(button('Remove Gmail')).toBeTruthy()
    await noViolations()
  })

  it('a secret that is not usable reads "enter it again", opens its field and shows the problems', async () => {
    show(
      rig({
        GET: ok(
          configuredView({
            secrets: { client_secret: { set: true, usable: false } },
            status: {
              configured: false,
              push: false,
              problems: ['GOOGLE_CLIENT_SECRET', 'client_secret: sealed under another key; enter it again'],
            },
          }),
        ),
      }),
    )
    const region = await panel()
    await waitFor(() => expect(field('Client secret').type).toBe('password'))
    expect(field('Client secret').value).toBe('')
    expect(region.textContent).toContain('enter it again')
    expect(region.textContent).toContain('client_secret: sealed under another key; enter it again')
    await noViolations()
  })

  it('Replace opens an empty password field, and Keep current secret closes it again', async () => {
    show(rig({ GET: ok(configuredView()) }))
    await panel()
    await waitFor(() => expect(button('Replace secret')).toBeTruthy())
    await click('Replace secret')
    expect(field('Client secret').value).toBe('')
    expect(field('Client secret').type).toBe('password')
    await click('Keep current secret')
    expect(queryField('Client secret')).toBeNull()
  })

  it('set by the deployment: the values read-only, no field, no Save, no Remove', async () => {
    show(rig({ GET: ok(deploymentView({ settings: { client_id: CLIENT, ...PUSH } })) }))
    const region = await panel()
    await waitFor(() => expect(region.textContent).toContain('Set by the deployment'))
    for (const text of [CLIENT, PUSH.topic_name, PUSH.push_subscription, PUSH.push_service_account, REDIRECT, PUSH_URL])
      expect(region.textContent).toContain(text)
    expect(within(region).queryAllByRole('textbox')).toHaveLength(0)
    expect(region.querySelectorAll('input')).toHaveLength(0)
    for (const name of ['Save', 'Remove Gmail', 'Replace secret']) expect(queryButton(name)).toBeNull()
    await noViolations()
  })

  it('set by the deployment wins over missing instance keys: still read-only', async () => {
    show(rig({ GET: ok(deploymentView({ instance: { ready: false, missing: ['CREDENTIALS_KEY'] } })) }))
    const region = await panel()
    await waitFor(() => expect(region.textContent).toContain('Set by the deployment'))
    expect(region.textContent).not.toContain('vibase-server upgrade')
  })

  it('instance keys missing: each name and the upgrade command, and no form', async () => {
    show(rig({ GET: ok(keysMissingView()) }))
    const region = await panel()
    await waitFor(() => expect(region.textContent).toContain('vibase-server upgrade --env <env>'))
    expect(region.textContent).toContain('CREDENTIALS_KEY')
    expect(region.textContent).toContain('OAUTH_STATE_SECRET')
    expect(region.querySelectorAll('input')).toHaveLength(0)
    expect(queryButton('Save')).toBeNull()
    expect(queryButton('Remove Gmail')).toBeNull()
    await noViolations()
  })

  it.each<[string, Script]>([
    ['a 500', refusal(500, 'internal_error')],
    ['a 403', refusal(403, 'owner_required')],
    ['a thrown request', 'throw'],
  ])('a GET that fails (%s) alerts with Retry; the list still loads; Retry recovers', async (_n, first) => {
    const r = rig({ GET: [first, ok(setupView())] }, { connections: () => [connection('amy')] })
    show(r)
    const region = await panel()
    expect((await within(region).findByRole('alert')).textContent).toContain('The Gmail settings could not be read.')
    await screen.findByRole('region', { name: 'Your mailboxes' })
    expect(screen.getByRole('button', { name: 'Disconnect: amy@x.test' })).toBeTruthy()
    await noViolations()
    await click('Retry')
    await waitFor(() => expect(field('Client ID')).toBeTruthy())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(r.gmailCalls()).toHaveLength(2)
  })

  it('the panel sits above the mailbox lists', async () => {
    show(rig())
    const region = await panel()
    const yours = await screen.findByRole('region', { name: 'Your mailboxes' })
    expect(region.compareDocumentPosition(yours) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

const connection = (id: string) => ({
  id,
  owner_id: ME,
  identity_id: `i-${id}`,
  status: 'active',
  last_synced_at: null,
  last_error_code: null,
})

describe('owner only (group 2: P1, P6)', () => {
  it.each(['member', 'admin', 'none'])('%s: no panel and no request to the settings endpoint', async (role) => {
    const r = rig()
    show(r, role)
    await screen.findByText('No mailbox connected yet')
    await settle()
    expect(screen.queryByRole('region', { name: 'Gmail' })).toBeNull()
    expect(r.gmailCalls()).toEqual([])
    expect(screen.getAllByRole('button', { name: 'Connect Gmail' })).toHaveLength(2)
  })

  it('the settings view of one connection asks for nothing either, even for an owner', async () => {
    history.replaceState(null, '', '/app/accounts?connection=not-a-uuid')
    const r = rig()
    show(r)
    await screen.findByText('This mailbox is not connected.')
    expect(r.gmailCalls()).toEqual([])
  })

  it('without connections:read an owner is asked nothing', async () => {
    const r = rig()
    show(r, 'owner', ['connections:write'])
    await screen.findByText("You don't have access to connected accounts.")
    await settle()
    expect(r.gmailCalls()).toEqual([])
  })

  it('the non-owner 501 notice says an owner sets Gmail up on this page', async () => {
    show(rig(), 'member')
    await screen.findByText('No mailbox connected yet')
    await userEvent.setup().click(screen.getAllByRole('button', { name: 'Connect Gmail' })[0]!)
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Gmail is not set up on this instance. An owner sets it up on this page.',
    )
  })

  it.each<[string, Script]>([
    ['not set up', ok(setupView())],
    ['keys missing', ok(keysMissingView())],
    ['stored but unusable', ok(configuredView({ status: { configured: false, push: false, problems: ['x'] } }))],
    ['deployment, not configured', ok(deploymentView({ status: { configured: false, push: false, problems: ['x'] } }))],
    ['an unread view', refusal(500, 'internal_error')],
  ])('the owner has no Connect Gmail: %s', async (_n, get) => {
    show(rig({ GET: get }))
    await panel()
    await screen.findByText('No mailbox connected yet')
    await settle()
    expect(screen.queryByRole('button', { name: 'Connect Gmail' })).toBeNull()
  })

  it.each<[string, Script]>([
    ['from the database', ok(configuredView())],
    ['by the deployment', ok(deploymentView())],
  ])('the owner has Connect Gmail once configured %s', async (_n, get) => {
    show(rig({ GET: get }))
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Connect Gmail' })).toHaveLength(2))
  })

  it('Connect Gmail appears after the save that configures Gmail and goes after Remove', async () => {
    show(rig({ GET: ok(setupView()), PUT: ok(configuredView()), DELETE: ok(setupView()) }))
    await panel()
    await waitFor(() => expect(field('Client ID')).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Connect Gmail' })).toBeNull()
    await type(field('Client ID'), CLIENT)
    await type(field('Client secret'), SECRET)
    await click('Save')
    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Connect Gmail' })).toHaveLength(2))
    await click('Remove Gmail')
    await inDialog('Remove')
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Connect Gmail' })).toBeNull())
  })
})

const saved = () => screen.findByText(/^Saved\. It takes effect within a minute\.$/)
const ready = async () => {
  await panel()
  await waitFor(() => expect(field('Client ID')).toBeTruthy())
}

describe('saving (group 3: P3, P5)', () => {
  it('the set-up form sends all four plain settings (blank as null) and the secret, then shows the configured view and "takes effect within a minute"', async () => {
    const r = rig({ GET: ok(setupView()), PUT: ok(configuredView()) })
    show(r)
    await ready()
    await type(field('Client ID'), CLIENT)
    await type(field('Client secret'), SECRET)
    await click('Save')
    await saved()
    expect(r.writes()).toEqual([
      {
        method: 'PUT',
        url: PATH,
        body: { settings: { client_id: CLIENT, ...NO_PUSH }, secrets: { client_secret: SECRET } },
      },
    ])
    expect(button('Replace secret')).toBeTruthy()
    expect(queryField('Client secret')).toBeNull()
    expect(everythingRendered()).not.toContain(SECRET)
  })

  it('a blank field is sent as null: whitespace only, and the set-up form with no secret sends no secrets key', async () => {
    const r = rig({ GET: ok(setupView()), PUT: refusal(400, 'validation_error') })
    show(r)
    await ready()
    await type(field('Client ID'), '   ')
    await click('Save')
    await screen.findByRole('alert')
    expect(r.writes()[0]!.body).toEqual({ settings: { client_id: null, ...NO_PUSH } })
  })

  it('configured with Replace closed: no secrets key; the collapsed push group sends its stored values', async () => {
    const stored = configuredView({ settings: { client_id: CLIENT, ...PUSH } })
    const r = rig({ GET: ok(stored), PUT: ok(stored) })
    show(r)
    await ready()
    expect(pushGroup().open).toBe(false)
    await click('Save')
    await saved()
    expect(r.writes()[0]!.body).toEqual({ settings: { client_id: CLIENT, ...PUSH } })
  })

  it('an emptied stored push field is sent as null; an opened and blank Replace field sends no secrets key', async () => {
    const stored = configuredView({ settings: { client_id: CLIENT, ...PUSH } })
    const r = rig({ GET: ok(stored), PUT: ok(stored) })
    show(r)
    await ready()
    await userEvent.setup().click(screen.getByText('Push (optional)'))
    await type(field('Pub/Sub topic'), '')
    await click('Replace secret')
    await click('Save')
    await saved()
    expect(r.writes()[0]!.body).toEqual({ settings: { client_id: CLIENT, ...PUSH, topic_name: null } })
  })

  it('a filled Replace field is sent as the secret, then closed', async () => {
    const r = rig({ GET: ok(configuredView({ connections: 2 })), PUT: ok(configuredView({ connections: 2 })) })
    show(r)
    await ready()
    await click('Replace secret')
    await type(field('Client secret'), SECRET)
    await click('Save')
    await saved()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(r.writes()[0]!.body).toEqual({
      settings: { client_id: CLIENT, ...NO_PUSH },
      secrets: { client_secret: SECRET },
    })
    expect(queryField('Client secret')).toBeNull()
  })

  it('validation_error shows each message at its field, opens the push group, keeps the values and empties the secret', async () => {
    const r = rig({
      GET: ok(setupView()),
      PUT: refusal(400, 'validation_error', {
        details: [
          { setting: 'client_id', message: 'client_id: not a client ID' },
          { setting: 'client_secret', message: 'client_secret: looks wrong' },
          { setting: 'push_subscription', message: 'push_subscription: all or none' },
        ],
      }),
    })
    show(r)
    await ready()
    await type(field('Client ID'), 'nope')
    await type(field('Client secret'), SECRET)
    await userEvent.setup().click(screen.getByText('Push (optional)'))
    await type(field('Pub/Sub topic'), 'projects/p/topics/t')
    await userEvent.setup().click(screen.getByText('Push (optional)'))
    expect(pushGroup().open).toBe(false)
    await click('Save')
    await waitFor(() => expect(errorOf(field('Client ID'))).toContain('client_id: not a client ID'))
    expect(errorOf(field('Client secret'))).toContain('client_secret: looks wrong')
    expect(errorOf(field('Push subscription'))).toContain('push_subscription: all or none')
    expect(field('Client ID').getAttribute('aria-invalid')).toBe('true')
    expect(field('Pub/Sub topic').hasAttribute('aria-invalid')).toBe(false)
    expect(pushGroup().open).toBe(true)
    expect(field('Client ID').value).toBe('nope')
    expect(field('Pub/Sub topic').value).toBe('projects/p/topics/t')
    expect(field('Client secret').value).toBe('')
    expect(everythingRendered()).not.toContain(SECRET)
    await noViolations()
    // The next edit of the form clears every field error.
    await type(field('Client ID'), 'nope2')
    for (const name of ['Client ID', 'Client secret', 'Push subscription'])
      expect(field(name).hasAttribute('aria-invalid')).toBe(false)
  })

  it('a secret error while Replace is closed opens the field to show it', async () => {
    show(
      rig({
        GET: ok(configuredView()),
        PUT: refusal(400, 'validation_error', {
          details: [{ setting: 'client_secret', message: 'client_secret: required' }],
        }),
      }),
    )
    await ready()
    await click('Save')
    await waitFor(() => expect(errorOf(field('Client secret'))).toContain('client_secret: required'))
  })

  it('a detail for a setting the form has no field for is said in the panel alert, beside the field errors', async () => {
    show(
      rig({
        GET: ok(setupView()),
        PUT: refusal(400, 'validation_error', {
          details: [
            { setting: 'client_id', message: 'client_id: required' },
            { setting: 'tenant_id', message: 'tenant_id: unknown' },
          ],
        }),
      }),
    )
    await ready()
    await click('Save')
    expect((await within(await panel()).findByRole('alert')).textContent).toBe('tenant_id: unknown')
    expect(errorOf(field('Client ID'))).toContain('client_id: required')
  })

  it('the "Saved" notice clears on the next edit', async () => {
    show(rig({ GET: ok(configuredView()), PUT: ok(configuredView()) }))
    await ready()
    await click('Save')
    await saved()
    await type(field('Client ID'), `x${CLIENT}`)
    expect(screen.queryByText(/takes effect within a minute/)).toBeNull()
  })

  it('the notice clears on the next action too (opening Remove)', async () => {
    show(rig({ GET: ok(configuredView()), PUT: ok(configuredView()) }))
    await ready()
    await click('Save')
    await saved()
    await click('Remove Gmail')
    await dialog()
    expect(screen.queryByText(/takes effect within a minute/)).toBeNull()
  })

  it.each([
    ['set_by_deployment', deploymentView(), 'Set by the deployment'],
    ['instance_keys_missing', keysMissingView(), 'vibase-server upgrade --env <env>'],
  ])('409 %s reads the view again and shows that state', async (code, next, text) => {
    const r = rig({ GET: [ok(setupView()), ok(next)], PUT: refusal(409, code) })
    show(r)
    await ready()
    await type(field('Client ID'), CLIENT)
    await type(field('Client secret'), SECRET)
    await click('Save')
    const region = await panel()
    await waitFor(() => expect(screen.getByRole('region', { name: 'Gmail' }).textContent).toContain(text))
    expect(region).toBeTruthy()
    expect(r.gmailCalls().map((c) => c.method)).toEqual(['GET', 'PUT', 'GET'])
    expect(screen.queryByRole('alert')).toBeNull()
    expect(everythingRendered()).not.toContain(SECRET)
  })

  it.each<[string, Script, string]>([
    ['another refusal', refusal(403, 'owner_required'), 'server says owner_required'],
    ['a body with no message', { status: 502, body: {} }, '502'],
    ['a validation_error with no details', refusal(400, 'validation_error'), 'server says validation_error'],
    ['a thrown request', 'throw', 'Check your connection'],
  ])('%s: a panel alert, the values kept, the secret emptied, cleared by the next edit', async (_n, reply, text) => {
    show(rig({ GET: ok(setupView()), PUT: reply }))
    await ready()
    await type(field('Client ID'), CLIENT)
    await type(field('Client secret'), SECRET)
    await click('Save')
    expect((await within(await panel()).findByRole('alert')).textContent).toContain(text)
    expect(field('Client ID').value).toBe(CLIENT)
    expect(field('Client secret').value).toBe('')
    await type(field('Client ID'), `x${CLIENT}`)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('while a save runs, Save is busy and a second submit sends nothing', async () => {
    let release!: (r: Reply) => void
    const held = () => new Promise<Reply>((resolve) => (release = resolve))
    const r = rig({ GET: ok(configuredView()), PUT: held })
    show(r)
    await ready()
    await click('Save')
    expect((button('Save') as HTMLButtonElement).disabled).toBe(true)
    expect((button('Remove Gmail') as HTMLButtonElement).disabled).toBe(true)
    await userEvent.setup().type(field('Client ID'), '{Enter}')
    expect(r.writes()).toHaveLength(1)
    release(ok(configuredView()))
    await saved()
  })
})

describe('confirmation (group 4: P4, 749.1)', () => {
  const OTHER = 'b.apps.googleusercontent.com'
  const changeClient = async () => {
    await ready()
    await type(field('Client ID'), OTHER)
    await click('Replace secret')
    await type(field('Client secret'), SECRET)
    await click('Save')
  }

  it.each([1, 2])(
    'a client change with %i connected asks first, naming the count and reconnecting; Cancel sends nothing',
    async (n) => {
      const r = rig({ GET: ok(configuredView({ connections: n })), PUT: ok(configuredView()) })
      show(r)
      await changeClient()
      const box = await dialog()
      expect(box.textContent).toContain(`${n} connected mailbox${n === 1 ? '' : 'es'}`)
      expect(box.textContent).toMatch(/reconnect/i)
      expect(box.textContent).not.toContain('resume')
      expect(r.writes()).toEqual([])
      await noViolationsInDialog()
      await inDialog('Cancel')
      await noDialog()
      expect(r.writes()).toEqual([])
      expect(field('Client ID').value).toBe(OTHER)
    },
  )

  it('confirming a client change sends confirm_reconnect with the secret and closes the dialog', async () => {
    const r = rig({ GET: ok(configuredView({ connections: 2 })), PUT: ok(configuredView({ connections: 2 })) })
    show(r)
    await changeClient()
    await inDialog('Change client')
    await saved()
    await noDialog()
    expect(r.writes().map((c) => c.body)).toEqual([
      {
        settings: { client_id: OTHER, ...NO_PUSH },
        secrets: { client_secret: SECRET },
        confirm_reconnect: true,
      },
    ])
    expect(everythingRendered()).not.toContain(SECRET)
  })

  it('a client change with no connected mailbox does not ask and sends no confirm_reconnect', async () => {
    const r = rig({ GET: ok(configuredView()), PUT: ok(configuredView()) })
    show(r)
    await changeClient()
    await saved()
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(r.writes()[0]!.body).not.toHaveProperty('confirm_reconnect')
  })

  it('the same client ID with surrounding spaces is no change', async () => {
    const r = rig({ GET: ok(configuredView({ connections: 2 })), PUT: ok(configuredView({ connections: 2 })) })
    show(r)
    await ready()
    await type(field('Client ID'), ` ${CLIENT} `)
    await click('Save')
    await saved()
    expect(r.writes()[0]!.body).not.toHaveProperty('confirm_reconnect')
  })

  it('a 409 connections_exist after no dialog opens it with the server’s count; confirming resends the same body, secret included, with confirm_reconnect', async () => {
    const r = rig({
      GET: ok(configuredView()),
      PUT: [refusal(409, 'connections_exist', { connections: 3 }), ok(configuredView({ connections: 3 }))],
    })
    show(r)
    await changeClient()
    const box = await dialog()
    expect(box.textContent).toContain('3 connected mailboxes')
    expect(box.textContent).toMatch(/reconnect/i)
    // The answer emptied the field; the secret is not on the page while the dialog waits.
    expect(field('Client secret').value).toBe('')
    expect(everythingRendered()).not.toContain(SECRET)
    await inDialog('Change client')
    await saved()
    await noDialog()
    expect(r.writes().map((c) => c.body)).toEqual([
      { settings: { client_id: OTHER, ...NO_PUSH }, secrets: { client_secret: SECRET } },
      { settings: { client_id: OTHER, ...NO_PUSH }, secrets: { client_secret: SECRET }, confirm_reconnect: true },
    ])
  })

  it('Cancel on the reopened dialog sends nothing more', async () => {
    const r = rig({ GET: ok(configuredView()), PUT: refusal(409, 'connections_exist', { connections: 3 }) })
    show(r)
    await changeClient()
    await inDialog('Cancel')
    await noDialog()
    await settle()
    expect(r.writes()).toHaveLength(1)
  })

  it.each([
    [0, 'No mailbox is connected'],
    [1, '1 connected mailbox will stop syncing'],
    [2, '2 connected mailboxes will stop syncing'],
  ])('Remove asks first with %i connected; the text never says reconnect; Cancel sends nothing', async (n, text) => {
    const r = rig({ GET: ok(configuredView({ connections: n })), DELETE: ok(setupView({ connections: n })) })
    show(r)
    await ready()
    await click('Remove Gmail')
    const box = await dialog()
    expect(box.textContent).toContain(text)
    if (n > 0) expect(box.textContent).toMatch(/resumes? when the same Google client is set again/)
    expect(box.textContent).not.toMatch(/reconnect/i)
    await noViolationsInDialog()
    await inDialog('Cancel')
    await noDialog()
    expect(r.writes()).toEqual([])
  })

  it.each([
    [2, `${PATH}?confirm_reconnect=true`],
    [0, PATH],
  ])('confirming Remove with %i connected sends DELETE %s, shows the set-up form and "Removed"', async (n, url) => {
    const r = rig({ GET: ok(configuredView({ connections: n })), DELETE: ok(setupView({ connections: n })) })
    show(r)
    await ready()
    await click('Remove Gmail')
    await inDialog('Remove')
    await screen.findByText(/^Removed\. It takes effect within a minute\.$/)
    await noDialog()
    expect(r.writes()).toEqual([{ method: 'DELETE', url, body: undefined }])
    expect(field('Client ID').value).toBe('')
    expect(field('Client secret').type).toBe('password')
    expect(queryButton('Remove Gmail')).toBeNull()
  })

  it('a 409 connections_exist after a Remove confirmed for zero reopens it with the server’s count, and confirming sends confirm_reconnect', async () => {
    const r = rig({
      GET: ok(configuredView()),
      DELETE: [refusal(409, 'connections_exist', { connections: 1 }), ok(setupView({ connections: 1 }))],
    })
    show(r)
    await ready()
    await click('Remove Gmail')
    await inDialog('Remove')
    await waitFor(async () => expect((await dialog()).textContent).toContain('1 connected mailbox will stop syncing'))
    expect((await dialog()).textContent).not.toMatch(/reconnect/i)
    expect(screen.queryByText(/takes effect/)).toBeNull()
    await inDialog('Remove')
    await screen.findByText(/^Removed\./)
    await noDialog()
    expect(r.writes().map((c) => c.url)).toEqual([PATH, `${PATH}?confirm_reconnect=true`])
  })

  it('a Remove that fails shows the panel alert and keeps the configured view', async () => {
    show(rig({ GET: ok(configuredView()), DELETE: refusal(500, 'internal_error') }))
    await ready()
    await click('Remove Gmail')
    await inDialog('Remove')
    await noDialog()
    expect((await within(await panel()).findByRole('alert')).textContent).toContain('server says internal_error')
    expect(button('Remove Gmail')).toBeTruthy()
  })

  it('after a mailbox is disconnected on the page, Remove names the new count', async () => {
    let rows = [connection('amy')]
    const r = rig(
      { GET: [ok(configuredView({ connections: 1 })), ok(configuredView({ connections: 0 }))] },
      { connections: () => rows },
    )
    show(r)
    await ready()
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Disconnect: amy@x.test' }))
    rows = []
    await inDialog('Disconnect')
    await screen.findByText('Disconnected amy@x.test.')
    await waitFor(() => expect(r.gmailCalls()).toHaveLength(2))
    await ready()
    await click('Remove Gmail')
    expect((await dialog()).textContent).toContain('No mailbox is connected')
  })

  it.each<[string, Script]>([
    ['refused', refusal(500, 'internal_error')],
    ['thrown', 'throw'],
  ])('a %s re-read of the count after a disconnect keeps the view and what is typed', async (_n, second) => {
    let rows = [connection('amy')]
    const r = rig({ GET: [ok(configuredView({ connections: 1 })), second] }, { connections: () => rows })
    show(r)
    await ready()
    await type(field('Client ID'), 'half-typed')
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Disconnect: amy@x.test' }))
    rows = []
    await inDialog('Disconnect')
    await screen.findByText('Disconnected amy@x.test.')
    await waitFor(() => expect(r.gmailCalls()).toHaveLength(2))
    await screen.findByText('No mailbox connected yet')
    expect(field('Client ID').value).toBe('half-typed')
    expect(within(await panel()).queryByRole('alert')).toBeNull()
    await click('Remove Gmail')
    expect((await dialog()).textContent).toContain('1 connected mailbox will stop syncing')
  })
})

/** A Radix modal hides the rest of the page; happy-dom's axe flags the controls behind it, so they are left out (writing-tests §7). */
async function noViolationsInDialog() {
  const results = await axe.run(
    { include: [document.body], exclude: [['[data-aria-hidden]']] },
    { rules: { 'color-contrast': { enabled: false } } },
  )
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`)).toEqual([])
}

describe('secrets stay out of view (group 5)', () => {
  it('after a save and after a reload the secret is nowhere in the document, and the configured view says only "set"', async () => {
    // The server's view holds no secret value; a fake that leaked one in an unknown field would show whether the panel renders fields it was not told about.
    const leaky = {
      ...configuredView(),
      secrets: { client_secret: { set: true, usable: true, value: SECRET } },
    }
    const r = rig({ GET: [ok(setupView()), ok(leaky)], PUT: ok(leaky) })
    show(r)
    await ready()
    await type(field('Client ID'), CLIENT)
    await type(field('Client secret'), SECRET)
    await click('Save')
    await saved()
    expect(everythingRendered()).not.toContain(SECRET)
    cleanup()
    show(r)
    await ready()
    expect(within(await panel()).getByText('set')).toBeTruthy()
    expect(queryField('Client secret')).toBeNull()
    expect(everythingRendered()).not.toContain(SECRET)
    await click('Replace secret')
    expect(field('Client secret').value).toBe('')
    expect(everythingRendered()).not.toContain(SECRET)
  })
})
