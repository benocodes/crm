// The part of the preflight both commands share ([[DX992]] D2, D3, [[AGT1045]]): the instance folder, the Cloudflare credentials by the folder's rule, and (once a run reconciles automations) the deploy agent's key, minted for this run
// and revoked at its end. Read-only until the mint; everything it refuses, it refuses before any change.
import { childEnv } from '../gate.js'
import { findInstanceFolder, secretsPathFor, type InstanceFolder } from '../folder.js'
import { loadSecrets, type Secrets } from '../secrets.js'
import { readWorkerSettings } from '../cf-api.js'
import { loadSettings } from '../settings.js'
import { InstanceRefusal, type InstanceSettings, type RunResult } from '../types.js'
import type { Credentials } from '../../setup/types.js'
import type { AutomationDeps } from './ports.js'
import { deployRef } from './deploy-key.js'
import { VibaseFailure, vibaseClient, type VibaseClient } from './vibase-cli.js'
import type { DeployKeys, MintedKey } from './ports.js'

/** [[AGT1043]] D3: what the deploy agent's key holds (a constant of the server, whatever the agent row stores). */
export const REQUIRED_SCOPES = ['agents:read', 'agents:write', 'webhooks:read', 'webhooks:write']

export interface Session {
  deps: AutomationDeps
  folder: InstanceFolder
  settings: InstanceSettings
  /** The instance's API origin. */
  origin: string
  creds: Credentials
  vibase: VibaseClient
  /** The deploy agent and its key over the instance's databases. */
  keys: DeployKeys
  /** The key this run minted, until it is revoked. */
  minted: MintedKey | null
  /** [[AGT1045]] D6: creates the deploy agent when missing, mints the run's key (the ref names the commit) and puts it in the `vibase` child's environment only; masked from then on. */
  mint(): Promise<void>
  /** Revokes the run's key, once, whatever the run's outcome; says so (never a key) when it cannot. Safe to call with no key. */
  release(): Promise<void>
  /** From now on `value` is masked in everything printed. */
  mask(value: string): void
  redact(text: string): string
  /** The package's own wrangler with the Cloudflare credentials; a failure throws with its output, masked. */
  wrangler(args: string[], o: { cwd: string; input?: string }): RunResult
}

/**
 * The child's environment is the person's (PATH, HOME, the config home), except every `VIBASE_*` variable: the folder and the run's key name the instance and the credential, never the shell ([[AGT1045]] D8).
 */
function vibaseEnv(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined && !e[0].startsWith('VIBASE_')),
  )
}

/** [[OPS1044]] D2: an instance the caller already read (the same folder, record and credentials its run used). */
export interface SessionInstance {
  folder: InstanceFolder
  settings: InstanceSettings
  secrets: Secrets
}

export function openSession(
  secretsFlag: string | undefined,
  deps: AutomationDeps,
  given?: SessionInstance,
  build = false,
): Session {
  const folder = given?.folder ?? findInstanceFolder(deps)
  const settings = given?.settings ?? loadSettings(folder.settingsPath)
  const secrets = given?.secrets ?? loadSecrets(secretsPathFor(folder, settings.env, secretsFlag, deps), deps.env)
  const masks: string[] = []
  const redact = (text: string) => masks.reduce((t, v) => t.split(v).join('***'), secrets.redact(text))
  const env = vibaseEnv(deps.env)
  const origin = `https://${settings.api_host}`
  const keys = deps.openDeployKeys({ settings, env: childEnv(deps, secrets) })
  const s: Session = {
    deps,
    folder,
    settings,
    origin,
    creds: { accountId: secrets.CLOUDFLARE_ACCOUNT_ID, apiToken: secrets.CLOUDFLARE_API_TOKEN },
    vibase: vibaseClient(deps.runVibase, folder.dir, env, origin),
    keys,
    minted: null,
    async mint() {
      const minted = await keys.mint(deployRef({ build, sha: deps.gitHead(folder.dir) }))
      s.minted = minted
      s.mask(minted.key)
      env.VIBASE_API_KEY = minted.key
    },
    async release() {
      const minted = s.minted
      if (minted === null) return
      s.minted = null
      delete env.VIBASE_API_KEY
      try {
        await keys.revoke(minted)
      } catch (e) {
        deps.err(
          `note: the deploy key ${minted.prefix}… could not be revoked (${redact(e instanceof Error ? e.message : 'failed')}); it expires at ${minted.expiresAt}`,
        )
      }
    },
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
  return s
}

/** [[AGT1045]] D9: what a dry run that minted a key says about it (the key is never named). */
export const dryRunKeyLine =
  'dry run: a deploy key was minted to read the automations and is revoked at the end of this run'

/** [[AGT1045]] D9: the same for a real run that found nothing to do. */
export const readKeyLine = 'a deploy key was minted to read the automations and is revoked at the end of this run'

/**
 * [[AGT1045]] D9: the run's key, when the instance can have one. `true`: the key is minted and holds the four scopes. `false`: the live database has no deploy agent yet (`agents.reserved` is the next migration), which only a run that
 * deploys the server may go on from (`deploysServer`): the automations are planned after the migrations. A run that deploys no server refuses, before any write.
 */
export async function acquireKey(s: Session, o: { deploysServer: boolean }): Promise<boolean> {
  if (!(await s.keys.hasReserved())) {
    if (o.deploysServer) return false
    throw new InstanceRefusal(
      `the instance's database has no deploy agent yet: run vibase-server upgrade first (it applies the migration that adds it), then run this command again`,
    )
  }
  await s.mint()
  checkScopes(s)
  return true
}

/** [[AGT1043]] D8: the key holds the four scopes (`GET /meta/v1/me`, which answers an agent's), or the run refuses before any write. */
export function checkScopes(s: Session): void {
  let held: string[]
  try {
    held = s.vibase.scopes()
  } catch (e) {
    if (!(e instanceof VibaseFailure)) throw e
    throw new InstanceRefusal(
      `the deploy key was not accepted by ${s.origin}: ${e.message}: the instance's server may be older than its database: run vibase-server upgrade`,
    )
  }
  const missing = REQUIRED_SCOPES.filter((scope) => !held.includes(scope))
  if (missing.length > 0)
    throw new InstanceRefusal(
      `the deploy key lacks ${missing.join(', ')}: managing automations needs ${REQUIRED_SCOPES.join(', ')}; the instance's server may be older than its database: run vibase-server upgrade`,
    )
}

/**
 * The Cloudflare account the credentials name is the instance's: it holds the instance's own Worker (a read, before any write; ). Credentials of another
 * account would put the automations' Worker and Workflows somewhere the instance's webhooks and owner do not reach ([[DX995]] 995.17).
 */
export async function checkAccount(s: Session): Promise<void> {
  const worker = await readWorkerSettings(s.creds, s.settings.worker, s.deps.fetch)
  if (worker === null)
    throw new InstanceRefusal(
      `the Cloudflare account ${s.creds.accountId} does not hold this instance's Worker ${s.settings.worker}: the credentials in ${s.folder.dir}'s secrets file are for another account`,
    )
}
