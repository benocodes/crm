// Shared by the suites: a signed webhook request as Vibase sends it (signed by standardwebhooks, an oracle independent of the receiver's own check), a fake Workflow binding that keeps instances by id like the platform, and an event record.
import { Webhook } from 'standardwebhooks'

export const SECRET = `whsec_${Buffer.from(new Uint8Array(32).fill(7)).toString('base64')}`
export const OTHER_SECRET = `whsec_${Buffer.from(new Uint8Array(32).fill(9)).toString('base64')}`
export const EVENT_ID = '0192f4a0-0000-7000-a000-0000000000e1'
export const API_KEY = 'vk_test_0123456789abcdef'

export function eventRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: EVENT_ID,
    type: 'contact.created',
    resource_type: 'contact',
    resource_id: '0192f4a0-0000-7000-8000-000000000001',
    actor_id: '0192f4a0-0000-7000-8000-000000000009',
    before: null,
    after: { id: '0192f4a0-0000-7000-8000-000000000001', name: 'Ada' },
    created_at: '2026-12-12T12:00:00.000Z',
    ...overrides,
  }
}

export interface SignOptions {
  body?: string
  secret?: string
  id?: string
  /** Seconds since the epoch; default now. */
  timestamp?: number
  method?: string
  omit?: string[]
}

export function signedRequest(a: SignOptions = {}): Request {
  const body = a.body ?? JSON.stringify(eventRecord())
  const id = a.id ?? EVENT_ID
  const timestamp = a.timestamp ?? Math.floor(Date.now() / 1000)
  const signature = new Webhook(a.secret ?? SECRET).sign(id, new Date(timestamp * 1000), body)
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    'webhook-id': id,
    'webhook-timestamp': String(timestamp),
    'webhook-signature': signature,
  }
  for (const h of a.omit ?? []) delete headers[h]
  const method = a.method ?? 'POST'
  return new Request('http://automation.test/hook', { method, headers, ...(method === 'GET' ? {} : { body }) })
}

/** Keeps instances by id like the platform: a second `create` with a used id throws. */
export class FakeWorkflow {
  instances = new Map<string, unknown>()
  creates: Array<{ id: string; params: unknown }> = []
  failWith: Error | null = null
  async create(options: { id: string; params: unknown }) {
    this.creates.push(options)
    if (this.failWith) throw this.failWith
    if (this.instances.has(options.id)) throw new Error('instance.already_exists')
    this.instances.set(options.id, options.params)
    return { id: options.id }
  }
  async get(id: string) {
    if (!this.instances.has(id)) throw new Error('instance.not_found')
    return { id }
  }
}

export function makeEnv(workflow = new FakeWorkflow()) {
  return {
    env: { VIBASE_URL: 'https://api.acme.test', VIBASE_API_KEY: API_KEY, WEBHOOK_SECRET: SECRET, AUTOMATION: workflow },
    workflow,
  }
}
