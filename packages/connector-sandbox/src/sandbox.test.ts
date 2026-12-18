import { describe, expect, it, vi } from 'vitest'
import type { CapturedMessage, ConnectorHost } from '@vibase/connector'
import sandbox from './index.js'

// [[CHN1071]] D23: the sandbox keeps no state and builds RFC-shaped messages; the host's capture is the only thing it calls.
const fakeHost = () => {
  const captured: Array<{ connection: string; messages: readonly CapturedMessage[] }> = []
  const host = {
    capture: vi.fn(async (connection: string, messages: readonly CapturedMessage[]) => {
      captured.push({ connection, messages })
      return { captured: messages.length, existing: 0, skipped: 0 }
    }),
  } as unknown as ConnectorHost
  return { host, captured }
}
const text = (m: CapturedMessage) => new TextDecoder().decode(m.original.bytes)

describe('the sandbox declaration', () => {
  it('is provider sandbox, connector sandbox, email, capture and send, with no ingress and no settings', () => {
    expect(sandbox).toMatchObject({
      kind: 'vibase.connector',
      id: 'sandbox',
      channels: ['email'],
      capabilities: ['capture', 'send'],
    })
    expect(sandbox.provider.id).toBe('sandbox')
    expect(sandbox.provider.ingress).toBeUndefined()
    expect(sandbox.provider.settings).toBeUndefined()
    expect(sandbox.inject).toBeTypeOf('function')
    expect(sandbox.send).toBeTypeOf('function')
    expect(sandbox.disconnected).toBeUndefined()
    expect(sandbox.reconcile).toBeUndefined()
  })
  it('connects any address, lower-cased as the account, with the requested capabilities and no credential', async () => {
    expect(await sandbox.connect({ address: 'Ann@Example.TEST', capabilities: ['capture', 'send'] })).toEqual({
      account_id: 'ann@example.test',
      capabilities: ['capture', 'send'],
    })
    expect(await sandbox.connect({ address: 'a@b.test', capabilities: ['capture'] })).toEqual({
      account_id: 'a@b.test',
      capabilities: ['capture'],
    })
  })
})

describe('inject', () => {
  const input = {
    connection_id: 'c1',
    from: { address: 'Sender@Example.test', name: 'The Sender' },
    to: ['own@sandbox.test'],
    subject: 'Hello',
    text: 'Body text',
    occurred_at: '2026-12-01T10:00:00.000Z',
  }
  it('captures one RFC-shaped inbound message through the host, with a fresh Message-ID at sandbox.invalid and the raw .eml', async () => {
    const { host, captured } = fakeHost()
    await sandbox.inject!(input, host)
    expect(captured).toHaveLength(1)
    const m = captured[0]!.messages[0]!
    expect(captured[0]!.connection).toBe('c1')
    expect(m.external_id).toMatch(/^[0-9a-f-]+@sandbox\.invalid$/)
    expect(m).toMatchObject({
      sent_by_connection: false,
      in_reply_to: null,
      thread_hints: [],
      occurred_at: '2026-12-01T10:00:00.000Z',
      subject: 'Hello',
      text: 'Body text',
      attachments: [],
      original: { ext: 'eml', content_type: 'message/rfc822' },
    })
    expect(m.participants).toEqual([
      { kind: 'email', value: 'sender@example.test', name: 'The Sender', role: 'from' },
      { kind: 'email', value: 'own@sandbox.test', role: 'to' },
    ])
    const raw = text(m)
    expect(raw).toContain(`Message-ID: <${m.external_id}>`)
    expect(raw).toContain('Subject: Hello')
    expect(raw).toContain('Body text')
    expect(raw).not.toContain('In-Reply-To')
  })
  it('each call mints a fresh Message-ID and provider ids', async () => {
    const { host, captured } = fakeHost()
    await sandbox.inject!(input, host)
    await sandbox.inject!(input, host)
    const [a, b] = captured.map((c) => c.messages[0]!)
    expect(a!.external_id).not.toBe(b!.external_id)
    expect(a!.provider_message_id).not.toBe(b!.provider_message_id)
  })
  it('a reply carries In-Reply-To and References from the resolved message, and its hints', async () => {
    const { host, captured } = fakeHost()
    await sandbox.inject!(
      {
        ...input,
        in_reply_to: {
          external_id: 'parent@sandbox.invalid',
          thread_hints: ['parent@sandbox.invalid', 'root@sandbox.invalid'],
        },
      },
      host,
    )
    const m = captured[0]!.messages[0]!
    expect(m.in_reply_to).toBe('parent@sandbox.invalid')
    expect(m.thread_hints).toEqual(['parent@sandbox.invalid', 'root@sandbox.invalid'])
    const raw = text(m)
    expect(raw).toContain('In-Reply-To: <parent@sandbox.invalid>')
    expect(raw).toContain('References: <root@sandbox.invalid> <parent@sandbox.invalid>')
  })
})

describe('send', () => {
  const post = {
    from: 'own@sandbox.test',
    to: ['ann@example.test'],
    cc: [],
    bcc: [],
    subject: 'Re: Hello',
    text: 'The reply',
    client_ref: 'exec-1@sandbox.test',
    provider_thread_id: null,
    provider_anchor_id: null,
    anchor_external_id: 'parent@sandbox.invalid',
    in_reply_to: 'parent@sandbox.invalid',
    references: ['parent@sandbox.invalid'],
  }
  it('answers sent at once with a fresh provider id and captures its outbound copy with the client_ref as external id', async () => {
    const { host, captured } = fakeHost()
    const out = await sandbox.send!({ connection_id: 'c1', post, client_ref: post.client_ref }, host)
    expect(out).toMatchObject({ kind: 'sent', result: { provider_message_id: expect.any(String) } })
    const m = captured[0]!.messages[0]!
    expect(captured[0]!.connection).toBe('c1')
    expect(m).toMatchObject({
      sent_by_connection: true,
      external_id: 'exec-1@sandbox.test',
      in_reply_to: 'parent@sandbox.invalid',
      thread_hints: ['parent@sandbox.invalid'],
      subject: 'Re: Hello',
      text: 'The reply',
    })
    expect(m.participants.map((p) => [p.role, p.value])).toEqual([
      ['from', 'own@sandbox.test'],
      ['to', 'ann@example.test'],
    ])
    expect(text(m)).toContain('Message-ID: <exec-1@sandbox.test>')
  })
  it('keeps no state: a second send of the same client_ref is captured again as the host decides (existing)', async () => {
    const { host, captured } = fakeHost()
    await sandbox.send!({ connection_id: 'c1', post, client_ref: post.client_ref }, host)
    await sandbox.send!({ connection_id: 'c1', post, client_ref: post.client_ref }, host)
    expect(captured).toHaveLength(2)
    expect(captured[0]!.messages[0]!.provider_message_id).toBe(captured[1]!.messages[0]!.provider_message_id)
  })
})
