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
  erasureRecord,
  fakeServer,
  ME,
  ok,
  previewFixture,
  refusal,
  type Answer,
  type PreviewFixture,
} from './fake-server.js'

// [[CORE880]] groups 1 to 5 ([[CORE875]] D26, D30): the erasure page over the real `createApi` and a fake server that logs every request.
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
const box = (name: string) => screen.getByRole('checkbox', { name }) as HTMLInputElement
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
const D30 =
  'Vibase does not search your notes, deals or messages for their name: find and remove mentions of them yourself. Also delete their data in Gmail and your other systems; mail left there can come back. Their do-not-contact setting and any block on their address are erased with them, and so is every custom record that requires their contact.'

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
  it('choosing a result runs erasures.preview and renders every section', async () => {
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

    const erase = region('Will be erased')
    for (const text of ['Contacts', 'Notes', 'Conversations', 'Call her back', 'Only us', '(no title)'])
      expect(erase.textContent).toContain(text)
    expect(erase.textContent).toContain('Participant entries removed: 5')
    expect(erase.textContent).toContain('Links removed: 6')
    expect(erase.textContent).toContain('Blocked-sender entries: 1. Their block is erased too')
    expect(erase.textContent).toContain('Action requests that stop naming their contact: 7')
    // Keep on erase items that may be kept, and only those.
    expect(
      within(erase)
        .getAllByRole('checkbox')
        .map((c) => c.getAttribute('aria-label')),
    ).toEqual(['Keep: Call her back', 'Keep: Only us', 'Keep: (no title)'])

    const kept = region('Kept')
    expect(kept.textContent).toContain('Conversations with others: 3')
    expect(kept.textContent).toContain('Logged interactions with others: 1')
    expect(kept.textContent).toContain('Action requests naming them: 2')
    expect(kept.textContent).toContain('Action executions naming them: 4')

    const review = region('To review')
    for (const text of ['Big deal', 'Re: lunch', 'Referenced task', 'they took part', 'linked to them'])
      expect(review.textContent).toContain(text)
    // Erase only where the preview marks the item erasable.
    expect(
      within(review)
        .getAllByRole('checkbox')
        .map((c) => c.getAttribute('aria-label')),
    ).toEqual(['Erase: Re: lunch'])
    const row = (title: string) => within(review).getByText(title).closest('li') as HTMLElement
    expect(row('Big deal').textContent).toContain('Edit or delete it yourself')
    expect(row('Referenced task').textContent).toContain('Another record refers to it, so it stays.')
    expect(row('Referenced task').textContent).not.toContain('Edit or delete it yourself')

    expect(region('Before you erase').textContent).toContain(D30)
    expect(region('Before you erase').textContent).toContain('D1 Time Travel')
    expect(screen.queryByRole('region', { name: 'Cannot erase yet' })).toBeNull()
    expect(screen.queryByText(/run first/)).toBeNull()
    expect(screen.queryByText(/Only the first/)).toBeNull()
    expect(button('Erase…').disabled).toBe(false)
    // D26: no reason field, no block choice, no "allow again".
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(document.body.textContent).not.toMatch(/reason for|block them|allow .* again/i)
    await noViolations()
  })

  it('says when a type or the review list is cut, and when other jobs run first', async () => {
    const base = previewFixture()
    const s = fakeServer({
      preview: () =>
        ok({
          ...base,
          erase: base.erase.map((l) => (l.type === 'threads' ? { ...l, truncated: true } : l)),
          review: base.review.map((l) => (l.type === 'messages' ? { ...l, truncated: true } : l)),
          review_truncated: true,
          counts: { ...base.counts, erase_threads: 502, review_messages: 501, blocked_senders: 0 },
          queued_ahead: { purges: 1, erasures: 2 },
        }),
    })
    show(s)
    await toPreview()
    expect(region('Will be erased').textContent).toContain(
      'Only the first 2 of 502 are listed; the others are erased too.',
    )
    expect(region('To review').textContent).toContain('Only the first 1 of 501 are listed; the others stay.')
    expect(region('To review').textContent).toContain('Not every record to review is listed.')
    expect(screen.getByText('Waiting ahead of it: 1 mailbox removal and 2 erasures. They run first.')).toBeTruthy()
    expect(region('Will be erased').textContent).not.toContain('Blocked-sender')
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
          review: [],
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
    expect(region('To review').textContent).toContain('Nothing to review.')
  })

  it('Preview again re-reads and the marks are reset', async () => {
    const s = fakeServer()
    show(s)
    const user = await toPreview()
    await user.click(box('Keep: Only us'))
    await user.click(box('Erase: Re: lunch'))
    await user.click(button('Preview again'))
    await waitFor(() => expect(s.calls('POST /meta/v1/erasures/preview')).toHaveLength(2))
    await screen.findByRole('region', { name: 'Will be erased' })
    expect(box('Keep: Only us').checked).toBe(false)
    expect(box('Erase: Re: lunch').checked).toBe(false)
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

  it('the body is the contact, the text as typed, exactly the marks and the shown preview’s counts', async () => {
    const s = fakeServer()
    show(s)
    const user = await toPreview()
    await user.click(box('Keep: Call her back'))
    await user.click(box('Keep: Only us'))
    await user.click(box('Keep: Only us'))
    await user.click(box('Keep: (no title)'))
    await user.click(box('Erase: Re: lunch'))
    await confirmErase(user, 'ADA@x.test')
    await screen.findByRole('region', { name: 'Erasure' })
    expect(s.created()).toEqual([
      {
        contact_id: 'c-ada',
        confirm: 'ADA@x.test',
        keep: [
          { type: 'notes', id: 'n-1' },
          { type: 'threads', id: 't-2' },
        ],
        erase: [{ type: 'messages', id: 'm-1' }],
        expected_counts: previewFixture().counts,
      },
    ])
  })
})

/** The preview after the person changed: the note is gone, T1 may no longer be kept, T2 and the message stay choosable. */
function changed(): PreviewFixture {
  const base = previewFixture()
  return {
    ...base,
    erase: [
      base.erase[0]!,
      {
        type: 'threads',
        items: [
          { id: 't-1', title: 'Only us', keepable: false },
          { id: 't-2', title: null, keepable: true },
        ],
        truncated: false,
      },
    ],
    counts: { ...base.counts, erase_notes: 0 },
  }
}

describe('every answer of erasures.create (group 4)', () => {
  const marked = async (create: (body: any) => Answer, preview?: () => Answer) => {
    const s = fakeServer({ create, ...(preview ? { preview } : {}) })
    show(s)
    const user = await toPreview()
    await user.click(box('Keep: Only us'))
    await user.click(box('Keep: (no title)'))
    await user.click(box('Erase: Re: lunch'))
    await confirmErase(user)
    return { s, user }
  }
  const closed = () => waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  const checkedNames = () =>
    screen
      .getAllByRole('checkbox')
      .filter((c) => (c as HTMLInputElement).checked)
      .map((c) => c.getAttribute('aria-label'))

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

  it('409 preview_changed renders the new preview, carries the marks it still offers, drops the rest and clears the confirmation', async () => {
    let n = 0
    const { s, user } = await marked(() => {
      n++
      if (n === 1) return refusal(409, 'preview_changed', 'changed', { preview: changed() })
      if (n === 2) return refusal(409, 'preview_changed', 'changed again', { preview: previewFixture() })
      return ok(erasureRecord('e-1'), 202)
    })
    await closed()
    expect(await screen.findByText(/Their data changed, so nothing was erased/)).toBeTruthy()
    expect(region('Will be erased').textContent).not.toContain('Call her back')
    // t-1 is no longer keepable (no checkbox), t-2 and the message are still offered and stay marked.
    expect(screen.queryByRole('checkbox', { name: 'Keep: Only us' })).toBeNull()
    expect(checkedNames()).toEqual(['Keep: (no title)', 'Erase: Re: lunch'])
    // The preview was not read again: the answer carried it.
    expect(s.calls('POST /meta/v1/erasures/preview')).toHaveLength(1)
    await openDialog(user)
    expect(confirmField().value).toBe('')
    await typeConfirm(user, 'ada@x.test')
    await user.click(eraseButton())
    await closed()
    expect(s.created()[1]).toMatchObject({
      keep: [{ type: 'threads', id: 't-2' }],
      erase: [{ type: 'messages', id: 'm-1' }],
      expected_counts: changed().counts,
    })
    // A mark that was dropped does not come back when the item is offered again.
    await screen.findByRole('checkbox', { name: 'Keep: Only us' })
    expect(box('Keep: Only us').checked).toBe(false)
    expect(checkedNames()).toEqual(['Keep: (no title)', 'Erase: Re: lunch'])
  })

  it('400 invalid_selection reads the preview again and drops the marks the answer names', async () => {
    let n = 0
    const { s, user } = await marked(() =>
      ++n === 1
        ? refusal(400, 'invalid_selection', 'bad entry', {
            entries: [{ list: 'keep', type: 'threads', id: 't-1' }],
          })
        : ok(erasureRecord('e-1'), 202),
    )
    await closed()
    await waitFor(() => expect(s.calls('POST /meta/v1/erasures/preview')).toHaveLength(2))
    expect(await screen.findByText(/no longer possible, so nothing was erased/)).toBeTruthy()
    // Only the named mark goes; the preview still offers it.
    expect(box('Keep: Only us').checked).toBe(false)
    expect(checkedNames()).toEqual(['Keep: (no title)', 'Erase: Re: lunch'])
    await openDialog(user)
    expect(confirmField().value).toBe('')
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
    expect((screen.getByRole('checkbox', { name: 'Keep: Only us', hidden: true }) as HTMLInputElement).checked).toBe(
      true,
    )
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
      expect(checkedNames()).toEqual(['Keep: Only us', 'Keep: (no title)', 'Erase: Re: lunch'])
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

  it('the past list reads the newest 50 and shows date, who, status and the kept count, nothing naming a person', async () => {
    const s = fakeServer({
      list: () =>
        ok({
          data: [
            erasureRecord('e-2', {
              created_at: '2026-12-04T00:00:00.000Z',
              status: 'done',
              kept: [
                { type: 'notes', id: 'n-1' },
                { type: 'threads', id: 't-1' },
              ],
            }),
            erasureRecord('e-3', {
              created_at: '2026-12-03T00:00:00.000Z',
              created_by: 'user-other',
              status: 'done',
              erased_from_review: [{ type: 'messages', id: 'm-1' }],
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
    ).toEqual(['2026-12-04DoneYou · 2 kept', '2026-12-03DoneAnother owner · 0 kept'])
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
