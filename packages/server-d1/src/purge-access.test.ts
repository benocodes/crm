import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { composeD1Worker } from './compose.js'
import { openSettingsKit, request, type Person, type SettingsKit } from './test/connector-settings-kit.js'
import { seedMailbox, type SeededMailbox } from './test/mailbox.js'

// [[CHN870]] group 1 ([[CHN857]] D17, 870.3, 870.4): who may purge a mailbox, and with what confirmation, on the composed Worker with real Better Auth
// tokens and API keys, over REST and MCP (the CLI's rows are `packages/cli/src/purge-refusal.integration.test.ts`). Every refusal writes nothing: rows,
// events and control credentials are counted equal.
let k: SettingsKit
let worker: ReturnType<typeof composeD1Worker>
let owner: Person
let holder: Person
let other: Person
/** The member's mailbox, connected, and one of theirs already disconnected. */
let mail: SeededMailbox
let gone: SeededMailbox

beforeAll(async () => {
  k = await openSettingsKit()
}, 30_000)
afterAll(() => k?.dispose())
beforeEach(async () => {
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  await k.reset()
  worker = k.compose()
  owner = await k.person('owner')
  holder = await k.person('member')
  other = await k.person('member')
  const dbs = { d1: k.w.d1, control: k.w.control }
  mail = await seedMailbox(dbs, { ownerId: holder.id, address: 'ann@acme.test' })
  gone = await seedMailbox(dbs, { ownerId: holder.id, address: 'old@acme.test', rows: ['disconnected'] })
})

const url = (id: string) => `/meta/v1/connections/${id}/purge`
const purge = (token: string | undefined, id: string, confirm: string) =>
  request(worker, 'POST', url(id), { ...(token ? { token } : {}), body: { confirm } })
const counted = async () => ({
  connections: await k.sql('select * from connections order by id'),
  purges: await k.sql('select * from connection_purges'),
  events: await k.sql('select * from events order by seq'),
  credentials: await k.controlSql('select * from connection_credentials order by id'),
})
/** The call is refused with exactly this status and code, and nothing was written. */
async function refused(call: () => ReturnType<typeof purge>, status: number, code: string) {
  const before = await counted()
  const res = await call()
  expect([res.status, res.body?.error?.code], res.text).toEqual([status, code])
  expect(await counted()).toEqual(before)
}

const deviceToken = async (person: { cookie: string }, client: string, scope = 'openid connections:write') =>
  (await k.kit.deviceTokens(person.cookie, client, scope)).access_token

/** A connector's first call records its delegated agent: made before the counts, so only the purge's own writes would show. */
const signedIn = async (token: string) => {
  expect((await request(worker, 'GET', '/meta/v1/me', { token })).status).toBe(200)
  return token
}

/** The token callers P1 refuses, by name, with the code each gets. */
const callers: Record<string, [() => Promise<string>, number, string]> = {
  'an API key agent holding connections:write': [
    async () => {
      await k.w.d1.prepare('update agents set scopes = \'["connections:write","connections:read"]\'').run()
      return k.apiKey
    },
    403,
    'user_required',
  ],
  'an agent account’s session': [
    async () => (await k.agentAccount(['connections:read'])).session(),
    403,
    'user_required',
  ],
  'an agent account’s CLI token': [
    async () => deviceToken(await k.agentAccount(['connections:read']), 'vibase-cli', 'openid connections:read'),
    403,
    'user_required',
  ],
  'the workspace owner’s CLI token holding connections:write': [
    () => deviceToken(owner, 'vibase-cli'),
    403,
    'session_required',
  ],
  'the mailbox owner’s CLI token holding connections:write': [
    () => deviceToken(holder, 'vibase-cli'),
    403,
    'session_required',
  ],
  'the owner’s CLI token without connections:write': [
    () => deviceToken(owner, 'vibase-cli', 'openid contacts:read'),
    403,
    'session_required',
  ],
  'a connector’s delegated token': [
    async () =>
      signedIn(await deviceToken(owner, await k.kit.registerClient('Claude Desktop'), 'openid contacts:read')),
    403,
    'session_required',
  ],
}

describe('the principals P1 refuses (REST)', () => {
  it.each(Object.keys(callers))('%s', async (name) => {
    const [token, status, code] = callers[name]!
    const t = await token()
    await refused(() => purge(t, mail.ids[0]!, mail.address), status, code)
  })

  it('the CLI token and the API key do hold connections:write: the refusal is not a scope refusal', async () => {
    for (const name of [
      'an API key agent holding connections:write',
      'the workspace owner’s CLI token holding connections:write',
    ]) {
      const token = await callers[name]![0]()
      const me = await request(worker, 'GET', '/meta/v1/me', { token })
      expect(me.body.active_organization.scopes, me.text).toContain('connections:write')
    }
  })

  it('no bearer is 401', async () => {
    await refused(() => purge(undefined, mail.ids[0]!, mail.address), 401, 'unauthenticated')
  })

  it('the session check comes before the lookup: an unknown id gets the same refusal', async () => {
    const token = await deviceToken(owner, 'vibase-cli')
    await refused(() => purge(token, uuidv7(), 'x@y.test'), 403, 'session_required')
  })
})

describe('relations (session tokens)', () => {
  const accepted = async (person: Person, box: SeededMailbox, confirm = box.address) => {
    const res = await purge(await person.session(), box.ids[0]!, confirm)
    expect([res.status, res.body?.status, res.body?.mailbox], res.text).toEqual([202, 'queued', box.address])
    expect(res.body.created_by).toBe(person.id)
  }

  it('the mailbox owner (a member) may, on a connected mailbox', () => accepted(holder, mail))
  it('the workspace owner may, on another person’s connected mailbox', () => accepted(owner, mail))
  it('the workspace owner may, on another person’s disconnected mailbox', () => accepted(owner, gone))
  it('the mailbox owner may, on their disconnected mailbox', () => accepted(holder, gone))
  it('the address compares ignoring ASCII case', () => accepted(holder, mail, mail.address.toUpperCase()))

  it.each([
    ['connected', () => mail],
    ['disconnected', () => gone],
  ])('a member who is not the owner is not_connection_owner (%s mailbox)', async (_n, box) => {
    const token = await other.session()
    await refused(() => purge(token, box().ids[0]!, box().address), 403, 'not_connection_owner')
  })

  it('the owner of an older row is not the mailbox owner: the newest row’s owner is', async () => {
    const moved = await seedMailbox(
      { d1: k.w.d1, control: k.w.control },
      { ownerId: other.id, address: 'moved@acme.test', rows: ['disconnected', 'live'] },
    )
    await k.w.d1.prepare('update connections set owner_id = ? where id = ?').bind(holder.id, moved.ids[1]).run()
    const before = await other.session()
    await refused(() => purge(before, moved.ids[0]!, moved.address), 403, 'not_connection_owner')
    await accepted(holder, moved)
  })

  it('an id naming no connection row is 404, for the owner and a member alike, whatever the confirmation', async () => {
    for (const person of [owner, other]) {
      const token = await person.session()
      await refused(() => purge(token, uuidv7(), 'wrong@acme.test'), 404, 'not_found')
    }
  })

  it('ownership is judged before the confirmation', async () => {
    const token = await other.session()
    await refused(() => purge(token, mail.ids[0]!, 'wrong@acme.test'), 403, 'not_connection_owner')
  })

  it.each([
    ['wrong', () => 'someone@acme.test'],
    ['the alias', () => mail.alias],
    ['padded with a space', () => `${mail.address} `],
    ['with a leading space', () => ` ${mail.address}`],
    ['empty', () => ''],
  ])('confirm %s is confirmation_mismatch', async (_n, confirm) => {
    const token = await holder.session()
    await refused(() => purge(token, mail.ids[0]!, confirm()), 400, 'confirmation_mismatch')
  })

  // U+212A KELVIN SIGN lowercases to "k" in Unicode.
  it('only ASCII case is ignored: a Kelvin sign is not a "k"', async () => {
    const box = await seedMailbox(
      { d1: k.w.d1, control: k.w.control },
      { ownerId: holder.id, address: 'kim@acme.test' },
    )
    const token = await holder.session()
    await refused(() => purge(token, box.ids[0]!, '\u212Aim@acme.test'), 400, 'confirmation_mismatch')
  })
})

describe('proposing it', () => {
  it('action_requests.create naming connections.purge is operation_not_proposable', async () => {
    const token = await owner.session()
    const before = await counted()
    const res = await request(worker, 'POST', '/api/v1/action-requests', {
      token,
      body: {
        operation: 'connections.purge',
        arguments: { id: mail.ids[0], confirm: mail.address },
        reason: 'no longer needed',
      },
    })
    expect([res.status, res.body.error.code], res.text).toEqual([400, 'operation_not_proposable'])
    expect(await counted()).toEqual(before)
  })
})

describe('MCP tools/call refuses the same tokens', () => {
  it.each(Object.keys(callers))('%s', async (name) => {
    const [token, , code] = callers[name]!
    const t = await token()
    const before = await counted()
    const res = await request(worker, 'POST', '/mcp', {
      token: t,
      headers: { accept: 'application/json, text/event-stream' },
      body: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'connections_purge', arguments: { id: mail.ids[0], confirm: mail.address } },
      },
    })
    expect(res.status, res.text).toBe(200)
    expect([res.body.result.isError, res.body.result.structuredContent.error.code], res.text).toEqual([true, code])
    expect(await counted()).toEqual(before)
  })
})
