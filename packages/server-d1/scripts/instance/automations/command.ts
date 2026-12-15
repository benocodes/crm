// `vibase-server automations deploy` and `automations remove <name>` ([[DX992]] D1): the arguments and the exit codes of the folder's
// other commands: 0 done (or a dry run, or declined), 2 refused before any change, 3 failed after a change began.
import { parseArgs } from 'node:util'
import { CfApiError } from '../cf-api.js'
import { isRefusal, InstanceRefusal } from '../types.js'
import { EXIT_DONE, EXIT_FAILED, EXIT_REFUSED } from '../upgrade.js'
import { deploy } from './deploy.js'
import type { AutomationDeps } from './ports.js'
import { Progress } from './progress.js'
import { remove } from './remove.js'
import { VibaseFailure } from './vibase-cli.js'

const USAGE = `usage: vibase-server automations deploy [--prune] [--dry-run] [--yes] [--allow-dirty] [--secrets-file <path>]
       vibase-server automations remove <name> [--dry-run] [--yes] [--allow-dirty] [--secrets-file <path>]`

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
        ...(verb === 'deploy' ? { prune: { type: 'boolean' as const } } : {}),
      },
    })
  } catch (e) {
    throw new InstanceRefusal(`${e instanceof Error ? e.message : 'bad arguments'}\n${USAGE}`)
  }
  // [[DX1052]] D6: one bundle, one digest: a name has nothing to select.
  if (verb === 'deploy' && parsed.positionals.length > 0)
    throw new InstanceRefusal(`automations deploy takes no name (all of automations/ is one Worker): ${USAGE}`)
  const values = parsed.values as { 'dry-run'?: boolean; yes?: boolean; 'secrets-file'?: string; prune?: boolean }
  if (verb === 'remove' && parsed.positionals.length !== 1) throw new InstanceRefusal(USAGE)
  return {
    verb,
    names: parsed.positionals,
    dryRun: values['dry-run'] === true,
    yes: values.yes === true,
    secretsFile: values['secrets-file'],
    prune: values.prune === true,
  }
}

/** The words after `automations`; returns the exit code. */
export async function runAutomations(argv: string[], deps: AutomationDeps): Promise<number> {
  const progress = new Progress()
  let command = 'automations'
  let again0 = ''
  try {
    const o = parse(argv)
    command = `automations ${o.verb}`
    if (o.prune) again0 = ' --prune'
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
    const again = command === 'automations remove' ? `${command} ${name}` : `${command}${again0}`
    deps.err(
      `vibase-server ${command}: ${name}: ${step} failed: ${detail} (part of it is done: run vibase-server ${again} again: it finds what it made by name)`,
    )
    return EXIT_FAILED
  }
}
