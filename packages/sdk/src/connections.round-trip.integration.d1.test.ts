import { type ApiKeyKit, openApiKeyKit } from '@vibase/api/test/api-key'
import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'
import { createClient } from './index.js'

// [[CHN857]] D4: the SDK's types carry `state` and `disconnected_at`, and the call reaches the real app on D1.
let k: ApiKeyKit
beforeAll(async () => {
  k = await openApiKeyKit()
})
afterAll(() => k.close())
beforeEach(() => k.reset())

it('connections.list takes state and answers disconnected_at', async () => {
  const at = '2026-11-01T10:00:00.000Z'
  const identity = await k.e.insert('identities', {
    kind: 'email',
    value: 'gone@vibase.test',
    contact_id: null,
    own: true,
  })
  const row = await k.e.insert('connections', {
    provider: 'google',
    account_id: 'sub-gone',
    identity_id: identity.id,
    owner_id: k.e.userId,
    status: 'active',
    granted_scopes: [],
    connected_at: at,
    deleted_at: at,
  })
  await k.e
    .d1!.prepare('update agents set scopes = ? where id = ?')
    .bind(JSON.stringify(['connections:read']), k.e.agentId)
    .run()
  const { key } = await k.ctlKey()
  const vibase = createClient({
    url: 'https://api.acme.example',
    auth: key,
    fetch: ((url: string, init: RequestInit) => k.app.request(url, init)) as typeof fetch,
  })
  expect((await vibase.connections.list()).data).toEqual([])
  const page = await vibase.connections.list({ state: 'disconnected' })
  const disconnectedAt: string | null | undefined = page.data[0]!.disconnected_at
  expect([page.data[0]!.id, disconnectedAt]).toEqual([row.id, at])
})
