// @vitest-environment happy-dom
import axe from 'axe-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AccountsPage } from './accounts.js'

// [[UI468]] groups 1 (rendering) and 5 (D8, D9, P5, P6): the row actions, Disconnect and Sync now over a fake Api.
const ME = 'user-me'
const CID = '0190aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee'
const RW = ['connections:read', 'connections:write']
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/app/accounts')
})
beforeEach(() => history.replaceState(null, '', '/app/accounts'))

type Res<T> = { status: number; body: T | null; code?: string; message?: string }
const ok = <T,>(body: T): Res<T> => ({ status: 200, body })
const conn = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  provider: 'google',
  account_id: `sub-${id}`,
  created_at: '2026-11-01T10:00:00.000Z',
  disconnected_at: null,
  owner_id: ME,
  identity_id: `i-${id}`,
  status: 'active',
  capture_labels: ['INBOX'],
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
    connections?: () => Promise<Res<unknown[]>>
    syncConnection?: (id: string) => Promise<Res<unknown>>
    deleteConnection?: (id: string) => Promise<Res<unknown>>
    connection?: (id: string) => Promise<Res<unknown>>
  } = {},
) => ({
  connections: vi.fn(over.connections ?? (async () => ok([conn('amy'), conn('bob', { owner_id: 'other' })]))),
  disconnectedConnections: vi.fn(async () => ok([])),
  connectionPurges: vi.fn(async () => ok([])),
  identityAddress: vi.fn(async (id: string) => ok(`${id.slice(2)}@x.test`)),
  authorizeGmail: vi.fn(),
  syncConnection: vi.fn(over.syncConnection ?? (async () => ({ status: 202, body: { requested_at: 't' } }))),
  deleteConnection: vi.fn(over.deleteConnection ?? (async () => ({ status: 204, body: null }))),
  connection: vi.fn(over.connection ?? (async () => ok(conn(CID, { identity_id: 'i-cid' })))),
  updateConnection: vi.fn(),
})
const show = (api: ReturnType<typeof fakeApi>, scopes: string[] = RW, navigate = vi.fn()) => {
  render(<AccountsPage api={api as never} userId={ME} workspaceRole="member" scopes={scopes} navigate={navigate} />)
  return navigate
}
const rowOf = (address: string) => screen.getByText(address).closest('li') as HTMLElement
// #916: a row's actions sit behind its menu button, Reconnect excepted; these reach them the way a person does.
const actionsOf = (address: string) => within(rowOf(address)).getByRole('button', { name: `Actions: ${address}` })
const choose = async (address: string, item: string, user = userEvent.setup()) => {
  await user.click(actionsOf(address))
  await user.click(await screen.findByRole('menuitem', { name: item }))
  return user
}
const menuOf = async (address: string) => {
  const user = userEvent.setup()
  await user.click(actionsOf(address))
  const items = (await screen.findAllByRole('menuitem')).map((i) => ({
    label: i.textContent,
    href: i.getAttribute('href'),
    destructive: i.getAttribute('data-variant') === 'destructive',
  }))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  return items
}
const noViolations = async () => {
  const results = await axe.run(
    { include: [document.body], exclude: [['[data-aria-hidden]']] },
    { rules: { 'color-contrast': { enabled: false } } },
  )
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`)).toEqual([])
}
const deferred = <T,>() => {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

describe('row actions render by the matrix (group 1: P4), in each row’s menu (#916)', () => {
  it("a writer: own active row's menu has Settings (a link), Sync now, Disconnect and Remove (destructive); another member's has the first three", async () => {
    show(fakeApi())
    await screen.findByText('amy@x.test')
    for (const [address, id] of [
      ['amy@x.test', 'amy'],
      ['bob@x.test', 'bob'],
    ] as const) {
      const row = within(rowOf(address))
      // The row shows one menu button and no action buttons or links of its own.
      expect(row.getAllByRole('button')).toEqual([actionsOf(address)])
      expect(actionsOf(address).getAttribute('aria-haspopup')).toBe('menu')
      expect(row.queryByRole('link')).toBeNull()
      expect(await menuOf(address)).toEqual([
        { label: 'Settings', href: `/app/accounts?connection=${id}`, destructive: false },
        { label: 'Sync now', href: null, destructive: false },
        { label: 'Disconnect', href: null, destructive: true },
        // [[CHN861]] 861.2: Remove is the mailbox owner's (or a workspace owner's), so it is on the member's own row only.
        ...(id === 'amy' ? [{ label: 'Remove mailbox and mail', href: null, destructive: true }] : []),
      ])
    }
  })

  it("a non-active row has no Sync now; an own one has Reconnect as a visible button beside the menu, another member's has none", async () => {
    show(
      fakeApi({
        connections: async () =>
          ok([conn('amy', { status: 'reauth_required' }), conn('bob', { owner_id: 'o', status: 'suspended' })]),
      }),
    )
    await screen.findByText('amy@x.test')
    expect(screen.getAllByRole('button', { name: /^Reconnect/ })).toHaveLength(1)
    expect(
      within(rowOf('amy@x.test'))
        .getAllByRole('button')
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual(['Reconnect: amy@x.test', 'Actions: amy@x.test'])
    expect((await menuOf('amy@x.test')).map((i) => i.label)).toEqual([
      'Settings',
      'Disconnect',
      'Remove mailbox and mail',
    ])
    expect((await menuOf('bob@x.test')).map((i) => i.label)).toEqual(['Settings', 'Disconnect'])
    expect(within(rowOf('bob@x.test')).getAllByRole('button')).toEqual([actionsOf('bob@x.test')])
  })

  it('a reader gets Settings only', async () => {
    show(fakeApi(), ['connections:read'])
    await screen.findByText('amy@x.test')
    for (const address of ['amy@x.test', 'bob@x.test'])
      expect((await menuOf(address)).map((i) => i.label)).toEqual(['Settings'])
    expect(screen.queryByRole('button', { name: /^(Sync now|Disconnect|Reconnect)/ })).toBeNull()
  })

  it('Settings in the menu is a link that navigates to the settings view', async () => {
    show(fakeApi())
    await screen.findByText('amy@x.test')
    await userEvent.setup().click(actionsOf('amy@x.test'))
    const settings = await screen.findByRole('menuitem', { name: 'Settings' })
    expect(settings.tagName).toBe('A')
    expect(settings.getAttribute('href')).toBe('/app/accounts?connection=amy')
  })
})

describe('Disconnect (group 5: D8, P6)', () => {
  const open = (address = 'amy@x.test') => choose(address, 'Disconnect')

  it("opens the dialog with D8's texts and focus on Cancel; the extra line only on another member's mailbox", async () => {
    show(fakeApi())
    await screen.findByText('amy@x.test')
    await open()
    const dialog = await screen.findByRole('alertdialog', { name: 'Disconnect amy@x.test?' })
    expect(dialog.textContent).toContain(
      'Vibase stops reading this mailbox and forgets its sign-in. Mail already captured stays in the CRM. You can connect it again later.',
    )
    expect(dialog.textContent).not.toContain("This is another member's mailbox.")
    expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(within(dialog).getByRole('button', { name: 'Disconnect' })).toBeTruthy()
    await noViolations()
    await userEvent.setup().keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    // #916: closing the dialog returns focus to the row's menu button it was opened from.
    await waitFor(() => expect(document.activeElement).toBe(actionsOf('amy@x.test')))
    await open('bob@x.test')
    expect((await screen.findByRole('alertdialog')).textContent).toContain("This is another member's mailbox.")
  })

  it('Cancel makes no call', async () => {
    const api = fakeApi()
    show(api)
    await screen.findByText('amy@x.test')
    const user = await open()
    await user.click(await screen.findByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(api.deleteConnection).not.toHaveBeenCalled()
  })

  it('confirm: 204 closes it, reads the list again and shows "Disconnected <address>." politely', async () => {
    let reads = 0
    const api = fakeApi({
      connections: async () => {
        reads++
        return ok(reads === 1 ? [conn('amy'), conn('bob', { owner_id: 'o' })] : [conn('bob', { owner_id: 'o' })])
      },
    })
    show(api)
    await screen.findByText('amy@x.test')
    const user = await open()
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }))
    const note = await screen.findByText('Disconnected amy@x.test.')
    expect(note.closest('[role="status"]')).toBeTruthy()
    expect(api.deleteConnection).toHaveBeenCalledExactlyOnceWith('amy')
    expect(api.connections).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(screen.queryByText('amy@x.test')).toBeNull()
  })

  it('a 404 on delete is the same as success', async () => {
    const api = fakeApi({ deleteConnection: async () => ({ status: 404, body: null, code: 'not_found' }) })
    show(api)
    await screen.findByText('amy@x.test')
    const user = await open()
    await user.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: 'Disconnect' }))
    expect(await screen.findByText('Disconnected amy@x.test.')).toBeTruthy()
    expect(screen.queryByRole('alertdialog')).toBeNull()
  })

  it('another failure keeps the dialog open with the error', async () => {
    const api = fakeApi({ deleteConnection: async () => ({ status: 500, body: null, code: 'internal' }) })
    show(api)
    await screen.findByText('amy@x.test')
    const user = await open()
    const dialog = await screen.findByRole('alertdialog')
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }))
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(/Could not disconnect/)
    expect(screen.getByRole('alertdialog')).toBeTruthy()
    expect(screen.queryByText('Disconnected amy@x.test.')).toBeNull()
  })

  it('from the settings view a 204 navigates to /accounts and nothing is carried', async () => {
    history.replaceState(null, '', `/app/accounts?connection=${CID}`)
    const api = fakeApi()
    const navigate = show(api)
    await screen.findByRole('heading', { level: 1, name: 'cid@x.test' })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Disconnect' }))
    const dialog = await screen.findByRole('alertdialog', { name: 'Disconnect cid@x.test?' })
    await user.click(within(dialog).getByRole('button', { name: 'Disconnect' }))
    await waitFor(() => expect(navigate).toHaveBeenCalledExactlyOnceWith('/app/accounts'))
    expect(api.deleteConnection).toHaveBeenCalledExactlyOnceWith(CID)
  })
})

describe('Sync now (group 5: D9, P5)', () => {
  const click = async (address = 'amy@x.test') => {
    await choose(address, 'Sync now')
  }
  const statusOf = (address: string) =>
    within(rowOf(address))
      .queryAllByRole('status')
      .map((s) => s.textContent)
      .join(' ')

  it('202 shows "Sync requested. New mail appears shortly." on that row only, in a polite status', async () => {
    const api = fakeApi()
    show(api)
    await screen.findByText('amy@x.test')
    await click()
    await waitFor(() => expect(statusOf('amy@x.test')).toContain('Sync requested. New mail appears shortly.'))
    expect(statusOf('bob@x.test')).not.toContain('Sync requested')
    expect(screen.getAllByText('Sync requested. New mail appears shortly.')).toHaveLength(1)
    expect(api.syncConnection).toHaveBeenCalledExactlyOnceWith('amy')
    expect(api.connections).toHaveBeenCalledTimes(1)
  })

  it.each([
    [409, 'connection_inactive'],
    [404, 'not_found'],
  ])('%s %s reads the list again', async (status, code) => {
    const api = fakeApi({ syncConnection: async () => ({ status, body: null, code }) })
    show(api)
    await screen.findByText('amy@x.test')
    await click()
    await waitFor(() => expect(api.connections).toHaveBeenCalledTimes(2))
    await screen.findByText('amy@x.test')
  })

  it("503 shows the server's message on the row", async () => {
    const api = fakeApi({
      syncConnection: async () => ({
        status: 503,
        body: null,
        code: 'sync_unavailable',
        message: 'the sync request was recorded but the run could not be started',
      }),
    })
    show(api)
    await screen.findByText('amy@x.test')
    await click()
    await waitFor(() =>
      expect(statusOf('amy@x.test')).toContain('the sync request was recorded but the run could not be started'),
    )
  })

  it('501 says Gmail is not set up and an owner sets it up on Connected accounts, on that row', async () => {
    const api = fakeApi({ syncConnection: async () => ({ status: 501, body: null, code: 'provider_not_configured' }) })
    show(api)
    await screen.findByText('amy@x.test')
    await click()
    await waitFor(() =>
      expect(statusOf('amy@x.test')).toContain(
        'Gmail is not set up on this instance. An owner sets it up on Connected accounts.',
      ),
    )
    expect(statusOf('amy@x.test')).not.toMatch(/operator|setup guide/)
    expect(statusOf('bob@x.test')).not.toContain('not set up')
  })

  it('a second click while the request runs sends no second call', async () => {
    const d = deferred<Res<unknown>>()
    const api = fakeApi({ syncConnection: () => d.promise })
    show(api)
    await screen.findByText('amy@x.test')
    const user = await choose('amy@x.test', 'Sync now')
    await choose('amy@x.test', 'Sync now', user)
    expect(api.syncConnection).toHaveBeenCalledTimes(1)
    d.resolve({ status: 202, body: { requested_at: 't' } })
    await waitFor(() => expect(statusOf('amy@x.test')).toContain('Sync requested'))
  })

  it('axe: the populated list with actions and an outcome', async () => {
    show(fakeApi())
    await screen.findByText('amy@x.test')
    await click()
    await waitFor(() => expect(statusOf('amy@x.test')).toContain('Sync requested'))
    await noViolations()
  })
})

// [[UI832]] ([[UI827]] D7, D9): the label on the rendered page, and no re-read of the list.
describe('a syncing row (UI827 D7, D9)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('shows Syncing…, keeps it after Sync now, and reads the list only on load', async () => {
    // Installed before the render, so a timer the page might start is a fake one.
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const api = fakeApi({
      connections: async () => ok([conn('amy', { syncing: true }), conn('bob', { syncing: false })]),
    })
    show(api)
    await screen.findByText('amy@x.test')
    const amy = () => within(rowOf('amy@x.test'))
    expect(amy().getByText('Syncing…')).toBeTruthy()
    expect(amy().queryByText('Not synced yet')).toBeNull()
    expect(within(rowOf('bob@x.test')).queryByText('Syncing…')).toBeNull()
    expect(within(rowOf('bob@x.test')).getByText('Not synced yet')).toBeTruthy()

    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
    await choose('amy@x.test', 'Sync now', user)
    await act(() => vi.advanceTimersByTimeAsync(10 * 60_000))

    expect(api.syncConnection).toHaveBeenCalledExactlyOnceWith('amy')
    expect(api.connections).toHaveBeenCalledTimes(1)
    expect(amy().getByText('Sync requested. New mail appears shortly.')).toBeTruthy()
    expect(amy().getByText('Syncing…')).toBeTruthy()
  })
})
