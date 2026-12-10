// [[OPS241]] cycle 1, obligation 4: the installer's refusal hands off to commands that accept the instance. The refusal names `init --worker`, `upgrade` and `owner-reset` ([[DX944]]); this suite runs each as named, on the instance the
// refusal describes (a real pair of D1s the way the button's bootstrap leaves them: the deployment and control markers, no human, no owner), and checks that `init --worker` succeeds in an empty folder and that the others pass their own
// record and provider checks on the record it wrote. The refusal's Found lines are the same function setup's refusal prints.
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openControlDb } from '@vibase/storage-d1'
import { bootstrapD1 } from '../../src/bootstrap-d1.js'
import { openWorkerPair, type WorkerPair } from '../../src/test/kit.js'
import { runButtonInstall } from './button-install.js'
import { plain, sim as linkSim, world as linkWorld, DEFAULT_BINDINGS, loadHealth, secret } from './link-kit.js'
import { runInit } from './init.js'
import { runOwnerReset } from './owner-reset.js'
import { ALL_MIGRATIONS, setupWorld, type SetupWorld } from './setup-kit.js'
import { ACCOUNT, cleanup, CONTROL_UUID, mkTmp, TOKEN, UUID } from './test-kit.js'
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
const PROGRAM = 'vibase-server button-install: '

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

function installerWorld(vars: Record<string, string>, over: { owners?: boolean } = {}): SetupWorld {
  return setupWorld({
    d1: pair,
    control: pair.control,
    settings: null,
    secretsMode: null,
    processEnv: { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, CLOUDFLARE_API_TOKEN: TOKEN },
    sim: {
      d1s: [
        { uuid: UUID, name: DB_NAME },
        { uuid: CONTROL_UUID, name: CONTROL_NAME },
      ],
      r2s: [BUCKET],
      applied: [...ALL_MIGRATIONS],
      // The live Worker: this package's build, with a var the dashboard changed after the install (D4 rule 2).
      deployed: { version: '0.1.0', commit: 'abc1234' },
      deployedVars: vars,
      ...(over.owners ? { owners: 1 } : {}),
    },
  })
}

const clone = () => {
  const dir = mkTmp('ops241-hand-')
  const config = join(dir, 'wrangler.jsonc')
  writeFileSync(
    config,
    JSON.stringify({
      name: WORKER,
      d1_databases: [
        { binding: 'DB', database_name: DB_NAME, database_id: UUID },
        { binding: 'CONTROL_DB', database_name: CONTROL_NAME, database_id: CONTROL_UUID },
      ],
      r2_buckets: [{ binding: 'BODIES', bucket_name: BUCKET }],
    }),
  )
  return config
}

/** The commands a refusal prints on a line of their own, as the words after `npx vibase-server` or `npx @vibase/server-d1@<version>`. */
const named = (text: string): string[][] =>
  [...text.matchAll(/^\s+npx (?:vibase-server|@vibase\/server-d1@\S+) (.+)$/gm)].map((m) => m[1]!.trim().split(/\s+/))

describe('4. the refusal hands off (OPS241 D5)', () => {
  it('names init --worker, upgrade and owner-reset, each of which accepts the instance the refusal describes', async () => {
    const { organizationId } = await bootstrapped()
    // The installer: rule 2 refuses (a var differs), and nothing in the databases is an owner.
    const s = installerWorld({
      AUTH_PROVIDER: 'better-auth',
      PUBLIC_BASE_URL: `https://${HOST}`,
      CORS_ALLOWED_ORIGINS: 'https://app.example.com',
    })
    await s.sync()
    expect(await runButtonInstall(['--config', clone(), '--dry-run'], s.w.deps), s.w.all()).toBe(2)
    const refusal = s.w.err.join('\n')
    expect(refusal).toContain(PROGRAM)
    const commands = named(refusal)
    expect(commands.map((c) => c[0])).toEqual(['init', 'upgrade', 'owner-reset'])
    expect(refusal).toContain('CORS_ALLOWED_ORIGINS')

    // The folder flow, as named: `init --worker` in an empty folder, then the others from it. The first line pins this package's version.
    expect(refusal).toMatch(/npx @vibase\/server-d1@\d[^ ]* init --worker btn-crm\n/)
    expect(refusal).not.toMatch(/vibase-server link|--env/)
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
    const [attach, upgrade, ownerReset] = commands as [string[], string[], string[]]
    expect(attach).toEqual(['init', '--worker', WORKER])
    expect(await runInit(attach.slice(1), w.deps), w.all()).toBe(0)
    const written = JSON.parse(readFileSync(w.settingsPath, 'utf8')) as Record<string, any>
    // The env `init --worker` found in the marker is the one the refusal's next commands name.
    expect(written.env).toBe(WORKER)
    // [[DX956]] D11: the commands carry no `--env`; `init --worker` wrote the folder they run in.
    expect(upgrade).toEqual(['upgrade'])
    expect(ownerReset.slice(0, 1)).toEqual(['owner-reset'])
    // No owner was found, so the refusal asks for the address.
    expect(ownerReset).toContain('--email')

    // `upgrade` and `owner-reset`, as named (with the address filled in, and read-only), on the record `init --worker` wrote.
    w.out.length = w.err.length = 0
    expect(await runUpgrade([...upgrade.slice(1), '--dry-run'], w.deps), w.all()).toBe(0)
    expect(w.err).toEqual([])
    const address = ownerReset.map((x) => (x === '<address>' ? 'owner@example.com' : x))
    w.out.length = w.err.length = 0
    expect(await runOwnerReset([...address.slice(1), '--dry-run'], w.deps), w.all()).toBe(0)
    expect(w.out.join('\n')).toContain('owner@example.com')
    expect(w.err).toEqual([])
  })

  it('with an owner found, owner-reset is named without --email, and the Found line is the one setup prints', async () => {
    await bootstrapped()
    const s = installerWorld({ AUTH_PROVIDER: 'better-auth', PUBLIC_BASE_URL: `https://${HOST}` }, { owners: true })
    expect(await runButtonInstall(['--config', clone(), '--dry-run'], s.w.deps), s.w.all()).toBe(2)
    const refusal = s.w.err.join('\n')
    expect(refusal).toContain('  an owner (1 live owner membership)')
    expect(named(refusal).find((c) => c[0] === 'owner-reset')).toEqual(['owner-reset'])
  })

  it('names the disconnect path, the Gmail page, and no command that does not accept a button instance', async () => {
    await bootstrapped()
    const s = installerWorld({ AUTH_PROVIDER: 'better-auth', PUBLIC_BASE_URL: `https://${HOST}` }, { owners: true })
    await runButtonInstall(['--config', clone(), '--dry-run'], s.w.deps)
    const refusal = s.w.err.join('\n')
    expect(refusal).toContain(`Workers & Pages > ${WORKER} > Settings > Builds > Disconnect`)
    expect(refusal).toContain(`https://${HOST}/app/accounts`)
    expect(refusal).toMatch(/only installs/)
    expect(refusal).not.toMatch(/vibase-server (setup|status|redeploy|change-host|init|link)/)
    expect(refusal).not.toContain('--settings')
    expect(refusal).not.toContain('--secrets-file')
  })

  it('rule 2 names the live version and commit, or the differing vars, and nothing but names', async () => {
    await bootstrapped()
    const other = installerWorld({ AUTH_PROVIDER: 'better-auth', PUBLIC_BASE_URL: `https://${HOST}` })
    other.sim.deployed = { version: '9.9.9', commit: 'deadbee' }
    await runButtonInstall(['--config', clone(), '--dry-run'], other.w.deps)
    expect(other.w.err.join('\n')).toMatch(/9\.9\.9[\s\S]*deadbee/)

    const vars = installerWorld({ AUTH_PROVIDER: 'none', PUBLIC_BASE_URL: 'https://secret-looking.example' })
    await runButtonInstall(['--config', clone(), '--dry-run'], vars.w.deps)
    const text = vars.w.err.join('\n')
    expect(text).toContain('AUTH_PROVIDER')
    expect(text).toContain('PUBLIC_BASE_URL')
    expect(text).not.toContain('secret-looking.example')
    expect(text).not.toContain(TOKEN)
  })
})
