// The commands of `cli/server.js` ([[OPS231]] D12, [[OPS240]] D21): `vibase-server <command>`, the bin of the server package `@vibase/server-d1`.
// It builds the real dependencies (the process, the network, the package's own wrangler) and hands them to the command; `bin.ts` is the process entry.
import { spawnSync } from 'node:child_process'
import crossSpawn from 'cross-spawn'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { D1Like } from '@vibase/storage-d1'
import { runStatus, EXIT_REFUSED } from './status.js'
import { runInit } from './init.js'
import { runSetup } from './setup.js'
import { checkDirty, type DirtyPorts } from './dirty-guard.js'
import { hasInstanceFolder, runButtonInstall, runDeployCommand, type DeployPorts } from './deploy.js'
import { runChangeHost } from './change-host.js'
import { runRedeploy, runUpgrade } from './upgrade.js'
import { runOwnerReset } from './owner-reset.js'
import { runAutomations } from './automations/command.js'
import { automationDeps } from './automations/wire.js'
import type { AutomationDeps } from './automations/ports.js'
import { lazyQuestion, makeQuestion } from './prompt.js'
import { resolveFolderPackage } from './folder-package.js'
import { FOLDERLESS_COMMANDS, requireFolderCopy } from './local-copy.js'
import { InstanceRefusal, type InstanceDeps, type RunResult } from './types.js'

export const INSTANCE_HELP = `vibase-server: manage the Vibase instance this server package deploys

  vibase-server init [--env <name>] [--api-host <host> | --workers-dev] [--owner-email <email>] [--auth better-auth|clerk|none] [--email gmail|none]
                     [--transactional-email-from <address>] [--gcp-project <id>] [--package <spec>] [--secrets-file <path>] [--yes]
      Run in an empty folder (a .git, README.md or LICENSE is fine; anything else is refused, nothing written). Writes a new instance's vibase.json and an empty vibase.schema.json, .gitignore and a package.json pinning this
      version, installs it, and writes the machine secrets file (mode 600, never overwritten): generated secrets in, an empty line for each value you supply; setup then reads host, provider and owner email from vibase.json. Local only. --transactional-email-from (better-auth) sends invitations and password resets; else email is off.
      Asks on a terminal for what the flags leave out, then \`proceed? [Y/n]\` (--yes skips it); with no terminal it needs --env, --api-host (or --workers-dev) and --owner-email (not with --auth none). Exit 0: written, or declined; 2: refused; 3: install failed.

  vibase-server init --from <env> [--package <spec>] [--yes]
      The one-time move of an instance this machine manages (instances/<env>.json) into the empty folder: writes vibase.json (without version and schema), copies the schema file it named into vibase.schema.json,
      writes .gitignore and package.json, removes <env>.json (<env>.env stays) and installs. Local only; checks everything before it writes.

  vibase-server init     (in an instance folder: a fresh clone)
      Sets this machine up: installs the folder's pinned copy and hands over to it, then checks it can reach the instance. With no secrets file (and no CLOUDFLARE_* in the environment) it writes the machine file
      with the two Cloudflare lines empty, and stops: fill it in, run init again. Safe to run again. Exit 0: reachable; 2: refused, unreachable, or the file to fill in.

  vibase-server status [--secrets-file <path>]
      Runs in an instance folder (the nearest vibase.json, here or in a parent). Reads vibase.json, vibase.schema.json and the secrets, verifies this package, asks the live instance
      and prints the upgrade plan, with any Worker setting changed outside the folder. Read-only. Exit 0: the instance is at this release and its
      migrations are current; 1: not (the plan is printed); 2: refused.

  vibase-server init --worker <name> [--env <name>] [--schema <path>] [--package <spec>] [--secrets-file <path>] [--dry-run] [--yes]
      Attaches a live instance: in an empty folder, reads the deployed Worker and writes the whole folder for it (vibase.json; --schema is copied in as vibase.schema.json, else the empty declaration; .gitignore, package.json, and the agent entry-point files),
      the machine secrets file when it is missing, then installs. Changes nothing on Cloudflare. Needs CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN; --schema <path> if the instance has a custom schema; --env for a Clerk instance.
      Exit 0: written, dry run or declined; 2: refused; 3: a write or the install failed.

  vibase-server deploy [--dry-run] [--yes] [--prune] [--adopt-drift | --discard-drift] [--allow-dirty] [--secrets-file <path>]
      Makes the instance match this folder: installs a Deploy-button clone with nothing live, else runs upgrade's steps, and on a current build still applies a changed vibase.schema.json or Worker setting; reconciles automations/.
      A clone is never written to (its vibase.json may hold only transactional_email); a folder needs a full vibase.json (run init and setup first). It refuses a folder in a git work tree with uncommitted changes (untracked files included) unless --allow-dirty;
      --dry-run and a Workers Build are not checked. In a Workers Build (WORKERS_CI): no prompt, credentials from the environment, drift refused with the line to commit in wrangler.overrides.jsonc, and a branch other than
      VIBASE_PRODUCTION_BRANCH (else the repository's default branch) prints the plan and exits 2, deploying nothing. Exit 0: done or nothing to do; 2: refused before any change; 3: failed after a change began.

  vibase-server upgrade [--dry-run] [--yes] [--prune] [--adopt-drift | --discard-drift] [--allow-dirty] [--secrets-file <path>]
      Moves the instance forward to this release: migrates its databases, deploys this package's own Worker and assets, verifies /health
      (version and commit) and runs a read-only smoke. Adds CREDENTIALS_KEY and OAUTH_STATE_SECRET if the Worker lacks them (a generated one
      goes into the secrets file: back it up); redeploy does too. Applies the folder's vibase.schema.json. Then deploys the folder's automations/ (no login needed: each run mints a 30-minute key for the instance's deploy agent and revokes it at the end; an unchanged one is not uploaded;
      --prune removes the automations that have no file, which are only listed otherwise); a current instance with nothing changed in them is "nothing to do".
      A Worker setting you changed outside the folder (the dashboard) is refused, listed with its live and next values: --adopt-drift keeps the live value in wrangler.overrides.jsonc, --discard-drift deploys over it.
      Exit 0: done, or nothing to do; 2: refused before any change (an older or unknown schema, a newer live version, or the same version
      with a different build: use redeploy); 3: failed after a change began (the instance may be partly upgraded: run status, then upgrade again).

  vibase-server redeploy [--dry-run] [--yes] [--schema <path>] [--prune] [--adopt-drift | --discard-drift] [--allow-dirty] [--secrets-file <path>]
      Advanced: puts this package's build on the instance, whatever is live (same version, a new build, or an older package: the rollback).
      No version or schema refusal. Applies missing migrations, never reverses one (an older build runs on the newer schema);
      \`upgrade\` is the normal, guarded path. Applies the folder's vibase.schema.json; --schema <path> applies another file for this run only and records nothing
      (update the folder's file to match). A run with no file is refused while the live Worker carries one.
      Exit codes as upgrade; a Worker setting changed outside the folder is refused as there (--adopt-drift, --discard-drift). Deploys the folder's automations after the server, and --prune, as upgrade (no login).

  vibase-server setup [--api-host <host> | --workers-dev] [--auth better-auth|clerk|none] [--owner-email <email>] [--operator-agent <name> --key-env <NAME>]
                        [--dry-run] [--yes] [--adopt-drift | --discard-drift] [--allow-dirty] [--only <steps>] [--secrets-file <path>] [more flags: --web-origin, --extra-origin, --org,
                        --worker-name, --d1-name, --control-d1-name, --r2-name, --clerk-publishable-key, --clerk-production, --no-dcr, --rotate-secrets,
                        --register-workers-subdomain <name> (with --workers-dev, only when the account has no subdomain)]
      Installs, or resumes an unfinished install; refuses once there is an owner or a custom schema (it names the command for the job; it checks first, also on a dry run).
      Runs in an instance folder (vibase-server init makes one). From nothing, or from an instance deployed from source, to a migrated, bootstrapped, deployed, verified instance, with no checkout:
      preflight, config:resources (adopts existing D1 and R2 by name), clerk, config:write (writes vibase.json and goes on), migrate,
      bootstrap, deploy, secrets, verify. The host, provider and owner email default to the folder's vibase.json (init's choices, or the instance's record) (a differing flag is refused; change-host moves a host);
      a vibase.json written by init --worker needs no host flag. Clerk keys, Gmail values and the Cloudflare credentials come from the secrets file; an operator key
      is appended to it as --key-env. Refuses a live instance that is newer than
      this package, and a Worker setting changed outside the folder when it deploys over one (--adopt-drift, --discard-drift, as upgrade). Exit 0: done, or the dry run is complete; 2: refused before the first step; 3: a step failed (it is named; no later step ran).

  vibase-server button-install [--config <path>] [--dry-run]
      An alias of \`deploy\` for a Deploy-button clone, kept for repositories made from the old template: --config is the clone's wrangler.jsonc, nothing is asked, no other flag is taken.
      Installs a new instance, upgrades an installed one and applies the schema file, as deploy does. Exit codes as deploy.

  vibase-server change-host --api-host <host> [--dry-run] [--yes] [--adopt-drift | --discard-drift] [--allow-dirty] [--secrets-file <path>]
      Moves a deployed instance to another custom domain (from workers.dev too): redeploys the live build and live schema on it, then verifies it.
      Everyone signs in again and clients reconnect. Better Auth or --auth none, never back to workers.dev; if the live build is not this package's, upgrade first.
      A Worker setting changed outside the folder is refused as in upgrade (--adopt-drift, --discard-drift). Exit 0: done, nothing to do, dry run or declined; 2: refused before any change; 3: failed after the deploy began.

  vibase-server owner-reset [--email <owner>] [--dry-run] [--yes] [--secrets-file <path>]
      Recovery for an owner who lost their password: prints a one-time owner reset link (once, stored nowhere) for the one Better Auth owner, or for --email
      when there are several. With no owner at all it issues an owner invitation for --email instead. Needs only this instance's Cloudflare credentials.
      Better Auth instances only. --dry-run reads only and prints no link. Exit 0: done; 2: refused before any write; 3: failed after a write began (nothing was printed; run it again).

  vibase-server automations deploy [--prune] [--dry-run] [--yes] [--allow-dirty] [--secrets-file <path>]
      Deploys the automations of the folder's automations/ (every *.ts file directly in it, at most 60; it takes no name: the folder is one build): one Worker vb-automations-<env> with every automation's Workflow
      (vb-auto-<name>-<env>), uploaded once and only when the build changed, and for each automation an agent that carries the file's name (agents.automation_name) with exactly the scopes its declaration lists, one key
      (the secret VIBASE_API_KEY_<NAME> on that Worker) and a subscription to its event types, addressed automation:<name>. It finds all of it by that name and records nothing in the folder: it prints the plan, asks \`proceed? [Y/n]\`
      once, and run again it changes only what differs, repairs a missing Worker, secret or key and keeps one key and one subscription. A disabled agent and a paused subscription are left off (it says how to turn them on).
      An agent that carries a name no file has is an orphan: every plan lists it and says it no longer runs, and only --prune removes it, last, as remove does (its secret and Workflow too).
      Needs @vibase/automation in the folder and the Cloudflare credentials, and no login: it mints a 30-minute key for the deploy agent (which holds agents:read, agents:write, webhooks:read and webhooks:write) and revokes it when it ends; an instance not yet upgraded to the release that has the deploy agent is refused (run upgrade). Exit 0: done, dry run or declined; 2: refused before any change; 3: failed after a change began (run it again).

  vibase-server automations remove <name> [--dry-run] [--yes] [--allow-dirty] [--secrets-file <path>]
      Takes one automation down, found by its name: deletes its subscriptions and revokes its keys, uploads the automations Worker without it, deletes its secret and its Workflow, then disables its agent and clears its name (never deletes it).
      The other automations keep running. Each step treats what is already gone as done. The file in automations/ stays: delete it, or the next deploy creates it again with a new agent. Needs the Cloudflare credentials. Exit codes as deploy.

  deploy, upgrade, redeploy, setup, change-host, button-install and automations deploy and remove refuse a folder with uncommitted changes in a git work tree unless --allow-dirty (commit and push is the way).

  init --worker, upgrade, redeploy, setup, change-host, owner-reset and automations print their plan, then ask \`proceed? [Y/n]\` once before the first change; --yes (-y), or no terminal on stdin, skips it. --dry-run never asks.

  vibase-server --version
      Prints vibase-server/<version> (<commit>) of this package.

Run init of a pinned version without installing it: npx @vibase/server-d1@<version> init ... (every other command: npx vibase-server <command>, inside the instance folder)

Instance:  vibase.json in the current folder, or the nearest parent that has one (the instance folder); vibase.schema.json beside it. Every command but init, button-install, help and --version (and deploy in a Deploy-button clone)
           runs only from the folder's own installed copy of this package (its package.json pins the version): npx vibase-server <command>
Secrets:   --secrets-file, else the instance folder's .env when it exists, else $XDG_CONFIG_HOME/vibase/instances/<env>.env (~/.config when unset); one file, mode 600, with CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN (vibase-server init writes the machine file)
`

/** The wrangler this package depends on: resolved from the installed package's own dependency tree, never a global and never `pnpm exec`. */
export function wranglerBin(packageDir: string): string {
  const req = createRequire(join(packageDir, 'package.json'))
  const pkgPath = req.resolve('wrangler/package.json')
  const bin = (JSON.parse(readFileSync(pkgPath, 'utf8')) as { bin?: string | Record<string, string> }).bin
  const rel = typeof bin === 'string' ? bin : bin?.wrangler
  if (!rel) throw new Error('the installed wrangler has no bin')
  return join(dirname(pkgPath), rel)
}

export function realDeps(
  io: { stdout(t: string): void; stderr(t: string): void; env: Record<string, string | undefined> },
  packageDir: string,
): InstanceDeps {
  return {
    packageDir,
    fetch,
    runWrangler: (args, opts): RunResult => {
      let bin: string
      try {
        bin = wranglerBin(packageDir)
      } catch (e) {
        throw new InstanceRefusal(
          `cannot resolve the wrangler of the installed package at ${packageDir}: ${e instanceof Error ? e.message : 'not found'}: reinstall it`,
        )
      }
      const r = spawnSync(process.execPath, [bin, ...args], {
        cwd: opts.cwd,
        env: opts.env,
        input: opts.input,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      })
      return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' }
    },
    openD1: async (o) => {
      // The installed package's own wrangler, resolved like its bin (never the repo's, never a global); the module is loaded only here, so no other command pays for it.
      let entry: string
      try {
        entry = createRequire(join(packageDir, 'package.json')).resolve('wrangler')
      } catch (e) {
        throw new InstanceRefusal(
          `cannot resolve the wrangler of the installed package at ${packageDir}: ${e instanceof Error ? e.message : 'not found'}: reinstall it`,
        )
      }
      const { getPlatformProxy } = (await import(pathToFileURL(entry).href)) as {
        getPlatformProxy: (o: {
          configPath: string
          persist: false
          remoteBindings: true
        }) => Promise<{ env: { DB: D1Like; CONTROL_DB?: D1Like }; dispose(): Promise<void> }>
      }
      // The proxy reads the Cloudflare credentials from this process while it lives; they are put back when it is disposed, and never printed.
      const names = ['CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_API_TOKEN'] as const
      const before = names.map((n) => process.env[n])
      const restore = () =>
        names.forEach((n, i) => (before[i] === undefined ? delete process.env[n] : (process.env[n] = before[i])))
      for (const n of names) process.env[n] = o.env[n]
      try {
        const proxy = await getPlatformProxy({
          configPath: o.configPath,
          persist: o.persist,
          remoteBindings: o.remoteBindings,
        })
        return {
          d1: proxy.env.DB,
          control: proxy.env.CONTROL_DB,
          dispose: async () => {
            try {
              await proxy.dispose()
            } finally {
              restore()
            }
          },
        }
      } catch (e) {
        restore()
        throw e
      }
    },
    spawn: (command, args, opts) => {
      const r = crossSpawn.sync(command, args, { cwd: opts.cwd, stdio: 'inherit', env: io.env })
      return { status: r.status }
    },
    folderPackageDir: resolveFolderPackage,
    cwd: process.cwd(),
    env: io.env,
    homedir: homedir(),
    tmpRoot: tmpdir(),
    // Built lazily: `status` and the other commands that never ask do not touch stdin.
    question: lazyQuestion(() => makeQuestion(process.stdin, { write: (t: string) => (io.stderr(t), true) } as never)),
    out: (l) => io.stdout(`${l}\n`),
    err: (l) => io.stderr(`${l}\n`),
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  }
}

/** `vibase-server/<version> (<commit>)` from the `release.json` beside `cli/` ([[OPS240]] D13): one source for the version, the manifest every command verifies against. */
function printVersion(io: { stdout(t: string): void; stderr(t: string): void }, packageDir: string): number {
  try {
    const m = JSON.parse(readFileSync(join(packageDir, 'release.json'), 'utf8')) as {
      version?: unknown
      commit?: unknown
    }
    if (typeof m.version !== 'string' || typeof m.commit !== 'string')
      throw new Error('release.json has no version or commit')
    io.stdout(`vibase-server/${m.version} (${m.commit})\n`)
    return 0
  } catch (e) {
    io.stderr(
      `vibase-server: cannot read the release of ${packageDir}: ${e instanceof Error ? e.message : 'unreadable'}: this is not an installed release package\n`,
    )
    return EXIT_REFUSED
  }
}

/** The commands that parse `--adopt-drift` and `--discard-drift`: a Workers Build refuses both for them ([[OPS1044]] 1044.27). */
const DRIFT_FLAG_COMMANDS: Record<string, true | undefined> = {
  deploy: true,
  upgrade: true,
  redeploy: true,
  setup: true,
  'change-host': true,
}

/** The words after the program name; returns the exit code. */
export async function runInstance(
  argv: string[],
  io: { stdout(t: string): void; stderr(t: string): void; env: Record<string, string | undefined> },
  packageDir = fileURLToPath(new URL('..', import.meta.url)),
  overrides: Partial<AutomationDeps> & Partial<DeployPorts> & Partial<DirtyPorts> = {},
): Promise<number> {
  const [command, ...rest] = argv
  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    io.stdout(INSTANCE_HELP)
    return 0
  }
  if (command === '--version') return printVersion(io, packageDir)
  const deps = (): InstanceDeps => ({ ...realDeps(io, packageDir), ...overrides })
  const commands: Record<string, (args: string[], d: InstanceDeps) => Promise<number>> = {
    init: runInit,
    status: runStatus,
    deploy: runDeployCommand,
    upgrade: runUpgrade,
    redeploy: runRedeploy,
    setup: runSetup,
    'button-install': runButtonInstall,
    'change-host': runChangeHost,
    'owner-reset': runOwnerReset,
    automations: (args, d) => runAutomations(args, automationDeps(d)),
  }
  const run = commands[command]
  if (run) {
    const d = deps()
    // [[OPS1044]] D7 (1044.27): a build commits what the CLI answers with a flag; the two drift flags are the CLI's, for every command that parses them.
    if (io.env.WORKERS_CI && DRIFT_FLAG_COMMANDS[command] === true) {
      const flag = rest.find((a) => a === '--adopt-drift' || a === '--discard-drift')
      if (flag !== undefined) {
        io.stderr(
          `vibase-server ${command}: ${flag} is for the CLI: a Workers Build never answers a drift question with a flag. Commit the line the refusal shows in wrangler.overrides.jsonc to keep a live value, or undo the change in the dashboard\n`,
        )
        return EXIT_REFUSED
      }
    }
    // [[DX956]] D6: the folder's own copy, or a refusal before anything else happens.
    // [[OPS1044]] D2: `deploy` in a button clone has no folder: it runs from the clone's own install, like `button-install`.
    const folderless = FOLDERLESS_COMMANDS.includes(command) || (run === runDeployCommand && !hasInstanceFolder(d.cwd))
    if (!folderless) {
      try {
        requireFolderCopy(command, d)
      } catch (e) {
        if (!(e instanceof InstanceRefusal)) throw e
        io.stderr(`vibase-server ${command}: ${e.message}\n`)
        return EXIT_REFUSED
      }
    }
    // [[OPS1044]] D8: the dirty-tree guard, before the command reads anything remote; it takes `--allow-dirty` out of the arguments.
    let args: string[]
    try {
      args = checkDirty(command, rest, d as InstanceDeps & Partial<DirtyPorts>)
    } catch (e) {
      if (!(e instanceof InstanceRefusal)) throw e
      io.stderr(`${e.message}\n`)
      return EXIT_REFUSED
    }
    return run(args, d)
  }
  io.stderr(`vibase-server: unknown command "${command}"\n${INSTANCE_HELP}`)
  return EXIT_REFUSED
}
