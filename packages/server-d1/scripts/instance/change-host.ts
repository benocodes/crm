// `vibase-server change-host --api-host <host>` ([[OPS723]] D6, D8; planner P1 to P3): moves a deployed instance to another custom domain and changes nothing else. The host rules are
// setup's (`resolveHost`, `moveLines`, `oldDomainManual`, the zone check of `preflight`), the new vars are what setup's desired settings derive from the host, the verify is `upgrade`'s `/health`
// poll followed by setup's verify step. It deploys only the build that is already live, with the live schema (D8). It reads no owner and leaves [[OPS732]] D10's notice alone.
// Exit 0: done, nothing to do, dry run complete or declined; 2: refused, nothing written; 3: failed after the deploy began.
import { dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { statusOf } from '../remote.js'
import { apiHostProblem, buildSetupOptions } from '../setup/args.js'
import { GOOGLE_SECRET_NAMES, providerFromVars, type AuthProvider } from '../setup/better-auth.js'
import { isWorkersDevHost, moveLines, oldDomainManual, resolveHost } from '../setup/host.js'
import { preflight } from '../setup/steps.js'
import type { Credentials, SetupOptions } from '../setup/types.js'
import { dnsHint } from '../setup/verify-better-auth.js'
import { readWorkerSettings } from './cf-api.js'
import { loadFolderConfig, syncCommitted } from './committed-config.js'
import { checkDriftFlags, planDrift } from './worker-drift.js'
import { withGeneratedConfig } from './config.js'
import { deployFailure, prepareWorker } from './worker-build.js'
import { childEnv, databasesCurrent, runGate, sameCommit, type GateOutcome } from './gate.js'
import { ABORT_LINE, confirmProceed } from './prompt.js'
import { runDigest, schemaFileLine, schemaFileMatch, type SchemaFileRun } from './schema-file.js'
import { findInstanceFolder, folderSchemaRun, secretsPathFor } from './folder.js'
import { loadSecrets, parseDotenv, type Secrets } from './secrets.js'
import { COMMIT_LINE, loadSettings, recordHostMove } from './settings.js'
import { desiredSettings, STEPS, type SetupCtx } from './setup-steps.js'
import { row } from './setup.js'
import { ensureSharedWorker } from './automations/install-worker.js'
import { InstanceRefusal, isRefusal, type InstanceDeps, type InstanceSettings, type RunResult } from './types.js'
import { deployArgs, EXIT_DONE, EXIT_FAILED, EXIT_REFUSED, VERIFY_BOUND_MS, verify } from './upgrade.js'

const USAGE =
  'usage: vibase-server change-host --api-host <host> [--dry-run] [--yes] [--adopt-drift | --discard-drift] [--allow-dirty] [--secrets-file <path>]'

/** [[DX1054]] 1054.4: what `change-host` says of the automations Worker, which it never re-uploads (its `VIBASE_URL` is in the digest, so the next run that uploads is `redeploy` or `upgrade`). */
export const automationsHostLine = (from: string, to: string): string =>
  `automations: the automations Worker is not uploaded by this command and still calls ${from} (not ${to}) until the next vibase-server redeploy or upgrade`
const vibaseUrlOf = (host: string): string => `https://${host}`

interface Args {
  env: string
  host: string
  settingsPath: string
  secretsPath: string
  dryRun: boolean
  yes: boolean
}

/** The flags as typed; the instance folder, and with it the env and the paths, is found after they are judged ([[DX956]] D1, D11). */
type Flags = {
  host: string
  secretsFlag: string | undefined
  dryRun: boolean
  yes: boolean
  adopt: boolean
  discard: boolean
}

function parse(argv: string[]): Flags {
  let values: Record<string, string | boolean | undefined>
  try {
    values = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        'api-host': { type: 'string' },
        // Accepted only to be refused by name.
        'workers-dev': { type: 'boolean' },
        'secrets-file': { type: 'string' },
        'dry-run': { type: 'boolean' },
        yes: { type: 'boolean', short: 'y' },
        'adopt-drift': { type: 'boolean' },
        'discard-drift': { type: 'boolean' },
      },
    }).values as typeof values
  } catch (e) {
    throw new InstanceRefusal(`${e instanceof Error ? e.message : 'bad arguments'}; ${USAGE}`)
  }
  const again = 'vibase-server change-host --api-host <custom host>'
  if (values['workers-dev'] === true)
    throw new InstanceRefusal(
      `--workers-dev: change-host moves to a custom domain; moving back to workers.dev is not offered: ${again}`,
    )
  checkDriftFlags(values['adopt-drift'] === true, values['discard-drift'] === true, USAGE)
  const host = values['api-host'] as string | undefined
  if (host === undefined) throw new InstanceRefusal(`--api-host <host> is required; ${USAGE}`)
  if (isWorkersDevHost(host))
    throw new InstanceRefusal(
      `--api-host ${host}: change-host moves to a custom domain; a workers.dev host is not offered as a target: ${again}`,
    )
  const hostProblem = apiHostProblem(host)
  if (hostProblem) throw new InstanceRefusal(`${hostProblem}: ${again}`)
  return {
    host,
    secretsFlag: values['secrets-file'] as string | undefined,
    dryRun: values['dry-run'] === true,
    yes: values.yes === true,
    adopt: values['adopt-drift'] === true,
    discard: values['discard-drift'] === true,
  }
}

/** setup's own options for a move of this record: the recorded names and provider, the new host, and the move acknowledged. */
function moveOptions(args: Args, record: InstanceSettings, provider: AuthProvider): SetupOptions {
  return buildSetupOptions(
    {
      env: args.env,
      'api-host': args.host,
      'change-host': true,
      auth: provider,
      'worker-name': record.worker,
      'd1-name': record.d1.name,
      'control-d1-name': record.control_d1!.name,
      'r2-name': record.r2_bucket,
    },
    () => ({
      provider,
      where: args.settingsPath,
      host: { apiHost: record.api_host, workersDev: record.workers_dev === true },
    }),
  )
}

/** D8's build gate: the state in which `status` exits 0 (the same two judgements it makes). Returns what is wrong, or `null`. */
function buildProblem(g: GateOutcome): string | null {
  const { version, commit } = g.manifest
  if (g.live.version !== version || !sameCommit(g.live.commit, commit))
    return `the live Worker runs version ${g.live.version} (commit ${g.live.commit ?? 'unknown'}), not this package's ${version} (${commit})`
  const crm = statusOf(
    g.applied,
    g.manifest.migrations.map((m) => m.name),
  )
  if (!databasesCurrent(g, crm))
    return `the databases' migrations are not current (crm ${crm}, ${g.control.pending.length} control migration(s) pending)`
  return null
}

/** D8's schema rule, `upgrade`'s and not setup's: the recorded file goes with the deploy only when it is what the Worker serves now. */
function liveSchemaRun(g: GateOutcome): SchemaFileRun | null {
  const fix =
    'put the file that should be live in the instance folder as vibase.schema.json (vibase-server redeploy applies it)'
  let run: SchemaFileRun | null = null
  try {
    run = folderSchemaRun(g.folder)
  } catch (e) {
    if (!isRefusal(e)) throw e
    throw new InstanceRefusal(`${e.message}: ${fix}`)
  }
  if (!schemaFileMatch(g.live.schemaFile, runDigest(run)))
    throw new InstanceRefusal(
      `change-host keeps the live schema, and this machine cannot attach it (${schemaFileLine(g.live.schemaFile, run)}): ${fix}, then run change-host again`,
    )
  return run
}

/** Whether Google sign-in is on: the pair in the secrets file (as setup judges it) or on the Worker (a linked machine's file may not hold it). */
async function googleSignIn(creds: Credentials, worker: string, secrets: Secrets, f: typeof fetch): Promise<boolean> {
  const file = parseDotenv(secrets.text)
  if (GOOGLE_SECRET_NAMES.every((n) => file[n])) return true
  const live = await readWorkerSettings(creds, worker, f).catch(() => null)
  return GOOGLE_SECRET_NAMES.every((n) => live?.secrets.includes(n) === true)
}

export async function runChangeHost(argv: string[], deps: InstanceDeps): Promise<number> {
  const say = (l: string) => deps.out(l)
  let redact = (t: string): string => t
  /** Set once the deploy begins; from then on a failure is exit 3. */
  let began: { step: string; hint: string } | null = null
  /** What is printed last once the deploy succeeded, whatever happens after it. */
  let closing: string[] = []
  /** The folder's `vibase.json` was rewritten ([[DX956]] D2). */
  let recorded = false
  let committedLines: string[] = []
  try {
    const flags = parse(argv)
    // The settings refusals are every command's: an init-written file, or a record with no control database, names `setup`.
    const folder = findInstanceFolder(deps)
    const record = loadSettings(folder.settingsPath)
    // [[OPS927]] D5, D7: the overrides and the edit check come before any network call (the gate below checks again).
    const folderConfig = loadFolderConfig(folder.dir, deps.packageDir, record, true)
    // [[CHN1068]] D6, D7: the folder's connectors are read and the Worker built before any network call: a bad folder refuses with nothing changed.
    const worker = prepareWorker(deps, folder.dir, record.env)
    const args: Args = {
      env: record.env,
      host: flags.host,
      settingsPath: folder.settingsPath,
      secretsPath: secretsPathFor(folder, record.env, flags.secretsFlag, deps),
      dryRun: flags.dryRun,
      yes: flags.yes,
    }
    const provider = providerFromVars(record.vars, args.settingsPath)
    if (provider === 'clerk')
      throw new InstanceRefusal(
        `${args.settingsPath} records a Clerk instance, which change-host does not move (its production domain is Clerk dashboard state): it stays on ${record.api_host} (check it with vibase-server status)`,
      )
    // setup's host resolution: no move means the recorded host. A custom host needs no read, so nothing but the record has been read here (P2).
    const opts = await resolveHost(moveOptions(args, record, provider), { accountId: '', apiToken: '' }, deps.fetch)
    if (opts.move === undefined) {
      say(`plan: nothing to do, the instance is recorded on ${args.host} (check it with vibase-server status)`)
      return EXIT_DONE
    }
    const secrets = loadSecrets(args.secretsPath, deps.env)
    redact = secrets.redact
    const creds = { accountId: secrets.CLOUDFLARE_ACCOUNT_ID, apiToken: secrets.CLOUDFLARE_API_TOKEN }
    const zone = await preflight({ creds, opts, deps })
    if (zone.status === 'fail')
      throw new InstanceRefusal(
        `${zone.detail}\n${(zone.lines ?? []).map((l) => `  ${l}`).join('\n')}\nfix this, then run vibase-server change-host --api-host ${args.host} again`,
      )
    // P3: the gate reads the recorded host, where the instance is live.
    const g = await runGate({ secretsPath: args.secretsPath }, deps)
    const { manifest } = g
    const wrongBuild = buildProblem(g)
    if (wrongBuild !== null)
      throw new InstanceRefusal(
        `${wrongBuild}: change-host deploys only the build that is already live: run vibase-server upgrade first (or vibase-server redeploy for another build of the same version, or an older one)`,
      )
    const schema = liveSchemaRun(g)

    // The vars setup derives from the host are those its desired settings give differently for the two hosts; every other recorded var stays.
    const hasGmail = Boolean(record.vars.GOOGLE_CLIENT_ID)
    const ctxFor = (apiHost: string): SetupCtx => ({
      opts: { ...opts, apiHost },
      deps: { ...deps, readConfigText: () => JSON.stringify({ env: { [args.env]: { vars: record.vars } } }) },
      manifest,
      secrets,
      creds,
      settingsPath: args.settingsPath,
      secretsPath: args.secretsPath,
      existing: record,
      // No secret is put: verify looks for what the instance already needs, `AUTH_SECRET` and, with Gmail recorded, its secrets.
      gmail: hasGmail ? { secrets: {}, vars: { PUBLIC_BASE_URL: `https://${apiHost}` }, file: args.secretsPath } : null,
      betterAuth: provider === 'better-auth' ? { file: args.secretsPath } : undefined,
      instanceKeys: null,
      pending: false,
      wrote: false,
      extraMasks: [],
    })
    const before = desiredSettings(ctxFor(record.api_host)).vars
    const rewritten = Object.entries(desiredSettings(ctxFor(args.host)).vars).filter(([k, v]) => before[k] !== v)
    const moved: InstanceSettings = {
      ...record,
      api_host: args.host,
      vars: { ...record.vars, ...Object.fromEntries(rewritten) },
    }
    const url = `https://${args.host}`

    say(`package: vibase-server/${manifest.version} (${manifest.commit})`)
    say(`instance: ${args.env} at https://${record.api_host} (worker ${record.worker}, settings ${args.settingsPath})`)
    say(`live: version ${g.live.version}, commit ${g.live.commit}`)
    const google = provider === 'better-auth' && (await googleSignIn(creds, record.worker, secrets, deps.fetch))
    for (const l of moveLines(opts.move.from, args.host, google, hasGmail)) say(l)
    say(schemaFileLine(g.live.schemaFile, schema))
    say(
      `plan: deploy ${manifest.version} (${manifest.commit}) on ${args.host}, then record ${['api_host', ...rewritten.map(([k]) => `vars.${k}`)].join(', ')}`,
    )
    // [[DX1054]] 1054.4: this deploy is the instance Worker alone, so the automations Worker keeps the host it was uploaded with.
    const automationsLine = automationsHostLine(vibaseUrlOf(record.api_host), args.host)
    // [[DX1054]] 1054.10, 1054.11: Cloudflare refuses an instance Worker bound to an absent one, so a missing automations Worker is created (empty, never replacing one) before the deploy; the plan reads for it.
    const ensureOptions = (dryRun: boolean) => ({
      deps,
      creds,
      env: record.env,
      origin: `https://${args.host}`,
      dryRun,
      run: (a: string[], cwd: string) => deps.runWrangler(a, { cwd, env: childEnv(deps, secrets) }),
      tail: (r: RunResult) => redact((r.stderr.trim() || r.stdout.trim()).slice(-400)),
    })
    const planned = await ensureSharedWorker(ensureOptions(true))
    if (planned.kind === 'failed') throw new InstanceRefusal(planned.detail)
    const createLine = `automations: ${planned.worker} does not exist: this command creates it, empty, before the instance deploy (a Worker bound to a missing one is refused)`
    if (planned.kind === 'would-create') say(createLine)
    say(automationsLine)
    // setup makes no DNS or custom-domain delete call, so a custom domain the move leaves behind is the operator's to detach.
    const manual =
      opts.move.fromMode === 'custom' ? ['manual:', `  ${oldDomainManual(record.api_host, 'change-host')}`] : []
    // [[OPS960]] D8, D9: the deploy runs over the live Worker; a setting changed outside the folder is refused (also on a dry run) until adopted or discarded.
    const drift = await planDrift({
      folderDir: folder.dir,
      packageDir: deps.packageDir,
      settings: moved,
      overrides: folderConfig.overrides,
      creds,
      fetch: deps.fetch,
      adopt: flags.adopt,
      discard: flags.discard,
      build: Boolean(deps.env.WORKERS_CI),
    })
    for (const l of drift.lines) say(l)
    if (args.dryRun) {
      for (const l of manual) say(l)
      say('dry run: nothing was changed')
      return EXIT_DONE
    }
    if (!(await confirmProceed(deps, args.yes))) {
      say(ABORT_LINE)
      return EXIT_DONE
    }

    const again = `vibase-server change-host --api-host ${args.host}`
    const status = 'vibase-server status'
    began = {
      step: 'deploy',
      hint: `${args.settingsPath} is unchanged, still on ${record.api_host}: run ${again} again`,
    }
    const made = await ensureSharedWorker(ensureOptions(false))
    if (made.kind === 'failed') throw new Error(made.detail)
    if (made.kind === 'created') say(`automations: created the empty automations Worker ${made.worker}`)
    const d = withGeneratedConfig(
      {
        packageDir: deps.packageDir,
        settings: moved,
        tmpRoot: deps.tmpRoot,
        schemaFile: schema?.bytes,
        overrides: drift.overrides,
        workerBundle: worker.bundle,
        connectorWorkflows: worker.workflows,
      },
      (configPath) =>
        deps.runWrangler(deployArgs(manifest.version, manifest.commit, configPath, worker.digest), {
          cwd: dirname(configPath),
          env: childEnv(deps, secrets),
        }),
    )
    if (d.status !== 0)
      throw new Error(`wrangler deploy failed (exit ${d.status ?? 'none'}): ${redact(deployFailure(d))}`)
    say(`deploy: ${manifest.version} uploaded`)
    // [[OPS927]] D6: after the deploy succeeded, with the moved host's routes.
    committedLines = syncCommitted(folder.dir, deps.packageDir, moved, drift.overrides, drift.write)
    closing = [
      ...manual,
      ...(made.kind === 'created'
        ? [`automations: ${made.worker} was created, empty, before the instance deploy`]
        : []),
      automationsLine,
      `It can take a few minutes for DNS to propagate before ${url} is reachable.`,
    ]

    // P1: the record changes only now, after the deploy succeeded.
    began = {
      step: 'record',
      hint: `${args.host} is deployed but ${args.settingsPath} could not be written: set api_host to ${args.host} in it (and ${rewritten.map(([k]) => `vars.${k}`).join(', ') || 'no var'}), then run ${status}`,
    }
    recordHostMove(args.settingsPath, moved.api_host, moved.vars)
    recorded = true

    const deployed = `${args.host} is deployed and ${args.settingsPath} records it: run ${status} to see where it is`
    began = { step: 'verify', hint: deployed }
    const seen = await verify(url, manifest.version, ['current'], deps, undefined, say, manifest.commit, {
      digest: runDigest(schema),
    })
    if (seen !== null)
      throw new Error(
        `${url}/health did not show version ${manifest.version} (commit ${manifest.commit}), its schema and current migrations within ${VERIFY_BOUND_MS / 1000}s (${seen})${seen.startsWith('no answer') ? `; ${dnsHint(url, status)}` : ''}`,
      )
    const checked = await STEPS.verify({ ...ctxFor(args.host), current: moved })
    if (checked.status === 'fail') throw new Error(checked.detail)
    say(row(checked))
    say(`changed the host of ${args.env} to ${args.host}`)
    for (const l of committedLines) say(l)
    for (const l of closing) say(l)
    // [[DX956]] D2: the folder's `vibase.json` was rewritten; the last line says so.
    say(COMMIT_LINE)
    return EXIT_DONE
  } catch (e) {
    if (began === null) {
      if (!isRefusal(e)) throw e
      deps.err(`vibase-server change-host: ${redact(e.message)}`)
      return EXIT_REFUSED
    }
    deps.err(
      `vibase-server change-host: ${began.step} failed: ${redact(e instanceof Error ? e.message : 'failed')} (${began.hint})`,
    )
    for (const l of committedLines) say(l)
    for (const l of closing) say(l)
    if (recorded) say(COMMIT_LINE)
    return EXIT_FAILED
  }
}
