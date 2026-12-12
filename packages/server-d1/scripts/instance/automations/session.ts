// The part of the preflight both commands share ([[DX992]] D2, D3): the instance folder, the Cloudflare credentials by the folder's rule, and a
// `vibase` login on this instance that may manage agents and subscriptions. Read-only; everything it refuses, it refuses before any change.
import { childEnv } from '../gate.js'
import { findInstanceFolder, secretsPathFor, type InstanceFolder } from '../folder.js'
import { loadSecrets } from '../secrets.js'
import { readWorkerSettings } from '../cf-api.js'
import { loadSettings } from '../settings.js'
import { InstanceRefusal, type InstanceSettings, type RunResult } from '../types.js'
import type { Credentials } from '../../setup/types.js'
import type { AutomationDeps } from './ports.js'
import { VibaseFailure, vibaseClient, type VibaseClient } from './vibase-cli.js'

/** D3: what the person's login must hold. */
export const REQUIRED_SCOPES = ['agents:read', 'agents:write', 'webhooks:read', 'webhooks:write']

export interface Session {
  deps: AutomationDeps
  folder: InstanceFolder
  settings: InstanceSettings
  /** The instance's API origin. */
  origin: string
  creds: Credentials
  vibase: VibaseClient
  /** From now on `value` is masked in everything printed. */
  mask(value: string): void
  redact(text: string): string
  /** The package's own wrangler with the Cloudflare credentials; a failure throws with its output, masked. */
  wrangler(args: string[], o: { cwd: string; input?: string }): RunResult
}

/** The child's environment is the person's (their login, their PATH), except `VIBASE_SERVER`: the folder names the instance. */
function vibaseEnv(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && e[0] !== 'VIBASE_SERVER'),
  )
}

export function openSession(secretsFlag: string | undefined, deps: AutomationDeps): Session {
  const folder = findInstanceFolder(deps)
  const settings = loadSettings(folder.settingsPath)
  const secrets = loadSecrets(secretsPathFor(folder, settings.env, secretsFlag, deps), deps.env)
  const masks: string[] = []
  const redact = (text: string) => masks.reduce((t, v) => t.split(v).join('***'), secrets.redact(text))
  return {
    deps,
    folder,
    settings,
    origin: `https://${settings.api_host}`,
    creds: { accountId: secrets.CLOUDFLARE_ACCOUNT_ID, apiToken: secrets.CLOUDFLARE_API_TOKEN },
    vibase: vibaseClient(deps.runVibase, folder.dir, vibaseEnv(deps.env), `https://${settings.api_host}`),
    mask: (value) => void masks.push(value),
    redact,
    wrangler: (args, o) => {
      const r = deps.runWrangler(args, { ...o, env: childEnv(deps, secrets) })
      // Masked whole before it is cut, so a cut can never leave part of a value.
      if (r.status !== 0)
        throw new Error(
          `wrangler ${args[0]} failed (exit ${r.status ?? 'none'}): ${redact(r.stderr.trim() || r.stdout.trim()).slice(-400)}`,
        )
      return r
    },
  }
}

/** D2, D3: refuses a login that is missing, that is for another instance, or that lacks a scope. */
export function checkLogin(s: Session): void {
  let held: string[]
  try {
    // `VIBASE_PROFILE` overrides the folder in the client, so it must sign in to this instance.
    const profile = s.deps.env.VIBASE_PROFILE
    if (profile) {
      const server = s.vibase.profileServer(profile)
      if (server === null || new URL(server).origin !== s.origin)
        throw new InstanceRefusal(
          `VIBASE_PROFILE=${profile} signs in to ${server ?? 'nothing'}, not to this folder's instance ${s.origin}: unset it, or name a profile of this instance`,
        )
      s.vibase.bindProfile(profile)
    } else {
      // Every call also names the instance itself (`--server`), so a profile of another instance is never used: the first of these that signs in to this one is.
      for (const name of [s.settings.env, s.vibase.defaultProfile(), 'default']) {
        if (name === null) continue
        const server = s.vibase.profileServer(name)
        if (server !== null && new URL(server).origin === s.origin) {
          s.vibase.bindProfile(name)
          break
        }
      }
    }
    held = s.vibase.scopes()
  } catch (e) {
    if (!(e instanceof VibaseFailure)) throw e
    throw new InstanceRefusal(`${e.message}: sign in with \`vibase login\` in ${s.folder.dir}`)
  }
  const missing = REQUIRED_SCOPES.filter((scope) => !held.includes(scope))
  if (missing.length > 0)
    throw new InstanceRefusal(
      `the vibase login lacks ${missing.join(', ')}: managing automations needs ${REQUIRED_SCOPES.join(', ')} (an owner's \`vibase login\` holds them)`,
    )
}

/**
 * The Cloudflare account the credentials name is the instance's: it holds the instance's own Worker (a read, before any write). Credentials of another
 * account would put the automation's Worker and Workflow somewhere the instance's webhooks and owner do not reach ([[DX995]] 995.17).
 */
export async function checkAccount(s: Session): Promise<void> {
  const worker = await readWorkerSettings(s.creds, s.settings.worker, s.deps.fetch)
  if (worker === null)
    throw new InstanceRefusal(
      `the Cloudflare account ${s.creds.accountId} does not hold this instance's Worker ${s.settings.worker}: the credentials in ${s.folder.dir}'s secrets file are for another account`,
    )
}
