// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanup, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import {
  configuredView,
  connection,
  deploymentView,
  keysMissingView,
  noViolations,
  ok,
  refusal,
  type Reply,
  rig,
  RW,
  type Script,
  settle,
  setupView,
  show,
} from '../../test/gmail-rig.js'

// [[UI830]] ([[UI828]] D7, D8; rules 830.1-830.4): Your accounts and Other members' accounts, where Connect Gmail is, and the 501 texts.
afterEach(() => {
  cleanup()
  history.replaceState(null, '', '/app/accounts')
})
beforeEach(() => history.replaceState(null, '', '/app/accounts'))

const SENTENCE = 'Set up a channel above to connect an account.'
const EMPTY = 'No account connected yet'
const MEMBER_501 = 'Gmail is not set up yet. Ask the workspace owner to set it up.'
const OWNER_501 = 'Gmail is not set up yet. Set it up on the Channels card.'
const theirs = (id: string) => ({ ...connection(id), owner_id: 'someone-else' })

const yours = () => screen.findByRole('region', { name: 'Your accounts' })
const connectButtons = () => screen.queryAllByRole('button', { name: 'Connect Gmail' })

describe('names (group 1: D7, 830.4)', () => {
  it.each(['owner', 'member'])(
    '%s: Your accounts and Other members’ accounts, with their list names; no region says "mailboxes"',
    async (role) => {
      show(rig({ GET: ok(configuredView()) }, { connections: () => [connection('amy'), theirs('bob')] }), role)
      const mine = await yours()
      expect(within(mine).getByRole('heading', { level: 2, name: 'Your accounts' })).toBeTruthy()
      expect(
        within(within(mine).getByRole('list', { name: 'Your connected accounts' })).getByText('amy@x.test'),
      ).toBeTruthy()
      const others = screen.getByRole('region', { name: "Other members' accounts" })
      const theirList = within(others).getByRole('list', { name: "Other members' connected accounts" })
      expect(within(theirList).getByText("Another member's mailbox")).toBeTruthy()
      expect(screen.queryAllByRole('region', { name: /mailboxes/i })).toEqual([])
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Connected accounts')
      await noViolations()
    },
  )

  it.each(['owner', 'member'])(
    '%s with nobody else’s account: "No account connected yet" and no Other members’ accounts',
    async (role) => {
      show(rig({ GET: ok(configuredView()) }), role)
      expect(within(await yours()).getByText(EMPTY)).toBeTruthy()
      expect(screen.queryByRole('region', { name: "Other members' accounts" })).toBeNull()
      expect(screen.queryAllByRole('region', { name: /mailboxes/i })).toEqual([])
    },
  )
})

type Shows = 'button' | 'sentence' | 'neither'
const lists: Array<[string, () => unknown[]]> = [
  ['an empty list', () => []],
  ['a non-empty list', () => [connection('amy')]],
]
const unconfigured = { status: { configured: false, push: false, problems: ['x'] } }
const never = () => new Promise<Reply>(() => {})

/** Who × the Gmail view × what the Your accounts card offers. A member's view script only shows that it is never asked for. */
const matrix: Array<[string, string, readonly string[], Script, Shows]> = [
  ['owner, configured', 'owner', RW, ok(configuredView()), 'button'],
  ['owner, deployment-set', 'owner', RW, ok(deploymentView()), 'button'],
  ['owner, set up needed', 'owner', RW, ok(setupView()), 'sentence'],
  ['owner, keys missing', 'owner', RW, ok(keysMissingView()), 'sentence'],
  ['owner, stored but unusable', 'owner', RW, ok(configuredView(unconfigured)), 'sentence'],
  ['owner, deployment-set but not configured', 'owner', RW, ok(deploymentView(unconfigured)), 'sentence'],
  ['owner, view loading', 'owner', RW, never, 'neither'],
  ['owner, view failed', 'owner', RW, refusal(500, 'internal_error'), 'neither'],
  ['owner, view thrown', 'owner', RW, 'throw', 'neither'],
  ['owner without connections:write, set up needed', 'owner', ['connections:read'], ok(setupView()), 'neither'],
  ['writer member', 'member', RW, ok(setupView()), 'button'],
  ['reader member', 'member', ['connections:read'], ok(configuredView()), 'neither'],
]

describe('where Connect Gmail is (group 2: D7, 830.1, 830.2)', () => {
  describe.each(lists)('with %s', (_list, connections) => {
    it.each(matrix)('%s', async (_n, role, scopes, get, shows) => {
      const r = rig({ GET: get }, { connections })
      show(r, role, [...scopes])
      const mine = await yours()
      if (connections().length === 0) expect(within(mine).getByText(EMPTY)).toBeTruthy()
      else expect(within(mine).getByText('amy@x.test')).toBeTruthy()
      await settle()
      const inside = within(mine).queryAllByRole('button', { name: 'Connect Gmail' })
      expect(inside).toHaveLength(shows === 'button' ? 1 : 0)
      // None outside the card: not in the page header, which holds the title and description only.
      expect(connectButtons()).toHaveLength(inside.length)
      const header = screen.getByRole('heading', { level: 1 }).closest('header')!
      expect(within(header).queryAllByRole('button')).toEqual([])
      expect(header.children).toHaveLength(1)
      expect(within(mine).queryAllByText(SENTENCE)).toHaveLength(shows === 'sentence' ? 1 : 0)
      expect(screen.queryAllByText(SENTENCE)).toHaveLength(shows === 'sentence' ? 1 : 0)
      if (role !== 'owner') expect(r.gmailCalls()).toEqual([])
    })
  })

  it('a non-empty list has the button below the list', async () => {
    show(rig({ GET: ok(configuredView()) }, { connections: () => [connection('amy')] }))
    const mine = await yours()
    const button = await within(mine).findByRole('button', { name: 'Connect Gmail' })
    const list = within(mine).getByRole('list', { name: 'Your connected accounts' })
    expect(list.compareDocumentPosition(button)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
  })

  it('the button comes when the owner’s view arrives', async () => {
    let release!: (r: Reply) => void
    const held = () => new Promise<Reply>((resolve) => (release = resolve))
    show(rig({ GET: held }))
    const mine = await yours()
    await settle()
    expect(connectButtons()).toEqual([])
    release(ok(configuredView()))
    await waitFor(() => expect(within(mine).getByRole('button', { name: 'Connect Gmail' })).toBeTruthy())
    expect(connectButtons()).toHaveLength(1)
  })
})

describe('what a refused Connect says (group 4: D8, 830.3)', () => {
  const connect = async () =>
    userEvent.setup().click(await within(await yours()).findByRole('button', { name: 'Connect Gmail' }))
  const alert = async () => (await screen.findByRole('alert')).textContent

  it('a member’s 501 provider_not_configured asks them to ask the owner, and the page stays', async () => {
    const r = rig()
    show(r, 'member')
    await connect()
    expect(await alert()).toBe(MEMBER_501)
    expect(screen.getByRole('region', { name: 'Your accounts' })).toBeTruthy()
    expect((within(await yours()).getByRole('button', { name: 'Connect Gmail' }) as HTMLButtonElement).disabled).toBe(
      false,
    )
    expect(r.gmailCalls()).toEqual([])
    await noViolations()
  })

  it('the owner’s 501 (a race: the view says configured) points at the Channels card', async () => {
    show(rig({ GET: ok(configuredView()) }))
    await connect()
    expect(await alert()).toBe(OWNER_501)
  })

  it.each<[string, string, Reply, string]>([
    ['member', 'a 403', refusal(403, 'user_required'), '(user_required)'],
    ['owner', 'a 403', refusal(403, 'user_required'), '(user_required)'],
    ['member', 'a 501 with another code', refusal(501, 'not_implemented'), '(not_implemented)'],
    [
      'owner',
      'a provider_not_configured that is not a 501',
      refusal(500, 'provider_not_configured'),
      '(provider_not_configured)',
    ],
  ])('%s: %s keeps "Could not start connecting"', async (role, _n, authorize, code) => {
    show(rig({ GET: ok(configuredView()) }, { authorize }), role)
    await connect()
    expect(await alert()).toBe(`Could not start connecting. Try again. ${code}`)
  })
})

// #916: each row in Your accounts and Other members' accounts keeps its actions in one menu; Reconnect alone stays on the row when needed.
describe('row actions are in a menu (#916)', () => {
  it.each(['owner', 'member'])(
    '%s: each row shows one menu button, its actions are menu items, and Connect Gmail is not in a menu',
    async (role) => {
      const r = rig(
        { GET: ok(configuredView()) },
        { connections: () => [connection('amy'), { ...connection('cat'), status: 'reauth_required' }, theirs('bob')] },
      )
      show(r, role)
      const mine = await yours()
      // The rig reads every address as amy@x.test; rows sort by title then id, so the active row comes first.
      const [active, reauth] = within(within(mine).getByRole('list', { name: 'Your connected accounts' }))
        .getAllByRole('listitem')
        .map((li) => within(li))
      expect(active!.getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Actions: amy@x.test'])
      expect(reauth!.getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
        'Reconnect: amy@x.test',
        'Actions: amy@x.test',
      ])
      expect(within(mine).queryAllByRole('link')).toEqual([])
      const others = within(screen.getByRole('region', { name: "Other members' accounts" }))
      expect(others.getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual(['Actions: amy@x.test'])

      const user = userEvent.setup()
      await user.click(active!.getByRole('button', { name: 'Actions: amy@x.test' }))
      const menu = await screen.findByRole('menu', { name: 'Actions: amy@x.test' })
      expect(
        within(menu)
          .getAllByRole('menuitem')
          .map((i) => i.textContent),
      ).toEqual(['Settings', 'Sync now', 'Disconnect', 'Remove mailbox and mail'])
      expect(within(menu).queryByRole('menuitem', { name: 'Connect Gmail' })).toBeNull()
      await noViolations()
      await user.keyboard('{Escape}')
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
      expect(within(mine).getAllByRole('button', { name: 'Connect Gmail' })).toHaveLength(1)
    },
  )
})
