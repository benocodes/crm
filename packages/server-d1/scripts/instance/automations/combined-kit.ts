// Test support for [[DX1016]]'s groups 4 to 8: `upgrade` and `redeploy` over one world that is both an instance (its migrations, Worker deploy, `/health` and instance keys, simulated here) and an automations account (the fakes of `test-kit.ts`).
// One ordered `trace` records what each side did, so a test can say that the automations came after verify and smoke.
import type { WorldOptions } from '../test-kit.js'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { EMPTY_SCHEMA_FILE, loadSchemaFile, sha256Hex } from '../schema-file.js'
import { instanceKeysListed, bindingOf, captureHealthBody, CONTROL_ALL, PKG_COMMIT, trackerJson } from '../test-kit.js'
import { runRedeploy, runUpgrade } from '../upgrade.js'
import { API_ORIGIN, describeCall, isWrite, makeAutomations, SHARED, type AutomationWorld } from './test-kit.js'
import { packageEventTypesOf } from './wire.js'
import type { AutomationDeclaration } from './ports.js'

export const PKG_VERSION = '0.1.0'
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

export interface Combined extends AutomationWorld {
  /** Everything that happened, in order: `migrate`, `server-deploy`, `keys-put`, `health`, `smoke`, and `auto <write>` for each automation write. */
  trace: string[]
  /** `true`: the instance runs the package's build and has every migration. */
  server: { current: boolean; deployed: boolean; applied: string[]; schemaDigest: string | null }
  upgrade(...argv: string[]): Promise<number>
  redeploy(...argv: string[]): Promise<number>
}

let HEALTH: Record<string, any> | undefined

export async function makeCombined(
  declarations: AutomationDeclaration[],
  o: {
    /** The instance already runs the package's build (the default is behind it by a version and a migration). */
    current?: boolean
    /** The instance lacks its instance keys (the plan lists them as due). */
    keysDue?: boolean
    terminal?: boolean
    /** [[DX1016]]: the world's own options (the folder's schema file, the settings record). */
    world?: Pick<WorldOptions, 'folderSchema' | 'settings'>
    answers?: string[]
    /** [[AGT1045]]: the instance's real databases (the keys are then the real ones), and what applying the migrations does to them (a database from before 0011 gains `agents.reserved` there). */
    databases?: Parameters<typeof makeAutomations>[1] extends infer T
      ? T extends { databases?: infer D }
        ? D
        : never
      : never
    onMigrate?: () => Promise<void> | void
    fake?: Parameters<typeof makeAutomations>[1] extends infer T ? (T extends { fake?: infer F } ? F : never) : never
  } = {},
): Promise<Combined> {
  HEALTH ??= await captureHealthBody()
  const trace: string[] = []
  const server = {
    current: o.current === true,
    deployed: false,
    applied: [] as string[],
    schemaDigest: null as string | null,
  }
  let w: AutomationWorld
  const runner = (args: string[], _env: Record<string, string>, _input?: string) => {
    if (instanceKeysListed(args) && !o.keysDue) return instanceKeysListed(args)!
    if (args[0] === 'secret' && args[1] === 'list') return { status: 0, stdout: '[]', stderr: '' }
    if (args[0] === 'secret' && args[1] === 'bulk') {
      trace.push('keys-put')
      return { status: 0, stdout: 'ok', stderr: '' }
    }
    if (bindingOf(args) === 'CONTROL_DB')
      return args[1] === 'execute'
        ? { status: 0, stdout: trackerJson(CONTROL_ALL), stderr: '' }
        : { status: 0, stdout: 'applied', stderr: '' }
    // A read of the live custom schema ([[CORE1042]]: apply refuses an undeclared live table, so its rows must not be tracker names) finds an empty database.
    if (
      args[0] === 'd1' &&
      args[1] === 'execute' &&
      /sqlite_master|pragma_table_info/.test(args[args.indexOf('--command') + 1] ?? '')
    )
      return { status: 0, stdout: JSON.stringify([{ results: [], success: true, meta: {} }]), stderr: '' }
    if (args[0] === 'd1' && args[1] === 'execute') return { status: 0, stdout: trackerJson(server.applied), stderr: '' }
    if (args[0] === 'd1' && args[1] === 'migrations') {
      trace.push('migrate')
      server.applied = [...w.world.pkg.migrations]
      w.fake.noReservedColumn = false
      w.proxy.pending = Promise.resolve(o.onMigrate?.())
      return { status: 0, stdout: 'applied', stderr: '' }
    }
    if (args[0] === 'deploy') {
      trace.push('server-deploy')
      server.deployed = true
      // The Worker reports the digest of the schema module the deploy attached (none for the empty default).
      const module = join(dirname(args[args.indexOf('-c') + 1]!), 'vibase.schema.json')
      server.schemaDigest =
        existsSync(module) && readFileSync(module, 'utf8') !== EMPTY_SCHEMA_FILE
          ? sha256Hex(readFileSync(module))
          : null
      w.fake.noAutomationColumn = false
      // What the deployed Worker publishes: the real registry over the attached module, or the fake's list.
      w.fake.catalog = w.fake.realPackageEvents
        ? packageEventTypesOf(server.schemaDigest === null ? null : loadSchemaFile(module))
        : [...w.fake.packageCatalog]
      return { status: 0, stdout: 'deployed', stderr: '' }
    }
    return { status: 1, stdout: '', stderr: `unexpected wrangler call ${args.join(' ')}` }
  }
  w = makeAutomations(declarations, {
    ...(o.world ?? {}),
    ...(o.terminal === undefined ? {} : { terminal: o.terminal }),
    ...(o.answers === undefined ? {} : { answers: o.answers }),
    ...(o.fake === undefined ? {} : { fake: o.fake }),
    ...(o.databases === undefined ? {} : { databases: o.databases }),
    serverRunner: runner,
    fallbackFetch: (url) => {
      const path = new URL(url).pathname
      if (path === '/health') {
        trace.push('health')
        const now = server.current || server.deployed
        return json(200, {
          ...HEALTH,
          initialised: true,
          schema: server.schemaDigest === null ? null : { digest: server.schemaDigest },
          version: now ? PKG_VERSION : '0.0.9',
          commit: now ? PKG_COMMIT : '1111111',
          migrations: {
            ...HEALTH!.migrations,
            status: server.applied.length === w.world.pkg.migrations.length ? 'current' : 'behind',
          },
        })
      }
      if (path === '/api/v1/tasks') trace.push('smoke')
      if (path === '/openapi.json') return json(404, { error: { code: 'not_found', message: 'not found' } })
      return json(401, { error: { code: 'unauthorized', message: 'unauthorized' } })
    },
  })
  // [[DX1052]] 1052.5: an instance already on this release with no automation file runs the empty automations Worker.
  if (o.current && w.declarations.length === 0)
    w.fake.workers.set(SHARED, {
      secrets: new Map(),
      vars: { VIBASE_URL: API_ORIGIN, VIBASE_AUTOMATION_DIGEST: w.digest() },
    })
  server.applied = o.current ? [...w.world.pkg.migrations] : w.world.pkg.migrations.slice(0, -1)
  // The automation calls join the trace as they are made.
  const vibase = w.deps.runVibase
  const wrangler = w.deps.runWrangler
  w.deps.runVibase = (args, opts) => {
    const r = vibase(args, opts)
    const call = w.calls.at(-1)
    if (call && isWrite(call)) trace.push(`auto ${describeCall(call)}`)
    return r
  }
  w.deps.runWrangler = (args, opts) => {
    const r = wrangler(args, opts)
    const call = w.calls.at(-1)
    if (call?.args === args && isWrite(call)) trace.push(`auto ${describeCall(call)}`)
    return r
  }
  return Object.assign(w, {
    trace,
    server,
    upgrade: (...argv: string[]) => runUpgrade(argv, w.deps),
    redeploy: (...argv: string[]) => runRedeploy(argv, w.deps),
  })
}
