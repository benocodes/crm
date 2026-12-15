// `automations remove <name>` ([[DX992]] D10, [[DX1015]] D9) and the removal `--prune` runs for an orphan: the parts are found by the automation's name and
// the events stop first, and the agent is disabled and unmarked last, so a run that stopped is resumed by running it again. Each step takes "already gone" as
// done. The agent is disabled, never deleted. [[DX1052]] 1052.3: only the Vibase half lives here until [[DX1054]] gives it the shared Worker's steps.
import { AUTOMATION_NAME_PATTERN } from '@vibase/api'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ABORT_LINE, confirmProceed } from '../prompt.js'
import { InstanceRefusal } from '../types.js'
import type { AutomationDeps } from './ports.js'
import type { Progress } from './progress.js'
import { acquireKey, checkAccount, dryRunKeyLine, openSession, type Session } from './session.js'
import { VibaseFailure, type Agent, type ApiKey, type Webhook } from './vibase-cli.js'

export interface RemoveOptions {
  name: string
  dryRun: boolean
  yes: boolean
  secretsFile?: string
}

/** What exists of one automation, found by its name. */
export interface Parts {
  name: string
  agent: Agent | null
  hooks: Webhook[]
  keys: ApiKey[]
}

export async function findParts(s: Session, name: string): Promise<Parts> {
  const agent = s.vibase.agentOf(name)
  return {
    name,
    agent,
    hooks: agent ? s.vibase.webhooksOf(agent.id) : [],
    keys: agent ? s.vibase.liveKeysOf(agent.id, s.deps.now()) : [],
  }
}

const exists = (p: Parts) => p.agent !== null || p.hooks.length > 0 || p.keys.length > 0

/** What `removeParts` will do, one line a part (the plan of `remove`). */
export function removeLines(p: Parts): string[] {
  return [
    ...p.hooks.map((h) => `  subscription ${h.id}: delete`),
    ...p.keys.map((k) => `  key ${k.id}: revoke`),
    ...(p.agent ? [`  agent ${p.agent.id}: disable and clear its automation name (it keeps its history)`] : []),
  ]
}

/** D9's order: subscriptions, keys, then the one `agents.update`. */
export async function removeParts(s: Session, deps: AutomationDeps, progress: Progress, p: Parts): Promise<void> {
  const step = (what: string) => progress.begin(p.name, what)
  const gone = (what: string) => deps.out(`${what}: already gone`)
  for (const h of p.hooks) {
    step('delete the subscription')
    if (!s.vibase.deleteWebhook(h.id)) gone('subscription')
  }
  for (const k of p.keys) {
    step('revoke the key')
    if (s.vibase.revokeKey(k.id) === null) gone('key')
  }
  if (p.agent) {
    step('disable the agent')
    try {
      s.vibase.updateAgent(p.agent.id, { disabled: true, automation_name: null })
    } catch (e) {
      if (!(e instanceof VibaseFailure && e.code === 'not_found')) throw e
      gone('agent')
    }
  }
}

export async function remove(o: RemoveOptions, deps: AutomationDeps, progress: Progress): Promise<void> {
  if (!AUTOMATION_NAME_PATTERN.test(o.name))
    throw new InstanceRefusal(
      `${o.name} is not an automation name: it must match ${AUTOMATION_NAME_PATTERN.source} (lower-case letters, digits and dashes, starting with a letter, at most 40)`,
    )
  const s = openSession(o.secretsFile, deps)
  progress.redact = s.redact
  await checkAccount(s)
  // [[AGT1045]] D9: no server is deployed here, so an instance without the deploy agent is refused before any write.
  try {
    await acquireKey(s, { deploysServer: false })
    await removeWith(s, o, deps, progress)
  } finally {
    await s.release()
  }
}

async function removeWith(s: Session, o: RemoveOptions, deps: AutomationDeps, progress: Progress): Promise<void> {
  const parts = await findParts(s, o.name)
  if (!exists(parts)) throw new InstanceRefusal(`${o.name} is not deployed: no agent carries that automation name`)

  deps.out(`remove ${o.name}`)
  for (const line of removeLines(parts)) deps.out(line)
  if (o.dryRun) {
    deps.out(dryRunKeyLine)
    deps.out('dry run: nothing was changed')
    return
  }
  if (!(await confirmProceed(deps, o.yes))) {
    deps.out(ABORT_LINE)
    return
  }
  await removeParts(s, deps, progress, parts)
  deps.out(`removed ${o.name}`)
  if (existsSync(join(s.folder.dir, 'automations', `${o.name}.ts`)))
    deps.out(
      `note: automations/${o.name}.ts is still there: the next vibase-server automations deploy (or redeploy, or upgrade) deploys it again, with a new agent; delete the file to keep it removed`,
    )
}
