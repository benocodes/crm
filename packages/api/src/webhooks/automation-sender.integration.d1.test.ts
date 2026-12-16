import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { Webhook } from 'standardwebhooks'
import { ok, openSenderKit, type FetchCall, type SenderKit } from '../test/sender-kit.js'
import { TickBudget } from './budget.js'
import { SEND_MAX_ATTEMPTS } from './sender.js'
import { URL_OK } from '../test/webhook-kit.js'

// [[API1050]] D3-D5, D7: the sender delivers an `automation:<name>` row through the `automations` dependency (the Worker's service binding) with the HTTP path's request and outcome rules,
// re-checks the agent's automation name at send time, and fails `no_binding` when the Worker has no binding. HTTP rows never touch the binding.
let s: SenderKit
beforeAll(async () => {
  s = await openSenderKit()
})
afterAll(() => s.close())
beforeEach(() => s.reset())
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const NAME = 'deal-stage'
const raw = (sql: string, ...binds: unknown[]) => s.k.all(sql, ...binds)
/** A binding fake that records its calls in the kit's shape and answers by `answer`. */
function binding(answer: (call: FetchCall) => Promise<Response> | Response = () => ok(200)) {
  const calls: FetchCall[] = []
  const fn = async (url: string, init: RequestInit): Promise<Response> => {
    const call: FetchCall = {
      url,
      method: String(init.method),
      headers: Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>)),
      body: String(init.body),
      redirect: init.redirect,
      signal: init.signal ?? undefined,
      at: s.now(),
      inFlight: 1,
    }
    calls.push(call)
    return answer(call)
  }
  return { calls, fn }
}
/** An agent carrying the automation name, and its subscription at `automation:<name>` (or the https URL). */
async function automationSub(name: string | null = NAME, url = `automation:${NAME}`) {
  const agent = await s.k.seedAgent(['events:read', 'tasks:read'])
  if (name !== null) await s.k.crm('update agents set automation_name = ? where id = ?', name, agent)
  const sub = await s.k.create(agent, { url })
  return { agent, sub }
}
const row = (id: string) => s.row(id)

describe('the send-time check (D3)', () => {
  for (const [label, change] of [
    ['changed to another name', 'moved-on'],
    ['cleared to null', null],
  ] as const)
    it(`an agent whose automation name was ${label} fails automation_mismatch with no status and no binding call; the eighth failure ends dead`, async () => {
      const { agent, sub } = await automationSub()
      const { delivery } = await s.due(sub.id)
      await s.k.crm('update agents set automation_name = ? where id = ?', change, agent)
      const b = binding()
      await s.send({ automations: () => b.fn })
      const r = await row(delivery)
      expect([r.status, r.last_error, r.last_status_code, r.attempts]).toEqual([
        'pending',
        'automation_mismatch',
        null,
        1,
      ])
      expect(b.calls).toHaveLength(0)
      expect(s.calls).toHaveLength(0)
      for (let i = 1; i < SEND_MAX_ATTEMPTS; i++) {
        s.advance(2 * 86_400_000)
        await s.send({ automations: () => b.fn })
      }
      const end = await row(delivery)
      expect([end.status, end.last_error, end.attempts]).toEqual(['dead', 'automation_mismatch', SEND_MAX_ATTEMPTS])
      expect(b.calls).toHaveLength(0)
    })

  it('a matching name is delivered through the binding', async () => {
    const { sub } = await automationSub()
    const { delivery } = await s.due(sub.id)
    const b = binding()
    await s.send({ automations: () => b.fn })
    expect(b.calls).toHaveLength(1)
    expect((await row(delivery)).status).toBe('delivered')
  })
})

describe('request parity (D4, D5)', () => {
  it('an automation: row and an HTTP row of the same event differ only in URL; the signature verifies; each uses its own transport', async () => {
    const agent = await s.k.seedAgent(['events:read', 'tasks:read'])
    await s.k.crm('update agents set automation_name = ? where id = ?', NAME, agent)
    const viaBinding = await s.k.create(agent, { url: `automation:${NAME}` })
    const viaHttp = await s.k.create(agent, { url: URL_OK })
    const event = await s.k.task('parity')
    await s.k.dispatch()
    const b = binding()
    await s.send({ automations: () => b.fn })
    expect(b.calls).toHaveLength(1)
    expect(s.calls).toHaveLength(1)
    const [bc, hc] = [b.calls[0]!, s.calls[0]!]
    expect(bc.url).toBe(`https://automations.vibase.invalid/${NAME}`)
    expect(hc.url).toBe(URL_OK)
    expect([bc.method, bc.redirect, bc.body]).toEqual([hc.method, hc.redirect, hc.body])
    expect(bc.headers['webhook-id']).toBe(event)
    expect(bc.headers['webhook-timestamp']).toBe(hc.headers['webhook-timestamp'])
    expect(Object.keys(bc.headers).sort()).toEqual(Object.keys(hc.headers).sort())
    expect(bc.headers['Content-Type']).toBe('application/json')
    expect(bc.signal).toBeDefined()
    // Each subscription has its own secret, so the signatures differ; each verifies with its own.
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(s.now())
    expect(() => new Webhook(viaBinding.secret).verify(bc.body, bc.headers)).not.toThrow()
    expect(() => new Webhook(viaHttp.secret).verify(hc.body, hc.headers)).not.toThrow()
  })
})

describe('outcomes over the binding (D4)', () => {
  const CASES: [string, (c: FetchCall) => Promise<Response> | Response, string, string | null, number | null][] = [
    ['2xx', () => ok(204), 'delivered', null, 204],
    ['3xx', () => ok(302), 'pending', 'redirect', 302],
    ['4xx', () => ok(404), 'pending', 'http_status', 404],
    ['5xx', () => ok(503), 'pending', 'http_status', 503],
    [
      'a throw',
      () => {
        throw new Error('boom')
      },
      'pending',
      'connection_failed',
      null,
    ],
  ]
  for (const [label, answer, status, error, code] of CASES)
    it(`${label}: ${status}${error ? ` ${error}` : ''}${code ? ` ${code}` : ''}`, async () => {
      const { sub } = await automationSub()
      const { delivery } = await s.due(sub.id)
      const b = binding(answer)
      await s.send({ automations: () => b.fn })
      const r = await row(delivery)
      expect([r.status, r.last_error, r.last_status_code]).toEqual([status, error, code])
    })

  it('no answer within 10 s is timeout, with the signal aborted', async () => {
    const { sub } = await automationSub()
    const { delivery } = await s.due(sub.id)
    const b = binding(() => new Promise<Response>(() => {}))
    s.autoFire = true
    await s.send({ automations: () => b.fn })
    const r = await row(delivery)
    expect([r.status, r.last_error, r.last_status_code]).toEqual(['pending', 'timeout', null])
    expect(s.timers.map((t) => t.ms)).toEqual([10_000])
    expect(b.calls[0]!.signal?.aborted).toBe(true)
  })
})

describe('no binding and the budget (D4, D7)', () => {
  it('with no automations dependency an automation: row fails no_binding, then dead, while HTTP rows in the same wave deliver', async () => {
    const { sub } = await automationSub()
    const http = await s.subscribe()
    const event = await s.k.task('mixed')
    await s.k.dispatch()
    const ids = async (subId: string) =>
      (await raw('select id from webhook_deliveries where subscription_id = ? and event_id = ?', subId, event))[0]!
        .id as string
    const [autoRow, httpRow] = [await ids(sub.id), await ids(http.sub.id)]
    await s.send()
    expect([(await row(autoRow)).last_error, (await row(autoRow)).last_status_code]).toEqual(['no_binding', null])
    expect((await row(httpRow)).status).toBe('delivered')
    expect(s.calls).toHaveLength(1)
    for (let i = 1; i < SEND_MAX_ATTEMPTS; i++) {
      s.advance(2 * 86_400_000)
      await s.send()
    }
    const end = await row(autoRow)
    expect([end.status, end.last_error]).toEqual(['dead', 'no_binding'])
  })

  it('a binding call is one fetch of the wave cost: a budget of 6 + 5 sends one wave of five automation: rows, and the rest is deferred', async () => {
    await automationSub()
    for (let i = 0; i < 7; i++) await s.k.task(`t${i}`) // 7 events, 1 subscription
    await s.k.dispatch()
    const budget = new TickBudget(11) // a wave is WAVE_QUERIES (6, not spent here) plus one fetch a row
    const b = binding(() => (budget.spend(1), ok(200)))
    const summary = await s.send({ automations: () => b.fn, budget })
    expect(b.calls).toHaveLength(5)
    expect(budget.used).toBe(5)
    expect(summary.sent).toBe(5)
    expect(summary.deferred).toBe(2)
  })
})

describe('the lookup by name ([[DX1059]] D6)', () => {
  it('each row is posted through the binding the lookup returns for its own name', async () => {
    const one = await automationSub('alpha', 'automation:alpha')
    const two = await automationSub('beta', 'automation:beta')
    const event = await s.k.task('both')
    await s.k.dispatch()
    const idOf = async (subId: string) =>
      (await raw('select id from webhook_deliveries where subscription_id = ? and event_id = ?', subId, event))[0]!
        .id as string
    const first = { delivery: await idOf(one.sub.id) }
    const second = { delivery: await idOf(two.sub.id) }
    const a = binding()
    const b = binding()
    const asked: string[] = []
    await s.send({
      automations: (name: string) => {
        asked.push(name)
        return name === 'alpha' ? a.fn : name === 'beta' ? b.fn : undefined
      },
    })
    expect(a.calls.map((c) => c.url)).toEqual(['https://automations.vibase.invalid/alpha'])
    expect(b.calls.map((c) => c.url)).toEqual(['https://automations.vibase.invalid/beta'])
    expect([...asked].sort()).toEqual(['alpha', 'beta'])
    expect([(await row(first.delivery)).status, (await row(second.delivery)).status]).toEqual([
      'delivered',
      'delivered',
    ])
  })

  it('a lookup that answers nothing fails the row no_binding, with no call', async () => {
    const { sub } = await automationSub()
    const { delivery } = await s.due(sub.id)
    const b = binding()
    await s.send({ automations: () => undefined })
    const r = await row(delivery)
    expect([r.status, r.last_error, r.last_status_code]).toEqual(['pending', 'no_binding', null])
    expect(b.calls).toHaveLength(0)
  })

  it('an https:// row never calls the lookup', async () => {
    const { sub } = await s.subscribe()
    await s.due(sub.id)
    const lookup = vi.fn(() => undefined)
    await s.send({ automations: lookup })
    expect(lookup).not.toHaveBeenCalled()
    expect(s.calls).toHaveLength(1)
  })
})
