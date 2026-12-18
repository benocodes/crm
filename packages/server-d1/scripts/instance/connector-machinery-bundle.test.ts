// CHN1072 groups 2 (the plan's bundle line) and 9: the real bundle in workerd. A fixture connector with a tick and a Workflow, bundled through CHN1068's real path (`prepareWorker`, the generated entry, `core.js`) and run in
// Miniflare with the generated config's Workflow bindings: a scheduled `* * * * *` event runs the tick, which starts the Workflow through `host.workflow`, whose `run` captures a message through its host, readable
// through `messages.get`.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Readable } from 'node:stream'
import { Miniflare } from 'miniflare'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openControlDb, type D1Like } from '@vibase/storage-d1'
import { applyControlMigrations, applyMigrations } from '@vibase/storage-d1/test'
import { bootstrapD1 } from '../../src/bootstrap-d1.js'
import { generateConfig } from './config.js'
import { addConnector } from './test-kit.js'
import { buildRealCorePackage, REAL_VERSION, realCoreDeps } from './real-core-kit.js'
import { EMPTY_SCHEMA_FILE } from './schema-file.js'
import { parseSettings } from './settings.js'
import { validSettings } from './test-kit.js'
import { prepareWorker, workerLine } from './worker-build.js'

let pkg: string
const dirs: string[] = []
beforeAll(() => {
  pkg = buildRealCorePackage()
}, 180_000)
afterAll(() => {
  for (const d of [pkg, ...dirs]) rmSync(d, { recursive: true, force: true })
})

const message = (id: string) => `{
      provider_message_id: ${id},
      provider_thread_id: 't-' + ${id},
      external_id: '<' + ${id} + '@pulse.test>',
      in_reply_to: null,
      thread_hints: [],
      occurred_at: '2026-12-01T09:00:00.000Z',
      subject: 'From a Workflow',
      participants: [
        { kind: 'email', value: 'ann@example.test', role: 'from' },
        { kind: 'email', value: 'owner@pulse.test', role: 'to' },
      ],
      sent_by_connection: false,
      text: 'hello from a connector Workflow in workerd',
      attachments: [],
      original: { bytes: new TextEncoder().encode('raw'), ext: 'eml', content_type: 'message/rfc822' },
    }`
const PULSE = (withWorkflow: boolean) => `import { defineConnector, defineProvider } from '@vibase/connector'
class Capture {
  async run(event, step, host) {
    const [mine] = await host.connections()
    await host.capture(mine.id, [${message('event.payload.id')}])
  }
}
export default defineConnector({
  id: 'pulse',
  provider: defineProvider({ id: 'pulse-co' }),
  channels: ['email'],
  capabilities: ['capture'],
  connect: async (input) => ({ account_id: input.address, capabilities: input.capabilities }),
  inject: async () => undefined,
  ${withWorkflow ? 'workflows: { capture: Capture },' : ''}
  tick: {
    every_minutes: 1,
    run: async (host) => {
      ${withWorkflow ? "await host.workflow('capture').create({ id: 'pulse-run-1', params: { id: 'from-tick' } })" : ''}
    },
  },
})
`
const folder = (text: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'chn1072-folder-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'package.json'), '{"name":"folder","private":true,"type":"module"}\n')
  addConnector(dir, REAL_VERSION, 'pulse', text)
  return dir
}

describe('CHN1072 group 2: the plan’s bundle line', () => {
  it('reads changed when a Workflow is added to a connector', () => {
    const dir = folder(PULSE(false))
    const before = prepareWorker(realCoreDeps(pkg, dir), dir)
    writeFileSync(join(dir, 'connectors', 'pulse.ts'), PULSE(true))
    const after = prepareWorker(realCoreDeps(pkg, dir), dir)
    expect(after.digest).not.toBe(before.digest)
    expect(workerLine(after, before.digest)).toMatch(/, changed$/)
    expect(workerLine(after, after.digest)).toMatch(/, unchanged$/)
  }, 120_000)
})

describe('CHN1072 group 9: the real bundle in workerd', () => {
  it('a scheduled tick runs the connector’s tick, which starts its Workflow through host.workflow, whose run captures through its host', async () => {
    const dir = folder(PULSE(true))
    const prepared = prepareWorker(realCoreDeps(pkg, dir), dir)
    expect(prepared.connectors).toEqual(['pulse'])
    const config = (
      generateConfig as (...a: unknown[]) => { workflows: Array<{ binding: string; name: string; class_name: string }> }
    )(
      { compatibility_date: '2026-07-30' },
      parseSettings(JSON.stringify(validSettings()), '/s.json'),
      { worker: 'w.js', assets: 'a', migrations: 'm', controlMigrations: 'c' },
      {},
      (prepared as unknown as { workflows: unknown[] }).workflows,
    )
    const bindings = Object.fromEntries(
      config.workflows.map((w) => [w.binding, { name: `chn1072-${w.binding.toLowerCase()}`, className: w.class_name }]),
    )
    expect(Object.keys(bindings).sort()).toEqual(['CONNECTOR_PULSE_CAPTURE', 'GMAIL_SYNC', 'JOBS'])

    const root = mkdtempSync(join(tmpdir(), 'chn1072-mf-'))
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
      d1Databases: { DB: 'chn1072-db', CONTROL_DB: 'chn1072-control' },
      d1Persist: join(root, 'd1'),
      r2Buckets: ['BODIES'],
      r2Persist: false,
      workflows: bindings,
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
      const at = '2026-12-01T08:00:00.000Z'
      const [identityId, connectionId] = [
        '0190b2c4-0000-7000-8000-00000000b001',
        '0190b2c4-0000-7000-8000-00000000b002',
      ]
      await d1.batch([
        d1.prepare("insert or ignore into connection_providers (provider) values ('pulse-co')"),
        d1
          .prepare(
            "insert into identities (id, kind, value, own, created_by, created_at, updated_at) values (?, 'email', 'owner@pulse.test', 1, ?, ?, ?)",
          )
          .bind(identityId, boot.userId, at, at),
        d1
          .prepare(
            "insert into connections (id, provider, connector, capabilities, identity_id, owner_id, account_id, status, granted_scopes, connected_at, created_by, created_at, updated_at) values (?, 'pulse-co', 'pulse', '[\"capture\"]', ?, ?, 'owner@pulse.test', 'active', '[]', ?, ?, ?, ?)",
          )
          .bind(connectionId, identityId, boot.userId, at, boot.userId, at, at),
      ])
      const call = async (path: string) =>
        (await mf.dispatchFetch(`http://localhost${path}`, {
          headers: { authorization: `Bearer ${boot.key}` },
        })) as unknown as Response

      // The scheduled event: `* * * * *` at an epoch minute that any every_minutes divides.
      const worker = await mf.getWorker()
      await worker.scheduled({ cron: '* * * * *', scheduledTime: new Date(Date.UTC(2026, 11, 18, 10, 0, 0)) })
      let messages: Array<{ id: string }> = []
      for (let i = 0; i < 60 && messages.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 500))
        messages = ((await (await call('/api/v1/messages')).json()) as { data: Array<{ id: string }> }).data
      }
      expect(messages, logs.join('')).toHaveLength(1)
      const one = await call(`/api/v1/messages/${messages[0]!.id}`)
      expect(one.status).toBe(200)
      expect(await one.json()).toMatchObject({ channel: 'email', external_id: '<from-tick@pulse.test>' })
    } finally {
      await mf.dispose().catch(() => {})
    }
  }, 240_000)
})
