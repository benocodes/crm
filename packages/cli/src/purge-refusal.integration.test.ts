import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { composeD1Worker } from '@vibase/server-d1/compose'
import { bootstrapD1 } from '@vibase/server-d1/bootstrap'
import {
  AUTH_BASE,
  AUTH_SECRET,
  authKit,
  openControlDb,
  openWorkerPair,
  seedAgent,
  seedMailbox,
  seedMembership,
  seedPrincipal,
  type WorkerPair,
} from '@vibase/server-d1/test'
import { rig } from './test/harness.js'

// [[CHN870]] group 1 ([[CHN857]] D17): `vibase connections purge` is refused whatever the CLI signed in as, against the real Worker (`better-auth`):
// the CLI's own token is a token issued to an OAuth client, an agent account's and an API key are agents. Nothing is written.
let w: WorkerPair
let bootUser: string
let n = 0
const id = () => `0190b2c4-0000-7000-8000-${String(++n).padStart(12, '0')}`
const rigs: ReturnType<typeof rig>[] = []
beforeAll(async () => {
  w = await openWorkerPair()
})
afterAll(() => w.dispose())
afterEach(() => {
  while (rigs.length) rigs.pop()!.dispose()
})
beforeEach(async () => {
  await w.reset()
  await bootstrapD1(
    w.d1,
    { organizationName: 'Acme', authProvider: 'better-auth', authOrgId: 'better-auth', publicBaseUrl: AUTH_BASE },
    { control: openControlDb(w.control) },
  )
  bootUser = id()
  await seedPrincipal(w.d1, { id: bootUser, kind: 'user', email: 'boot@x.test' })
})

async function person(role: 'owner' | 'member') {
  const kit = authKit(w.control)
  const email = `${role}-${++n}@x.test`
  const { userId, cookie } = await kit.signUp(email)
  const uid = id()
  await seedPrincipal(w.d1, { id: uid, kind: 'user', email, authProvider: 'better-auth', authSubject: userId })
  await seedMembership(w.d1, { userId: uid, role })
  return { cookie, id: uid }
}
async function agentAccount(scopes: string[]) {
  const kit = authKit(w.control)
  const { userId, cookie } = await kit.signUp(`agent-${++n}@x.test`)
  const aid = id()
  await seedAgent(w.d1, { id: aid, createdBy: bootUser, scopes })
  await w.d1
    .prepare('update agents set auth_provider = ?, auth_subject = ? where id = ?')
    .bind('better-auth', userId, aid)
    .run()
  return { cookie, id: aid }
}

function cli() {
  const worker = composeD1Worker({
    DB: w.d1,
    CONTROL_DB: w.control,
    AUTH_PROVIDER: 'better-auth',
    AUTH_SECRET,
    PUBLIC_BASE_URL: AUTH_BASE,
  })
  let userCode = ''
  const r = rig({
    fetch: async (req) => {
      const res = await worker.fetch(req)
      if (new URL(req.url).pathname === '/auth/device/code') userCode = ((await res.clone().json()) as any).user_code
      return res
    },
  })
  rigs.push(r)
  const page = (path: string, cookie: string, body?: unknown) =>
    worker.fetch(
      new Request(AUTH_BASE + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          origin: AUTH_BASE,
          'cf-connecting-ip': `198.51.100.${(++n % 200) + 1}`,
          cookie,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    )
  const login = async (cookie: string) => {
    let approved = false
    return r.run(['login', '--server', AUTH_BASE], {
      sleep: async () => {
        if (approved) return
        approved = true
        expect((await page(`/auth/device?user_code=${userCode}`, cookie)).status).toBe(200)
        expect((await page('/auth/device/approve', cookie, { userCode })).status).toBe(200)
      },
    })
  }
  return { r, login }
}

const counted = async () => ({
  connections: (await w.d1.prepare('select * from connections order by id').all()).results,
  purges: (await w.d1.prepare('select * from connection_purges').all()).results,
  events: (await w.d1.prepare('select * from events').all()).results,
  credentials: (await w.control.prepare('select * from connection_credentials').all()).results,
})

describe('vibase connections purge is refused', () => {
  it.each([
    ['the mailbox owner (a member)', 'member', 'session_required'],
    ['the workspace owner', 'owner', 'session_required'],
    ['an agent account', 'agent', 'user_required'],
  ] as const)('%s signed in by the CLI: %s', async (_n, who, code) => {
    const holder = await person('member')
    const box = await seedMailbox(w, { ownerId: holder.id, address: 'ann@acme.test' })
    const signedIn =
      who === 'member' ? holder : who === 'owner' ? await person('owner') : await agentAccount(['connections:read'])
    const c = cli()
    expect((await c.login(signedIn.cookie)).code).toBe(0)
    const before = await counted()
    const res = await c.r.run(['connections', 'purge', box.ids[0]!, '--confirm', box.address])
    expect(res.code, res.stdout).toBe(1)
    expect(JSON.parse(res.stderr).error.code, res.stderr).toBe(code)
    expect(await counted()).toEqual(before)
  })
})
