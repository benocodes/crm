import { afterEach, describe, expect, it, vi } from 'vitest'
import { NonRetryableError } from 'cloudflare:workflows'
import { EVENT_ID, FakeWorkflow, eventRecord } from '../test/helpers.js'
import { createRouter, defineAutomation, register } from './index.js'

// DX1059 group 8 (D10, D11): the router's log lines and the runtime's errors carry the automation's name.
const spec = defineAutomation({ on: ['contact.created'], scopes: ['events:read', 'contacts:read'] })
const other = defineAutomation({ on: ['contact.created'], scopes: ['events:read', 'contacts:read'] })
register('tagged', other)
const unregistered = defineAutomation({ on: ['contact.created'], scopes: ['events:read'] })

const MARKER = 'BODY-MARKER-0f3a'
const lines: { level: 'log' | 'error'; text: string }[] = []
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  lines.length = 0
})
function capture() {
  vi.spyOn(console, 'log').mockImplementation((...a) => void lines.push({ level: 'log', text: a.join(' ') }))
  vi.spyOn(console, 'error').mockImplementation((...a) => void lines.push({ level: 'error', text: a.join(' ') }))
  vi.spyOn(console, 'warn').mockImplementation((...a) => void lines.push({ level: 'log', text: a.join(' ') }))
  vi.spyOn(console, 'info').mockImplementation((...a) => void lines.push({ level: 'log', text: a.join(' ') }))
}
const setup = () => {
  const wf = new FakeWorkflow()
  const router = createRouter([{ name: 'deal-stage', declaration: spec, binding: 'WORKFLOW_DEAL_STAGE' }])
  return { wf, router, env: { WORKFLOW_DEAL_STAGE: wf } }
}
const post = (path: string, o: { body?: unknown; id?: string | null } = {}) =>
  new Request(`http://automations.test${path}`, {
    method: 'POST',
    headers: { 'webhook-id': o.id === null ? '' : (o.id ?? EVENT_ID), 'content-type': 'application/json' },
    body: JSON.stringify(o.body ?? { ...eventRecord(), note: MARKER }),
  })

describe('the router tags its lines (D10)', () => {
  it('started: one [automation:<name>] line with the webhook-id', async () => {
    capture()
    const { router, env } = setup()
    await router.fetch(post('/deal-stage', { id: 'evt-9' }), env)
    expect(lines).toHaveLength(1)
    expect(lines[0]!.level).toBe('log')
    expect(lines[0]!.text.startsWith('[automation:deal-stage]')).toBe(true)
    expect(lines[0]!.text).toContain('evt-9')
    expect(lines[0]!.text).toMatch(/started/)
  })

  it('already started, ignored: one tagged line each, and they say which', async () => {
    capture()
    const { router, env, wf } = setup()
    await router.fetch(post('/deal-stage'), env)
    await router.fetch(post('/deal-stage'), env)
    await router.fetch(
      post('/deal-stage', { body: { ...eventRecord({ type: 'task.created', resource_type: 'task' }) } }),
      env,
    )
    expect(lines).toHaveLength(3)
    for (const l of lines) expect(l.text.startsWith('[automation:deal-stage]')).toBe(true)
    expect(lines[1]!.text).toMatch(/already started/)
    expect(lines[1]!.text).toContain(EVENT_ID)
    expect(lines[2]!.text).toMatch(/ignored/)
    expect(lines[2]!.text).toContain(EVENT_ID)
    expect(lines[2]!.text).toContain('task.created')
    void wf
  })

  it('a failed start is a console.error naming workflow_unavailable and the error message', async () => {
    capture()
    const { router, env, wf } = setup()
    wf.failWith = new Error('engine on fire')
    await router.fetch(post('/deal-stage'), env)
    expect(lines).toHaveLength(1)
    expect(lines[0]!.level).toBe('error')
    expect(lines[0]!.text.startsWith('[automation:deal-stage]')).toBe(true)
    expect(lines[0]!.text).toContain('workflow_unavailable')
    expect(lines[0]!.text).toContain('engine on fire')
  })

  it('an unknown name is one line tagged [automations] naming the path', async () => {
    capture()
    const { router, env } = setup()
    await router.fetch(post('/nope'), env)
    expect(lines).toHaveLength(1)
    expect(lines[0]!.text.startsWith('[automations]')).toBe(true)
    expect(lines[0]!.text).toContain('/nope')
  })

  it('a GET, an invalid body and a missing webhook-id are each one tagged line with the outcome code', async () => {
    capture()
    const { router, env } = setup()
    await router.fetch(new Request('http://automations.test/deal-stage', { method: 'GET' }), env)
    await router.fetch(
      new Request('http://automations.test/deal-stage', {
        method: 'POST',
        headers: { 'webhook-id': 'bad-1' },
        body: `not json ${MARKER}`,
      }),
      env,
    )
    await router.fetch(post('/deal-stage', { id: null }), env)
    expect(lines).toHaveLength(3)
    for (const l of lines) expect(l.text.startsWith('[automation:deal-stage]')).toBe(true)
    expect(lines[0]!.text).toContain('method_not_allowed')
    expect(lines[1]!.text).toContain('invalid_body')
    expect(lines[1]!.text).toContain('bad-1')
    expect(lines[2]!.text).toContain('missing_webhook_id')
    for (const l of lines) expect(l.text).not.toContain(MARKER)
  })

  it('no line carries the body', async () => {
    capture()
    const { router, env, wf } = setup()
    await router.fetch(post('/deal-stage'), env)
    wf.failWith = new Error('x')
    await router.fetch(post('/deal-stage', { id: 'two' }), env)
    await router.fetch(post('/nope'), env)
    expect(lines.length).toBeGreaterThan(0)
    for (const l of lines) expect(l.text).not.toContain(MARKER)
  })
})

describe('the client tags its errors (D11)', () => {
  const env = { VIBASE_URL: 'https://api.acme.test', VIBASE_API_KEY_TAGGED: 'vk_test_key_0123456789' }

  it('a missing secret begins with the automation tag', () => {
    let caught: unknown
    try {
      other.client({ VIBASE_URL: env.VIBASE_URL })
    } catch (e) {
      caught = e
    }
    expect(caught).toBeInstanceOf(NonRetryableError)
    expect((caught as Error).message.startsWith('[automation:tagged]')).toBe(true)
    expect((caught as Error).message).toContain('VIBASE_API_KEY_TAGGED')
  })

  it('a mapped 4xx error begins with the automation tag', async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ error: { code: 'not_found', message: 'no such contact' } }, { status: 404 }),
    )
    const error = await other
      .client(env)
      .contacts.get({ id: 'c1' })
      .then(
        () => undefined,
        (e: unknown) => e,
      )
    expect(error).toBeInstanceOf(NonRetryableError)
    expect((error as Error).message.startsWith('[automation:tagged]')).toBe(true)
    expect((error as Error).message).toContain('404')
  })

  it('the unregistered error says it cannot name the automation', () => {
    let caught: unknown
    try {
      unregistered.client(env)
    } catch (e) {
      caught = e
    }
    expect((caught as Error).message).toMatch(/not registered/)
    expect((caught as Error).message).toMatch(/cannot name it/)
  })
})
