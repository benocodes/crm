import { afterEach, describe, expect, it } from 'vitest'
import { apiDoc } from './test/fixtures.js'
import { KEY, SERVER, fakeInstance, json, rig } from './test/harness.js'

// [[DX1016]] D11's premise, proven against the real CLI: a flag the served OpenAPI document does not have (`--automation-name` against a server from before
// migration 0010) is refused as usage, exit 2, after exactly one refresh of the discovery cache; and a missing login, a 401 and a network failure are told
// apart from it by code and exit. `vibase-server` reads these two facts (code `usage`, the text `Unknown option '--<flag>'`) and nothing about the server's version.

const rigs: ReturnType<typeof rig>[] = []
afterEach(() => {
  while (rigs.length) rigs.pop()!.dispose()
})
const errOf = (stderr: string) => JSON.parse(stderr).error as { code: string; message: string }
const withFilter = () => {
  const doc = apiDoc()
  doc.paths['/api/v1/widgets'].get.parameters.push({ name: 'automation_name', in: 'query', schema: { type: 'string' } })
  return doc
}
const widgets = (calls: string[]) => (req: Request) => {
  const u = new URL(req.url)
  if (u.pathname === '/api/v1/widgets') {
    calls.push(u.search)
    return json({ data: [], next_cursor: null })
  }
  return undefined
}
const setup = (inst: ReturnType<typeof fakeInstance>, env: Record<string, string> = {}) => {
  const r = rig({ fetch: inst.fetch, env })
  rigs.push(r)
  return r
}
const login = async (r: ReturnType<typeof rig>) =>
  expect((await r.run(['login', '--api-key', '--server', SERVER], { stdin: `${KEY}\n` })).code).toBe(0)

describe('a flag the live OpenAPI document lacks', () => {
  it('is exit 2, code usage, "Unknown option", after one refresh of a warm cache, and no request carries the filter', async () => {
    const calls: string[] = []
    const inst = fakeInstance({ routes: widgets(calls) })
    const r = setup(inst)
    await login(r)
    // Warm the cache with a successful call, then ask for the flag the server lacks.
    expect((await r.run(['widgets', 'list'])).code).toBe(0)
    expect(inst.counts.api).toBe(1)
    const res = await r.run(['widgets', 'list', '--automation-name', 'lead'])
    expect(res.code).toBe(2)
    expect(errOf(res.stderr)).toEqual({ code: 'usage', message: "Unknown option '--automation-name'" })
    expect(inst.counts.api).toBe(2) // exactly one refresh
    expect(calls).toEqual([''])
  })

  it('on a cold cache the document is fetched once and the flag is refused with the same words', async () => {
    const inst = fakeInstance({ routes: widgets([]) })
    const r = setup(inst)
    await login(r)
    const res = await r.run(['widgets', 'list', '--automation-name', 'lead'])
    expect(res.code).toBe(2)
    expect(errOf(res.stderr)).toEqual({ code: 'usage', message: "Unknown option '--automation-name'" })
    expect(inst.counts.api).toBe(1)
  })

  it('after the server learns the filter, the next call refreshes the stale cache once and sends it', async () => {
    const calls: string[] = []
    let doc: unknown = apiDoc()
    const inst = fakeInstance({ routes: widgets(calls) })
    const served = {
      fetch: async (req: Request) =>
        new URL(req.url).pathname === '/api/v1/openapi.json' ? json(doc) : inst.fetch(req),
    }
    const r = setup({ ...inst, fetch: served.fetch })
    await login(r)
    expect((await r.run(['widgets', 'list'])).code).toBe(0)
    expect((await r.run(['widgets', 'list', '--automation-name', 'lead'])).code).toBe(2)
    doc = withFilter() // the server deploy
    const res = await r.run(['widgets', 'list', '--automation-name', 'lead'])
    expect(res.code).toBe(0)
    expect(calls).toEqual(['', '?automation_name=lead'])
  })
})

describe('what is not the flag', () => {
  it('no login, flag known: exit 2, code no_credential', async () => {
    const r = setup(fakeInstance({ api: withFilter(), routes: widgets([]) }), { VIBASE_SERVER: SERVER })
    const res = await r.run(['widgets', 'list', '--automation-name', 'lead'])
    expect(res.code).toBe(2)
    expect(errOf(res.stderr).code).toBe('no_credential')
  })

  it('no login, flag unknown: usage first (the flag is parsed before the credential is looked up), so a caller must prove the login with a call that has no such flag', async () => {
    const r = setup(fakeInstance({ routes: widgets([]) }), { VIBASE_SERVER: SERVER })
    const res = await r.run(['widgets', 'list', '--automation-name', 'lead'])
    expect(res.code).toBe(2)
    expect(errOf(res.stderr).code).toBe('usage')
  })

  it('a stale cache whose refresh fails on the network: not usage, never read as "the server lacks the flag"', async () => {
    let down = false
    const inst = fakeInstance({ routes: widgets([]) })
    const r = setup({
      ...inst,
      fetch: async (req: Request) => {
        if (down && new URL(req.url).pathname.endsWith('/openapi.json')) throw new TypeError('fetch failed')
        return inst.fetch(req)
      },
    })
    await login(r)
    expect((await r.run(['widgets', 'list'])).code).toBe(0)
    down = true
    const res = await r.run(['widgets', 'list', '--automation-name', 'lead'])
    expect(res.code).not.toBe(0)
    expect(errOf(res.stderr).code).not.toBe('usage')
  })

  it('a 401 on a known flag: exit 1, the API error, never usage', async () => {
    const inst = fakeInstance({
      api: withFilter(),
      routes: () => json({ error: { code: 'unauthorized', message: 'bad key' } }, 401),
    })
    const r = setup(inst)
    await login(r)
    const res = await r.run(['widgets', 'list', '--automation-name', 'lead'])
    expect(res.code).toBe(1)
    expect(errOf(res.stderr).code).toBe('unauthorized')
  })

  it('a network failure: exit 1, and its code is not usage', async () => {
    const inst = fakeInstance({
      api: withFilter(),
      routes: () => {
        throw new TypeError('fetch failed')
      },
    })
    const r = setup(inst)
    await login(r)
    const res = await r.run(['widgets', 'list', '--automation-name', 'lead'])
    expect(res.code).toBe(1)
    expect(errOf(res.stderr).code).not.toBe('usage')
    expect(res.stderr).not.toContain('Unknown option')
  })
})
