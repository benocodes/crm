// CHN1070 group 9: the real bundle in workerd. A fixture connector folder bundled through CHN1068's real path (`prepareWorker`, the generated entry, `core.js`) and run in Miniflare, on migrated and bootstrapped
// databases: the connector is listed by the schema, a provider webhook lands a captured message readable through the API, and an unclaimed event is ignored.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { Miniflare } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openControlDb, type D1Like } from '@vibase/storage-d1'
import { applyControlMigrations, applyMigrations } from '@vibase/storage-d1/test'
import { bootstrapD1 } from '../../src/bootstrap-d1.js'
import { addConnector } from './test-kit.js'
import { buildRealCorePackage, REAL_VERSION, realCoreDeps } from './real-core-kit.js'
import { EMPTY_SCHEMA_FILE } from './schema-file.js'
import { prepareWorker } from './worker-build.js'

let pkg: string
const dirs: string[] = []
beforeAll(() => {
  pkg = buildRealCorePackage()
}, 180_000)
afterAll(() => {
  for (const d of [pkg, ...dirs]) rmSync(d, { recursive: true, force: true })
})

/** A connector with a provider ingress, a claim on `kind: dm`, and a `handle` that captures the event's mail on its own connection. */
const HOOKER = `import { defineConnector, defineProvider } from '@vibase/connector'
const provider = defineProvider({
  id: 'hookco',
  ingress: async (request) => ({ events: (await request.json()).events }),
})
export default defineConnector({
  id: 'hooker',
  provider,
  channels: ['email'],
  capabilities: ['capture'],
  receives: { where: { kind: ['dm'] } },
  connect: async (input) => ({ account_id: input.address, capabilities: input.capabilities }),
  handle: async (event, host) => {
    const [mine] = await host.connections()
    await host.capture(mine.id, [{
      provider_message_id: event.id,
      provider_thread_id: 't-' + event.id,
      external_id: '<' + event.id + '@hookco.test>',
      in_reply_to: null,
      thread_hints: [],
      occurred_at: '2026-12-01T09:00:00.000Z',
      subject: 'From the webhook',
      participants: [
        { kind: 'email', value: 'ann@example.test', role: 'from' },
        { kind: 'email', value: 'owner@hookco.test', role: 'to' },
      ],
      sent_by_connection: false,
      text: 'hello from workerd',
      attachments: [],
      original: { bytes: new TextEncoder().encode('raw'), ext: 'eml', content_type: 'message/rfc822' },
    }])
  },
})
`

describe('CHN1070 group 9: the real bundle in workerd', () => {
  it('lists the connector in the schema, lands a claimed webhook event as a readable message, and ignores an unclaimed one', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chn1070-folder-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'package.json'), '{"name":"folder","private":true,"type":"module"}\n')
    addConnector(dir, REAL_VERSION, 'hooker', HOOKER)
    const prepared = prepareWorker(realCoreDeps(pkg, dir), dir)
    expect(prepared.connectors).toEqual(['hooker'])

    const root = mkdtempSync(join(tmpdir(), 'chn1070-mf-'))
    dirs.push(root)
    mkdirSync(root, { recursive: true })
    const logs: string[] = []
    const mf = new Miniflare({
      port: 0,
      modules: [
        { type: 'ESModule', path: join(root, 'worker.js'), contents: readFileSync(prepared.bundle, 'utf8') },
        { type: 'Text', path: join(root, 'vibase.schema.json'), contents: EMPTY_SCHEMA_FILE },
      ],
      modulesRoot: root,
      compatibilityDate: '2026-07-30',
      compatibilityFlags: ['nodejs_compat', 'global_fetch_strictly_public'],
      d1Databases: { DB: 'chn1070-db', CONTROL_DB: 'chn1070-control' },
      d1Persist: join(root, 'd1'),
      r2Buckets: ['BODIES'],
      r2Persist: false,
      workflows: {
        GMAIL_SYNC: { name: 'chn1070-gmail', className: 'GmailSyncWorkflow' },
        JOBS: { name: 'chn1070-jobs', className: 'JobWorkflow' },
      },
      workflowsPersist: false,
      bindings: { AUTH_PROVIDER: '', PUBLIC_BASE_URL: 'https://api.example.test', VERSION: '0.0.0', COMMIT: 'abc' },
      handleRuntimeStdio: (stdout: Readable, stderr: Readable) => {
        stdout.on('data', (d: Buffer) => logs.push(String(d)))
        stderr.on('data', (d: Buffer) => logs.push(String(d)))
      },
      outboundService: () => new Response('no network', { status: 502 }),
    })
    try {
      await mf.ready
      const d1 = (await mf.getD1Database('DB')) as unknown as D1Like
      const control = (await mf.getD1Database('CONTROL_DB')) as unknown as D1Like
      await applyMigrations(d1)
      await applyControlMigrations(control)
      const boot = await bootstrapD1(
        d1,
        {
          organizationName: 'Acme',
          email: 'boot@x.test',
          agentName: 'bot',
          authProvider: 'none',
          authOrgId: 'org_acme',
        },
        { control: openControlDb(control) },
      )
      const call = async (path: string, init: { body?: unknown; key?: boolean } = {}) =>
        (await mf.dispatchFetch(`http://localhost${path}`, {
          method: init.body === undefined ? 'GET' : 'POST',
          headers: {
            'content-type': 'application/json',
            ...(init.key === false ? {} : { authorization: `Bearer ${boot.key}` }),
          },
          ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        })) as unknown as Response

      const schema = await call('/meta/v1/schema')
      expect(schema.status).toBe(200)
      expect(((await schema.json()) as { connectors: Array<{ id: string }> }).connectors.map((c) => c.id)).toEqual([
        'hooker',
      ])
      // `connections.create` is a person's act (a signed-in session, which this harness has no auth provider for): the connection is seeded as that operation would write it, owned by the bootstrap owner.
      const at = '2026-12-01T08:00:00.000Z'
      const [identityId, connectionId] = [
        `0190b2c4-0000-7000-8000-00000000a001`,
        `0190b2c4-0000-7000-8000-00000000a002`,
      ]
      await d1.batch([
        d1.prepare("insert or ignore into connection_providers (provider) values ('hookco')"),
        d1
          .prepare(
            "insert into identities (id, kind, value, own, created_by, created_at, updated_at) values (?, 'email', 'owner@hookco.test', 1, ?, ?, ?)",
          )
          .bind(identityId, boot.userId, at, at),
        d1
          .prepare(
            "insert into connections (id, provider, connector, capabilities, identity_id, owner_id, account_id, status, granted_scopes, connected_at, created_by, created_at, updated_at) values (?, 'hookco', 'hooker', '[\"capture\"]', ?, ?, 'owner@hookco.test', 'active', '[]', ?, ?, ?, ?)",
          )
          .bind(connectionId, identityId, boot.userId, at, boot.userId, at, at),
      ])

      // A claimed event lands a captured message, readable through the API; no Vibase credential on the webhook.
      const claimed = await call('/connectors/hookco/events', {
        key: false,
        body: { events: [{ kind: 'dm', id: 'w1' }] },
      })
      expect(claimed.status, await claimed.clone().text()).toBe(200)
      expect(await claimed.json()).toEqual({ handled: 1 })
      const list = await call('/api/v1/messages')
      expect(list.status).toBe(200)
      const messages = ((await list.json()) as { data: Array<{ id: string; preview: string }> }).data
      expect(messages).toHaveLength(1)
      const one = await call(`/api/v1/messages/${messages[0]!.id}`)
      expect(one.status).toBe(200)
      expect(await one.json()).toMatchObject({ channel: 'email', external_id: '<w1@hookco.test>' })

      // An unclaimed event is ignored, and writes nothing.
      const unclaimed = await call('/connectors/hookco/events', {
        key: false,
        body: { events: [{ kind: 'post', id: 'w2' }] },
      })
      expect(unclaimed.status).toBe(200)
      expect(await unclaimed.json()).toEqual({ ignored: true })
      expect((await (await call('/api/v1/messages')).json()) as { data: unknown[] }).toMatchObject({
        data: [expect.anything()],
      })
    } finally {
      await mf.dispose().catch(() => {})
    }
    expect(logs.join('')).not.toMatch(/connector_failed|\[connector\].*failed/)
  }, 240_000)
})
