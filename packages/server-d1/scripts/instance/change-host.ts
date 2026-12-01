// `vibase-server change-host --env <name> --api-host <host>` ([[OPS723]] D6, D8; planner P1 to P3): moves a deployed instance to another custom domain and changes nothing else. The host rules are
// setup's (`resolveHost`, `moveLines`, `oldDomainManual`, the zone check of `preflight`), the new vars are what setup's desired settings derive from the host, the verify is `upgrade`'s `/health`
// poll followed by setup's verify step. It deploys only the build that is already live, with the live schema (D8). It reads no owner and leaves [[OPS732]] D10's notice alone.
// Exit 0: done, nothing to do, dry run complete or declined; 2: refused, nothing written; 3: failed after the deploy began.
import { dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { statusOf } from '../remote.js'
import { apiHostProblem, buildSetupOptions, envNameProblem } from '../setup/args.js'
import { GOOGLE_SECRET_NAMES, providerFromVars, type AuthProvider } from '../setup/better-auth.js'
import { isWorkersDevHost, moveLines, oldDomainManual, resolveHost } from '../setup/host.js'
import { preflight } from '../setup/steps.js'
import type { Credentials, SetupOptions } from '../setup/types.js'
import { dnsHint } from '../setup/verify-better-auth.js'
import { readWorkerSettings } from './cf-api.js'
import { withGeneratedConfig } from './config.js'
import { childEnv, databasesCurrent, runGate, sameCommit, type GateOutcome } from './gate.js'
import { ABORT_LINE, confirmProceed } from './prompt.js'
import { loadSchemaFile, runDigest, schemaFileLine, schemaFileMatch, type SchemaFileRun } from './schema-file.js'
import { defaultSecretsPath, loadSecrets, parseDotenv, type Secrets } from './secrets.js'
import { defaultSettingsPath, loadSettings, recordHostMove } from './settings.js'
import { desiredSettings, STEPS, type SetupCtx } from './setup-steps.js'
import { row } from './setup.js'
import { InstanceRefusal, isRefusal, type InstanceDeps, type InstanceSettings } from './types.js'
import { deployArgs, EXIT_DONE, EXIT_FAILED, EXIT_REFUSED, VERIFY_BOUND_MS, verify } from './upgrade.js'

const USAGE =
  'usage: vibase-server change-host --env <name> --api-host <host> [--dry-run] [--yes] [--settings <path>] [--secrets-file <path>]'

interface Args {
  env: string
  host: string
  settingsPath: string
  secretsPath: string
  dryRun: boolean
  yes: boolean
}

function parse(argv: string[], deps: InstanceDeps): Args {
  let values: Record<string, string | boolean | undefined>
  try {
    values = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        env: { type: 'string' },
        'api-host': { type: 'string' },
        // Accepted only to be refused by name.
        'workers-dev': { type: 'boolean' },
        settings: { type: 'string' },
        'secrets-file': { type: 'string' },
        'dry-run': { type: 'boolean' },
        yes: { type: 'boolean', short: 'y' },
      },
    }).values as typeof values
  } catch (e) {
    throw new InstanceRefusal(`${e instanceof Error ? e.message : 'bad arguments'}; ${USAGE}`)
  }
  const env = values.env as string | undefined
  if (!env) throw new InstanceRefusal(`--env <name> is required; ${USAGE}`)
  const envProblem = envNameProblem(env)
  if (envProblem) throw new InstanceRefusal(`${envProblem}; ${USAGE}`)
  const again = `vibase-server change-host --env ${env} --api-host <custom host>`
  if (values['workers-dev'] === true)
    throw new InstanceRefusal(
      `--workers-dev: change-host moves to a custom domain; moving back to workers.dev is not offered: ${again}`,
    )
  const host = values['api-host'] as string | undefined
  if (host === undefined) throw new InstanceRefusal(`--api-host <host> is required; ${USAGE}`)
  if (isWorkersDevHost(host))
    throw new InstanceRefusal(
      `--api-host ${host}: change-host moves to a custom domain; a workers.dev host is not offered as a target: ${again}`,
    )
  const hostProblem = apiHostProblem(host)
  if (hostProblem) throw new InstanceRefusal(`${hostProblem}: ${again}`)
  return {
    env,
    host,
    settingsPath: (values.settings as string | undefined) ?? defaultSettingsPath(deps.env, deps.homedir, env),
    secretsPath: (values['secrets-file'] as string | undefined) ?? defaultSecretsPath(deps.env, deps.homedir, env),
    dryRun: values['dry-run'] === true,
    yes: values.yes === true,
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
  const fix = `run vibase-server redeploy --env ${g.settings.env} --schema <path> with the file that should be live`
  let run: SchemaFileRun | null = null
  if (g.settings.schema !== undefined) {
    try {
      run = loadSchemaFile(g.settings.schema)
    } catch (e) {
      if (!isRefusal(e)) throw e
      throw new InstanceRefusal(`${e.message}: ${fix}`)
    }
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
  try {
    const args = parse(argv, deps)
    // The settings refusals are every command's: an init-written file, or a record with no control database, names `setup`.
    const record = loadSettings(args.settingsPath, args.env)
    const provider = providerFromVars(record.vars, args.settingsPath)
    if (provider === 'clerk')
      throw new InstanceRefusal(
        `${args.settingsPath} records a Clerk instance, which change-host does not move (its production domain is Clerk dashboard state): it stays on ${record.api_host} (check it with vibase-server status --env ${args.env})`,
      )
    // setup's host resolution: no move means the recorded host. A custom host needs no read, so nothing but the record has been read here (P2).
    const opts = await resolveHost(moveOptions(args, record, provider), { accountId: '', apiToken: '' }, deps.fetch)
    if (opts.move === undefined) {
      say(
        `plan: nothing to do, the instance is recorded on ${args.host} (check it with vibase-server status --env ${args.env})`,
      )
      return EXIT_DONE
    }
    const secrets = loadSecrets(args.secretsPath, deps.env, args.env)
    redact = secrets.redact
    const creds = { accountId: secrets.CLOUDFLARE_ACCOUNT_ID, apiToken: secrets.CLOUDFLARE_API_TOKEN }
    const zone = await preflight({ creds, opts, deps })
    if (zone.status === 'fail')
      throw new InstanceRefusal(
        `${zone.detail}\n${(zone.lines ?? []).map((l) => `  ${l}`).join('\n')}\nfix this, then run vibase-server change-host --env ${args.env} --api-host ${args.host} again`,
      )
    // P3: the gate reads the recorded host, where the instance is live.
    const g = await runGate({ envName: args.env, settingsPath: args.settingsPath, secretsPath: args.secretsPath }, deps)
    const { manifest } = g
    const wrongBuild = buildProblem(g)
    if (wrongBuild !== null)
      throw new InstanceRefusal(
        `${wrongBuild}: change-host deploys only the build that is already live: run vibase-server upgrade --env ${args.env} first (or vibase-server redeploy --env ${args.env} for another build of the same version, or an older one)`,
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
    // setup makes no DNS or custom-domain delete call, so a custom domain the move leaves behind is the operator's to detach.
    const manual =
      opts.move.fromMode === 'custom' ? ['manual:', `  ${oldDomainManual(record.api_host, 'change-host')}`] : []
    if (args.dryRun) {
      for (const l of manual) say(l)
      say('dry run: nothing was changed')
      return EXIT_DONE
    }
    if (!(await confirmProceed(deps, args.yes))) {
      say(ABORT_LINE)
      return EXIT_DONE
    }

    const again = `vibase-server change-host --env ${args.env} --api-host ${args.host}`
    const status = `vibase-server status --env ${args.env}`
    began = {
      step: 'deploy',
      hint: `${args.settingsPath} is unchanged, still on ${record.api_host}: run ${again} again`,
    }
    const d = withGeneratedConfig(
      { packageDir: deps.packageDir, settings: moved, tmpRoot: deps.tmpRoot, schemaFile: schema?.bytes },
      (configPath) =>
        deps.runWrangler(deployArgs(manifest.version, manifest.commit, configPath), {
          cwd: dirname(configPath),
          env: childEnv(deps, secrets),
        }),
    )
    if (d.status !== 0)
      throw new Error(
        `wrangler deploy failed (exit ${d.status ?? 'none'}): ${(d.stderr.trim() || d.stdout.trim()).slice(-400)}`,
      )
    say(`deploy: ${manifest.version} uploaded`)
    closing = [...manual, `It can take a few minutes for DNS to propagate before ${url} is reachable.`]

    // P1: the record changes only now, after the deploy succeeded.
    began = {
      step: 'record',
      hint: `${args.host} is deployed but ${args.settingsPath} could not be written: set api_host to ${args.host} in it (and ${rewritten.map(([k]) => `vars.${k}`).join(', ') || 'no var'}), then run ${status}`,
    }
    recordHostMove(args.settingsPath, moved.api_host, moved.vars)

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
    for (const l of closing) say(l)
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
    for (const l of closing) say(l)
    return EXIT_FAILED
  }
}
