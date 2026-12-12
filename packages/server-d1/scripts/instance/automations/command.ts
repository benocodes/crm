// `vibase-server automations deploy [<name>...]` and `automations remove <name>` ([[DX992]] D1): the arguments and the exit codes of the folder's
// other commands: 0 done (or a dry run, or declined), 2 refused before any change, 3 failed after a change began.
// Dormant: no command dispatches here until the declaration reader and the Worker build exist (#995).
import { parseArgs } from 'node:util'
import { CfApiError } from '../cf-api.js'
import { isRefusal, InstanceRefusal } from '../types.js'
import { EXIT_DONE, EXIT_FAILED, EXIT_REFUSED } from '../upgrade.js'
import { deploy } from './deploy.js'
import type { AutomationDeps } from './ports.js'
import { Progress } from './progress.js'
import { remove } from './remove.js'
import { STATE_FILE } from './state.js'
import { VibaseFailure } from './vibase-cli.js'

const USAGE = `usage: vibase-server automations deploy [<name>...] [--adopt <agent-id>] [--dry-run] [--yes] [--secrets-file <path>]
       vibase-server automations remove <name> [--dry-run] [--yes] [--secrets-file <path>]`

function parse(argv: string[]) {
  const [verb, ...rest] = argv
  if (verb !== 'deploy' && verb !== 'remove') throw new InstanceRefusal(USAGE)
  let parsed
  try {
    parsed = parseArgs({
      args: rest,
      strict: true,
      allowPositionals: true,
      options: {
        'dry-run': { type: 'boolean' },
        yes: { type: 'boolean', short: 'y' },
        'secrets-file': { type: 'string' },
        ...(verb === 'deploy' ? { adopt: { type: 'string' as const } } : {}),
      },
    })
  } catch (e) {
    throw new InstanceRefusal(`${e instanceof Error ? e.message : 'bad arguments'}\n${USAGE}`)
  }
  const values = parsed.values as { 'dry-run'?: boolean; yes?: boolean; 'secrets-file'?: string; adopt?: string }
  if (verb === 'remove' && parsed.positionals.length !== 1) throw new InstanceRefusal(USAGE)
  return {
    verb,
    names: parsed.positionals,
    dryRun: values['dry-run'] === true,
    yes: values.yes === true,
    secretsFile: values['secrets-file'],
    adopt: values.adopt,
  }
}

/** The words after `automations`; returns the exit code. */
export async function runAutomations(argv: string[], deps: AutomationDeps): Promise<number> {
  const progress = new Progress()
  let command = 'automations'
  try {
    const o = parse(argv)
    command = `automations ${o.verb}`
    if (o.verb === 'deploy') await deploy(o, deps, progress)
    else await remove({ ...o, name: o.names[0]! }, deps, progress)
    return EXIT_DONE
  } catch (e) {
    const detail = progress.redact(e instanceof Error ? e.message : 'failed')
    if (progress.at === null) {
      if (!(isRefusal(e) || e instanceof VibaseFailure || e instanceof CfApiError)) throw e
      deps.err(`vibase-server ${command}: ${detail}`)
      return EXIT_REFUSED
    }
    const { name, step } = progress.at
    const again = command === 'automations remove' ? `${command} ${name}` : command
    deps.err(
      `vibase-server ${command}: ${name}: ${step} failed: ${detail} (part of it is done: run vibase-server ${again} again, it resumes from ${STATE_FILE})`,
    )
    return EXIT_FAILED
  }
}
