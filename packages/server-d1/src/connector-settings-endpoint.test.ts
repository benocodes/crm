import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { ScopeSet, openToken, sealSetting, sealToken, type WorkflowStepLike } from '@vibase/api'
import { FakeGmail } from '@vibase/api/test/gmail'
import { FAKE_GOOGLE_ORIGIN, FakeGoogle } from '@vibase/api/test/google'
import { fakeR2Bucket } from '@vibase/api/test/objects'
import { nodeStreams } from '@vibase/api/test/streams'
import { d1Binding } from '@vibase/storage-d1'
import { connectMailbox } from '../../api/src/connections/connect-mailbox.js'
import type { composeD1Worker } from './compose.js'
import { AUTH_BASE } from './test/auth-kit.js'
import {
  KEY,
  SETTINGS_URL,
  openSettingsKit,
  request,
  type Env,
  type Person,
  type SettingsKit,
} from './test/connector-settings-kit.js'
import { credentialStoreFor } from './compose.js'

// [[CHN737]] D2, D8-D10 ([[CHN748]] groups 2-5, P2, P3, P5, P6) on the composed Worker: the real control store, loader, rail, sync run and watch renewal; only Google and Gmail are fakes.
const CLIENT = { id: 'db-client.apps.googleusercontent.com', secret: 'PLAIN_CANARY_db_secret' }
const OTHER = { id: 'other-client.apps.googleusercontent.com', secret: 'PLAIN_CANARY_other_secret' }
const PUSH = {
  topic_name: 'projects/db/topics/gmail.watch',
  push_subscription: 'projects/db/subscriptions/gmail.push',
  push_service_account: 'push@db.iam.gserviceaccount.com',
}
const DEPLOYED = {
  GOOGLE_CLIENT_ID: 'env-client.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'PLAIN_CANARY_env_secret',
}
const REDIRECT = `${AUTH_BASE}/oauth/callback/google`
const PUSH_URL = `${AUTH_BASE}/inbound/gmail`
const NO_PUSH = { topic_name: null, push_subscription: null, push_service_account: null }
const OTHER_KEY_PROBLEM = 'client_secret: sealed under another key; enter it again'

let k: SettingsKit
let google: FakeGoogle
let mail: FakeGmail
let owner: Person
let token: string
let offsetMs: number
let worker: ReturnType<typeof composeD1Worker>
let lines: string[]
let answers: string[]
let bucket = fakeR2Bucket()

const fakeFetch: typeof fetch = async (input, init) => {
  const req = new Request(input as RequestInfo, init)
  const url = new URL(req.url)
  if (url.hostname === 'oauth2.googleapis.com')
    return google.fetch(`${FAKE_GOOGLE_ORIGIN}${url.pathname}${url.search}`, {
      method: req.method,
      headers: req.headers,
      body: req.method === 'POST' ? await req.text() : undefined,
    })
  if (url.hostname === 'gmail.googleapis.com') {
    if (url.pathname.endsWith('/watch'))
      return Response.json({ historyId: '1000', expiration: String(Date.now() + 7 * 86_400_000) })
    return mail.handle(req, (t) => google.isAccessToken(t))
  }
  throw new Error(`no network: ${url.origin}`)
}
const compose = (extra: Env = {}) =>
  k.compose(
    { BODIES: bucket, GMAIL_SYNC: { create: async () => undefined }, ...extra },
    { fetch: fakeFetch, streams: nodeStreams(), clock: () => new Date(Date.now() + offsetMs) },
  )

const call = async (method: string, path: string, init: Parameters<typeof request>[3] = {}) => {
  const res = await request(worker, method, path, { token, ...init })
  if (path.startsWith(SETTINGS_URL)) answers.push(res.text)
  return res
}
const get = () => call('GET', SETTINGS_URL)
const put = (body: unknown) => call('PUT', SETTINGS_URL, { body })
const del = (query = '') => call('DELETE', `${SETTINGS_URL}${query}`)
const configure = (client = CLIENT, extra: Record<string, unknown> = {}, more: Record<string, unknown> = {}) =>
  put({ settings: { client_id: client.id, ...extra }, secrets: { client_secret: client.secret }, ...more })

const rows = () =>
  k.controlSql(
    'select name, value, secret, key_version, organization_id, updated_at, updated_by from connector_settings order by name',
  )
const audits = () =>
  k.controlSql(
    "select actor_id, action, target_type, target_id, detail from control_audit where action like 'connector_settings.%' order by rowid",
  )
const state = async () => ({ rows: await rows(), audits: await audits() })

async function seedRow(name: string, value: string, secret = false, version: number | null = secret ? 1 : null) {
  await k.w.control
    .prepare(
      'insert into connector_settings (connector, name, value, secret, key_version, organization_id, updated_at, updated_by) values (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind('gmail', name, value, secret ? 1 : 0, version, k.orgId, '2026-12-01T10:00:00.000Z', owner.id)
    .run()
}
async function seedClient(version = 1, client = CLIENT) {
  await seedRow('client_id', client.id)
  const sealed = await sealSetting(KEY, version, client.secret, crypto.getRandomValues(new Uint8Array(12)))
  await seedRow('client_secret', sealed.value, true, version)
}

let mailboxes = 0
/** A connected mailbox owned by the signed-in owner, as the connect flow writes it. */
async function connect(): Promise<{ id: string; refreshToken: string }> {
  const m = ++mailboxes
  const now = new Date()
  const refreshToken = google.issueRefreshToken()
  const out = await connectMailbox(
    {
      binding: d1Binding(k.w.d1, { organizationId: k.orgId, authProvider: 'none', authOrgId: 'org_acme' }),
      credentials: credentialStoreFor({ CONTROL_DB: k.w.control }, k.orgId),
    },

    {
      actor: { id: owner.id, kind: 'user' },
      organizationId: k.orgId,
      scopes: ScopeSet.parse([]),
      now,
      newId: () => uuidv7(now),
      randomBytes: (n) => crypto.getRandomValues(new Uint8Array(n)),
    },
    {
      google_sub: `sub-${m}`,
      mailbox: `box${m}@vibase.test`,
      own_addresses: [`box${m}@vibase.test`],
      granted_scopes: ['https://www.googleapis.com/auth/gmail.readonly', 'https://www.googleapis.com/auth/gmail.send'],
      sealed: await sealToken(KEY, refreshToken, crypto.getRandomValues(new Uint8Array(12))),
      key_version: 1,
      cursor: '1000',
    },
  )
  return { id: out.connection_id, refreshToken }
}
const connections = () => k.sql('select * from connections order by id')
/** The connections' credentials, in the control database ([[CORE758]] D9). */
const credentials = async () =>
  (await k.w.control.prepare('select * from connection_credentials order by id').all()).results
const statusOf = async (id: string) => (await k.sql(`select status from connections where id = '${id}'`))[0].status
const updatedEvents = (id: string) =>
  k.sql(`select * from events where type = 'connection.updated' and resource_id = '${id}'`)

const authorize = () => call('POST', '/meta/v1/connections/authorize', { body: { provider: 'google' } })
const authorizedClient = async () => {
  const res = await authorize()
  return res.status === 200 ? new URL(res.body.authorize_url).searchParams.get('client_id') : res.body.error.code
}
const send = (connection: string, key: string) =>
  call('POST', '/api/v1/messages/send', {
    body: {
      connection_id: connection,
      mode: 'new',
      subject: key,
      to: ['recipient@example.test'],
      body: `BODY_${key}`,
      idempotency_key: key,
    },
  })
const lastExecution = async () => (await k.sql('select * from action_executions order by id desc limit 1'))[0]

beforeAll(async () => {
  k = await openSettingsKit()
}, 30_000)
afterAll(() => k?.dispose())

beforeEach(async () => {
  offsetMs = 0
  lines = []
  answers = []
  for (const m of ['log', 'info', 'warn', 'error'] as const)
    vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(' ')))
  await k.reset()
  bucket = fakeR2Bucket()
  google = await FakeGoogle.create({ clientId: CLIENT.id, clientSecret: CLIENT.secret })
  mail = new FakeGmail([], { profile: { emailAddress: 'box@vibase.test', historyId: '1000' } })
  worker = compose()
  owner = await k.person('owner')
  token = await owner.session()
})
// P5: no answer, log line or audit detail of any test here holds a secret's plaintext or a stored sealed text.
afterEach(async () => {
  vi.restoreAllMocks()
  const sealed = (await rows()).filter((r) => r.secret === 1).map((r) => r.value as string)
  const secrets = [CLIENT.secret, OTHER.secret, DEPLOYED.GOOGLE_CLIENT_SECRET, 'PLAIN_CANARY', ...sealed]
  const haystack = [...answers, ...lines, ...(await audits()).map((a) => a.detail as string)].join('\n')
  for (const s of secrets) expect(haystack).not.toContain(s)
})

describe('GET: the view (D8)', () => {
  const EMPTY = {
    connector: 'gmail',
    source: 'database',
    settings: { client_id: null, ...NO_PUSH },
    secrets: { client_secret: { set: false, usable: false } },
    status: { configured: false, push: false, problems: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'] },
    instance: { ready: true, missing: [] },
    redirect_uri: REDIRECT,
    push_endpoint: PUSH_URL,
    connections: 0,
    updated_at: null,
    updated_by: null,
  }

  it('the database source with no rows', async () => {
    const res = await get()
    expect([res.status, res.body]).toEqual([200, EMPTY])
  })

  it('configured rows, with who wrote them last', async () => {
    await seedClient()
    await k.w.control
      .prepare("update connector_settings set updated_at = '2026-12-01T11:00:00.000Z' where name = 'client_id'")
      .run()
    expect((await get()).body).toEqual({
      ...EMPTY,
      settings: { client_id: CLIENT.id, ...NO_PUSH },
      secrets: { client_secret: { set: true, usable: true } },
      status: { configured: true, push: false, problems: [] },
      updated_at: '2026-12-01T11:00:00.000Z',
      updated_by: owner.id,
    })
  })

  it('a secret sealed under another key version is set, not usable, and named', async () => {
    await seedClient(2)
    const body = (await get()).body
    expect(body.secrets).toEqual({ client_secret: { set: true, usable: false } })
    // The loader's own answer (747.13): the parser's name for the value it did not get, and the stored setting's reason.
    expect(body.status).toEqual({
      configured: false,
      push: false,
      problems: ['GOOGLE_CLIENT_SECRET', OTHER_KEY_PROBLEM],
    })
  })

  it('push complete is on with the GMAIL_SYNC binding and off without it', async () => {
    await seedClient()
    for (const [name, value] of Object.entries(PUSH)) await seedRow(name, value)
    const body = (await get()).body
    expect([body.settings, body.status]).toEqual([
      { client_id: CLIENT.id, ...PUSH },
      { configured: true, push: true, problems: [] },
    ])
    worker = compose({ GMAIL_SYNC: undefined })
    expect((await get()).body.status).toEqual({ configured: true, push: false, problems: [] })
  })

  it('an incomplete push set names what is missing and leaves Gmail configured', async () => {
    await seedClient()
    await seedRow('topic_name', PUSH.topic_name)
    expect((await get()).body.status).toEqual({
      configured: true,
      push: false,
      problems: ['GMAIL_PUSH_SUBSCRIPTION', 'GMAIL_PUSH_SERVICE_ACCOUNT'],
    })
  })

  it('a value stored with the wrong secrecy is never returned', async () => {
    await seedRow('client_id', 'PLAIN_CANARY_sealed_text_in_a_plain_slot', true)
    await seedRow('client_secret', 'PLAIN_CANARY_unsealed_secret')
    const body = (await get()).body
    expect(body.settings.client_id).toBeNull()
    expect(body.secrets).toEqual({ client_secret: { set: true, usable: false } })
  })

  it('the deployment source: the environment’s plain values, nobody and no time, and no row is read', async () => {
    await seedClient(1, OTHER)
    worker = compose({
      ...DEPLOYED,
      GMAIL_TOPIC_NAME: PUSH.topic_name,
      GMAIL_PUSH_SUBSCRIPTION: PUSH.push_subscription,
      GMAIL_PUSH_SERVICE_ACCOUNT: PUSH.push_service_account,
    })
    k.settingsStatements.length = 0
    const res = await get()
    expect([res.status, res.body]).toEqual([
      200,
      {
        ...EMPTY,
        source: 'deployment',
        settings: { client_id: DEPLOYED.GOOGLE_CLIENT_ID, ...PUSH },
        secrets: { client_secret: { set: true, usable: true } },
        status: { configured: true, push: true, problems: [] },
      },
    ])
    expect(k.settingsStatements).toEqual([])
  })

  it('a deployment naming only a push value has no secret set', async () => {
    worker = compose({ GMAIL_TOPIC_NAME: PUSH.topic_name })
    const body = (await get()).body
    expect([body.source, body.secrets.client_secret]).toEqual(['deployment', { set: false, usable: false }])
  })

  it.each([
    ['CREDENTIALS_KEY absent', { CREDENTIALS_KEY: undefined }, ['CREDENTIALS_KEY']],
    ['CREDENTIALS_KEY malformed', { CREDENTIALS_KEY: 'c2hvcnQ=' }, ['CREDENTIALS_KEY']],
    ['OAUTH_STATE_SECRET absent', { OAUTH_STATE_SECRET: undefined }, ['OAUTH_STATE_SECRET']],
    ['OAUTH_STATE_SECRET blank', { OAUTH_STATE_SECRET: '  ' }, ['OAUTH_STATE_SECRET']],
    [
      'both absent',
      { CREDENTIALS_KEY: undefined, OAUTH_STATE_SECRET: undefined },
      ['CREDENTIALS_KEY', 'OAUTH_STATE_SECRET'],
    ],
    ['CREDENTIALS_KEY_VERSION malformed', { CREDENTIALS_KEY_VERSION: 'two' }, ['CREDENTIALS_KEY_VERSION']],
  ])('instance.missing: %s', async (_n, extra, missing) => {
    worker = compose(extra)
    const res = await get()
    expect(res.body.instance).toEqual({ ready: false, missing })
    expect(res.text).not.toContain('c2hvcnQ=')
  })

  it('connections counts the active and reauth_required ones, not the deleted one', async () => {
    const [, b, c] = [await connect(), await connect(), await connect()]
    await k.w.d1.prepare("update connections set status = 'reauth_required' where id = ?").bind(b.id).run()
    await k.w.d1.prepare("update connections set deleted_at = '2026-12-01T10:00:00.000Z' where id = ?").bind(c.id).run()
    expect((await get()).body.connections).toBe(2)
  })
})

describe('PUT: writing (D9, P3)', () => {
  it('the first write stores the sealed secret, one audit row, and answers the view', async () => {
    const res = await configure()
    expect(res.status, res.text).toBe(200)
    expect(res.body).toMatchObject({
      source: 'database',
      settings: { client_id: CLIENT.id, ...NO_PUSH },
      secrets: { client_secret: { set: true, usable: true } },
      status: { configured: true, push: false, problems: [] },
      updated_by: owner.id,
    })
    expect(res.body.updated_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/)
    const stored = await rows()
    expect(stored.map((r) => [r.name, r.secret, r.key_version, r.organization_id, r.updated_by])).toEqual([
      ['client_id', 0, null, k.orgId, owner.id],
      ['client_secret', 1, 1, k.orgId, owner.id],
    ])
    expect(await openToken(KEY, stored[1].value)).toBe(CLIENT.secret)
    expect(await audits()).toEqual([
      {
        actor_id: owner.id,
        action: 'connector_settings.updated',
        target_type: 'connector',
        target_id: 'gmail',
        detail: JSON.stringify({ set: ['client_id'], cleared: [], secrets_replaced: ['client_secret'] }),
      },
    ])
  })

  it('seals under the Worker’s current key version, with a fresh IV each time', async () => {
    worker = compose({ CREDENTIALS_KEY_VERSION: '3' })
    await configure()
    const first = (await rows())[1]
    await configure()
    const second = (await rows())[1]
    expect([first.key_version, second.key_version]).toEqual([3, 3])
    expect(second.value).not.toBe(first.value)
    expect(await openToken(KEY, second.value)).toBe(CLIENT.secret)
  })

  it('replaces every plain setting (omitted or null is cleared) and keeps an omitted secret', async () => {
    await configure(CLIENT, PUSH)
    const sealed = (await rows()).find((r) => r.name === 'client_secret')!.value
    const res = await put({ settings: { client_id: CLIENT.id, topic_name: null } })
    expect(res.status, res.text).toBe(200)
    expect(res.body.settings).toEqual({ client_id: CLIENT.id, ...NO_PUSH })
    expect((await rows()).map((r) => [r.name, r.value])).toEqual([
      ['client_id', CLIENT.id],
      ['client_secret', sealed],
    ])
    const log = await audits()
    expect(log).toHaveLength(2)
    expect(JSON.parse(log[1].detail)).toEqual({
      set: ['client_id'],
      cleared: ['topic_name', 'push_subscription', 'push_service_account'],
      secrets_replaced: [],
    })
  })

  it('stores values trimmed', async () => {
    await put({ settings: { client_id: ` ${CLIENT.id}\n` }, secrets: { client_secret: ` ${CLIENT.secret} ` } })
    const stored = await rows()
    expect(stored[0].value).toBe(CLIENT.id)
    expect(await openToken(KEY, stored[1].value)).toBe(CLIENT.secret)
  })

  it('the same isolate’s loader answers the new configuration on the next call, before 30 s', async () => {
    expect(await authorizedClient()).toBe('provider_not_configured')
    await configure()
    expect(await authorizedClient()).toBe(CLIENT.id)
    await configure(OTHER)
    expect(await authorizedClient()).toBe(OTHER.id)
  })
})

describe('PUT: every refusal writes nothing and keeps the loader’s copy (P2)', () => {
  const GOOD = { settings: { client_id: OTHER.id }, secrets: { client_secret: OTHER.secret } }
  /** A stored configuration the isolate has loaded, then changed behind its back: a refusal that dropped the copy would show `OTHER`. */
  async function warm() {
    await seedClient()
    expect(await authorizedClient()).toBe(CLIENT.id)
    await k.w.control.prepare("update connector_settings set value = ? where name = 'client_id'").bind(OTHER.id).run()
  }
  async function refused(attempt: () => ReturnType<typeof call>, status: number, code: string) {
    await warm()
    const before = await state()
    const res = await attempt()
    expect([res.status, res.body.error?.code], res.text).toEqual([status, code])
    expect(await state()).toEqual(before)
    expect(await authorizedClient()).toBe(CLIENT.id)
    return res
  }
  const raw = (text: string, contentType?: string) => () =>
    call('PUT', SETTINGS_URL, {
      raw: text,
      ...(contentType === undefined ? {} : { headers: { 'content-type': contentType } }),
    })

  it.each([
    ['text/plain', 'text/plain'],
    ['a form', 'application/x-www-form-urlencoded'],
    ['no media type', ''],
  ])('415 unsupported_media_type: %s', async (_n, type) => {
    await refused(raw(JSON.stringify(GOOD), type), 415, 'unsupported_media_type')
  })

  it('application/json with a charset is JSON', async () => {
    const res = await call('PUT', SETTINGS_URL, {
      raw: JSON.stringify(GOOD),
      headers: { 'content-type': 'Application/JSON; charset=utf-8' },
    })
    expect(res.status, res.text).toBe(200)
  })

  it.each([
    ['not JSON', '{'],
    ['an empty body', ''],
    ['not an object', '[]'],
    ['no settings', JSON.stringify({ secrets: GOOD.secrets })],
    ['an unknown top-level key', JSON.stringify({ ...GOOD, extra: 1 })],
    ['an unknown setting', JSON.stringify({ settings: { ...GOOD.settings, client_secret: OTHER.secret } })],
    ['an unknown secret', JSON.stringify({ ...GOOD, secrets: { api_key: OTHER.secret } })],
    ['a number for a setting', JSON.stringify({ settings: { client_id: 5 } })],
    ['a null secret', JSON.stringify({ ...GOOD, secrets: { client_secret: null } })],
    ['a string confirm_reconnect', JSON.stringify({ ...GOOD, confirm_reconnect: 'true' })],
  ])('400 validation_error for the body shape: %s', async (_n, text) => {
    await refused(raw(text), 400, 'validation_error')
  })

  it('409 set_by_deployment', async () => {
    await seedClient()
    worker = compose(DEPLOYED)
    const before = await state()
    const res = await put(GOOD)
    expect([res.status, res.body.error.code]).toEqual([409, 'set_by_deployment'])
    expect(await state()).toEqual(before)
  })

  it('409 instance_keys_missing names the missing values and the command that adds them', async () => {
    await seedClient()
    worker = compose({ CREDENTIALS_KEY: undefined, OAUTH_STATE_SECRET: undefined })
    const before = await state()
    const res = await put(GOOD)
    expect([res.status, res.body.error.code]).toEqual([409, 'instance_keys_missing'])
    expect(res.body.error.missing).toEqual(['CREDENTIALS_KEY', 'OAUTH_STATE_SECRET'])
    for (const part of ['CREDENTIALS_KEY', 'OAUTH_STATE_SECRET', 'vibase-server upgrade'])
      expect(res.body.error.message).toContain(part)
    expect(await state()).toEqual(before)
  })

  it('400 validation_error from D2’s checks', async () => {
    await refused(() => put({ settings: { client_id: 'not-a-client-id' } }), 400, 'validation_error')
  })

  it('409 connections_exist with the count, for another client id with connected mailboxes', async () => {
    await connect()
    await connect()
    for (const more of [{}, { confirm_reconnect: false }]) {
      await k.w.control.prepare('delete from connector_settings').run()
      worker = compose()
      const res = await refused(
        () => put({ ...GOOD, settings: { client_id: 'third.apps.googleusercontent.com' }, ...more }),
        409,
        'connections_exist',
      )
      expect(res.body.error.connections).toBe(2)
    }
  })

  it('refuses in order: media type, shape, source, instance keys, checks, connections', async () => {
    await seedClient()
    await connect()
    const BAD_VALUES = { settings: { client_id: 'nope' }, secrets: { client_secret: OTHER.secret } }
    const codeOf = async (extra: Env, attempt: () => ReturnType<typeof call>) => {
      worker = compose(extra)
      return (await attempt()).body.error.code
    }
    const noKeys = { CREDENTIALS_KEY: undefined }
    expect([
      await codeOf({ ...DEPLOYED, ...noKeys }, raw('{', 'text/plain')),
      await codeOf({ ...DEPLOYED, ...noKeys }, raw('{')),
      await codeOf({ ...DEPLOYED, ...noKeys }, () => put(BAD_VALUES)),
      await codeOf(noKeys, () => put(BAD_VALUES)),
      await codeOf({}, () => put(BAD_VALUES)),
      await codeOf({}, () => put(GOOD)),
    ]).toEqual([
      'unsupported_media_type',
      'validation_error',
      'set_by_deployment',
      'instance_keys_missing',
      'validation_error',
      'connections_exist',
    ])
  })
})

describe('PUT: D2’s checks (737.45)', () => {
  const secrets = { client_secret: CLIENT.secret }
  it.each([
    ['a client id without the Google suffix', { settings: { client_id: 'SUBMITTED-id' }, secrets }, ['client_id']],
    ['an empty client id', { settings: { client_id: '   ' }, secrets }, ['client_id']],
    ['no client id', { settings: {}, secrets }, ['client_id']],
    ['an empty secret', { settings: { client_id: CLIENT.id }, secrets: { client_secret: '  ' } }, ['client_secret']],
    ['no secret on the first write', { settings: { client_id: CLIENT.id } }, ['client_secret']],
    [
      'a secret that looks like a client id',
      { settings: { client_id: CLIENT.id }, secrets: { client_secret: 'SUBMITTED.apps.googleusercontent.com' } },
      ['client_secret'],
    ],
    [
      'invalid push values',
      {
        settings: {
          client_id: CLIENT.id,
          topic_name: 'SUBMITTED-t',
          push_subscription: 'SUBMITTED-s',
          push_service_account: 'SUBMITTED-a',
        },
        secrets,
      },
      ['topic_name', 'push_subscription', 'push_service_account'],
    ],
    [
      'an incomplete push trio',
      { settings: { client_id: CLIENT.id, topic_name: PUSH.topic_name }, secrets },
      ['push_subscription', 'push_service_account'],
    ],
  ])('%s: 400 naming the failing settings and no submitted value', async (_n, body, failing) => {
    const res = await put(body)
    expect([res.status, res.body.error.code], res.text).toEqual([400, 'validation_error'])
    const details = res.body.error.details as Array<{ setting: string; message: string }>
    expect(details.map((d) => d.setting)).toEqual(failing)
    for (const d of details) expect(d.message.startsWith(`${d.setting}: `)).toBe(true)
    const submitted = [
      ...Object.values(body.settings),
      ...Object.values((body as { secrets?: Record<string, string> }).secrets ?? {}),
    ].filter((v) => typeof v === 'string' && v.trim() !== '') as string[]
    for (const value of submitted) expect(res.text).not.toContain(value)
    expect(await state()).toEqual({ rows: [], audits: [] })
  })
})

describe('DELETE (D10)', () => {
  it('the 409 says mailboxes stop and resume with the same client; only the client change on PUT says each must reconnect (749.1)', async () => {
    await configure()
    await connect()
    const removal = await del()
    expect([removal.status, removal.body.error.code]).toEqual([409, 'connections_exist'])
    expect(removal.body.error.message).toBe(
      '1 connected mailbox(es) will stop syncing and resume when the same client is set again: confirm with confirm_reconnect',
    )
    const change = await configure(OTHER)
    expect([change.status, change.body.error.code]).toEqual([409, 'connections_exist'])
    expect(change.body.error.message).toBe(
      '1 connected mailbox(es) will each have to be reconnected: confirm with confirm_reconnect',
    )
  })

  it('with connected mailboxes and no confirmation: 409 with the count, nothing removed, the copy kept', async () => {
    await configure()
    await connect()
    expect(await authorizedClient()).toBe(CLIENT.id)
    const before = await state()
    for (const query of ['', '?confirm_reconnect=false', '?confirm_reconnect=1']) {
      const res = await del(query)
      expect([res.status, res.body.error.code, res.body.error.connections]).toEqual([409, 'connections_exist', 1])
    }
    expect(await state()).toEqual(before)
    expect(await authorizedClient()).toBe(CLIENT.id)
  })

  it('confirmed: the rows go with one audit row, the connections and their tokens stay, Gmail is off at once, and the same client resumes with no reconnect', async () => {
    await configure(CLIENT, PUSH)
    const box = await connect()
    expect(await authorizedClient()).toBe(CLIENT.id)
    const [before, creds] = [await connections(), await credentials()]
    const res = await del('?confirm_reconnect=true')
    expect(res.status, res.text).toBe(200)
    expect(res.body).toMatchObject({
      source: 'database',
      settings: { client_id: null, ...NO_PUSH },
      secrets: { client_secret: { set: false, usable: false } },
      status: { configured: false },
      connections: 1,
      updated_at: null,
    })
    expect(await rows()).toEqual([])
    const log = await audits()
    expect(log.map((a) => a.action)).toEqual(['connector_settings.updated', 'connector_settings.deleted'])
    expect([log[1].actor_id, log[1].target_id, JSON.parse(log[1].detail)]).toEqual([
      owner.id,
      'gmail',
      {
        set: [],
        cleared: ['client_id', 'client_secret', 'push_service_account', 'push_subscription', 'topic_name'],
        secrets_replaced: [],
      },
    ])
    expect([await connections(), await credentials()]).toEqual([before, creds])
    expect(await authorizedClient()).toBe('provider_not_configured')
    const sync = await call('POST', `/meta/v1/connections/${box.id}/sync`)
    expect([sync.status, sync.body.error.code]).toEqual([501, 'provider_not_configured'])

    // No stored client id, so the same client needs no confirmation.
    expect((await configure()).status).toBe(200)
    expect((await send(box.id, 'resumed')).status).toBe(202)
    expect([(await lastExecution()).status, await statusOf(box.id)]).toEqual(['done', 'active'])
  })

  it('with no rows and no connections it answers 200 and records an empty removal', async () => {
    const res = await del()
    expect(res.status, res.text).toBe(200)
    expect((await audits()).map((a) => [a.action, JSON.parse(a.detail).cleared])).toEqual([
      ['connector_settings.deleted', []],
    ])
  })

  it('under the deployment source it clears stale rows; the environment still configures Gmail', async () => {
    await seedClient(1, OTHER)
    worker = compose(DEPLOYED)
    const res = await del()
    expect([res.status, res.body.source, res.body.status.configured]).toEqual([200, 'deployment', true])
    expect(await rows()).toEqual([])
    expect(await authorizedClient()).toBe(DEPLOYED.GOOGLE_CLIENT_ID)
  })

  it('needs no instance keys', async () => {
    await seedClient()
    worker = compose({ CREDENTIALS_KEY: undefined })
    expect((await del()).status).toBe(200)
    expect(await rows()).toEqual([])
  })
})

describe('the client change (D10, P6)', () => {
  it('a new secret for the same client needs no confirmation', async () => {
    await configure()
    await connect()
    const res = await put({ settings: { client_id: CLIENT.id }, secrets: { client_secret: OTHER.secret } })
    expect(res.status, res.text).toBe(200)
  })

  /** A mailbox connected under CLIENT, then a confirmed change to OTHER: Google answers a refresh of its token `400 unauthorized_client`. */
  async function changed(extra: Record<string, unknown> = {}) {
    await configure(CLIENT, extra)
    const box = await connect()
    const unconfirmed = await configure(OTHER, extra)
    expect([unconfirmed.status, unconfirmed.body.error.code]).toEqual([409, 'connections_exist'])
    const res = await configure(OTHER, extra, { confirm_reconnect: true })
    expect(res.status, res.text).toBe(200)
    google.issuedToAnotherClient(box.refreshToken)
    expect(await statusOf(box.id)).toBe('active')
    return box
  }
  async function expectReauth(id: string) {
    expect(await statusOf(id)).toBe('reauth_required')
    expect(await updatedEvents(id)).toHaveLength(1)
    expect(await k.sql(`select last_error_code from connection_sync_state where connection_id = '${id}'`)).toEqual([
      { last_error_code: 'invalid_grant' },
    ])
  }

  it('on a send', async () => {
    const box = await changed()
    expect((await send(box.id, 'after-change')).status).toBe(202)
    await expectReauth(box.id)
    expect([(await lastExecution()).error_code, mail.sendRequests.length]).toEqual(['reauth_required', 0])
  })

  it('on a sync run', async () => {
    const box = await changed()
    const step = {
      do: async (_name: string, a: unknown, b?: () => Promise<unknown>) => (b ?? (a as () => Promise<unknown>))(),
      sleep: async () => undefined,
    } as unknown as WorkflowStepLike
    const out = await worker.runGmailSyncWorkflow({ payload: { connection_id: box.id } }, step)
    expect(out.end).toBe('reauth')
    await expectReauth(box.id)
  })

  it('on watch renewal', async () => {
    const box = await changed(PUSH)
    await worker.scheduled({ cron: '*/15 * * * *', scheduledTime: Date.now() })
    await expectReauth(box.id)
  })
})
