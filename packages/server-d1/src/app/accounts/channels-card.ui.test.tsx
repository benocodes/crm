// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  click,
  configuredView,
  connection,
  deploymentView,
  dialog,
  inDialog,
  keysMissingView,
  noDialog,
  noViolations,
  noViolationsInDialog,
  ok,
  refusal,
  type Reply,
  rig,
  type Script,
  settle,
  setupView,
  show,
} from '../../test/gmail-rig.js'
import { confirmTexts } from './gmail-settings-model.js'

// [[UI828]] D3-D5 and [[CHN749]] P1, P4, P6, 749.1: the owner's Channels card on the list view, over the real API client and a fake fetch. The setup view is `gmail-panel.ui.test.tsx`.
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/app/accounts')
})
beforeEach(() => history.replaceState(null, '', '/app/accounts'))

const PATH = '/connector-settings/gmail'
const VIEW_HREF = '/app/accounts?channel=gmail'
const REMOVED = 'Removed. It takes effect within a minute.'
const NONE_YET = 'No channel set up yet.'
const SENTENCE = 'Set up a channel above to connect an account.'

const card = () => screen.findByRole('region', { name: 'Channels' })
/** The card once its read has answered. */
const loadedCard = async () => {
  const region = await card()
  await waitFor(() => expect(region.textContent).not.toContain('Loading channels…'))
  return region
}
const rows = (region: HTMLElement) => within(region).queryByRole('list', { name: 'Channels' })
const inCard = async (name: string) => within(await card()).queryByRole('button', { name })
const addButton = () => inCard('Add')
const remove = async () => {
  await loadedCard()
  await click('Remove: Gmail')
}
const connectButtons = () => screen.queryAllByRole('button', { name: 'Connect Gmail' })
const tone = (region: HTMLElement, text: string) => within(region).getByText(text).getAttribute('data-tone')

describe('the card’s states (UI828 D3, group 1)', () => {
  it('the card is first on the page, titled Channels, with its description', async () => {
    show(rig())
    const region = await loadedCard()
    expect(within(region).getByRole('heading', { level: 2, name: 'Channels' })).toBeTruthy()
    expect(region.textContent).toContain("Where this workspace's conversations come from.")
    const yours = await screen.findByRole('region', { name: 'Your accounts' })
    expect(region.compareDocumentPosition(yours) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(screen.queryByRole('region', { name: 'Gmail' })).toBeNull()
    expect(screen.queryByLabelText('Client ID')).toBeNull()
  })

  it('configured with no problem: a Gmail row badged "Set up", Edit to the view and Remove', async () => {
    show(rig({ GET: ok(configuredView()) }))
    const region = await loadedCard()
    const items = within(rows(region)!).getAllByRole('listitem')
    expect(items).toHaveLength(1)
    expect(within(items[0]!).getByText('Gmail')).toBeTruthy()
    expect(tone(region, 'Set up')).toBe('success')
    expect(within(region).getByRole('link', { name: 'Edit: Gmail' }).getAttribute('href')).toBe(VIEW_HREF)
    expect(within(region).getByRole('button', { name: 'Remove: Gmail' })).toBeTruthy()
    expect(within(region).queryByText('Needs attention')).toBeNull()
    expect(items[0]!.querySelectorAll('p')).toHaveLength(0)
    expect(region.textContent).not.toContain(NONE_YET)
    await noViolations()
  })

  it('an unusable secret: "Needs attention" and "Enter the client secret again", not the problem names', async () => {
    const view = configuredView({
      secrets: { client_secret: { set: true, usable: false } },
      status: { configured: false, push: false, problems: ['GOOGLE_CLIENT_SECRET'] },
    })
    show(rig({ GET: ok(view) }))
    const region = await loadedCard()
    expect(tone(region, 'Needs attention')).toBe('warning')
    expect(within(region).getByText('Enter the client secret again')).toBeTruthy()
    expect(region.textContent).not.toContain('GOOGLE_CLIENT_SECRET')
    expect(within(region).queryByText('Set up')).toBeNull()
    expect(within(region).getByRole('link', { name: 'Edit: Gmail' })).toBeTruthy()
    expect(within(region).getByRole('button', { name: 'Remove: Gmail' })).toBeTruthy()
    await noViolations()
  })

  it('another problem: "Needs attention" and the problem names', async () => {
    const view = configuredView({
      status: { configured: false, push: false, problems: ['GMAIL_TOPIC_NAME', 'GMAIL_PUSH_SUBSCRIPTION'] },
    })
    show(rig({ GET: ok(view) }))
    const region = await loadedCard()
    expect(tone(region, 'Needs attention')).toBe('warning')
    expect(within(region).getByText('GMAIL_TOPIC_NAME, GMAIL_PUSH_SUBSCRIPTION')).toBeTruthy()
    expect(region.textContent).not.toContain('Enter the client secret again')
  })

  it.each([
    ['with no problem', deploymentView()],
    [
      'with a problem',
      deploymentView({ status: { configured: false, push: false, problems: ['GOOGLE_CLIENT_SECRET'] } }),
    ],
    ['with the instance keys missing', deploymentView({ instance: { ready: false, missing: ['CREDENTIALS_KEY'] } })],
  ])('set by the deployment %s: a read-only row with View only', async (_n, view) => {
    show(rig({ GET: ok(view) }))
    const region = await loadedCard()
    expect(within(rows(region)!).getAllByRole('listitem')).toHaveLength(1)
    expect(tone(region, 'Set by the deployment')).toBe('neutral')
    expect(within(region).getByRole('link', { name: 'View: Gmail' }).getAttribute('href')).toBe(VIEW_HREF)
    expect(within(region).queryByRole('link', { name: /^Edit/ })).toBeNull()
    expect(within(region).queryAllByRole('button')).toEqual([])
    expect(region.textContent).not.toContain('vibase-server upgrade')
    await noViolations()
  })

  it('nothing stored: no row, "No channel set up yet." and Add', async () => {
    show(rig())
    const region = await loadedCard()
    expect(rows(region)).toBeNull()
    expect(region.textContent).toContain(NONE_YET)
    expect(await addButton()).toBeTruthy()
    expect(within(region).queryByRole('link')).toBeNull()
    await noViolations()
  })

  it('instance keys missing: an alert with each name and the upgrade command, no row, no empty text, no Add', async () => {
    show(rig({ GET: ok(keysMissingView()) }))
    const region = await loadedCard()
    const alert = within(region).getByRole('alert')
    for (const text of ['CREDENTIALS_KEY', 'OAUTH_STATE_SECRET', 'vibase-server upgrade --env <env>'])
      expect(alert.textContent).toContain(text)
    expect(rows(region)).toBeNull()
    expect(region.textContent).not.toContain(NONE_YET)
    expect(await addButton()).toBeNull()
    await noViolations()
  })

  it('while the read runs: "Loading channels…", no row, no empty text, no Add', async () => {
    let release!: (r: Reply) => void
    const held = () => new Promise<Reply>((resolve) => (release = resolve))
    show(rig({ GET: held }))
    const region = await card()
    await waitFor(() => expect(release).toBeTruthy())
    expect(region.textContent).toContain('Loading channels…')
    expect(region.textContent).not.toContain(NONE_YET)
    expect(await addButton()).toBeNull()
    release(ok(setupView()))
    await waitFor(() => expect(region.textContent).toContain(NONE_YET))
    expect(region.textContent).not.toContain('Loading channels…')
  })

  it.each<[string, Script]>([
    ['a 500', refusal(500, 'internal_error')],
    ['a 403', refusal(403, 'owner_required')],
    ['a thrown request', 'throw'],
  ])('a GET that fails (%s): an alert with Retry in the card; the accounts load and work', async (_n, first) => {
    const r = rig(
      { GET: [first, ok(setupView())] },
      { connections: () => [{ ...connection('amy'), status: 'reauth_required' }] },
    )
    show(r)
    const region = await card()
    expect((await within(region).findByRole('alert')).textContent).toContain('The Gmail settings could not be read.')
    expect(region.textContent).not.toContain(NONE_YET)
    expect(await addButton()).toBeNull()
    await screen.findByRole('region', { name: 'Your accounts' })
    expect(screen.getByRole('button', { name: 'Actions: amy@x.test' })).toBeTruthy()
    await noViolations()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Reconnect: amy@x.test' }))
    await waitFor(() => expect(r.calls.some((c) => c.url === '/meta/v1/connections/authorize')).toBe(true))
    await userEvent.setup().click(within(region).getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(region.textContent).toContain(NONE_YET))
    expect(within(region).queryByRole('alert')).toBeNull()
    expect(r.gmailCalls()).toHaveLength(2)
  })
})

describe('owner only (UI828 group 2: CHN749 P1, P6)', () => {
  it.each(['member', 'admin', 'none'])('%s: no card and no request to the settings endpoint', async (role) => {
    const r = rig()
    show(r, role)
    await screen.findByText('No account connected yet')
    await settle()
    expect(screen.queryByRole('region', { name: 'Channels' })).toBeNull()
    expect(r.gmailCalls()).toEqual([])
    expect(connectButtons()).toHaveLength(1)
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

  it('the non-owner 501 notice asks them to ask the workspace owner', async () => {
    show(rig(), 'member')
    await screen.findByText('No account connected yet')
    await userEvent.setup().click(connectButtons()[0]!)
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Gmail is not set up yet. Ask the workspace owner to set it up.',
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
    await loadedCard()
    await screen.findByText('No account connected yet')
    await settle()
    expect(connectButtons()).toEqual([])
  })

  it.each<[string, Script]>([
    ['from the database', ok(configuredView())],
    ['by the deployment', ok(deploymentView())],
  ])('the owner has Connect Gmail once configured %s', async (_n, get) => {
    show(rig({ GET: get }))
    await waitFor(() => expect(connectButtons()).toHaveLength(1))
  })
})

describe('Add (UI828 D4, group 3)', () => {
  it.each<[string, Script]>([
    ['configured', ok(configuredView())],
    [
      'configured but needing attention',
      ok(configuredView({ status: { configured: false, push: false, problems: ['x'] } })),
    ],
    ['set by the deployment', ok(deploymentView())],
    ['keys missing', ok(keysMissingView())],
    ['unread', refusal(500, 'internal_error')],
  ])('there is no Add when Gmail is %s', async (_n, get) => {
    show(rig({ GET: get }))
    await loadedCard()
    await settle()
    expect(await addButton()).toBeNull()
    expect(screen.queryByRole('link', { name: 'Set up: Gmail' })).toBeNull()
  })

  it('Add opens the list of channels not set up and closes it again; Set up links to the view; nothing is written', async () => {
    const r = rig()
    show(r)
    const region = await loadedCard()
    expect(screen.queryByRole('list', { name: 'Channels you can add' })).toBeNull()
    await click('Add')
    const list = within(region).getByRole('list', { name: 'Channels you can add' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(1)
    expect(within(list).getByText('Gmail')).toBeTruthy()
    expect(within(list).getByRole('link', { name: 'Set up: Gmail' }).getAttribute('href')).toBe(VIEW_HREF)
    await noViolations()
    await click('Add')
    expect(screen.queryByRole('list', { name: 'Channels you can add' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Set up: Gmail' })).toBeNull()
    expect(r.writes()).toEqual([])
  })
})

describe('Remove on the row (UI828 D5, group 4: CHN749 P4, 749.1, 749.10)', () => {
  it.each([
    [0, 'No mailbox is connected'],
    [1, '1 connected mailbox will stop syncing'],
    [2, '2 connected mailboxes will stop syncing'],
  ])('Remove asks first with %i connected; the text never says reconnect; Cancel sends nothing', async (n, text) => {
    const r = rig({ GET: ok(configuredView({ connections: n })), DELETE: ok(setupView({ connections: n })) })
    show(r)
    await remove()
    const box = await dialog()
    const texts = confirmTexts('remove', n)
    expect(within(box).getByText(texts.title)).toBeTruthy()
    expect(within(box).getByText(texts.description)).toBeTruthy()
    expect(box.textContent).toContain(text)
    if (n > 0) expect(box.textContent).toMatch(/resumes? when the same Google client is set again/)
    expect(box.textContent).not.toMatch(/reconnect/i)
    await noViolationsInDialog()
    await inDialog('Cancel')
    await noDialog()
    await settle()
    expect(r.writes()).toEqual([])
    expect(r.gmailCalls()).toHaveLength(1)
    expect(screen.getByRole('button', { name: 'Remove: Gmail' })).toBeTruthy()
  })

  it.each([
    [2, `${PATH}?confirm_reconnect=true`],
    [0, PATH],
  ])(
    'confirming Remove with %i connected sends DELETE %s; the row goes, Add offers Gmail, "Removed"',
    async (n, url) => {
      const r = rig(
        { GET: ok(configuredView({ connections: n })), DELETE: ok(setupView({ connections: n })) },
        { connections: () => [connection('amy')] },
      )
      show(r)
      const region = await loadedCard()
      const yours = await screen.findByRole('region', { name: 'Your accounts' })
      expect(await within(yours).findByRole('button', { name: 'Connect Gmail' })).toBeTruthy()
      expect(screen.queryByText(SENTENCE)).toBeNull()
      const listReads = () => r.calls.filter((c) => c.url.startsWith('/meta/v1/connections')).length
      const before = listReads()
      await remove()
      await inDialog('Remove')
      await screen.findByText(REMOVED)
      await noDialog()
      expect(r.writes()).toEqual([{ method: 'DELETE', url, body: undefined }])
      expect(rows(region)).toBeNull()
      expect(region.textContent).toContain(NONE_YET)
      expect(connectButtons()).toEqual([])
      expect(within(yours).getByText(SENTENCE)).toBeTruthy()
      await click('Add')
      expect(screen.getByRole('link', { name: 'Set up: Gmail' })).toBeTruthy()
      // Your accounts is neither read again nor drawn again.
      expect(screen.getByRole('region', { name: 'Your accounts' })).toBe(yours)
      expect(listReads()).toBe(before)
    },
  )

  it('a 409 connections_exist after a Remove confirmed for zero reopens it with the server’s count, and confirming sends confirm_reconnect', async () => {
    const r = rig({
      GET: ok(configuredView()),
      DELETE: [refusal(409, 'connections_exist', { connections: 1 }), ok(setupView({ connections: 1 }))],
    })
    show(r)
    await remove()
    await inDialog('Remove')
    await waitFor(async () => expect((await dialog()).textContent).toContain('1 connected mailbox will stop syncing'))
    expect((await dialog()).textContent).not.toMatch(/reconnect/i)
    expect(screen.queryByText(/takes effect/i)).toBeNull()
    // The page behind a dialog is hidden from the accessibility tree: the card's alert would still be in the document.
    expect(document.querySelector('[role="alert"]')).toBeNull()
    await inDialog('Remove')
    await screen.findByText(REMOVED)
    await noDialog()
    expect(r.writes().map((c) => c.url)).toEqual([PATH, `${PATH}?confirm_reconnect=true`])
  })

  it('Cancel on the reopened dialog sends nothing more', async () => {
    const r = rig({ GET: ok(configuredView()), DELETE: refusal(409, 'connections_exist', { connections: 3 }) })
    show(r)
    await remove()
    await inDialog('Remove')
    await waitFor(async () => expect((await dialog()).textContent).toContain('3 connected mailboxes'))
    await inDialog('Cancel')
    await noDialog()
    await settle()
    expect(r.writes()).toHaveLength(1)
  })

  it.each<[string, Script, string]>([
    ['a 500', refusal(500, 'internal_error'), 'server says internal_error'],
    ['a body with no message', { status: 502, body: {} }, 'The settings could not be removed (502). Try again.'],
    ['a thrown request', 'throw', 'Check your connection'],
  ])('a Remove that fails (%s): an alert in the card, the row stays, nothing re-read', async (_n, reply, text) => {
    const r = rig({ GET: ok(configuredView()), DELETE: reply })
    show(r)
    await remove()
    await inDialog('Remove')
    await noDialog()
    const region = await card()
    expect((await within(region).findByRole('alert')).textContent).toContain(text)
    expect(within(region).getByRole('button', { name: 'Remove: Gmail' })).toBeTruthy()
    expect(screen.queryByText(REMOVED)).toBeNull()
    expect(r.gmailCalls().map((c) => c.method)).toEqual(['GET', 'DELETE'])
    // The next action clears the alert.
    await click('Remove: Gmail')
    expect(screen.queryByText(new RegExp(text.slice(0, 10)))).toBeNull()
  })

  it.each([
    ['set_by_deployment', deploymentView(), 'Set by the deployment'],
    ['instance_keys_missing', keysMissingView(), 'vibase-server upgrade --env <env>'],
  ])('409 %s: the server’s words in the card, and the view is read again', async (code, next, text) => {
    const r = rig({ GET: [ok(configuredView()), ok(next)], DELETE: refusal(409, code) })
    show(r)
    await remove()
    await inDialog('Remove')
    const region = await card()
    await waitFor(() => expect(region.textContent).toContain(text))
    expect(region.textContent).toContain(`server says ${code}`)
    expect(r.gmailCalls().map((c) => c.method)).toEqual(['GET', 'DELETE', 'GET'])
  })

  it('the "Removed" notice clears on the next action', async () => {
    show(rig({ GET: ok(configuredView()), DELETE: ok(setupView()) }))
    await remove()
    await inDialog('Remove')
    await screen.findByText(REMOVED)
    await click('Add')
    expect(screen.queryByText(REMOVED)).toBeNull()
  })

  it('after a mailbox is disconnected on the page, Remove names the new count', async () => {
    let list = [connection('amy')]
    const r = rig(
      { GET: [ok(configuredView({ connections: 1 })), ok(configuredView({ connections: 0 }))] },
      { connections: () => list },
    )
    show(r)
    await loadedCard()
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Actions: amy@x.test' }))
    await userEvent.setup().click(await screen.findByRole('menuitem', { name: 'Disconnect' }))
    list = []
    await inDialog('Disconnect')
    await screen.findByText('Disconnected amy@x.test.')
    await waitFor(() => expect(r.gmailCalls()).toHaveLength(2))
    await settle()
    await remove()
    expect((await dialog()).textContent).toContain('No mailbox is connected')
  })

  it.each<[string, Script]>([
    ['refused', refusal(500, 'internal_error')],
    ['thrown', 'throw'],
  ])('a %s re-read of the count after a disconnect keeps the row and the old count', async (_n, second) => {
    let list = [connection('amy')]
    const r = rig({ GET: [ok(configuredView({ connections: 1 })), second] }, { connections: () => list })
    show(r)
    const region = await loadedCard()
    await userEvent.setup().click(await screen.findByRole('button', { name: 'Actions: amy@x.test' }))
    await userEvent.setup().click(await screen.findByRole('menuitem', { name: 'Disconnect' }))
    list = []
    await inDialog('Disconnect')
    await screen.findByText('Disconnected amy@x.test.')
    await waitFor(() => expect(r.gmailCalls()).toHaveLength(2))
    await screen.findByText('No account connected yet')
    expect(within(region).queryByRole('alert')).toBeNull()
    await remove()
    expect((await dialog()).textContent).toContain('1 connected mailbox will stop syncing')
  })
})
