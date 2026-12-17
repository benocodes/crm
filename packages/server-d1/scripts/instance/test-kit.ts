// Test support for the instance commands: a real staged release package on disk, settings and secrets files with real modes, a fake fetch and a
// fake wrangler runner that record every call. Nothing here reaches a network or a Cloudflare account.
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { parse as parseJsonc } from 'jsonc-parser'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { sources } from '../../../release/src/fixtures.js'
import { stageServer } from '../../../release/src/stage.js'
import { composeD1Worker, openWorkerD1 } from '../../src/test/kit.js'
import type { AutomationDeps } from './automations/ports.js'
import { realDeps } from './main.js'
import type { InstanceDeps, OpenD1Options, RunResult } from './types.js'

export const UUID = '0f5a1c2e-3b4d-4e6f-8a9b-1c2d3e4f5a6b'
export const CONTROL_UUID = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
/** A recorded control database whose name is not what any env derivation would give (the tooling reads it, never computes it, OPS275 D16). */
export const CONTROL_D1 = { name: 'ctl-recorded-name', id: CONTROL_UUID }
/** The control migrations of the staged package (`release/src/fixtures.ts`). */
export const CONTROL_ALL = ['0001_c.sql', '0002_d.sql']
export const TOKEN = 'e2e-token-SECRET-0000'
export const ACCOUNT = 'e2e-acct-0000'
export const WRANGLER_BASE = readFileSync(new URL('../../wrangler.jsonc', import.meta.url), 'utf8')

/** [[OPS960]]: the recorded settings answer of a Worker (smoked1, probed read-only); `workerSettingsAnswer` builds from it. */
const RECORDED_SETTINGS = JSON.parse(
  readFileSync(new URL('./test/worker-settings-smoked1.json', import.meta.url), 'utf8'),
) as { result: Record<string, any> }

/**
 * [[OPS960]] D8: the Cloudflare answer to a Worker settings read for a Worker with NO drift: the recorded shape with the API's own defaults, carrying what a deploy of this record and package sets (the base config's
 * compatibility settings, Workers Logs on) and `vars` as plain-text bindings. `over` changes the configuration fields (a dashboard edit); `null` as a field value deletes it.
 */
export function noDriftFields(): Record<string, unknown> {
  const base = parseJsonc(WRANGLER_BASE) as Record<string, any>
  const { bindings: _b, ...recorded } = RECORDED_SETTINGS.result
  return { ...recorded, compatibility_date: base.compatibility_date, compatibility_flags: base.compatibility_flags }
}

export function workerSettingsAnswer(
  vars: Record<string, string> = {},
  over: Record<string, unknown> = {},
  stamp: { version?: string; commit?: string | null } = {},
): Response {
  const bindings = [
    ...(stamp.version === undefined ? [] : [{ type: 'plain_text', name: 'VERSION', text: stamp.version }]),
    ...(stamp.commit ? [{ type: 'plain_text', name: 'COMMIT', text: stamp.commit }] : []),
    ...Object.entries(vars).map(([name, text]) => ({ type: 'plain_text', name, text })),
  ]
  const result: Record<string, unknown> = {
    ...noDriftFields(),
    ...over,
    bindings,
  }
  return new Response(JSON.stringify({ success: true, errors: [], result }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}
const SETTINGS_PATH = /\/workers\/scripts\/[^/]+\/settings$/
/** [[DX1052]] 1052.5: every run reconciles the one automations Worker; a generic world has no automation file, so its Worker is the empty build, already uploaded with this digest. */
export const QUIET_DIGEST = 'quiet-empty-build'
const AUTOMATIONS_SETTINGS_PATH = /\/workers\/scripts\/vb-automations-[^/]+\/settings$/

const dirs: string[] = []
export const cleanup = () => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true })
}
export const mkTmp = (prefix = 'ops231-') => {
  const d = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(d)
  return d
}

/**
 * [[DX961]]: the program's two runtime dependencies are not bundled (the published package lists them), so a bundle built outside the repo finds them in a `node_modules` beside it:
 * links to the packages this workspace resolves (their own dependencies resolve from the real paths).
 */
export function linkRuntimeDependencies(dir: string): void {
  const req = createRequire(new URL('../../package.json', import.meta.url))
  for (const name of ['cross-spawn', 'validate-npm-package-name']) {
    let at = dirname(req.resolve(name))
    while (basename(at) !== name) at = dirname(at)
    mkdirSync(join(dir, 'node_modules'), { recursive: true })
    symlinkSync(at, join(dir, 'node_modules', name))
  }
}

/** The commit of the staged package (`release/src/fixtures.ts`); the captured health body reports it, so "same version" tests mean the same build ([[OPS487]] D4). */
export const PKG_COMMIT = 'abc1234'
/** The `/health` body as `compose.ts` returns it, captured from the real Worker on a migrated test database, with `commit` set to the staged package's. */
export async function captureHealthBody(): Promise<Record<string, any>> {
  const w = await openWorkerD1()
  try {
    const res = await composeD1Worker({ DB: w.d1, AUTH_PROVIDER: '' }).fetch(new Request('https://w.test/health'))
    return { ...((await res.json()) as Record<string, any>), commit: PKG_COMMIT }
  } finally {
    await w.dispose()
  }
}

/** `wrangler d1 execute --json` output of `select name from d1_migrations`, in the recorded shape. */
export const trackerJson = (names: string[]): string =>
  JSON.stringify([{ results: names.map((name) => ({ name })), success: true, meta: { duration: 0 } }])
/** The recorded error output of a database with no tracker table (`scripts/fixtures/d1-execute-missing-table.json` shape, the remote wording). */
export const NO_TRACKER_JSON =
  '{"error":{"text":"A request to the Cloudflare API (/accounts/a/d1/database/b/query) failed.","notes":[{"text":"no such table: d1_migrations: SQLITE_ERROR [code: 7500]"}],"code":7500}}'

export interface PackageFixture {
  dir: string
  migrations: string[]
}
/** The release layout as `stageServer` writes it: a real package directory with the real base config of `wrangler.jsonc`. */
export function stagedPackage(): PackageFixture {
  const s = sources()
  dirs.push(s.root)
  const dir = mkTmp('ops231-pkg-')
  stageServer({ ...s, baseConfigText: WRANGLER_BASE, outDir: dir })
  return { dir, migrations: s.migrations.map((m) => m.name) }
}

/** The first line every instance command prints (OPS240 P1, D13): the program, its version and commit. */
export function packageLine(dir: string): string {
  const r = JSON.parse(readFileSync(join(dir, 'release.json'), 'utf8')) as { version: string; commit: string }
  return `package: vibase-server/${r.version} (${r.commit})`
}

/** Valid settings WITHOUT `control_d1`: what `setup` still loads, and what every other command refuses ([[CORE326]] P5). */
export const noControlSettings = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  env: 'demo',
  worker: 'vault-demo',
  api_host: 'api.demo.invalid',
  d1: { name: 'vault-demo', id: UUID },
  r2_bucket: 'vault-demo-bodies',
  workflow: { name: 'vault-demo-mail-sync' },
  // [[CORE931]] P2: the record as a release with the JOBS Workflow writes it; a record from before it is `withoutJobs`.
  jobs_workflow: { name: 'vault-demo-jobs' },
  vars: { AUTH_PROVIDER: '' },
  ...over,
})

/** Valid settings: the control database is required in every auth mode ([[CORE326]] P5), so the default records one. */
export const validSettings = (over: Record<string, unknown> = {}): Record<string, unknown> =>
  noControlSettings({ control_d1: CONTROL_D1, ...over })

export const controlSettings = validSettings
/** The binding a fake wrangler call addresses: `d1 execute <B>` or `d1 migrations apply <B>`; null for any other call. */
export const bindingOf = (args: string[]): string | null =>
  args[0] === 'd1' && args[1] === 'execute'
    ? args[2]!
    : args[0] === 'd1' && args[1] === 'migrations' && args[2] === 'apply'
      ? args[3]!
      : null

/** `secret list` of a Worker that already has both instance keys ([[CHN750]]), so a suite of the upgrade/redeploy runner has no key step; `null` for any other call. The key step's own matrix is `upgrade-instance-keys.test.ts`'s. */
export const instanceKeysListed = (args: string[]): RunResult | null =>
  args[0] === 'secret' && args[1] === 'list'
    ? {
        status: 0,
        stdout: JSON.stringify(
          ['CREDENTIALS_KEY', 'OAUTH_STATE_SECRET'].map((name) => ({ name, type: 'secret_text' })),
        ),
        stderr: '',
      }
    : null

/**
 * A runner written for the CRM database alone (the shape most status, gate and upgrade tests were written in, before the control plane was required, [[CORE326]] P5): calls on `CONTROL_DB` get a
 * current control tracker (a read) or a success (an apply); every other call goes to `crm`. The control database's own matrix is `control.test.ts`'s.
 */
export const crmOnly =
  (crm: (args: string[], env: Record<string, string>, input?: string) => RunResult) =>
  (args: string[], env: Record<string, string>, input?: string): RunResult =>
    bindingOf(args) === 'CONTROL_DB'
      ? args[0] === 'd1' && args[1] === 'execute'
        ? { status: 0, stdout: trackerJson(CONTROL_ALL), stderr: '' }
        : { status: 0, stdout: 'applied', stderr: '' }
      : crm(args, env, input)
/** The calls that reached the CRM database or the Worker (everything but `CONTROL_DB`'s). */
export const crmCallsOf = (calls: WranglerCall[]): WranglerCall[] =>
  calls.filter((c) => bindingOf(c.args) !== 'CONTROL_DB' && c.args[3] !== 'CONTROL_DB')

export interface WranglerCall {
  args: string[]
  env: Record<string, string>
  cwd: string
  /** Stdin (`secret bulk`). */
  input?: string
  /** The generated config as it was on disk during the call. */
  configText: string | null
  configPath: string | null
  /** [[CORE543]] D27: what the generated config's directory held during the call: the file names, and the schema module's text. */
  /** [[CHN1068]] D6: `main` is the text of the Worker module staged beside them (`worker.js`): what an upload attaches. */
  staged: { files: string[]; module: string | null; main: string | null } | null
}
export interface World {
  deps: InstanceDeps
  /** [[DX956]] D1: the instance folder (a temp directory) every command runs in: `deps.cwd`. `settingsPath` is its `vibase.json`. */
  folder: string
  pkg: PackageFixture
  config: string
  settingsPath: string
  /** The folder's `vibase.schema.json` (it may not exist). */
  schemaPath: string
  secretsPath: string
  tmpRoot: string
  fetchUrls: string[]
  fetchCalls: { url: string; init?: RequestInit }[]
  /** Milliseconds the fake clock advanced (the verify loop's sleeps). */
  clock: { t: number }
  wrangler: WranglerCall[]
  /** Every `spawn` call (the install, the hand-over). */
  spawned: SpawnCall[]
  /** Every `openD1` call. */
  openD1Calls: OpenD1Options[]
  /** Every question asked, with how many lines and calls had happened before it. */
  asked: { prompt: string; out: number; err: number; wrangler: number; fetch: number; openD1: number }[]
  out: string[]
  err: string[]
  all(): string
}
export interface WorldOptions {
  /** [[DX956]] D4: the content (an object, or the text) of the folder's `vibase.schema.json`; absent: no such file. */
  folderSchema?: unknown
  settings?: Record<string, unknown> | null
  secretsMode?: number | null
  secretsText?: string
  processEnv?: Record<string, string | undefined>
  /** The `/health` answer: a Response factory, or an Error to throw. */
  health?: () => Response | Promise<Response>
  /** [[OPS960]]: a Worker settings read is answered by this (default: a no-drift Worker carrying the settings file's vars). */
  settingsAnswer?: (vars: Record<string, string>) => Response
  /** [[DX1052]]: the suite answers the automations Worker's own reads and builds (the automation suites' fake account); the kit's quiet empty one is not used. */
  ownAutomations?: boolean
  /** [[OPS960]]: the suite's own `fetch` answers the Worker settings read too (setup's and link's simulated accounts do). */
  ownSettings?: boolean
  /** Answers every request instead (a router by URL); `health` is ignored when set. */
  fetch?: (url: string, init?: RequestInit) => Response | Promise<Response>
  /** What the fake wrangler answers. */
  runner?: (args: string[], env: Record<string, string>, input?: string) => RunResult
  /** `setup`'s bootstrap D1 (default: any call is a test error). */
  openD1?: InstanceDeps['openD1']
  /** [[OPS493]] P1: stdin is a terminal (default false: no question is asked). */
  terminal?: boolean
  /** The lines the person types, in order; once spent, end of input (`null`). */
  answers?: string[]
  /** [[DX956]] D6: the folder's installed copy of the package (default: this world's own, so the check passes). `null`: not installed; a function sees every `folderPackageDir` call. */
  folderPackage?: string | null | ((folderDir: string) => string | null)
  /** [[CHN1068]]: how the Worker bundle is built (`deploy --dry-run --outdir`, local, never recorded in `wrangler`): `'fake'` (default) writes the generated entry as the bundle; `'real'` runs the package's own wrangler, and the connector reader with it. */
  bundler?: 'fake' | 'real'
  /** [[DX956]] D5, D9: what the fake spawner answers (default: exit 0, and nothing is run); it sees the folder's files at the time of the call. */
  spawn?: (command: string, args: string[], cwd: string) => { status: number | null }
}
export interface SpawnCall {
  command: string
  args: string[]
  cwd: string
}
export const SECRETS_TEXT = `CLOUDFLARE_ACCOUNT_ID=${ACCOUNT}\nCLOUDFLARE_API_TOKEN=${TOKEN}\n`

const SERVER_DIR = fileURLToPath(new URL('../..', import.meta.url))
const KIT_SOURCE = fileURLToPath(new URL('../../../connector/src/index.ts', import.meta.url))

/** The default connector of [[CHN1068]]'s suites: a valid declaration, with `body` run when its module loads. */
export const connectorSource = (
  id: string,
  body = '',
): string => `import { defineConnector, defineProvider } from '@vibase/connector'
${body}
const provider = defineProvider({ id: '${id}-provider' })
export default defineConnector({ id: '${id}', provider, channels: ['email'], capabilities: ['capture'], connect: async () => undefined, inject: async () => undefined })
`

/** [[CHN1068]]: installs the connector kit into `dir/node_modules` at `version` (a re-export of the repo's source, so the real reader bundles it) and writes `connectors/<id>.ts`. */
export function addConnector(dir: string, version: string, id = 'probe', text = connectorSource(id)): void {
  const kit = join(dir, 'node_modules', '@vibase', 'connector')
  mkdirSync(kit, { recursive: true })
  writeFileSync(
    join(kit, 'package.json'),
    JSON.stringify({ name: '@vibase/connector', version, type: 'module', main: 'index.ts' }),
  )
  writeFileSync(join(kit, 'index.ts'), `export * from ${JSON.stringify(KIT_SOURCE)}\n`)
  mkdirSync(join(dir, 'connectors'), { recursive: true })
  writeFileSync(join(dir, 'connectors', `${id}.ts`), text)
}
const realRunner = () => realDeps({ stdout: () => {}, stderr: () => {}, env: process.env }, SERVER_DIR).runWrangler

/** The fake bundler of [[CHN1068]]: the bundle is the generated entry beside the schema import, so a test can read which connectors it composes. */
function bundleCall(o: WorldOptions, args: string[], opts: { cwd: string; env: Record<string, string> }): RunResult {
  if (o.bundler === 'real') return realRunner()(args, opts)
  const out = args[args.indexOf('--outdir') + 1]!
  mkdirSync(out, { recursive: true })
  writeFileSync(
    join(out, 'index.js'),
    `// fake bundle\nimport schemaFile from "./vibase.schema.json";\n${readFileSync(join(opts.cwd, 'index.ts'), 'utf8')}`,
  )
  return { status: 0, stdout: 'bundled\n', stderr: '' }
}

export function makeWorld(o: WorldOptions = {}): World {
  const pkg = stagedPackage()
  const home = mkTmp('ops231-home-')
  const config = join(home, 'config')
  const dir = join(config, 'vibase', 'instances')
  mkdirSync(dir, { recursive: true })
  // [[DX956]]: the instance is the folder's `vibase.json`; the machine's `instances/` holds the secrets file alone.
  const folder = mkTmp('dx956-folder-')
  const settingsPath = join(folder, 'vibase.json')
  const secretsPath = join(dir, 'demo.env')
  if (o.settings !== null) writeFileSync(settingsPath, JSON.stringify(o.settings ?? controlSettings()))
  if (o.folderSchema !== undefined)
    writeFileSync(
      join(folder, 'vibase.schema.json'),
      typeof o.folderSchema === 'string' ? o.folderSchema : `${JSON.stringify(o.folderSchema, null, 2)}\n`,
    )
  if (o.secretsMode !== null) {
    writeFileSync(secretsPath, o.secretsText ?? SECRETS_TEXT)
    chmodSync(secretsPath, o.secretsMode ?? 0o600)
  }
  const tmpRoot = mkTmp('ops231-tmproot-')
  const out: string[] = []
  const err: string[] = []
  const fetchUrls: string[] = []
  const fetchCalls: { url: string; init?: RequestInit }[] = []
  const clock = { t: 0 }
  const wrangler: WranglerCall[] = []
  const spawned: SpawnCall[] = []
  const openD1Calls: OpenD1Options[] = []
  const asked: { prompt: string; out: number; err: number; wrangler: number; fetch: number; openD1: number }[] = []
  const answers = [...(o.answers ?? [])]
  const never = (what: string) => () => {
    throw new Error(`the generic world has no ${what}: use makeAutomations`)
  }
  const deps: InstanceDeps & Pick<AutomationDeps, keyof Omit<AutomationDeps, keyof InstanceDeps>> = {
    // [[DX1052]]: the automation ports of a world with no automation file: nothing to read, an empty build that the account already runs.
    runVibase: never('vibase') as AutomationDeps['runVibase'],
    openDeployKeys: () => ({
      hasReserved: never('deploy keys') as never,
      mint: never('deploy keys') as never,
      revoke: never('deploy keys') as never,
    }),
    gitHead: () => null,
    declarations: async () => ({ declarations: [], files: [] }),
    buildShared: async () => ({ configPath: join(tmpRoot, 'quiet-upload.jsonc'), digest: QUIET_DIGEST, digests: {} }),
    fileNames: () => [],
    packageEventTypes: () => [],
    packageDir: pkg.dir,
    cwd: folder,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      fetchUrls.push(String(input))
      fetchCalls.push({ url: String(input), init })
      if (o.ownAutomations !== true && AUTOMATIONS_SETTINGS_PATH.test(new URL(String(input)).pathname))
        return new Response(
          JSON.stringify({
            success: true,
            result: { bindings: [{ type: 'plain_text', name: 'VIBASE_AUTOMATION_DIGEST', text: QUIET_DIGEST }] },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      // [[OPS960]] D8: the kit's Cloudflare answers a Worker settings read with a no-drift Worker unless the suite routes it (`fetch`) or says it answers itself (`ownSettings`).
      if (o.ownSettings !== true && SETTINGS_PATH.test(new URL(String(input)).pathname)) {
        const vars = existsSync(settingsPath) ? (JSON.parse(readFileSync(settingsPath, 'utf8')).vars ?? {}) : {}
        return (o.settingsAnswer ?? workerSettingsAnswer)(vars)
      }
      if (o.fetch) return o.fetch(String(input), init)
      return (o.health ?? (() => new Response('{}', { status: 200 })))()
    }) as typeof fetch,
    runWrangler: (args, opts) => {
      // [[CHN1068]] D6: the local bundling of the instance Worker is not a remote call; every suite's runner is spared it, and no suite runs the real bundler unless it asks for it.
      if (args[0] === 'deploy' && args.includes('--dry-run') && args.includes('--outdir'))
        return bundleCall(o, args, opts)
      const c = args.indexOf('-c')
      const configPath = c >= 0 ? args[c + 1]! : null
      wrangler.push({
        args,
        env: opts.env,
        cwd: opts.cwd,
        input: opts.input,
        configPath,
        configText: configPath && existsSync(configPath) ? readFileSync(configPath, 'utf8') : null,
        staged:
          configPath && existsSync(configPath)
            ? {
                files: readdirSync(join(configPath, '..')).sort(),
                module: existsSync(join(configPath, '..', 'vibase.schema.json'))
                  ? readFileSync(join(configPath, '..', 'vibase.schema.json'), 'utf8')
                  : null,
                main: existsSync(join(configPath, '..', 'worker.js'))
                  ? readFileSync(join(configPath, '..', 'worker.js'), 'utf8')
                  : null,
              }
            : null,
      })
      // The default answer: each database's tracker current (the control database is required in every auth mode, [[CORE326]], so the default settings record one).
      const current = (a: string[]): RunResult => ({
        status: 0,
        stdout: trackerJson(bindingOf(a) === 'CONTROL_DB' ? CONTROL_ALL : pkg.migrations),
        stderr: '',
      })
      return o.runner ? o.runner(args, opts.env, opts.input) : (instanceKeysListed(args) ?? current(args))
    },
    openD1: async (opts) => {
      openD1Calls.push(opts)
      if (!o.openD1) throw new Error('unexpected openD1 call in a test that gave none')
      return o.openD1(opts)
    },
    spawn: (command, args, opts) => {
      spawned.push({ command, args, cwd: opts.cwd })
      return o.spawn ? o.spawn(command, args, opts.cwd) : { status: 0 }
    },
    folderPackageDir: (dir) =>
      typeof o.folderPackage === 'function'
        ? o.folderPackage(dir)
        : o.folderPackage === undefined
          ? pkg.dir
          : o.folderPackage,
    env: { XDG_CONFIG_HOME: config, PATH: '/usr/bin', HOME: home, ...o.processEnv },
    homedir: home,
    tmpRoot,
    question: {
      interactive: o.terminal === true,
      ask: async (prompt) => {
        asked.push({
          prompt,
          out: out.length,
          err: err.length,
          wrangler: wrangler.length,
          fetch: fetchUrls.length,
          openD1: openD1Calls.length,
        })
        return answers.shift() ?? null
      },
    },
    out: (l) => void out.push(l),
    err: (l) => void err.push(l),
    now: () => clock.t,
    sleep: async (ms) => void (clock.t += ms),
  }
  return {
    deps,
    folder,
    pkg,
    config,
    settingsPath,
    schemaPath: join(folder, 'vibase.schema.json'),
    secretsPath,
    tmpRoot,
    fetchUrls,
    fetchCalls,
    clock,
    wrangler,
    spawned,
    openD1Calls,
    asked,
    out,
    err,
    all: () => [...out, ...err].join('\n'),
  }
}
