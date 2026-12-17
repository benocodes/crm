// `vibase-server setup [flags]` ([[OPS210]] D17, D18, [[OPS232]] P1-P6, [[DX956]] D11): run in an instance folder, from an installed release package, one guarded run, resumable
// until the instance has an owner or a custom schema ([[OPS723]] D1), from nothing (or from an instance deployed from source) to a migrated, bootstrapped, deployed, verified instance. The steps are [[OPS65]]'s (D11 order) over the
// folder's vibase.json and the secrets file; `config:write` rewrites vibase.json and the run goes on. Exit 0: done, or the dry run is complete; 2: refused before the first step;
// 3: a step failed (named; no later step ran). Nothing here reads a repo path or the process environment.
import { readRelease, type ReleaseManifest } from '../../../release/src/manifest.js'
import { resolveTarget } from '../remote.js'
import { applyRecordedNames } from '../setup/names.js'
import { loadBetterAuth, providerFromVars } from '../setup/better-auth.js'
import { registerPending, resolveHost } from '../setup/host.js'
import { loadClerkKeys } from '../setup/clerk-keys.js'
import { GMAIL_SECRET_NAMES, GMAIL_VAR_NAMES, gmailOffLine, loadGmail } from '../setup/gmail.js'
import { loadInstanceKeys } from '../setup/instance-keys.js'
import { claimBlock } from '../setup/verify-better-auth.js'
import { CLERK_ONLY_STEPS, STEP_NAMES, type Credentials, type EnvFileProbe, type StepResult } from '../setup/types.js'
import { ABORT_LINE, confirmProceed } from './prompt.js'
import { readWorkerSettings, type WorkerSettings } from './cf-api.js'
import { compareSemver, parseSemver, noReleaseJson } from './gate.js'
import { findInstanceFolder, folderSchemaRun, secretsPathFor, type InstanceFolder } from './folder.js'
import { releaseVersion } from './folder-package.js'
import { isFile } from './schema-file.js'
import { loadSecrets } from './secrets.js'
import { loadFolderConfig } from './committed-config.js'
import { planDrift } from './worker-drift.js'
import { COMMIT_LINE, loadAnySettings } from './settings.js'
import { checkSetupFlags, parseInstanceSetupArgs, type InstanceFile } from './setup-args.js'
import { committedLinesOf, deployWanted, desiredSettings, installedState, STEPS, type SetupCtx } from './setup-steps.js'
import { installedRefusal } from './install-guard.js'
import { InstanceRefusal, isRefusal, type InitSettings, type InstanceDeps } from './types.js'
import { prepareWorker } from './worker-build.js'

export const EXIT_DONE = 0
export const EXIT_REFUSED = 2
export const EXIT_FAILED = 3

const USAGE =
  'usage: vibase-server setup [--api-host <host> | --workers-dev] [--auth better-auth|clerk|none] [--owner-email <e>] [--secrets-file <path>] [--dry-run] [--yes] [--adopt-drift | --discard-drift] [--allow-dirty] [flags]'
export const row = (r: StepResult) => `${r.status.padEnd(7)} ${r.step.padEnd(17)} ${r.detail}`

/** A step's failure that is a refusal (an unresolvable wrangler) before anything was written is a refusal, not a failed step. */
const refusalOf = (e: unknown, ctx: SetupCtx): Error | null => (isRefusal(e) && !ctx.wrote ? (e as Error) : null)

export async function runSetup(argv: string[], deps: InstanceDeps): Promise<number> {
  // Everything printed goes through the secrets' redaction, and through the operator key once it exists.
  const extraMasks: string[] = []
  let redactSecrets = (t: string): string => t
  const redact = (t: string): string => extraMasks.reduce((s, v) => s.split(v).join('***'), redactSecrets(t))
  const out = (l: string) => deps.out(redact(l))
  const err = (l: string) => deps.err(redact(l))
  let ctx: SetupCtx
  let yes = false
  let driftLines: string[] = []
  let manifest: ReleaseManifest
  try {
    let parsed: ReturnType<typeof parseInstanceSetupArgs>
    // [[DX956]] D1: the instance is the folder's; the removed flags are refused before the folder is looked for.
    let folder: InstanceFolder
    let onDisk: ReturnType<typeof loadAnySettings>
    try {
      checkSetupFlags(argv)
      folder = findInstanceFolder(deps)
      onDisk = loadAnySettings(folder.settingsPath, { allowNoControl: true })
      // [[OPS249]] D1: the provider the settings file already records wins; a differing --auth is refused here, before any step (exit 2).
      const path = folder.settingsPath
      const rec = onDisk.kind === 'full' ? onDisk.settings : null
      const file: InstanceFile = rec
        ? {
            kind: 'full',
            record: {
              provider: providerFromVars(rec.vars, path),
              where: path,
              host: { apiHost: rec.api_host, workersDev: rec.workers_dev === true },
            },
            ...(rec.owner_email ? { ownerEmail: rec.owner_email } : {}),
          }
        : { kind: 'init', init: (onDisk as { init: InitSettings }).init, where: path }
      parsed = parseInstanceSetupArgs(argv, onDisk.kind === 'full' ? onDisk.settings.env : onDisk.init.env, file)
    } catch (e) {
      if (!isRefusal(e)) throw e
      throw new InstanceRefusal(`${(e as Error).message}; ${USAGE}`)
    }
    const { opts: derived } = parsed
    yes = parsed.yes

    // (a) this is a built server package, before any network call or child process.
    const release = readRelease(deps.packageDir)
    if (release === null) throw new InstanceRefusal(noReleaseJson(deps.packageDir))
    manifest = release

    // (b) the secrets file (D10: mode refusal) and the settings file, if there is one.
    const secretsPath = secretsPathFor(folder, derived.env, parsed.secretsPath, deps)
    const secrets = loadSecrets(secretsPath, deps.env)
    redactSecrets = secrets.redact
    const settingsPath = folder.settingsPath
    const schemaRun = folderSchemaRun(folder)
    // [[OPS927]] D5, D7: the overrides (an off-list key is named as such), then the edit check, before any network call or child process. A first run has an init-shape record and cannot diff a file that is there.
    const folderConfig = loadFolderConfig(
      folder.dir,
      deps.packageDir,
      onDisk.kind === 'full' ? onDisk.settings : null,
      true,
    )
    const folderSchema = isFile(schemaRun) ? schemaRun!.path : undefined
    // [[CHN1068]] D6, D7: the folder's connectors are read and the Worker built before any network call: a bad folder refuses with nothing changed.
    const worker = prepareWorker(deps, folder.dir)
    // [[OPS501]] D3: a file init wrote is no record: the run is a new instance's, and `config:write` adopts the file.
    const existing = onDisk.kind === 'full' ? onDisk.settings : null
    const initWritten = onDisk.kind === 'init'
    // [[OPS276]]: the names the settings file records win over the derivation; a name flag that differs is refused before any step.
    const named = existing
      ? applyRecordedNames(
          derived,
          {
            workerName: existing.worker,
            d1Name: existing.d1.name,
            controlD1Name: existing.control_d1?.name,
            d1Id: existing.d1.id,
            controlD1Id: existing.control_d1?.id,
            r2Name: existing.r2_bucket,
          },
          settingsPath,
        )
      : derived
    // The target guard of every remote command ([[OPS4]] C4): a Worker named `vault` is the local-only top level.
    resolveTarget(
      {
        name: named.workerName,
        d1_databases: [
          { binding: 'DB', database_id: existing?.d1.id ?? '0f5a1c2e-3b4d-4e6f-8a9b-1c2d3e4f5a6b', remote: true },
        ],
      },
      named.env,
    )

    // [[OPS308]] P1, P3: the one host of this run, resolved before any write and before anything reads the base URL. The registration is a write: it comes after the question, in the step loop.
    const creds = { accountId: secrets.CLOUDFLARE_ACCOUNT_ID, apiToken: secrets.CLOUDFLARE_API_TOKEN }
    const opts = await resolveHost(named, creds, deps.fetch)

    // The Clerk and Gmail values come from the secrets file, judged by the source path's own rules.
    const probe: EnvFileProbe = { display: secretsPath, status: 'ok', text: secrets.text }
    const keys = opts.auth === 'clerk' ? loadClerkKeys(opts, { probeEnvFile: () => probe }, probe) : undefined
    const gmail = loadGmail(opts, probe)
    const instanceKeys = loadInstanceKeys(probe)
    // `--auth better-auth`: `AUTH_SECRET` and the optional Google pair from the same file ([[OPS249]] D3, D4), judged before any step.
    const betterAuth = loadBetterAuth(opts, secrets.text, secretsPath)

    // (c) P2: a live instance that is a newer release refuses before any write; no answer or a non-semver version (a source deploy) proceeds.
    // [[OPS496]] D4: the live build is read from the Worker's settings through the API, never from the host (a lookup before its record exists poisons the machine's DNS cache).
    // A missing Worker is no live instance; an unreadable one proceeds (verify names the refused read later).
    const liveSettings = await readLiveSettings(creds, opts.workerName, deps)
    const live = liveSettings?.plain.VERSION ?? null
    if (
      live !== null &&
      parseSemver(live) !== null &&
      parseSemver(manifest.version) !== null &&
      compareSemver(live, manifest.version) > 0
    ) {
      throw new InstanceRefusal(
        `the instance runs ${live} and this package is ${manifest.version}: the instance is newer, install a newer release (or run an older package's \`vibase-server redeploy\`)`,
      )
    }
    ctx = {
      opts,
      deps: { ...deps, readConfigText: () => JSON.stringify({ env: { [opts.env]: { vars: existing?.vars ?? {} } } }) },
      manifest,
      secrets,
      creds,
      settingsPath,
      ...(folderSchema === undefined ? {} : { folderSchemaPath: folderSchema }),
      folderDir: folder.dir,
      worker,
      overrides: folderConfig.overrides,
      initWritten,
      ...(onDisk.kind === 'init' && onDisk.init.transactional_email
        ? { initEmail: onDisk.init.transactional_email }
        : {}),
      secretsPath,
      existing,
      current: existing ?? undefined,
      keys,
      gmail,
      instanceKeys,
      betterAuth,
      pending: false,
      wrote: false,
      extraMasks,
    }
    // [[OPS723]] D1, D3: after every other refusal and before the question and every step (also on a dry run and whatever `--only` selects), a finished instance is refused.
    const installed = await installedState(ctx)
    if (installed !== null)
      throw new InstanceRefusal(
        installedRefusal(installed, {
          env: opts.env,
          provider: opts.auth,
          apiHost: opts.apiHost,
          worker: opts.workerName,
          record: existing,
          settingsPath,
          initWritten,
          paths: { secretsFile: parsed.secretsPath },
          version: releaseVersion(deps.packageDir),
        }),
      )
    // [[OPS960]] D8 to D10: a run that will deploy over an existing Worker checks it for settings changed outside the folder (exit 2 on an overridable one, also on a dry run, before any step); an unreadable
    // answer proceeds here as it does above. The overrides every wrangler call of the run carries are the adopted or seeded ones.
    if (liveSettings !== null && deployWanted(ctx, liveSettings)) {
      const drift = await planDrift({
        folderDir: folder.dir,
        packageDir: deps.packageDir,
        settings: ctx.current ?? desiredSettings(ctx),
        overrides: ctx.overrides ?? {},
        creds,
        fetch: deps.fetch,
        adopt: parsed.adoptDrift,
        discard: parsed.discardDrift,
        build: Boolean(deps.env.WORKERS_CI),
        live: liveSettings,
      })
      ctx.overrides = drift.overrides
      ctx.driftWrite = drift.write
      driftLines = drift.lines
    }
    if (live !== null && parseSemver(live) === null)
      out(`note: live version "${live}" is not a release version (a source deploy?): continuing`)
  } catch (e) {
    if (!isRefusal(e)) throw e
    err(`vibase-server setup: ${(e as Error).message}`)
    return EXIT_REFUSED
  }

  const { opts } = ctx
  const say = out
  const say2 = err
  say(`package: vibase-server/${manifest.version} (${manifest.commit})`)
  say(
    `setup: env ${opts.env}, auth ${opts.auth}, api host ${opts.apiHost}${opts.workersDev ? ' (workers.dev)' : ''}, settings ${ctx.settingsPath}${ctx.initWritten ? ' (written by init)' : ''}${opts.dryRun ? ' (dry run: reads only)' : ''}`,
  )
  for (const n of opts.hostNotes ?? []) say(n)
  for (const l of driftLines) say(l)
  if (ctx.keys)
    say(
      `clerk instance: ${ctx.keys.kind}${ctx.keys.kind === 'development' ? " (warning: a development instance is a test instance, with Clerk's user cap and dev-browser handshake)" : ''}, issuer ${ctx.keys.issuer}, keys from ${ctx.secretsPath}`,
    )
  say(
    ctx.gmail
      ? `gmail: on, from ${ctx.secretsPath}: secrets ${GMAIL_SECRET_NAMES.join(', ')}; vars ${Object.keys(
          ctx.gmail.vars,
        )
          .sort((a, b) => GMAIL_VAR_NAMES.indexOf(a as never) - GMAIL_VAR_NAMES.indexOf(b as never))
          .join(', ')}`
      : gmailOffLine(ctx.secretsPath, opts, 'vibase-server'),
  )
  if (ctx.betterAuth) {
    const b = ctx.betterAuth
    say(
      `better-auth: PUBLIC_BASE_URL https://${opts.apiHost}; AUTH_SECRET ${b.authSecret ? `from ${b.file}` : `not in ${b.file} (generated and written there when the Worker lacks it)`}; Google sign-in secrets ${b.google ? `from ${b.file}` : 'not set'}`,
    )
  }
  const selected = STEP_NAMES.filter(
    (s) =>
      (opts.only === undefined || opts.only.includes(s)) && (opts.auth === 'clerk' || !CLERK_ONLY_STEPS.includes(s)),
  )
  say(`steps: ${selected.join(', ')}`)
  // [[OPS493]] D4: the one question, after the header and the step list and before the first write (the subdomain registration and every step).
  if (!opts.dryRun && !(await confirmProceed(deps, yes))) {
    say(ABORT_LINE)
    return EXIT_DONE
  }
  const results: StepResult[] = []
  let registered = false
  for (const name of selected) {
    let r: StepResult
    try {
      // [[OPS308]] P3: the subdomain registration is the first write, after every refusal and once the preflight has passed.
      if (!registered && name !== 'preflight') {
        registered = true
        const note = await registerPending(opts, ctx.creds, deps.fetch)
        if (note) {
          ctx.wrote = true
          say(note)
        }
      }
      r = await STEPS[name](ctx)
    } catch (e) {
      const refusal = refusalOf(e, ctx)
      if (refusal) {
        say2(`vibase-server setup: ${refusal.message}`)
        return EXIT_REFUSED
      }
      r = { step: name, status: 'fail', detail: redact(e instanceof Error ? e.message : 'failed') }
    }
    if (!opts.dryRun && (r.status === 'create' || r.status === 'update')) ctx.wrote = true
    results.push(r)
    say(row(r))
    for (const l of r.lines ?? []) say(`        ${l}`)
    if (r.status === 'fail') break
  }
  const manual = [
    ...results.filter((r) => r.status === 'manual').map((r) => `${r.step}: ${r.detail}`),
    ...results.flatMap((r) => r.manual ?? []),
  ]
  if (manual.length > 0) {
    say('manual:')
    for (const m of manual) say(`  ${m}`)
  }
  const failed = results.find((r) => r.status === 'fail')
  const writtenRecord = () =>
    !opts.dryRun && results.some((r) => r.step === 'config:write' && (r.status === 'create' || r.status === 'update'))
  // [[GH442]] item 5, [[OPS496]] D5, P3: the closing block is the last output of a real run, whatever its outcome: the Claim block, or why there is no invitation, then the DNS line. Console only.
  const claim = () => {
    if (opts.dryRun) return
    const reset = 'vibase-server owner-reset'
    if (ctx.ownerInvitation)
      for (const l of claimBlock(
        ctx.ownerInvitation,
        `https://${opts.apiHost}`,
        `${reset} --email ${ctx.ownerInvitation.email}`,
      ))
        say(l)
    else if (opts.auth === 'better-auth' && ctx.ownerState) {
      say('')
      if (ctx.ownerState.kind === 'owner') {
        say('No owner invitation was issued in this run: an owner exists.')
        say(`To recover access: ${reset}`)
      } else {
        say(
          `No owner invitation was issued in this run: an owner invitation for ${ctx.ownerState.email} is pending (expires ${ctx.ownerState.expiresAt}).`,
        )
        say(`A new link: ${reset} --email ${ctx.ownerState.email}`)
      }
    }
    if (!opts.workersDev && ctx.hostUnanswered) {
      say('')
      say(`It can take a few minutes for DNS to propagate before https://${opts.apiHost} is reachable.`)
    }
  }
  if (failed) {
    say2(`vibase-server setup: ${failed.step} failed: ${failed.detail}`)
    if (writtenRecord()) say(COMMIT_LINE)
    claim()
    return EXIT_FAILED
  }
  say(opts.dryRun ? 'setup: dry run complete, nothing was changed' : 'setup: done')
  // [[OPS927]] D6: the committed file once the full record exists and the deploy succeeded; before the vibase.json line, which stays last.
  for (const l of committedLinesOf(ctx, results)) say(l)
  // [[DX956]] D2: `config:write` rewrote the folder's `vibase.json`. Said before the closing block, which stays the last output of a run ([[GH442]] item 5).
  if (writtenRecord()) say(COMMIT_LINE)
  claim()
  return EXIT_DONE
}

/** The Worker's settings, or `null` when there is no Worker or it cannot be read. */
async function readLiveSettings(
  creds: Credentials,
  worker: string,
  deps: InstanceDeps,
): Promise<WorkerSettings | null> {
  try {
    return await readWorkerSettings(creds, worker, deps.fetch)
  } catch {
    return null
  }
}
