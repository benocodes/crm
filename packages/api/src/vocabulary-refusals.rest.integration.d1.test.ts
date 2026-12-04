import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createVibaseRegistry } from './operations.js'
import type { ContractSession, ContractTenant } from './test/contract.js'
import { d1Backend } from './test/d1-backend.js'

// [[CORE773]] D8, "the API is unchanged": every place a caller can pass a channel, kind or provider still answers an unknown value as it did before
// the database CHECKs became keys. The bodies below were read on `main` (eea552af) before the first change; they are the contract, not the code's output.
const SCOPES = ['messages:read_metadata', 'messages:read', 'interactions:read', 'connections:read', 'connections:write']
let s: ContractSession
let t: ContractTenant
beforeAll(async () => {
  s = await d1Backend().open(createVibaseRegistry())
  t = (await s.reset()).a
})
afterAll(() => s.close())

const call = async (method: string, path: string, body?: unknown) => {
  const res = await s.call(t, 'user', SCOPES, method, path, body)
  return [res.status, await res.json()]
}
const refused = (message: string) => [400, { error: { code: 'validation_error', message } }]
// [[CORE841]] widened the channels and the interaction kinds, so these two messages list the new values; the message kinds are unchanged.
const CHANNEL =
  'filter channel: Invalid option: expected one of "email"|"form"|"linkedin"|"x"|"github"|"discord"|"phone"|"video"|"in_person"'
const KIND = 'filter kind: Invalid option: expected one of "message"|"reaction"'
const INTERACTION_KIND =
  'filter kind: Invalid option: expected one of "message"|"reaction"|"meeting"|"call"|"dm"|"follow"|"connection_request"|"connection_accepted"|"comment"'

describe('an unknown value in a list filter', () => {
  it.each([
    ['/api/v1/threads?channel=whatsapp', CHANNEL],
    ['/api/v1/threads?channel=in.(email,whatsapp)', CHANNEL],
    ['/api/v1/threads?channel=not.eq.whatsapp', CHANNEL],
    ['/api/v1/messages?channel=whatsapp', CHANNEL],
    ['/api/v1/messages?kind=call', KIND],
    ['/api/v1/interactions?channel=whatsapp', CHANNEL],
    ['/api/v1/interactions?kind=sms', INTERACTION_KIND],
  ])('%s is a 400', async (path, message) => {
    expect(await call('GET', path)).toEqual(refused(message))
  })

  // `connections.provider` has never had a filter schema: it is a plain text column filter, so an unknown provider matches nothing.
  it('/meta/v1/connections?provider=microsoft is an empty page, as before', async () => {
    expect(await call('GET', '/meta/v1/connections?provider=microsoft')).toEqual([200, { data: [], next_cursor: null }])
  })

  it.each([
    '/api/v1/threads?channel=form',
    '/api/v1/messages?channel=email&kind=reaction',
    '/api/v1/interactions?channel=form&kind=message',
    '/meta/v1/connections?provider=google',
  ])('%s, a known value, is a 200', async (path) => {
    expect((await call('GET', path))[0]).toBe(200)
  })
})

describe('an unknown value in an input field', () => {
  it.each([{ provider: 'microsoft' }, {}])('connections.authorize with %o is a 400', async (body) => {
    expect(await call('POST', '/meta/v1/connections/authorize', body)).toEqual(
      refused('Invalid input: expected "google"'),
    )
  })
})
