// `vibase-server upgrade [--dry-run]` and `vibase-server redeploy [--dry-run]` ([[OPS210]] D13, D15, [[OPS234]], [[OPS487]]): from the installed release package, migrate, deploy the
// package's own prebuilt Worker with `--no-bundle`, put the instance keys the Worker lacks ([[CHN737]] D12), verify `/health` and run the key-less smoke. One runner, two modes: `upgrade` moves forward by version and stops on a same-version, different build;
// `redeploy` puts this build on the instance whatever is live (a new build of the same version, the same build again, an older package: the rollback) and applies only the migrations the instance lacks.
// Every wrangler call is the package's own wrangler on the generated config (never `wrangler --env`, never `pnpm exec`); the instance is only ever told what is in the package.
import { dirname, join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { ABORT_LINE, confirmProceed } from './prompt.js'
import { statusOf } from '../remote.js'
import { parseSecretList } from '../setup/commands.js'
import { backupLine, keptInFile, NEVER_REPLACED, newInstanceKey } from '../setup/instance-keys.js'
import { appendSecrets, keyPlanLines, planInstanceKeys, planWorkerKeys, type DueKey } from './upgrade-keys.js'
import { keylessChecks } from '../smoke-checks.js'
import { syncCommitted } from './committed-config.js'
import { checkDriftFlags, planDrift, readLive, workerConfigChanged, type DriftPlan } from './worker-drift.js'
import { withGeneratedConfig, withGeneratedConfigAsync } from './config.js'
import {
  childEnv,
  databasesCurrent,
  differentBuildLines,
  diffLines,
  type GateOptions,
  hasUnknownMigrations,
  pendingLines,
  readTrackerAt,
  ROLLBACK_NOTE,
  runGate,
  sameCommit,
  sameVersionDifferentBuild,
} from './gate.js'
import {
  schemaFileGuard,
  schemaFileLine,
  schemaFileMatch,
  liveSchemaFileLine,
  liveSchemaFileOf,
  loadSchemaFile,
  dropText,
  rebuildText,
  planLines,
  planRemote,
  refusalText,
  rowsOf,
  runDigest,
  statementsFile,
  type SchemaFileRun,
  type LiveSchemaFile,
  type RemotePlan,
} from './schema-file.js'
import { clearRepoNotice, COMMIT_LINE, recordJobsWorkflow } from './settings.js'
import { folderSchemaRun } from './folder.js'
import { jobsWorkflowName } from '../setup/names.js'
import { isDnsFailure } from './reach.js'
import { dnsHint, waitLine } from '../setup/verify-better-auth.js'
import { isRefusal, InstanceRefusal, type InstanceDeps } from './types.js'
import { CfApiError } from './cf-api.js'
import { execute, prepare, sectionLines, uploadShared, type Prepared } from './automations/deploy.js'
import { dryRunKeyLine, readKeyLine } from './automations/session.js'
import type { AutomationDeps } from './automations/ports.js'
import { Progress } from './automations/progress.js'
import { connectorWorkflowLines } from './connectors/names.js'
import { deployFailure, workerLine } from './worker-build.js'
import { VibaseFailure } from './automations/vibase-cli.js'
import { automationDeps } from './automations/wire.js'

/** Exit codes ([[OPS234]] P2): 0 done or nothing to do; 2 refused before any remote write; 3 failed after a remote write began. */
export const EXIT_DONE = 0
export const EXIT_REFUSED = 2
export const EXIT_FAILED = 3

/** The verify loop's bound and interval (the same as `setup`'s, [[OPS65]] D21). */
export const VERIFY_BOUND_MS = 300_000
export const VERIFY_INTERVAL_MS = 10_000

export type DeployMode = 'upgrade' | 'redeploy' | 'deploy'

/** What `vibase-server deploy` ([[OPS1044]]) adds to the runner; `upgrade` and `redeploy` pass none. */
export interface DeployExtras {
  /** D2: a button clone's record, in memory: nothing is read from or written to the folder (no `vibase.json`, no committed config, no secrets file). */
  instance?: GateOptions['instance']
  /** D4: a build reads its credentials from the environment alone and never prompts. */
  build: boolean
  /** D5 (b): no secrets file (a build, a clone): the keys the Worker lacks are generated into the Worker alone. */
  keysToWorker: boolean
}
const usageOf = (mode: DeployMode): string =>
  `usage: vibase-server ${mode} [--dry-run] [--yes]${mode === 'redeploy' ? ' [--schema <path>]' : ''} [--prune] [--adopt-drift | --discard-drift] [--allow-dirty] [--secrets-file <path>]`

/**
 * The exact argument list of the deploy: the release's own version and commit stamped as vars, and the composed bundle's digest when there is one ([[CHN1068]] D10). The upload is of the bundle `prepareWorker` built (staged as the config's `main`), so wrangler does not bundle it again.
 * `check.ts` hands the same list to the installed wrangler.
 */
export const deployArgs = (version: string, commit: string, configPath: string, bundle?: string): string[] => [
  'deploy',
  '--no-bundle',
  '--var',
  `VERSION:${version}`,
  '--var',
  `COMMIT:${commit}`,
  ...(bundle === undefined ? [] : ['--var', `BUNDLE:${bundle}`]),
  '-c',
  configPath,
]
export const migrateArgs = (configPath: string, binding: 'DB' | 'CONTROL_DB' = 'DB'): string[] => [
  'd1',
  'migrations',
  'apply',
  binding,
  '--remote',
  '-c',
  configPath,
]

/** The Worker's secret names, and the put of values given on stdin: the package's own wrangler on the generated config, as `deployArgs` is ([[CHN750]]). */
export const secretListArgs = (configPath: string): string[] => ['secret', 'list', '--format', 'json', '-c', configPath]
export const secretBulkArgs = (configPath: string): string[] => ['secret', 'bulk', '-c', configPath]

/** A failure after the first remote write began: names the step. */
class StepFailure extends Error {
  constructor(
    readonly step: string,
    detail: string,
    /** What to do next, when it is not "look at `status` and run the command again". */
    readonly hint?: string,
  ) {
    super(detail)
  }
}

/** [[OPS732]] D10's text. */
const repoNotice = (worker: string): string =>
  `If a Git repository also deploys this Worker (the Deploy to Cloudflare button connects one), it deploys on every push and nothing checks it against this folder: deploy from an up-to-date checkout, or disconnect a repository you no longer deploy from (Workers & Pages > ${worker} > Settings > Builds > Disconnect).`

/** Prints the notice once and removes its key. The deploy has succeeded, so a failed removal is a note and the notice shows again next time ([[OPS736]] P3). */
function showRepoNotice(
  worker: string,
  settingsPath: string,
  out: (line: string) => void,
  redact: (t: string) => string,
): boolean {
  out(repoNotice(worker))
  try {
    clearRepoNotice(settingsPath)
    return true
  } catch (e) {
    out(
      `note: could not remove repo_notice from ${settingsPath} (${redact(e instanceof Error ? e.message : 'failed')}): the notice will show again`,
    )
    return false
  }
}

export const runUpgrade = (argv: string[], deps: InstanceDeps | AutomationDeps): Promise<number> =>
  runDeploy('upgrade', argv, deps)
export const runRedeploy = (argv: string[], deps: InstanceDeps | AutomationDeps): Promise<number> =>
  runDeploy('redeploy', argv, deps)
/** [[OPS1044]] D5: the installed-instance half of `deploy`: `upgrade`'s runner with its three changes. */
export const runDeployInstalled = (
  argv: string[],
  deps: InstanceDeps | AutomationDeps,
  extras: DeployExtras,
): Promise<number> => runDeploy('deploy', argv, deps, extras)

/** [[DX1015]] D10: handed only the instance's deps, the real automation ports are built here (the reader, the build, the `vibase` child). */
const automationsOf = (deps: InstanceDeps | AutomationDeps): AutomationDeps =>
  'declarations' in deps ? deps : automationDeps(deps)

async function runDeploy(
  mode: DeployMode,
  argv: string[],
  instanceDeps: InstanceDeps | AutomationDeps,
  extras?: DeployExtras,
): Promise<number> {
  const deps: InstanceDeps = instanceDeps
  const USAGE = usageOf(mode)
  const redeploy = mode === 'redeploy'
  const deployCmd = mode === 'deploy'
  const inMemory = extras?.instance !== undefined
  let began = false
  let committedLines: string[] = []
  /** `vibase.json` was rewritten by this run: the owner commits it ([[DX956]] D2). */
  let rewritten = false
  /** The repository notice, taken before the automations and said where the run's closing lines are (OPS736: right after the success line; 1016.18). */
  const heldNotice: string[] = []
  let step: string = mode
  let redact = (t: string): string => t
  /** [[AGT1045]] D6: the automations' key is revoked when the run ends, whatever its outcome (a refusal, a declined question, a failed step included). */
  let releaseKey: () => Promise<void> = async () => {}
  try {
    let values: {
      'secrets-file'?: string
      'dry-run'?: boolean
      yes?: boolean
      schema?: string
      'adopt-drift'?: boolean
      'discard-drift'?: boolean
      prune?: boolean
    }
    // [[OPS487]] D6: `upgrade --rollback` was replaced by `redeploy`; the flag is named, not left to parseArgs' generic message.
    if (!redeploy && argv.includes('--rollback'))
      throw new InstanceRefusal(`--rollback was replaced by vibase-server redeploy; ${USAGE}`)
    try {
      values = parseArgs({
        args: argv,
        strict: true,
        allowPositionals: false,
        options: {
          'secrets-file': { type: 'string' },
          'dry-run': { type: 'boolean' },
          yes: { type: 'boolean', short: 'y' },
          // [[OPS960]] D9: what to do with a Worker setting changed outside the folder.
          'adopt-drift': { type: 'boolean' },
          'discard-drift': { type: 'boolean' },
          // [[DX1015]] D8, D10: remove the automations that have no file.
          prune: { type: 'boolean' },
          // [[CORE543]] D26, [[DX956]] D4: only `redeploy` takes a file for one run; `upgrade` uses the folder's.
          ...(redeploy ? { schema: { type: 'string' as const } } : {}),
        },
      }).values as typeof values
    } catch (e) {
      throw new InstanceRefusal(`${e instanceof Error ? e.message : 'bad arguments'}; ${USAGE}`)
    }

    checkDriftFlags(values['adopt-drift'] === true, values['discard-drift'] === true, USAGE)
    // [[CORE543]] D26, P3: a file given on the command line is validated before anything is read or called; the folder's right after the settings are loaded ([[DX956]] D4).
    const override: SchemaFileRun | null = values.schema ? loadSchemaFile(values.schema) : null
    const g = await runGate(
      {
        secretsPath: values['secrets-file'],
        mode: redeploy ? 'redeploy' : 'upgrade',
        prepareWorker: true,
        ...(extras?.instance === undefined ? {} : { instance: extras.instance }),
        ...(extras?.build === true ? { envCredentials: true } : {}),
      },
      deps,
    )
    const folderRun = folderSchemaRun(g.folder)
    const schemaFileRun: SchemaFileRun | null = override ?? folderRun
    // Every instance key value this run reads or generates is masked too, as this reading parses it.
    const masks: string[] = []
    redact = (t) => masks.reduce((s, v) => s.split(v).join('***'), g.secrets.redact(t))
    const { manifest, settings } = g
    const expected = manifest.migrations.map((m) => m.name)
    const url = `https://${settings.api_host}`

    deps.out(`package: vibase-server/${manifest.version} (${manifest.commit})`)
    deps.out(
      `instance: ${settings.env} at ${url} (worker ${settings.worker}, settings ${inMemory ? 'from wrangler.jsonc and the account' : g.settingsPath})`,
    )
    deps.out(`live: version ${g.live.version}${g.live.commit ? `, commit ${g.live.commit}` : ''}`)
    for (const n of g.notes) deps.out(`note: ${n}`)
    for (const l of diffLines(g)) deps.out(l)

    // [[CORE543]] D29: refuse before any write when the live Worker has a file this run would drop; the plan names both digests.
    const guarded = schemaFileGuard(g.live.schemaFile, schemaFileRun, mode)
    /** [[OPS1044]] D5 (b): no secrets file to read or write: a key the Worker lacks is generated into the Worker. */
    const keysToWorker = extras?.keysToWorker === true
    const schemaFileLines = (live: LiveSchemaFile): string[] => [schemaFileLine(live, schemaFileRun)]
    // [[CHN750]] P2: the Worker's secret names are read while the plan is made, so the plan names every key it will put, and a key due on a current build is work to do.
    const readDueKeys = (): DueKey[] => {
      const r = withGeneratedConfig(
        { packageDir: deps.packageDir, settings, tmpRoot: deps.tmpRoot, overrides: g.folderConfig.overrides },
        (configPath) =>
          deps.runWrangler(secretListArgs(configPath), {
            cwd: dirname(configPath),
            env: childEnv(deps, g.secrets),
          }),
      )
      if (r.status !== 0)
        throw new InstanceRefusal(
          `wrangler secret list failed (exit ${r.status ?? 'none'}): ${redact(r.stderr.trim() || r.stdout.trim()).slice(-400)}`,
        )
      let present: string[]
      try {
        present = parseSecretList(r.stdout)
      } catch (e) {
        throw new InstanceRefusal(e instanceof Error ? e.message : 'unreadable output from wrangler secret list')
      }
      const due = keysToWorker ? planWorkerKeys(present) : planInstanceKeys(present, g.secrets.text, g.secretsPath)
      masks.push(...due.flatMap((k) => (k.held === undefined ? [] : [k.held])))
      return due
    }
    /**
     * [[DX1015]] D10: the folder's automations, read before anything is written (every refusal of theirs refuses the whole command) and planned after the server's sections.
     * No automation file and no `--prune`: nothing is read and no `vibase` is needed. `deploysServer`: this run replaces the server, so [[DX1015]] D11 applies.
     */
    const progress = new Progress()
    let automations: Prepared | null = null
    const automationPorts = automationsOf(instanceDeps)
    const reconcileAutomations = async (deploysServer: boolean): Promise<void> => {
      try {
        automations = await prepare(
          {
            prune: values.prune === true,
            secretsFile: values['secrets-file'],
            deploysServer,
            schema: schemaFileRun,
            ...(deployCmd
              ? { instance: { folder: g.folder, settings, secrets: g.secrets }, build: extras?.build === true }
              : {}),
          },
          automationPorts,
          progress,
        )
      } catch (e) {
        if (e instanceof VibaseFailure || e instanceof CfApiError) throw new InstanceRefusal(progress.redact(e.message))
        throw e
      }
      const p = automations as Prepared | null
      if (p !== null) {
        const earlier = releaseKey
        releaseKey = async () => {
          await earlier()
          await p.release()
        }
      }
    }
    const automationLines = (): string[] => (automations === null ? [] : sectionLines(automations))
    /** After the server: every automation step, and a failure names the automation and the step. */
    const runAutomations = async (): Promise<void> => {
      // [[AGT1045]] D9: planned before the migrations, the automations could not be read: now the server is deployed, they are read and planned, and the plan is printed after the server's lines (the one question was asked above).
      if (automations !== null && (automations as Prepared).columnAbsent) {
        step = 'automations'
        await reconcileAutomations(false)
        for (const l of automationLines()) deps.out(l)
      }
      if (automations === null || automations.idle) return
      step = 'automations'
      try {
        await execute(automations, automationPorts, progress)
      } catch (e) {
        const at = progress.at
        throw new StepFailure(
          `automations: ${at?.name ?? '?'}: ${at?.step ?? 'start'}`,
          progress.redact(e instanceof Error ? e.message : 'failed'),
          `the server is deployed; part of the automations is done: run vibase-server upgrade${values.prune === true ? ' --prune' : ''} again: it finds the server current and resumes the automations by name`,
        )
      }
    }
    let dueKeys: DueKey[]
    /** The build is current: no migration, schema apply or deploy; only the instance keys and the automations, when they are due. */
    let serverStays = false
    if (redeploy) {
      if (guarded !== null) throw new InstanceRefusal(guarded)
      dueKeys = readDueKeys()
      await reconcileAutomations(true)
      deps.out(
        `plan: redeploy, live ${g.live.version} (${g.live.commit ?? 'unknown'}) -> package ${manifest.version} (${manifest.commit})`,
      )
      for (const l of pendingLines(g)) deps.out(l)
      if (hasUnknownMigrations(g)) deps.out(ROLLBACK_NOTE)
      for (const l of schemaFileLines(g.live.schemaFile)) deps.out(l)
    } else {
      // [[OPS487]] D4: before the nothing-to-do claim and before the question, whatever the migrations' state.
      if (sameVersionDifferentBuild(g)) throw new InstanceRefusal(differentBuildLines(g).join('\n'))
      const current = g.live.version === manifest.version && databasesCurrent(g, statusOf(g.applied, expected))
      dueKeys = readDueKeys()
      // [[OPS1044]] D5 (a): on a current build, `deploy` still runs the server half when the schema file differs from what `/health` shows, or the Worker this folder would deploy differs from the live one in a key that is not drift.
      const changes: string[] = []
      if (deployCmd && current) {
        if (!schemaFileMatch(g.live.schemaFile, runDigest(schemaFileRun)))
          changes.push(`the schema file differs from the live Worker's (${liveSchemaFileLine(g.live.schemaFile)})`)
        const liveWorker = await readLive(
          { accountId: g.secrets.CLOUDFLARE_ACCOUNT_ID, apiToken: g.secrets.CLOUDFLARE_API_TOKEN },
          settings.worker,
          deps.fetch,
        )
        if (liveWorker !== null) {
          // [[CHN1068]] D6: the same build with other connectors is another Worker: the bundle's digest is stamped on every deploy. A Worker deployed before the stamp is judged by whether any connector is installed.
          const liveBundle = liveWorker.plain.BUNDLE
          if (liveBundle === undefined ? g.worker!.connectors.length > 0 : liveBundle !== g.worker!.digest)
            changes.push(`the Worker's bundle differs from the live one (${g.worker!.connectors.length} connector(s))`)
          const keys = workerConfigChanged(
            { folderDir: g.folder.dir, packageDir: deps.packageDir, settings, overrides: g.folderConfig.overrides },
            liveWorker,
          )
          if (keys.length > 0) changes.push(`the Worker's settings differ from the live one: ${keys.join(', ')}`)
        }
      }
      await reconcileAutomations(!current || changes.length > 0)
      serverStays = current && changes.length === 0
      const automationsChange = automations !== null && !(automations as Prepared).idle
      // D10: nothing to do only when no key is due and every automation is `no change` (an orphan with no --prune does not count).
      if (serverStays && dueKeys.length === 0 && !automationsChange) {
        deps.out(`plan: nothing to do, the instance is at ${manifest.version}`)
        for (const l of automationLines()) deps.out(l)
        // [[AGT1045]] D9: a key was minted to read them, and is revoked as the run ends: said, a dry run or not.
        if ((automations as Prepared | null)?.keyed) deps.out(values['dry-run'] ? dryRunKeyLine : readKeyLine)
        return EXIT_DONE
      }
      if (serverStays)
        deps.out(
          `plan: the instance is at ${manifest.version}; only ${
            dueKeys.length > 0
              ? automationsChange
                ? 'the instance keys and the automations change'
                : 'the instance keys are missing'
              : 'automations change'
          }`,
        )
      else {
        if (guarded !== null) throw new InstanceRefusal(guarded)
        deps.out(
          changes.length > 0
            ? `plan: the instance is at ${manifest.version}; the server is deployed again: ${changes.join('; ')}`
            : `plan: live ${g.live.version} -> package ${manifest.version}`,
        )
        for (const l of pendingLines(g)) deps.out(l)
        for (const l of schemaFileLines(g.live.schemaFile)) deps.out(l)
      }
    }
    for (const l of keyPlanLines(dueKeys, keysToWorker ? null : g.secretsPath)) deps.out(l)
    // [[OPS960]] D8, D9, D10: a run that will deploy reads the live Worker's settings before `--dry-run` returns and before the question; drift in an overridable key is a refusal (exit 2) with nothing written.
    let drift: DriftPlan = {
      overrides: g.folderConfig.overrides,
      write: {},
      lines: [],
      noWorker: true,
      liveBundle: null,
      liveWorkflows: null,
    }
    if (!serverStays) {
      drift = await planDrift({
        folderDir: g.folder.dir,
        packageDir: deps.packageDir,
        settings,
        overrides: g.folderConfig.overrides,
        creds: { accountId: g.secrets.CLOUDFLARE_ACCOUNT_ID, apiToken: g.secrets.CLOUDFLARE_API_TOKEN },
        fetch: deps.fetch,
        adopt: values['adopt-drift'] === true,
        discard: values['discard-drift'] === true,
        build: Boolean(deps.env.WORKERS_CI),
      })
      for (const l of drift.lines) deps.out(l)
      // [[CHN1068]] D10: what the upload holds, and whether the live Worker already runs exactly it.
      deps.out(workerLine(g.worker!, drift.liveBundle))
      // [[CHN1081]] D9: the connector Workflows this upload binds, and the ones a removed connector left in the account.
      for (const l of connectorWorkflowLines(g.worker!.workflows, settings.env, drift.liveWorkflows)) deps.out(l)
    }
    // [[CORE543]] D30, P2: the live `__c` schema is read and the apply planned before `--dry-run` returns and before the question, so a refused or violating plan is exit 2 with no remote write.
    let remote: RemotePlan | null = null
    if (schemaFileRun !== null && !serverStays) {
      remote = await withGeneratedConfigAsync(
        { packageDir: deps.packageDir, settings, tmpRoot: deps.tmpRoot, overrides: g.folderConfig.overrides },
        (configPath) =>
          planRemote(
            schemaFileRun!.objects,
            schemaFileRun!.extend,
            (sql) => {
              const r = deps.runWrangler(
                ['d1', 'execute', 'DB', '--remote', '--json', '--command', sql, '-c', configPath],
                { cwd: dirname(configPath), env: childEnv(deps, g.secrets) },
              )
              try {
                return rowsOf(r.stdout)
              } catch (e) {
                const detail = (r.stderr.trim() || (e instanceof Error ? e.message : '')).slice(-400)
                throw new InstanceRefusal(
                  `wrangler d1 execute failed (exit ${r.status ?? 'none'}): ${g.secrets.redact(detail)}`,
                )
              }
            },
            schemaFileRun!.drop,
          ),
      )
      for (const l of planLines(remote)) deps.out(l)
      if (remote.refused.length > 0) throw new InstanceRefusal(refusalText(remote.refused))
    }
    // [[DX1015]] D10: the automations' section follows every section of the server's plan, under `--dry-run` too.
    for (const l of automationLines()) deps.out(l)
    if (values['dry-run']) {
      if ((automations as Prepared | null)?.keyed) deps.out(dryRunKeyLine)
      deps.out('dry run: nothing was changed')
      return EXIT_DONE
    }
    // [[OPS493]] D2, D4: the one question, after the plan and before the first write.
    if (!(await confirmProceed(deps, values.yes === true || extras?.build === true))) {
      deps.out(ABORT_LINE)
      return EXIT_DONE
    }

    // From here on the instance may change: a failure is exit 3 and names its step.
    began = true
    const wrangler = (configPath: string, args: string[], input?: string) =>
      deps.runWrangler(args, {
        cwd: configPath.replace(/[/\\][^/\\]*$/, ''),
        env: childEnv(deps, g.secrets),
        ...(input === undefined ? {} : { input }),
      })
    const tail = (r: { stdout: string; stderr: string }) => redact((r.stderr.trim() || r.stdout.trim()).slice(-400))
    /** [[CHN750]] P2, P3: a generated value is in the secrets file before the put, so a failed put never loses the only copy; the next run puts it from there. */
    const putInstanceKeys = (configPath: string): void => {
      if (dueKeys.length === 0) return
      step = 'instance keys'
      const values: Record<string, string> = {}
      const generated: [string, string][] = []
      for (const k of dueKeys) {
        values[k.name] = k.held ?? newInstanceKey()
        if (k.held !== undefined) continue
        masks.push(values[k.name]!)
        generated.push([k.name, values[k.name]!])
      }
      const names = generated.map(([n]) => n)
      if (generated.length > 0 && !keysToWorker) {
        try {
          appendSecrets(g.secretsPath, generated)
        } catch {
          throw new StepFailure(step, `${names.join(', ')} could not be written to ${g.secretsPath}; nothing was put`)
        }
      }
      if (names.includes(NEVER_REPLACED) && !keysToWorker) deps.out(backupLine(g.secretsPath))
      const put = Object.keys(values)
      const r = wrangler(configPath, secretBulkArgs(configPath), JSON.stringify(values))
      if (r.status !== 0) {
        // The whole output is masked before it is cut, so a cut can never leave part of a value.
        const said = redact(r.stderr.trim() || r.stdout.trim()).slice(-400)
        throw new StepFailure(
          step,
          `wrangler secret bulk failed (exit ${r.status ?? 'none'}): ${said}; ${keysToWorker ? 'no value was kept: the next run generates them again' : keptInFile(put, g.secretsPath)}`,
        )
      }
      deps.out(`instance keys: put ${put.join(', ')}`)
    }
    if (serverStays) {
      if (dueKeys.length > 0)
        withGeneratedConfig(
          { packageDir: deps.packageDir, settings, tmpRoot: deps.tmpRoot, overrides: g.folderConfig.overrides },
          putInstanceKeys,
        )
      await runAutomations()
      deps.out(
        `upgraded ${settings.env}: ${dueKeys.length > 0 ? 'the instance keys are on the Worker, ' : ''}${manifest.version} was already deployed`,
      )
      return EXIT_DONE
    }
    withGeneratedConfig(
      {
        packageDir: deps.packageDir,
        settings,
        tmpRoot: deps.tmpRoot,
        schemaFile: schemaFileRun?.bytes,
        overrides: drift.overrides,
        workerBundle: g.worker!.bundle,
        connectorWorkflows: g.worker!.workflows,
      },
      (configPath) => {
        // Control first, then CRM ([[OPS275]] D14): each is applied, then its tracker must hold every shipped migration before the next step.
        // `redeploy` ([[OPS487]] D2) touches only a database with something pending, and accepts `ahead` (unknown migrations are left as they are).
        const targets: { binding: 'DB' | 'CONTROL_DB'; label: string; expected: string[]; pending: string[] }[] = [
          {
            binding: 'CONTROL_DB' as const,
            label: ' control',
            expected: g.control.expected,
            pending: g.control.pending,
          },
          { binding: 'DB' as const, label: ' crm', expected, pending: g.pending },
        ]
        for (const t of targets) {
          if ((redeploy || deployCmd) && t.pending.length === 0) continue
          step = `migrate${t.label}`
          const m = wrangler(configPath, migrateArgs(configPath, t.binding))
          if (m.status !== 0)
            throw new StepFailure(step, `wrangler d1 migrations apply failed (exit ${m.status ?? 'none'}): ${tail(m)}`)
          deps.out(`${step}: applied`)
          step = `tracker check${t.label}`
          let after: string[] | null
          try {
            after = readTrackerAt(configPath, g.secrets, deps, t.binding)
          } catch (e) {
            throw new StepFailure(step, e instanceof Error ? e.message : 'unreadable')
          }
          const status = statusOf(after, t.expected)
          if (!(status === 'current' || (redeploy && status === 'ahead')))
            throw new StepFailure(
              step,
              `after the migrations the ${t.binding === 'DB' ? '' : 'control '}database is ${status}, not ${redeploy ? 'current or ahead' : 'current'}: not deploying`,
            )
          deps.out(`${step}: ${status}`)
        }
        // [[CORE543]] D30: the core migrations never touch a `__c` table, so the planned statements run after them and before the deploy; idempotent DDL, so a failed run is planned again from the live schema; the apply is atomic, and the resume of a `<key>__hold` table found at plan time is a safety net ([[CORE1062]] D5 as amended).
        if (remote !== null && remote.plan.statements.length > 0) {
          step = 'apply'
          const file = join(dirname(configPath), 'schema-file.sql')
          writeFileSync(file, statementsFile(remote.plan.statements))
          const a = wrangler(configPath, ['d1', 'execute', 'DB', '--remote', '--file', file, '-c', configPath])
          if (a.status !== 0)
            throw new StepFailure('apply', `wrangler d1 execute --file failed (exit ${a.status ?? 'none'}): ${tail(a)}`)
          deps.out(`apply: ${remote.plan.statements.length} statement(s) applied`)
          for (const d of remote.plan.dropped) deps.out(`apply: dropped ${dropText(d)}`)
          for (const k of remote.plan.resumed) deps.out(`apply: resumed ${k} (an interrupted rebuild finished)`)
          for (const r of remote.plan.rebuilt) deps.out(`apply: rebuilt ${rebuildText(r)}`)
        }
        // [[DX1052]] D7: the automations Worker is uploaded before the instance Worker, which is bound to it; a failure stops the run here, and the run's key is revoked at its end.
        if (automations !== null) {
          step = 'automations'
          try {
            uploadShared(automations as Prepared, progress)
          } catch (e) {
            const at = progress.at
            throw new StepFailure(
              `automations: ${at?.name ?? '?'}: ${at?.step ?? 'start'}`,
              progress.redact(e instanceof Error ? e.message : 'failed'),
              `the instance Worker was not deployed: run vibase-server ${mode} again`,
            )
          }
        }
        step = 'deploy'
        const d = wrangler(configPath, deployArgs(manifest.version, manifest.commit, configPath, g.worker!.digest))
        if (d.status !== 0)
          throw new StepFailure(
            'deploy',
            `wrangler deploy failed (exit ${d.status ?? 'none'}): ${redact(deployFailure(d))}`,
          )
        deps.out(`deploy: ${manifest.version} uploaded`)
        putInstanceKeys(configPath)
        // [[OPS927]] D6: the committed file is written after the last deploy succeeded, never before it.
        // [[OPS1044]] D2: a button clone is never written to.
        if (!inMemory)
          committedLines = syncCommitted(g.folder.dir, deps.packageDir, settings, drift.overrides, drift.write)
      },
    )

    step = 'verify'
    const accept = redeploy ? ['ahead', 'current'] : ['current']
    const seen = await verify(url, manifest.version, accept, deps, undefined, deps.out, manifest.commit, {
      digest: runDigest(schemaFileRun),
    })
    if (seen !== null)
      throw new StepFailure(
        'verify',
        `${url}/health did not show version ${manifest.version} (commit ${manifest.commit}) with migrations ${accept.join(' or ')} within ${VERIFY_BOUND_MS / 1000}s (${seen})${seen.startsWith('no answer') ? `; ${dnsHint(url, `vibase-server status`)}` : ''}`,
      )
    deps.out(`verify: ${url}/health is at ${manifest.version}`)

    step = 'smoke'
    const results = await keylessChecks(url, manifest.version, accept, deps.fetch)
    for (const r of results)
      deps.out(
        `${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok || r.detail === undefined ? '' : ` ${JSON.stringify(r.detail)}`}`,
      )
    const bad = results.filter((r) => !r.ok)
    if (bad.length > 0)
      throw new StepFailure('smoke', `${bad.length} check(s) failed: ${bad.map((b) => b.name).join('; ')}`)
    // [[CORE931]] P2: the deploy created the `JOBS` Workflow under the name its config carried (the recorded one, or the derived one for a record from before the field); the record keeps it from now on.
    if (settings.jobs_workflow === undefined && !inMemory) {
      try {
        recordJobsWorkflow(g.settingsPath, jobsWorkflowName(settings.env))
        rewritten = true
      } catch (e) {
        deps.out(
          `note: could not record jobs_workflow in ${g.settingsPath} (${redact(e instanceof Error ? e.message : 'failed')}): the derived name is used until it is recorded`,
        )
      }
    }
    // [[OPS732]] D10: only here, after deploy, verify and smoke: until then a connected repository may be the only working way to deploy.
    if (
      !inMemory &&
      settings.repo_notice === true &&
      showRepoNotice(settings.worker, g.settingsPath, (l) => heldNotice.push(l), redact)
    )
      rewritten = true
    // 1016.18: the bookkeeping of the deploy is done before the automations, so a failure of one cannot leave it undone (the rerun finds the server current and never records it).
    // [[DX1015]] D10: after verify and smoke, so no automation is sent to a server that did not come up.
    await runAutomations()
    deps.out(`${redeploy ? 'redeployed' : deployCmd ? 'deployed' : 'upgraded'} ${settings.env} to ${manifest.version}`)
    // [[DX956]] D4: `--schema` deployed for this run only and recorded nothing, so the folder's file is what the next plain run would apply.
    if (override !== null && (folderRun === null || folderRun.digest !== override.digest))
      deps.out(
        `note: ${override.path} was deployed for this run only; vibase.schema.json in the instance folder differs${folderRun === null ? ' (it is missing)' : ''} and was not changed: update it, or the next ${redeploy ? 'run' : 'upgrade'} applies the folder's file`,
      )
    for (const l of heldNotice) deps.out(l)
    // [[DX956]] D2: the folder's `vibase.json` was rewritten; the owner commits it.
    // [[OPS927]] D6: the committed file's lines sit beside `vibase.json`'s, before it.
    for (const l of committedLines) deps.out(l)
    if (rewritten) deps.out(COMMIT_LINE)
    return EXIT_DONE
  } catch (e) {
    if (!began) {
      if (!isRefusal(e)) throw e
      deps.err(`vibase-server ${mode}: ${e.message}`)
      return EXIT_REFUSED
    }
    const detail = e instanceof StepFailure ? e.message : e instanceof Error ? redact(e.message) : 'failed'
    deps.err(
      `vibase-server ${mode}: ${e instanceof StepFailure ? e.step : step} failed: ${detail} (${e instanceof StepFailure && e.hint !== undefined ? e.hint : `the instance may be partly ${redeploy ? 'deployed' : 'upgraded'}: run \`vibase-server status\` to see where it is, then run ${mode} again`})`,
    )
    // [[OPS927]] D6: a file the deploy wrote is announced even when a later step failed.
    for (const l of heldNotice) deps.out(l)
    for (const l of committedLines) deps.out(l)
    if (rewritten) deps.out(COMMIT_LINE)
    return EXIT_FAILED
  } finally {
    await releaseKey()
  }
}

/** Polls `/health` until the package's version shows with an accepted migrations status, and its commit too when `commit` is given and `/health` reports one ([[OPS487]] D5); bounded, on the injected clock. `null` when it did, else what was last seen. */
export async function verify(
  url: string,
  version: string,
  accept: readonly string[],
  deps: InstanceDeps,
  startedAt?: number,
  /** One line per poll ([[GH442]] item 1). */
  progress?: (line: string) => void,
  /** The package's commit. A `/health` that reports none is judged on the version alone, as before. */
  commit?: string,
  /** [[CORE543]] P4: the digest this run attached (`null`: none). `/health.schema` must equal it; absent, the schema file is not judged (`setup`). */
  schemaFile?: { digest: string | null },
): Promise<string | null> {
  let dnsFailed = false
  const host = new URL(url).host
  type Seen = { version?: string; migrations?: string; commit?: string; schemaFile: LiveSchemaFile }
  const read = async (): Promise<Seen | null> => {
    dnsFailed = false
    try {
      const res = await deps.fetch(`${url}/health`, {
        method: 'GET',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(15_000),
      })
      if (res.status !== 200) return null
      const j = (await res.json()) as { version?: unknown; commit?: unknown; migrations?: { status?: unknown } }
      return {
        schemaFile: liveSchemaFileOf(j),
        commit: typeof j.commit === 'string' ? j.commit : undefined,
        version: typeof j.version === 'string' ? j.version : undefined,
        migrations: typeof j.migrations?.status === 'string' ? j.migrations.status : undefined,
      }
    } catch (e) {
      // [[OPS496]] D6: the last failure's cause is kept, so a final "no answer" can say the name did not resolve.
      dnsFailed = isDnsFailure(e)
      return null
    }
  }
  const ready = (h: Seen | null) =>
    h !== null &&
    (schemaFile === undefined || schemaFileMatch(h.schemaFile, schemaFile.digest)) &&
    h.version === version &&
    (commit === undefined || h.commit === undefined || sameCommit(h.commit, commit)) &&
    h.migrations !== undefined &&
    accept.includes(h.migrations)
  let h = await read()
  // `setup` passes the instant its verify step began, so the health wait and discovery share one bound ([[OPS308]] P2); `upgrade` measures from here as before.
  const start = startedAt ?? deps.now()
  while (!ready(h) && deps.now() - start < VERIFY_BOUND_MS) {
    progress?.(waitLine(deps.now() - start))
    await deps.sleep(VERIFY_INTERVAL_MS)
    h = await read()
  }
  return ready(h)
    ? null
    : h === null
      ? dnsFailed
        ? `no answer (DNS: ${host} does not resolve)`
        : 'no answer'
      : `version ${h.version ?? '?'}, commit ${h.commit ?? 'none'}, migrations ${h.migrations ?? '?'}${schemaFile === undefined ? '' : `, ${liveSchemaFileLine(h.schemaFile)}`}`
}
