import { describe, expect, it, vi } from 'vitest'

// DX1051 D4 group 4: registration happens when the generated entry is evaluated, not when the router serves a request.
describe('group 4: registration is at module evaluation', () => {
  it('importing an entry without calling the router makes client(env) resolve its own key', async () => {
    const entry = await import('../test/generated-entry.js')
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) =>
      Response.json({ auth: (init.headers as Record<string, string>).authorization }),
    )
    const env = { VIBASE_URL: 'https://api.acme.test', VIBASE_API_KEY_ENTRY_ONE: 'vk_entry_one' }
    const client = entry.automation.client(env)
    expect(await client.contacts.get({ id: 'c1' })).toEqual({ auth: 'Bearer vk_entry_one' })
    vi.unstubAllGlobals()
  })
})
