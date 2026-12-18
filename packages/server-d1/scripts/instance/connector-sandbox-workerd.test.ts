// CHN1071 group 9: the sandbox in the real bundle. The sandbox package composed through CHN1068's real path (`prepareWorker`, the generated entry, `core.js`) and run in Miniflare, on migrated and bootstrapped databases:
// the schema lists it injectable, an inject lands, a `messages.send` reply is driven to done by the rail, and a second inject threads with the sent message.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { Miniflare } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openControlDb, type D1Like } from '@vibase/storage-d1'
import { applyControlMigrations, applyMigrations } from '@vibase/storage-d1/test'
import { bootstrapD1 } from '../../src/bootstrap-d1.js'
import { fileURLToPath } from 'node:url'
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

const SANDBOX_SOURCE = fileURLToPath(new URL('../../../connector-sandbox/src/index.ts', import.meta.url))
/** The sandbox as an operator installs it: the package in the folder's node_modules (a re-export of the repo's source here) and the one-line connector file. */
function addSandbox(dir: string): void {
  addConnector(dir, REAL_VERSION, 'sandbox', "export { default } from '@vibase/connector-sandbox'\n")
  const pkgDir = join(dir, 'node_modules', '@vibase', 'connector-sandbox')
  mkdirSync(pkgDir, { recursive: true })
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({ name: '@vibase/connector-sandbox', version: REAL_VERSION, type: 'module', main: 'index.ts' }),
  )
  writeFileSync(join(pkgDir, 'index.ts'), `export { default } from ${JSON.stringify(SANDBOX_SOURCE)}\n`)
}

describe('CHN1071 group 9: the sandbox in the real bundle', () => {
  it('lists it injectable; inject, a messages.send reply driven to done, and a second inject end with three messages in one thread', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'chn1071-folder-'))
    dirs.push(dir)
    writeFileSync(join(dir, 'package.json'), '{"name":"folder","private":true,"type":"module"}\n')
    addSandbox(dir)
    const prepared = prepareWorker(realCoreDeps(pkg, dir), dir)
    expect(prepared.connectors).toEqual(['sandbox'])

    const root = mkdtempSync(join(tmpdir(), 'chn1071-mf-'))
    dirs.push(root)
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
      d1Databases: { DB: 'chn1071-db', CONTROL_DB: 'chn1071-control' },
      d1Persist: join(root, 'd1'),
      r2Buckets: ['BODIES'],
      r2Persist: false,
      workflows: {
        GMAIL_SYNC: { name: 'chn1071-gmail', className: 'GmailSyncWorkflow' },
        JOBS: { name: 'chn1071-jobs', className: 'JobWorkflow' },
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
      const call = async (path: string, body?: unknown) => {
        const res = (await mf.dispatchFetch(`http://localhost${path}`, {
          method: body === undefined ? 'GET' : 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${boot.key}` },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })) as unknown as Response
        const text = await res.text()
        return { status: res.status, body: text ? JSON.parse(text) : null }
      }

      const schema = await call('/meta/v1/schema')
      expect(schema.status).toBe(200)
      expect(schema.body.connectors).toEqual([
        {
          id: 'sandbox',
          provider: 'sandbox',
          channels: ['email'],
          capabilities: ['capture', 'send'],
          injectable: true,
        },
      ])
      // `connections.create` is a person's act (a signed-in session this harness has no provider for): the connection is seeded as that operation writes it.
      const at = '2026-12-01T08:00:00.000Z'
      const [identityId, connectionId] = [
        '0190b2c4-0000-7000-8000-00000000b001',
        '0190b2c4-0000-7000-8000-00000000b002',
      ]
      await d1.batch([
        d1.prepare("insert or ignore into connection_providers (provider) values ('sandbox')"),
        d1
          .prepare(
            "insert into identities (id, kind, value, own, created_by, created_at, updated_at) values (?, 'email', 'own@sandbox.test', 1, ?, ?, ?)",
          )
          .bind(identityId, boot.userId, at, at),
        d1
          .prepare(
            "insert into connections (id, provider, connector, capabilities, identity_id, owner_id, account_id, status, granted_scopes, connected_at, created_by, created_at, updated_at, exclude_group_addresses, exclude_personal_domains, contact_creation) values (?, 'sandbox', 'sandbox', '[\"capture\",\"send\"]', ?, ?, 'own@sandbox.test', 'active', '[]', ?, ?, ?, ?, 1, 1, 'sent')",
          )
          .bind(connectionId, identityId, boot.userId, at, boot.userId, at, at),
      ])

      const first = await call('/api/v1/messages/inject', {
        connection_id: connectionId,
        from: { address: 'ann@example.test', name: 'Ann' },
        to: ['own@sandbox.test'],
        subject: 'Question',
        text: 'a question',
      })
      expect(first.status, JSON.stringify(first.body)).toBe(201)
      const sent = await call('/api/v1/messages/send', {
        connection_id: connectionId,
        mode: 'reply',
        thread_id: first.body.thread_id,
        to: ['ann@example.test'],
        body: 'an answer',
        idempotency_key: 'reply-1',
      })
      expect(sent.status, JSON.stringify(sent.body)).toBe(202)
      let status = ''
      for (let i = 0; i < 60 && status !== 'done' && status !== 'failed'; i++) {
        status = (await call(`/api/v1/action-executions/${sent.body.id}`)).body.status
        if (status !== 'done') await new Promise((r) => setTimeout(r, 500))
      }
      expect(status).toBe('done')
      const thread = (await call(`/api/v1/messages?thread_id=${first.body.thread_id}`)).body.data as Array<{
        id: string
        external_id: string
      }>
      expect(thread).toHaveLength(2)
      const outbound = thread.find((m) => m.id !== first.body.message_id)!
      const second = await call('/api/v1/messages/inject', {
        connection_id: connectionId,
        from: { address: 'ann@example.test' },
        to: ['own@sandbox.test'],
        subject: 'Re: Question',
        text: 'thanks',
        in_reply_to_message_id: outbound.id,
      })
      expect(second.status, JSON.stringify(second.body)).toBe(201)
      expect(second.body.thread_id).toBe(first.body.thread_id)
      expect((await call(`/api/v1/messages?thread_id=${first.body.thread_id}`)).body.data).toHaveLength(3)
    } finally {
      await mf.dispose().catch(() => {})
    }
    expect(logs.join('')).not.toMatch(/connector_failed|\[connector\].*failed/)
  }, 240_000)
})
