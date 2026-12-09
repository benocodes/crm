// @vitest-environment happy-dom
import axe from 'axe-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AccountsPage } from './accounts.js'

// [[CHN861]] groups 2 and 3 ([[CHN857]] D22): the Remove dialog and the row's status over a fake Api.
const ME = 'user-me'
const RW = ['connections:read', 'connections:write']
const DISCONNECTED = '2026-12-03T10:00:00.000Z'
const LONG = 'This can take a while for a large mailbox. You can leave this page.'
const BODY =
  'This disconnects the mailbox if it is connected, then deletes from Vibase the mail only this mailbox brought: its messages, threads, attachments and their history. Contacts, notes, deals, tasks and mail another mailbox also has stay. This cannot be undone.'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  history.replaceState(null, '', '/app/accounts')
})
beforeEach(() => history.replaceState(null, '', '/app/accounts'))

type Res<T> = { status: number; body: T | null; code?: string; noToken?: true }
const ok = <T,>(body: T, status = 200): Res<T> => ({ status, body })
const conn = (id: string, over: Record<string, unknown> = {}) => ({
  id,
  provider: 'google',
  account_id: `sub-${id}`,
  owner_id: ME,
  identity_id: `i-${id}`,
  status: 'active',
  created_at: '2026-12-01T10:00:00.000Z',
  disconnected_at: null as string | null,
  last_synced_at: null,
  last_error_code: null,
  ...over,
})
const purge = (account: string, over: Record<string, unknown> = {}) => ({
  id: `p-${account}`,
  provider: 'google',
  account_id: `sub-${account}`,
  status: 'queued',
  counts: null,
  created_at: '2026-12-04T09:00:00.000Z',
  finished_at: null as string | null,
  ...over,
})
const COUNTS = {
  messages_removed: 3,
  messages_detached: 0,
  threads_removed: 3,
  interactions_removed: 3,
  files_removed: 1,
  objects_deleted: 7,
  events_scrubbed: 12,
  links_removed: 0,
  requests_detached: 0,
}
const donePurge = (account: string, finished_at = '2026-12-04T09:30:00.000Z') =>
  purge(account, { status: 'done', counts: COUNTS, finished_at })
const RETRYING = 'The last attempt failed. Vibase retries automatically.'
const FAILURE = {
  code: 'object_store',
  at: '2026-12-04T10:00:00.000Z',
  attempts: 2,
  retry_at: '2026-12-04T10:02:00.000Z',
}
const REMOVED_LINE = 'Deleted 3 messages, 3 threads and 1 attachment.'

/** A mutable server: `purgeConnection` disconnects the row and queues the record, as the real one does. */
function server(
  initial: { live?: ReturnType<typeof conn>[]; gone?: ReturnType<typeof conn>[]; purges?: ReturnType<typeof purge>[] },
  over: {
    purgeConnection?: (id: string, confirm: string) => Promise<Res<unknown>>
    connectionPurge?: (id: string) => Promise<Res<unknown>>
    identityAddress?: (id: string) => Promise<Res<string>>
  } = {},
) {
  let live = initial.live ?? []
  let gone = initial.gone ?? []
  let purges = initial.purges ?? []
  const api = {
    connections: vi.fn(async () => ok(live)),
    disconnectedConnections: vi.fn(async () => ok(gone)),
    connectionPurges: vi.fn(async () => ok(purges)),
    connectionPurge: vi.fn(over.connectionPurge ?? (async (id: string) => ok(purges.find((p) => p.id === id) ?? null))),
    purgeConnection: vi.fn(
      over.purgeConnection ??
        (async (id: string) => {
          const row = [...live, ...gone].find((c) => c.id === id)!
          live = live.filter((c) => c.id !== id)
          gone = [{ ...row, disconnected_at: DISCONNECTED }, ...gone.filter((c) => c.id !== id)]
          const record = purge(id)
          purges = [...purges, record]
          return ok(record, 202)
        }),
    ),
    identityAddress: vi.fn(over.identityAddress ?? (async (id: string) => ok(`${id.slice(2)}@x.test`))),
    authorizeGmail: vi.fn(),
    syncConnection: vi.fn(),
    deleteConnection: vi.fn(),
    connection: vi.fn(),
    updateConnection: vi.fn(),
  }
  return {
    api,
    set: (record: ReturnType<typeof purge>) => {
      purges = [...purges.filter((p) => p.id !== record.id), record]
    },
  }
}
const show = (api: ReturnType<typeof server>['api'], scopes: string[] = RW, role = 'member') =>
  render(<AccountsPage api={api as never} userId={ME} workspaceRole={role} scopes={scopes} />)

const rowOf = (address: string) => screen.getByText(address).closest('li') as HTMLElement
const removeButton = (address: string) =>
  screen.getByRole('button', { name: `Remove mailbox and mail: ${address}` }) as HTMLButtonElement
// #916: a connected row's Remove sits in its row's menu; a disconnected row keeps it as a button on the row.
const menuOf = (address: string) => within(rowOf(address)).queryByRole('button', { name: `Actions: ${address}` })
const menuItemsOf = async (address: string, user = userEvent.setup()) => {
  await user.click(menuOf(address) as HTMLElement)
  const items = (await screen.findAllByRole('menuitem')).map((i) => i.textContent)
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  return items
}
const dialogOf = () => screen.findByRole('alertdialog')
const confirmButton = () =>
  within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove' }) as HTMLButtonElement
const field = () => within(screen.getByRole('alertdialog')).getByRole('textbox') as HTMLInputElement
const openFor = async (address: string, user = userEvent.setup()) => {
  await screen.findByText(address)
  const menu = menuOf(address)
  if (menu) {
    await user.click(menu)
    await user.click(await screen.findByRole('menuitem', { name: 'Remove mailbox and mail' }))
  } else await user.click(removeButton(address))
  await dialogOf()
  return user
}
const noViolations = async () => {
  const results = await axe.run(
    { include: [document.body], exclude: [['[data-aria-hidden]']] },
    { rules: { 'color-contrast': { enabled: false } } },
  )
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`)).toEqual([])
}

describe('the section (D22)', () => {
  it('Disconnected mailboxes is absent without a row, and shown to a reader with no action', async () => {
    const s = server({ live: [conn('amy')] })
    show(s.api)
    await screen.findByText('amy@x.test')
    expect(screen.queryByRole('region', { name: 'Disconnected mailboxes' })).toBeNull()
    cleanup()
    const r = server({ gone: [conn('bob', { disconnected_at: DISCONNECTED })] })
    show(r.api, ['connections:read'])
    const region = await screen.findByRole('region', { name: 'Disconnected mailboxes' })
    expect(within(region).getByText('bob@x.test')).toBeTruthy()
    expect(within(region).queryByRole('button')).toBeNull()
    await noViolations()
  })

  it('a disconnected row offers Remove only, and a workspace owner gets it on another member’s', async () => {
    const s = server({ gone: [conn('bob', { owner_id: 'other', disconnected_at: DISCONNECTED })] })
    show(s.api, RW)
    await screen.findByText('bob@x.test')
    expect(within(rowOf('bob@x.test')).queryByRole('button')).toBeNull()
    cleanup()
    show(s.api, RW, 'owner')
    await screen.findByText('bob@x.test')
    const row = within(rowOf('bob@x.test'))
    expect(row.getAllByRole('button').map((b) => b.textContent)).toEqual(['Remove mailbox and mail'])
    expect(row.queryByRole('link')).toBeNull()
  })

  it('reads one address per listed account, not per row', async () => {
    const s = server({
      live: [conn('amy', { account_id: 'a' })],
      gone: [
        conn('old', { account_id: 'a', disconnected_at: DISCONNECTED }),
        conn('bob', { account_id: 'b', disconnected_at: DISCONNECTED }),
        conn('bo2', { account_id: 'b', created_at: '2026-11-01T10:00:00.000Z', disconnected_at: DISCONNECTED }),
      ],
    })
    show(s.api)
    await screen.findByText('bob@x.test')
    expect(s.api.identityAddress.mock.calls.map((c) => c[0]).sort()).toEqual(['i-amy', 'i-bob'])
  })

  it('a failed disconnected or purge list is the page error', async () => {
    for (const name of ['disconnectedConnections', 'connectionPurges'] as const) {
      const s = server({ live: [conn('amy')] })
      s.api[name].mockImplementation(async () => ({ status: 500, body: null }) as never)
      show(s.api)
      expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy()
      cleanup()
    }
  })
})

describe('the Remove dialog (group 2)', () => {
  it("opens with D22's texts, focus on Cancel, Remove disabled", async () => {
    const s = server({ live: [conn('amy')] })
    show(s.api)
    await openFor('amy@x.test')
    const dialog = screen.getByRole('alertdialog', { name: 'Remove amy@x.test and its mail?' })
    expect(document.getElementById(dialog.getAttribute('aria-describedby') as string)?.textContent).toBe(BODY)
    expect(within(dialog).getByLabelText('Type amy@x.test to confirm')).toBe(field())
    expect(field().type).toBe('text')
    expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeTruthy()
    await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Cancel' })))
    expect(confirmButton().disabled).toBe(true)
    expect(confirmButton().className).toContain('bg-destructive')
    await noViolations()
  })

  it.each([
    ['', true],
    ['amy@x.test ', true],
    [' amy@x.test', true],
    ['amy@x.tes', true],
    ['AMY@X.TEST', false],
    ['amy@x.test', false],
  ])('typed %j: Remove disabled %s', async (typed, disabled) => {
    const s = server({ live: [conn('amy')] })
    show(s.api)
    const user = await openFor('amy@x.test')
    if (typed) await user.type(field(), typed)
    expect(field().value).toBe(typed)
    expect(confirmButton().disabled).toBe(disabled)
  })

  it('a non-ASCII case variant is not a match: Ä for ä stays disabled, A for a enables', async () => {
    const s = server({ live: [conn('amy')] }, { identityAddress: async () => ok('mäx@x.test') })
    show(s.api)
    const user = await openFor('mäx@x.test')
    await user.type(field(), 'mÄx@x.test')
    expect(confirmButton().disabled).toBe(true)
    await user.clear(field())
    await user.type(field(), 'Mäx@X.TEST')
    expect(confirmButton().disabled).toBe(false)
  })

  it('Cancel and Escape send nothing, and reopening starts empty', async () => {
    const s = server({ live: [conn('amy')] })
    show(s.api)
    const user = await openFor('amy@x.test')
    await user.type(field(), 'amy@x.test')
    await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    await openFor('amy@x.test', user)
    expect(field().value).toBe('')
    expect(confirmButton().disabled).toBe(true)
    await user.type(field(), 'amy@x.test')
    await user.keyboard('{Escape}')
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(s.api.purgeConnection).not.toHaveBeenCalled()
  })

  it('Remove sends one request with the value as typed', async () => {
    let finish: (v: Res<unknown>) => void = () => {}
    const s = server({ live: [conn('amy')] }, { purgeConnection: () => new Promise((resolve) => (finish = resolve)) })
    show(s.api)
    const user = await openFor('amy@x.test')
    await user.type(field(), 'AMY@x.Test')
    await user.click(confirmButton())
    await user.click(confirmButton())
    expect(s.api.purgeConnection).toHaveBeenCalledExactlyOnceWith('amy', 'AMY@x.Test')
    finish(ok(purge('amy'), 202))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it.each([
    [
      'confirmation_mismatch',
      400,
      "That is not this mailbox's address. Type it exactly as shown. (confirmation_mismatch)",
    ],
    [
      'not_connection_owner',
      403,
      "Only the mailbox's owner or a workspace owner can remove this mailbox. (not_connection_owner)",
    ],
    [
      'session_required',
      403,
      'Removing a mailbox needs your own sign-in in this browser. Sign out, sign in again and retry. (session_required)',
    ],
    ['user_required', 403, 'Only a person can remove a mailbox, not an agent. (user_required)'],
    ['not_found', 404, 'Vibase no longer has this mailbox. Reload the page to see the current list. (not_found)'],
    ['conflict', 409, 'Could not remove amy@x.test (conflict). Try again.'],
    [undefined, 500, 'Could not remove amy@x.test (500). Try again.'],
    ['network', 0, 'Could not reach Vibase. Check your connection and try again.'],
    ['no token', 401, 'Your sign-in has ended. Sign in again, then retry.'],
  ])('a refusal (%s %s) keeps the dialog open with its words, and Remove usable again', async (code, status, words) => {
    const s = server(
      { live: [conn('amy')] },
      {
        purgeConnection: async () => {
          if (code === 'network') throw new TypeError('Failed to fetch')
          if (code === 'no token') return { status, body: null, noToken: true }
          return { status, body: null, ...(code ? { code } : {}) }
        },
      },
    )
    show(s.api)
    const user = await openFor('amy@x.test')
    await user.type(field(), 'amy@x.test')
    await user.click(confirmButton())
    expect((await within(screen.getByRole('alertdialog')).findByRole('alert')).textContent).toBe(words)
    expect(confirmButton().disabled).toBe(false)
    expect(s.api.connections).toHaveBeenCalledTimes(1)
    await user.click(confirmButton())
    await waitFor(() => expect(s.api.purgeConnection).toHaveBeenCalledTimes(2))
  })
})

describe('the row’s status (group 3)', () => {
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
  const setup = () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    return userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  }
  const submit = async (user: ReturnType<typeof setup>, address = 'amy@x.test') => {
    await openFor(address, user)
    await user.type(field(), address)
    await user.click(confirmButton())
  }
  const disconnected = () => screen.findByRole('region', { name: 'Disconnected mailboxes' })

  it('202 closes the dialog, reads the lists again; the account is Removing… under Disconnected mailboxes', async () => {
    const user = setup()
    const s = server({ live: [conn('amy'), conn('bob')] })
    show(s.api)
    await submit(user)
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    const region = await disconnected()
    const row = within(within(region).getByText('amy@x.test').closest('li') as HTMLElement)
    expect(row.getByText('Removing…')).toBeTruthy()
    expect(row.getByText(LONG)).toBeTruthy()
    expect(row.queryByRole('button')).toBeNull()
    expect(s.api.connections).toHaveBeenCalledTimes(2)
    expect(s.api.disconnectedConnections).toHaveBeenCalledTimes(2)
    expect(s.api.connectionPurges).toHaveBeenCalledTimes(2)
  })

  it('polls to Removed with the counts and no action, without reading the lists again, and then stops', async () => {
    const user = setup()
    const s = server({ live: [conn('amy')] })
    show(s.api)
    await submit(user)
    await screen.findByText('Removing…')
    await advance(2000)
    expect(s.api.connectionPurge).toHaveBeenCalledWith('p-amy')
    expect(screen.getByText('Removing…')).toBeTruthy()
    s.set(purge('amy', { status: 'running' }))
    await advance(4000)
    expect(screen.getByText('Removing…')).toBeTruthy()
    s.set(donePurge('amy'))
    await advance(8000)
    expect(await screen.findByText('Removed')).toBeTruthy()
    expect(screen.getByText(REMOVED_LINE)).toBeTruthy()
    expect(screen.queryByText('Removing…')).toBeNull()
    expect(screen.queryByText(LONG)).toBeNull()
    expect(screen.queryByRole('button', { name: /^Remove mailbox and mail/ })).toBeNull()
    expect(s.api.connections).toHaveBeenCalledTimes(2)
    const polls = s.api.connectionPurge.mock.calls.length
    await advance(10 * 60_000)
    expect(s.api.connectionPurge).toHaveBeenCalledTimes(polls)
  })

  it('backs off from 2 s, doubling to one poll a minute', async () => {
    setup()
    const s = server({ gone: [conn('amy', { disconnected_at: DISCONNECTED })], purges: [purge('amy')] })
    show(s.api)
    await screen.findByText('Removing…')
    const at = async (ms: number, polls: number) => {
      await advance(ms)
      expect(s.api.connectionPurge.mock.calls.length).toBe(polls)
    }
    // shouldAdvanceTime lets real time creep in, so each step stops 500 ms short of the next poll.
    await at(1500, 0)
    await at(600, 1) // 2 s
    await at(3400, 1)
    await at(700, 2) // +4 s
    await at(7400, 2)
    await at(700, 3) // +8 s
    await advance(16_000 + 32_000)
    expect(s.api.connectionPurge.mock.calls.length).toBe(5)
    await at(59_000, 5)
    await at(1100, 6) // capped at 60 s
    await at(59_000, 6)
    await at(1100, 7)
  })

  it('a done record on the first read is Removed with no Removing… step (a small mailbox)', async () => {
    const user = setup()
    const s = server({ live: [conn('amy')] }, {})
    const real = s.api.purgeConnection.getMockImplementation()!
    s.api.purgeConnection.mockImplementation(async (id, confirm) => {
      const r = await real(id, confirm)
      s.set(donePurge('amy'))
      return r
    })
    const seen: string[] = []
    new MutationObserver(() => {
      if (document.body.textContent?.includes('Removing…')) seen.push('removing')
    }).observe(document.body, { subtree: true, childList: true, characterData: true })
    show(s.api)
    await submit(user)
    expect(await screen.findByText('Removed')).toBeTruthy()
    expect(seen).toEqual([])
    await advance(10 * 60_000)
    expect(s.api.connectionPurge).not.toHaveBeenCalled()
  })

  it.each([
    ['a thrown request', async () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 500', async () => ({ status: 500, body: null })],
    ['no token', async () => ({ status: 401, body: null, noToken: true as const })],
  ])('a failed poll (%s) keeps Removing… and tries again', async (_name, failure) => {
    setup()
    const s = server({ gone: [conn('amy', { disconnected_at: DISCONNECTED })], purges: [purge('amy')] })
    s.api.connectionPurge.mockImplementationOnce(failure as never)
    show(s.api)
    await screen.findByText('Removing…')
    await advance(2000)
    expect(s.api.connectionPurge).toHaveBeenCalledTimes(1)
    expect(screen.getByText('Removing…')).toBeTruthy()
    s.set(donePurge('amy'))
    await advance(4000)
    expect(await screen.findByText('Removed')).toBeTruthy()
  })

  it('leaving the page stops polling: no request after unmount', async () => {
    setup()
    const s = server({ gone: [conn('amy', { disconnected_at: DISCONNECTED })], purges: [purge('amy')] })
    const page = show(s.api)
    await screen.findByText('Removing…')
    await advance(2000)
    expect(s.api.connectionPurge).toHaveBeenCalledTimes(1)
    page.unmount()
    await advance(10 * 60_000)
    expect(s.api.connectionPurge).toHaveBeenCalledTimes(1)
  })

  it('leaving while a poll is in flight schedules no further one', async () => {
    setup()
    let answer: (v: Res<unknown>) => void = () => {}
    const s = server(
      { gone: [conn('amy', { disconnected_at: DISCONNECTED })], purges: [purge('amy')] },
      { connectionPurge: () => new Promise((resolve) => (answer = resolve)) },
    )
    const page = show(s.api)
    await screen.findByText('Removing…')
    await advance(2000)
    page.unmount()
    answer(ok(purge('amy')))
    await advance(10 * 60_000)
    expect(s.api.connectionPurge).toHaveBeenCalledTimes(1)
  })

  it('two purges are both polled, and one finishing leaves the other polling', async () => {
    setup()
    const s = server({
      gone: [conn('amy', { disconnected_at: DISCONNECTED }), conn('bob', { disconnected_at: DISCONNECTED })],
      purges: [purge('amy'), purge('bob')],
    })
    show(s.api)
    await screen.findAllByText('Removing…')
    s.set(donePurge('amy'))
    await advance(2000)
    expect(await screen.findByText('Removed')).toBeTruthy()
    expect(within(rowOf('bob@x.test')).getByText('Removing…')).toBeTruthy()
    const before = s.api.connectionPurge.mock.calls.length
    await advance(10_000)
    const after = s.api.connectionPurge.mock.calls.slice(before).map((c) => c[0])
    expect(after.length).toBeGreaterThan(0)
    expect(new Set(after)).toEqual(new Set(['p-bob']))
  })

  it('on load: an unfinished record is Removing… and polls', async () => {
    setup()
    const s = server({
      gone: [conn('amy', { disconnected_at: DISCONNECTED })],
      purges: [purge('amy', { status: 'running' })],
    })
    show(s.api)
    expect(await screen.findByText('Removing…')).toBeTruthy()
    await advance(2000)
    expect(s.api.connectionPurge).toHaveBeenCalledExactlyOnceWith('p-amy')
  })

  it('on load: a failing record shows the line under Removing…; one without a failure does not', async () => {
    setup()
    const s = server({
      gone: [conn('amy', { disconnected_at: DISCONNECTED }), conn('bob', { disconnected_at: DISCONNECTED })],
      purges: [
        purge('amy', { status: 'running', failure: FAILURE }),
        purge('bob', { status: 'running', failure: null }),
      ],
    })
    show(s.api)
    await screen.findAllByText('Removing…')
    expect(within(rowOf('amy@x.test')).getByText(RETRYING)).toBeTruthy()
    expect(within(rowOf('amy@x.test')).getByText(LONG)).toBeTruthy()
    expect(within(rowOf('bob@x.test')).queryByText(RETRYING)).toBeNull()
  })

  it('the line appears and goes on a poll, without a reload, and is not on Removed', async () => {
    const user = setup()
    const s = server({ live: [conn('amy')] })
    show(s.api)
    await submit(user)
    await screen.findByText('Removing…')
    expect(screen.queryByText(RETRYING)).toBeNull()
    s.set(purge('amy', { status: 'running', failure: FAILURE }))
    await advance(2000)
    expect(await screen.findByText(RETRYING)).toBeTruthy()
    expect(screen.getByText('Removing…')).toBeTruthy()
    s.set(purge('amy', { status: 'running', failure: null }))
    await advance(4000)
    await waitFor(() => expect(screen.queryByText(RETRYING)).toBeNull())
    s.set(purge('amy', { status: 'running', failure: FAILURE }))
    await advance(8000)
    expect(await screen.findByText(RETRYING)).toBeTruthy()
    s.set({ ...donePurge('amy'), failure: FAILURE } as never)
    await advance(16000)
    expect(await screen.findByText('Removed')).toBeTruthy()
    expect(screen.queryByText(RETRYING)).toBeNull()
    expect(s.api.connections).toHaveBeenCalledTimes(2)
  })

  it('on load: done after the disconnect is Removed with no action and no poll', async () => {
    setup()
    const s = server({ gone: [conn('amy', { disconnected_at: DISCONNECTED })], purges: [donePurge('amy')] })
    show(s.api)
    expect(await screen.findByText('Removed')).toBeTruthy()
    expect(screen.getByText(REMOVED_LINE)).toBeTruthy()
    expect(screen.queryByRole('button', { name: /^Remove mailbox and mail/ })).toBeNull()
    await advance(10 * 60_000)
    expect(s.api.connectionPurge).not.toHaveBeenCalled()
  })

  it('on load: a done purge older than a later reconnect or disconnect sets nothing', async () => {
    const s = server({
      live: [conn('amy')],
      gone: [conn('bob', { disconnected_at: DISCONNECTED })],
      purges: [donePurge('amy', '2026-12-02T09:00:00.000Z'), donePurge('bob', '2026-12-02T09:00:00.000Z')],
    })
    show(s.api)
    await screen.findByText('bob@x.test')
    expect(screen.queryByText('Removed')).toBeNull()
    expect(await menuItemsOf('amy@x.test')).toContain('Remove mailbox and mail')
    expect(removeButton('bob@x.test')).toBeTruthy()
  })
})
