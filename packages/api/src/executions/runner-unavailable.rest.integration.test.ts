import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { openRailKit, TEST_OPS, TEST_TRANSPORT, type RailKit } from '../test/rail-kit.js'
import type { Actor } from '../test/action-kit.js'
import { MAX_ATTEMPTS, runExecution, type RailDeps } from './runner.js'
import { TRANSPORT_UNAVAILABLE, type DeferredTransport, type Transport } from './transport.js'

// [[CHN737]] D5, review 737.52 ([[CHN747]] group 5, P6a): a transport that cannot say whether it is configured (its settings read failed, or `resolve()` threw) never ends an execution; the
// rail's retry rule applies, with its cap, its deadline and its existing final words.
let k: RailKit
let writer: Actor
const T0 = new Date('2026-11-06T10:00:00.000Z')
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000)
beforeAll(async () => {
  k = await openRailKit({ now: T0 })
})
afterAll(() => k.close())
beforeEach(async () => {
  k.setNow(T0)
  await k.reset()
  k.setNow(T0)
  writer = await k.actor('writer', 'agent', ['tasks:read', 'tasks:write', 'action_requests:read'])
})

let n = 0
const enqueue = async (op: keyof typeof TEST_OPS = 'reconcile'): Promise<string> => {
  const r = await k.enqueue(writer, { text: 'x', idempotency_key: `u${++n}` }, op)
  expect(r.status).toBe(202)
  return r.body.id
}
const row = (id: string) => k.exec(id)

type Resolve = DeferredTransport['resolve']
const UNAVAILABLE: Resolve = async () => TRANSPORT_UNAVAILABLE
const THROWS: Resolve = async () => {
  throw new TypeError('RESOLVE_CANARY')
}
const deps = (resolve: Resolve): RailDeps => ({ ...k.deps, transports: { [TEST_TRANSPORT]: { resolve } } })
const run = (id: string, resolve: Resolve) => runExecution(deps(resolve), id)

/** One earlier attempt that reached the transport and lost the answer: queued, stamped as dispatched. */
async function dispatched(): Promise<string> {
  const id = await enqueue()
  k.transport.willDispatch({ kind: 'unknown' })
  expect(await k.run(id)).toMatchObject({ outcome: 'retry' })
  expect((await row(id)).dispatched_at).not.toBeNull()
  return id
}

describe.each([
  ['the transport is unavailable', UNAVAILABLE],
  ['resolve() throws', THROWS],
])('%s', (_label, resolve) => {
  beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => undefined))

  it('a first attempt is scheduled for later: not failed, never stamped, no transport call, the claim released', async () => {
    const id = await enqueue()
    expect(await run(id, resolve)).toEqual({ outcome: 'retry' })
    expect(await row(id)).toMatchObject({
      status: 'queued',
      attempts: 1,
      dispatched_at: null,
      error_code: null,
      last_error_code: 'transport_unavailable',
      lease_token: null,
      lease_until: null,
      next_attempt_at: at(30).toISOString(),
    })
    expect(k.transport.dispatches).toHaveLength(0)
    expect(k.transport.reconciles).toHaveLength(0)
    expect(await k.events('action_execution.failed')).toHaveLength(0)
  })

  it('a dispatched one keeps its stamp, with no transport call', async () => {
    const id = await dispatched()
    const stamp = (await row(id)).dispatched_at
    k.setNow(at(30))
    expect(await run(id, resolve)).toEqual({ outcome: 'retry' })
    expect(await row(id)).toMatchObject({ status: 'queued', attempts: 2, dispatched_at: stamp })
    expect(k.transport.dispatches).toHaveLength(1)
    expect(k.transport.reconciles).toHaveLength(0)
  })

  it('when it comes back, the send goes through', async () => {
    const id = await enqueue()
    await run(id, resolve)
    k.setNow(at(30))
    expect(await run(id, async () => k.transport as Transport)).toMatchObject({ outcome: 'done' })
    expect(k.transport.dispatches).toHaveLength(1)
  })

  it.each([
    ['never dispatched', false, 'attempts_exhausted'],
    ['dispatched', true, 'outcome_unknown'],
  ])('the attempts cap, %s (stamped: %s): %s', async (_n, stamped, code) => {
    const id = stamped ? await dispatched() : await enqueue()
    await k.d1
      .prepare('update action_executions set attempts = ?, next_attempt_at = ? where id = ?')
      .bind(MAX_ATTEMPTS - 1, T0.toISOString(), id)
      .run()
    expect(await run(id, resolve)).toMatchObject({ outcome: 'failed', code })
    expect(await row(id)).toMatchObject({ status: 'failed', error_code: code, attempts: MAX_ATTEMPTS })
    expect((await row(id)).dispatched_at === null).toBe(!stamped)
  })

  it.each([
    ['never dispatched', false, 'deadline_passed'],
    ['dispatched', true, 'outcome_unknown'],
  ])('past the deadline, %s (stamped: %s): %s', async (_n, stamped, code) => {
    const id = stamped ? await dispatched() : await enqueue()
    k.setNow(new Date((await row(id)).deadline_at as string))
    expect(await run(id, resolve)).toMatchObject({ outcome: 'failed', code })
  })

  it('a next attempt that would fall past the deadline ends it now', async () => {
    const id = await enqueue()
    const deadline = Date.parse((await row(id)).deadline_at as string)
    k.setNow(new Date(deadline - 10_000))
    expect(await run(id, resolve)).toMatchObject({ outcome: 'failed', code: 'deadline_passed' })
  })
})

describe('what stays as it was', () => {
  it('a readable "not configured" (null) ends as with no transport', async () => {
    const id = await enqueue()
    expect(await run(id, async () => null)).toMatchObject({ outcome: 'failed', code: 'provider_rejected' })
    expect((await row(id)).dispatched_at).toBeNull()
    const other = await dispatched()
    k.setNow(at(30))
    expect(await run(other, async () => null)).toMatchObject({ outcome: 'failed', code: 'outcome_unknown' })
  })

  it('a throwing resolve is logged by error name, never its text', async () => {
    const lines: string[] = []
    const spy = vi
      .spyOn(console, 'error')
      .mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
    const id = await enqueue()
    await run(id, THROWS)
    spy.mockRestore()
    expect(lines).toEqual([`[rail] execution ${id}: the transport could not be resolved: TypeError`])
  })
})
