import { fileURLToPath } from 'node:url'
import { BASE, bundleWorker, startWorkerd, type Bundle, type Workerd } from '@vibase/auth/test'
import { uuidv7 } from '@vibase/storage'
import { seedAgent, seedMembership, seedPrincipal } from '@vibase/storage-d1/test/seed'
import { createVibaseRegistry } from '@vibase/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { authKitOver } from './test/auth-kit.js'

// [[API1050]] D4, D6 in workerd: the real Worker module with `AUTOMATIONS` as a Miniflare service binding (a function-backed stub). An agent that carries an automation name, its `automation:<name>`
// subscription, a write that emits a subscribed event and the scheduled handler: the stub receives `POST /<name>` with the signed headers and the delivery reads `delivered`.
// The same Worker without the binding records `no_binding`. The binding is the Worker's own `env.AUTOMATIONS`, never a `fetch` handed in through the composition's deps.
const ENTRY = fileURLToPath(new URL('./test/entry-mint.ts', import.meta.url))
const BINDINGS = {
  AUTH_PROVIDER: 'better-auth',
  PUBLIC_BASE_URL: BASE,
  OPEN_ADMISSION: '1',
  CREDENTIALS_KEY: Buffer.from(new Uint8Array(32).fill(11)).toString('base64'),
  OAUTH_STATE_SECRET: 'workerd-state-secret',
}
const declared = createVibaseRegistry().declaredScopes()
const NAME = 'deal-stage'

interface Seen {
  method: string
  path: string
  headers: Record<string, string>
  body: string
}

let bundle: Bundle
const running: Workerd[] = []
beforeAll(async () => {
  bundle = await bundleWorker(ENTRY)
}, 120_000)
afterAll(async () => {
  for (const w of running) await w.dispose()
  bundle?.dispose()
})

async function start(withBinding: boolean) {
  const seen: Seen[] = []
  const automations = async (req: Request) => {
    seen.push({
      method: req.method,
      path: new URL(req.url).pathname,
      headers: Object.fromEntries(req.headers),
      body: await req.text(),
    })
    return new Response('ok')
  }
  const w = await startWorkerd({
    bundle,
    bindings: BINDINGS,
    paired: true,
    ...(withBinding
      ? {
          extra: {
            serviceBindings: {
              AUTOMATIONS: automations,
            },
          },
        }
      : {}),
  })
  running.push(w)
  const kit = authKitOver(w.call as never, BASE, declared)
  const { userId, cookie } = await kit.signUp('owner@x.test')
  const owner = uuidv7()
  await seedPrincipal(w.d1, {
    id: owner,
    kind: 'user',
    email: 'owner@x.test',
    authProvider: 'better-auth',
    authSubject: userId,
  })
  await seedMembership(w.d1, { userId: owner, role: 'owner' })
  const token = await kit.sessionJwt(cookie)
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await w.call(path, {
      method,
      headers: { authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body }),
    })
    const text = await res.text()
    return { status: res.status, text, body: text ? JSON.parse(text) : null }
  }
  const agent = uuidv7()
  await seedAgent(w.d1, { id: agent, createdBy: owner, scopes: ['events:read', 'tasks:read'] })
  await w.d1.prepare('update agents set automation_name = ? where id = ?').bind(NAME, agent).run()
  const sub = await call('POST', '/meta/v1/webhooks', {
    url: `automation:${NAME}`,
    agent_id: agent,
    event_types: ['task.created'],
  })
  expect(sub.status, sub.text).toBe(201)
  const task = await call('POST', '/api/v1/tasks', { title: 'bound' })
  expect(task.status, task.text).toBe(201)
  await (await w.mf.getWorker()).scheduled({ cron: '* * * * *' })
  const deliveries = await call('GET', `/meta/v1/webhooks/${sub.body.id}/deliveries`)
  expect(deliveries.status, deliveries.text).toBe(200)
  return { w, seen, sub: sub.body, deliveries: deliveries.body.data as any[] }
}

describe('the composed Worker delivers an automation: subscription through env.AUTOMATIONS', () => {
  it('the stub receives POST /<name> with the signed headers and the delivery is delivered', async () => {
    const { seen, deliveries, sub } = await start(true)
    expect(seen).toHaveLength(1)
    const got = seen[0]!
    expect([got.method, got.path]).toEqual(['POST', `/${NAME}`])
    expect(got.headers['webhook-id']).toBe(deliveries[0].event_id)
    expect(got.headers['webhook-timestamp']).toMatch(/^\d+$/)
    expect(got.headers['webhook-signature']).toMatch(/^v1,/)
    expect(JSON.parse(got.body).type).toBe('task.created')
    expect(sub.url).toBe(`automation:${NAME}`)
    expect(deliveries.map((d) => [d.status, d.last_status_code, d.last_error])).toEqual([['delivered', 200, null]])
  }, 60_000)

  it('the same Worker without the binding records no_binding and makes no request', async () => {
    const { w, deliveries } = await start(false)
    expect(deliveries.map((d) => [d.status, d.last_status_code, d.last_error])).toEqual([
      ['pending', null, 'no_binding'],
    ])
    expect(w.logs.join('\n')).not.toMatch(/automations\.vibase\.invalid/)
  }, 60_000)
})
