import { describe, expect, it } from 'vitest'
import type { StorageBinding } from '@vibase/storage'
import { createApp } from './app.js'

// [[CHN737]] D7 ([[CHN748]] group 1): the route exists only when the composition hands `createApp` a settings port. The Postgres composition hands none.
describe('an app composed with no connector settings port (the Postgres composition)', () => {
  const app = createApp({ storage: () => ({}) as StorageBinding })

  it.each(['GET', 'PUT', 'DELETE'])('%s /connector-settings/gmail is no route', async (method) => {
    const res = await app.request('/connector-settings/gmail', { method, headers: { authorization: 'Bearer x' } })
    expect([res.status, ((await res.json()) as { error: { code: string } }).error.code]).toEqual([404, 'not_found'])
  })
})
