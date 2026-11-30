// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { fakeFetch, type Reply } from './fake-fetch.js'
import { MESSAGES, genericFailure } from './messages.js'
import { SetupPage } from './setup-page.js'

// [[CORE733]] D7 (`/app/setup`) with CORE742's P2 and P3: the browser claim of an instance with no owner. `fetch` is faked at the page's boundary.
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})
beforeEach(() => history.replaceState(null, '', '/app/setup'))

const CLAIMABLE = { status: 200, json: { claimable: true } }
const CLAIMED = { status: 200, json: { claimable: false } }
const URL_ANSWERED = 'http://localhost:8787/app/invite#token=abc123_-'
const CREATED = { status: 201, json: { url: URL_ANSWERED, expires_at: '2026-12-07T00:00:00.000Z' } }
const offline = (): never => {
  throw new TypeError('Failed to fetch')
}
const claimButton = () => screen.getByRole('button', { name: MESSAGES.setupClaim })
const posts = (f: ReturnType<typeof fakeFetch>) => f.calls.filter((c) => c.method === 'POST')
const claim = async (email = 'owner@x.test') => {
  const user = userEvent.setup()
  await user.type(await screen.findByLabelText('Email'), email)
  await user.click(claimButton())
  return user
}
const expectOwnerMessage = async () => {
  expect(await screen.findByText(MESSAGES.setupClaimed)).toBeTruthy()
  expect(screen.getByRole('link', { name: MESSAGES.setupSignIn }).getAttribute('href')).toBe('/app/sign-in')
  expect(screen.queryByLabelText('Email')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
}

describe('the state on load (D7, P2)', () => {
  it('claimable: one email field, the claim button and the line that the address becomes the owner; no session is read', async () => {
    const f = fakeFetch({ 'GET /auth/claim': CLAIMABLE })
    render(<SetupPage />)
    const email = await screen.findByLabelText('Email')
    expect(email.getAttribute('type')).toBe('email')
    expect(email.getAttribute('autocomplete')).toBe('email')
    expect(document.querySelectorAll('input')).toHaveLength(1)
    expect(claimButton().getAttribute('type')).toBe('submit')
    expect(screen.getByText(MESSAGES.setupIntro)).toBeTruthy()
    expect(screen.queryByText(MESSAGES.setupClaimed)).toBeNull()
    expect(f.requests()).toEqual(['GET /auth/claim'])
  })

  it('not claimable: the owner message with a link to /app/sign-in, and no form', async () => {
    fakeFetch({ 'GET /auth/claim': CLAIMED })
    render(<SetupPage />)
    await expectOwnerMessage()
  })

  it('renders nothing until the read answers', async () => {
    let answer!: (r: Reply) => void
    fakeFetch({ 'GET /auth/claim': () => new Promise<Reply>((r) => (answer = r)) })
    const { container } = render(<SetupPage />)
    await new Promise((r) => setTimeout(r, 10))
    expect(container.innerHTML).toBe('')
    answer(CLAIMABLE)
    expect(await screen.findByLabelText('Email')).toBeTruthy()
  })

  it.each<[string, Reply | (() => never), number]>([
    ['a rejected fetch', offline, 0],
    ['a 500 whose body says claimable', { status: 500, json: { claimable: true } }, 500],
    ['a 503 not_initialised', { status: 503, json: { error: { code: 'not_initialised' } } }, 503],
    ['a 201 whose body says claimable', { status: 201, json: { claimable: true } }, 201],
    ['an unparsable body', { status: 200, text: '<html>' }, 200],
    ['a body without claimable', { status: 200, json: {} }, 200],
    ['claimable as a string', { status: 200, json: { claimable: 'true' } }, 200],
    ['a null body', { status: 200, json: null }, 200],
  ])('%s: the generic retry message, no form and no claim about an owner', async (_n, reply, status) => {
    fakeFetch({ 'GET /auth/claim': reply })
    render(<SetupPage />)
    expect((await screen.findByRole('alert')).textContent).toBe(genericFailure(status))
    expect(document.querySelector('input, button, form')).toBeNull()
    expect(screen.queryByText(MESSAGES.setupClaimed)).toBeNull()
  })
})

describe('claiming (D7)', () => {
  it('201: posts { email } as JSON, trimmed, and navigates to exactly the answered url', async () => {
    const f = fakeFetch({ 'GET /auth/claim': CLAIMABLE, 'POST /auth/claim': CREATED })
    const go = vi.fn()
    render(<SetupPage navigate={go} />)
    await claim('  Owner@x.test  ')
    await waitFor(() => expect(go).toHaveBeenCalledWith(URL_ANSWERED))
    expect(go).toHaveBeenCalledTimes(1)
    expect(posts(f)).toHaveLength(1)
    expect(posts(f)[0]!.body).toEqual({ email: 'Owner@x.test' })
    expect(new Headers(posts(f)[0]!.init.headers).get('content-type')).toBe('application/json')
  })

  it('by default the navigation is a full one: location.assign with the url, no history push', async () => {
    fakeFetch({ 'GET /auth/claim': CLAIMABLE, 'POST /auth/claim': CREATED })
    const assign = vi.spyOn(location, 'assign').mockImplementation(() => {})
    const push = vi.spyOn(history, 'pushState')
    render(<SetupPage />)
    await claim()
    await waitFor(() => expect(assign).toHaveBeenCalledWith(URL_ANSWERED))
    expect(push).not.toHaveBeenCalled()
  })

  it('409 already_claimed: the owner message with the sign-in link', async () => {
    fakeFetch({
      'GET /auth/claim': CLAIMABLE,
      'POST /auth/claim': { status: 409, json: { error: { code: 'already_claimed', message: 'server text' } } },
    })
    const go = vi.fn()
    render(<SetupPage navigate={go} />)
    await claim()
    await expectOwnerMessage()
    expect(document.body.textContent).not.toContain('server text')
    expect(go).not.toHaveBeenCalled()
  })

  it('400: the field error on the email field; the form stays', async () => {
    fakeFetch({
      'GET /auth/claim': CLAIMABLE,
      'POST /auth/claim': { status: 400, json: { error: { code: 'validation_error', message: 'server text' } } },
    })
    render(<SetupPage navigate={vi.fn()} />)
    await claim()
    expect((await screen.findByRole('alert')).textContent).toBe(MESSAGES.fixFields)
    const email = screen.getByLabelText('Email')
    expect(email.getAttribute('aria-invalid')).toBe('true')
    expect(document.getElementById(email.getAttribute('aria-describedby')!)!.textContent).toBe(MESSAGES.emailInvalid)
    expect(document.body.textContent).not.toContain('server text')
  })

  it.each<[string, Reply | (() => never), number]>([
    ['409 invitation_exists', { status: 409, json: { error: { code: 'invitation_exists' } } }, 409],
    ['503', { status: 503, json: { error: { code: 'not_initialised' } } }, 503],
    ['a rejected fetch', offline, 0],
    ['a 200 that carries a url', { status: 200, json: { url: URL_ANSWERED } }, 200],
    ['a 201 without a url', { status: 201, json: {} }, 201],
    ['a 201 with a javascript: url', { status: 201, json: { url: 'javascript:alert(1)' } }, 201],
  ])('%s: the generic retry message, the form stays, no navigation', async (_n, reply, status) => {
    fakeFetch({ 'GET /auth/claim': CLAIMABLE, 'POST /auth/claim': reply })
    const go = vi.fn()
    render(<SetupPage navigate={go} />)
    await claim()
    expect((await screen.findByRole('alert')).textContent).toBe(genericFailure(status))
    expect(screen.getByLabelText('Email').getAttribute('aria-invalid')).toBeNull()
    expect(screen.queryByText(MESSAGES.setupClaimed)).toBeNull()
    expect(go).not.toHaveBeenCalled()
  })

  it.each([
    ['', MESSAGES.emailRequired],
    ['not-an-address', MESSAGES.emailInvalid],
  ])('the address %j is refused on the page: no POST', async (value, message) => {
    const f = fakeFetch({ 'GET /auth/claim': CLAIMABLE })
    render(<SetupPage navigate={vi.fn()} />)
    const user = userEvent.setup()
    const email = await screen.findByLabelText('Email')
    if (value !== '') await user.type(email, value)
    await user.click(claimButton())
    expect((await screen.findByRole('alert')).textContent).toBe(MESSAGES.fixFields)
    expect(screen.getByText(message)).toBeTruthy()
    expect(posts(f)).toEqual([])
  })
})

describe('one claim per submit (P3): a second POST would revoke the first one’s invitation', () => {
  /** A POST that stays open until the test answers it. */
  const pending = () => {
    const answers: ((r: Reply) => void)[] = []
    const f = fakeFetch({
      'GET /auth/claim': CLAIMABLE,
      'POST /auth/claim': () => new Promise<Reply>((r) => answers.push(r)),
    })
    return { f, answer: (r: Reply) => answers.at(-1)!(r) }
  }

  it('two clicks while the first POST is pending send one POST, and the button is busy', async () => {
    const { f } = pending()
    render(<SetupPage navigate={vi.fn()} />)
    const user = await claim()
    await user.click(claimButton())
    expect(posts(f)).toHaveLength(1)
    expect(claimButton().getAttribute('aria-busy')).toBe('true')
    expect((claimButton() as HTMLButtonElement).disabled).toBe(true)
  })

  it('a click and then Enter in the field send one POST', async () => {
    const { f } = pending()
    render(<SetupPage navigate={vi.fn()} />)
    const user = await claim()
    await user.type(screen.getByLabelText('Email'), '{Enter}')
    expect(posts(f)).toHaveLength(1)
  })

  it('a submit of the form that bypasses the disabled button sends nothing more', async () => {
    const { f } = pending()
    render(<SetupPage navigate={vi.fn()} />)
    await claim()
    fireEvent.submit(document.querySelector('form')!)
    fireEvent.submit(document.querySelector('form')!)
    await new Promise((r) => setTimeout(r, 10))
    expect(posts(f)).toHaveLength(1)
  })

  it('after a failed answer the form is enabled and submits again', async () => {
    const { f, answer } = pending()
    render(<SetupPage navigate={vi.fn()} />)
    const user = await claim()
    answer({ status: 503, json: {} })
    expect((await screen.findByRole('alert')).textContent).toBe(genericFailure(503))
    expect((claimButton() as HTMLButtonElement).disabled).toBe(false)
    await user.click(claimButton())
    await waitFor(() => expect(posts(f)).toHaveLength(2))
  })

  it('after the 201 the button stays busy while the browser leaves: nothing more is sent', async () => {
    const { f, answer } = pending()
    const go = vi.fn()
    render(<SetupPage navigate={go} />)
    await claim()
    answer(CREATED)
    await waitFor(() => expect(go).toHaveBeenCalled())
    fireEvent.submit(document.querySelector('form')!)
    await new Promise((r) => setTimeout(r, 10))
    expect((claimButton() as HTMLButtonElement).disabled).toBe(true)
    expect(posts(f)).toHaveLength(1)
  })
})
