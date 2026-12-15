// What the automation commands are given ([[DX992]]): the folder's own dependencies, the `vibase` child process (D2), and the two ports whose
// contract is another spec's: each automation file's declaration ([[DX991]]) and the build of its Worker (D11). `wire.ts` builds the real ones.
import type { SchemaFileRun } from '../schema-file.js'
import type { InstanceDeps, RunResult } from '../types.js'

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

/** What the Worker of one automation is built for: the engine owns these names (D4) and the instance's origin (D11). */
export interface BuildRequest {
  folderDir: string
  name: string
  /** The Worker's and the Workflow's name. */
  worker: string
  /** The instance's API origin, the Worker's `VIBASE_URL`. */
  vibaseUrl: string
}

/** What the reader answers ([[DX995]] 995.2): the declarations of the files it was asked for, and the name of every automation file of the folder. */
export interface AutomationFiles {
  declarations: AutomationDeclaration[]
  files: string[]
}

export interface VibaseResult extends RunResult {
  /** The `vibase` program was not found. */
  missing?: boolean
}

export type VibaseRunner = (args: string[], opts: { cwd: string; env: Record<string, string> }) => VibaseResult

export interface AutomationDeps extends InstanceDeps {
  /** Runs the person's `vibase` (D2). */
  runVibase: VibaseRunner
  /** The declarations of the named automations (all of them, with no name) and every automation file's name; a named file that cannot be read is an `InstanceRefusal`, an unnamed one is never read. */
  declarations(folderDir: string, names: string[]): Promise<AutomationFiles>
  /**
   * Builds the Worker's bundle and answers the config to hand to `wrangler deploy --no-bundle` and the build's digest ([[DX1015]] D7): the upload carries exactly the
   * bytes the digest covers. Writes nothing outside the folder's cache.
   */
  buildWorker(request: BuildRequest): Promise<{ configPath: string; digest: string }>
  /** The names of the folder's automation files (a listing, no file is read): whether there is anything to reconcile at all ([[DX1015]] D10). */
  fileNames(folderDir: string): string[]
  /** The event types this package's server publishes ([[DX1015]] D11): what a run that deploys the server checks the `on` lists against. */
  packageEventTypes(schema: SchemaFileRun | null): string[]
}
