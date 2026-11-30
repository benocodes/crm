// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { fakeFetch, type Reply } from './fake-fetch.js'
import { SignInPage } from './sign-in-page.js'

// [[CORE733]] D7 with CORE742's P1: on an instance nobody owns, `/app/sign-in` sends the person to `/app/setup`; any other outcome of the claim read leaves the page as it was.
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const NO_SESSION = { status: 200, json: null }
const SESSION = { status: 200, json: { user: { id: 'u1', email: 'ann@x.test' }, session: { id: 's1' } } }
const SIGNED =
  'client_id=app-1&redirect_uri=http%3A%2F%2F127.0.0.1%3A33418%2Fcb&scope=openid&state=a%20b&exp=1999999999&sig=AbC%2Fdef%3D'

const QUERIES: [string, string][] = [
  ['no query', ''],
  ['return_to=/app/home', `?return_to=${encodeURIComponent('/app/home')}`],
  ['an OAuth sig query', `?${SIGNED}`],
]

const OTHER_OUTCOMES: [string, Reply | (() => never)][] = [
  ['claimable false', { status: 200, json: { claimable: false } }],
  [
    'a rejected fetch',
    () => {
      throw new TypeError('Failed to fetch')
    },
  ],
  ['a 500', { status: 500, json: { claimable: true } }],
  ['a 201', { status: 201, json: { claimable: true } }],
  ['an unparsable body', { status: 200, text: 'claimable' }],
  ['claimable missing', { status: 200, json: {} }],
  ['claimable a string', { status: 200, json: { claimable: 'true' } }],
  ['a null body', { status: 200, json: null }],
]

const spies = () => ({
  replace: vi.spyOn(location, 'replace').mockImplementation(() => {}),
  assign: vi.spyOn(location, 'assign').mockImplementation(() => {}),
})
/** Whether a form or a field was ever in the document, however briefly. */
const watchForForm = () => {
  let seen = false
  const observer = new MutationObserver(() => {
    if (document.querySelector('form, input')) seen = true
  })
  observer.observe(document.body, { childList: true, subtree: true })
  return () => {
    observer.disconnect()
    return seen
  }
}
const settle = () => new Promise((r) => setTimeout(r, 20))

describe.each(QUERIES)('claimable true, %s', (_q, search) => {
  it.each([
    ['no session', NO_SESSION],
    ['a live session', SESSION],
  ])('%s: location.replace("/app/setup") with no query, and no form or signed-in view at any point', async (_n, s) => {
    history.replaceState(null, '', `/app/sign-in${search}`)
    const { replace, assign } = spies()
    const formSeen = watchForForm()
    const f = fakeFetch({ 'GET /auth/claim': { status: 200, json: { claimable: true } }, 'GET /auth/get-session': s })
    const navigate = vi.fn()
    const { container } = render(<SignInPage navigate={navigate} />)
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/app/setup'))
    await settle()
    expect(replace).toHaveBeenCalledTimes(1)
    expect(assign).not.toHaveBeenCalled()
    expect(navigate).not.toHaveBeenCalled()
    expect(container.innerHTML).toBe('')
    expect(formSeen()).toBe(false)
    expect(f.requests().filter((r) => r === 'GET /auth/claim')).toHaveLength(1)
  })
})

describe.each(OTHER_OUTCOMES)('%s', (_o, reply) => {
  it.each(QUERIES)('%s: the page as today, no redirect', async (_q, search) => {
    history.replaceState(null, '', `/app/sign-in${search}`)
    const { replace, assign } = spies()
    const f = fakeFetch({
      'GET /auth/claim': reply,
      'GET /auth/get-session': NO_SESSION,
      'POST /auth/sign-in/email': { status: 200, json: { user: { email: 'ann@x.test' } } },
    })
    const navigate = vi.fn()
    render(<SignInPage navigate={navigate} />)
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText('Email'), 'ann@x.test')
    await user.type(screen.getByLabelText('Password'), 'a long enough password')
    await user.click(screen.getByRole('button', { name: /sign in/i }))
    await waitFor(() => expect(navigate).toHaveBeenCalledWith('/app/home'))
    const oauth = search.includes('sig=')
    expect(f.calls.find((c) => c.method === 'POST')!.body).toEqual({
      email: 'ann@x.test',
      password: 'a long enough password',
      ...(oauth ? { oauth_query: search.slice(1) } : {}),
    })
    expect(f.requests().includes('GET /auth/get-session')).toBe(!oauth)
    expect(f.requests().filter((r) => r === 'GET /auth/claim')).toHaveLength(1)
    expect(replace).not.toHaveBeenCalled()
    expect(assign).not.toHaveBeenCalled()
  })
})

describe('the page waits for the claim read', () => {
  it.each(QUERIES)('%s: nothing is rendered until it answers, though the session already has', async (_q, search) => {
    history.replaceState(null, '', `/app/sign-in${search}`)
    spies()
    let answer!: (r: Reply) => void
    fakeFetch({
      'GET /auth/claim': () => new Promise<Reply>((r) => (answer = r)),
      'GET /auth/get-session': NO_SESSION,
    })
    const { container } = render(<SignInPage />)
    await settle()
    expect(container.innerHTML).toBe('')
    answer({ status: 200, json: { claimable: false } })
    expect(await screen.findByLabelText('Email')).toBeTruthy()
  })
})
