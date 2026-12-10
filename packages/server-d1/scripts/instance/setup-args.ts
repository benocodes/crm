// The flags of `vibase-server setup` ([[OPS232]] P1): `setup:remote`'s, with `--secrets-file` in place of `--clerk-env-file`; the instance (its env and record) comes from the folder's `vibase.json` ([[DX956]] D1, D11).
// Every refusal is a `RemoteRefusal` (exit 2) raised before any step.
import { RemoteRefusal } from '../remote.js'
import { buildSetupOptions, checkNameLengths, parseSetupFlags } from '../setup/args.js'
import type { RecordedAuth } from '../setup/better-auth.js'
import { recordedMode, type HostPointer } from '../setup/host.js'
import { jobsWorkflowName, workflowName } from '../setup/names.js'
import type { SetupOptions } from '../setup/types.js'
import type { InitSettings } from './types.js'

export interface InstanceSetupArgs {
  opts: SetupOptions
  secretsPath?: string
  /** [[OPS493]] D3: `--yes` / `-y`. */
  yes: boolean
  /** [[OPS960]] D9: `--adopt-drift` / `--discard-drift`. */
  adoptDrift: boolean
  discardDrift: boolean
}

/**
 * What the folder's `vibase.json` says about the instance. A set-up instance's record
 * ([[OPS249]] D1) carries its provider, host and (once recorded) owner email; the file `init` wrote ([[OPS501]]) carries the three choices setup would otherwise need as flags.
 */
export type InstanceFile =
  | { kind: 'full'; record: RecordedAuth; ownerEmail?: string }
  | { kind: 'init'; init: InitSettings; where: string }

/** [[DX956]] D11: `--env` and `--settings` are gone; the instance is the folder's. Refused as the strict parser refuses any unknown flag. */
export function refuseRemovedFlags(argv: string[]): void {
  for (const a of argv) {
    if (a === '--') break
    const name = /^(--env|--settings)(=|$)/.exec(a)?.[1]
    if (name) throw new RemoteRefusal(`Unknown option '${name}': the instance is the one in this folder's vibase.json`)
  }
}

type Flags = Record<string, unknown>

/** [[OPS723]] D7: `vibase-server setup` installs and moves no host; the flag is refused naming the command that does. */
function refuseChangeHost(file: InstanceFile): never {
  throw new RemoteRefusal(
    file.kind === 'init'
      ? `--change-host: vibase-server setup moves no host (vibase-server change-host does), and ${file.where} was written by init, so nothing is deployed to move: edit api_host in it`
      : `--change-host: vibase-server setup moves no host: run vibase-server change-host --api-host <host>`,
  )
}

/** [[OPS723]] D7, D9: where `vibase-server setup` sends a host that differs from the record. */
const changeHostPointer: HostPointer = (host, renamed) =>
  renamed
    ? // `change-host` takes no workers.dev host (D6), so a renamed subdomain has its own two ways out (723.28).
      `Here the account's workers.dev subdomain changed from ${renamed.from} to ${renamed.to}, and vibase-server does not follow a renamed subdomain: rename the account's workers.dev subdomain back to ${renamed.from} in the Cloudflare dashboard (Workers & Pages > Overview > Account details > Subdomain), or move to a custom domain with vibase-server change-host --api-host <custom host>`
    : `To move a deployed instance, run vibase-server change-host --api-host ${host ?? '<host>'}`

/** [[OPS501]] D3: the init file's value is the default of its flag; a flag that differs is refused naming the flag, the value and the file. */
function applyInitFile(values: Flags, init: InitSettings, where: string): void {
  const differs = (flag: string, key: string, recorded: string) =>
    new RemoteRefusal(
      `${flag}: ${where} (written by init) records ${key} ${recorded}: edit ${key} in ${where} or drop the flag`,
    )
  const host = values['api-host'] as string | undefined
  if (init.workers_dev) {
    if (host !== undefined) throw differs(`--api-host ${host}`, 'workers_dev', 'true')
    values['workers-dev'] = true
  } else {
    if (host !== undefined && host !== init.api_host) throw differs(`--api-host ${host}`, 'api_host', init.api_host!)
    if (values['workers-dev'] === true) throw differs('--workers-dev', 'api_host', init.api_host!)
    values['api-host'] = init.api_host
  }
  const auth = values.auth as string | undefined
  if (auth !== undefined && auth !== init.auth) throw differs(`--auth ${auth}`, 'auth', init.auth)
  values.auth = init.auth
  const email = values['owner-email'] as string | undefined
  if (init.owner_email !== undefined) {
    if (email !== undefined && email !== init.owner_email)
      throw differs(`--owner-email ${email}`, 'owner_email', init.owner_email)
    values['owner-email'] = init.owner_email
  }
}

/** [[OPS501]] D4, D6: a recorded instance's host is the default of the host flags, and its owner email (when one was recorded) the default of `--owner-email`. */
function applyRecord(values: Flags, file: Extract<InstanceFile, { kind: 'full' }>): void {
  const host = file.record.host
  if (host !== undefined && values['api-host'] === undefined && values['workers-dev'] !== true) {
    if (recordedMode(host) === 'workers-dev') values['workers-dev'] = true
    else values['api-host'] = host.apiHost
  }
  const recorded = file.ownerEmail
  if (recorded === undefined) return
  const email = values['owner-email'] as string | undefined
  if (email !== undefined && email !== recorded)
    throw new RemoteRefusal(
      `--owner-email ${email}: ${file.record.where} records owner_email ${recorded}, which setup does not change: use vibase-server owner-reset --email ${email} for a new address`,
    )
  values['owner-email'] = recorded
}

const INSTANCE_EXTRA = {
  'secrets-file': { type: 'string' },
  yes: { type: 'boolean', short: 'y' },
  'adopt-drift': { type: 'boolean' },
  'discard-drift': { type: 'boolean' },
} as const

/** The flags alone, judged before the instance folder is looked for: an unknown one (and the removed `--env` and `--settings`) is refused as the strict parser refuses it. */
export function checkSetupFlags(argv: string[]): void {
  refuseRemovedFlags(argv)
  parseSetupFlags(argv, INSTANCE_EXTRA)
}

export function parseInstanceSetupArgs(argv: string[], env: string, file: InstanceFile): InstanceSetupArgs {
  refuseRemovedFlags(argv)
  const values = parseSetupFlags(argv, INSTANCE_EXTRA)
  if (values['adopt-drift'] === true && values['discard-drift'] === true)
    throw new RemoteRefusal('--adopt-drift and --discard-drift cannot be used together: choose one')
  values.env = env
  if (values['change-host'] === true) refuseChangeHost(file)
  if (file.kind === 'init') applyInitFile(values, file.init, file.where)
  if (file.kind === 'full') applyRecord(values, file)
  // An init-written file is no record: the run is a new instance's, with the defaults above.
  const opts = buildSetupOptions(values, file.kind === 'full' ? () => file.record : undefined, changeHostPointer)
  // The Workflow's derived name is the longest of the four ([[OPS262]] D5); the settings file records it, so the check lives here.
  checkNameLengths([workflowName(opts.env), jobsWorkflowName(opts.env)])
  return {
    opts,
    secretsPath: values['secrets-file'] as string | undefined,
    yes: values.yes === true,
    adoptDrift: values['adopt-drift'] === true,
    discardDrift: values['discard-drift'] === true,
  }
}
