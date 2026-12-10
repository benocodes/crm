// Shared types of the `vibase-server` commands ([[OPS231]]). Everything that touches the world comes in through `InstanceDeps`, so a test passes fakes.
import type { D1Like } from '@vibase/storage-d1'

/** A refusal: printed as `vibase-server <command>: <message>` and exit 2. A message names a key or a path, never a secret value. */
export class InstanceRefusal extends Error {}

export interface InstanceSettings {
  env: string
  worker: string
  api_host: string
  /** [[OPS308]]: workers.dev is on. With a `*.workers.dev` `api_host` it is the instance's only host (no route); with a custom `api_host` it is kept from a move. Absent means false. */
  workers_dev?: boolean
  d1: { name: string; id: string }
  /** The control-plane database ([[OPS275]] P1): recorded by name and id, never derived from the env (D16). Required by every command but `setup` (which records it, [[CORE326]] P5); the type stays optional for that one. */
  control_d1?: { name: string; id: string }
  r2_bucket: string
  /** The Gmail sync Workflow's instance name; binding `GMAIL_SYNC` and class `GmailSyncWorkflow` come from the release's base config. */
  workflow: { name: string }
  /** [[CORE931]] P2: the `JOBS` Workflow's instance name (binding `JOBS`, class `JobWorkflow`). Absent in a record written before it: every command derives `vb-jobs-<env>` for it, and `upgrade` and `redeploy` record it. */
  jobs_workflow?: { name: string }
  vars: Record<string, string>
  crons?: string[]
  /** [[OPS501]] D4: the address of the owner invitation, written once when `config:write` creates the record; never added to an existing one. */
  owner_email?: string
  /** [[OPS732]] D10: set by `link`; the first `upgrade` or `redeploy` that passes prints the disconnect notice and removes it. `false` means no notice. */
  repo_notice?: boolean
  /** [[DX968]] D1: the sender of invitations and password resets; present, every deploy writes the `EMAIL` binding and `AUTH_EMAIL_FROM`. Absent: email off. `better-auth` only. */
  transactional_email?: TransactionalEmail
}

/** [[DX968]] D1: `from` is one bare address, normalised by the Worker's own rule. */
export interface TransactionalEmail {
  from: string
}

/** [[OPS501]] D1: the file `vibase-server init` writes, marked `stage: "init"`; setup's `config:write` replaces it with the full record. */
export interface InitSettings {
  env: string
  stage: 'init'
  /** Absent with `workers_dev`: that host is derived from the account's workers.dev subdomain at setup. */
  api_host?: string
  /** [[DX956]] D2 (extension): `init --workers-dev` records the choice, which `api_host` cannot ([[OPS308]]: a workers.dev host is derived, never typed). */
  workers_dev?: true
  auth: 'better-auth' | 'clerk' | 'none'
  owner_email?: string
  transactional_email?: TransactionalEmail
}

export interface RunResult {
  status: number | null
  stdout: string
  stderr: string
}

export interface OpenD1Options {
  configPath: string
  remoteBindings: true
  persist: false
  env: Record<string, string>
}

export interface Question {
  interactive: boolean
  ask(prompt: string): Promise<string | null>
}

export interface InstanceDeps {
  /** The installed package directory (`<package>/cli/server.js` lives in `<package>/cli`). */
  packageDir: string
  fetch: typeof fetch
  /** Runs the package's own wrangler with `args` (never a global, never `pnpm exec`). `env` is the whole child environment; `input` goes on stdin (`secret bulk`), never argv. */
  runWrangler(args: string[], opts: { cwd: string; env: Record<string, string>; input?: string }): RunResult
  /** `setup`'s bootstrap ([[OPS232]] P3): the instance's remote D1 through the installed package's own wrangler `getPlatformProxy`, on the generated config. `env` carries the two Cloudflare values. */
  openD1(o: OpenD1Options): Promise<{
    d1: D1Like /** `CONTROL_DB`, when the generated config binds one ([[OPS279]]). */
    control?: D1Like
    dispose(): Promise<void>
  }>
  /** [[DX956]] D1: the folder the command runs in; the instance folder is the nearest `vibase.json` at or above it. Injected so a test never changes the process's own. */
  cwd: string
  /** [[DX956]] D5, D9: runs a program with the terminal attached (the package manager's install, the folder copy's hand-over) and returns its exit status. Injected: a test never installs anything. */
  spawn(command: string, args: string[], opts: { cwd: string }): { status: number | null }
  /** [[DX956]] D6: the real directory of the `@vibase/server-d1` the folder's `package.json` resolves, `null` when it is not installed. */
  folderPackageDir(folderDir: string): string | null
  /** The process environment (XDG_CONFIG_HOME, CLOUDFLARE_*, PATH, HOME). */
  env: Record<string, string | undefined>
  homedir: string
  /** Where the generated wrangler config's temp directory is made. */
  tmpRoot: string
  out(line: string): void
  err(line: string): void
  /** [[OPS493]] P1: the one question a real run asks before its first write. `interactive`: stdin is a terminal. `ask` writes the prompt to stderr and reads one line (`null`: end of input). */
  question: Question
  /** The clock of the verify loop ([[OPS234]]): injected so a test never waits for real. */
  now(): number
  sleep(ms: number): Promise<void>
}

/** A refusal of either kind: `InstanceRefusal`, or `RemoteRefusal` from `resolveTarget` / `requireConfirm` (it has its own class in `remote.ts`). */
export const isRefusal = (e: unknown): e is Error =>
  e instanceof InstanceRefusal || (e instanceof Error && e.name === 'RemoteRefusal')
