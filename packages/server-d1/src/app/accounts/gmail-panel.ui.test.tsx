// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  button,
  click,
  CLIENT,
  configuredView,
  deploymentView,
  dialog,
  errorOf,
  everythingRendered,
  field,
  inDialog,
  keysMissingView,
  NO_PUSH,
  noDialog,
  noViolations,
  noViolationsInDialog,
  ok,
  panel,
  PUSH,
  PUSH_URL,
  pushGroup,
  queryButton,
  queryField,
  REDIRECT,
  refusal,
  type Reply,
  rig,
  type Script,
  SECRET,
  settle,
  setupView,
  show,
  type,
} from '../../test/gmail-rig.js'

// [[CHN737]] D14 ([[CHN749]] groups 1, 3-5, P1-P6) and [[UI828]] D1, D6: the Gmail channel's setup view at `/app/accounts?channel=gmail`, over the real API client and a fake fetch,
// so each request's method, path and body is what the app would send. The Channels card and the row's Remove are in `channels-card.ui.test.tsx`.
const VIEW = '/app/accounts?channel=gmail'
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/app/accounts')
})
beforeEach(() => history.replaceState(null, '', VIEW))

const PATH = '/connector-settings/gmail'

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

  it('stored settings: the values, the secret as "set" behind Replace, the redirect URI and push endpoint, no Remove', async () => {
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
    expect(screen.queryByRole('button', { name: /Remove/ })).toBeNull()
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
  ])('a GET that fails (%s) alerts with Retry; Retry recovers', async (_n, first) => {
    const r = rig({ GET: [first, ok(setupView())] })
    show(r)
    const region = await panel()
    expect((await within(region).findByRole('alert')).textContent).toContain('The Gmail settings could not be read.')
    await noViolations()
    await click('Retry')
    await waitFor(() => expect(field('Client ID')).toBeTruthy())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(r.gmailCalls()).toHaveLength(2)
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

  it('the notice clears on the next action too (Replace secret)', async () => {
    show(rig({ GET: ok(configuredView()), PUT: ok(configuredView()) }))
    await ready()
    await click('Save')
    await saved()
    await click('Replace secret')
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
})

describe('the view choice and the setup view (UI828 D1, D6)', () => {
  const backLink = () => screen.getByRole('link', { name: 'Back to Connected accounts' })
  const h1 = () => screen.getByRole('heading', { level: 1 }).textContent
  const listReads = (r: ReturnType<typeof rig>) => r.calls.filter((c) => c.url.startsWith('/meta/v1/connections'))

  it('?channel=gmail is the setup view: titled Gmail, a back link, no list read', async () => {
    const r = rig()
    show(r)
    await ready()
    expect(h1()).toBe('Gmail')
    expect(document.title).toBe('Gmail · Connected accounts · Vibase')
    expect(backLink().getAttribute('href')).toBe('/app/accounts')
    expect(screen.queryByRole('region', { name: 'Channels' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Your mailboxes' })).toBeNull()
    await settle()
    expect(listReads(r)).toEqual([])
  })

  it('?connection wins over ?channel: the connection view, and no settings request', async () => {
    history.replaceState(null, '', '/app/accounts?connection=not-a-uuid&channel=gmail')
    const r = rig()
    show(r)
    await screen.findByText('This mailbox is not connected.')
    await settle()
    expect(screen.queryByRole('region', { name: 'Gmail' })).toBeNull()
    expect(r.gmailCalls()).toEqual([])
  })

  it('neither parameter is the list: no setup form', async () => {
    history.replaceState(null, '', '/app/accounts')
    show(rig())
    await screen.findByRole('region', { name: 'Your mailboxes' })
    expect(queryField('Client ID')).toBeNull()
    expect(screen.queryByRole('link', { name: 'Back to Connected accounts' })).toBeNull()
  })

  it.each(['member', 'admin', 'none'])('%s on ?channel=gmail: the text, the back link, zero requests', async (role) => {
    const r = rig()
    show(r, role)
    await screen.findByText('Only the workspace owner sets up channels.')
    expect(backLink().getAttribute('href')).toBe('/app/accounts')
    await settle()
    expect(queryField('Client ID')).toBeNull()
    expect(r.calls).toEqual([])
    await noViolations()
  })

  it('a non-owner on an id outside the catalogue is told about the owner, not the id', async () => {
    history.replaceState(null, '', '/app/accounts?channel=outlook')
    const r = rig()
    show(r, 'member')
    await screen.findByText('Only the workspace owner sets up channels.')
    expect(screen.queryByText(/There is no channel called/)).toBeNull()
    await settle()
    expect(r.calls).toEqual([])
  })

  it('an owner without connections:read is asked nothing on the view', async () => {
    const r = rig()
    show(r, 'owner', ['connections:write'])
    await screen.findByText("You don't have access to connected accounts.")
    await settle()
    expect(r.calls).toEqual([])
  })

  it.each(['<b>x</b>', 'outlook', 'Gmail', '__proto__', ''])(
    'an id outside the catalogue (%s): the literal id as text, the back link, zero requests',
    async (id) => {
      history.replaceState(null, '', `/app/accounts?channel=${encodeURIComponent(id)}`)
      const r = rig()
      show(r)
      const text = await screen.findByText(/^There is no channel called/)
      expect(text.textContent).toBe(`There is no channel called ${id}.`)
      expect(text.querySelector('*')).toBeNull()
      expect(backLink().getAttribute('href')).toBe('/app/accounts')
      await settle()
      expect(r.calls).toEqual([])
      await noViolations()
    },
  )

  it.each<[string, Script]>([
    ['set up', ok(setupView())],
    ['configured', ok(configuredView({ connections: 2 }))],
    ['deployment', ok(deploymentView())],
    ['keys missing', ok(keysMissingView())],
  ])('the view has no Remove control: %s', async (_n, get) => {
    show(rig({ GET: get }))
    const region = await panel()
    await waitFor(() => expect(region.textContent).not.toContain('Loading'))
    expect(screen.queryAllByRole('button', { name: /Remove/ })).toEqual([])
  })

  it('a save leaves the person on the view', async () => {
    show(rig({ GET: ok(setupView()), PUT: ok(configuredView()) }))
    await ready()
    await type(field('Client ID'), CLIENT)
    await type(field('Client secret'), SECRET)
    await click('Save')
    await saved()
    expect(window.location.pathname + window.location.search).toBe(VIEW)
    expect(h1()).toBe('Gmail')
    expect(backLink()).toBeTruthy()
  })
})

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
