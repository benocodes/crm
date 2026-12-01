import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { D1Like } from './binding.js'
import { openLocalD1, type LocalD1 } from './test/index.js'
import { seedDeployment, seedPrincipal } from './test/seed.js'

// [[CHN421]] D10, D11, D19 (cycle 1): the channel and source-key constraints on threads, messages, interactions and the two source tables in genesis, over rows seeded in beforeAll.
// Raw inserts are the permitted exception: the schema test proves what the database refuses, which no operation reaches.
const ORG = '0190b2c4-0000-7000-8000-00000000a001'
const USER = '0190b2c4-0000-7000-8000-00000000b001'
const AT = '2026-11-17T09:00:00.000Z'
const id = (n: number) => `0190b2c4-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`
const CONTACT = id(11)
const IDENT = id(12)
const OWN = id(10)
const CONN = id(14)
const THREAD = id(15)
const MSG = id(16)
const INTER = id(17)
const PART = id(18)
const FILE = id(19)
const ATT = id(20)
const MSRC = id(21)
const TSRC = id(22)
const REQ = id(23)
const FORM = id(30)
const FORM2 = id(31)

let local: LocalD1
let d1: D1Like
beforeAll(async () => {
  local = await openLocalD1(['G'])
  d1 = local.bindings.G!
  await seedDeployment(d1, { organizationId: ORG, provider: 'clerk', externalId: 'org_x' })
  await seedPrincipal(d1, { id: USER, kind: 'user' })
  const ident = (n: number, over: Record<string, unknown>) => ({
    id: id(n),
    ...base,
    updated_at: AT,
    kind: 'email',
    value: `a${n}@example.test`,
    ...over,
  })
  expect(await insert('contacts', { id: CONTACT, ...base, updated_at: AT, name: 'Ann' })).toBeNull()
  expect(await insert('identities', ident(10, { value: 'me@example.test', contact_id: null, own: 1 }))).toBeNull()
  expect(await insert('identities', ident(12, { contact_id: CONTACT, own: 0 }))).toBeNull()
  expect(
    await insert('connections', {
      id: CONN,
      ...base,
      updated_at: AT,
      provider: 'google',
      account_id: 'sub-1',
      identity_id: OWN,
      owner_id: USER,
      status: 'active',
      granted_scopes: '["openid"]',
      connected_at: AT,
    }),
  ).toBeNull()
  expect(await insert('threads', { id: THREAD, ...base, channel: 'email', subject: 's' })).toBeNull()
  expect(await insert('messages', msg(16))).toBeNull()
  expect(
    await insert('interactions', {
      id: INTER,
      ...base,
      kind: 'message',
      channel: 'email',
      direction: 'inbound',
      occurred_at: AT,
      thread_id: THREAD,
      message_id: MSG,
    }),
  ).toBeNull()
  expect(
    await insert('interaction_participants', {
      id: PART,
      ...base,
      interaction_id: INTER,
      identity_id: IDENT,
      role: 'from',
    }),
  ).toBeNull()
  expect(
    await insert('files', {
      id: FILE,
      ...base,
      name: 'a.png',
      mime_type: 'image/png',
      size_bytes: 3,
      sha256: 'a'.repeat(64),
      storage_key: 'k',
    }),
  ).toBeNull()
  expect(
    await insert('message_attachments', {
      id: ATT,
      ...base,
      message_id: MSG,
      position: 0,
      file_id: FILE,
      type: 'image',
      name: 'a.png',
      mime_type: 'image/png',
      size_bytes: 3,
      inline: 0,
      content_id: null,
      fetch_status: 'stored',
      fetch_metadata: null,
      fetch_error: null,
    }),
  ).toBeNull()
  expect(
    await insert('message_sources', {
      id: MSRC,
      ...base,
      message_id: MSG,
      connection_id: CONN,
      provider_message_id: 'pm1',
      provider_thread_id: 'pt1',
    }),
  ).toBeNull()
  expect(
    await insert('thread_sources', {
      id: TSRC,
      ...base,
      thread_id: THREAD,
      connection_id: CONN,
      provider_thread_id: 'pt1',
    }),
  ).toBeNull()
  expect(
    await insert('action_requests', {
      id: REQ,
      ...base,
      updated_at: AT,
      operation: 'tasks.update',
      arguments: '{"id":"x"}',
      status: 'pending',
      reason: 'r',
      evidence: '[]',
      thread_id: THREAD,
      interaction_id: INTER,
      expires_at: '2026-11-18T09:00:00.000Z',
    }),
  ).toBeNull()
})
afterAll(async () => {
  await local.dispose()
})

const run = (sqlText: string, ...binds: unknown[]) =>
  d1.batch([d1.prepare(sqlText).bind(...binds)]).then(
    () => null,
    (e: Error) => e.message,
  )
const insert = (table: string, row: Record<string, unknown>) => {
  const cols = Object.keys(row)
  return run(
    `INSERT INTO "${table}" (${cols.map((c) => `"${c}"`).join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`,
    ...Object.values(row),
  )
}
const base = { organization_id: ORG, created_at: AT, created_by: USER }
const msg = (n: number, over: Record<string, unknown> = {}) => ({
  id: id(n),
  ...base,
  thread_id: THREAD,
  channel: 'email',
  kind: 'message',
  external_id: `m${n}@y`,
  in_reply_to: null,
  author: '{"user_id":"u"}',
  occurred_at: AT,
  preview: 'hi',
  content_key: 'orgs/x/',
  version: 1,
  retracted_at: null,
  ...over,
})

describe('the form channel on the source tables', () => {
  it('each append-only trigger still refuses an UPDATE', async () => {
    for (const [table, col, val] of [
      ['threads', 'subject', 'x'],
      ['messages', 'preview', 'x'],
      ['interactions', 'direction', 'outbound'],
      ['message_sources', 'provider_message_id', 'x'],
      ['thread_sources', 'provider_thread_id', 'x'],
    ] as const) {
      expect(await run(`update ${table} set ${col} = ? where organization_id = ?`, val, ORG)).toMatch(/append_only/)
    }
  })

  it('existing parent foreign keys still bind (a message needs its thread, a request its interaction)', async () => {
    expect(await insert('messages', msg(40, { thread_id: id(99) }))).toMatch(/FOREIGN KEY|constraint/i)
  })
})

describe('the channel and source-key constraints', () => {
  const agent = async (agentId: string) => {
    await seedPrincipal(d1, { id: agentId, kind: 'agent' })
    expect(
      await insert('agents', {
        id: agentId,
        created_at: AT,
        updated_at: AT,
        organization_id: ORG,
        name: 'form agent',
        scopes: '[]',
        created_by: USER,
      }),
    ).toBeNull()
    expect(
      await insert('forms', {
        id: agentId,
        created_at: AT,
        updated_at: AT,
        organization_id: ORG,
        created_by: USER,
        name: `Form ${agentId}`,
        public_id: `frm_${agentId === FORM ? 'a' : 'b'}${'0'.repeat(25)}`,
        enabled: 1,
        email_field: 'email',
        phone_field: null,
        name_field: null,
        consent_text: null,
      }),
    ).toBeNull()
  }
  const t = (n: number, channel: string) => ({ id: id(n), ...base, channel, subject: null })
  const i = (n: number, channel: string, threadId: string, messageId: string) => ({
    id: id(n),
    ...base,
    kind: 'message',
    channel,
    direction: 'inbound',
    occurred_at: AT,
    thread_id: threadId,
    message_id: messageId,
  })

  it("channel 'form' is accepted on threads, messages and interactions; an unknown channel is refused", async () => {
    await agent(FORM)
    await agent(FORM2)
    expect(await insert('threads', t(50, 'form'))).toBeNull()
    expect(await insert('threads', t(51, 'sms'))).toMatch(/FOREIGN KEY constraint failed/)
    expect(await insert('messages', msg(52, { thread_id: id(50), channel: 'form' }))).toBeNull()
    expect(await insert('messages', msg(53, { thread_id: id(50), channel: 'sms' }))).toMatch(
      /FOREIGN KEY constraint failed/,
    )
    expect(await insert('interactions', i(54, 'form', id(50), id(52)))).toBeNull()
    // a second message, so the one-interaction-per-message index cannot be what refuses
    expect(await insert('messages', msg(56, { thread_id: id(50), channel: 'form' }))).toBeNull()
    expect(await insert('interactions', i(55, 'sms', id(50), id(56)))).toMatch(/FOREIGN KEY constraint failed/)
  })

  it.each([
    [
      'message_sources',
      'message_sources_one_source',
      (n: number, over: Record<string, unknown>) => ({
        id: id(n),
        ...base,
        message_id: id(52),
        connection_id: null,
        form_id: null,
        provider_message_id: `p${n}`,
        provider_thread_id: 'pt',
        ...over,
      }),
      'provider_message_id',
      'provider_thread_id',
    ],
    [
      'thread_sources',
      'thread_sources_one_source',
      (n: number, over: Record<string, unknown>) => ({
        id: id(n),
        ...base,
        thread_id: id(50),
        connection_id: null,
        form_id: null,
        provider_thread_id: `p${n}`,
        ...over,
      }),
      'provider_thread_id',
      null,
    ],
  ] as const)('%s: exactly one source, FK on form, form-keyed uniqueness', async (table, check, row, col, col2) => {
    const dup = { [col]: 'dup', ...(col2 ? { [col2]: 'dup' } : {}) }
    const k = table === 'message_sources' ? 60 : 70
    expect(await insert(table, row(k, {}))).toMatch(new RegExp(check))
    expect(await insert(table, row(k + 1, { connection_id: CONN, form_id: FORM }))).toMatch(new RegExp(check))
    expect(await insert(table, row(k + 2, { form_id: id(98) }))).toMatch(/FOREIGN KEY|constraint/i)
    expect(await insert(table, row(k + 3, { form_id: FORM, ...dup }))).toBeNull()
    expect(await insert(table, row(k + 4, { form_id: FORM, ...dup }))).toMatch(/UNIQUE/)
    // the same provider id under another form, and under a connection, is accepted
    expect(await insert(table, row(k + 5, { form_id: FORM2, ...dup }))).toBeNull()
    expect(await insert(table, row(k + 6, { connection_id: CONN, ...dup }))).toBeNull()
  })
})
