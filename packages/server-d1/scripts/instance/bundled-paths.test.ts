// CHN1068 groups 4, 5 and 6 (the upload half): every path that uploads the instance Worker (deploy, upgrade, redeploy, setup, button-install, change-host) attaches the bundle built from the folder's connectors, refuses a bad folder
// before any remote read or change (also under --dry-run), and leaves the instance as it was when Cloudflare refuses the upload. The bundler is the real one over the fixture package's small core; the account is the kits' fake.
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { openWorkerD1, openWorkerPair, type WorkerD1, type WorkerPair } from '../../src/test/kit.js'
import { mkClone, world as buttonWorld } from './button-install-kit.js'
import { runChangeHost } from './change-host.js'
import { runButtonInstall } from './deploy.js'
import { ALL_MIGRATIONS, NONE_ARGS, runSetup, setupWorld, type SetupWorld } from './setup-kit.js'
import {
  addConnector,
  bindingOf,
  captureHealthBody,
  cleanup,
  connectorSource,
  CONTROL_ALL,
  CONTROL_UUID,
  controlSettings,
  instanceKeysListed,
  makeWorld,
  PKG_COMMIT,
  SECRETS_TEXT,
  trackerJson,
  UUID,
  type World,
  type WranglerCall,
} from './test-kit.js'
import { syncCommitted } from './committed-config.js'
import { parseSettings } from './settings.js'
import { runDeployInstalled, runRedeploy, runUpgrade } from './upgrade.js'

const PKG_VERSION = '0.1.0'
const MARK = 'CHN1068-PATH-MARKER'
let HEALTH: Record<string, any>
let d1: WorkerD1
let pair: WorkerPair
beforeAll(async () => {
  HEALTH = await captureHealthBody()
  d1 = await openWorkerD1()
  pair = await openWorkerPair()
}, 120_000)
afterAll(async () => {
  await d1.dispose()
  await pair.dispose()
})
afterEach(async () => {
  cleanup()
  await d1.reset()
  await pair.reset()
})

/** Wrangler's own words when Cloudflare refuses a Worker that throws when it loads (error 10021), as a real account answered `redeploy` on `smoked1`: the cause comes first and hundreds of characters of boilerplate follow it. */
const REFUSAL = `
⛅️ wrangler 4.168.0
───────────────────
Total Upload: 5727.39 KiB / gzip: 1087.64 KiB

\u001b[31m✘ \u001b[41;31m[\u001b[41;97mERROR\u001b[41;31m]\u001b[0m \u001b[1mA request to the Cloudflare API (/accounts/0000/workers/scripts/vb-demo/versions) failed.\u001b[0m

  Uncaught Error: CHN1068 probe failed at load
    at worker.js:5126:9
   [code: 10021]

  To learn more about this error, visit: \u001b[4mhttps://developers.cloudflare.com/workers/observability/errors/#validation-errors-10021\u001b[0m

  
  If you think this is a bug, please open an issue at: \u001b[4mhttps://github.com/cloudflare/workers-sdk/issues/new/choose\u001b[0m


🪵  Logs were written to "/Users/x/Library/Preferences/.wrangler/logs/wrangler-2026-12-17_22-35-47_296.log"
`
const refuseDeploy = (failDeploy?: boolean) =>
  failDeploy
    ? (args: string[]) =>
        args[0] === 'deploy' && !args.includes('--dry-run') && !args.includes('--name')
          ? { status: 1, stdout: '', stderr: REFUSAL }
          : undefined
    : undefined

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** An installed instance one version behind, whose deploy succeeds and then shows the package's build: what `upgrade`, `redeploy` and `deploy` run against. */
function installed(failDeploy = false): World {
  let deployed = false
  return makeWorld({
    bundler: 'real',
    fetch: (url) => {
      const path = new URL(url).pathname
      if (path === '/health') {
        const shown = deployed ? { version: PKG_VERSION, commit: PKG_COMMIT } : { version: '0.0.9', commit: '1111111' }
        const { commit: _c, ...rest } = HEALTH
        return json(200, {
          ...rest,
          commit: shown.commit,
          initialised: true,
          version: shown.version,
          migrations: { ...HEALTH.migrations, status: 'current' },
        })
      }
      if (path === '/openapi.json') return json(404, { error: { code: 'not_found', message: 'not found' } })
      return json(401, { error: { code: 'unauthorized', message: 'unauthorized' } })
    },
    runner: (args) => {
      const listed = instanceKeysListed(args)
      if (listed) return listed
      const sub = args.slice(0, 3).join(' ')
      if (sub.startsWith('d1 execute'))
        return bindingOf(args) === 'CONTROL_DB'
          ? { status: 0, stdout: trackerJson(CONTROL_ALL), stderr: '' }
          : { status: 0, stdout: trackerJson(['0001_a.sql', '0002_b.sql']), stderr: '' }
      if (sub.startsWith('d1 migrations apply')) return { status: 0, stdout: 'applied', stderr: '' }
      if (sub.startsWith('deploy')) {
        if (failDeploy) return { status: 1, stdout: '', stderr: REFUSAL }
        deployed = true
        return { status: 0, stdout: 'deployed', stderr: '' }
      }
      return { status: 1, stdout: '', stderr: `unexpected wrangler call ${args.join(' ')}` }
    },
  })
}

interface Harness {
  name: string
  /** The folder the command runs over (the connectors go here). */
  dir: string
  world: World
  run(extra?: string[]): Promise<number>
  /** What is read of the account or the instance before anything is changed: none may happen when the folder is refused. */
  remote(): { wrangler: WranglerCall[]; fetches: string[] }
}
const harnesses: Record<string, (o?: { failDeploy?: boolean }) => Harness> = {
  upgrade: (o) => {
    const w = installed(o?.failDeploy)
    return {
      name: 'upgrade',
      dir: w.folder,
      world: w,
      run: (x = []) => runUpgrade(x, w.deps),
      remote: () => remoteOf(w),
    }
  },
  redeploy: (o) => {
    const w = installed(o?.failDeploy)
    return {
      name: 'redeploy',
      dir: w.folder,
      world: w,
      run: (x = []) => runRedeploy(x, w.deps),
      remote: () => remoteOf(w),
    }
  },
  deploy: (o) => {
    const w = installed(o?.failDeploy)
    return {
      name: 'deploy',
      dir: w.folder,
      world: w,
      run: (x = []) => runDeployInstalled(x, w.deps, { build: false, keysToWorker: false }),
      remote: () => remoteOf(w),
    }
  },
  setup: (o) => {
    const s = setupWorld({
      d1,
      bundler: 'real',
      terminal: true,
      answers: ['y', 'y', 'y', 'y'],
      intercept: refuseDeploy(o?.failDeploy),
    })
    return {
      name: 'setup',
      dir: s.w.folder,
      world: s.w,
      run: (x = []) => runSetup([...NONE_ARGS, ...x], s.w.deps),
      remote: () => remoteOf(s.w),
    }
  },
  'button-install': (o) => {
    // The Worker the install just made answers `/auth/claim` and `/health` (as the installer's own suites model it).
    const s: SetupWorld = buttonWorld(pair, {
      bundler: 'real',
      intercept: refuseDeploy(o?.failDeploy),
      interceptFetch: (url) => {
        if (url.endsWith('/auth/claim')) return json(200, { claimable: true })
        if (url.endsWith('/health') && s.sim.deployed !== null)
          return json(200, {
            status: 'ok',
            version: s.sim.deployed.version,
            commit: s.sim.deployed.commit ?? PKG_COMMIT,
            migrations: { status: 'current' },
          })
        return undefined
      },
    })
    const clone = mkClone()
    return {
      name: 'button-install',
      dir: clone.dir,
      world: s.w,
      run: (x = []) => runButtonInstall(['--config', clone.config, ...x], s.w.deps),
      remote: () => remoteOf(s.w),
    }
  },
  'change-host': (o) => {
    const s: SetupWorld = setupWorld({
      d1: {} as never,
      bundler: 'real',
      intercept: refuseDeploy(o?.failDeploy),
      secretsText: SECRETS_TEXT,
      settings: controlSettings({
        vars: { AUTH_PROVIDER: 'better-auth', PUBLIC_BASE_URL: 'https://api.demo.invalid', CORS_ALLOWED_ORIGINS: '' },
      }),
      sim: {
        d1s: [
          { uuid: UUID, name: 'vault-demo' },
          { uuid: CONTROL_UUID, name: 'ctl-recorded-name' },
        ],
        r2s: ['vault-demo-bodies'],
        applied: [...ALL_MIGRATIONS],
        controlApplied: [...CONTROL_ALL],
        apiSecrets: ['AUTH_SECRET', 'GOOGLE_CLIENT_SECRET', 'OAUTH_STATE_SECRET', 'CREDENTIALS_KEY'],
      },
      interceptFetch: (url) =>
        url.endsWith('/health') && s.sim.deployed !== null
          ? json(200, {
              status: 'ok',
              version: s.sim.deployed.version,
              commit: s.sim.deployed.commit,
              initialised: true,
              migrations: { status: 'current' },
              schema: null,
            })
          : undefined,
    })
    const m = JSON.parse(readFileSync(`${s.w.pkg.dir}/release.json`, 'utf8')) as { version: string; commit: string }
    s.sim.deployed = { version: m.version, commit: m.commit }
    return {
      name: 'change-host',
      dir: s.w.folder,
      world: s.w,
      run: (x = []) => runChangeHost(['--api-host', 'api2.demo.invalid', ...x], s.w.deps),
      remote: () => remoteOf(s.w),
    }
  },
}
const remoteOf = (w: World) => ({ wrangler: w.wrangler, fetches: w.fetchUrls })
const NAMES = Object.keys(harnesses)

const deployCall = (w: World): WranglerCall | undefined =>
  w.wrangler.filter((c) => c.args[0] === 'deploy' && !c.args.includes('--dry-run') && !c.args.includes('--name')).at(-1)
const goodConnector = connectorSource('probe', `globalThis.__chn1068 = '${MARK}'`)

describe('CHN1068 group 4: every upload path attaches the bundle built from the folder’s connectors', () => {
  it.each(NAMES)(
    '%s: the staged main is the composed bundle holding the folder’s connector, stamped with its digest',
    async (name) => {
      const h = harnesses[name]!()
      addConnector(h.dir, PKG_VERSION, 'probe', goodConnector)
      const code = await h.run()
      expect(code, h.world.all()).toBe(0)
      const call = deployCall(h.world)!
      expect(call, h.world.all()).toBeDefined()
      const main = call.staged!.main!
      const core = readFileSync(join(h.world.pkg.dir, 'worker', 'core.js'), 'utf8')
      expect(main).not.toBe(core)
      expect(main).toContain(MARK)
      expect(main).toContain('createInstanceWorker')
      expect(call.args.some((a) => /^BUNDLE:[0-9a-f]{16}$/.test(a))).toBe(true)
      // The Text module still rides beside it.
      expect(call.staged!.files).toEqual(expect.arrayContaining(['worker.js', 'vibase.schema.json']))
    },
    120_000,
  )

  it.each(['no folder', 'an empty folder'])(
    '%s: the empty list is bundled (core alone), nothing is refused',
    async (label) => {
      const h = harnesses.upgrade!()
      if (label === 'an empty folder') mkdirSync(join(h.dir, 'connectors'))
      expect(await h.run(), h.world.all()).toBe(0)
      const main = deployCall(h.world)!.staged!.main!
      expect(main).toContain('createInstanceWorker')
      expect(main).not.toContain(MARK)
    },
    60_000,
  )
})

describe('CHN1068 group 5: a bad folder is refused before any remote read or change', () => {
  const BAD = {
    'a declaration the reader refuses (a connector with no capability)': (dir: string) => {
      addConnector(dir, PKG_VERSION, 'Bad', 'export default { not: "a connector" }\n')
      return /connectors\/Bad\.ts/
    },
    'a connector with no kit installed at the server’s version': (dir: string) => {
      addConnector(dir, '9.9.9', 'probe', goodConnector)
      return /@vibase\/connector 9\.9\.9 is installed in this folder but this vibase-server is 0\.1\.0/
    },
  } as const
  for (const [label, make] of Object.entries(BAD))
    describe(label, () => {
      for (const dry of [false, true])
        it.each(NAMES)(
          `%s${dry ? ' --dry-run' : ''}: exit 2 naming the problem; no wrangler call but the local bundling, no fetch, no question`,
          async (name) => {
            const h = harnesses[name]!()
            const wants = make(h.dir)
            const code = await h.run(dry ? ['--dry-run'] : [])
            expect(code, h.world.all()).toBe(2)
            expect(h.world.err.join('\n')).toMatch(wants)
            const r = h.remote()
            expect(r.wrangler).toEqual([])
            expect(r.fetches).toEqual([])
            expect(h.world.asked).toEqual([])
            expect(readdirSync(h.world.tmpRoot)).toEqual([])
          },
          120_000,
        )
    })
})

describe('CHN1068 group 6: Cloudflare refuses the upload of a connector that fails at load', () => {
  const THROWS = `if (globalThis.navigator?.userAgent === 'Cloudflare-Workers') throw new Error('CHN1068 probe failed at load')`
  it.each(NAMES)(
    '%s: exit 3 naming Cloudflare’s error (the cause, not a stderr tail), no success line, the committed wrangler.jsonc and the settings not advanced',
    async (name) => {
      const h = harnesses[name]!({ failDeploy: true })
      const settingsPath = join(h.dir, 'vibase.json')
      const hasRecord = existsSync(settingsPath)
      const settingsBefore = hasRecord ? readFileSync(settingsPath, 'utf8') : null
      // A committed wrangler.jsonc an earlier deploy wrote (stale: other crons), which a successful deploy would regenerate. A clone's own is its manifest.
      if (hasRecord)
        syncCommitted(
          h.dir,
          h.world.pkg.dir,
          { ...parseSettings(settingsBefore!, settingsPath), crons: ['*/9 * * * *'] },
          {},
        )
      const committedPath = join(h.dir, 'wrangler.jsonc')
      const committedBefore = existsSync(committedPath) ? readFileSync(committedPath, 'utf8') : null
      if (hasRecord) expect(committedBefore).not.toBeNull()
      addConnector(h.dir, PKG_VERSION, 'probe', connectorSource('probe', THROWS))
      const code = await h.run()
      expect(code, h.world.all()).toBe(3)
      const said = h.world.all()
      // The cause lies before the last 400 characters of the refusal: it must be picked out, not tailed.
      expect(REFUSAL.indexOf('Uncaught')).toBeLessThan(REFUSAL.length - 400)
      expect(said).toContain('Uncaught Error: CHN1068 probe failed at load')
      expect(said).toContain('[code: 10021]')
      expect(said).not.toContain('\u001b[')
      expect(h.world.out.join('\n')).not.toMatch(
        /^deploy: .* uploaded$|^(redeployed|upgraded|deployed) demo|Vibase is installed|^create .* deployed /m,
      )
      if (settingsBefore !== null) expect(readFileSync(settingsPath, 'utf8')).toBe(settingsBefore)
      expect(existsSync(committedPath) ? readFileSync(committedPath, 'utf8') : null).toBe(committedBefore)
    },
    120_000,
  )
})
