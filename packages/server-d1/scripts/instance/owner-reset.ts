// `vibase-server owner-reset [--email <owner>] [--dry-run] [--yes] [--secrets-file <p>]` ([[OPS307]] D9, D10): an operator holding the instance's Cloudflare credentials gets a one-time
// owner reset link (or, with no owner left, an owner invitation) printed once. The rules are `../owner-reset.ts`'s, shared with the source twin (`bootstrap --remote --owner-reset`); this file reads the
// settings and secrets files, opens the remote databases through the installed package's own wrangler (as `setup`'s bootstrap does) and maps the outcome to the exit codes.
// Exit 0: done (or the dry run is complete); 2: refused before any write; 3: failed after a write began.
import { parseArgs } from 'node:util'
import { OwnerResetFailure, OwnerResetRefusal, ownerReset, ownerResetLines } from '../owner-reset.js'
import { providerFromVars } from '../setup/better-auth.js'
import { withGeneratedConfigAsync } from './config.js'
import { ABORT_LINE, confirmProceed } from './prompt.js'
import { childEnv } from './gate.js'
import { findInstanceFolder, secretsPathFor } from './folder.js'
import { loadSecrets } from './secrets.js'
import { loadSettings } from './settings.js'
import { InstanceRefusal, isRefusal, type InstanceDeps } from './types.js'

export const EXIT_DONE = 0
export const EXIT_REFUSED = 2
export const EXIT_FAILED = 3

const USAGE = 'usage: vibase-server owner-reset [--email <owner>] [--dry-run] [--yes] [--secrets-file <path>]'

export async function runOwnerReset(argv: string[], deps: InstanceDeps): Promise<number> {
  let redact = (t: string): string => t
  try {
    let values: {
      email?: string
      'secrets-file'?: string
      'dry-run'?: boolean
      yes?: boolean
    }
    try {
      values = parseArgs({
        args: argv,
        strict: true,
        allowPositionals: false,
        options: {
          email: { type: 'string' },
          'secrets-file': { type: 'string' },
          'dry-run': { type: 'boolean' },
          yes: { type: 'boolean', short: 'y' },
        },
      }).values
    } catch (e) {
      throw new InstanceRefusal(`${e instanceof Error ? e.message : 'bad arguments'}; ${USAGE}`)
    }
    const dryRun = values['dry-run'] === true

    const folder = findInstanceFolder(deps)
    const settingsPath = folder.settingsPath
    const settings = loadSettings(settingsPath)
    const secretsPath = secretsPathFor(folder, settings.env, values['secrets-file'], deps)
    const secrets = loadSecrets(secretsPath, deps.env)
    redact = secrets.redact

    const result = await ownerReset({
      record: {
        authProvider: providerFromVars(settings.vars, settingsPath),
        hasControl: settings.control_d1 !== undefined,
        publicBaseUrl: settings.vars.PUBLIC_BASE_URL,
      },
      email: values.email,
      dryRun,
      // [[OPS493]] P2: the plan, then the one question, inside the database session and before the first write.
      confirm: async (plan) => {
        deps.out(
          plan.action === 'reset'
            ? `plan: issue an owner reset link for ${plan.email}`
            : `plan: this instance has no owner: issue an owner invitation for ${plan.email}`,
        )
        return confirmProceed(deps, values.yes === true)
      },
      withDatabases: (fn) =>
        withGeneratedConfigAsync(
          { packageDir: deps.packageDir, settings, tmpRoot: deps.tmpRoot },
          async (configPath) => {
            const { d1, control, dispose } = await deps.openD1({
              configPath,
              remoteBindings: true,
              persist: false,
              env: childEnv(deps, secrets),
            })
            try {
              return await fn({ crm: d1, control })
            } finally {
              await dispose()
            }
          },
        ),
    })
    if (result.kind === 'declined') {
      deps.out(ABORT_LINE)
      return EXIT_DONE
    }
    for (const l of ownerResetLines(result)) deps.out(l)
    return EXIT_DONE
  } catch (e) {
    if (e instanceof OwnerResetFailure) {
      deps.err(`vibase-server owner-reset: ${redact(e.message)}`)
      return EXIT_FAILED
    }
    if (e instanceof OwnerResetRefusal || isRefusal(e)) {
      deps.err(`vibase-server owner-reset: ${redact((e as Error).message)}`)
      return EXIT_REFUSED
    }
    throw e
  }
}
