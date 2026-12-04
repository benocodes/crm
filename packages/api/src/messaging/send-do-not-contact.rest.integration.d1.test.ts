import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { execute, uuidv7 } from '@vibase/storage'
import { connectMailbox } from '../connections/connect-mailbox.js'
import { inputHash } from '../executions/canonical.js'
import { runExecution } from '../executions/runner.js'
import type { DispatchOutcome, TransportCall } from '../executions/transport.js'
import { memoryObjectStore, type ObjectStore } from '../objects/store.js'
import { ScopeSet } from '../scopes.js'
import { openActionKit, type ActionKit, type Actor, type Res } from '../test/action-kit.js'
import { captureMessage } from '../test/capture-kit.js'
import { recordMessagesOperation } from './capture.js'

// [[CORE853]] ([[CORE135]] D13, D13a): a send names its category, and a send that is not `service` to a live do-not-contact contact is refused.
let k: ActionKit, writer: Actor, proposer: Actor, connection: string
const mem = memoryObjectStore()
let puts = 0
const store: ObjectStore = {
  ...mem,
  put: async (...args) => {
    puts++
    await mem.put(...args)
  },
}
const AR = '/api/v1/action-requests'
const SEND = '/api/v1/messages/send'
const FLAGGED = 'flagged@example.test'
const REFUSAL = 'recipient_do_not_contact'

const args = (patch: Record<string, unknown> = {}) => ({
  connection_id: connection,
  mode: 'new',
  subject: 'Hello',
  to: ['free@example.test'],
  body: 'body',
  ...patch,
})
let keys = 0
const direct = (patch: Record<string, unknown> = {}, key = `key-${++keys}`, actor = writer): Promise<Res> =>
  k.call(actor, 'POST', SEND, { ...args(), idempotency_key: key, ...patch })
const propose = (patch: Record<string, unknown> = {}): Promise<Res> =>
  k.call(proposer, 'POST', AR, { operation: 'messages.send', arguments: args(patch), reason: 'review' })
const approve = (id: string, body: unknown = {}): Promise<Res> => k.call(writer, 'POST', `${AR}/${id}/approve`, body)
const mcp = (name: string, input: Record<string, unknown>) =>
  k.call(writer, 'POST', '/mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: input },
  })

const ok = async (res: Promise<Res>, status: number): Promise<any> => {
  const out = await res
  expect([out.status, out.body?.error]).toEqual([status, undefined])
  return out.body
}
const contact = async (flagged: boolean, name = 'Someone'): Promise<string> =>
  (await ok(k.call(k.owner, 'POST', '/api/v1/contacts', { name, do_not_contact: flagged }), 201)).id
const identity = async (value: string, contactId: string): Promise<string> =>
  (await ok(k.call(k.owner, 'POST', '/api/v1/identities', { kind: 'email', value, contact_id: contactId }), 201)).id
const flag = (id: string, value: boolean) =>
  ok(k.call(k.owner, 'PATCH', `/api/v1/contacts/${id}`, { do_not_contact: value }), 200)
/** A contact carrying the flag (or not) behind `address`. */
const person = async (address: string, flagged = true): Promise<string> => {
  const id = await contact(flagged, 'Secret Name')
  await identity(address, id)
  return id
}

const envOf = () => ({
  actor: { id: k.owner.id, kind: 'user' as const },
  organizationId: k.organizationId,
  scopes: ScopeSet.parse(k.owner.scopes),
  now: k.now(),
  newId: () => uuidv7(),
  randomBytes: (n: number) => crypto.getRandomValues(new Uint8Array(n)),
})
/** A captured inbound message on the connection: the anchor a reply needs. */
const thread = async (): Promise<string> => {
  const msg = captureMessage(k.organizationId, { provider_thread_id: `anchor-${++keys}` })
  const result = await execute(
    k.binding,
    { kind: 'tenant', actorId: k.owner.id, organizationId: k.organizationId },
    recordMessagesOperation(envOf(), {
      source: { kind: 'connection', id: connection },
      channel: 'email',
      messages: [msg],
    }),
  )
  return result.value.captured[0]!.thread_id
}
const MODES = ['new', 'reply'] as const
const inMode = async (mode: (typeof MODES)[number]): Promise<Record<string, unknown>> =>
  mode === 'new' ? {} : { mode: 'reply', thread_id: await thread(), subject: undefined }

const state = async () => ({
  executions: await k.rows('action_executions'),
  events: (await k.events()).length,
  puts,
})

beforeAll(async () => {
  k = await openActionKit({ objects: store })
})
afterAll(() => k.close())
beforeEach(async () => {
  await k.reset()
  k.setNow(new Date('2026-11-06T10:00:00.000Z'))
  puts = 0
  writer = await k.actor('writer', 'agent', ['messages:write', 'messages:read', 'action_requests:read'])
  proposer = await k.actor('proposer', 'agent', ['messages:request_approval', 'messages:read', 'action_requests:read'])
  connection = (
    await connectMailbox({ binding: k.binding, credentials: k.credentials }, envOf(), {
      google_sub: 'send-owner',
      mailbox: 'owner@example.test',
      own_addresses: ['owner@example.test'],
      granted_scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
      sealed: 'fake-encrypted-token',
      key_version: 1,
      cursor: '1000',
    })
  ).connection_id
})

const categories = async () => (await k.rows('action_executions')).map((e) => e.arguments.category)

describe('the category field (D13a)', () => {
  it('REST: omitted is stored as outreach, outreach and service are kept, any other value is 400', async () => {
    for (const patch of [{}, { category: 'outreach' }, { category: 'service' }]) {
      const out = await ok(direct(patch), 202)
      expect(out.arguments.category).toBe((patch as { category?: string }).category ?? 'outreach')
    }
    expect(await categories()).toEqual(['outreach', 'outreach', 'service'])
    for (const category of ['marketing', 'Service', '', null, 1]) {
      const out = await direct({ category })
      expect([category, out.status, out.body.error?.code]).toEqual([category, 400, 'validation_error'])
    }
    expect(await categories()).toHaveLength(3)
  })

  it('MCP: omitted is stored as outreach, service is kept, another value is a validation_error', async () => {
    const call = (extra: Record<string, unknown>) =>
      mcp('messages_send', { ...args(), idempotency_key: `mcp-${++keys}`, ...extra })
    const omitted = await call({})
    expect(omitted.body.result.structuredContent.arguments.category).toBe('outreach')
    const service = await call({ category: 'service' })
    expect(service.body.result.structuredContent.arguments.category).toBe('service')
    const other = await call({ category: 'marketing' })
    expect(other.body.result.isError).toBe(true)
    expect(other.body.result.structuredContent.error.code).toBe('validation_error')
    expect(await categories()).toEqual(['outreach', 'service'])
  })

  it('a proposal stores the category it was given, and outreach when it gave none, over REST and MCP', async () => {
    const omitted = await ok(propose(), 201)
    const service = await ok(propose({ category: 'service' }), 201)
    const viaMcp = await mcp('action_requests_create', {
      operation: 'messages.send',
      arguments: args(),
      reason: 'review',
    })
    expect(viaMcp.body.result.isError).not.toBe(true)
    expect(omitted.arguments.category).toBe('outreach')
    expect(service.arguments.category).toBe('service')
    expect((await k.rows('action_requests')).map((r) => r.arguments.category)).toEqual([
      'outreach',
      'service',
      'outreach',
    ])
    const bad = await propose({ category: 'marketing' })
    expect([bad.status, bad.body.error?.code]).toEqual([400, 'validation_error'])
  })

  it('under one idempotency key an omitted category and outreach are the same call, service is a conflict', async () => {
    const first = await ok(direct({}, 'same'), 202)
    const replay = await ok(direct({ category: 'outreach' }, 'same'), 202)
    expect(replay.id).toBe(first.id)
    const other = await direct({ category: 'service' }, 'same')
    expect([other.status, other.body.error?.code]).toEqual([409, 'idempotency_key_reused'])
    expect(await categories()).toEqual(['outreach'])
  })

  it('a key used before the category existed still replays, for an omitted category and for outreach', async () => {
    const first = await ok(direct({}, 'before'), 202)
    const { category: _category, ...before } = (await k.rows('action_executions'))[0]!.arguments
    // The row as the previous release wrote it: no category in the arguments, and the hash of that.
    await k.d1
      .prepare('update action_executions set arguments = ?, input_hash = ? where id = ?')
      .bind(JSON.stringify(before), await inputHash('messages.send', before), first.id)
      .run()
    expect((await ok(direct({}, 'before'), 202)).id).toBe(first.id)
    expect((await ok(direct({ category: 'outreach' }, 'before'), 202)).id).toBe(first.id)
    const other = await direct({ category: 'service' }, 'before')
    expect([other.status, other.body.error?.code]).toEqual([409, 'idempotency_key_reused'])
    expect(await k.rows('action_executions')).toHaveLength(1)
  })

  it('the published schema offers outreach and service, outreach by default, and does not require it', async () => {
    const doc = (await k.call(writer, 'GET', '/api/v1/openapi.json')).body
    const op = doc.paths[SEND].post
    const schema = op.requestBody.content['application/json'].schema
    expect(schema.properties.category).toMatchObject({
      type: 'string',
      enum: ['outreach', 'service'],
      default: 'outreach',
      description: expect.stringContaining('service'),
    })
    expect(schema.required).not.toContain('category')
    expect(op.description).toContain(REFUSAL)
  })
})

describe('the refusal (D13)', () => {
  const cells = MODES.flatMap((mode) => (['to', 'cc', 'bcc'] as const).map((field) => ({ mode, field })))

  it.each(cells)('$mode: a flagged contact behind $field is refused; service sends to the same', async (c) => {
    await person(FLAGGED)
    const recipients = { to: c.field === 'to' ? [FLAGGED] : ['free@example.test'], [c.field]: [FLAGGED] }
    const patch = { ...(await inMode(c.mode)), ...recipients }
    const before = await state()
    const refused = await direct(patch)
    expect(refused.status).toBe(409)
    expect(refused.body).toEqual({
      error: {
        code: REFUSAL,
        message: `do not contact: ${FLAGGED}. A message that is not outreach takes category: service`,
      },
    })
    expect(await state()).toEqual(before)
    const explicit = await direct({ ...patch, category: 'outreach' })
    expect([explicit.status, explicit.body.error?.code]).toEqual([409, REFUSAL])
    expect(await state()).toEqual(before)
    const sent = await ok(direct({ ...patch, category: 'service' }), 202)
    expect(sent.arguments).toMatchObject({ category: 'service', ...recipients })
    expect(await k.rows('action_executions')).toHaveLength(1)
  })

  it('names exactly the flagged addresses, each once and lower-case, and no contact', async () => {
    const first = await person('one@example.test')
    await identity('two@example.test', first)
    await person('three@example.test')
    await person('open@example.test', false)
    const out = await direct({
      to: [' ONE@Example.test', 'free@example.test'],
      cc: ['open@example.test', 'two@example.test', 'one@example.test'],
      bcc: ['Three@example.test', 'TWO@example.test'],
    })
    expect(out.status).toBe(409)
    expect(out.body).toEqual({
      error: {
        code: REFUSAL,
        message:
          'do not contact: one@example.test, two@example.test, three@example.test. A message that is not outreach takes category: service',
      },
    })
    expect(JSON.stringify(out.body)).not.toContain(first)
    expect(JSON.stringify(out.body)).not.toContain('Secret Name')
  })

  const ADDRESS = 'who@example.test'
  const open: Record<string, () => Promise<void>> = {
    'an address with no identity': async () => {
      await contact(true)
    },
    'an identity with no contact': async () => {
      await contact(true)
      // Seeded directly, as capture leaves an address it makes no contact for.
      const at = k.now().toISOString()
      await k.d1
        .prepare(
          "insert into identities (id, kind, value, created_by, created_at, updated_at) values (?, 'email', ?, ?, ?, ?)",
        )
        .bind(uuidv7(), ADDRESS, k.owner.id, at, at)
        .run()
    },
    'a soft-deleted identity of a flagged contact': async () => {
      const id = await identity(ADDRESS, await contact(true))
      expect((await k.call(k.owner, 'DELETE', `/api/v1/identities/${id}`)).status).toBe(204)
    },
    'a live identity of a soft-deleted flagged contact': async () => {
      const id = await contact(true)
      await identity(ADDRESS, id)
      // Seeded directly: `contacts.delete` tombstones the identities too, which would leave the identity filter to hide this case.
      await k.d1.prepare('update contacts set deleted_at = ? where id = ?').bind(k.now().toISOString(), id).run()
    },
    'an unflagged contact': async () => {
      await identity(ADDRESS, await contact(false))
    },
  }
  it.each(MODES.flatMap((mode) => Object.keys(open).map((label) => ({ mode, label }))))(
    '$mode: $label is not blocked',
    async (c) => {
      await open[c.label]!()
      const patch = await inMode(c.mode)
      await ok(direct({ ...patch, to: [ADDRESS] }), 202)
      expect(await k.rows('action_executions')).toHaveLength(1)
    },
  )

  it('a send that cannot go says so before it looks at the recipients', async () => {
    await person(FLAGGED)
    const unanchored = await direct({ mode: 'reply', thread_id: uuidv7(), subject: undefined, to: [FLAGGED] })
    expect([unanchored.status, unanchored.body.error?.code]).toEqual([409, 'no_sendable_connection'])
    await k.d1.prepare("update connections set status='suspended' where id=?").bind(connection).run()
    const unconnected = await direct({ to: [FLAGGED] })
    expect([unconnected.status, unconnected.body.error?.code]).toEqual([409, 'connection_cannot_send'])
  })

  it('fifty recipients are checked in one call, the last one included', async () => {
    const to = Array.from({ length: 50 }, (_, i) => `r${i}@example.test`)
    await person(to[49]!)
    const out = await direct({ to })
    expect([out.status, out.body.error?.code]).toEqual([409, REFUSAL])
    expect(out.body.error.message).toContain('r49@example.test')
  })

  it('MCP refuses the same way', async () => {
    await person(FLAGGED)
    const out = await mcp('messages_send', { ...args({ to: [FLAGGED] }), idempotency_key: 'mcp-refused' })
    expect(out.body.result.isError).toBe(true)
    expect(out.body.result.structuredContent.error.code).toBe(REFUSAL)
    expect(await k.rows('action_executions')).toEqual([])
  })
})

/** Runs `effect` after the second plan read of the next call (authorise), before its commit. */
const afterAuthorise = (effect: () => Promise<void>) =>
  k.beforeCommit(async () => {
    k.beforeCommit(effect)
  })

describe('the commit guard (direct send)', () => {
  const ADDRESS = 'drift@example.test'
  const drifts: Record<string, () => Promise<() => Promise<void>>> = {
    'the flag set on the recipient’s contact': async () => {
      const id = await contact(false)
      await identity(ADDRESS, id)
      return async () => {
        await flag(id, true)
      }
    },
    'the recipient’s identity moved to a flagged contact': async () => {
      const to = await contact(true)
      const id = await identity(ADDRESS, await contact(false))
      return async () => {
        await ok(k.call(k.owner, 'PATCH', `/api/v1/identities/${id}`, { contact_id: to }), 200)
      }
    },
    'an identity for the address created on a flagged contact': async () => {
      const to = await contact(true)
      return async () => {
        await identity(ADDRESS, to)
      }
    },
  }
  it.each(Object.keys(drifts))('%s between authorise and commit refuses the send', async (label) => {
    const effect = await drifts[label]!()
    let ran = false
    afterAuthorise(async () => {
      await effect()
      ran = true
    })
    const out = await direct({ bcc: [ADDRESS] })
    expect(ran).toBe(true)
    expect([out.status, out.body.error?.code]).toEqual([409, REFUSAL])
    expect(out.body.error.message).toContain(ADDRESS)
    expect(await k.rows('action_executions')).toEqual([])
    expect(await k.events('action_execution.created')).toEqual([])
  })

  it('a flag set and cleared again between authorise and commit lets the send through', async () => {
    const id = await contact(false)
    await identity(ADDRESS, id)
    let ran = false
    afterAuthorise(async () => {
      await flag(id, true)
      await flag(id, false)
      ran = true
    })
    await ok(direct({ to: [ADDRESS] }), 202)
    expect(ran).toBe(true)
    expect(await k.rows('action_executions')).toHaveLength(1)
  })

  it('a service send commits although the flag was set in between', async () => {
    const id = await contact(false)
    await identity(ADDRESS, id)
    let ran = false
    afterAuthorise(async () => {
      await flag(id, true)
      ran = true
    })
    await ok(direct({ to: [ADDRESS], category: 'service' }), 202)
    expect(ran).toBe(true)
    expect(await k.rows('action_executions')).toHaveLength(1)
  })
})

describe('approval time (invariant 9)', () => {
  /** A proposal made while the contact is unflagged. */
  const pending = async (patch: Record<string, unknown> = {}) => {
    const id = await contact(false)
    await identity(FLAGGED, id)
    const request = await ok(propose({ to: [FLAGGED], ...patch }), 201)
    return { contactId: id, requestId: request.id as string }
  }
  const untouched = async () => {
    expect((await k.rows('action_requests'))[0]).toMatchObject({
      status: 'pending',
      decided_by: null,
      edited_arguments: null,
    })
    expect(await k.rows('action_executions')).toEqual([])
    expect(await k.events('action_request.approved')).toEqual([])
    expect(await k.events('action_execution.created')).toEqual([])
  }

  it('a contact flagged after the proposal refuses the approval, and the request stays pending', async () => {
    const p = await pending()
    await flag(p.contactId, true)
    const before = await state()
    const out = await approve(p.requestId)
    expect([out.status, out.body.error?.code]).toEqual([409, REFUSAL])
    expect(out.body.error.message).toContain(FLAGGED)
    // No event, no execution and no second stored body.
    expect(await state()).toEqual(before)
    await untouched()
  })

  it('edited_arguments are what is checked: an edited outreach send is refused', async () => {
    const p = await pending({ category: 'service' })
    await flag(p.contactId, true)
    const out = await approve(p.requestId, { edited_arguments: args({ to: [FLAGGED] }) })
    expect([out.status, out.body.error?.code]).toEqual([409, REFUSAL])
    await untouched()
  })

  it('an outreach proposal to a flagged contact is accepted, and refused at approval', async () => {
    await person(FLAGGED)
    const request = await ok(propose({ to: [FLAGGED] }), 201)
    expect(request.arguments.category).toBe('outreach')
    const out = await approve(request.id)
    expect([out.status, out.body.error?.code]).toEqual([409, REFUSAL])
    await untouched()
  })

  it('a proposal stored without a category is checked as outreach', async () => {
    const p = await pending()
    const row = (await k.rows('action_requests'))[0]!
    const { category: _category, ...legacy } = row.arguments
    await k.d1
      .prepare('update action_requests set arguments = ? where id = ?')
      .bind(JSON.stringify(legacy), p.requestId)
      .run()
    await flag(p.contactId, true)
    const out = await approve(p.requestId)
    expect([out.status, out.body.error?.code]).toEqual([409, REFUSAL])
    await untouched()
  })

  it('edited_arguments setting category service creates the execution', async () => {
    const p = await pending()
    await flag(p.contactId, true)
    const out = await approve(p.requestId, { edited_arguments: args({ to: [FLAGGED], category: 'service' }) })
    expect([out.status, out.body.status]).toEqual([200, 'approved'])
    expect(await categories()).toEqual(['service'])
    expect((await k.rows('action_requests'))[0]!.edited_arguments.category).toBe('service')
    expect((await k.rows('action_requests'))[0]!.arguments.category).toBe('outreach')
  })

  it('a service proposal to a flagged contact is approved as proposed', async () => {
    await person(FLAGGED)
    const request = await ok(propose({ to: [FLAGGED], category: 'service' }), 201)
    await ok(approve(request.id), 200)
    expect(await categories()).toEqual(['service'])
  })

  it('a flag cleared before approval lets it through', async () => {
    const p = await pending()
    await flag(p.contactId, true)
    await flag(p.contactId, false)
    const out = await approve(p.requestId)
    expect([out.status, out.body.status]).toEqual([200, 'approved'])
    expect(await categories()).toEqual(['outreach'])
  })

  it('a flag set between the approval’s authorise and its commit leaves no execution', async () => {
    const p = await pending()
    let ran = false
    afterAuthorise(async () => {
      await flag(p.contactId, true)
      ran = true
    })
    const out = await approve(p.requestId)
    expect(ran).toBe(true)
    // The unit drifts, the approval replans once, and the fresh authorise answers the refusal itself.
    expect([out.status, out.body.error?.code]).toEqual([409, REFUSAL])
    await untouched()
  })
})

describe('the window that stays open (853.4)', () => {
  const transport = (answers: DispatchOutcome[]) => {
    const calls: TransportCall[] = []
    return {
      calls,
      dispatch: async (call: TransportCall): Promise<DispatchOutcome> => {
        calls.push(call)
        return answers.shift() ?? { kind: 'sent', result: {} }
      },
    }
  }
  const run = (id: string, gmail: ReturnType<typeof transport>) =>
    runExecution(
      { binding: k.binding, registry: k.registry, transports: { gmail }, clock: k.now, newId: () => uuidv7() },
      id,
    )

  it('an execution committed before the flag is set is still attempted, retried and replayed', async () => {
    const id = await contact(false)
    await identity(FLAGGED, id)
    const sent = await ok(direct({ to: [FLAGGED] }, 'window'), 202)
    await flag(id, true)
    const gmail = transport([{ kind: 'not_sent', code: 'retryable' }])
    expect(await run(sent.id, gmail)).toMatchObject({ outcome: 'retry' })
    k.setNow(new Date(k.now().getTime() + 60_000))
    expect(await run(sent.id, gmail)).toMatchObject({ outcome: 'done' })
    expect(gmail.calls.map((c) => [c.executionId, c.attempt, c.arguments.to])).toEqual([
      [sent.id, 1, [FLAGGED]],
      [sent.id, 2, [FLAGGED]],
    ])
    const replay = await ok(direct({ to: [FLAGGED] }, 'window'), 202)
    expect(replay.id).toBe(sent.id)
    const fresh = await direct({ to: [FLAGGED] })
    expect([fresh.status, fresh.body.error?.code]).toEqual([409, REFUSAL])
    expect(await k.rows('action_executions')).toHaveLength(1)
  })
})
