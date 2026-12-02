import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { openRailKit, TEST_OPS, type RailKit } from '../test/rail-kit.js'
import type { Actor } from '../test/action-kit.js'

// [[CORE809]] ([[CORE796]] D15, D16, planner rules 809.2-809.6): an execution's outcome is stored once, on `action_executions`. The request's
// `result`, `error_code`, `error_message`, `executed_at` and `execution_id` are derived fields read through the unique link; an inline approval
// writes a `done` execution in its own unit; the request's events carry no outcome fields.
let k: RailKit
let owner: Actor
let writer: Actor
let proposer: Actor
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
  owner = k.owner
  writer = await k.actor('writer', 'agent', ['tasks:read', 'tasks:write', 'action_requests:read'])
  proposer = await k.actor('proposer', 'agent', ['tasks:read', 'tasks:request_approval', 'action_requests:read'])
})
const AR = '/api/v1/action-requests'
const OUTCOME = ['result', 'error_code', 'error_message', 'executed_at', 'execution_id'] as const
/** Every one of the five keys must be present on the wire (null when empty); a missing key is a failure, never read as null. */
const outcomeOf = (r: Record<string, unknown>) => {
  for (const f of OUTCOME) expect(Object.hasOwn(r, f), `${f} is present`).toBe(true)
  return Object.fromEntries(OUTCOME.map((f) => [f, r[f]]))
}
const get = async (id: string) => (await k.call(owner, 'GET', `${AR}/${id}`)).body
const listed = async (id: string) =>
  ((await k.call(owner, 'GET', `${AR}?limit=100`)).body.data as Array<Record<string, unknown>>).find(
    (r) => r.id === id,
  )!
const propose = async (operation: string, args: Record<string, unknown>) =>
  (await k.call(proposer, 'POST', AR, { operation, arguments: args, reason: 'r' })).body.id as string
const task = async () => (await k.call(owner, 'POST', '/api/v1/tasks', { title: 'start' })).body.id as string
const queued = async () => {
  const requestId = await propose(TEST_OPS.reconcile, { text: 'x' })
  const r = await k.call(writer, 'POST', `${AR}/${requestId}/approve`)
  expect(r.status).toBe(200)
  return { requestId, executionId: r.body.execution_id as string }
}
const inline = async () => {
  const t = await task()
  const requestId = await propose('tasks.update', { id: t, title: 'once' })
  k.setNow(at(5))
  const r = await k.call(writer, 'POST', `${AR}/${requestId}/approve`)
  expect(r.status).toBe(200)
  return { requestId, taskId: t, body: r.body }
}

describe('the columns are gone', () => {
  it('action_requests has none of the four outcome columns and no executed check', async () => {
    const cols = (await k.d1.prepare(`select name from pragma_table_info('action_requests')`).all()).results as Array<{
      name: string
    }>
    const names = cols.map((c) => c.name)
    for (const gone of ['result', 'error_code', 'error_message', 'executed_at']) expect(names).not.toContain(gone)
    expect(names).toContain('status')
    const checks = (await k.d1.prepare(`select sql from sqlite_master where name = 'action_requests'`).all())
      .results as Array<{ sql: string }>
    expect(checks[0]!.sql).not.toContain('action_requests_executed')
  })
})

describe('an inline approval writes one done execution in its unit (D16, 809.4, 809.6)', () => {
  it('one done execution with the effective arguments, the proposer, the approver and the events as result', async () => {
    const { requestId, taskId, body } = await inline()
    const execs = await k.rows('action_executions', 'action_request_id = ?', requestId)
    expect(execs).toHaveLength(1)
    const e = execs[0]!
    expect(e).toMatchObject({
      status: 'done',
      operation: 'tasks.update',
      created_by: proposer.id,
      authorised_by: writer.id,
      resolution: {},
      arguments: { id: taskId, title: 'once' },
      done_at: at(5).toISOString(),
      error_code: null,
      error_message: null,
      lease_token: null,
      lease_until: null,
    })
    expect(e.client_ref).toBe(`${e.id}@vibase.invalid`)
    const updated = await k.events('task.updated')
    expect(updated).toHaveLength(1)
    expect(e.result).toEqual({
      events: [{ type: 'task.updated', resource_type: 'task', resource_id: taskId }],
    })
    expect(body.execution_id).toBe(e.id)
    expect(body.result).toEqual(e.result)
    expect(body.executed_at).toBe(e.done_at)
    // reads
    const got = await k.call(owner, 'GET', `/api/v1/action-executions/${e.id}`)
    expect(got.status).toBe(200)
    expect(got.body).toMatchObject({ id: e.id, status: 'done', action_request_id: requestId })
    const list = await k.call(owner, 'GET', `/api/v1/action-executions?action_request_id=${requestId}`)
    expect(list.body.data.map((r: any) => r.id)).toEqual([e.id])
  })

  it('the unit holds action_execution.created then .completed beside the request events, the execution first', async () => {
    const { requestId } = await inline()
    const e = (await k.rows('action_executions', 'action_request_id = ?', requestId))[0]!
    const evs = (await k.events()).filter((x) =>
      [
        'action_request.approved',
        'action_request.executed',
        'action_execution.created',
        'action_execution.completed',
      ].includes(x.type as string),
    )
    expect(evs.map((x) => x.type)).toEqual([
      'action_request.approved',
      'action_execution.created',
      'action_execution.completed',
      'action_request.executed',
    ])
    const created = evs.find((x) => x.type === 'action_execution.created')!
    const completed = evs.find((x) => x.type === 'action_execution.completed')!
    expect(created).toMatchObject({ resource_id: e.id, actor_id: writer.id })
    expect(completed).toMatchObject({ resource_id: e.id, actor_id: writer.id })
    expect((completed.after as any).status).toBe('done')
    expect((completed.after as any).result).toEqual(e.result)
  })

  it('the runner never selects it', async () => {
    await inline()
    expect(await k.runDue()).toEqual({ attempted: 0 })
    expect(k.transport.dispatches).toHaveLength(0)
  })

  it('a target refusal writes no execution and no execution event', async () => {
    const t = await task()
    const requestId = await propose('tasks.update', { id: t, title: 'later' })
    await k.call(owner, 'DELETE', `/api/v1/tasks/${t}`)
    const r = await k.call(writer, 'POST', `${AR}/${requestId}/approve`)
    expect(r.status).toBeGreaterThanOrEqual(400)
    expect(await k.rows('action_executions')).toEqual([])
    expect(await k.events('action_execution.created')).toEqual([])
    expect(await k.events('action_execution.completed')).toEqual([])
  })

  it('a target that drifts at commit twice leaves no execution row and no execution event (409 conflict)', async () => {
    const t = await task()
    const requestId = await propose('tasks.update', { id: t, title: 'final' })
    let n = 0
    const change = async () =>
      void (await k.d1
        .prepare(`update tasks set updated_at = ? where id = ?`)
        .bind(`2026-11-06T10:00:0${++n + 1}.000Z`, t)
        .run())
    // two read batches per attempt, then the commit batch: change the target after its plan, on both attempts
    const arm = (actions: Array<(() => Promise<void>) | null>): void => {
      const [next, ...rest] = actions
      if (next === undefined) return
      k.beforeCommit(async () => {
        if (next) await next()
        arm(rest)
      })
    }
    arm([null, change, null, null, change])
    const r = await k.call(writer, 'POST', `${AR}/${requestId}/approve`)
    expect(n).toBe(2)
    expect([r.status, r.body.error.code]).toEqual([409, 'conflict'])
    expect(await k.rows('action_executions')).toEqual([])
    expect(await k.events('action_execution.created')).toEqual([])
    expect(await k.events('action_execution.completed')).toEqual([])
  })

  it('an approval whose request transition does not apply leaves no execution (gated like the request)', async () => {
    const t = await task()
    const requestId = await propose('tasks.update', { id: t, title: 'race' })
    let other: { status: number } | undefined
    k.beforeCommit(async () => {
      other = await k.call(owner, 'POST', `${AR}/${requestId}/approve`)
    })
    const mine = await k.call(writer, 'POST', `${AR}/${requestId}/approve`)
    expect(other?.status).toBe(200)
    expect(mine.status).toBe(409)
    expect(await k.rows('action_executions', 'action_request_id = ?', requestId)).toHaveLength(1)
    expect(await k.events('action_execution.completed')).toHaveLength(1)
  })
})

describe('the request reads its outcome from its execution (D16, 809.5)', () => {
  const NONE = { result: null, error_code: null, error_message: null, executed_at: null }

  it('pending: all four null, no execution', async () => {
    const id = await propose('tasks.update', { id: await task(), title: 'x' })
    const want = { ...NONE, execution_id: null }
    expect(outcomeOf(await get(id))).toEqual(want)
    expect(outcomeOf((await listed(id))!)).toEqual(want)
  })

  it('rejected: all four null, no execution', async () => {
    const id = await propose('tasks.update', { id: await task(), title: 'x' })
    await k.call(owner, 'POST', `${AR}/${id}/reject`, {})
    const want = { ...NONE, execution_id: null }
    expect(outcomeOf(await get(id))).toEqual(want)
    expect(outcomeOf((await listed(id))!)).toEqual(want)
  })

  it('approved with a queued execution not yet run: all four null, execution_id set', async () => {
    const { requestId, executionId } = await queued()
    const want = { ...NONE, execution_id: executionId }
    expect(outcomeOf(await get(requestId))).toEqual(want)
    expect(outcomeOf((await listed(requestId))!)).toEqual(want)
  })

  it('executed inline: the events as result, executed_at equal to the execution done_at, execution_id set', async () => {
    const { requestId, taskId } = await inline()
    const e = (await k.rows('action_executions', 'action_request_id = ?', requestId))[0]!
    const want = {
      result: { events: [{ type: 'task.updated', resource_type: 'task', resource_id: taskId }] },
      error_code: null,
      error_message: null,
      executed_at: at(5).toISOString(),
      execution_id: e.id,
    }
    expect(outcomeOf(await get(requestId))).toEqual(want)
    expect(outcomeOf((await listed(requestId))!)).toEqual(want)
    expect(want.executed_at).toBe(e.done_at)
  })

  it('executed by the runner: the transport result and done_at', async () => {
    const { requestId, executionId } = await queued()
    k.transport.willDispatch({ kind: 'sent', result: { message_id: 'm' } })
    k.setNow(at(1))
    await k.run(executionId)
    const want = {
      result: { message_id: 'm' },
      error_code: null,
      error_message: null,
      executed_at: at(1).toISOString(),
      execution_id: executionId,
    }
    expect(outcomeOf(await get(requestId))).toEqual(want)
    expect(outcomeOf((await listed(requestId))!)).toEqual(want)
  })

  it('failed by the runner: the error code and message, result and executed_at null', async () => {
    const { requestId, executionId } = await queued()
    k.transport.willDispatch({ kind: 'not_sent', code: 'permission_missing' })
    k.setNow(at(1))
    await k.run(executionId)
    const exec = await k.exec(executionId)
    const want = {
      result: null,
      error_code: 'permission_missing',
      error_message: exec.error_message,
      executed_at: null,
      execution_id: executionId,
    }
    expect(typeof exec.error_message).toBe('string')
    expect(outcomeOf(await get(requestId))).toEqual(want)
    expect(outcomeOf((await listed(requestId))!)).toEqual(want)
  })
})

describe('an inline execution is read under the operation resource read scope (809.7)', () => {
  const LIST = '/api/v1/action-executions'
  it('tasks:read sees the inline tasks.update execution; contacts:read and action_requests:read alone get 404 and an empty list', async () => {
    const { requestId } = await inline()
    const exec = (await k.rows('action_executions', 'action_request_id = ?', requestId))[0]!
    const tasksReader = await k.actor('tasks-reader', 'agent', ['tasks:read'])
    const contactsReader = await k.actor('contacts-reader', 'agent', ['contacts:read'])
    const requestsReader = await k.actor('requests-reader', 'agent', ['action_requests:read'])
    const got = await k.call(tasksReader, 'GET', `${LIST}/${exec.id}`)
    expect([got.status, got.body.id]).toEqual([200, exec.id])
    const list = await k.call(tasksReader, 'GET', LIST)
    expect((list.body.data as Array<{ id: string }>).map((e) => e.id)).toEqual([exec.id])
    const missing = await k.call(contactsReader, 'GET', `${LIST}/00000000-0000-7000-8000-000000000000`)
    for (const a of [contactsReader, requestsReader]) {
      const hidden = await k.call(a, 'GET', `${LIST}/${exec.id}`)
      expect(hidden.status).toBe(404)
      expect(JSON.stringify(hidden)).toBe(JSON.stringify(missing))
      const empty = await k.call(a, 'GET', LIST)
      expect([empty.status, empty.body]).toEqual([200, { data: [], next_cursor: null }])
    }
  })
})

describe('the derived reads use the execution link (watch-out)', () => {
  it('the correlated outcome subquery plans on idx_action_executions_request', async () => {
    const plan = (
      await k.d1
        .prepare(
          `explain query plan select (select "action_executions"."done_at" from "action_executions" where "action_executions"."action_request_id" = "action_requests"."id" and "action_executions"."status" = 'done') from "action_requests"`,
        )
        .all()
    ).results as Array<{ detail: string }>
    expect(plan.map((p) => p.detail).join('\n')).toContain('idx_action_executions_request')
  })
})

describe('filters and events follow (809.2, 809.3)', () => {
  // `made_up=x` is the premise: the refusal a made-up field already gets, read on main before the change.
  it.each(['made_up=x', 'executed_at=gte.2026-01-01', 'error_code=x', 'error_message=x'])(
    'GET /action-requests?%s is the unknown-filter refusal',
    async (qs) => {
      const r = await k.call(owner, 'GET', `${AR}?${qs}`)
      expect(r.status).toBe(400)
      expect(r.body.error.code).toBe('validation_error')
      expect(r.body.error.message).toContain(`unknown filter: ${qs.split('=')[0]}`)
    },
  )

  it('the OpenAPI list has none of the three query parameters', async () => {
    const doc = (await k.call(owner, 'GET', '/api/v1/openapi.json')).body
    const params = (doc.paths['/api/v1/action-requests'].get.parameters as Array<{ name: string }>).map((p) => p.name)
    for (const gone of ['executed_at', 'error_code', 'error_message']) expect(params).not.toContain(gone)
    expect(params).toContain('status')
    const ex = (doc.paths['/api/v1/action-executions'].get.parameters as Array<{ name: string }>).map((p) => p.name)
    expect(ex).toContain('error_code')
  })

  it('action_request.executed (inline) carries no outcome key; the execution event carries it', async () => {
    const { requestId } = await inline()
    const [ev] = await k.events('action_request.executed')
    for (const key of ['result', 'error_code', 'error_message', 'executed_at'])
      expect(Object.keys(ev!.after as object)).not.toContain(key)
    const [done] = await k.events('action_execution.completed')
    expect((done!.after as any).result).toBeTruthy()
    expect(ev!.resource_id).toBe(requestId)
  })

  it('action_request.executed and .failed (runner) carry no outcome key; the execution events carry it', async () => {
    const a = await queued()
    k.transport.willDispatch({ kind: 'sent', result: { message_id: 'm' } })
    k.setNow(at(1))
    await k.run(a.executionId)
    const b = await queued()
    k.transport.willDispatch({ kind: 'not_sent', code: 'permission_missing' })
    k.setNow(at(2))
    await k.run(b.executionId)
    for (const type of ['action_request.executed', 'action_request.failed']) {
      const [ev] = await k.events(type)
      for (const key of ['result', 'error_code', 'error_message', 'executed_at'])
        expect(Object.keys(ev!.after as object), `${type}.after.${key}`).not.toContain(key)
    }
    expect(((await k.events('action_execution.completed'))[0]!.after as any).result).toEqual({ message_id: 'm' })
    expect(((await k.events('action_execution.failed'))[0]!.after as any).error_code).toBe('permission_missing')
  })
})
