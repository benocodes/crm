import { afterEach, describe, expect, it, vi } from 'vitest'
import { NonRetryableError } from 'cloudflare:workflows'
import { API_KEY, makeEnv } from '../test/helpers.js'
import { defineAutomation, register } from './index.js'

// DX991 D6 group 5: `automation.client(env)` and the retry rule of the webhook example it replaced (a 4xx ends the step, except 408, 409, 425 and 429).
const automation = defineAutomation({ on: ['contact.created'], scopes: ['events:read', 'contacts:read'] })
register('probe', automation)
const { env } = makeEnv('probe', 'probe-writer')

const requests: Array<{ url: string; headers: Record<string, string> }> = []
function answer(status: number, error = { code: 'forbidden', message: 'No scope.' }) {
  requests.length = 0
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    requests.push({ url, headers: init.headers as Record<string, string> })
    if (status === 0) throw new TypeError('network down')
    return status < 400 ? Response.json({ id: 'c1' }, { status }) : Response.json({ error }, { status })
  })
}
afterEach(() => vi.unstubAllGlobals())

const failure = async (run: () => Promise<unknown>) => {
  try {
    await run()
  } catch (error) {
    return error as Error & { code?: string; status?: number }
  }
  throw new Error('did not throw')
}

describe('client: the retry rule (D6)', () => {
  it.each([400, 401, 403, 404, 422])(
    '%i ends the step: NonRetryableError carrying the code and message',
    async (status) => {
      answer(status, { code: 'some_code', message: 'Some message.' })
      const error = await failure(() => automation.client(env).contacts.get({ id: 'c1' }))
      expect(error).toBeInstanceOf(NonRetryableError)
      expect(error.message).toContain('some_code')
      expect(error.message).toContain('Some message.')
      expect(error.message).toContain(String(status))
    },
  )
  it.each([408, 409, 425, 429, 500, 503, 0])('%i is a retryable throw, not a NonRetryableError', async (status) => {
    answer(status)
    const error = await failure(() => automation.client(env).contacts.get({ id: 'c1' }))
    expect(error).toBeInstanceOf(Error)
    expect(error).not.toBeInstanceOf(NonRetryableError)
  })
  it('an aborted call stays an abort, not a NonRetryableError', async () => {
    vi.stubGlobal('fetch', async () => {
      throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    })
    const error = await failure(() => automation.client(env).contacts.get({ id: 'c1' }))
    expect(error).not.toBeInstanceOf(NonRetryableError)
  })
  it('sends the agent key as a bearer token to VIBASE_URL and returns the body of a success', async () => {
    answer(200)
    expect(await automation.client(env).contacts.get({ id: 'c1' })).toEqual({ id: 'c1' })
    expect(requests).toHaveLength(1)
    expect(new URL(requests[0].url).origin).toBe('https://api.acme.test')
    expect(requests[0].headers.authorization).toBe(`Bearer ${API_KEY}`)
  })
  it('the key appears in no thrown error: message, name, status, code or any own property', async () => {
    for (const status of [403, 500, 0]) {
      answer(status)
      const error = await failure(() => automation.client(env).contacts.get({ id: 'c1' }))
      const everything = JSON.stringify([
        error.message,
        error.name,
        error.stack ?? '',
        Object.getOwnPropertyNames(error).map((k) => String((error as never)[k])),
      ])
      expect(everything, `${status}`).not.toContain(API_KEY)
      expect(everything).not.toMatch(/authorization|bearer/i)
    }
  })
  it('the rule holds for the other call shapes: a paged .all() and a proposal', async () => {
    answer(403)
    const all = automation.client(env).contacts.list.all({})
    expect(await failure(async () => all[Symbol.asyncIterator]().next())).toBeInstanceOf(NonRetryableError)
    answer(403)
    const writer = defineAutomation({ on: ['contact.created'], scopes: ['events:read', 'contacts:write'] })
    register('probe-writer', writer)
    const proposed = await failure(() =>
      writer.client(env).contacts.create.propose({ name: 'x' } as never, {} as never),
    )
    expect(proposed).toBeInstanceOf(NonRetryableError)
  })
})
