import { afterEach, describe, expect, it, vi } from 'vitest'
import { NonRetryableError } from 'cloudflare:workflows'
import { defineAutomation, register } from './index.js'

// DX1051 D4, groups 3 and 4: a registered declaration's client carries the key named for it.
const KEY_A = 'vk_test_key_of_a_0123456789'
const KEY_DEAL = 'vk_test_key_of_deal_stage_0123456789'
const env = { VIBASE_URL: 'https://api.acme.test', VIBASE_API_KEY_A: KEY_A, VIBASE_API_KEY_DEAL_STAGE: KEY_DEAL }

const spec = { on: ['contact.created'], scopes: ['events:read', 'contacts:read'] } as const
const a = defineAutomation(spec)
const dealStage = defineAutomation(spec)
register('a', a)
register('deal-stage', dealStage)
const unregistered = defineAutomation(spec)

const auth: string[] = []
function stubFetch() {
  auth.length = 0
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    auth.push((init.headers as Record<string, string>).authorization)
    return Response.json({ id: 'c1' })
  })
}
afterEach(() => vi.unstubAllGlobals())

describe('group 3: each registered automation carries its own key', () => {
  it('each client sends the key of its own name, a hyphenated name included', async () => {
    stubFetch()
    await a.client(env).contacts.get({ id: 'c1' })
    await dealStage.client(env).contacts.get({ id: 'c1' })
    expect(auth).toEqual([`Bearer ${KEY_A}`, `Bearer ${KEY_DEAL}`])
  })
  it('the order of calls does not matter', async () => {
    stubFetch()
    await dealStage.client(env).contacts.get({ id: 'c1' })
    await a.client(env).contacts.get({ id: 'c1' })
    expect(auth).toEqual([`Bearer ${KEY_DEAL}`, `Bearer ${KEY_A}`])
  })
})

describe('group 4: both refusals are safe', () => {
  it('an unregistered declaration throws a NonRetryableError that says so and holds no value of env', () => {
    const withKey = { ...env, VIBASE_API_KEY: 'vk_plain_should_never_be_read' }
    let caught: unknown
    try {
      unregistered.client(withKey)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(NonRetryableError)
    const message = (caught as Error).message
    expect(message).toMatch(/not registered/)
    for (const value of Object.values(withKey)) expect(message).not.toContain(value)
  })

  it('throws a NonRetryableError naming the secret and holding no value of env', () => {
    const { VIBASE_API_KEY_DEAL_STAGE: _omit, ...partial } = env
    let caught: unknown
    try {
      dealStage.client(partial)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(NonRetryableError)
    const message = (caught as Error).message
    expect(message).toContain('VIBASE_API_KEY_DEAL_STAGE')
    for (const value of Object.values(partial)) expect(message).not.toContain(value)
  })
  it('an empty secret is absent too', () => {
    const empty = { ...env, VIBASE_API_KEY_A: '' }
    expect(() => a.client(empty)).toThrow(/VIBASE_API_KEY_A/)
  })
})
