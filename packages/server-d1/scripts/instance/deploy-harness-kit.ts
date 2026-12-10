// The deploying commands' harnesses (moved from `committed-config.test.ts` for [[OPS960]]'s suites): upgrade and redeploy on a behind instance of the staged package, and change-host on a recorded Better Auth instance. Each
// takes the Cloudflare answers to the Worker's settings read (`settingsAnswer`, `deployedConfig`), so a suite can make the live Worker drift.
import { readFileSync } from 'node:fs'
import { runChangeHost } from './change-host.js'
import { runRedeploy, runUpgrade } from './upgrade.js'
import { ALL_MIGRATIONS, API_HOST, setupWorld, type SetupWorld } from './setup-kit.js'
import { healthOfModule } from './schema-file-kit.js'
import {
  CONTROL_ALL,
  CONTROL_UUID,
  SECRETS_TEXT,
  UUID,
  bindingOf,
  controlSettings,
  instanceKeysListed,
  makeWorld,
  trackerJson,
  type World,
  type WorldOptions,
} from './test-kit.js'

export const PKG_VERSION = '0.1.0'
export const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

export interface Harness {
  /** The command's world: its folder, package, fetch calls and wrangler calls. */
  w: World
  folder: string
  /** Files the world's folder holds before the run. */
  run(): Promise<number>
  /** The wrangler `deploy` call's generated config, `null` when none ran. */
  deployed(): Record<string, any> | null
  /** What reached the network or a child process. */
  touched(): number
  out(): string
  err(): string
  /** The next deploy fails. */
  failDeploy(): void
  /** The deploy succeeds but `/health` never shows the new version. */
  failVerify?(): void
}

/** upgrade and redeploy: a behind instance on the staged package. */
export function upgradeHarness(
  HEALTH: Record<string, any>,
  mode: 'upgrade' | 'redeploy',
  argv: string[] = [],
  extra: WorldOptions = {},
): Harness {
  let deployed = false
  let failing = false
  let stuck = false
  let applied = ['0001_a.sql']
  const w: World = makeWorld({
    ...extra,
    fetch: (url) => {
      const path = new URL(url).pathname
      if (path === '/health')
        return json(200, {
          ...HEALTH,
          initialised: true,
          version: deployed && !stuck ? PKG_VERSION : '0.0.9',
          migrations: { ...HEALTH.migrations, status: applied.length >= 2 ? 'current' : 'behind' },
        })
      if (path === '/openapi.json') return json(404, { error: { code: 'not_found', message: 'not found' } })
      return json(401, { error: { code: 'unauthorized', message: 'unauthorized' } })
    },
    runner: (args) => {
      const listed = instanceKeysListed(args)
      if (listed) return listed
      const sub = args.slice(0, 3).join(' ')
      if (bindingOf(args) === 'CONTROL_DB')
        return sub.startsWith('d1 execute')
          ? { status: 0, stdout: trackerJson(CONTROL_ALL), stderr: '' }
          : { status: 0, stdout: 'applied', stderr: '' }
      if (sub.startsWith('d1 execute')) return { status: 0, stdout: trackerJson(applied), stderr: '' }
      if (sub.startsWith('d1 migrations apply')) {
        applied = [...ALL_MIGRATIONS]
        return { status: 0, stdout: 'applied', stderr: '' }
      }
      if (sub.startsWith('deploy')) {
        if (failing) return { status: 1, stdout: '', stderr: 'deploy blew up' }
        deployed = true
        return { status: 0, stdout: 'deployed', stderr: '' }
      }
      return { status: 1, stdout: '', stderr: `unexpected wrangler call ${args.join(' ')}` }
    },
  })
  const start = mode === 'upgrade' ? runUpgrade : runRedeploy
  return {
    w,
    folder: w.folder,
    run: () => start([...argv, '--yes'], w.deps),
    deployed: () => {
      const c = w.wrangler.find((x) => x.args[0] === 'deploy')
      return c?.configText ? (JSON.parse(c.configText) as Record<string, any>) : null
    },
    touched: () => w.fetchCalls.length + w.wrangler.length,
    out: () => w.out.join('\n'),
    err: () => w.err.join('\n'),
    failDeploy: () => void (failing = true),
    failVerify: () => void (stuck = true),
  }
}

/** change-host: a recorded Better Auth instance moved to a second custom host. */
export function changeHostHarness(argv: string[] = [], deployedConfig?: Record<string, unknown>): Harness {
  const OLD = API_HOST
  const NEW = 'api2.demo.invalid'
  let s: SetupWorld
  const vars = (base: string) => ({
    AUTH_PROVIDER: 'better-auth',
    PUBLIC_BASE_URL: base,
    CORS_ALLOWED_ORIGINS: 'https://app.demo.invalid',
  })
  s = setupWorld({
    d1: {} as never,
    secretsText: SECRETS_TEXT,
    settings: controlSettings({ vars: vars(`https://${OLD}`) }),
    interceptFetch: (url) => {
      if (!url.endsWith('/health') || s.sim.deployed === null) return undefined
      const deploy =
        s.sim.failDeploy || s.sim.deployNoop ? undefined : s.w.wrangler.filter((c) => c.args[0] === 'deploy').at(-1)
      return json(200, {
        status: 'ok',
        version: s.sim.deployed.version,
        commit: s.sim.deployed.commit,
        initialised: true,
        migrations: { status: 'current' },
        schema: deploy ? healthOfModule(deploy.staged!.module) : null,
      })
    },
    sim: {
      d1s: [
        { uuid: UUID, name: 'vault-demo' },
        { uuid: CONTROL_UUID, name: 'ctl-recorded-name' },
      ],
      r2s: ['vault-demo-bodies'],
      applied: [...ALL_MIGRATIONS],
      controlApplied: [...CONTROL_ALL],
      apiSecrets: ['AUTH_SECRET', 'GOOGLE_CLIENT_SECRET', 'OAUTH_STATE_SECRET', 'CREDENTIALS_KEY'],
      ...(deployedConfig === undefined ? {} : { deployedConfig }),
    },
  })
  const m = JSON.parse(readFileSync(`${s.w.pkg.dir}/release.json`, 'utf8')) as { version: string; commit: string }
  s.sim.deployed = { version: m.version, commit: m.commit }
  return {
    w: s.w,
    folder: s.w.folder,
    run: () => runChangeHost(['--api-host', NEW, '--yes', ...argv], s.w.deps),
    deployed: () => {
      const c = s.w.wrangler.find((x) => x.args[0] === 'deploy')
      return c?.configText ? (JSON.parse(c.configText) as Record<string, any>) : null
    },
    touched: () => s.w.fetchCalls.length + s.w.wrangler.length,
    out: () => s.w.out.join('\n'),
    err: () => s.w.err.join('\n'),
    failDeploy: () => void (s.sim.failDeploy = true),
  }
}
