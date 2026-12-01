import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { uuidv7 } from '@vibase/storage'
import { ScopeSet, sealSetting, sealToken } from '@vibase/api'
import { d1Binding } from '@vibase/storage-d1'
import { connectMailbox } from '../../../../api/src/connections/connect-mailbox.js'
import type { composeD1Worker } from '../../compose.js'
import { AUTH_BASE } from '../../test/auth-kit.js'
import { KEY, openSettingsKit, type Env, type Person, type SettingsKit } from '../../test/connector-settings-kit.js'
import { createApi } from '../session/api.js'
import { fieldsFromView, panelState, saveBody } from './gmail-settings-model.js'
import { credentialStoreFor } from '../../compose.js'

// [[CHN749]] group 1 (D14, P2), and the client's half of groups 3 and 4: the page's API client and view logic over the REAL composed Worker (Better Auth) with an owner's session token.
const CLIENT = 'db-client.apps.googleusercontent.com'
const SECRET = 'PLAIN_CANARY_form_secret'
const DEPLOYED = {
  GOOGLE_CLIENT_ID: 'env-client.apps.googleusercontent.com',
  GOOGLE_CLIENT_SECRET: 'PLAIN_CANARY_env_secret',
}

let k: SettingsKit
let owner: Person
let worker: ReturnType<typeof composeD1Worker>
let answers: string[]

beforeAll(async () => {
  k = await openSettingsKit()
}, 30_000)
afterAll(() => k?.dispose())
beforeEach(async () => {
  for (const m of ['log', 'info', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})
  answers = []
  await k.reset()
  worker = k.compose()
  owner = await k.person('owner')
})

const api = () =>
  createApi({
    origin: AUTH_BASE,
    getToken: () => owner.session(),
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const pending: Promise<unknown>[] = []
      const res = await worker.fetch(new Request(input as string, init), { waitUntil: (p) => void pending.push(p) })
      await Promise.all(pending)
      answers.push(await res.clone().text())
      return res
    }) as typeof fetch,
  })

async function seedRow(name: string, value: string, secret: boolean, version: number | null) {
  await k.w.control
    .prepare(
      'insert into connector_settings (connector, name, value, secret, key_version, organization_id, updated_at, updated_by) values (?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind('gmail', name, value, secret ? 1 : 0, version, k.orgId, '2026-12-01T10:00:00.000Z', owner.id)
    .run()
}
async function seedClient(version = 1) {
  await seedRow('client_id', CLIENT, false, null)
  const sealed = await sealSetting(KEY, version, SECRET, crypto.getRandomValues(new Uint8Array(12)))
  await seedRow('client_secret', sealed.value, true, version)
}

/** A connected mailbox owned by the signed-in owner, as the connect flow writes it. */
async function connect() {
  const now = new Date()
  await connectMailbox(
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
      google_sub: 'sub-1',
      mailbox: 'box@vibase.test',
      own_addresses: ['box@vibase.test'],
      granted_scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
      sealed: await sealToken(KEY, 'refresh', crypto.getRandomValues(new Uint8Array(12))),
      key_version: 1,
      cursor: '1000',
    },
  )
}

const matrix: Array<[string, { rows?: number; env?: Env }, string, Record<string, unknown>]> = [
  ['no rows', {}, 'setup', { source: 'database', updated_at: null }],
  [
    'rows stored',
    { rows: 1 },
    'configured',
    { source: 'database', secrets: { client_secret: { set: true, usable: true } } },
  ],
  [
    'a secret sealed under another key version',
    { rows: 2 },
    'configured',
    { secrets: { client_secret: { set: true, usable: false } } },
  ],
  ['the Gmail variables set', { env: DEPLOYED }, 'deployment', { source: 'deployment' }],
  [
    'CREDENTIALS_KEY absent',
    { env: { CREDENTIALS_KEY: undefined } },
    'keys-missing',
    { instance: { ready: false, missing: ['CREDENTIALS_KEY'] } },
  ],
  [
    'CREDENTIALS_KEY absent with rows stored',
    { rows: 1, env: { CREDENTIALS_KEY: undefined } },
    'keys-missing',
    { source: 'database' },
  ],
  [
    'a deployment-set Worker with no CREDENTIALS_KEY',
    { env: { ...DEPLOYED, CREDENTIALS_KEY: undefined } },
    'deployment',
    { source: 'deployment', instance: { ready: false, missing: ['CREDENTIALS_KEY'] } },
  ],
]

describe('the GET answer maps to the panel state (the matrix)', () => {
  it.each(matrix)('%s', async (_n, setup, state, shape) => {
    if (setup.rows) await seedClient(setup.rows)
    worker = k.compose(setup.env)
    const r = await api().gmailSettings()
    expect(r.status, JSON.stringify(r)).toBe(200)
    expect(r.body).toMatchObject(shape)
    expect(panelState(r.body!)).toBe(state)
    expect(answers.join('\n')).not.toContain('PLAIN_CANARY')
  })
})

describe('the form’s writes over the real endpoint', () => {
  it('the form’s body configures Gmail; the view reads back configured with the stored fields', async () => {
    const empty = (await api().gmailSettings()).body!
    const r = await api().saveGmailSettings(saveBody({ ...fieldsFromView(empty), client_id: CLIENT }, SECRET))
    expect(r.status, JSON.stringify(r)).toBe(200)
    expect(panelState(r.body!)).toBe('configured')
    expect(fieldsFromView(r.body!)).toEqual({
      client_id: CLIENT,
      topic_name: '',
      push_subscription: '',
      push_service_account: '',
    })
    // Saved again with Replace closed: the stored secret is kept.
    const again = await api().saveGmailSettings(saveBody(fieldsFromView(r.body!), ''))
    expect([again.status, again.body!.secrets.client_secret]).toEqual([200, { set: true, usable: true }])
    expect(answers.join('\n')).not.toContain('PLAIN_CANARY')
  })

  it('a refused write reaches the client with its details by setting', async () => {
    const empty = (await api().gmailSettings()).body!
    const r = await api().saveGmailSettings(saveBody({ ...fieldsFromView(empty), client_id: 'nope' }, SECRET))
    expect([r.status, r.code]).toEqual([400, 'validation_error'])
    expect(r.details?.map((d) => d.setting)).toEqual(['client_id'])
    expect(r.details?.[0]?.message).toMatch(/^client_id: /)
  })

  it('connections_exist reaches the client with the count, and confirmReconnect removes', async () => {
    await seedClient()
    await connect()
    const refused = await api().removeGmailSettings(false)
    expect([refused.status, refused.code, refused.connections]).toEqual([409, 'connections_exist', 1])
    expect(refused.message).toContain('will stop syncing and resume when the same client is set again')
    const r = await api().removeGmailSettings(true)
    expect([r.status, panelState(r.body!)]).toEqual([200, 'setup'])
  })
})
