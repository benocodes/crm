// [[OPS1047]] (1047.12), the attach half of the old installer hand-off suite: `init --worker` of a real pair of D1s the way the button's bootstrap leaves them (the deployment and control markers, no human, no owner, the env the
// Worker's name, workers.dev) writes a folder, and `upgrade --dry-run` and `owner-reset --email <address> --dry-run` run from it (attach.md's documented path).
import { readFileSync } from 'node:fs'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openControlDb } from '@vibase/storage-d1'
import { bootstrapD1 } from '../../src/bootstrap-d1.js'
import { openWorkerPair, type WorkerPair } from '../../src/test/kit.js'
import { plain, sim as linkSim, world as linkWorld, DEFAULT_BINDINGS, loadHealth, secret } from './link-kit.js'
import { runInit } from './init.js'
import { runOwnerReset } from './owner-reset.js'
import { ACCOUNT, cleanup, CONTROL_UUID, TOKEN, UUID } from './test-kit.js'
import { runUpgrade } from './upgrade.js'
let pair: WorkerPair
beforeAll(async () => {
  pair = await openWorkerPair()
  await loadHealth()
}, 60_000)
afterAll(async () => {
  await pair.dispose()
})
afterEach(async () => {
  cleanup()
  await pair.reset()
})

const WORKER = 'btn-crm'
const HOST = `${WORKER}.team.workers.dev`
const DB_NAME = 'btn-crm-db'
const CONTROL_NAME = 'btn-crm-control'
const BUCKET = 'btn-crm-bodies'

/** The instance as the button leaves it: migrated, bootstrapped with no owner (the claim issues the invitation). */
async function bootstrapped(): Promise<{ organizationId: string }> {
  const r = await bootstrapD1(
    pair.d1,
    {
      organizationName: WORKER,
      authProvider: 'better-auth',
      authOrgId: WORKER,
      publicBaseUrl: `https://${HOST}`,
    },
    { control: openControlDb(pair.control) },
  )
  return { organizationId: r.organizationId }
}

describe('attach.md: init --worker on a button instance, then upgrade and owner-reset from the folder', () => {
  it('writes the folder with the env the Worker is named, and the next commands pass their own checks on it', async () => {
    const { organizationId } = await bootstrapped()
    const marker = {
      organization_id: organizationId,
      auth_provider: 'better-auth',
      auth_org_id: WORKER,
      organizations: 1,
    }
    const bindings = [
      { type: 'd1', name: 'DB', id: UUID, database_id: UUID },
      { type: 'd1', name: 'CONTROL_DB', database_id: CONTROL_UUID },
      { type: 'r2_bucket', name: 'BODIES', bucket_name: BUCKET },
      {
        type: 'workflow',
        name: 'GMAIL_SYNC',
        workflow_name: `vb-gmail-sync-${WORKER}`,
        class_name: 'GmailSyncWorkflow',
      },
      { type: 'workflow', name: 'JOBS', workflow_name: `vb-jobs-${WORKER}`, class_name: 'JobWorkflow' },
      ...DEFAULT_BINDINGS().filter((b) => ['ASSETS', 'FORM_LIMITER', 'VERSION', 'COMMIT'].includes(b.name as string)),
      plain('AUTH_PROVIDER', 'better-auth'),
      plain('PUBLIC_BASE_URL', `https://${HOST}`),
      plain('CORS_ALLOWED_ORIGINS', 'https://app.example.com'),
      secret('AUTH_SECRET'),
    ]
    const w = linkWorld(
      linkSim({
        worker: WORKER,
        bindings,
        dbNames: { [UUID]: DB_NAME, [CONTROL_UUID]: CONTROL_NAME },
        domains: [],
        workersDev: true,
        accountSubdomain: 'team',
        crmMarker: marker,
        controlMarker: { organization_id: organizationId },
      }),
      {
        processEnv: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN },
        openD1: async () => ({ d1: pair.d1, control: pair.control, dispose: async () => {} }),
      },
    )
    const attach = ['init', '--worker', WORKER]
    expect(await runInit(attach.slice(1), w.deps), w.all()).toBe(0)
    const written = JSON.parse(readFileSync(w.settingsPath, 'utf8')) as Record<string, any>
    // The env `init --worker` found in the marker is the Worker's name.
    expect(written.env).toBe(WORKER)
    expect(written.workers_dev).toBe(true)

    // `upgrade` and `owner-reset`, as named (with the address filled in, and read-only), on the record `init --worker` wrote.
    w.out.length = w.err.length = 0
    expect(await runUpgrade(['--dry-run'], w.deps), w.all()).toBe(0)
    expect(w.err).toEqual([])
    const address = ['owner-reset', '--email', 'owner@example.com']
    w.out.length = w.err.length = 0
    expect(await runOwnerReset([...address.slice(1), '--dry-run'], w.deps), w.all()).toBe(0)
    expect(w.out.join('\n')).toContain('owner@example.com')
    expect(w.err).toEqual([])
  })
})
