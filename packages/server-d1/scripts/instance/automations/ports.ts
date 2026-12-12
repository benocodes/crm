// What the automation commands are given ([[DX992]]): the folder's own dependencies, the `vibase` child process (D2), and the two ports whose
// contract is another spec's: each automation file's declaration ([[DX991]]) and the build of its Worker (D11). `wire.ts` builds the real ones.
import type { InstanceDeps, RunResult } from '../types.js'

/** One automation file as it declares itself: `name` is the file's base name (D4), `on` its event types, `scopes` what its agent holds. */
export interface AutomationDeclaration {
  name: string
  on: string[]
  scopes: string[]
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
  /** Writes the Worker's build and answers the config to hand to `wrangler deploy`. Writes nothing outside the folder's cache. */
  buildWorker(request: BuildRequest): Promise<{ configPath: string }>
}
