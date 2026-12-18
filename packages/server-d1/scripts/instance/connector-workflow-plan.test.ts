// [[CHN1081]] groups 1 to 4 (#1081, D9 refined 1081.2 to 1081.4): the plan of `upgrade` and `redeploy` names the connector Workflows the deploy binds (new or already bound), and a removed connector's Workflow that stays in the account.
// The reader is real over connector files in the folder; the bundle is the kit's fake and the account is the kits' fake, whose Worker settings answer carries the live Workflow bindings the suite names.
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { json, upgradeHarness } from './deploy-harness-kit.js'
import {
  addConnector,
  captureHealthBody,
  cleanup,
  makeWorld,
  noDriftFields,
  PKG_COMMIT,
  type World,
} from './test-kit.js'
import { runRedeploy, runUpgrade } from './upgrade.js'

let HEALTH: Record<string, any>
beforeAll(async () => {
  HEALTH = await captureHealthBody()
}, 120_000)
afterEach(cleanup)
afterAll(cleanup)

const PKG_VERSION = '0.1.0'
/** A connector declaring these Workflows by key; each class carries a name of its own (a class name is unique across connectors). */
const connectorWith = (
  id: string,
  keys: string[],
): string => `import { defineConnector, defineProvider } from '@vibase/connector'
${keys.map((k) => `class ${id}${k}Flow { async run() {} }`).join('\n')}
export default defineConnector({ id: '${id}', provider: defineProvider({ id: '${id}-provider' }), channels: ['email'], capabilities: ['capture'], connect: async () => undefined, inject: async () => undefined,
  workflows: { ${keys.map((k) => `${k}: ${id}${k}Flow`).join(', ')} } })
`
const install = (dir: string, id: string, keys: string[]) => addConnector(dir, PKG_VERSION, id, connectorWith(id, keys))

/** The Worker settings answer of a live Worker that binds these Workflows (binding name to Workflow name), beside its variables. */
const liveBinding =
  (workflows: Record<string, string>) =>
  (vars: Record<string, string>): Response =>
    new Response(
      JSON.stringify({
        success: true,
        errors: [],
        result: {
          ...noDriftFields(),
          bindings: [
            ...Object.entries(vars).map(([name, text]) => ({ type: 'plain_text', name, text })),
            ...Object.entries(workflows).map(([name, workflow_name]) => ({
              type: 'workflow',
              name,
              workflow_name,
              class_name: 'X',
            })),
          ],
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
const noWorker = () =>
  json(404, { success: false, errors: [{ code: 10007, message: 'This Worker does not exist on your account.' }] })
const CORE = { GMAIL_SYNC: 'vb-gmail-sync-demo', JOBS: 'vb-jobs-demo' }

const MODES = ['upgrade', 'redeploy'] as const
const connectorLines = (out: string): string[] => out.split('\n').filter((l) => l.startsWith('connector workflow: '))

describe('CHN1081 group 1: the plan lists every connector Workflow', () => {
  for (const mode of MODES) {
    it(`${mode}: two connectors, one with two Workflows: one line per Workflow with its full name and connector, after the worker line, under --dry-run`, async () => {
      const h = upgradeHarness(HEALTH, mode, ['--dry-run'], { bundler: 'real', settingsAnswer: liveBinding(CORE) })
      install(h.folder, 'alpha', ['sync', 'backfill'])
      install(h.folder, 'beta', ['poll'])
      expect(await h.run(), h.err()).toBe(0)
      const out = h.out()
      expect(connectorLines(out).sort()).toEqual([
        'connector workflow: vb-alpha-backfill-demo (connector alpha), new: this deploy binds it',
        'connector workflow: vb-alpha-sync-demo (connector alpha), new: this deploy binds it',
        'connector workflow: vb-beta-poll-demo (connector beta), new: this deploy binds it',
      ])
      const all = out.split('\n')
      const worker = all.findIndex((l) => l.startsWith('worker: bundle'))
      expect(worker).toBeGreaterThanOrEqual(0)
      for (const l of connectorLines(out)) expect(all.indexOf(l)).toBeGreaterThan(worker)
      expect(out).toContain('dry run: nothing was changed')
      expect(h.touched()).toBeGreaterThan(0)
    }, 120_000)
    it(`${mode}: the lines are printed before the question, so a person who answers no has seen them`, async () => {
      const h = upgradeHarness(HEALTH, mode, [], {
        bundler: 'real',
        settingsAnswer: liveBinding(CORE),
        terminal: true,
        answers: ['n'],
      })
      install(h.folder, 'alpha', ['sync'])
      const run = mode === 'upgrade' ? runUpgrade : runRedeploy
      await run([], h.w.deps)
      expect(h.out()).toContain('connector workflow: vb-alpha-sync-demo (connector alpha), new: this deploy binds it')
      expect(h.w.wrangler.some((c) => c.args[0] === 'deploy' && !c.args.includes('--dry-run'))).toBe(false)
    }, 120_000)
  }
})

describe('CHN1081 group 2: new versus already bound, by binding name', () => {
  it('the live Worker binds the second connector’s second Workflow: that one reads bound, the others new', async () => {
    const h = upgradeHarness(HEALTH, 'redeploy', ['--dry-run'], {
      bundler: 'real',
      settingsAnswer: liveBinding({ ...CORE, CONNECTOR_ALPHA_BACKFILL: 'vb-alpha-backfill-demo' }),
    })
    install(h.folder, 'alpha', ['sync', 'backfill'])
    install(h.folder, 'beta', ['poll'])
    expect(await h.run(), h.err()).toBe(0)
    expect(connectorLines(h.out()).sort()).toEqual([
      'connector workflow: vb-alpha-backfill-demo (connector alpha), bound',
      'connector workflow: vb-alpha-sync-demo (connector alpha), new: this deploy binds it',
      'connector workflow: vb-beta-poll-demo (connector beta), new: this deploy binds it',
    ])
  }, 120_000)
  it('a live binding under another connector’s Workflow name does not make this one bound', async () => {
    const h = upgradeHarness(HEALTH, 'upgrade', ['--dry-run'], {
      bundler: 'real',
      settingsAnswer: liveBinding({ ...CORE, CONNECTOR_BETA_POLL: 'vb-beta-poll-demo' }),
    })
    install(h.folder, 'alpha', ['sync'])
    install(h.folder, 'beta', ['poll'])
    expect(await h.run(), h.err()).toBe(0)
    expect(connectorLines(h.out()).sort()).toEqual([
      'connector workflow: vb-alpha-sync-demo (connector alpha), new: this deploy binds it',
      'connector workflow: vb-beta-poll-demo (connector beta), bound',
    ])
  }, 120_000)
})

const STAYS = 'connector workflow: vb-gone-sync-demo stays in the Cloudflare account, idle, until you delete it'
describe('CHN1081 group 3: a removed connector’s Workflow is named and kept', () => {
  it('a live CONNECTOR_ binding the folder no longer installs is named with the words that it stays; core’s bindings are never listed', async () => {
    const h = upgradeHarness(HEALTH, 'redeploy', ['--dry-run'], {
      bundler: 'real',
      settingsAnswer: liveBinding({ ...CORE, CONNECTOR_GONE_SYNC: 'vb-gone-sync-demo' }),
    })
    install(h.folder, 'alpha', ['sync'])
    expect(await h.run(), h.err()).toBe(0)
    const lines = connectorLines(h.out())
    expect(lines).toContain(`${STAYS} (its connector is no longer installed)`)
    expect(lines.filter((l) => l.includes('gone'))).toHaveLength(1)
    expect(lines.join('\n')).not.toMatch(/gmail|jobs|GMAIL_SYNC|JOBS/)
    expect(lines).toHaveLength(2)
  }, 120_000)
  it('the deploy itself deletes no Workflow: no wrangler workflows call and no DELETE to the account', async () => {
    const h = upgradeHarness(HEALTH, 'redeploy', [], {
      bundler: 'real',
      settingsAnswer: liveBinding({ ...CORE, CONNECTOR_GONE_SYNC: 'vb-gone-sync-demo' }),
    })
    install(h.folder, 'alpha', ['sync'])
    expect(await h.run(), h.err()).toBe(0)
    expect(h.deployed()).not.toBeNull()
    expect(h.w.wrangler.filter((c) => c.args.includes('workflows') || c.args.includes('delete'))).toEqual([])
    const deletes = h.w.fetchCalls.filter((c) => (c.init?.method ?? 'GET').toUpperCase() === 'DELETE')
    expect(deletes).toEqual([])
    expect(h.w.fetchCalls.filter((c) => /\/workflows(\/|$)/.test(new URL(c.url).pathname))).toEqual([])
    expect(h.out()).toContain(STAYS)
  }, 120_000)
  it('a folder with no connector at all still names the orphan, since the deploy is about to drop its binding', async () => {
    const h = upgradeHarness(HEALTH, 'upgrade', ['--dry-run'], {
      bundler: 'real',
      settingsAnswer: liveBinding({ ...CORE, CONNECTOR_GONE_SYNC: 'vb-gone-sync-demo' }),
    })
    expect(await h.run(), h.err()).toBe(0)
    expect(connectorLines(h.out())).toEqual([`${STAYS} (its connector is no longer installed)`])
  }, 120_000)
})

describe('CHN1081 group 4: empty states', () => {
  it('no connector and no live connector binding: no Workflow line at all', async () => {
    const h = upgradeHarness(HEALTH, 'redeploy', ['--dry-run'], { bundler: 'real', settingsAnswer: liveBinding(CORE) })
    expect(await h.run(), h.err()).toBe(0)
    expect(h.out()).not.toMatch(/connector workflow/)
    expect(h.out()).toMatch(/^worker: bundle /m)
  }, 120_000)
  it('no live Worker to read: every planned Workflow reads as new', async () => {
    const h = upgradeHarness(HEALTH, 'redeploy', ['--dry-run'], { bundler: 'real', settingsAnswer: noWorker })
    install(h.folder, 'alpha', ['sync', 'backfill'])
    expect(await h.run(), h.err()).toBe(0)
    expect(connectorLines(h.out()).sort()).toEqual([
      'connector workflow: vb-alpha-backfill-demo (connector alpha), new: this deploy binds it',
      'connector workflow: vb-alpha-sync-demo (connector alpha), new: this deploy binds it',
    ])
  }, 120_000)
  it('a current build with nothing to do prints no Workflow line, even with a connector binding live', async () => {
    const w: World = makeWorld({
      settingsAnswer: liveBinding({ ...CORE, CONNECTOR_GONE_SYNC: 'vb-gone-sync-demo' }),
      fetch: () =>
        json(200, {
          ...HEALTH,
          commit: PKG_COMMIT,
          initialised: true,
          version: PKG_VERSION,
          migrations: { ...HEALTH.migrations, status: 'current' },
        }),
    })
    expect(await runUpgrade(['--dry-run'], w.deps), w.all()).toBe(0)
    expect(w.out.join('\n')).not.toMatch(/connector workflow/)
    expect(w.wrangler.some((c) => c.args[0] === 'deploy' && !c.args.includes('--dry-run'))).toBe(false)
  })
})
