// [[DX1016]] groups 4 to 8 ([[DX1015]] D10, D11): `upgrade` and `redeploy` reconcile the folder's automations after the server, in one plan with one question; `--prune`; failure; and the first run onto a server that has no
// `automation_name` yet. One world is both the instance (simulated migrations, Worker deploy, `/health`, instance keys) and the automations account (the fakes of `automations/test-kit.ts`).
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { makeCombined, type Combined } from './automations/combined-kit.js'
import { type Call, lead, SHARED, secretOf, CATALOG } from './automations/test-kit.js'
import { COMMIT_LINE } from './settings.js'
import { cleanup, validSettings } from './test-kit.js'
import { INSTANCE_HELP } from './main.js'
import { runRedeploy, runUpgrade } from './upgrade.js'

afterEach(cleanup)
beforeAll(async () => void (await makeCombined([])), 60_000)

const W = SHARED
const modes = ['upgrade', 'redeploy'] as const
const run = (c: Combined, mode: (typeof modes)[number], ...argv: string[]) => c[mode](...argv)
const vibaseCalls = (c: Combined) => c.calls.filter((x) => x.tool === 'vibase')
const autoTrace = (c: Combined) => c.trace.filter((t) => t.startsWith('auto '))
const failWhen = (match: (x: Call) => boolean) => (x: Call) =>
  match(x) ? { status: 1, stdout: '', stderr: 'upstream said no' } : undefined
const indexOfLine = (c: Combined, text: string) => c.world.out.findIndex((l) => l.includes(text))

describe('group 4: one plan, one question, automations last', () => {
  it.each(modes)(
    '%s --dry-run prints the automations section after the server sections and writes nothing',
    async (mode) => {
      const c = await makeCombined([lead()])
      expect(await run(c, mode, '--dry-run')).toBe(0)
      const server = indexOfLine(c, mode === 'upgrade' ? 'plan: live' : 'plan: redeploy')
      const block = c.world.out.indexOf('lead-followup')
      expect(server).toBeGreaterThanOrEqual(0)
      expect(block).toBeGreaterThan(server)
      expect(c.world.out.indexOf('  agent: create lead-followup')).toBeGreaterThan(block)
      expect(c.world.out.at(-1)).toBe('dry run: nothing was changed')
      expect(c.world.out.indexOf('dry run: nothing was changed')).toBeGreaterThan(block)
      expect(c.writes()).toEqual([])
      expect(c.trace.filter((t) => t !== 'health')).toEqual([])
    },
  )

  it.each(modes)('%s asks one question, after the automations section, and a no stops everything', async (mode) => {
    const c = await makeCombined([lead()], { terminal: true, answers: ['n'] })
    expect(await run(c, mode)).toBe(0)
    expect(c.world.asked).toHaveLength(1)
    expect(c.world.asked[0]!.out).toBeGreaterThan(c.world.out.indexOf('  agent: create lead-followup'))
    expect(c.writes()).toEqual([])
    expect(c.trace.filter((t) => t !== 'health')).toEqual([])
  })

  it.each(modes)(
    '%s runs migrations, the server deploy, the instance keys, verify, smoke, then the automations',
    async (mode) => {
      const c = await makeCombined([lead()], { keysDue: true, terminal: true, answers: ['y'] })
      expect(await run(c, mode)).toBe(0)
      expect(c.world.asked).toHaveLength(1)
      const at = (t: string) => c.trace.indexOf(t)
      expect(at('migrate')).toBeGreaterThanOrEqual(0)
      expect(at('server-deploy')).toBeGreaterThan(at('migrate'))
      expect(at('keys-put')).toBeGreaterThan(at('server-deploy'))
      const lastHealth = c.trace.lastIndexOf('health')
      expect(lastHealth).toBeGreaterThan(at('keys-put'))
      expect(at('smoke')).toBeGreaterThan(lastHealth)
      // [[DX1052]] D7: the one Worker is uploaded after the migrations and before the instance Worker; the Vibase half (agent, key, its secret, subscription) follows smoke.
      expect(at(`auto deploy ${W}`)).toBeGreaterThan(at('migrate'))
      expect(at(`auto deploy ${W}`)).toBeLessThan(at('server-deploy'))
      const first = c.trace.findIndex((t) => t.startsWith('auto ') && t !== `auto deploy ${W}`)
      expect(first).toBeGreaterThan(at('smoke'))
      expect(autoTrace(c).at(-1)).toBe('auto webhooks create')
      // The closing line follows the automations.
      expect(indexOfLine(c, `${mode === 'upgrade' ? 'upgraded' : 'redeployed'} demo`)).toBeGreaterThan(
        indexOfLine(c, 'deployed lead-followup'),
      )
    },
  )
})

describe('group 5: skip and refuse before any change', () => {
  it.each(modes)(
    '%s with no automation files and no --prune never opens a vibase session: it succeeds with no key, no agent and no vibase at all (AGT1045 D9)',
    async (mode) => {
      const c = await makeCombined([], { fake: { vibaseMissing: true, noReservedColumn: true } })
      expect(await run(c, mode, '--yes')).toBe(0)
      expect(vibaseCalls(c)).toEqual([])
      expect(c.keyLog).toEqual([])
      expect(c.trace).toContain('server-deploy')
      expect(c.world.out.join('\n')).not.toContain('orphans')
    },
  )

  it.each(modes)(
    '%s with files and a deploy key lacking a scope is exit 2, and nothing was migrated, deployed or put; the key is revoked (AGT1045 D8)',
    async (mode) => {
      const c = await makeCombined([lead()], { fake: { scopes: ['agents:read'] }, keysDue: true })
      expect(await run(c, mode, '--yes')).toBe(2)
      expect(c.err()).toContain('lacks agents:write')
      expect(c.fake.minted).toHaveLength(1)
      expect(c.fake.minted.every((m) => m.revoked)).toBe(true)
      expect(c.trace.filter((t) => t !== 'health')).toEqual([])
      expect(c.writes()).toEqual([])
      expect(c.world.wrangler.filter((x) => ['deploy', 'secret'].includes(x.args[0]!) && x.args[1] !== 'list')).toEqual(
        [],
      )
      expect(c.world.wrangler.filter((x) => x.args[0] === 'd1' && x.args[1] === 'migrations')).toEqual([])
    },
  )

  it.each(modes)('%s with a bad declaration is exit 2 and nothing was migrated, deployed or put', async (mode) => {
    const c = await makeCombined([lead({ on: [] })], { keysDue: true })
    expect(await run(c, mode, '--yes')).toBe(2)
    expect(c.err()).toContain('names no event type')
    expect(c.trace.filter((t) => t !== 'health')).toEqual([])
    expect(c.writes()).toEqual([])
  })

  it.each(modes)('%s --prune with no files still reads the instance: it needs the key', async (mode) => {
    const c = await makeCombined([], { fake: { scopes: [] } })
    expect(await run(c, mode, '--prune', '--yes')).toBe(2)
    expect(c.trace.filter((t) => t !== 'health')).toEqual([])
  })
})

describe('group 6: upgrade on a current instance', () => {
  it('all no change, an orphan listed and no --prune: nothing to do, exit 0, no question, no write', async () => {
    const c = await makeCombined([lead(), lead({ name: 'old' })], {
      current: true,
      terminal: true,
      answers: ['y', 'y'],
    })
    expect(await c.upgrade()).toBe(0)
    c.declarations = [lead()]
    // The folder's build changed with the file's removal; the one Worker is taken as already running it, so only the orphan is left to say.
    c.fake.workers.get(W)!.vars.VIBASE_AUTOMATION_DIGEST = c.digest()
    c.reset()
    c.trace.length = 0
    expect(await c.upgrade()).toBe(0)
    expect(c.world.asked).toEqual([])
    expect(c.world.out.join('\n')).toContain('plan: nothing to do, the instance is at 0.1.0')
    expect(c.world.out).toContain('lead-followup: no change')
    expect(c.world.out.join('\n')).toContain('orphans:')
    expect(c.writes()).toEqual([])
    expect(c.trace.filter((t) => t !== 'health')).toEqual([])
  })

  it('one automation changed: "only automations change", and no migration, server deploy, verify or smoke', async () => {
    const c = await makeCombined([lead()], { current: true })
    expect(await c.upgrade('--yes')).toBe(0)
    c.trace.length = 0
    c.reset()
    c.digests['lead-followup'] = 'digest-two'
    expect(await c.upgrade('--yes')).toBe(0)
    expect(c.world.out.join('\n')).toContain('plan: the instance is at 0.1.0; only automations change')
    expect(c.world.out.join('\n')).not.toContain('nothing to do')
    expect(c.writes()).toEqual([`deploy ${W}`])
    expect(c.trace.filter((t) => !t.startsWith('auto ') && t !== 'health')).toEqual([])
    expect(c.trace).not.toContain('smoke')
    expect(c.world.out.join('\n')).not.toContain('verify:')
  })

  it("no automation files at all: today's nothing to do, with no vibase call and no key", async () => {
    const c = await makeCombined([], { current: true, fake: { vibaseMissing: true } })
    expect(await c.upgrade()).toBe(0)
    expect(c.world.out.join('\n')).toContain('plan: nothing to do, the instance is at 0.1.0')
    expect(vibaseCalls(c)).toEqual([])
    expect(c.keyLog).toEqual([])
  })

  it('the instance keys are due and an automation changes: both run, the keys first, then the automations; no server deploy', async () => {
    const c = await makeCombined([lead()], { current: true, keysDue: true })
    expect(await c.upgrade('--yes')).toBe(0)
    expect(c.trace).not.toContain('server-deploy')
    expect(c.trace).not.toContain('migrate')
    expect(c.trace.indexOf('keys-put')).toBeGreaterThanOrEqual(0)
    expect(c.trace.findIndex((t) => t.startsWith('auto '))).toBeGreaterThan(c.trace.indexOf('keys-put'))
    expect(c.world.out.join('\n')).toContain('only the instance keys and the automations change')
  })
})

describe('group 7: --prune and failure in the combined run', () => {
  async function withOrphan(mode: (typeof modes)[number]) {
    const c = await makeCombined([lead(), lead({ name: 'old' })], { current: true })
    expect(await c.upgrade('--yes')).toBe(0)
    c.declarations = [lead()]
    c.digests['lead-followup'] = 'digest-two'
    c.reset()
    c.trace.length = 0
    return { c, mode }
  }

  it.each(modes)('%s --prune removes the orphan after every create and update of the run', async (mode) => {
    const { c } = await withOrphan(mode)
    expect(await run(c, mode, '--prune', '--yes')).toBe(0)
    const writes = autoTrace(c)
    const update = writes.indexOf(`auto deploy ${W}`)
    const removed = writes.findIndex((t) => t.startsWith('auto webhooks delete'))
    expect(update).toBeGreaterThanOrEqual(0)
    expect(removed).toBeGreaterThan(update)
    const old = [...c.fake.agents.values()].find((a) => a.name === 'old')!
    expect(old.disabled_at).not.toBeNull()
    expect(old.automation_name).toBeNull()
  })

  it.each(modes)('%s without --prune lists the orphan and removes nothing', async (mode) => {
    const { c } = await withOrphan(mode)
    expect(await run(c, mode, '--yes')).toBe(0)
    expect(c.world.out.join('\n')).toContain('orphans:')
    expect(c.world.out.join('\n')).toContain('add --prune to remove it')
    const old = [...c.fake.agents.values()].find((a) => a.name === 'old')!
    expect(old.automation_name).toBe('old')
    expect(old.disabled_at).toBeNull()
  })

  it.each(modes)(
    'a failing automation step in %s is exit 3 naming automations: <name>: <step>, and upgrade then resumes the automations alone',
    async (mode) => {
      const c = await makeCombined([lead(), lead({ name: 'nurture' })])
      c.inject.fail = failWhen((x) => x.args[0] === 'secret' && x.args[2] === secretOf('nurture'))
      expect(await run(c, mode, '--yes')).toBe(3)
      expect(c.err()).toContain(`automations: nurture: put ${secretOf('nurture')} failed`)
      expect(c.err()).toContain('upstream said no')
      expect(c.err()).toContain('vibase-server upgrade')
      expect(c.trace.filter((t) => t === 'server-deploy')).toHaveLength(1)
      c.inject.fail = undefined
      c.trace.length = 0
      c.reset()
      expect(await c.upgrade('--yes')).toBe(0)
      expect(c.trace).not.toContain('server-deploy')
      expect(c.trace).not.toContain('migrate')
      expect(c.world.out.join('\n')).toContain('lead-followup: no change')
      expect(c.world.out.join('\n')).toContain('deployed nurture')
    },
  )

  it('a failed run of --prune names --prune in the command to run again', async () => {
    const c = await makeCombined([lead()], { current: true })
    c.inject.fail = failWhen((x) => x.args[0] === 'secret' && x.args[1] === 'put')
    expect(await c.upgrade('--prune', '--yes')).toBe(3)
    expect(c.err()).toContain('vibase-server upgrade --prune')
  })
})

// [[DX1052]] D7 (group 7 of the charter): the order of the one Worker's upload against the instance Worker, and a failed upload.
describe('the automations Worker is uploaded before the instance Worker', () => {
  it.each(modes)(
    '%s with an empty folder uploads the empty Worker first, and a second run uploads nothing',
    async (mode) => {
      const c = await makeCombined([])
      expect(await run(c, mode, '--yes')).toBe(0)
      const at = (t: string) => c.trace.indexOf(t)
      expect(at(`auto deploy ${W}`)).toBeGreaterThanOrEqual(0)
      expect(at(`auto deploy ${W}`)).toBeLessThan(at('server-deploy'))
      expect(c.fake.workflows.size).toBe(0)
      c.reset()
      c.trace.length = 0
      expect(await run(c, mode, '--yes')).toBe(0)
      expect(autoTrace(c)).toEqual([])
    },
  )

  it.each(modes)(
    '%s: a failed upload stops the run before the instance Worker is deployed, and the run key is revoked',
    async (mode) => {
      const c = await makeCombined([lead()])
      c.inject.fail = failWhen((x) => x.args[0] === 'deploy')
      expect(await run(c, mode, '--yes')).toBe(3)
      expect(c.err()).toContain('automations: vb-automations-demo: deploy the Worker failed')
      expect(c.trace).not.toContain('server-deploy')
      expect(c.trace).not.toContain('smoke')
      expect(c.fake.minted.length).toBeGreaterThan(0)
      expect(c.fake.minted.every((m) => m.revoked)).toBe(true)
    },
  )

  it.each(modes)(
    '%s onto a server without the column (AGT1045 D9) still uploads the Worker before the instance Worker',
    async (mode) => {
      const c = await makeCombined([lead()], { fake: { noAutomationColumn: true, noReservedColumn: true } })
      expect(await run(c, mode, '--yes')).toBe(0)
      const at = (t: string) => c.trace.indexOf(t)
      expect(at(`auto deploy ${W}`)).toBeGreaterThanOrEqual(0)
      expect(at(`auto deploy ${W}`)).toBeLessThan(at('server-deploy'))
      expect(at('auto agents create')).toBeGreaterThan(at('server-deploy'))
    },
  )
})

describe('group 8: the first run onto a server without the column (D11)', () => {
  const OLD = { fake: { noAutomationColumn: true } }

  it.each(modes)('%s plans every file as a first deploy, with no orphans and no lookup by name', async (mode) => {
    const c = await makeCombined([lead(), lead({ name: 'nurture' })], OLD)
    expect(await run(c, mode, '--dry-run')).toBe(0)
    expect(c.world.out).toContain('  agent: create lead-followup')
    expect(c.world.out).toContain('  agent: create nurture')
    expect(c.world.out.join('\n')).not.toContain('orphans:')
    const lists = vibaseCalls(c).filter((x) => x.args[0] === 'agents' && x.args[1] === 'list')
    expect(lists.map((x) => x.args[x.args.indexOf('--automation-name') + 1])).toEqual(['not.is.null'])
  })

  it('the run then deploys the server first and creates the agents marked, on the server that now has the column', async () => {
    const c = await makeCombined([lead()], OLD)
    expect(await c.redeploy('--yes')).toBe(0)
    expect(c.trace.indexOf('server-deploy')).toBeLessThan(c.trace.indexOf('auto agents create'))
    expect([...c.fake.agents.values()].map((a) => a.automation_name)).toEqual(['lead-followup'])
  })

  it.each([
    [
      'an authorisation failure',
      { status: 1, stdout: '', stderr: '{"error":{"code":"unauthorized","message":"bad key"}}\n' },
    ],
    ['a network failure', { status: 1, stdout: '', stderr: 'fetch failed\n' }],
    ['a server error', { status: 1, stdout: '', stderr: '{"error":{"code":"internal_error","message":"boom"}}\n' }],
    [
      'a usage error about another flag',
      { status: 2, stdout: '', stderr: '{"error":{"code":"usage","message":"Unknown option \'--other\'"}}\n' },
    ],
  ])('%s on that read is a refusal (exit 2), never "old server", and nothing changed', async (_what, answer) => {
    const c = await makeCombined([lead()], OLD)
    c.inject.fail = (x) =>
      x.tool === 'vibase' && x.args[1] === 'list' && x.args.includes('--automation-name') ? answer : undefined
    expect(await c.redeploy('--yes')).toBe(2)
    expect(c.trace.filter((t) => t !== 'health')).toEqual([])
    expect(c.writes()).toEqual([])
  })

  it('a server that has the column is never read as old: the filter is used and orphans are found', async () => {
    const c = await makeCombined([lead(), lead({ name: 'old' })], { current: true })
    expect(await c.upgrade('--yes')).toBe(0)
    c.declarations = [lead()]
    c.reset()
    expect(await c.upgrade('--dry-run')).toBe(0)
    expect(c.world.out.join('\n')).toContain('orphans:')
  })

  const without = (type: string) => CATALOG.filter((t) => t !== type)
  const deal = lead({ on: ['deal.created'], scopes: ['deals:read', 'events:read'] })

  it('when the run deploys the server, an event type only the package has passes the check, and one in neither refuses', async () => {
    const only = await makeCombined([deal], {
      fake: { catalog: without('deal.created'), packageCatalog: [...CATALOG] },
    })
    expect(await only.redeploy('--yes')).toBe(0)
    expect([...only.fake.webhooks.values()][0]!.event_types).toEqual(['deal.created'])
    const neither = await makeCombined([lead({ on: ['nothing.happened'] })])
    expect(await neither.redeploy('--yes')).toBe(2)
    expect(neither.err()).toContain('nothing.happened')
    expect(neither.trace.filter((t) => t !== 'health')).toEqual([])
  })

  it('when the run does not deploy the server, the live catalog decides: the type the package has and the server lacks refuses', async () => {
    const c = await makeCombined([deal], {
      current: true,
      fake: { catalog: without('deal.created'), packageCatalog: [...CATALOG] },
    })
    expect(await c.upgrade('--yes')).toBe(2)
    expect(c.err()).toContain('deal.created')
    expect(c.writes()).toEqual([])
  })
})

describe('group 9: help and usage', () => {
  it('main.ts help gives both commands the --prune flag in the same place as the usage lines', () => {
    expect(INSTANCE_HELP).toContain('vibase-server upgrade [--dry-run] [--yes] [--prune]')
    expect(INSTANCE_HELP).toContain('vibase-server redeploy [--dry-run] [--yes] [--schema <path>] [--prune]')
  })

  it.each([
    ['upgrade', runUpgrade, 'usage: vibase-server upgrade [--dry-run] [--yes] [--prune]'],
    ['redeploy', runRedeploy, 'usage: vibase-server redeploy [--dry-run] [--yes] [--schema <path>] [--prune]'],
  ] as const)('%s prints its usage line with --prune on a bad argument', async (_mode, start, usage) => {
    const c = await makeCombined([])
    expect(await start(['--nope'], c.deps)).toBe(2)
    expect(c.err()).toContain(usage)
  })

  it('both accept --prune: a run with it parses and reaches the plan', async () => {
    for (const mode of modes) {
      const c = await makeCombined([], { current: true, fake: { scopes: [] } })
      expect(await run(c, mode, '--prune', '--dry-run')).toBe(2)
      expect(c.err()).not.toContain('Unknown option')
    }
  })
})

// [[DX1016]] review round 2 (1016.17): the package's event types are the registry the Worker will build from THIS run's schema file, so a custom object's events are known.
describe('the package catalog of a run that deploys the server counts the run schema (1016.17)', () => {
  const CAMPAIGN = { version: 1, define: { campaign__c: { fields: { total: { kind: 'integer' } } } } }
  const REAL = { fake: { realPackageEvents: true } }
  const onCampaign = () => [lead({ on: ['campaign__c.created'], scopes: [...lead().scopes, 'campaign__cs:read'] })]
  const overrideFile = (content: unknown): string => {
    const dir = mkdtempSync(join(tmpdir(), 'dx1016-schema-'))
    const path = join(dir, 'other.schema.json')
    writeFileSync(path, JSON.stringify(content))
    return path
  }

  it.each(modes)('(a) %s with a folder schema declaring campaign__c accepts campaign__c.created', async (mode) => {
    const c = await makeCombined(onCampaign(), { ...REAL, world: { folderSchema: CAMPAIGN } })
    expect(await run(c, mode, '--yes')).toBe(0)
    expect(c.trace).toContain('server-deploy')
  })

  it.each(modes)('(b) %s with no such object in the schema still refuses the type (exit 2)', async (mode) => {
    const c = await makeCombined(onCampaign(), REAL)
    expect(await run(c, mode, '--yes')).toBe(2)
    expect(c.err()).toContain('campaign__c.created')
    expect(c.writes()).toEqual([])
  })

  it('(c) redeploy --schema: the override decides, not the folder file', async () => {
    const without = overrideFile({ version: 1, define: {} })
    const c = await makeCombined(onCampaign(), { ...REAL, world: { folderSchema: CAMPAIGN } })
    expect(await c.redeploy('--yes', '--schema', without)).toBe(2)
    expect(c.err()).toContain('campaign__c.created')
    const withIt = overrideFile(CAMPAIGN)
    const d = await makeCombined(onCampaign(), REAL)
    expect(await d.redeploy('--yes', '--schema', withIt)).toBe(0)
  })
})

// 1016.18: the bookkeeping of a deploy that happened is done before the automations, so an automation failure cannot leave it undone (the rerun finds the server current and never records it).
describe('bookkeeping before the automations (1016.18)', () => {
  it.each(modes)(
    '%s: a record with no jobs_workflow and a failing automation step is exit 3, jobs_workflow recorded, the commit line printed',
    async (mode) => {
      const { jobs_workflow: _drop, ...bare } = validSettings()
      const c = await makeCombined([lead()], { world: { settings: bare } })
      c.inject.fail = failWhen((x) => x.args[0] === 'secret' && x.args[2] === secretOf('lead-followup'))
      expect(await run(c, mode, '--yes')).toBe(3)
      expect(JSON.parse(readFileSync(c.world.settingsPath, 'utf8')).jobs_workflow).toBeDefined()
      expect(c.world.out).toContain(COMMIT_LINE)
    },
  )
})
