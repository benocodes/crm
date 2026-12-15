// The steps of `vibase-server button-install` ([[OPS241]] D6 to D9, [[OPS783]]): migrate, bootstrap, deploy, secrets, verify, after the guard of `button-install.ts` has passed. Each step reads before it writes and reports `ok`
// when its work is already done, so a run that failed is run again and finishes. They are `setup`'s own pieces over `setup`'s own wrangler (the generated config, the package's migrations, `bootstrapD1`, the secret bulk
// on stdin); nothing here reads a file of the clone's but the config `preflight` read, and nothing writes a secret value anywhere but the bulk call's stdin.
import { dirname } from 'node:path'
import { uuidv7 } from '@vibase/storage'
import { openControlDb } from '@vibase/storage-d1'
import { readRelease, type ReleaseManifest } from '../../../release/src/manifest.js'
import { bootstrapD1 } from '../../src/bootstrap-d1.js'
import { formatMigrationDiff, statusOf } from '../remote.js'
import { newAuthSecret } from '../setup/better-auth.js'
import {
  CONTROL_MARKER_SQL,
  MARKER_SQL,
  parseControlMarkerOutput,
  parseMarkerOutput,
  parseSecretList,
} from '../setup/commands.js'
import { newInstanceKey } from '../setup/instance-keys.js'
import { atomicityProblem, markerProblem } from '../setup/marker-checks.js'
import type { StepName, StepResult } from '../setup/types.js'
import type { Preflight } from './button-install.js'
import { withGeneratedConfig, withGeneratedConfigAsync } from './config.js'
import { childEnv, readTrackerAt } from './gate.js'
import { readOnce } from './reach.js'
import type { Secrets } from './secrets.js'
import {
  deployArgs,
  migrateArgs,
  secretBulkArgs,
  secretListArgs,
  VERIFY_BOUND_MS,
  VERIFY_INTERVAL_MS,
  verify,
} from './upgrade.js'
import type { Overrides } from './overrides.js'
import type { InstanceDeps, InstanceSettings, RunResult } from './types.js'

/** The secrets the Worker needs that no one supplies: the installer generates the absent ones ([[OPS241]] D7). Never replaced, never read. */
export const GENERATED_SECRETS = ['AUTH_SECRET', 'CREDENTIALS_KEY', 'OAUTH_STATE_SECRET'] as const

const step = (name: StepName, status: StepResult['status'], detail: string, lines?: string[]): StepResult => ({
  step: name,
  status,
  detail,
  ...(lines ? { lines } : {}),
})

export interface StepsOutcome {
  results: StepResult[]
  /** The step that failed, if one did: no step after it ran. */
  failed: StepResult | null
  /** Set when verify read `GET /auth/claim`. */
  claimable?: boolean
}

/** The bootstrap step's two reads: the CRM database's marker and the control database's, as the step judges them (`no-table`: not migrated). A failed read throws with what wrangler said. */
function readMarkers(
  sql: (binding: 'DB' | 'CONTROL_DB', text: string) => RunResult,
  tail: (r: RunResult) => string,
): { marker: ReturnType<typeof parseMarkerOutput>; control: ReturnType<typeof parseControlMarkerOutput> } {
  const read = (binding: 'DB' | 'CONTROL_DB', text: string) => {
    const r = sql(binding, text)
    try {
      return binding === 'DB' ? parseMarkerOutput(r.stdout) : parseControlMarkerOutput(r.stdout)
    } catch (e) {
      throw new Error(
        `wrangler d1 execute failed (exit ${r.status ?? 'none'}): ${tail(r) || (e instanceof Error ? e.message : '')}`,
      )
    }
  }
  return {
    marker: read('DB', MARKER_SQL) as ReturnType<typeof parseMarkerOutput>,
    control: read('CONTROL_DB', CONTROL_MARKER_SQL) as ReturnType<typeof parseControlMarkerOutput>,
  }
}

/** [[OPS1044]] 1044.22: a finished install, read-only: the bootstrap marker on both databases and every generated secret on the Worker. */
export function bootstrapDone(
  record: InstanceSettings,
  overrides: Overrides,
  deps: InstanceDeps,
  secrets: Secrets,
): boolean {
  const env = childEnv(deps, secrets)
  const tail = (r: RunResult): string => secrets.redact(r.stderr.trim() || r.stdout.trim()).slice(-400)
  const sql = (binding: 'DB' | 'CONTROL_DB', text: string): RunResult =>
    withGeneratedConfig({ packageDir: deps.packageDir, settings: record, tmpRoot: deps.tmpRoot, overrides }, (config) =>
      deps.runWrangler(['d1', 'execute', binding, '--remote', '--json', '--command', text, '-c', config], {
        cwd: dirname(config),
        env,
      }),
    )
  const { marker, control } = readMarkers(sql, tail)
  if (
    marker === 'no-table' ||
    control === 'no-table' ||
    marker === null ||
    marker.organizations <= 0 ||
    control === null
  )
    return false
  // [[OPS1044]] 1044.22: the steps after the bootstrap (deploy, secrets) must have finished too: every generated secret is on the Worker. An unreadable list is not finished.
  const list = withGeneratedConfig(
    { packageDir: deps.packageDir, settings: record, tmpRoot: deps.tmpRoot, overrides },
    (config) => deps.runWrangler(secretListArgs(config), { cwd: dirname(config), env }),
  )
  if (list.status !== 0) return false
  try {
    const present = parseSecretList(list.stdout)
    return GENERATED_SECRETS.every((n) => present.includes(n))
  } catch {
    return false
  }
}

/** Runs the steps in order, saying each one's row as it finishes (`say` redacts), and stops at the first that fails. */
export async function runSteps(
  p: Preflight,
  deps: InstanceDeps,
  say: (line: string) => void,
  masks: string[],
  row: (r: StepResult) => string,
): Promise<StepsOutcome> {
  const { record } = p
  const manifest = readRelease(deps.packageDir) as ReleaseManifest
  const secrets = p.secrets
  const env = childEnv(deps, secrets)
  const redact = (t: string): string => masks.reduce((s, v) => s.split(v).join('***'), secrets.redact(t))
  const tail = (r: RunResult): string => redact(r.stderr.trim() || r.stdout.trim()).slice(-400)
  /** One wrangler call on the generated config (the record's bindings and workflow name), which is deleted after it. */
  const wr = (args: (config: string) => string[], input?: string): RunResult =>
    withGeneratedConfig(
      { packageDir: deps.packageDir, settings: record, tmpRoot: deps.tmpRoot, overrides: p.overrides },
      (config) => deps.runWrangler(args(config), { cwd: dirname(config), env, input }),
    )
  const sql = (binding: 'DB' | 'CONTROL_DB', text: string): RunResult =>
    wr((c) => ['d1', 'execute', binding, '--remote', '--json', '--command', text, '-c', c])

  const migrate = (): StepResult => {
    const dbs = [
      {
        label: 'control',
        binding: 'CONTROL_DB' as const,
        expected: (manifest.control_migrations ?? []).map((m) => m.name),
      },
      { label: 'crm', binding: 'DB' as const, expected: manifest.migrations.map((m) => m.name) },
    ]
    const read = () =>
      withGeneratedConfig(
        { packageDir: deps.packageDir, settings: record, tmpRoot: deps.tmpRoot, overrides: p.overrides },
        (config) =>
          dbs.map((db) => {
            const applied = readTrackerAt(config, secrets, deps, db.binding)
            return { db, applied, status: statusOf(applied, db.expected) }
          }),
      )
    const diff = (rows: ReturnType<typeof read>) =>
      rows.flatMap((x) => formatMigrationDiff(x.applied, x.db.expected).map((l) => `[${x.db.label}] ${l}`))
    const before = read()
    const ahead = before.find((x) => x.status === 'ahead')
    if (ahead)
      return step(
        'migrate',
        'fail',
        `the ${ahead.db.label} database has migrations this release does not know: install a newer release, do not migrate`,
        diff(before),
      )
    if (before.every((x) => x.status === 'current'))
      return step(
        'migrate',
        'ok',
        `${dbs[0]!.expected.length} control and ${dbs[1]!.expected.length} CRM migrations applied`,
      )
    // The control database first: a control failure stops before the CRM one.
    for (const x of before) {
      if (x.status === 'current') continue
      const r = wr((c) => migrateArgs(c, x.db.binding))
      if (r.status !== 0)
        return step(
          'migrate',
          'fail',
          `${x.db.label} wrangler d1 migrations apply failed (exit ${r.status ?? 'none'}): ${tail(r)}`,
        )
    }
    const after = read()
    const notCurrent = after.find((x) => x.status !== 'current')
    if (notCurrent)
      return step('migrate', 'fail', `${notCurrent.db.label} migrations are not current after apply`, diff(after))
    return step('migrate', 'update', 'applied', diff(after))
  }

  const bootstrap = async (): Promise<StepResult> => {
    const want = { authProvider: 'better-auth', authOrgId: record.env }
    const { marker, control } = readMarkers(sql, tail)
    if (marker === 'no-table' || control === 'no-table')
      return step('bootstrap', 'fail', 'the database is not migrated: run migrate first')
    const problem = markerProblem(want, marker, control)
    if (problem !== null) return step('bootstrap', 'fail', problem)
    const mark = `marker ${want.authProvider}:${want.authOrgId}`
    if (marker !== null && marker.organizations > 0 && control !== null)
      return step('bootstrap', 'ok', `${mark}, organisation ${record.worker} and the control marker present`)
    return withGeneratedConfigAsync(
      { packageDir: deps.packageDir, settings: record, tmpRoot: deps.tmpRoot, overrides: p.overrides },
      async (configPath) => {
        const opened = await deps.openD1({ configPath, remoteBindings: true, persist: false, env })
        try {
          if (!opened.control)
            return step('bootstrap', 'fail', 'the control database is not bound in the instance proxy')
          const link = { organizationId: marker?.organizationId ?? uuidv7(), ...want }
          const unsafe = await atomicityProblem(opened.d1, link, marker)
          if (unsafe !== null) return step('bootstrap', 'fail', unsafe)
          // No `ownerEmail`: the claim page invites the owner ([[OPS241]] D6).
          await bootstrapD1(
            opened.d1,
            {
              organizationName: record.worker,
              ...want,
              organizationId: link.organizationId,
              publicBaseUrl: `https://${record.api_host}`,
            },
            { control: openControlDb(opened.control) },
          )
          return step(
            'bootstrap',
            'create',
            `wrote ${[...(marker === null ? [mark] : []), `organisation ${record.worker}`, 'control marker', 'the vibase-cli client'].join(', ')}`,
          )
        } finally {
          await opened.dispose()
        }
      },
    )
  }

  const deploy = (): StepResult => {
    // Rule 2 of the guard: the live Worker is this installer's own build, so the deploy already landed.
    if (p.mode === 'resume')
      return step('deploy', 'ok', `the Worker already shows ${manifest.version} @ ${manifest.commit}`)
    const r = wr((c) => deployArgs(manifest.version, manifest.commit, c))
    if (r.status !== 0) return step('deploy', 'fail', `wrangler deploy failed (exit ${r.status ?? 'none'}): ${tail(r)}`)
    return step('deploy', 'update', `deployed ${manifest.version} @ ${manifest.commit}`)
  }

  const putSecrets = (): StepResult => {
    const list = wr(secretListArgs)
    // An unreadable list generates nothing: a present secret must never be replaced for want of seeing it.
    if (list.status !== 0)
      return step('secrets', 'fail', `wrangler secret list failed (exit ${list.status ?? 'none'}): ${tail(list)}`)
    let present: string[]
    try {
      present = parseSecretList(list.stdout)
    } catch (e) {
      return step('secrets', 'fail', e instanceof Error ? e.message : 'unreadable secret list')
    }
    const absent = GENERATED_SECRETS.filter((n) => !present.includes(n))
    if (absent.length === 0) return step('secrets', 'ok', `${GENERATED_SECRETS.join(', ')} are on the Worker`)
    const values: Record<string, string> = {}
    for (const n of absent) {
      values[n] = n === 'AUTH_SECRET' ? newAuthSecret() : newInstanceKey()
      // Masked from every later line before anything can print it.
      masks.push(values[n])
    }
    const r = wr(secretBulkArgs, JSON.stringify(values))
    if (r.status !== 0)
      return step('secrets', 'fail', `wrangler secret bulk failed (exit ${r.status ?? 'none'}): ${tail(r)}`)
    return step('secrets', 'create', `put ${absent.join(', ')}`)
  }

  const outcome: StepsOutcome = { results: [], failed: null }
  const verifyStep = async (): Promise<StepResult> => {
    const url = `https://${record.api_host}`
    // One bound for the whole step: the `/health` wait and the claim wait share it.
    const start = deps.now()
    const bad = await verify(url, manifest.version, ['current'], deps, start, undefined, manifest.commit, {
      digest: null,
    })
    if (bad !== null) return step('verify', 'fail', `${url}/health: ${bad}`)
    // Polled, not read once (#836): just after the secrets are put, `/health` can pass while this still answers 500.
    const readClaim = async () => {
      const reach = await readOnce(deps.fetch, `${url}/auth/claim`)
      const body = reach.answered && reach.status === 200 ? (reach.body as { claimable?: unknown } | null) : null
      return { reach, claimable: typeof body?.claimable === 'boolean' ? body.claimable : undefined }
    }
    let { reach: claim, claimable } = await readClaim()
    while (claimable === undefined && deps.now() - start < VERIFY_BOUND_MS) {
      await deps.sleep(VERIFY_INTERVAL_MS)
      ;({ reach: claim, claimable } = await readClaim())
    }
    if (claimable === undefined)
      return step(
        'verify',
        'fail',
        claim.answered
          ? `${url}/auth/claim answered ${claim.status}, not a claim state`
          : `${url}/auth/claim did not answer`,
      )
    outcome.claimable = claimable
    return step(
      'verify',
      'ok',
      `${url}/health is ${manifest.version} @ ${manifest.commit}, migrations current, no schema file`,
    )
  }

  const steps: [StepName, () => StepResult | Promise<StepResult>][] = [
    ['migrate', migrate],
    ['bootstrap', bootstrap],
    ['deploy', deploy],
    ['secrets', putSecrets],
    ['verify', verifyStep],
  ]
  for (const [name, run] of steps) {
    let r: StepResult
    try {
      r = await run()
    } catch (e) {
      r = step(name, 'fail', redact(e instanceof Error ? e.message : 'failed'))
    }
    outcome.results.push(r)
    say(row(r))
    for (const l of r.lines ?? []) say(`        ${l}`)
    if (r.status === 'fail') {
      outcome.failed = r
      break
    }
  }
  return outcome
}
