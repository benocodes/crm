import { describe, expect, it } from 'vitest'
import type { CapturedMessage, ConnectorHost } from './index.js'
import { ConnectorHostError, createFakeHost } from './index.js'

// CHN1072 group 7 (1070.9, 1072.8): the kit's fake host for an author's own tests. It refuses what the real host refuses, with the same codes, and records what a connector did.
const msg = (id: string): CapturedMessage => ({
  provider_message_id: id,
  provider_thread_id: `t-${id}`,
  external_id: `<${id}@x.test>`,
  in_reply_to: null,
  thread_hints: [],
  occurred_at: '2026-12-01T09:00:00.000Z',
  subject: null,
  participants: [{ kind: 'email', value: 'a@x.test', role: 'from' }],
  sent_by_connection: false,
  text: 'hi',
  attachments: [],
  original: { bytes: new Uint8Array([1]), ext: 'eml', content_type: 'message/rfc822' },
})
const seeded = () =>
  createFakeHost({
    connections: [
      { id: 'c1', capabilities: ['capture', 'send'], address: 'own@x.test' },
      { id: 'c2', capabilities: ['send'] },
      { id: 'c3', capabilities: ['capture'], status: 'reauth_required' },
    ],
    settings: { api_key: 'k' },
    credentials: { c1: { token: 't' } },
    workflows: ['sync'],
  })
const code = async (p: Promise<unknown> | (() => unknown)): Promise<string> => {
  try {
    await (typeof p === 'function' ? p() : p)
  } catch (e) {
    if (e instanceof ConnectorHostError) return e.code
    throw e
  }
  return 'no refusal'
}

describe('the fake host refuses what the real host refuses, with its codes', () => {
  it('a capture on a connection it was not seeded with is connection_not_found', async () => {
    expect(await code(seeded().capture('nope', [msg('a')]))).toBe('connection_not_found')
  })
  it('a capture without the capture capability is capability_missing', async () => {
    expect(await code(seeded().capture('c2', [msg('a')]))).toBe('capability_missing')
  })
  it('a capture on a connection that is not active is connection_not_active', async () => {
    expect(await code(seeded().capture('c3', [msg('a')]))).toBe('connection_not_active')
  })
  it('a capture of more than 25 messages is too_many_messages, 25 is fine', async () => {
    const host = seeded()
    expect(
      await code(
        host.capture(
          'c1',
          Array.from({ length: 26 }, (_, i) => msg(`m${i}`)),
        ),
      ),
    ).toBe('too_many_messages')
    expect(
      await host.capture(
        'c1',
        Array.from({ length: 25 }, (_, i) => msg(`n${i}`)),
      ),
    ).toEqual({ captured: 25, existing: 0, skipped: 0 })
  })
  it('a status outside the three is invalid_status; an unseeded connection is connection_not_found', async () => {
    const host = seeded()
    expect(await code(host.setStatus('c1', 'closed' as never))).toBe('invalid_status')
    expect(await code(host.setStatus('nope', 'active'))).toBe('connection_not_found')
  })
  it('credentials of an unseeded connection are connection_not_found; storing nothing is invalid_credential', async () => {
    const host = seeded()
    expect(await code(host.credentials('nope'))).toBe('connection_not_found')
    expect(await code(host.storeCredential('c1', null))).toBe('invalid_credential')
  })
  it('an undeclared Workflow name is workflow_unknown', async () => {
    expect(await code(() => seeded().workflow('other'))).toBe('workflow_unknown')
  })
})

describe('the fake host answers and records what a connector did', () => {
  it('lists its seeded connections, its settings and a seeded credential', async () => {
    const host = seeded()
    expect((await host.connections()).map((c) => c.id)).toEqual(['c1', 'c2', 'c3'])
    expect(await host.settings()).toEqual({ api_key: 'k' })
    expect(await host.credentials('c1')).toEqual({ token: 't' })
  })
  it('records captures, statuses, stored credentials and Workflow creations; a second capture of one message is existing', async () => {
    const host = seeded()
    await host.capture('c1', [msg('a')])
    expect(await host.capture('c1', [msg('a'), msg('b')])).toEqual({ captured: 1, existing: 1, skipped: 0 })
    await host.setStatus('c1', 'suspended', 'too many errors')
    await host.storeCredential('c1', { token: 'new' })
    expect(await host.credentials('c1')).toEqual({ token: 'new' })
    await host.workflow('sync').create({ id: 'run-1', params: { n: 1 } })
    expect(host.recorded.captures.map((c) => [c.connection_id, c.messages.length])).toEqual([
      ['c1', 1],
      ['c1', 2],
    ])
    expect(host.recorded.statuses).toEqual([{ connection_id: 'c1', status: 'suspended', reason: 'too many errors' }])
    expect(host.recorded.storedCredentials).toEqual([{ connection_id: 'c1', credential: { token: 'new' } }])
    expect(host.recorded.workflowCreations).toEqual([{ name: 'sync', options: { id: 'run-1', params: { n: 1 } } }])
  })
  it('assigns to ConnectorHost', () => {
    const host: ConnectorHost = seeded()
    expect(host).toBeDefined()
  })
})
