import { describe, expect, it } from 'vitest'
import { EVENT_ID, FakeWorkflow, OTHER_SECRET, eventRecord, makeEnv, signedRequest } from '../test/helpers.js'
import { defineAutomation } from './index.js'

// DX991 D3, D5 groups 2-4: the receiver, `fetch`. Reference: the example's receiver and its tests
// (`packages/webhook-receiver-example/{src/receiver.ts,scripts/receiver.test.ts}`): same bodies, same codes.
const declare = (when?: (event: never) => boolean) =>
  defineAutomation({ on: ['contact.created'], scopes: ['contacts:read'], ...(when ? { when: when as never } : {}) })
const NOW = () => Math.floor(Date.now() / 1000)

describe('receiver: refusals, none of which starts a run (D3, group 2)', () => {
  it.each([
    ['a non-POST', () => signedRequest({ method: 'GET' }), 405, 'method_not_allowed'],
    ['a wrong secret', () => signedRequest({ secret: OTHER_SECRET }), 401, 'invalid_signature'],
    ['a stale timestamp', () => signedRequest({ timestamp: NOW() - 360 }), 401, 'invalid_signature'],
    ['a future timestamp', () => signedRequest({ timestamp: NOW() + 360 }), 401, 'invalid_signature'],
    ['a missing signature', () => signedRequest({ omit: ['webhook-signature'] }), 401, 'invalid_signature'],
    ['a missing id', () => signedRequest({ omit: ['webhook-id'] }), 401, 'invalid_signature'],
    ['a missing timestamp', () => signedRequest({ omit: ['webhook-timestamp'] }), 401, 'invalid_signature'],
    ['a body that is not JSON', () => signedRequest({ body: 'not json' }), 400, 'invalid_body'],
    ['a body that is an array', () => signedRequest({ body: '[1]' }), 400, 'invalid_body'],
    ['a body that is null', () => signedRequest({ body: 'null' }), 400, 'invalid_body'],
  ])('%s', async (_name, make, status, code) => {
    const { env, workflow } = makeEnv()
    const res = await declare().fetch(make(), env)
    expect(res.status).toBe(status)
    expect(await res.json()).toEqual({ error: code })
    expect(workflow.creates).toEqual([])
  })
  it('a tampered body is 401', async () => {
    const { env, workflow } = makeEnv()
    const r = signedRequest()
    const res = await declare().fetch(
      new Request(r.url, {
        method: 'POST',
        headers: r.headers,
        body: JSON.stringify(eventRecord({ resource_id: '0192f4a0-0000-7000-8000-0000000000ff' })),
      }),
      env,
    )
    expect(res.status).toBe(401)
    expect(workflow.creates).toEqual([])
  })
  it('accepts a timestamp 4 minutes either way', async () => {
    for (const offset of [-240, 240]) {
      const { env, workflow } = makeEnv()
      expect((await declare().fetch(signedRequest({ timestamp: NOW() + offset }), env)).status, `${offset}`).toBe(200)
      expect(workflow.creates).toHaveLength(1)
    }
  })
})

describe('receiver: filtering before a run (D3, D5, group 3)', () => {
  it('a type outside on answers 200 ignored, starts nothing and never calls when', async () => {
    const seen: unknown[] = []
    const { env, workflow } = makeEnv()
    const res = await declare((e) => {
      seen.push(e)
      return true
    }).fetch(signedRequest({ body: JSON.stringify(eventRecord({ type: 'task.created', resource_type: 'task' })) }), env)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ignored: true })
    expect(workflow.creates).toEqual([])
    expect(seen).toEqual([])
  })
  it('when returning false answers 200 ignored and starts nothing; when is called once with the event', async () => {
    const seen: unknown[] = []
    const { env, workflow } = makeEnv()
    const res = await declare((e) => {
      seen.push(e)
      return false
    }).fetch(signedRequest(), env)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ignored: true })
    expect(workflow.creates).toEqual([])
    expect(seen).toEqual([eventRecord()])
  })
  it('when throwing answers 200 ignored, not 500, and starts nothing', async () => {
    const { env, workflow } = makeEnv()
    const res = await declare(() => {
      throw new Error('boom')
    }).fetch(signedRequest(), env)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ignored: true })
    expect(workflow.creates).toEqual([])
  })
  it('when returning true starts the run', async () => {
    const { env, workflow } = makeEnv()
    expect((await declare(() => true).fetch(signedRequest(), env)).status).toBe(200)
    expect(workflow.creates).toHaveLength(1)
  })
})

describe('receiver: one run per event id (D3, group 4)', () => {
  it('create gets id = the webhook-id header and params = the parsed event, and the answer is 200 received', async () => {
    const { env, workflow } = makeEnv()
    const res = await declare().fetch(signedRequest({ id: 'evt-fresh-1' }), env)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ received: true })
    expect(workflow.creates).toEqual([{ id: 'evt-fresh-1', params: eventRecord() }])
  })
  it('a second delivery of the same event is 200 with one instance', async () => {
    const { env, workflow } = makeEnv()
    const a = declare()
    expect((await a.fetch(signedRequest(), env)).status).toBe(200)
    expect((await a.fetch(signedRequest(), env)).status).toBe(200)
    expect(workflow.instances.size).toBe(1)
    expect(workflow.creates.map((c) => c.id)).toEqual([EVENT_ID, EVENT_ID])
  })
  it.each(['instance.already_exists', 'Workflow instance already exists', 'InstanceAlreadyExists: already_exists'])(
    'an already-exists error worded %j is success',
    async (message) => {
      const { env, workflow } = makeEnv()
      workflow.failWith = new Error(message)
      expect((await declare().fetch(signedRequest(), env)).status).toBe(200)
    },
  )
  it('a failing create is success when get(id) finds the instance', async () => {
    const { env, workflow } = makeEnv()
    workflow.instances.set(EVENT_ID, {})
    workflow.failWith = new Error('a wording the platform changed')
    const res = await declare().fetch(signedRequest(), env)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ received: true })
  })
  it('any other create failure is 500 workflow_unavailable so Vibase retries', async () => {
    const { env, workflow } = makeEnv(new FakeWorkflow())
    workflow.failWith = new Error('workflow engine unavailable')
    const res = await declare().fetch(signedRequest(), env)
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: 'workflow_unavailable' })
  })
})
