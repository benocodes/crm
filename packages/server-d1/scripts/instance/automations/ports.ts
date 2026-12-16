// What the automation commands are given ([[DX992]]): the folder's own dependencies, the `vibase` child process (D2), and the two ports whose
// contract is another spec's: each automation file's declaration ([[DX991]]) and the build of its Worker (D11). `wire.ts` builds the real ones.
import type { SchemaFileRun } from '../schema-file.js'
import type { SharedBuildRequest } from './build-shared.js'
import type { Place } from './placement.js'
import type { InstanceDeps, InstanceSettings, RunResult } from '../types.js'

/** [[DX1035]] D9a: a subscription's conditions in the wire form: field name to its condition strings (`gte.100`, `not.in.(a,b)`). */
export type Conditions = Record<string, string[]>

/** One automation file as it declares itself: `name` is the file's base name (D4), `on` its event types, `scopes` what its agent holds, and ([[DX1035]] D9) the `where` and `becomes` of its subscription when it gives any. */
export interface AutomationDeclaration {
  name: string
  on: string[]
  scopes: string[]
  where?: Conditions
  becomes?: Conditions
}

/** What the reader answers ([[DX995]] 995.2): the declarations of the files it was asked for, and the name of every automation file of the folder. */
export interface AutomationFiles {
  declarations: AutomationDeclaration[]
  files: string[]
}

export interface VibaseResult extends RunResult {
  /** The package's own `vibase` could not be found: its `@vibase/cli` is not installed beside it ([[AGT1043]] D8). */
  missing?: boolean
}

export type VibaseRunner = (args: string[], opts: { cwd: string; env: Record<string, string> }) => VibaseResult

/** A key the run minted for the deploy agent ([[AGT1043]] D6): `key` is the plaintext, which only the `vibase` child's environment ever holds. */
export interface MintedKey {
  id: string
  key: string
  prefix: string
  /** The deploy agent the key belongs to. */
  agentId: string
  /** The `system` principal: the actor of the mint and of its revoke. */
  actorId: string
  expiresAt: string
}

/**
 * The deploy agent and its per-run key ([[AGT1043]] D5 to D7, [[AGT1045]]), over the instance's own databases (the remote platform proxy, as `setup`'s bootstrap). Every method opens the proxy and disposes it on every path, so no handle lives
 * between the steps of a run.
 */
export interface DeployKeys {
  /** The live CRM database has `agents.reserved`: the migration that makes the deploy agent has run. */
  hasReserved(): Promise<boolean>
  /** Creates the deploy agent when the instance has none, prunes its old key rows, and mints one key for it (30 minutes), with `ref` in the `api_key.created` audit detail. */
  mint(ref: string): Promise<MintedKey>
  /** Revokes the key (`api_key.revoked`); a key already revoked is not an error. */
  revoke(key: MintedKey): Promise<void>
}

export interface AutomationDeps extends InstanceDeps {
  /** Runs the package's own `vibase` ([[AGT1043]] D8, resolved from its installed `@vibase/cli`, never the PATH). */
  runVibase: VibaseRunner
  /** The deploy agent and its key over the instance's databases ([[AGT1045]]); `env` is the child environment that holds the Cloudflare credentials. */
  openDeployKeys(o: { settings: InstanceSettings; env: Record<string, string> }): DeployKeys
  /** `git rev-parse HEAD` in the folder: the commit, or `null` outside a repository or with no commit ([[AGT1043]] D6's ref). */
  gitHead(folderDir: string): string | null
  /** The declarations of the named automations (all of them, with no name: the reconciler names none) and every automation file's name; a named file that cannot be read is an `InstanceRefusal`, an unnamed one is never read. */
  declarations(folderDir: string, names: string[]): Promise<AutomationFiles>
  /**
   * Builds the one bundle of the folder's automations ([[DX1051]] D6) and answers the config to hand to `wrangler deploy --no-bundle` and the build's digest ([[DX1015]] D7): the
   * upload carries exactly the bytes the digest covers. Writes nothing outside the folder's cache.
   */
  buildShared(
    request: SharedBuildRequest,
  ): Promise<{ configPath: string; digest: string; digests: Record<string, string> }>
  /** [[DX1059]] D7: where the automations run; absent, `placeAutomations` (one Worker). A test injects a two-Worker placement here. */
  place?: Place
  /** The names of the folder's automation files (a listing, no file is read): whether there is anything to reconcile at all ([[DX1015]] D10). */
  fileNames(folderDir: string): string[]
  /** The event types this package's server publishes ([[DX1015]] D11): what a run that deploys the server checks the `on` lists against. */
  packageEventTypes(schema: SchemaFileRun | null): string[]
}
