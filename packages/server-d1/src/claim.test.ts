import { createHash } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { d1Binding, openControlDb, writeControlMarker } from '@vibase/storage-d1'
import { createMigrationTracker } from '@vibase/storage-d1/test'
import { seedMembership, seedPrincipal } from '@vibase/storage-d1/test/seed'
import { execute } from '@vibase/storage'
import { initDeploymentOperation } from './init-deployment.js'
import { AUTH_BASE } from './test/auth-kit.js'
import {
  DAY,
  betterAuthWorker,
  dump,
  invite,
  resetClaimable,
  rows,
  signUp,
  tokenOf,
  type Send,
} from './test/claim-kit.js'
import { fakeEmail } from './test/fake-email.js'
import { openWorkerPair, type WorkerPair } from './test/kit.js'

// [[CORE733]] D1-D3, D5, D6, D8-D10: `GET`/`POST /auth/claim` through the composed Worker on both real D1 databases. The starting state is a bootstrap with no owner email (D10).
let w: WorkerPair
let orgId: string
let systemId: string
let send: Send
beforeAll(async () => {
  w = await openWorkerPair()
})
afterAll(() => w.dispose())
beforeEach(async () => {
  ;({ organizationId: orgId, systemId } = await resetClaimable(w))
  send = betterAuthWorker({ DB: w.d1, CONTROL_DB: w.control })
})

const crm = (text: string, ...binds: unknown[]) => rows(w.d1, text, ...binds)
const ctl = (text: string, ...binds: unknown[]) => rows(w.control, text, ...binds)
const claim = (email: string, on: Send = send) => on('/auth/claim', { body: { email } })
const controlWrites = async () => ({
  invitations: await ctl('select * from invitations order by id'),
  audit: await ctl('select * from control_audit order by id'),
})
async function seedOwner(provider: string, email = 'boss@x.test') {
  const id = uuidv7()
  await seedPrincipal(w.d1, { id, kind: 'user', email, authProvider: provider, authSubject: `sub-${id}` })
  return seedMembership(w.d1, { organizationId: orgId, userId: id, role: 'owner' })
}

describe('GET /auth/claim reads the owner state (D2)', () => {
  const read = async () => {
    const res = await send('/auth/claim')
    return { status: res.status, cache: res.headers.get('cache-control'), body: (await res.json()) as unknown }
  }
  const claimable = (value: boolean) => ({ status: 200, cache: 'no-store', body: { claimable: value } })

  it('the empty state (no owner, no invitation) is claimable: exactly one key, no-store', async () => {
    expect(await ctl('select * from invitations')).toEqual([])
    expect(await read()).toStrictEqual(claimable(true))
  })

  it('a pending owner invitation does not close it', async () => {
    await invite(w, { organizationId: orgId, email: 'a@x.test', role: 'owner', createdBy: systemId })
    expect(await read()).toStrictEqual(claimable(true))
  })

  it('only a soft-deleted owner membership: claimable; the same membership live: not', async () => {
    const id = await seedOwner('better-auth')
    expect(await read()).toStrictEqual(claimable(false))
    await w.d1.prepare('update memberships set deleted_at = ? where id = ?').bind(new Date().toISOString(), id).run()
    expect(await read()).toStrictEqual(claimable(true))
  })

  it('a live owner of any provider closes it', async () => {
    await seedOwner('clerk')
    expect(await read()).toStrictEqual(claimable(false))
  })

  it('a live member is not an owner', async () => {
    const id = uuidv7()
    await seedPrincipal(w.d1, { id, kind: 'user' })
    await seedMembership(w.d1, { organizationId: orgId, userId: id, role: 'member' })
    expect(await read()).toStrictEqual(claimable(true))
  })

  it.each(['clerk', 'none'])('on a %s Worker the route is the JSON 404, any method', async (provider) => {
    const on = betterAuthWorker({
      DB: w.d1,
      CONTROL_DB: w.control,
      AUTH_PROVIDER: provider === 'none' ? undefined : provider,
    })
    for (const res of [await on('/auth/claim'), await claim('a@x.test', on)]) {
      expect(res.status).toBe(404)
      expect(await res.json()).toEqual({ error: { code: 'not_found', message: 'no such route' } })
    }
    expect(await ctl('select * from invitations')).toEqual([])
  })

  it('before initialisation both methods are 503 not_initialised', async () => {
    await w.reset()
    for (const res of [await send('/auth/claim'), await claim('a@x.test')]) {
      expect(res.status).toBe(503)
      expect(((await res.json()) as any).error.code).toBe('not_initialised')
    }
    expect(await ctl('select * from invitations')).toEqual([])
  })

  it('with migrations pending both methods are 503 migrations_pending', async () => {
    await w.d1.prepare('drop table d1_migrations').run()
    await createMigrationTracker(w.d1)
    const on = betterAuthWorker({ DB: w.d1, CONTROL_DB: w.control })
    for (const res of [await on('/auth/claim'), await claim('a@x.test', on)]) {
      expect(res.status).toBe(503)
      expect(((await res.json()) as any).error.code).toBe('migrations_pending')
    }
    expect(await ctl('select * from invitations')).toEqual([])
  })
})

describe('a claim issues a working first-owner invitation (D3, D8)', () => {
  it('201 {url, expires_at}: every earlier live owner invitation (another email too) is revoked, audited by the system principal; nothing emailed; the CRM database untouched', async () => {
    const earlier = [
      await invite(w, { organizationId: orgId, email: 'first@x.test', role: 'owner', createdBy: systemId }),
      await invite(w, { organizationId: orgId, email: 'second@x.test', role: 'owner', createdBy: systemId }),
    ]
    const email = fakeEmail()
    const on = betterAuthWorker({
      DB: w.d1,
      CONTROL_DB: w.control,
      EMAIL: email,
      AUTH_EMAIL_FROM: 'invites@vibase.test',
    })
    const crmBefore = await dump(w.d1)
    const auditBefore = (await controlWrites()).audit
    const t0 = Date.now()
    const res = await claim('  Ann@X.Test ', on)
    expect(res.status, await res.clone().text()).toBe(201)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = (await res.json()) as { url: string; expires_at: string }
    expect(Object.keys(body).sort()).toEqual(['expires_at', 'url'])
    expect(body.url).toMatch(new RegExp(`^${AUTH_BASE}/app/invite#token=[A-Za-z0-9_-]{43}$`))
    expect(Date.parse(body.expires_at) - t0).toBeGreaterThanOrEqual(7 * DAY)
    expect(Date.parse(body.expires_at) - Date.now()).toBeLessThanOrEqual(7 * DAY)

    const live = await ctl('select * from invitations where revoked_at is null and accepted_at is null')
    expect(live).toEqual([
      expect.objectContaining({
        organization_id: orgId,
        email: 'ann@x.test',
        role: 'owner',
        created_by: systemId,
        delivery: 'link',
        expires_at: body.expires_at,
        token_hash: createHash('sha256').update(tokenOf(body.url)).digest('hex'),
      }),
    ])
    for (const e of earlier)
      expect((await ctl('select revoked_at from invitations where id = ?', e.id))[0]!.revoked_at).not.toBeNull()
    const known = new Set(auditBefore.map((r) => r.id))
    const added = (await controlWrites()).audit.filter((r) => !known.has(r.id))
    expect(added.map((r) => [r.action, r.actor_id, r.target_id]).sort()).toEqual(
      [
        ['invitation.created', systemId, live[0]!.id],
        ['invitation.revoked', systemId, earlier[0]!.id],
        ['invitation.revoked', systemId, earlier[1]!.id],
      ].sort(),
    )
    // The token is returned once and stored only as its hash.
    expect(JSON.stringify(await dump(w.control))).not.toContain(tokenOf(body.url))
    expect(email.sent).toEqual([])
    expect(await dump(w.d1)).toEqual(crmBefore)
  })

  it('the returned token, settled through the existing sign-up, makes the owner with one membership.created; the instance then closes', async () => {
    const res = await claim('ann@x.test')
    expect(res.status, await res.clone().text()).toBe(201)
    const { url } = (await res.json()) as { url: string }
    const up = await signUp(send, 'ann@x.test', tokenOf(url))
    expect(up.status, await up.clone().text()).toBe(200)
    expect(up.headers.get('set-cookie')).toContain('session')
    expect(
      await crm(
        'select m.role, u.email, u.email_verified from memberships m join users u on u.id = m.user_id where m.deleted_at is null',
      ),
    ).toEqual([{ role: 'owner', email: 'ann@x.test', email_verified: 0 }])
    expect(await crm("select actor_id from events where type = 'membership.created'")).toEqual([{ actor_id: systemId }])
    expect(await (await send('/auth/claim')).json()).toStrictEqual({ claimable: false })
  })

  it('a later claim replaces an abandoned one, whatever its email: the first link no longer signs up', async () => {
    const one = (await (await claim('one@x.test')).json()) as { url: string }
    const two = (await (await claim('two@x.test')).json()) as { url: string }
    expect((await signUp(send, 'one@x.test', tokenOf(one.url))).status).toBe(403)
    expect((await signUp(send, 'two@x.test', tokenOf(two.url))).status).toBe(200)
  })

  it('the content type may carry parameters', async () => {
    const res = await send('/auth/claim', {
      raw: JSON.stringify({ email: 'ann@x.test' }),
      contentType: 'Application/JSON; charset=utf-8',
    })
    expect(res.status, await res.clone().text()).toBe(201)
  })
})

describe('every refusal writes nothing (D9)', () => {
  type Case = {
    name: string
    status: number
    code: string
    arrange?: () => Promise<Send | undefined>
    request: (on: Send) => Promise<Response>
  }
  const post =
    (raw: string, contentType = 'application/json') =>
    (on: Send) =>
      on('/auth/claim', { raw, contentType })
  const good = (on: Send) => claim('ann@x.test', on)
  /** A paired instance with a deployment row but neither an organisation nor a system principal. */
  const unseeded = async () => {
    await w.reset()
    await w.d1.prepare('drop table if exists d1_migrations').run()
    const link = { organizationId: uuidv7(), authProvider: 'better-auth', authOrgId: 'better-auth' } as const
    await execute(
      d1Binding(w.d1, link),
      { kind: 'internal', organizationId: link.organizationId },
      initDeploymentOperation(link),
    )
    await writeControlMarker(openControlDb(w.control), link.organizationId)
    return link.organizationId
  }

  const cases: Case[] = [
    {
      name: 'a JSON body sent as text/plain',
      status: 400,
      code: 'validation_error',
      request: post('{"email":"ann@x.test"}', 'text/plain'),
    },
    {
      name: 'a form body',
      status: 400,
      code: 'validation_error',
      request: post('email=ann%40x.test', 'application/x-www-form-urlencoded'),
    },
    {
      name: 'no content type and no body',
      status: 400,
      code: 'validation_error',
      request: (on) => on('/auth/claim', { method: 'POST' }),
    },
    { name: 'broken JSON', status: 400, code: 'validation_error', request: post('{"email":') },
    { name: 'a JSON null', status: 400, code: 'validation_error', request: post('null') },
    { name: 'a JSON string', status: 400, code: 'validation_error', request: post('"ann@x.test"') },
    { name: 'no email', status: 400, code: 'validation_error', request: post('{}') },
    {
      name: 'an email that is not text',
      status: 400,
      code: 'validation_error',
      request: post('{"email":["a@x.test"]}'),
    },
    { name: 'a bad address', status: 400, code: 'validation_error', request: post('{"email":"not-an-address"}') },
    {
      name: 'a live owner',
      status: 409,
      code: 'already_claimed',
      arrange: async () => {
        await seedOwner('better-auth')
        return undefined
      },
      request: good,
    },
    {
      name: 'a live member invitation for the address',
      status: 409,
      code: 'invitation_exists',
      arrange: async () => {
        await invite(w, { organizationId: orgId, email: 'ann@x.test', role: 'member', createdBy: systemId })
        // A live owner invitation for another address stays live too: the refusal revokes nothing.
        await invite(w, { organizationId: orgId, email: 'other@x.test', role: 'owner', createdBy: systemId })
        return undefined
      },
      request: good,
    },
    {
      name: 'neither an organisation nor a system principal',
      status: 503,
      code: 'not_initialised',
      arrange: async () => {
        await unseeded()
        return betterAuthWorker({ DB: w.d1, CONTROL_DB: w.control })
      },
      request: good,
    },
    {
      name: 'an organisation but no system principal',
      status: 503,
      code: 'not_initialised',
      arrange: async () => {
        const id = await unseeded()
        const at = new Date().toISOString()
        await w.d1
          .prepare('insert into organizations (id, name, created_at, updated_at) values (?, ?, ?, ?)')
          .bind(id, 'Acme', at, at)
          .run()
        return betterAuthWorker({ DB: w.d1, CONTROL_DB: w.control })
      },
      request: good,
    },
    {
      name: 'a system principal but no organisation',
      status: 503,
      code: 'not_initialised',
      arrange: async () => {
        await unseeded()
        await seedPrincipal(w.d1, { id: uuidv7(), kind: 'system' })
        return betterAuthWorker({ DB: w.d1, CONTROL_DB: w.control })
      },
      request: good,
    },
    ...['PUT', 'PATCH', 'DELETE', 'OPTIONS'].map((method) => ({
      name: `the method ${method}`,
      status: 405,
      code: 'method_not_allowed',
      request: (on: Send) => on('/auth/claim', { method }),
    })),
  ]

  it.each(cases)('$name: $status $code, invitations and control_audit unchanged', async (c) => {
    const on = (await c.arrange?.()) || send
    const before = await controlWrites()
    const crmBefore = await dump(w.d1)
    const res = await c.request(on)
    const body = (await res.json()) as { error: { code: string; message: string } }
    expect([res.status, body.error?.code]).toEqual([c.status, c.code])
    expect(Object.keys(body)).toEqual(['error'])
    expect(typeof body.error.message).toBe('string')
    if (c.status === 405) expect(res.headers.get('allow')).toBe('GET, POST')
    expect(await controlWrites()).toEqual(before)
    expect(await dump(w.d1)).toEqual(crmBefore)
  })

  it('HEAD is 405 too', async () => {
    const before = await controlWrites()
    const res = await send('/auth/claim', { method: 'HEAD' })
    expect([res.status, res.headers.get('allow')]).toEqual([405, 'GET, POST'])
    expect(await controlWrites()).toEqual(before)
  })
})
