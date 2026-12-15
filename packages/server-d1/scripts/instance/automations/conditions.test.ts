// [[DX1035]] D9, D9b, D9c: a declaration's where and becomes are the subscription's: the deploy writes them through the `vibase` CLI, reads them back,
// and counts a difference as drift (compared canonically); a server that refuses them fails the subscription step with its message.
import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '../test-kit.js'
import { runAutomations } from './command.js'
import { type AutomationWorld, type Call, lead, makeAutomations, workerOf } from './test-kit.js'

afterEach(cleanup)

const W = workerOf('lead-followup')
const run = (w: AutomationWorld, ...argv: string[]) => runAutomations(['deploy', ...argv], w.deps)
const body = (c: Call) => JSON.parse(c.args[c.args.indexOf('--data') + 1]!)
const hookCalls = (w: AutomationWorld, verb: 'create' | 'update') =>
  w.calls.filter((c) => c.args[0] === 'webhooks' && c.args[1] === verb)
const hook = (w: AutomationWorld) => [...w.fake.webhooks.values()].find((h) => !h.deleted)!
const SPEC = { where: { amount_minor: ['gte.10000000'] }, becomes: { stage_id: ['in.(won-1,won-2)'] } }

async function dry(w: AutomationWorld): Promise<string> {
  w.reset()
  expect(await run(w, '--dry-run')).toBe(0)
  return w.out()
}
/** The folder deployed once with `first`, then declared as `next`. */
async function changed(first: Parameters<typeof lead>[0], next: Parameters<typeof lead>[0]) {
  const w = makeAutomations([lead(first)])
  expect(await run(w, '--yes')).toBe(0)
  w.declarations = [lead(next)]
  w.reset()
  return w
}

describe('create carries the conditions (group 6, group 7)', () => {
  it('sends where and becomes in the create body, the subscription reads back as written, and a second deploy is no change', async () => {
    const w = makeAutomations([lead(SPEC)])
    expect(await run(w, '--yes')).toBe(0)
    const [create] = hookCalls(w, 'create')
    expect(body(create!)).toEqual({
      agent_id: w.ids('lead-followup').agent_id,
      url: expect.any(String),
      event_types: ['interaction.created'],
      where: SPEC.where,
      becomes: SPEC.becomes,
    })
    expect(hook(w).where).toEqual(SPEC.where)
    expect(hook(w).becomes).toEqual(SPEC.becomes)
    expect(await dry(w)).toContain('lead-followup: no change')
  })

  it('a declaration without conditions creates a subscription with neither key in the body', async () => {
    const w = makeAutomations([lead()])
    expect(await run(w, '--yes')).toBe(0)
    expect(Object.keys(body(hookCalls(w, 'create')[0]!)).sort()).toEqual(['agent_id', 'event_types', 'url'])
    expect(await dry(w)).toContain('lead-followup: no change')
  })

  it('the plan says what the subscription is created with', async () => {
    const w = makeAutomations([lead(SPEC)])
    w.reset()
    expect(await run(w, '--dry-run')).toBe(0)
    expect(w.out()).toContain(
      'subscription: create for interaction.created (where amount_minor: gte.10000000; becomes stage_id: in.(won-1,won-2))',
    )
  })
})

describe('plan and drift: the matrix (group 6, D9b)', () => {
  it('live none, declared some: an update, with a change line per key, and the patch carries the keys', async () => {
    const w = await changed({}, SPEC)
    const plan = await dry(w)
    expect(plan).toContain(
      `subscription: update ${hook(w).id}: where +amount_minor: gte.10000000, becomes +stage_id: in.(won-1,won-2)`,
    )
    expect(plan).not.toContain('no change')
    w.reset()
    expect(await run(w, '--yes')).toBe(0)
    const [update] = hookCalls(w, 'update')
    expect(body(update!)).toEqual(SPEC)
    expect(hook(w).where).toEqual(SPEC.where)
    expect(await dry(w)).toContain('lead-followup: no change')
  })

  it('live some, declared none: the patch sends null for each key the file dropped, and the subscription then reads none', async () => {
    const w = await changed(SPEC, {})
    expect(await dry(w)).toContain(`subscription: update ${hook(w).id}: where -amount_minor, becomes -stage_id`)
    w.reset()
    expect(await run(w, '--yes')).toBe(0)
    expect(body(hookCalls(w, 'update')[0]!)).toEqual({ where: null, becomes: null })
    expect(hook(w).where).toBeNull()
    expect(hook(w).becomes).toBeNull()
    expect(await dry(w)).toContain('lead-followup: no change')
  })

  it('only the key that differs is patched: dropping becomes leaves where out of the patch', async () => {
    const w = await changed(SPEC, { where: SPEC.where })
    w.reset()
    expect(await run(w, '--yes')).toBe(0)
    expect(body(hookCalls(w, 'update')[0]!)).toEqual({ becomes: null })
    expect(hook(w).where).toEqual(SPEC.where)
  })

  it('a changed operand is an update naming the field and both values', async () => {
    const w = await changed(SPEC, { ...SPEC, where: { amount_minor: ['gte.20000000'] } })
    expect(await dry(w)).toContain(
      `subscription: update ${hook(w).id}: where ~amount_minor: gte.10000000 -> gte.20000000`,
    )
    w.reset()
    expect(await run(w, '--yes')).toBe(0)
    expect(body(hookCalls(w, 'update')[0]!)).toEqual({ where: { amount_minor: ['gte.20000000'] } })
  })

  it('a changed number of conditions on one field, and a field added beside another, are updates', async () => {
    const w = await changed(SPEC, { ...SPEC, where: { amount_minor: ['gte.10000000', 'lt.99'], currency: ['eq.EUR'] } })
    const plan = await dry(w)
    expect(plan).toContain('where +currency: eq.EUR')
    expect(plan).toContain('where ~amount_minor: gte.10000000 -> gte.10000000, lt.99')
  })

  it('equal up to form is no change: a live bare string against the declared one-element list, and another field order', async () => {
    const w = makeAutomations([lead({ where: { a: ['eq.1'], b: ['in.(x,y)'] }, becomes: { c: ['eq.2'] } })])
    expect(await run(w, '--yes')).toBe(0)
    // What the server may hold as written: a bare string, the fields in another order.
    hook(w).where = { b: 'in.(x,y)', a: 'eq.1' }
    hook(w).becomes = { c: 'eq.2' }
    expect(await dry(w)).toContain('lead-followup: no change')
    w.reset()
    expect(await run(w, '--yes')).toBe(0)
    expect(w.writes()).toEqual([])
  })

  it('the conditions of one field in another order are the same conditions (they are ANDed)', async () => {
    const w = makeAutomations([lead({ where: { a: ['gte.1', 'lt.9'] } })])
    expect(await run(w, '--yes')).toBe(0)
    hook(w).where = { a: ['lt.9', 'gte.1'] }
    expect(await dry(w)).toContain('lead-followup: no change')
  })

  it('a live record with no where or becomes keys (an older server) and a declaration without them is no change and sends neither key', async () => {
    const w = makeAutomations([lead()], { fake: { noWebhookConditions: true } })
    expect(await run(w, '--yes')).toBe(0)
    expect(Object.keys(body(hookCalls(w, 'create')[0]!)).sort()).toEqual(['agent_id', 'event_types', 'url'])
    expect(await dry(w)).toContain('lead-followup: no change')
    // A change to something else on that server patches only that.
    w.declarations = [lead({ on: ['interaction.created', 'interaction.updated'] })]
    w.reset()
    expect(await run(w, '--yes')).toBe(0)
    expect(Object.keys(body(hookCalls(w, 'update')[0]!))).toEqual(['event_types'])
  })

  it('a patch for another difference carries no condition key when the conditions are equal', async () => {
    const w = await changed(SPEC, { ...SPEC, on: ['interaction.created', 'interaction.updated'] })
    w.reset()
    expect(await run(w, '--yes')).toBe(0)
    expect(Object.keys(body(hookCalls(w, 'update')[0]!))).toEqual(['event_types'])
  })
})

describe('a server without conditions (D9c)', () => {
  it('refuses the subscription step with its message, naming the automation, after the steps before it; running again after the upgrade converges', async () => {
    const w = makeAutomations([lead(SPEC)], { fake: { noWebhookConditions: true } })
    expect(await run(w, '--yes')).toBe(3)
    expect(w.err()).toContain('lead-followup: create the subscription failed')
    expect(w.err()).toContain('Unrecognized key: "where"')
    // The steps before it were made: the agent, the key, the Worker and its key secret; no subscription, no webhook secret.
    expect(w.fake.agents.size).toBe(1)
    expect([...w.fake.keys.values()].filter((k) => k.revoked_at === null)).toHaveLength(1)
    expect(w.fake.workers.get(W)!.secrets.has('VIBASE_API_KEY')).toBe(true)
    expect(w.fake.webhooks.size).toBe(0)
    expect(w.fake.workers.get(W)!.secrets.has('WEBHOOK_SECRET')).toBe(false)
    // The server is upgraded.
    w.fake.noWebhookConditions = false
    w.reset()
    expect(await run(w, '--yes')).toBe(0)
    expect(w.writes()).toEqual(['webhooks create', `secret put WEBHOOK_SECRET ${W}`])
    expect(hook(w).where).toEqual(SPEC.where)
  })

  it('an update that adds conditions fails the same way at the update step', async () => {
    const w = makeAutomations([lead()], { fake: { noWebhookConditions: true } })
    expect(await run(w, '--yes')).toBe(0)
    w.declarations = [lead(SPEC)]
    w.reset()
    expect(await run(w, '--yes')).toBe(3)
    expect(w.err()).toContain('lead-followup: update the subscription failed')
    expect(w.err()).toContain('Unrecognized key: "where"')
  })

  it("the server's own 400 for a condition it will not take is surfaced whole", async () => {
    const w = makeAutomations([lead({ where: { nope: ['eq.1'] } })])
    w.inject.fail = (c) =>
      c.args[0] === 'webhooks' && c.args[1] === 'create'
        ? {
            status: 1,
            stdout: '',
            stderr: `${JSON.stringify({ error: { code: 'validation_error', message: 'where on interaction.created: filter nope: not a filter of interactions' } })}\n`,
          }
        : undefined
    expect(await run(w, '--yes')).toBe(3)
    expect(w.err()).toContain('lead-followup: create the subscription failed')
    expect(w.err()).toContain(
      'validation_error: where on interaction.created: filter nope: not a filter of interactions',
    )
  })
})
