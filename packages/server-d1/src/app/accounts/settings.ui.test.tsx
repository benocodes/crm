// @vitest-environment happy-dom
import axe from 'axe-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AccountsPage } from './accounts.js'

// [[UI468]] groups 2 and 4 (D6, D7, D12, P3, P4): the settings view at /accounts?connection=<id> over a fake Api.
const CID = '0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee'
const ME = 'user-me'
const RW = ['connections:read', 'connections:write']
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/app/accounts')
})
beforeEach(() => history.replaceState(null, '', `/app/accounts?connection=${CID}`))

type Res<T> = { status: number; body: T | null; code?: string; message?: string }
const ok = <T,>(body: T): Res<T> => ({ status: 200, body })
const rec = (over: Record<string, unknown> = {}) => ({
  id: CID,
  owner_id: ME,
  identity_id: 'i-1',
  status: 'active',
  capture_labels: ['INBOX', 'Label_1'],
  blocked_senders: [],
  exclude_group_addresses: false,
  exclude_personal_domains: false,
  contact_creation: 'sent',
  last_synced_at: null,
  last_error_code: null,
  ...over,
})
const fakeApi = (
  over: {
    connection?: (id: string) => Promise<Res<unknown>>
    identityAddress?: (id: string) => Promise<Res<string>>
    updateConnection?: (id: string, body: unknown) => Promise<Res<unknown>>
    deleteConnection?: (id: string) => Promise<Res<unknown>>
  } = {},
) => ({
  connection: vi.fn(over.connection ?? (async () => ok(rec()))),
  identityAddress: vi.fn(over.identityAddress ?? (async () => ok('mailbox@e2e.test'))),
  updateConnection: vi.fn(over.updateConnection ?? (async () => ok(rec()))),
  deleteConnection: vi.fn(over.deleteConnection ?? (async () => ({ status: 204, body: null }))),
  syncConnection: vi.fn(async () => ({ status: 202, body: { requested_at: 't' } })),
  connections: vi.fn(async () => ok([])),
  authorizeGmail: vi.fn(),
})
const show = (api: ReturnType<typeof fakeApi>, scopes: string[] = RW, navigate = vi.fn()) => {
  render(<AccountsPage api={api as never} userId={ME} workspaceRole="member" scopes={scopes} navigate={navigate} />)
  return navigate
}
const noViolations = async () => {
  const results = await axe.run(document.body, { rules: { 'color-contrast': { enabled: false } } })
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`)).toEqual([])
}
const deferred = <T,>() => {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}
const heading = () => screen.findByRole('heading', { level: 1, name: 'mailbox@e2e.test' })
const save = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement

describe('the settings view and its access (group 2: D6, D12, P4)', () => {
  it('shows Loading… while reading, then the address as the title, the back link, the status and the form for the owner', async () => {
    const d = deferred<Res<unknown>>()
    show(fakeApi({ connection: () => d.promise }))
    expect(screen.getByText('Loading…')).toBeTruthy()
    d.resolve(ok(rec()))
    await heading()
    expect(screen.getByRole('link', { name: 'Back to Connected accounts' }).getAttribute('href')).toBe('/app/accounts')
    expect(screen.getByText('Connected')).toBeTruthy()
    expect(screen.getByRole('switch', { name: 'Inbox' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('switch', { name: 'Sent' }).getAttribute('aria-checked')).toBe('false')
    expect(within(screen.getByRole('list', { name: 'Other labels' })).getByText('Label_1')).toBeTruthy()
    expect(screen.getByRole('radio', { name: 'People I send mail to' })).toHaveProperty('checked', true)
    expect(save().disabled).toBe(true)
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Sync now/ })).toBeNull()
  })

  it('reads connections.get once with the id and the address with identities.get; document.title names both', async () => {
    const api = fakeApi()
    show(api)
    await heading()
    expect(api.connection).toHaveBeenCalledExactlyOnceWith(CID)
    expect(api.identityAddress).toHaveBeenCalledExactlyOnceWith('i-1')
    expect(api.connections).not.toHaveBeenCalled()
    await waitFor(() => expect(document.title).toBe('mailbox@e2e.test · Connected accounts · Vibase'))
  })

  it('the address falls back to "Gmail account" when its read fails', async () => {
    show(fakeApi({ identityAddress: async () => ({ status: 403, body: null }) }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Gmail account' })).toBeTruthy()
  })

  it("a member sees another's mailbox read-only: the line, a <dl>, no inputs, no Save, no switches", async () => {
    show(fakeApi({ connection: async () => ok(rec({ owner_id: 'someone-else' })) }))
    await heading()
    expect(screen.getByText('Only the person who connected this mailbox can change its settings.')).toBeTruthy()
    expect(document.querySelectorAll('dl').length).toBeGreaterThan(0)
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('radio')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.getByText('Label_1', { exact: false })).toBeTruthy()
    // Disconnect stays for a writer (D8).
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeTruthy()
  })

  it('the owner without connections:write is read-only too (editing needs ownership AND write)', async () => {
    show(fakeApi(), ['connections:read'])
    await heading()
    expect(screen.getByText('Only the person who connected this mailbox can change its settings.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(screen.queryByRole('switch')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Disconnect' })).toBeNull()
  })

  it('a 404 says "This mailbox is not connected." with the back link', async () => {
    show(fakeApi({ connection: async () => ({ status: 404, body: null, code: 'not_found' }) }))
    expect(await screen.findByText('This mailbox is not connected.')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Back to Connected accounts' }).getAttribute('href')).toBe('/app/accounts')
  })

  it('a malformed id says the same and makes no connections.get call', async () => {
    history.replaceState(null, '', '/app/accounts?connection=not-a-uuid')
    const api = fakeApi()
    show(api)
    expect(await screen.findByText('This mailbox is not connected.')).toBeTruthy()
    expect(api.connection).not.toHaveBeenCalled()
    expect(api.identityAddress).not.toHaveBeenCalled()
  })

  it('a failed read is the page error, and Retry reads again', async () => {
    let n = 0
    const api = fakeApi({ connection: async () => (n++ === 0 ? { status: 500, body: null } : ok(rec())) })
    show(api)
    expect((await screen.findByRole('alert')).textContent).toMatch(/could not be read/)
    await userEvent.setup().click(screen.getByRole('button', { name: 'Retry' }))
    await heading()
    expect(api.connection).toHaveBeenCalledTimes(2)
  })

  it('without connections:read: the no-access text and not one connections or identities call', async () => {
    const api = fakeApi()
    show(api, ['connections:write'])
    expect(await screen.findByText("You don't have access to connected accounts.")).toBeTruthy()
    await new Promise((r) => setTimeout(r, 20))
    expect(api.connection).not.toHaveBeenCalled()
    expect(api.connections).not.toHaveBeenCalled()
    expect(api.identityAddress).not.toHaveBeenCalled()
  })

  it('axe: zero violations on the form, the read-only view and not-connected, each with the h1 above', async () => {
    show(fakeApi())
    await heading()
    await noViolations()
    expect(document.querySelectorAll('h1')).toHaveLength(1)
    cleanup()
    show(fakeApi({ connection: async () => ok(rec({ owner_id: 'o' })) }))
    await heading()
    await noViolations()
    cleanup()
    show(fakeApi({ connection: async () => ({ status: 404, body: null }) }))
    await screen.findByText('This mailbox is not connected.')
    await noViolations()
    expect(document.querySelectorAll('h1')).toHaveLength(1)
  })
})

describe('Save outcomes (group 4: D7)', () => {
  const addBlocked = async (user: ReturnType<typeof userEvent.setup>, value: string) => {
    await user.type(screen.getByLabelText('Blocked addresses and domains'), value)
    await user.click(screen.getByRole('button', { name: 'Add blocked sender' }))
  }

  it('Save is enabled by an edit and sends connections.update with exactly the changed fields', async () => {
    const api = fakeApi()
    show(api)
    await heading()
    const user = userEvent.setup()
    await addBlocked(user, 'Spam@Example.com')
    await user.click(screen.getByRole('radio', { name: 'Nobody' }))
    expect(save().disabled).toBe(false)
    await user.click(save())
    await waitFor(() => expect(api.updateConnection).toHaveBeenCalledTimes(1))
    expect(api.updateConnection).toHaveBeenCalledWith(CID, {
      blocked_senders: [{ kind: 'address', value: 'Spam@Example.com' }],
      contact_creation: 'none',
    })
  })

  it('200 replaces the values from the RETURNED record (a normalised blocked value) and says "Saved." politely', async () => {
    const api = fakeApi({
      updateConnection: async () =>
        ok(rec({ blocked_senders: [{ kind: 'address', value: 'spam@example.com' }], contact_creation: 'none' })),
    })
    show(api)
    await heading()
    const user = userEvent.setup()
    await addBlocked(user, 'Spam@Example.com')
    await user.click(screen.getByRole('radio', { name: 'Nobody' }))
    await user.click(save())
    const status = await screen.findByText('Saved.')
    expect(status.closest('[role="status"]')).toBeTruthy()
    expect(
      within(screen.getByRole('list', { name: 'Blocked addresses and domains' })).getByText('spam@example.com'),
    ).toBeTruthy()
    expect(screen.queryByText('Spam@Example.com')).toBeNull()
    expect(save().disabled).toBe(true)
  })

  it('400 shows the server message in the error alert and keeps the edits', async () => {
    const api = fakeApi({
      updateConnection: async () => ({
        status: 400,
        body: null,
        code: 'validation_error',
        message: 'blocked_senders[0]: invalid email address',
      }),
    })
    show(api)
    await heading()
    const user = userEvent.setup()
    await addBlocked(user, 'bad@')
    await user.click(save())
    expect((await screen.findByRole('alert')).textContent).toContain('blocked_senders[0]: invalid email address')
    expect(within(screen.getByRole('list', { name: 'Blocked addresses and domains' })).getByText('bad@')).toBeTruthy()
    expect(save().disabled).toBe(false)
  })

  it('no labels at all: "Choose at least one label." and no call', async () => {
    const api = fakeApi()
    show(api)
    await heading()
    const user = userEvent.setup()
    await user.click(screen.getByRole('switch', { name: 'Inbox' }))
    await user.click(screen.getByRole('button', { name: 'Remove Label_1' }))
    await user.click(save())
    expect((await screen.findByRole('alert')).textContent).toContain('Choose at least one label.')
    expect(api.updateConnection).not.toHaveBeenCalled()
  })

  it.each([
    [403, 'not_connection_owner'],
    [404, 'not_found'],
  ])('%s %s reads the view again', async (status, code) => {
    let reads = 0
    const api = fakeApi({
      connection: async () => {
        reads++
        return reads === 1 ? ok(rec()) : { status: 404, body: null }
      },
      updateConnection: async () => ({ status, body: null, code }),
    })
    show(api)
    await heading()
    const user = userEvent.setup()
    await user.click(screen.getByRole('switch', { name: 'Sent' }))
    await user.click(save())
    expect(await screen.findByText('This mailbox is not connected.')).toBeTruthy()
    expect(api.connection).toHaveBeenCalledTimes(2)
  })

  it('a second click while saving sends no second call', async () => {
    const d = deferred<Res<unknown>>()
    const api = fakeApi({ updateConnection: () => d.promise })
    show(api)
    await heading()
    const user = userEvent.setup()
    await user.click(screen.getByRole('switch', { name: 'Sent' }))
    await user.click(save())
    await user.click(save())
    expect(api.updateConnection).toHaveBeenCalledTimes(1)
    d.resolve(ok(rec({ capture_labels: ['INBOX', 'SENT', 'Label_1'] })))
    await screen.findByText('Saved.')
  })
})

// [[CHN986]] ([[CHN983]] D17, 986.6): the Calendar group of a Google connection's settings.
describe('the Calendar group', () => {
  const CALENDAR = 'https://www.googleapis.com/auth/calendar.events.readonly'
  const NOT_GRANTED = 'Calendar access was not granted'
  const SWITCHES = [
    'Capture private events',
    'Capture internal-only events (including ones with only you)',
    'Capture events with no existing contact',
  ]
  const google = (over: Record<string, unknown> = {}) =>
    rec({
      provider: 'google',
      granted_scopes: ['openid', CALENDAR],
      capture_private_events: false,
      capture_internal_events: false,
      capture_events_without_contact: false,
      calendar_last_error_code: null,
      ...over,
    })
  const without = (over: Record<string, unknown> = {}) => google({ granted_scopes: ['openid'], ...over })
  const calendarGroup = () => screen.getByRole('region', { name: 'Calendar' })
  const checked = (name: string) => screen.getByRole('switch', { name }).getAttribute('aria-checked')

  it('shows the owner three switches, off', async () => {
    show(fakeApi({ connection: async () => ok(google()) }))
    await heading()
    expect(within(calendarGroup()).getAllByRole('switch')).toHaveLength(3)
    for (const name of SWITCHES) expect(checked(name)).toBe('false')
    expect(screen.queryByText(NOT_GRANTED)).toBeNull()
    expect(within(calendarGroup()).queryByRole('button', { name: 'Reconnect' })).toBeNull()
    await noViolations()
  })

  it('saves a change with the mail settings in one connections.update, and a reload shows it', async () => {
    let stored = google()
    const api = fakeApi({
      connection: async () => ok(stored),
      updateConnection: async (_id, body) => {
        stored = { ...stored, ...(body as object) }
        return ok(stored)
      },
    })
    show(api)
    await heading()
    const user = userEvent.setup()
    await user.click(screen.getByRole('switch', { name: 'Capture private events' }))
    await user.click(screen.getByRole('radio', { name: 'Nobody' }))
    await user.click(save())
    expect(await screen.findByText('Saved.')).toBeTruthy()
    expect(api.updateConnection).toHaveBeenCalledExactlyOnceWith(CID, {
      contact_creation: 'none',
      capture_private_events: true,
    })
    expect(checked('Capture private events')).toBe('true')

    cleanup()
    show(api)
    await heading()
    expect(checked('Capture private events')).toBe('true')
    expect(checked('Capture events with no existing contact')).toBe('false')
  })

  it('without the permission the owner sees the sentence and Reconnect, which starts the connect flow', async () => {
    const api = fakeApi({ connection: async () => ok(without()) })
    api.authorizeGmail.mockResolvedValue(ok({ authorize_url: 'https://accounts.google.com/consent', expires_at: 't' }))
    const navigate = show(api)
    await heading()
    expect(within(calendarGroup()).getByText(NOT_GRANTED)).toBeTruthy()
    expect(within(calendarGroup()).queryByRole('switch')).toBeNull()
    await noViolations()
    await userEvent.setup().click(within(calendarGroup()).getByRole('button', { name: 'Reconnect' }))
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('https://accounts.google.com/consent'))
    expect(api.authorizeGmail).toHaveBeenCalledTimes(1)
  })

  it('a Reconnect that cannot start says why and navigates nowhere', async () => {
    const api = fakeApi({ connection: async () => ok(without()) })
    api.authorizeGmail.mockResolvedValue({ status: 501, body: null, code: 'provider_not_configured' })
    const navigate = show(api)
    await heading()
    await userEvent.setup().click(screen.getByRole('button', { name: 'Reconnect' }))
    expect((await screen.findByRole('alert')).textContent).toMatch(/Gmail is not set up yet/)
    expect(navigate).not.toHaveBeenCalled()
  })

  it.each<[string, Record<string, unknown>, string[]]>([
    ['a member who is not the owner', { owner_id: 'someone-else' }, RW],
    ['the owner without connections:write', {}, ['connections:read']],
  ])('without the permission %s sees the sentence and no Reconnect', async (_name, over, scopes) => {
    show(fakeApi({ connection: async () => ok(without(over)) }), scopes)
    await heading()
    expect(within(calendarGroup()).getByText(NOT_GRANTED)).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull()
    await noViolations()
  })

  it('the read-only view shows the state of each switch', async () => {
    show(fakeApi({ connection: async () => ok(google({ owner_id: 'o', capture_internal_events: true })) }))
    await heading()
    const group = calendarGroup()
    expect(within(group).queryByRole('switch')).toBeNull()
    const rows = [...group.querySelectorAll('dt')].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent])
    expect(rows).toEqual([
      [SWITCHES[0], 'Off'],
      [SWITCHES[1], 'On'],
      [SWITCHES[2], 'Off'],
    ])
    await noViolations()
  })

  it.each([
    ['calendar_api_disabled', /Google Calendar API is not enabled/],
    ['calendar_rate_limited', /Google asked Vibase to slow down/],
    ['calendar_server_error', /Google Calendar had an error/],
    ['calendar_request_failed', /Google Calendar refused the request/],
    ['calendar_sync_expired', /could not be read to the end/],
    ['calendar_page_changed', /could not be read to the end/],
    ['invalid_grant', /Google no longer accepts this connection/],
    ['calendar_scope_missing', /Calendar access was removed/],
    ['something_new', /Calendar sync failed \(something_new\)/],
  ])('says %s in words, to the owner and to a member', async (code, words) => {
    show(fakeApi({ connection: async () => ok(google({ calendar_last_error_code: code })) }))
    await heading()
    expect(within(calendarGroup()).getByText(words)).toBeTruthy()
    cleanup()
    show(fakeApi({ connection: async () => ok(google({ owner_id: 'o', calendar_last_error_code: code })) }))
    await heading()
    expect(within(calendarGroup()).getByText(words)).toBeTruthy()
  })

  it('offers the owner Reconnect when access was removed at Google, and keeps the switches', async () => {
    show(fakeApi({ connection: async () => ok(google({ calendar_last_error_code: 'calendar_scope_missing' })) }))
    await heading()
    expect(within(calendarGroup()).getByRole('button', { name: 'Reconnect' })).toBeTruthy()
    expect(within(calendarGroup()).getAllByRole('switch')).toHaveLength(3)
    cleanup()
    show(
      fakeApi({
        connection: async () => ok(google({ owner_id: 'o', calendar_last_error_code: 'calendar_scope_missing' })),
      }),
    )
    await heading()
    expect(screen.queryByRole('button', { name: 'Reconnect' })).toBeNull()
  })
})
