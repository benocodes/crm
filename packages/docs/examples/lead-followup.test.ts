// [[DX995]] group 8 ([[DX992]] D12): the worked example on the "Deploy an automation" page. Its scopes are read from the operation registry, its wait and its
// decisions are proven with a fake step and a fake Vibase, and the page shows this file byte for byte.
import { readFileSync } from 'node:fs'
import { createVibaseRegistry, WEBHOOK_DELIVERY_SCOPE_STRING } from '@vibase/api'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { builtInOperations } from '../../sdk/src/generated/operations.js'
import { eventRecord, makeEnv } from '../../automation/test/helpers.js'
import automation, { LeadFollowup } from './lead-followup.js'

afterEach(() => vi.unstubAllGlobals())

const IDS = {
  interaction: '0192f4a0-0000-7000-8000-000000000001',
  identity: '0192f4a0-0000-7000-8000-000000000002',
  contact: '0192f4a0-0000-7000-8000-000000000003',
  connection: '0192f4a0-0000-7000-8000-000000000004',
  agent: '0192f4a0-0000-7000-8000-000000000009',
}
const SUBMITTED = '2026-12-12T10:00:00.000Z'
const submission = (over: Record<string, unknown> = {}) =>
  eventRecord({
    type: 'interaction.created',
    resource_type: 'interaction',
    resource_id: IDS.interaction,
    actor_id: IDS.agent,
    after: {
      id: IDS.interaction,
      kind: 'message',
      channel: 'form',
      direction: 'inbound',
      created_at: SUBMITTED,
      ...over,
    },
    created_at: '2026-12-12T10:01:00.000Z',
  })

interface Request {
  method: string
  path: string
  body: unknown
}

/** A Vibase that holds one lead (with or without a booking since the submission) and one mailbox; every request is kept. */
function fakeVibase(o: { bookings?: number; connections?: number } = {}) {
  const requests: Request[] = []
  const json = (status: number, value: unknown) => Response.json(value, { status })
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ method, path: url.pathname + url.search, body })
    if (url.pathname === `/api/v1/interactions/${IDS.interaction}`)
      return json(200, {
        id: IDS.interaction,
        participants: [{ identity_id: IDS.identity, role: 'from', name: 'Lee' }],
      })
    if (url.pathname === `/api/v1/identities/${IDS.identity}`)
      return json(200, { id: IDS.identity, kind: 'email', value: 'lee@example.test', contact_id: IDS.contact })
    if (url.pathname === '/api/v1/calendar-events')
      return json(200, {
        data: Array.from({ length: o.bookings ?? 0 }, (_, i) => ({ id: `b${i}` })),
        next_cursor: null,
      })
    if (url.pathname === '/meta/v1/connections')
      return json(200, {
        data: Array.from({ length: o.connections ?? 1 }, (_, i) => ({
          id: i === 0 ? IDS.connection : `c${i}`,
          status: 'active',
        })),
        next_cursor: null,
      })
    if (url.pathname === '/api/v1/messages/send' && method === 'POST') return json(202, { id: 'execution' })
    return json(404, { error: { code: 'not_found', message: `no route ${method} ${url.pathname}` } })
  }
  return { requests, fetch }
}

/** A step that runs what it is given once and records the sleeps. */
function fakeStep() {
  const names: string[] = []
  const sleeps: { name: string; until: Date }[] = []
  const step = {
    do: async (name: string, ...rest: unknown[]) => {
      names.push(name)
      return (rest.at(-1) as () => Promise<unknown>)()
    },
    sleepUntil: async (name: string, until: Date) => {
      names.push(name)
      sleeps.push({ name, until })
    },
  }
  return { step, names, sleeps }
}

async function run(o: { bookings?: number; connections?: number } = {}, payload: unknown = submission()) {
  const vibase = fakeVibase(o)
  vi.stubGlobal('fetch', vibase.fetch)
  const { step, names, sleeps } = fakeStep()
  const { env } = makeEnv()
  const result = await new LeadFollowup({} as never, { ...env, VIBASE_URL: 'http://vibase.test' } as never).run(
    { payload } as never,
    step as never,
  )
  return { result, requests: vibase.requests, names, sleeps }
}

const sends = (requests: Request[]) => requests.filter((r) => r.method === 'POST' && r.path === '/api/v1/messages/send')

describe('the worked example: scopes (D12)', () => {
  const registry = createVibaseRegistry().operations() as unknown as Array<{
    name: string
    scope?: { resource: string; action: string }
  }>
  const operationOf = (method: string, path: string): string => {
    const pathname = path.split('?')[0]!
    const hit = Object.entries(builtInOperations as Record<string, { http: string; path: string }>).find(
      ([, e]) => e.http === method && new RegExp(`^${e.path.replace(/\{[^}]+\}/g, '[^/]+')}$`).test(pathname),
    )
    if (!hit) throw new Error(`no operation for ${method} ${path}`)
    return hit[0]
  }

  it('declares exactly the scope of every operation the run calls, read from the registry', async () => {
    const { requests } = await run()
    // The delivery scope, the read scope of each `on` type (from the event-type map `checkEventTypes` reads), and the scopes of the calls.
    const eventTypes = createVibaseRegistry().eventTypes() as unknown as Map<
      string,
      { scope?: string; action?: string }
    >
    const needed = new Set<string>([WEBHOOK_DELIVERY_SCOPE_STRING])
    for (const type of automation.on) {
      const decl = eventTypes.get(type.slice(0, type.indexOf('.')))
      if (!decl?.scope) throw new Error(`${type} has no read scope in the event-type map`)
      needed.add(`${decl.scope}:${decl.action ?? 'read'}`)
    }
    for (const r of requests) {
      const op = registry.find((x) => x.name === operationOf(r.method, r.path))
      if (!op?.scope) throw new Error(`${r.method} ${r.path} has no scope in the registry`)
      needed.add(`${op.scope.resource}:${op.scope.action}`)
    }
    expect(requests.length).toBe(5)
    expect(automation.scopes).not.toContain('identities:read')
    expect([...automation.scopes].sort()).toEqual([...needed].sort())
  })
})

describe('the worked example: the wait and the decision (D12)', () => {
  it('sleeps until the submission time plus five minutes and a two-minute margin, not from the delivery', async () => {
    const { sleeps } = await run()
    expect(sleeps).toEqual([{ name: 'wait for a booking', until: new Date('2026-12-12T10:07:00.000Z') }])
  })

  it('looks for a booking since the submission that is not cancelled', async () => {
    const { requests } = await run()
    const list = requests.find((r) => r.path.startsWith('/api/v1/calendar-events'))!
    const query = new URL(list.path, 'http://x').searchParams
    expect(query.get('contact_id')).toBe(IDS.contact)
    expect(query.get('booked_at')).toBe(`gte.${SUBMITTED}`)
    expect(query.get('status')).toBe('neq.cancelled')
  })

  it('sends nothing when the lead has booked', async () => {
    const { result, requests } = await run({ bookings: 1 })
    expect(result).toEqual({ outcome: 'booked' })
    expect(sends(requests)).toEqual([])
  })

  it('sends exactly one email to the lead when there is no booking', async () => {
    const { result, requests } = await run({ bookings: 0 })
    expect(result).toEqual({ outcome: 'sent' })
    expect(sends(requests)).toHaveLength(1)
    expect(sends(requests)[0]!.body).toMatchObject({
      connection_id: IDS.connection,
      mode: 'new',
      to: ['lee@example.test'],
      idempotency_key: `lead-followup-${IDS.interaction}`,
    })
  })

  it('sends nothing when it cannot tell which mailbox to use', async () => {
    const { result, requests } = await run({ connections: 2 })
    expect(result).toEqual({ outcome: 'skipped', reason: 'no_single_mailbox' })
    expect(sends(requests)).toEqual([])
  })

  it('when is true for a form submission and false for anything else', () => {
    const when = automation.when!
    expect(when(submission() as never)).toBe(true)
    expect(when(submission({ channel: 'email' }) as never)).toBe(false)
  })
})

describe('the page shows this file', () => {
  it('its code block equals lead-followup.ts byte for byte', () => {
    const page = readFileSync(new URL('../src/content/docs/guides/deploy-an-automation.md', import.meta.url), 'utf8')
    const source = readFileSync(new URL('./lead-followup.ts', import.meta.url), 'utf8')
    expect(page).toContain(`\`\`\`ts title="automations/lead-followup.ts"\n${source}\`\`\``)
  })
})
