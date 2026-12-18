// The compatibility gate ([[OPS210]] D14, [[OPS231]]): read-only. It verifies the installed package, reads the settings and secrets, asks the live
// instance's `/health` and reads wrangler's migration tracker, and refuses or reports. It never runs a write command.
import { dnsRefusal, isDnsFailure } from './reach.js'
import { join } from 'node:path'
import { readRelease, type ReleaseManifest } from '../../../release/src/manifest.js'
import { formatMigrationDiff, parseTrackerOutput } from '../remote.js'
import { readSweepCounts, sweepCountLines, type SweepCounts } from '../sweep-counts.js'
import { withGeneratedConfig } from './config.js'
import { loadFolderConfig, type FolderConfig } from './committed-config.js'
import { findInstanceFolder, secretsPathFor, type InstanceFolder } from './folder.js'
import type { Overrides } from './overrides.js'
import { loadSecrets, type Secrets } from './secrets.js'
import { loadSettings } from './settings.js'
import { prepareWorker, type PreparedWorker } from './worker-build.js'
import { liveSchemaFileOf, type LiveSchemaFile } from './schema-file.js'
import { InstanceRefusal, type InstanceDeps, type InstanceSettings } from './types.js'

export interface GateOptions {
  /** `--secrets-file` ([[DX956]] D3); the folder's `.env` or the machine's file otherwise. */
  secretsPath?: string
  /** `redeploy` ([[OPS487]] D1) skips (d) and (e) and every version comparison; `upgrade` and `status` (the default) run them. The only place the mode is read. */
  mode?: 'upgrade' | 'redeploy'
  /** `status` ([[CORE289]] P6): also read the repair sweep's pending counts (a control database only). */
  sweepCounts?: boolean
  /** [[OPS927]] D7: `status` reports an edited `wrangler.jsonc`; every other command refuses it (before any network call). */
  committed?: 'report'
  /**
   * [[OPS1044]] D2: the instance of a button clone, built in memory from its `wrangler.jsonc` and the account. No `vibase.json`, secrets file or committed config of the folder is read or judged, and nothing will be written to it.
   */
  instance?: { folder: InstanceFolder; settings: InstanceSettings; secrets: Secrets; overrides: Overrides }
  /** [[OPS1044]] D4: a build reads the Cloudflare credentials from the environment alone, whatever the folder. */
  envCredentials?: boolean
  /** [[CHN1068]] D6: the command uploads the instance Worker: the folder's connectors are read and the composed bundle built here, before the first remote read; a bad folder refuses (exit 2). */
  prepareWorker?: boolean
}
export interface GateOutcome {
  manifest: ReleaseManifest
  settings: InstanceSettings
  /** [[OPS927]] D5, D7: the folder's overrides (every generated config of the run carries them) and the committed file's state. */
  folderConfig: FolderConfig
  /** [[DX956]] D1: the instance folder the settings were found in. */
  folder: InstanceFolder
  settingsPath: string
  live: { version: string; commit: string | null; schemaFile: LiveSchemaFile }
  /** `null`: no tracker table. */
  applied: string[] | null
  /** Names in the package not applied yet, in release order. */
  pending: string[]
  /** The control-plane database ([[OPS275]] D4): always present: every command but `setup` loads settings that record `control_d1` ([[CORE326]] P5). `applied` `null`: no tracker table; `pending` then lists every control migration. */
  control: {
    expected: string[]
    applied: string[] | null
    pending: string[] /** The sweep's pending counts when asked for; `null`: unreadable. */
    sweep?: SweepCounts | null
  }
  notes: string[]
  /** Migrations a tracker holds that the package does not know, per database ([[OPS487]] D3): `redeploy` leaves them and says so once; `upgrade` refuses them (D14 d). */
  unknown: { control: string[]; crm: string[] }
  secrets: Secrets
  /** The secrets file's path (it may not exist when the process environment supplies the Cloudflare values). */
  secretsPath: string
  /** [[CHN1068]] D6: the composed bundle the command's upload attaches; set exactly when `prepareWorker` was asked. */
  worker?: PreparedWorker
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/
export function parseSemver(v: string): [number, number, number, string] | null {
  const m = SEMVER.exec(v)
  return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ?? ''] : null
}
/** Negative when `a` is older than `b`; a prerelease is older than its release. Both must be semver. */
export function compareSemver(a: string, b: string): number {
  const x = parseSemver(a)
  const y = parseSemver(b)
  if (!x || !y) throw new Error('compareSemver needs semver versions')
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number)
  if (x[3] === y[3]) return 0
  if (x[3] === '') return 1
  if (y[3] === '') return -1
  return x[3] < y[3] ? -1 : 1
}

const HEALTH_TIMEOUT_MS = 15_000

async function readHealth(
  url: string,
  deps: InstanceDeps,
): Promise<{ version: string; commit: string | null; schemaFile: LiveSchemaFile }> {
  let res: Response
  try {
    res = await deps.fetch(url, {
      redirect: 'manual',
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    })
  } catch (e) {
    // [[OPS496]] D6: a name that does not resolve is said so; any other failure keeps `cannot reach`.
    if (isDnsFailure(e)) throw new InstanceRefusal(dnsRefusal(new URL(url).host))
    throw new InstanceRefusal(`cannot reach ${url}: ${e instanceof Error ? e.message : 'request failed'}`)
  }
  if (res.status !== 200)
    throw new InstanceRefusal(`${url} answered ${res.status}, not 200: is this the instance's api_host?`)
  let body: unknown
  try {
    body = await res.json()
  } catch {
    body = undefined
  }
  const version = (body as { version?: unknown } | null | undefined)?.version
  if (typeof version !== 'string')
    throw new InstanceRefusal(
      `${url} answered 200 but not with a Vibase health body (no version string): is this the instance's api_host?`,
    )
  const commit = (body as { commit?: unknown }).commit
  // [[CORE543]] P1: the attached schema file as the live Worker reports it; an older build has no key, which counts as none.
  return { version, commit: typeof commit === 'string' ? commit : null, schemaFile: liveSchemaFileOf(body) }
}

/** The whole child environment of a wrangler run: no other variable of the process, and the two Cloudflare values from the secrets. */
export function childEnv(deps: InstanceDeps, s: Secrets): Record<string, string> {
  const env: Record<string, string> = {
    CI: '1',
    WRANGLER_SEND_METRICS: 'false',
    CLOUDFLARE_ACCOUNT_ID: s.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: s.CLOUDFLARE_API_TOKEN,
  }
  if (deps.env.PATH) env.PATH = deps.env.PATH
  if (deps.env.HOME) env.HOME = deps.env.HOME
  return env
}

/** wrangler's tracker table on the live database, read through the generated config. `null`: no tracker table. */
export function readTrackerAt(
  configPath: string,
  secrets: Secrets,
  deps: InstanceDeps,
  binding: 'DB' | 'CONTROL_DB' = 'DB',
): string[] | null {
  const r = deps.runWrangler(
    ['d1', 'execute', binding, '--remote', '--json', '--command', 'select name from d1_migrations', '-c', configPath],
    { cwd: join(configPath, '..'), env: childEnv(deps, secrets) },
  )
  try {
    return parseTrackerOutput(r.stdout)
  } catch (e) {
    const detail = (r.stderr.trim() || (e instanceof Error ? e.message : '')).slice(-400)
    throw new InstanceRefusal(`wrangler d1 execute failed (exit ${r.status ?? 'none'}): ${secrets.redact(detail)}`)
  }
}
/** Both trackers from one generated config, the control one first (settings always record one, [[CORE326]] P5). */
const readTrackers = (
  settings: InstanceSettings,
  secrets: Secrets,
  deps: InstanceDeps,
  withCounts = false,
  overrides: Overrides = {},
): { control: string[] | null; crm: string[] | null; sweep?: SweepCounts | null } =>
  withGeneratedConfig({ packageDir: deps.packageDir, settings, tmpRoot: deps.tmpRoot, overrides }, (configPath) => {
    const control = readTrackerAt(configPath, secrets, deps, 'CONTROL_DB')
    const crm = readTrackerAt(configPath, secrets, deps, 'DB')
    // [[CORE289]] P6: two read-only SELECTs through the same generated config; a failed read is `unavailable`, never a refusal.
    const sweep = withCounts
      ? readSweepCounts((binding, sql) => {
          const r = deps.runWrangler(
            ['d1', 'execute', binding, '--remote', '--json', '--command', sql, '-c', configPath],
            { cwd: join(configPath, '..'), env: childEnv(deps, secrets) },
          )
          if (r.status !== 0) throw new Error('wrangler d1 execute failed')
          return r.stdout
        }, new Date())
      : undefined
    return { control, crm, ...(sweep === undefined ? {} : { sweep }) }
  })

export const noReleaseJson = (dir: string): string =>
  `no release.json in ${dir}: run vibase-server from an installed @vibase/server-d1`

export async function runGate(o: GateOptions, deps: InstanceDeps): Promise<GateOutcome> {
  // (a) this is a built server package, before any network call or child process.
  const manifest = readRelease(deps.packageDir)
  if (manifest === null) throw new InstanceRefusal(noReleaseJson(deps.packageDir))

  // (b) settings and secrets.
  const folder = o.instance?.folder ?? findInstanceFolder(deps)
  const settingsPath = folder.settingsPath
  const settings = o.instance?.settings ?? loadSettings(settingsPath)
  const inMemory = o.instance !== undefined
  const secretsPath =
    inMemory || o.envCredentials === true ? '' : secretsPathFor(folder, settings.env, o.secretsPath, deps)
  const secrets = o.instance?.secrets ?? loadSecrets(secretsPath, deps.env)
  // [[OPS927]] D5, D7: the folder's overrides and the committed file's edit check, before any network call or child process. A clone's `wrangler.jsonc` is the button's manifest, not a generated file: it is not judged ([[OPS1044]] D2).
  const folderConfig: FolderConfig = inMemory
    ? { overrides: o.instance!.overrides, fresh: null, state: { state: 'missing' } }
    : loadFolderConfig(folder.dir, deps.packageDir, settings, o.committed !== 'report')

  // [[CHN1068]] D6, D7: the folder's connectors are read and the Worker built before any network call: a refusal changes nothing.
  const worker = o.prepareWorker === true ? prepareWorker(deps, folder.dir, settings.env) : undefined

  // (c) the live instance answers.
  const live = await readHealth(`https://${settings.api_host}/health`, deps)

  const trackers = readTrackers(settings, secrets, deps, o.sweepCounts === true, folderConfig.overrides)
  const applied = trackers.crm
  const known = manifest.migrations.map((m) => m.name)
  const controlKnown = (manifest.control_migrations ?? []).map((m) => m.name)
  const controlApplied = trackers.control
  const notes: string[] = []
  const unknown = {
    control: (controlApplied ?? []).filter((n) => !controlKnown.includes(n)),
    crm: (applied ?? []).filter((n) => !known.includes(n)),
  }
  // [[OPS487]] D1: `redeploy` puts this build on the instance whatever is live: no version or schema refusal, so (d) to (f) are for the other modes.
  if (o.mode !== 'redeploy') {
    // (d, control) the control database's applied migrations are all known too (shipped ⊇ applied).
    if (unknown.control.length > 0)
      throw new InstanceRefusal(
        `the control database has migrations this release does not know: install a newer release (${unknown.control.join(', ')})`,
      )
    // (d) the database's applied migrations are all known to this release.
    if (unknown.crm.length > 0)
      throw new InstanceRefusal(
        `the database has migrations this release does not know: install a newer release (${unknown.crm.join(', ')})`,
      )
    // (e) a newer semver live version refuses; (f) a non-semver one proceeds with a note.
    if (parseSemver(live.version) === null)
      notes.push(`live version "${live.version}" is not a release version (a source deploy?): continuing`)
    else if (parseSemver(manifest.version) !== null && compareSemver(live.version, manifest.version) > 0) {
      throw new InstanceRefusal(
        `the instance runs ${live.version} and this package is ${manifest.version}: the instance is newer, install a newer release, or run \`vibase-server redeploy\` to deploy this older build over it`,
      )
    }
  }
  const have = new Set(applied ?? [])
  const haveControl = new Set(controlApplied ?? [])
  const control = {
    expected: controlKnown,
    applied: controlApplied,
    pending: controlKnown.filter((n) => !haveControl.has(n)),
    ...(trackers.sweep === undefined ? {} : { sweep: trackers.sweep }),
  }
  return {
    manifest,
    settings,
    folderConfig,
    folder,
    settingsPath,
    live,
    applied,
    pending: known.filter((n) => !have.has(n)),
    control,
    notes,
    unknown,
    secrets,
    secretsPath,
    ...(worker === undefined ? {} : { worker }),
  }
}

/** The shortest commit prefix that identifies a build ([[OPS487]] D4). */
const MIN_COMMIT_PREFIX = 7
/**
 * [[OPS487]] D4: two commits are the same build when both are known and one is a prefix of the other (a short and a full sha), at least 7 characters. A live `/health` with no commit
 * is never proven the same. A `-dirty` build ([[OPS210]]) and a clean one are different ([[OPS487]] 487.18), so the suffix must agree.
 */
export function sameCommit(live: string | null, pkg: string): boolean {
  if (live === null || live.length < MIN_COMMIT_PREFIX || pkg.length < MIN_COMMIT_PREFIX) return false
  if (live.endsWith('-dirty') !== pkg.endsWith('-dirty')) return false
  return live.startsWith(pkg) || pkg.startsWith(live)
}
/** True when the live instance reports the package's version but not its commit: the case `upgrade` and `status` must not call "nothing to do" ([[OPS487]] D4, D7). */
export const sameVersionDifferentBuild = (g: GateOutcome): boolean =>
  g.live.version === g.manifest.version && !sameCommit(g.live.commit, g.manifest.commit)
/** The two lines of D4's stop and D7's report. */
export const differentBuildLines = (g: GateOutcome): [string, string] => [
  `same version, different build: live ${g.live.commit ?? 'unknown'}, package ${g.manifest.commit}`,
  `run vibase-server redeploy to deploy this build`,
]
/** [[OPS487]] D3: printed once by `redeploy`'s plan when either tracker holds migrations the package lacks. */
export const ROLLBACK_NOTE = 'note: rolling back code; the database schema is newer than this build and is not reversed'
export const hasUnknownMigrations = (g: GateOutcome): boolean => g.unknown.control.length + g.unknown.crm.length > 0

/** The tracker diff of each database ([[OPS275]] D14): each is prefixed `[control]` / `[crm]`. */
export function diffLines(g: GateOutcome): string[] {
  const expected = g.manifest.migrations.map((m) => m.name)
  return [
    ...formatMigrationDiff(g.control.applied ?? [], g.control.expected).map((l) => `[control] ${l}`),
    ...(g.control.applied === null ? ['[control]   (no d1_migrations table)'] : []),
    ...(g.control.sweep === undefined ? [] : sweepCountLines(g.control.sweep).map((l) => `[control] ${l}`)),
    ...formatMigrationDiff(g.applied, expected).map((l) => `[crm] ${l}`),
  ]
}

/** The pending lists a plan prints, control first. */
export function pendingLines(g: GateOutcome): string[] {
  const one = (tag: string, pending: string[]): string[] => [
    pending.length === 0 ? `${tag}migrations to apply: none` : `${tag}migrations to apply (${pending.length}):`,
    ...pending.map((n) => `${tag}  ${n}`),
  ]
  return [...one('[control] ', g.control.pending), ...one('[crm] ', g.pending)]
}

/** True when every configured database has nothing pending and the CRM tracker is exactly the shipped list. */
export const databasesCurrent = (g: GateOutcome, crmStatus: string): boolean =>
  crmStatus === 'current' && g.control.pending.length === 0
