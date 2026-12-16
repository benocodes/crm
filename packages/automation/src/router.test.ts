import { describe, expect, it } from 'vitest'
import { EVENT_ID, FakeWorkflow, eventRecord } from '../test/helpers.js'
import { createRouter, defineAutomation } from './index.js'

// DX1051 D5, groups 1 and 2: the router of the shared automations Worker.
const a = defineAutomation({ on: ['contact.created'], scopes: ['events:read', 'contacts:read'] })
const b = defineAutomation({ on: ['contact.created', 'task.created'], scopes: ['events:read', 'contacts:read'] })

function setup() {
  const wa = new FakeWorkflow()
  const wb = new FakeWorkflow()
  const router = createRouter([
    { name: 'a', declaration: a, binding: 'WORKFLOW_A' },
    { name: 'deal-stage', declaration: b, binding: 'WORKFLOW_DEAL_STAGE' },
  ])
  const env = { WORKFLOW_A: wa, WORKFLOW_DEAL_STAGE: wb }
  return { router, env, wa, wb }
}

const post = (
  path: string,
  o: { body?: string; id?: string | null; method?: string; headers?: Record<string, string> } = {},
) => {
  const headers: Record<string, string> = { 'content-type': 'application/json', ...o.headers }
  if (o.id !== null) headers['webhook-id'] = o.id ?? EVENT_ID
  const method = o.method ?? 'POST'
  return new Request(`http://automations.test${path}`, {
    method,
    headers,
    ...(method === 'GET' ? {} : { body: o.body ?? JSON.stringify(eventRecord()) }),
  })
}

describe('group 1: the router routes each name to its own Workflow', () => {
  it('POST /a starts a with the webhook-id and the event, and b sees nothing', async () => {
    const { router, env, wa, wb } = setup()
    const res = await router.fetch(post('/a', { id: 'evt-1' }), env)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ received: true })
    expect(wa.creates).toEqual([{ id: 'evt-1', params: eventRecord() }])
    expect(wb.creates).toEqual([])
  })
  it('POST /deal-stage (a hyphenated name) starts that one and not a', async () => {
    const { router, env, wa, wb } = setup()
    expect((await router.fetch(post('/deal-stage', { id: 'evt-2' }), env)).status).toBe(200)
    expect(wb.creates).toEqual([{ id: 'evt-2', params: eventRecord() }])
    expect(wa.creates).toEqual([])
  })
  it('a request with no webhook-signature header starts the run: the router checks no signature', async () => {
    const { router, env, wa } = setup()
    const request = post('/a')
    expect(request.headers.get('webhook-signature')).toBeNull()
    expect((await router.fetch(request, env)).status).toBe(200)
    expect(wa.creates).toHaveLength(1)
  })
})

describe('group 2: the router answers (D5)', () => {
  it.each([
    ['an unknown name', () => post('/nope'), 404, { error: 'not_found' }],
    ['the root path', () => post('/'), 404, { error: 'not_found' }],
    ['a GET', () => post('/a', { method: 'GET' }), 405, { error: 'method_not_allowed' }],
    ['a body that is not JSON', () => post('/a', { body: 'not json' }), 400, { error: 'invalid_body' }],
    ['a body that is an array', () => post('/a', { body: '[1]' }), 400, { error: 'invalid_body' }],
    ['a body that is null', () => post('/a', { body: 'null' }), 400, { error: 'invalid_body' }],
    ['a missing webhook-id', () => post('/a', { id: null }), 400, { error: 'missing_webhook_id' }],
    [
      'a type outside on',
      () => post('/a', { body: JSON.stringify(eventRecord({ type: 'task.created', resource_type: 'task' })) }),
      200,
      { ignored: true },
    ],
  ])('%s starts nothing', async (_name, make, status, body) => {
    const { router, env, wa, wb } = setup()
    const res = await router.fetch(make(), env)
    expect(res.status).toBe(status)
    expect(await res.json()).toEqual(body)
    expect(wa.creates).toEqual([])
    expect(wb.creates).toEqual([])
  })
  it('the type check is per automation: task.created is ignored by a, started by deal-stage', async () => {
    const { router, env, wb } = setup()
    const body = JSON.stringify(eventRecord({ type: 'task.created', resource_type: 'task' }))
    expect((await router.fetch(post('/deal-stage', { body }), env)).status).toBe(200)
    expect(wb.creates).toHaveLength(1)
  })
  it.each(['instance.already_exists', 'Workflow instance already exists'])(
    'an already-exists error worded %j is 200 received',
    async (message) => {
      const { router, env, wa } = setup()
      wa.failWith = new Error(message)
      const res = await router.fetch(post('/a'), env)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ received: true })
    },
  )
  it('a failing create is success when get(id) finds the instance', async () => {
    const { router, env, wa } = setup()
    wa.instances.set(EVENT_ID, {})
    wa.failWith = new Error('a wording the platform changed')
    expect((await router.fetch(post('/a'), env)).status).toBe(200)
  })
  it('any other create failure is 500 workflow_unavailable', async () => {
    const { router, env, wa } = setup()
    wa.failWith = new Error('workflow engine unavailable')
    const res = await router.fetch(post('/a'), env)
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'workflow_unavailable' })
  })
  it('a second delivery of the same event is 200 with one instance', async () => {
    const { router, env, wa } = setup()
    expect((await router.fetch(post('/a'), env)).status).toBe(200)
    expect((await router.fetch(post('/a'), env)).status).toBe(200)
    expect(wa.instances.size).toBe(1)
  })
  it('a Workflow binding missing from env is 500 workflow_unavailable, never a throw', async () => {
    const { router } = setup()
    const res = await router.fetch(post('/a'), {})
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'workflow_unavailable' })
  })
})
