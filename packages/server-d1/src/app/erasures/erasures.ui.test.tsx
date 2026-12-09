// @vitest-environment happy-dom
import axe from 'axe-core'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router'
import { App } from '../app.js'
import type { AppState } from '../state.js'
import { ErasuresPage } from './erasures.js'
import {
  countsFixture,
  erasureRecord,
  fakeServer,
  ME,
  ok,
  previewFixture,
  refusal,
  type Answer,
} from './fake-server.js'

// [[CORE880]] groups 1 to 5 ([[CORE875]] D26, D30) and [[CORE921]] groups 4 and 5 (D26 as amended, 921.13, 921.38): the erasure page over the real
// `createApi` and a fake server that logs every request. The preview is counts by type: no item, no checkbox, no Keep or Erase mark.
afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

type Server = ReturnType<typeof fakeServer>
const show = (s: Server, role = 'owner') =>
  render(<ErasuresPage api={s.api} userId={ME} workspaceRole={role} formatDate={(iso) => iso.slice(0, 10)} />)
const region = (name: string) => screen.getByRole('region', { name })
const queryRegion = (name: string) => screen.queryByRole('region', { name })
const button = (name: string | RegExp) => screen.getByRole('button', { name }) as HTMLButtonElement
const noViolations = async () => {
  const results = await axe.run(
    { include: [document.body], exclude: [['[data-aria-hidden]']] },
    { rules: { 'color-contrast': { enabled: false } } },
  )
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(' ')}`)).toEqual([])
}
const search = async (user: ReturnType<typeof userEvent.setup>, text: string) => {
  await user.type(screen.getByRole('searchbox', { name: 'Name or email address' }), text)
  await user.click(button('Search'))
}
/** Search P's address, choose the result and wait for the preview. */
const toPreview = async (user = userEvent.setup()) => {
  await search(user, 'ada@x.test')
  await user.click(await screen.findByRole('button', { name: 'Choose: Ada Vanish' }))
  await screen.findByRole('region', { name: 'Will be erased' })
  return user
}
const dialog = () => screen.getByRole('alertdialog')
const confirmField = () => within(dialog()).getByRole('textbox') as HTMLInputElement
const eraseButton = () => within(dialog()).getByRole('button', { name: 'Erase' }) as HTMLButtonElement
const openDialog = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(button('Erase…'))
  await screen.findByRole('alertdialog')
}
const typeConfirm = async (user: ReturnType<typeof userEvent.setup>, text: string) => {
  await user.clear(confirmField())
  if (text !== '') await user.type(confirmField(), text)
}
const confirmErase = async (user: ReturnType<typeof userEvent.setup>, text = 'ada@x.test') => {
  await openDialog(user)
  await typeConfirm(user, text)
  await user.click(eraseButton())
}
const OWNERS_ONLY = 'Only workspace owners can erase a person'
/** The lines of a section's lists, in order. */
const lines = (name: string) =>
  within(region(name))
    .queryAllByRole('listitem')
    .map((li) => li.textContent)
/** D26 as amended: nothing on the page offers a choice of items. */
const noMarks = () => {
  expect(screen.queryAllByRole('checkbox')).toEqual([])
  expect(screen.queryByRole('button', { name: /^(Keep|Erase)\b(?!…)/ })).toBeNull()
  expect(document.body.textContent).not.toMatch(/To review|Keep:|Erase:/)
}
/** D30, the API's own text (921.14; `erasures-real.test.ts` holds the page's copy equal to it). */
const D30 =
  'Left to you: kept records may still mention the person, and Vibase does not search free text for them, so find and remove mentions of them yourself (in notes, tasks, deals, companies, custom fields and the text of kept messages). Delete the person’s data in Gmail and in every other system that feeds Vibase or holds a copy. Mail left in Gmail can be captured again by a later sync or reconnect, and new mail with them is captured as anyone’s. An opt-out on the contact (do not contact) and a blocked-sender entry for their address are erased with them, so they no longer stop mail or sends. A custom record that requires the person’s contact (a required reference, at any depth) is erased with them, and the preview counts them by type.'

describe('who sees it (group 1)', () => {
  const READY: AppState = {
    kind: 'ready',
    who: { name: 'Ann', email: 'ann@x.test', role: 'owner', workspaceName: 'Acme', userId: ME },
    scopes: ['contacts:read', 'contacts:write'],
    manageAccountHref: null,
    connectAgent: { status: 'hidden' },
    connectEmail: { status: 'hidden' },
  }
  const app = (s: Server, role: string) =>
    render(
      <MemoryRouter initialEntries={['/app/erasures']}>
        <App
          state={{ ...READY, who: { ...(READY as any).who, role } } as AppState}
          provider="better-auth"
          origin="https://w.test"
          mcpUrl={null}
          api={s.api as never}
          onCheckAgain={vi.fn()}
          onSignIn={vi.fn()}
          onSignOut={vi.fn()}
          onRetry={vi.fn()}
        />
      </MemoryRouter>,
    )

  it('an owner has the sidebar row, current on the page, and the title', async () => {
    const s = fakeServer()
    app(s, 'owner')
    const nav = screen.getByRole('navigation', { name: 'Workspace' })
    expect(within(nav).getByRole('link', { name: 'Erasures' }).getAttribute('aria-current')).toBe('page')
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Erasures')
    expect(document.title).toBe('Erasures · Vibase')
    await screen.findByText('No erasures yet.')
    expect(s.log.length).toBeGreaterThan(0)
    await noViolations()
  })

  it('a member has no row, reads the owners-only message and the page makes no request at all', async () => {
    const s = fakeServer()
    app(s, 'member')
    const nav = screen.getByRole('navigation', { name: 'Workspace' })
    expect(within(nav).queryByRole('link', { name: 'Erasures' })).toBeNull()
    expect(screen.getByText(OWNERS_ONLY)).toBeTruthy()
    expect(screen.queryByRole('searchbox')).toBeNull()
    await act(async () => void (await new Promise((r) => setTimeout(r, 20))))
    expect(s.calls('GET /meta/v1/erasures')).toEqual([])
    expect(s.log).toEqual([])
    await noViolations()
  })
})

describe('search (group 2)', () => {
  it('an address goes to identities.list with kind=email and the value, then the contact; never identities.resolve', async () => {
    const s = fakeServer()
    show(s)
    await search(userEvent.setup(), '  Ada@X.test ')
    expect(await screen.findByRole('button', { name: 'Choose: Ada Vanish' })).toBeTruthy()
    expect(s.calls('GET /api/v1/identities')).toEqual(['GET /api/v1/identities?kind=email&value=Ada@X.test'])
    expect(s.calls('GET /api/v1/contacts')).toEqual(['GET /api/v1/contacts/c-ada'])
    expect(s.log.filter((l) => l.includes('resolve'))).toEqual([])
    expect(s.log.filter((l) => l.startsWith('POST'))).toEqual([])
  })

  it('a name goes to contacts.list with name ilike, and no identity read', async () => {
    const s = fakeServer()
    show(s)
    await search(userEvent.setup(), 'ada v')
    expect(await screen.findByRole('button', { name: 'Choose: Ada Vanish' })).toBeTruthy()
    expect(s.calls('GET /api/v1/contacts')).toEqual(['GET /api/v1/contacts?name=ilike.*ada+v*&limit=20'])
    expect(s.calls('GET /api/v1/identities')).toEqual([])
    expect(s.log.filter((l) => l.includes('resolve'))).toEqual([])
  })

  it('no match says so; an address no contact holds (our own) lists nobody; more names than shown says so', async () => {
    const s = fakeServer({ identities: () => ok({ data: [], next_cursor: null }) })
    show(s)
    const user = userEvent.setup()
    await search(user, 'no@x.test')
    expect(await screen.findByText('No contact matches.')).toBeTruthy()
    s.handlers.identities = () => ok({ data: [{ id: 'i-own', contact_id: null }], next_cursor: null })
    await user.click(button('Search'))
    await waitFor(() => expect(s.calls('GET /api/v1/identities')).toHaveLength(2))
    expect(screen.getByText('No contact matches.')).toBeTruthy()
    expect(s.calls('GET /api/v1/contacts')).toEqual([])
    s.handlers.contacts = () => ok({ data: [{ id: 'c-n', name: null }], next_cursor: 'more' })
    await user.clear(screen.getByRole('searchbox'))
    await search(user, 'a')
    expect(await screen.findByRole('button', { name: 'Choose: (no name)' })).toBeTruthy()
    expect(screen.getByText('More contacts match: type more of the name.')).toBeTruthy()
  })

  it('a refused search shows the answer’s message', async () => {
    const s = fakeServer({ identities: () => refusal(400, 'invalid_identity', 'not an email address') })
    show(s)
    await search(userEvent.setup(), 'ada@')
    expect((await screen.findByRole('alert')).textContent).toContain('not an email address')
    expect(screen.queryByText('No contact matches.')).toBeNull()
  })
})

describe('a search or preview that fails (group 2)', () => {
  it('an identity whose contact cannot be read, a failed name search and a server not reached each say so', async () => {
    const s = fakeServer({ contact: () => refusal(500, 'internal', 'no contact read') })
    show(s)
    const user = userEvent.setup()
    await search(user, 'ada@x.test')
    expect((await screen.findByRole('alert')).textContent).toContain('no contact read')
    s.handlers.contacts = () => refusal(403, 'insufficient_scope', 'needs contacts:read')
    await user.clear(screen.getByRole('searchbox'))
    await search(user, 'ada')
    expect(await screen.findByText('needs contacts:read')).toBeTruthy()
    s.handlers.contacts = () => {
      throw new Error('offline')
    }
    await user.click(button('Search'))
    expect(await screen.findByText('The search could not be run. Try again.')).toBeTruthy()
  })

  it('a preview that never answers is an error with Retry', async () => {
    const s = fakeServer({
      preview: () => {
        throw new Error('offline')
      },
    })
    show(s)
    const user = userEvent.setup()
    await search(user, 'ada@x.test')
    await user.click(await screen.findByRole('button', { name: 'Choose: Ada Vanish' }))
    expect((await screen.findByRole('alert')).textContent).toContain('could not be reached')
    expect(button('Retry')).toBeTruthy()
  })
})

describe('the preview (group 2)', () => {
  it('choosing a result runs erasures.preview and renders every section, as counts by type', async () => {
    const s = fakeServer()
    show(s)
    await toPreview()
    expect(s.bodies).toEqual([{ path: '/meta/v1/erasures/preview', body: { contact_id: 'c-ada' } }])
    const person = region('The person')
    for (const text of ['Ada Vanish', 'ada@x.test', 'ada.home@y.test']) expect(person.textContent).toContain(text)
    expect(region('Counted as your team').textContent).toContain('me@acme.test')
    const outside = region('Other people in their conversations')
    expect(outside.textContent).toContain('quentin@third.test')
    expect(outside.textContent).toContain('Quentin')
    expect(outside.textContent).toContain('Mark their address as your own')

    // D26: one line per non-zero type, the person's contacts and addresses first, then in the answer's order.
    expect(lines('Will be erased')).toEqual(['Contacts: 1', 'Addresses: 2', 'Conversations: 2', 'Notes: 1'])
    const kept = region('Kept, with them removed')
    expect(kept.textContent).toContain('Kept records may still mention them.')
    expect(lines('Kept, with them removed')).toEqual([
      'Conversations: 3',
      'Logged interactions: 1',
      'Deals: 1',
      'Tasks: 1',
      'Action requests naming them: 2',
      'Action executions naming them: 4',
      'Taken out of what is kept: 5 participant entries, 6 links, 1 blocked-sender entry (the block on their address is erased too, so mail from it is captured again), 7 action requests that stop naming their contact, 2 references set to empty',
    ])
    noMarks()

    expect(region('Before you erase').textContent).toContain(D30)
    expect(region('Before you erase').textContent).toContain('D1 Time Travel')
    expect(screen.queryByRole('region', { name: 'Cannot erase yet' })).toBeNull()
    expect(screen.queryByText(/run first/)).toBeNull()
    expect(button('Erase…').disabled).toBe(false)
    // D26: no reason field, no block choice, no "allow again".
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(document.body.textContent).not.toMatch(/reason for|block them|allow .* again/i)
    await noViolations()
  })

  it('a custom object goes by its name, a type D11 does not list appears once it is not zero, and other jobs that run first are said', async () => {
    const base = countsFixture()
    const s = fakeServer({
      preview: () =>
        ok(
          previewFixture({
            counts: {
              erase: { ...base.erase, contracts__c: 3 },
              keep: { ...base.keep, tags: 2 },
              cleared: { participants: 0, links: 1, blocked_senders: 0, anchored_requests: 0, references_to_null: 0 },
            },
            queued_ahead: { purges: 1, erasures: 2 },
          }),
        ),
    })
    show(s)
    await toPreview()
    expect(lines('Will be erased')).toContain('contracts__c: 3')
    expect(lines('Kept, with them removed')).toContain('Tags: 2')
    expect(lines('Kept, with them removed').at(-1)).toBe('Taken out of what is kept: 1 link')
    expect(screen.getByText('Waiting ahead of it: 1 mailbox removal and 2 erasures. They run first.')).toBeTruthy()
  })

  it('shows each blocker and disables Erase…', async () => {
    const s = fakeServer({
      preview: () =>
        ok(
          previewFixture({
            blockers: {
              archived_references: [{ object: 'contract', field: 'signer', count: 2 }],
              connections: [{ identity_id: 'i-ada', connection_id: 'con-1' }],
            },
          }),
        ),
    })
    show(s)
    await toPreview()
    const blockers = region('Cannot erase yet')
    expect(blockers.textContent).toContain('contract.signer')
    expect(blockers.textContent).toContain('declare it again')
    expect(blockers.textContent).toContain('A mailbox connection uses ada@x.test')
    expect(button('Erase…').disabled).toBe(true)
  })

  it('Back to search leaves the preview without asking for anything', async () => {
    const s = fakeServer()
    show(s)
    const user = await toPreview()
    await user.click(button('Back to search'))
    expect(screen.getByRole('searchbox')).toBeTruthy()
    expect(queryRegion('Will be erased')).toBeNull()
    expect(s.created()).toEqual([])
  })

  it('shows a non-email address with its kind, and says when a section has nothing', async () => {
    const base = previewFixture()
    const s = fakeServer({
      preview: () =>
        ok({
          ...base,
          team: [],
          outside: [
            { identity_id: 'i-x', kind: 'x', value: 'quin', contact_id: null, contact_name: null },
            { identity_id: 'i-g', kind: 'github', value: 'quin', contact_id: null, contact_name: null },
          ],
        }),
    })
    show(s)
    await toPreview()
    const outside = region('Other people in their conversations')
    expect(
      within(outside)
        .getAllByRole('listitem')
        .map((l) => l.textContent),
    ).toEqual(['quin (x)', 'quin (github)'])
    expect(region('Counted as your team').textContent).toContain(
      'None of your own addresses is in their conversations.',
    )
  })

  it('Preview again re-reads and shows the new counts', async () => {
    let n = 0
    const base = countsFixture()
    const s = fakeServer({
      preview: () => ok(previewFixture(++n === 1 ? {} : { counts: { ...base, erase: { ...base.erase, notes: 4 } } })),
    })
    show(s)
    const user = await toPreview()
    await user.click(button('Preview again'))
    await waitFor(() => expect(s.calls('POST /meta/v1/erasures/preview')).toHaveLength(2))
    await waitFor(() => expect(lines('Will be erased')).toContain('Notes: 4'))
  })

  it('a preview 404 says the contact is gone and returns to search', async () => {
    const s = fakeServer({ preview: () => refusal(404, 'not_found', 'no such contact') })
    show(s)
    const user = userEvent.setup()
    await search(user, 'ada@x.test')
    await user.click(await screen.findByRole('button', { name: 'Choose: Ada Vanish' }))
    expect(await screen.findByText('That contact no longer exists. Search again.')).toBeTruthy()
    expect(screen.getByRole('searchbox')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Choose: Ada Vanish' })).toBeNull()
    expect(queryRegion('Will be erased')).toBeNull()
  })

  it('a failed preview shows the error with Retry, which reads it again', async () => {
    let fail = true
    const s = fakeServer({ preview: () => (fail ? refusal(500, 'internal', 'boom') : ok(previewFixture())) })
    show(s)
    const user = userEvent.setup()
    await search(user, 'ada@x.test')
    await user.click(await screen.findByRole('button', { name: 'Choose: Ada Vanish' }))
    expect((await screen.findByRole('alert')).textContent).toContain('boom')
    fail = false
    await user.click(button('Retry'))
    expect(await screen.findByRole('region', { name: 'Will be erased' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })
})

describe('confirm and the request body (group 3)', () => {
  it('focus starts on Cancel and Erase is enabled only by one of their addresses, ASCII case ignored and nothing trimmed', async () => {
    const s = fakeServer()
    show(s)
    const user = await toPreview()
    await openDialog(user)
    expect(document.activeElement).toBe(within(dialog()).getByRole('button', { name: 'Cancel' }))
    expect(within(dialog()).getByLabelText('Type ada@x.test to confirm')).toBe(confirmField())
    expect(eraseButton().disabled).toBe(true)
    for (const [text, enabled] of [
      ['someone@x.test', false],
      [' ada@x.test', false],
      ['ada@x.test ', false],
      ['   ', false],
      ['c-ada', false],
      ['ada@x.test', true],
      ['ADA@X.TEST', true],
      ['Ada.Home@Y.test', true],
    ] as const) {
      await typeConfirm(user, text)
      expect(eraseButton().disabled, JSON.stringify(text)).toBe(!enabled)
    }
    await noViolations()
    await user.click(within(dialog()).getByRole('button', { name: 'Cancel' }))
    expect(s.created()).toEqual([])
    // Reopened, the typed confirmation is gone.
    await openDialog(user)
    expect(confirmField().value).toBe('')
  })

  it('a person with no address confirms with the contact id', async () => {
    const base = previewFixture()
    const s = fakeServer({ preview: () => ok({ ...base, person: { ...base.person, identities: [] } }) })
    show(s)
    const user = await toPreview()
    await openDialog(user)
    expect(within(dialog()).getByLabelText('Type c-ada to confirm')).toBeTruthy()
    await typeConfirm(user, 'ada@x.test')
    expect(eraseButton().disabled).toBe(true)
    await typeConfirm(user, 'C-ADA')
    expect(eraseButton().disabled).toBe(false)
  })

  it('the body is exactly the contact, the text as typed and the shown preview’s counts', async () => {
    const s = fakeServer()
    show(s)
    const user = await toPreview()
    await confirmErase(user, 'ADA@x.test')
    await screen.findByRole('region', { name: 'Erasure' })
    expect(s.created()).toEqual([{ contact_id: 'c-ada', confirm: 'ADA@x.test', expected_counts: countsFixture() }])
    expect(Object.keys(s.created()[0]!)).toEqual(['contact_id', 'confirm', 'expected_counts'])
  })
})

/** The preview after the person changed: a note fewer to erase, a deal more kept. */
function changed() {
  const base = countsFixture()
  return previewFixture({
    counts: { ...base, erase: { ...base.erase, notes: 0 }, keep: { ...base.keep, deals: 2 } },
  })
}

describe('every answer of erasures.create (group 4)', () => {
  const marked = async (create: (body: any) => Answer, preview?: () => Answer) => {
    const s = fakeServer({ create, ...(preview ? { preview } : {}) })
    show(s)
    const user = await toPreview()
    await confirmErase(user)
    return { s, user }
  }
  const closed = () => waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())

  it.each([
    ['a new record', erasureRecord('e-new')],
    [
      'the existing record',
      erasureRecord('e-old', { created_by: 'user-other', created_at: '2026-12-01T00:00:00.000Z' }),
    ],
  ])('202 with %s shows its status and nothing that names the person', async (_name, record) => {
    await marked(() => ok(record, 202))
    const view = await screen.findByRole('region', { name: 'Erasure' })
    expect(view.textContent).toContain('Queued')
    await closed()
    expect(queryRegion('Will be erased')).toBeNull()
    const past = within(region('Past erasures')).getAllByRole('listitem')
    expect(past).toHaveLength(1)
    expect(past[0]!.textContent).toContain(record.created_at.slice(0, 10))
    expect(document.body.textContent).not.toMatch(/Ada|ada@x/i)
    expect(screen.queryByRole('button', { name: /^Choose/ })).toBeNull()
  })

  it('409 preview_changed renders the new counts and clears the typed confirmation; the next request sends them', async () => {
    let n = 0
    const { s, user } = await marked(() => {
      n++
      if (n === 1) return refusal(409, 'preview_changed', 'changed', { preview: changed() })
      return ok(erasureRecord('e-1'), 202)
    })
    await closed()
    expect(await screen.findByText(/Their data changed, so nothing was erased/)).toBeTruthy()
    expect(lines('Will be erased')).not.toContain('Notes: 1')
    expect(lines('Kept, with them removed')).toContain('Deals: 2')
    noMarks()
    // The preview was not read again: the answer carried it.
    expect(s.calls('POST /meta/v1/erasures/preview')).toHaveLength(1)
    await openDialog(user)
    expect(confirmField().value).toBe('')
    expect(eraseButton().disabled).toBe(true)
    await typeConfirm(user, 'ada@x.test')
    await user.click(eraseButton())
    await closed()
    expect(s.created()[1]).toEqual({ contact_id: 'c-ada', confirm: 'ada@x.test', expected_counts: changed().counts })
  })

  it('a 400 validation_error is an error with Retry, like any other refusal', async () => {
    await marked(() => refusal(400, 'validation_error', 'body is not valid'))
    await closed()
    expect((await screen.findByRole('alert')).textContent).toContain('body is not valid')
    expect(button('Retry')).toBeTruthy()
  })

  it('400 confirmation_mismatch says so at the field and changes nothing else', async () => {
    const { s } = await marked(() => refusal(400, 'confirmation_mismatch', 'confirm must be an address'))
    await waitFor(() => expect(confirmField().getAttribute('aria-invalid')).toBe('true'))
    const field = confirmField()
    const described = document.getElementById(field.getAttribute('aria-describedby')!)!
    expect(described.textContent).toContain('That is not one of their addresses')
    expect(field.value).toBe('ada@x.test')
    expect(within(dialog()).queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    expect(s.calls('POST /meta/v1/erasures/preview')).toHaveLength(1)
  })

  it.each(['contact_merged', 'archived_reference', 'identity_in_use'])(
    '409 %s shows the answer’s message in the dialog, which stays open',
    async (code) => {
      const message = `the server's words about ${code}`
      await marked(() => refusal(409, code, message))
      expect((await within(dialog()).findByRole('alert')).textContent).toContain(message)
      expect(confirmField().value).toBe('ada@x.test')
      expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
    },
  )

  it.each([
    [403, 'owner_required', 'only an owner of the workspace may do this'],
    [500, 'internal', 'something broke'],
  ])(
    '%s is an error with Retry, which reads again and never sends the erasure by itself',
    async (status, code, message) => {
      const { s, user } = await marked(() => refusal(status, code, message))
      await closed()
      expect((await screen.findByRole('alert')).textContent).toContain(message)
      const lists = s.calls('GET /meta/v1/erasures').length
      await user.click(button('Retry'))
      await waitFor(() => expect(s.calls('POST /meta/v1/erasures/preview')).toHaveLength(2))
      await waitFor(() => expect(s.calls('GET /meta/v1/erasures').length).toBeGreaterThan(lists))
      await screen.findByRole('region', { name: 'Will be erased' })
      expect(screen.queryByRole('alert')).toBeNull()
      expect(s.created()).toHaveLength(1)
    },
  )

  it('a request that never answers is an error with Retry too', async () => {
    await marked(() => {
      throw new Error('offline')
    })
    await closed()
    expect((await screen.findByRole('alert')).textContent).toContain('could not be reached')
    expect(button('Retry')).toBeTruthy()
  })
})

describe('status and past erasures (group 5)', () => {
  const setup = () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    return userEvent.setup({ advanceTimers: vi.advanceTimersByTime })
  }
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms))
  const queued = async (get: () => Answer) => {
    const s = fakeServer({ get })
    const view = show(s)
    const user = setup()
    await toPreview(user)
    await confirmErase(user)
    await screen.findByRole('region', { name: 'Erasure' })
    return { s, user, view }
  }
  const gets = (s: Server) => s.calls('GET /meta/v1/erasures/e-1').length
  const status = () => region('Erasure').textContent!

  it('polls erasures.get on 2 s doubling to 60 s and stops on done, which shows D30’s reminder', async () => {
    let done = false
    const { s } = await queued(() =>
      ok(erasureRecord('e-1', done ? { status: 'done', finished_at: '2026-12-05T10:05:00.000Z' } : {})),
    )
    expect(status()).not.toContain(D30)
    expect(gets(s)).toBe(0)
    let n = 0
    for (const wait of [2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
      await advance(wait - 500)
      expect(gets(s), `before ${wait}`).toBe(n)
      await advance(500)
      expect(gets(s), `after ${wait}`).toBe(++n)
    }
    done = true
    await advance(60000)
    expect(status()).toContain('Done')
    expect(status()).toContain(D30)
    expect(within(region('Past erasures')).getByRole('listitem').textContent).toContain('Done')
    const total = gets(s)
    await advance(600_000)
    expect(gets(s)).toBe(total)
  })

  it('a failed or thrown poll changes nothing and the next one tries again; leaving the page stops it', async () => {
    let n = 0
    const { s, view } = await queued(() => {
      n++
      if (n === 1) return refusal(500, 'internal', 'boom')
      if (n === 2) throw new Error('offline')
      return ok(erasureRecord('e-1'))
    })
    await advance(2000)
    await advance(4000)
    expect(status()).toContain('Queued')
    expect(screen.queryByRole('alert')).toBeNull()
    await advance(8000)
    expect(gets(s)).toBe(3)
    view.unmount()
    await advance(600_000)
    expect(gets(s)).toBe(3)
  })

  const RETRYING = 'The last attempt failed. Vibase retries automatically.'
  const FAILURE = {
    code: 'object_store',
    at: '2026-12-05T10:00:00.000Z',
    attempts: 3,
    retry_at: '2026-12-05T10:04:00.000Z',
  }

  it('the followed erasure shows the line under its status on a poll, without a reload, and not once done ([[CORE932]] D12)', async () => {
    let record: Record<string, unknown> = {}
    const { s } = await queued(() => ok(erasureRecord('e-1', record)))
    expect(status()).not.toContain(RETRYING)
    record = { failure: FAILURE }
    await advance(2000)
    await waitFor(() => expect(status()).toContain(RETRYING))
    expect(status()).toContain('Queued')
    // the past row of the same record says it too
    expect(within(region('Past erasures')).getByRole('listitem').textContent).toContain(RETRYING)
    record = { failure: null }
    await advance(4000)
    await waitFor(() => expect(status()).not.toContain(RETRYING))
    record = { status: 'done', finished_at: '2026-12-05T10:05:00.000Z', failure: FAILURE }
    await advance(8000)
    await waitFor(() => expect(status()).toContain('Done'))
    expect(status()).not.toContain(RETRYING)
    expect(within(region('Past erasures')).getByRole('listitem').textContent).not.toContain(RETRYING)
    expect(gets(s)).toBeGreaterThan(2)
    // no new action: the buttons are the ones it had
    expect(
      within(region('Erasure'))
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Erase another person'])
  })

  it('past rows: a queued record with a failure shows the line; a done one and a queued one without do not', async () => {
    const s = fakeServer({
      list: () =>
        ok({
          data: [
            erasureRecord('e-2', { created_at: '2026-12-04T00:00:00.000Z', failure: FAILURE }),
            erasureRecord('e-3', { created_at: '2026-12-03T00:00:00.000Z', failure: null }),
            erasureRecord('e-4', { created_at: '2026-12-02T00:00:00.000Z', status: 'done', failure: FAILURE }),
            erasureRecord('e-5', { created_at: '2026-12-01T00:00:00.000Z' }),
          ],
          next_cursor: null,
        }),
    })
    show(s)
    const list = await screen.findByRole('list', { name: 'Past erasures' })
    const rows = within(list).getAllByRole('listitem')
    expect(rows.map((r) => r.textContent!.includes(RETRYING))).toEqual([true, false, false, false])
  })

  it('Erase another person goes back to an empty search, and the next preview opens no dialog by itself', async () => {
    const { s, user } = await queued(() => ok(erasureRecord('e-1')))
    await user.click(button('Erase another person'))
    expect((screen.getByRole('searchbox') as HTMLInputElement).value).toBe('')
    expect(queryRegion('Erasure')).toBeNull()
    await toPreview(user)
    await act(async () => void (await vi.advanceTimersByTimeAsync(50)))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    expect(s.created()).toHaveLength(1)
  })

  it('the past list reads the newest 50 and shows date, who and status, nothing naming a person', async () => {
    const s = fakeServer({
      list: () =>
        ok({
          data: [
            erasureRecord('e-2', { created_at: '2026-12-04T00:00:00.000Z', status: 'done' }),
            erasureRecord('e-3', {
              created_at: '2026-12-03T00:00:00.000Z',
              created_by: 'user-other',
              status: 'done',
            }),
          ],
          next_cursor: 'more',
        }),
    })
    show(s)
    const list = await screen.findByRole('list', { name: 'Past erasures' })
    expect(s.calls('GET /meta/v1/erasures')).toEqual(['GET /meta/v1/erasures?sort=created_at&order=desc&limit=50'])
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['2026-12-04DoneYou', '2026-12-03DoneAnother owner'])
    await noViolations()
  })

  it('an unfinished erasure in the past list is followed to done too', async () => {
    setup()
    const s = fakeServer({
      list: () => ok({ data: [erasureRecord('e-9')], next_cursor: null }),
      get: () => ok(erasureRecord('e-9', { status: 'done' })),
    })
    show(s)
    const list = await screen.findByRole('list', { name: 'Past erasures' })
    await advance(2000)
    expect(within(list).getByRole('listitem').textContent).toContain('Done')
  })

  it('an unreadable past list says so and Retry reads it again', async () => {
    let fail = true
    const s = fakeServer({
      list: () => (fail ? refusal(500, 'internal', 'boom') : ok({ data: [], next_cursor: null })),
    })
    show(s)
    expect(await screen.findByText('Past erasures could not be read.')).toBeTruthy()
    fail = false
    await userEvent.setup().click(button('Retry'))
    expect(await screen.findByText('No erasures yet.')).toBeTruthy()
  })
})

// [[CORE921]] group 5 (921.38): the page has one line per type whatever the counts, so a person with 2,000 conversations gets a page as short as one with two.
describe('usability at real size (921.38)', () => {
  /** Twelve types on each side, every count `n`. */
  const sized = (n: number) =>
    previewFixture({
      counts: {
        erase: Object.fromEntries(
          [
            'contacts',
            'identities',
            'threads',
            'interactions',
            'notes',
            'tasks',
            'a__c',
            'b__c',
            'c__c',
            'd__c',
            'e__c',
            'f__c',
          ].map((t) => [t, t === 'threads' ? n * 1000 : n]),
        ),
        keep: Object.fromEntries(
          [
            'threads',
            'interactions',
            'deals',
            'companies',
            'notes',
            'tasks',
            'action_requests',
            'action_executions',
            'a__c',
            'b__c',
            'tags',
            'files',
          ].map((t) => [t, t === 'threads' ? n * 750 : t === 'deals' ? n * 150 : n]),
        ),
        cleared: { participants: n, links: n, blocked_senders: n, anchored_requests: n, references_to_null: n },
      },
    })
  const shownAt = async (n: number) => {
    cleanup()
    show(fakeServer({ preview: () => ok(sized(n)) }))
    await toPreview()
    return {
      erased: lines('Will be erased'),
      kept: lines('Kept, with them removed'),
      elements: document.body.querySelectorAll('*').length,
    }
  }

  it('2,000 conversations to erase, 1,500 kept and 300 deals take as many lines and elements as 2, 1.5 and 0.3 of them', async () => {
    const small = await shownAt(2)
    const large = await shownAt(2000)
    expect(large.erased).toHaveLength(12)
    expect(large.kept).toHaveLength(13)
    expect([small.erased.length, small.kept.length]).toEqual([large.erased.length, large.kept.length])
    // No element per counted record: the page is the same size.
    expect(large.elements).toBe(small.elements)
    // Numbers are grouped.
    expect(large.erased).toContain('Conversations: 2,000,000')
    expect(large.kept).toContain('Conversations: 1,500,000')
    expect(large.kept).toContain('Deals: 300,000')
    expect(large.erased).toContain('Notes: 2,000')
    // Erase… is reached past the counts' lines only: the sections before it hold the same elements at any size.
    expect(button('Erase…').disabled).toBe(false)
    noMarks()
  })

  it('Erase stays disabled while a blocker stands, whatever the counts', async () => {
    const s = fakeServer({
      preview: () =>
        ok({
          ...sized(2000),
          blockers: { archived_references: [{ object: 'a__c', field: 'who', count: 9 }], connections: [] },
        }),
    })
    show(s)
    await toPreview()
    expect(button('Erase…').disabled).toBe(true)
  })
})
