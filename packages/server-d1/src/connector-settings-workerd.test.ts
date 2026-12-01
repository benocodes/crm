import { fileURLToPath } from 'node:url'
import { BASE, PAIRED_ORG, bundleWorker, startWorkerd, type Bundle, type Workerd } from '@vibase/auth/test'
import { uuidv7 } from '@vibase/storage'
import { seedMembership, seedPrincipal } from '@vibase/storage-d1/test/seed'
import { createVibaseRegistry } from '@vibase/api'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { authKitOver } from './test/auth-kit.js'

// [[CHN737]] D7-D9 in workerd ([[CHN748]] group 6): the real Worker module with no Gmail variable and a real Better Auth session. The owner's PUT configures Gmail, and the connect operation of the
// same Worker answers from it; a member is refused; with the deployment's Gmail variables the same PUT is 409.
const ENTRY = fileURLToPath(new URL('./test/entry-mint.ts', import.meta.url))
const BINDINGS = {
  AUTH_PROVIDER: 'better-auth',
  PUBLIC_BASE_URL: BASE,
  OPEN_ADMISSION: '1',
  CREDENTIALS_KEY: Buffer.from(new Uint8Array(32).fill(11)).toString('base64'),
  OAUTH_STATE_SECRET: 'workerd-state-secret',
}
const CLIENT = { id: 'workerd-client.apps.googleusercontent.com', secret: 'PLAIN_CANARY_workerd_secret' }
const PUT = { settings: { client_id: CLIENT.id }, secrets: { client_secret: CLIENT.secret } }
const declared = createVibaseRegistry().declaredScopes()

let bundle: Bundle
const running: Workerd[] = []
beforeAll(async () => {
  bundle = await bundleWorker(ENTRY)
}, 120_000)
afterAll(async () => {
  for (const w of running) await w.dispose()
  bundle?.dispose()
})

async function start(extra: Record<string, string> = {}) {
  const w = await startWorkerd({ bundle, bindings: { ...BINDINGS, ...extra }, paired: true })
  running.push(w)
  const kit = authKitOver(w.call as never, BASE, declared)
  const person = async (role: 'owner' | 'member') => {
    const { userId, cookie } = await kit.signUp(`${role}@x.test`)
    const id = uuidv7()
    await seedPrincipal(w.d1, {
      id,
      kind: 'user',
      email: `${role}@x.test`,
      authProvider: 'better-auth',
      authSubject: userId,
    })
    await seedMembership(w.d1, { organizationId: PAIRED_ORG, userId: id, role })
    return kit.sessionJwt(cookie)
  }
  const call = async (method: string, path: string, token: string, body?: unknown) => {
    const res = await w.call(path, {
      method,
      headers: { authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body }),
    })
    const text = await res.text()
    return { status: res.status, text, body: JSON.parse(text) as any }
  }
  return { w, person, call }
}

describe('the composed Worker in workerd', () => {
  it('with no Gmail variables: the owner sets Gmail, reads it back and connects with it; a member is refused', async () => {
    const { w, person, call } = await start()
    const [owner, member] = [await person('owner'), await person('member')]
    const connect = () => call('POST', '/meta/v1/connections/authorize', owner, { provider: 'google' })
    const off = await connect()
    expect([off.status, off.body.error?.code]).toEqual([501, 'provider_not_configured'])

    const refused = await call('PUT', '/connector-settings/gmail', member, PUT)
    expect([refused.status, refused.body.error?.code]).toEqual([403, 'owner_required'])
    expect(await w.controlRows('select * from connector_settings')).toEqual([])

    const put = await call('PUT', '/connector-settings/gmail', owner, PUT)
    expect(put.status, put.text).toBe(200)
    const get = await call('GET', '/connector-settings/gmail', owner)
    expect([get.status, get.body.source, get.body.status.configured, get.body.settings.client_id]).toEqual([
      200,
      'database',
      true,
      CLIENT.id,
    ])
    // The same Worker, well inside the loader's 30 s: it had answered "not configured" above.
    const on = await connect()
    expect(on.status, on.text).toBe(200)
    expect(new URL(on.body.authorize_url).searchParams.get('client_id')).toBe(CLIENT.id)
    expect([put.text, get.text, ...w.logs].join('\n')).not.toContain(CLIENT.secret)
  }, 60_000)

  it('with the deployment’s Gmail variables the same PUT is 409 set_by_deployment', async () => {
    const { w, person, call } = await start({
      GOOGLE_CLIENT_ID: 'env-client.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'env-secret',
    })
    const res = await call('PUT', '/connector-settings/gmail', await person('owner'), PUT)
    expect([res.status, res.body.error?.code]).toEqual([409, 'set_by_deployment'])
    expect(await w.controlRows('select * from connector_settings')).toEqual([])
  }, 60_000)
})
