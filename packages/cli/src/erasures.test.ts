// [[CORE897]]: `vibase erasures list` and `get` come to the CLI from the registry's OpenAPI like every other command; no CLI code is involved.
import { afterEach, expect, it } from 'vitest'
import { createVibaseRegistry } from '../../api/src/operations.js'
import { createApp } from '../../api/src/rest/app.js'
import { coldStorage } from '../../api/src/test/storage.js'
import { fakeInstance, json, KEY, rig, SERVER } from './test/harness.js'

const rigs: ReturnType<typeof rig>[] = []
afterEach(() => {
  while (rigs.length) rigs.pop()!.dispose()
})

it('erasures list calls GET /meta/v1/erasures with the filter as written; erasures get calls GET /meta/v1/erasures/<id>', async () => {
  const app = createApp({ storage: coldStorage(), registry: createVibaseRegistry() })
  const doc = async (path: string) => (await app.request(path)).json()
  const id = '0190b2c4-0000-7000-8000-00000000c001'
  const record = { id, status: 'done' }
  const instance = fakeInstance({
    api: await doc('/api/v1/openapi.json'),
    meta: await doc('/meta/v1/openapi.json'),
    routes: (req) => {
      const path = new URL(req.url).pathname
      if (path === '/meta/v1/erasures') return json({ data: [record], next_cursor: null })
      if (path === `/meta/v1/erasures/${id}`) return json(record)
      return undefined
    },
  })
  const r = rig({ fetch: instance.fetch, env: { VIBASE_SERVER: SERVER, VIBASE_API_KEY: KEY } })
  rigs.push(r)
  const list = await r.run(['erasures', 'list', '--status', 'eq.done'])
  expect(list.code, list.stderr).toBe(0)
  expect(JSON.parse(list.stdout).data).toEqual([record])
  const get = await r.run(['erasures', 'get', id])
  expect(get.code, get.stderr).toBe(0)
  expect(JSON.parse(get.stdout)).toEqual(record)
  const sent = r.seen.map((x) => new URL(x.url)).filter((u) => u.pathname.startsWith('/meta/v1/erasures'))
  expect(sent.map((u) => u.pathname + u.search)).toEqual([
    '/meta/v1/erasures?status=eq.done',
    `/meta/v1/erasures/${id}`,
  ])
  expect(r.seen.filter((x) => new URL(x.url).pathname.startsWith('/meta/v1/erasures')).map((x) => x.method)).toEqual([
    'GET',
    'GET',
  ])
})
